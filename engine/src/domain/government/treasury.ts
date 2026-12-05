import type { PoolClient } from '../../db.js';
import { cohortCellsAt } from '../economy/cohorts.js';
import { nextWeek, weekByPeriod, weekInstant, weekOf, type Week } from '../economy/weeks.js';
import { issueFromWorld, sinkToWorld } from '../ledger/index.js';
import { applyBps } from './math.js';
import { AREAS, type Area, type GovOptions } from './options.js';
import { approvalPenalty, closeCrisisWeek, crisisMarker, taxResponsiveBases, type CrisisWeekSummary } from './crisis.js';
import { affinityByRegion } from './policyReaders.js';
import { frozenOf, freezeFor, anyFreeze, NO_FREEZE, type FreezeBps } from './freeze.js';
import { cohortBases, treasuryAccountId } from './seed.js';

/**
 * Job do tesouro `gov_treasury` (ADR 0011 §6.3). Fecha as semanas devidas EM ORDEM, uma transação
 * por semana (a W exige a W−1 fechada: marcador gov_treasury_weeks), nesta ordem:
 *  1. `gov:cohort_tax:<semana>:<região>`: receita das coortes (a única emissão nova, sys:world →
 *     tesouro), por região em ordem de código, gravando gov_cohort_tax_bases (bases, alíquotas,
 *     tetos e valor, para a E6 recalcular);
 *  2. `gov:spend:<semana>:<área>`: gasto por área (tesouro → sys:world), na ordem security, health,
 *     education, infrastructure. Só a SEMANA INICIAL do tesouro sem receita (soma da cohort_tax de
 *     W = 0) não gasta: o governo não nasce endividado. Fora dela, o gasto é o fixado por lei mesmo
 *     sem receita (uma lei que zera as alíquotas), e o tesouro pode ficar negativo: dívida pública
 *     (decisão do guardião na revisão do #80, BACKLOG). O contingenciamento vigente em W
 *     (gov_budget_freezes, freeze.ts) sai do gasto de cada área: o congelado fica no tesouro;
 *  3. o marcador da semana.
 *
 * Estado quebrado (LW_GOV_FISCAL_CRISIS, crisis.ts): com o marcador gov_fiscal_crisis e W a partir
 * da primeira semana da crise, o passo 2 muda: o gasto vira contas a pagar (folha e fornecedores)
 * e o tesouro paga juros (gov:interest:), recebe títulos novos (gov:bond:) e paga as contas na
 * ordem da fila (gov:pay:) dentro do limite do cheque especial; depois, penalidades e revisão da nota.
 *
 * A primeira semana do tesouro é a da primeira linha de `fiscal_params`, que o seed grava como a
 * semana SEGUINTE à do seed (como as coortes, que pulam a semana parcial: closeCohortWeek). A
 * semana W é devida quando terminou (fim ≤ agora virtual) e todas as regiões com coortes antes
 * de W já fecharam W no consumo das coortes (cohort_consumption, ADR 0008 §8). Região sem consumo
 * gravado em W (coortes criadas durante W) não paga cohort_tax em W.
 *
 * Determinismo: tudo vem do histórico até o fim de W (células pelo livro demográfico, consumo das
 * coortes de W, `fiscal_params` vigente em W); os lançamentos têm virtual_time = último ms de W e
 * causa `tick:gov:<semana>`. Fechar W em tempo real ou na recuperação grava o mesmo; reprocessar
 * não duplica (chave por semana de atribuição).
 *
 * O job roda num worker próprio (como a economia, ADR 0008 §5), só com LW_GOV_ENABLED e
 * LW_ECON_ENABLED (sem o consumo das coortes, não há semana devida). O gov_treasury só toca contas
 * do ledger (ordem de travas do §9).
 */

export interface FiscalRow {
  id: number;
  valid_from_week: string;
  income_tax_bps: number;
  consumption_tax_bps: number;
  spending_weekly_cents: number;
  shares_bps: Record<Area, number>;
  caused_by: string;
}

/** Linha vigente em W: a de maior id com valid_from_week ≤ W (§6.2). */
export async function fiscalParamsFor(client: Pick<PoolClient, 'query'>, week: string): Promise<FiscalRow | null> {
  const { rows } = await client.query<FiscalRow & { spending_weekly_cents: string; id: string }>(
    `SELECT id, valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by
       FROM fiscal_params WHERE valid_from_week <= $1 ORDER BY id DESC LIMIT 1`,
    [week],
  );
  const r = rows[0];
  return r ? { ...r, id: Number(r.id), spending_weekly_cents: Number(r.spending_weekly_cents) } : null;
}

export const treasuryCause = (week: string) => `tick:gov:${week}`;

export interface CohortTax {
  consumption_cents: number;
  income_cents: number;
  people: number;
  workers: number;
  part_consumption: number;
  part_income: number;
  cap_consumption_cents: number;
  cap_income_cents: number;
  amount_cents: number;
  exceeded: Array<'consumption' | 'income'>;
}

/**
 * Valor da cohort_tax de uma região (§6.3): cada parte com o seu teto, calculado com as alíquotas
 * de W e com as constantes próprias (independentes da tabela que gera a base).
 */
export function cohortTaxOf(
  bases: { consumption: number; income: number; people: number; workers: number },
  rates: { consumption_tax_bps: number; income_tax_bps: number },
  caps: { consumptionPerCapita: number; wagePerWorker: number },
): CohortTax {
  const partConsumption = applyBps(bases.consumption, rates.consumption_tax_bps);
  const partIncome = applyBps(bases.income, rates.income_tax_bps);
  const capConsumption = applyBps(bases.people * caps.consumptionPerCapita, rates.consumption_tax_bps);
  const capIncome = applyBps(bases.workers * caps.wagePerWorker, rates.income_tax_bps);
  const exceeded: Array<'consumption' | 'income'> = [];
  if (partConsumption > capConsumption) exceeded.push('consumption');
  if (partIncome > capIncome) exceeded.push('income');
  return {
    consumption_cents: bases.consumption,
    income_cents: bases.income,
    people: bases.people,
    workers: bases.workers,
    part_consumption: partConsumption,
    part_income: partIncome,
    cap_consumption_cents: capConsumption,
    cap_income_cents: capIncome,
    amount_cents: Math.min(partConsumption, capConsumption) + Math.min(partIncome, capIncome),
    exceeded,
  };
}

/** Gasto de cada área em W (§6.3): floor100(gasto semanal × fatia / 10000). */
export function spendOf(f: Pick<FiscalRow, 'spending_weekly_cents' | 'shares_bps'>): Record<Area, number> {
  return Object.fromEntries(AREAS.map((a) => [a, applyBps(f.spending_weekly_cents, f.shares_bps[a])])) as Record<Area, number>;
}

/**
 * Gasto de W dada a receita das coortes de W: zero em todas as áreas só na semana INICIAL do
 * tesouro sem receita. Nas outras, o gasto fixado por lei, com ou sem receita, menos o que o
 * contingenciamento vigente em W congelou (freeze.ts): esse dinheiro fica no tesouro.
 */
export function spendFor(
  f: Pick<FiscalRow, 'spending_weekly_cents' | 'shares_bps'>,
  revenueCents: number,
  initialWeek: boolean,
  freeze: FreezeBps = NO_FREEZE,
): Record<Area, number> {
  if (revenueCents <= 0 && initialWeek) return Object.fromEntries(AREAS.map((a) => [a, 0])) as Record<Area, number>;
  const law = spendOf(f);
  const frozen = frozenOf(law, freeze);
  return Object.fromEntries(AREAS.map((a) => [a, law[a] - frozen[a]])) as Record<Area, number>;
}

/** A semana inicial do tesouro: a da primeira linha de fiscal_params (a do seed). */
export async function initialTreasuryWeek(client: Pick<PoolClient, 'query'>): Promise<string | null> {
  return (await client.query<{ w: string }>('SELECT valid_from_week AS w FROM fiscal_params ORDER BY id LIMIT 1')).rows[0]?.w ?? null;
}

/** Próxima semana do tesouro: a seguinte à última fechada, ou a da primeira linha de fiscal_params. */
export async function nextTreasuryWeek(client: Pick<PoolClient, 'query'>): Promise<Week | null> {
  const last = (await client.query<{ w: string | null }>('SELECT max(week) AS w FROM gov_treasury_weeks')).rows[0]?.w ?? null;
  if (last) return nextWeek(weekByPeriod(last));
  const first = (await client.query<{ w: string | null }>('SELECT valid_from_week AS w FROM fiscal_params ORDER BY id LIMIT 1')).rows[0]?.w ?? null;
  return first ? weekByPeriod(first) : null;
}

/** Regiões que ainda não fecharam W no consumo das coortes (tinham coortes antes de W). */
async function cohortsPending(client: Pick<PoolClient, 'query'>, w: Week): Promise<string[]> {
  const { rows } = await client.query<{ code: string }>(
    `SELECT r.code FROM regions r
      WHERE EXISTS (SELECT 1 FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
                     WHERE m.region_code = r.code AND m.cohort_id IS NOT NULL AND e.virtual_time < $1)
        AND NOT EXISTS (SELECT 1 FROM cohort_consumption c WHERE c.region_code = r.code AND c.period = $2)
      ORDER BY r.code`,
    [w.start, w.period],
  );
  return rows.map((r) => r.code);
}

async function alert(client: Pick<PoolClient, 'query'>, kind: string, causedBy: string, detail: object): Promise<void> {
  await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ($1, 'warning', $2, $3::jsonb)`, [kind, causedBy, JSON.stringify(detail)]);
}

export interface TreasuryWeekSummary {
  week: string;
  fiscal_id: number;
  cohort_tax: Record<string, number>;
  spend: Record<Area, number>;
  cap_exceeded: Array<{ region: string; part: 'consumption' | 'income' }>;
  /** Contingenciamento vigente em W (bps por área) e o valor que ficou no tesouro; só com algo congelado. */
  freeze?: { frozen_bps: FreezeBps; frozen_cents: Record<Area, number> };
  /** Só nas semanas em modo crise. */
  crisis?: CrisisWeekSummary;
}

/** Fecha a próxima semana devida do tesouro (null se nenhuma está devida). */
export async function closeTreasuryWeek(client: PoolClient, now: Date, o: GovOptions): Promise<TreasuryWeekSummary | null> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:treasury'))`);
  const w = await nextTreasuryWeek(client);
  if (!w || w.end.getTime() > now.getTime()) return null;
  if ((await cohortsPending(client, w)).length > 0) return null;
  const fiscal = await fiscalParamsFor(client, w.period);
  if (!fiscal) return null;
  const treasury = await treasuryAccountId(client);
  const cause = treasuryCause(w.period);
  const vt = weekInstant(w);
  const summary: TreasuryWeekSummary = { week: w.period, fiscal_id: fiscal.id, cohort_tax: {}, spend: spendOf(fiscal), cap_exceeded: [] };

  // Modo crise: a base responde ao imposto (Laffer, crisis.ts taxResponsiveBases). A base gravada em
  // gov_cohort_tax_bases já é a que respondeu: a E6 e o painel recalculam a partir dela.
  const marker = o.fiscalCrisis ? await crisisMarker(client) : null;
  const crisisWeek = marker !== null && w.period >= marker.first_week;

  // 1. Receita das coortes, por região em ordem de código (só regiões com consumo gravado em W).
  const regions = (
    await client.query<{ region_code: string; consumption: string }>(
      `SELECT region_code, sum(amount_cents) AS consumption FROM cohort_consumption WHERE period = $1 GROUP BY region_code ORDER BY region_code`,
      [w.period],
    )
  ).rows;
  let revenue = 0;
  for (const r of regions) {
    const cells = await cohortCellsAt(client, r.region_code, w.end);
    const b = cohortBases(r.region_code, cells, o);
    const base = crisisWeek ? taxResponsiveBases({ consumption: Number(r.consumption), income: b.income }, fiscal) : { consumption: Number(r.consumption), income: b.income };
    const tax = cohortTaxOf(
      { consumption: base.consumption, income: base.income, people: b.people, workers: b.workers },
      fiscal,
      { consumptionPerCapita: o.capConsumptionPerCapita, wagePerWorker: o.capWagePerWorker },
    );
    // As constantes de teto usadas ficam gravadas: a E6 recalcula com elas, não com a config atual.
    await client.query(
      `INSERT INTO gov_cohort_tax_bases (region_code, week, consumption_cents, income_cents, consumption_tax_bps, income_tax_bps,
                                         cap_consumption_cents, cap_income_cents, amount_cents, people, workers,
                                         cap_consumption_per_capita_cents, cap_wage_per_worker_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [r.region_code, w.period, tax.consumption_cents, tax.income_cents, fiscal.consumption_tax_bps, fiscal.income_tax_bps,
        tax.cap_consumption_cents, tax.cap_income_cents, tax.amount_cents, tax.people, tax.workers,
        o.capConsumptionPerCapita, o.capWagePerWorker],
    );
    revenue += tax.amount_cents;
    summary.cohort_tax[r.region_code] = tax.amount_cents;
    for (const part of tax.exceeded) {
      summary.cap_exceeded.push({ region: r.region_code, part });
      await alert(client, 'gov.cohort_tax_cap_exceeded', cause, { week: w.period, region: r.region_code, part });
    }
    if (tax.amount_cents > 0) {
      await issueFromWorld(client, {
        idempotency_key: `gov:cohort_tax:${w.period}:${r.region_code}`,
        description: `Receita das coortes de ${r.region_code} (${w.period})`,
        caused_by: cause,
        virtual_time: vt,
        account: { account_id: treasury },
        amount_cents: tax.amount_cents,
      });
    }
  }

  // 2. Gasto por área (tesouro → mundo). O tesouro pode ficar negativo (dívida pública); só a
  //    semana inicial sem receita não gasta.
  //    O contingenciamento vigente em W sai do gasto: o dinheiro congelado fica no tesouro.
  const freeze = await freezeFor(client, w.period);
  const initial = w.period === (await initialTreasuryWeek(client));
  summary.spend = spendFor(fiscal, revenue, initial, freeze);
  if (anyFreeze(freeze)) {
    const law = spendFor(fiscal, revenue, initial);
    summary.freeze = { frozen_bps: freeze, frozen_cents: Object.fromEntries(AREAS.map((a) => [a, law[a] - summary.spend[a]])) as Record<Area, number> };
  }
  // Leis da Leva 1 (ADR 0014 §4.5): a afinidade de cada célula com os valores vigentes em W. Na crise,
  // entra na pesquisa do fechamento dela; fora da crise, a pesquisa da semana só sai quando alguma
  // célula tem afinidade (agora ou na última pesquisa): a última, mais a variação dos pontos.
  const affinity = o.laws ? await affinityByRegion(client, w.period, o.laws.seeds) : undefined;
  if (affinity && !(marker && crisisWeek)) await approvalPenalty(client, { week: w.period, vt, penalties: [], affinity });
  if (marker && crisisWeek) {
    const prev = await fiscalParamsFor(client, weekOf(new Date(w.start.getTime() - 1)).period);
    summary.crisis = await closeCrisisWeek(client, {
      w,
      vt,
      cause,
      treasury,
      revenue,
      spend: summary.spend,
      marker,
      rates: { now: fiscal, prev },
      freeze,
      frozenCents: summary.freeze ? AREAS.reduce((t, a) => t + summary.freeze!.frozen_cents[a], 0) : 0,
      ...(summary.freeze ? { frozenByArea: summary.freeze.frozen_cents } : {}),
      ...(affinity ? { affinity } : {}),
    });
  }
  for (const a of summary.crisis ? [] : AREAS) {
    const amount = summary.spend[a];
    if (amount <= 0) continue;
    await sinkToWorld(client, {
      idempotency_key: `gov:spend:${w.period}:${a}`,
      description: `Gasto do estado em ${a} (${w.period})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: amount,
    });
  }

  // 3. Marcador da semana.
  await client.query(`INSERT INTO gov_treasury_weeks (week, fiscal_id, closed_virtual, caused_by) VALUES ($1, $2, $3, $4)`, [w.period, fiscal.id, vt, cause]);
  return summary;
}

