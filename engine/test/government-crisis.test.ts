// Estado quebrado, base econômica (roteiro v1 §2 e §10.1 itens 1 a 3; flag LW_GOV_FISCAL_CRISIS):
// seed idempotente do estado inicial, fechamento com juros e contas a pagar (folha mensal), atraso de
// folha com penalidade na aprovação (pesada pelos servidores), revisão da nota pela pior leitura
// (déficit, juros, estoque, liquidez), emissão de títulos pelo painel com teto por nota, o Gabinete v2
// (data.blocks no esquema do contrato) e a E6 da crise. As trajetórias longas estão em
// government-crisis-trajectory.test.ts.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { govPanelSchema, type GovPanel } from '../src/bridge/contract.js';
import { withTransaction, type Pool } from '../src/db.js';
import { closeCohortWeek, computeEconomyCheck, economyOptions } from '../src/domain/economy/index.js';
import { weekByPeriod, weekInstant } from '../src/domain/economy/weeks.js';
import {
  applyBps,
  approvalPenalty,
  billDetail,
  CRISIS_CONSUMPTION_TAX_BPS,
  CRISIS_INCOME_TAX_BPS,
  CRISIS_SHARES_BPS,
  CRISIS_TAX_RATES,
  estimateRevenue,
  splitTaxMilli,
  TAX_BASE_CURVE,
  TAX_BASE_FLOOR_BPS,
  taxBaseFactorBps,
  unresponsiveTaxBase,
  taxOpinionMilli,
  crisisSeeded,
  isPaydayWeek,
  issueCapCents,
  issueMaxDollars,
  paydayWeekFrom,
  type HealthInputs,
  bindPlayerGovernor,
  CRISIS_SCALE,
  closeTreasuryWeek,
  computeTreasuryCheck,
  crisisState,
  defaultGovRegistry,
  fiscalParamsFor,
  govOptions,
  GRADE_RATE_BPS,
  healthParts,
  marketRateBps,
  NEGATIVE_OUTLOOK_BPS,
  registerGovPanel,
  reviewGrade,
  scaled,
  seedFiscalCrisis,
  seedGovernment,
  spendOf,
  targetGrade,
  treasuryAccountId,
  withFiscalCrisis,
  type GovOptions,
} from '../src/domain/government/index.js';
import { getBalance, sinkToWorld } from '../src/domain/ledger/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Segunda-feira, início da semana ISO 2027-W01 (P(0)). */
const W0 = new Date('2027-01-04T00:00:00.000Z');
const P = (n: number) => `2027-W${String(n + 1).padStart(2, '0')}`;
const at = (weeks: number) => new Date(W0.getTime() + weeks * WEEK);
/** O jogo já rodou duas semanas quando a crise é ligada: seed da crise na segunda de P(2), 01:00. */
const CRISIS_VT = new Date(at(2).getTime() + 3_600_000);
const ECON = economyOptions();
const GOV: GovOptions = govOptions({ fiscalCrisis: true });
const GOV_OFF: GovOptions = govOptions();
const GOVERNOR = 'QBXGOV';
const OPTIONS = { decreeShiftBps: 500, actionRate: { max: 1000, windowS: 10 } };

let db: TestDatabase;
let pool: Pool;
let registry: EventHandlerRegistry;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}
const balance = async () => Number((await getBalance(pool, { account_id: await treasuryAccountId(pool) })).balance_cents);
const setClock = (t: Date) => pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [t]);
const close = (o: GovOptions, now = at(7)) => withTransaction(pool, (c) => closeTreasuryWeek(c, now, o));
const keyLines = (pattern: string) =>
  pool.query<{ key: string; amount: string }>(
    `SELECT x.idempotency_key AS key, sum(e.amount_cents) AS amount FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
      JOIN accounts a ON a.id = e.account_id AND a.owner_kind = 'government'
     WHERE x.idempotency_key LIKE $1 GROUP BY 1 ORDER BY 1`,
    [pattern],
  );

async function act(action: string, params: Record<string, unknown> = {}): Promise<GovPanel> {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry, logger }, [
    { id, type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid: GOVERNOR, action, params } },
  ]);
  expect(r.rejected).toEqual([]);
  const cmd = await pool.query<{ payload: GovPanel }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [`gov:panel:${id}`]);
  const panel = cmd.rows[0]!.payload;
  expect(govPanelSchema.safeParse(panel).success).toBe(true);
  return panel;
}
const rowsOf = (p: GovPanel) => p.sections.flatMap((s) => s.rows.map((r) => `${r.label}: ${r.value}`));

/** A estimativa da tela (html/tax_estimate.js), carregada como a NUI carrega: script solto. */
type TaxItem = { base_cents?: number; laffer?: { ref_bps: number; base_cents: number; curve: number; floor_bps: number } };
const nuiEstimate = (() => {
  const sandbox = { module: { exports: {} as { estimate?: (it: TaxItem, bps: number) => number | null } } };
  runInNewContext(readFileSync(new URL('../../resources/[livingworld]/lw_bridge/html/tax_estimate.js', import.meta.url), 'utf8'), sandbox);
  return sandbox.module.exports.estimate!;
})();

beforeAll(async () => {
  db = await createTestDatabase('govcrisis');
  pool = db.pool;
  await runMigrations(pool);
  await setClock(new Date(W0.getTime() + 3_600_000));
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV_OFF);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: new Date(W0.getTime() + 3_600_000) }));
  expect(bound.outcome).toBe('bound');
  // Consumo das coortes até o fim de P(6): o tesouro só fecha W com as coortes de W fechadas.
  for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) {
    while (await withTransaction(pool, (c) => closeCohortWeek(c, r, at(7), ECON)));
  }
  registry = new EventHandlerRegistry();
  registerGovPanel(registry, { ...OPTIONS, contractVersion: '0.5', law: GOV, gov: withFiscalCrisis(defaultGovRegistry()) });
});

afterAll(async () => {
  await db?.drop();
});

describe('contas da crise (inteiras)', () => {
  const r = 9_300_000_00;
  const debt = scaled(r, CRISIS_SCALE.debt);
  const seed: HealthInputs = {
    cash_cents: -scaled(r, CRISIS_SCALE.cash),
    debt_cents: debt,
    arrears_cents: scaled(r, CRISIS_SCALE.suppliers + CRISIS_SCALE.payroll),
    revenue_cents: r,
    interest_cents: applyBps(debt, 45),
    spending_cents: scaled(r, CRISIS_SCALE.spending),
    payroll_late_days: 9,
    supplier_late_days: 15,
  };

  it('B4: o custo de opinião do imposto em milipontos soma sem perder nada; baixar devolve metade', () => {
    const step = taxOpinionMilli(CRISIS_TAX_RATES, { income_tax_bps: 1400, consumption_tax_bps: 1250 });
    expect(step).toEqual({ low: -500, mid: -300, high: -150 });
    // Sozinho, o degrau não fecha ponto em nenhuma faixa: tudo fica pendente.
    expect(splitTaxMilli(step)).toEqual({ points: { low: 0, mid: 0, high: 0 }, rest: step });
    const once = taxOpinionMilli(CRISIS_TAX_RATES, { income_tax_bps: 1400, consumption_tax_bps: 1700 });
    expect(once).toEqual({ low: -5000, mid: -3000, high: -1500 });
    expect({ low: step.low * 10, mid: step.mid * 10, high: step.high * 10 }).toEqual(once);
    expect(taxOpinionMilli({ income_tax_bps: 1400, consumption_tax_bps: 1700 }, CRISIS_TAX_RATES)).toEqual({ low: 2500, mid: 1500, high: 750 });
    expect(splitTaxMilli({ low: -1200, mid: 2500, high: -999 })).toEqual({ points: { low: -1, mid: 2, high: 0 }, rest: { low: -200, mid: 500, high: -999 } });
  });

  it('B5: o painel estima a arrecadação pela curva da crise com a flag ligada e linear com ela desligada', () => {
    const B = 100_000_000;
    const week = '2027-W05';
    const crisis = { first_week: '2027-W03' };
    // IR de 14% a 40%: linear promete 2,86x; a curva (base a 25%) entrega 0,71x.
    const off = estimateRevenue('income', B, 1400, 4000, week, null);
    const on = estimateRevenue('income', B, 1400, 4000, week, crisis);
    expect(off).toMatchObject({ cents: 40_000_000, factor_bps: 10_000 });
    expect(on).toMatchObject({ cents: 10_000_000, factor_bps: TAX_BASE_FLOOR_BPS });
    expect(Math.round((on.cents * 100) / applyBps(B, 1400))).toBe(71);
    // A base gravada a 18% já encolheu: volta à base sem resposta antes do fator novo.
    const at18 = applyBps(B, taxBaseFactorBps(1800, CRISIS_INCOME_TAX_BPS));
    expect(estimateRevenue('income', at18, 1800, 1800, week, crisis).cents).toBe(Math.trunc((at18 * 1800) / 10_000));
    // Semana antes da crise: a base não respondeu, o fator entra só pela alíquota nova.
    expect(estimateRevenue('income', B, 1400, 4000, '2027-W02', crisis).cents).toBe(10_000_000);
    // Abaixo da referência, a curva não aumenta a base: igual ao linear.
    expect(estimateRevenue('consumption', B, 1200, 1000, week, crisis)).toEqual({ ...estimateRevenue('consumption', B, 1200, 1000, week, null), ref_bps: CRISIS_CONSUMPTION_TAX_BPS });

    const tax = { income: 14_000_000, consumption: 0, income_base: B, consumption_base: 0, income_capped: false, consumption_capped: false, income_bps: 1400, consumption_bps: 1200, people: 0, workers: 0, by_region: {} };
    const now = { income_tax_bps: 1400, consumption_tax_bps: 1200, spending_weekly_cents: 0, shares_bps: CRISIS_SHARES_BPS };
    const e = [{ kind: 'set_tax_rate' as const, tax: 'income' as const, rate_bps: 4000 }];
    const dOff = billDetail(e, now, govOptions(), { week, tax, revenue: 0, spend: 0 }, null);
    const dOn = billDetail(e, now, govOptions(), { week, tax, revenue: 0, spend: 0 }, crisis);
    expect(dOff.expected).toEqual(['Arrecadação estimada: $ 400.000 por semana (+$ 260.000 vs 2027-W05).']);
    expect(dOn.expected![0]).toBe('Arrecadação estimada: $ 100.000 por semana (-$ 40.000 vs 2027-W05).');
    expect(dOn.expected![1]).toContain('a base encolhe');
  });

  it('B6: a tela estima pela mesma curva do motor, alíquota a alíquota (html/tax_estimate.js)', () => {
    const crisis = { first_week: '2027-W03' };
    for (const tax of ['income', 'consumption'] as const) {
      for (const [base, baseRate, week] of [
        [123_456_700, tax === 'income' ? 1400 : 1200, '2027-W05'],
        [98_765_400, 1800, '2027-W05'],
        [55_555_500, 1000, '2027-W02'],
      ] as const) {
        const laffer = { ref_bps: tax === 'income' ? CRISIS_INCOME_TAX_BPS : CRISIS_CONSUMPTION_TAX_BPS, base_cents: unresponsiveTaxBase(tax, base, baseRate, week, crisis.first_week), curve: TAX_BASE_CURVE, floor_bps: TAX_BASE_FLOOR_BPS };
        for (let bps = 0; bps <= 10_000; bps += 7) {
          expect(nuiEstimate({ base_cents: base, laffer }, bps)).toBe(estimateRevenue(tax, base, baseRate, bps, week, crisis).cents);
          expect(nuiEstimate({ base_cents: base }, bps)).toBe(estimateRevenue(tax, base, baseRate, bps, week, null).cents);
        }
      }
    }
    // O caso medido na revisão: IR de 18% para 40% e consumo de 17% para 40% arrecadam MENOS que hoje.
    for (const [tax, rate] of [['income', 1800], ['consumption', 1700]] as const) {
      const ref = tax === 'income' ? CRISIS_INCOME_TAX_BPS : CRISIS_CONSUMPTION_TAX_BPS;
      const base = applyBps(100_000_000, taxBaseFactorBps(rate, ref));
      const today = Math.trunc((base * rate) / 10_000);
      const it = { base_cents: base, laffer: { ref_bps: ref, base_cents: unresponsiveTaxBase(tax, base, rate, '2027-W05', crisis.first_week), curve: TAX_BASE_CURVE, floor_bps: TAX_BASE_FLOOR_BPS } };
      expect(nuiEstimate(it, 4000)!).toBeLessThan(today);
      expect(nuiEstimate({ base_cents: base }, 4000)!).toBeGreaterThan(2 * today);
    }
  });

  it('saúde fiscal do estado inicial: 1 + 3 + 1 + 5 + 4 + 8 = 22; a nota-alvo é C, pelo déficit de 78%', () => {
    expect(healthParts(seed, 'B-')).toEqual({ cash: 1, arrears: 3, deficit: 1, interest: 5, debt: 4, grade: 8, total: 22 });
    expect(targetGrade(seed)).toEqual({ deficit: 'C', interest: 'B-', debt: 'B-', liquidity: 'B', target: 'C' });
    expect(reviewGrade('B-', 'D')).toEqual({ grade: 'C', outlook: 'negative' });
    expect(reviewGrade('B-', 'C')).toEqual({ grade: 'C', outlook: 'stable' });
    expect(reviewGrade('B-', 'A')).toEqual({ grade: 'B', outlook: 'positive' });
    expect(reviewGrade('B-', 'B-')).toEqual({ grade: 'B-', outlook: 'stable' });
    expect(marketRateBps({ grade: 'B-', outlook: 'negative' })).toBe(GRADE_RATE_BPS['B-'] + NEGATIVE_OUTLOOK_BPS);
    expect(marketRateBps({ grade: 'B-', outlook: 'negative' })).toBe(60);
  });

  it('roteiro: leitura do déficit em B- no K15-B e em B+ no K20-A (superávit); K15-C ($ 200 mi a 0,6%) leva juros, estoque e déficit a C', () => {
    // K15-B: corta $ 1,7 mi por semana, déficit $ 5,6 mi (60% da receita).
    expect(targetGrade({ ...seed, spending_cents: seed.spending_cents - scaled(r, 17) }).deficit).toBe('B-');
    // K20-A: superávit de $ 1 mi por semana.
    expect(targetGrade({ ...seed, spending_cents: r - seed.interest_cents - scaled(r, 10) }).deficit).toBe('B+');
    const extra = scaled(r, 2000);
    const k15c: HealthInputs = { ...seed, debt_cents: debt + extra, interest_cents: seed.interest_cents + applyBps(extra, 60) };
    expect(targetGrade(k15c)).toMatchObject({ deficit: 'C', interest: 'C', debt: 'C', target: 'C' });
    // Com os $ 200 mi no caixa e os atrasados pagos, a liquidez fica cheia, mas a solvência zera:
    // na D que vem depois, a saúde fica abaixo dos 22 do início.
    const paid: HealthInputs = { ...k15c, cash_cents: seed.cash_cents + extra - seed.arrears_cents, arrears_cents: 0, payroll_late_days: 0, supplier_late_days: 0 };
    expect(healthParts(paid, 'C')).toMatchObject({ cash: 10, arrears: 10, deficit: 0, interest: 0, debt: 0 });
    expect(healthParts(paid, 'D').total).toBeLessThan(22);
    // Estoque acima de 90 semanas de receita (≈ $ 840 mi no roteiro) é D.
    expect(targetGrade({ ...seed, debt_cents: scaled(r, 8500) }).debt).toBe('D');
  });

  it('liquidez: fornecedor com mais de 30 dias é C (K14-A); folha com 45 dias, D', () => {
    expect(targetGrade({ ...seed, supplier_late_days: 31 }).liquidity).toBe('C');
    expect(targetGrade({ ...seed, payroll_late_days: 45 }).liquidity).toBe('D');
    expect(targetGrade({ ...seed, arrears_cents: 0, payroll_late_days: 0, supplier_late_days: 0 }).liquidity).toBe('A');
  });

  it('folha mensal: vence no fechamento da semana do dia 5; teto de emissão pela nota', () => {
    expect(isPaydayWeek(weekByPeriod('2027-W05'))).toBe(true); // 1 a 7 de fevereiro
    expect(isPaydayWeek(weekByPeriod('2027-W04'))).toBe(false);
    expect(paydayWeekFrom(weekByPeriod('2027-W06')).period).toBe('2027-W09'); // 1 a 7 de março
    expect(isPaydayWeek(weekByPeriod('2026-W53'))).toBe(false); // 28/12 a 3/1
    expect(isPaydayWeek(weekByPeriod('2027-W01'))).toBe(true); // 4 a 10 de janeiro
    expect(issueCapCents('B-', r)).toBe(22 * r);
    expect(issueCapCents('C', r)).toBe(8 * r);
    expect(issueCapCents('D', r)).toBe(0);
  });
});

describe('estado quebrado: seed, fechamento, nota e painel', () => {
  let revenueRef = 0;
  let seedBond = 0;

  it('flag desligada: o tesouro fecha como antes (gov:spend, nenhuma linha da crise)', async () => {
    expect((await close(GOV_OFF, at(2)))!.week).toBe(P(1));
    expect((await keyLines(`gov:spend:${P(1)}:%`)).rows).toHaveLength(4);
    expect(await count(`SELECT count(*) AS n FROM gov_crisis_weeks`)).toBe(0);
  });

  it('seed idempotente: caixa, dívida, atrasados e nota B- negativa, em proporção à receita do modelo', async () => {
    const before = await balance();
    await setClock(CRISIS_VT);
    // Decreto aprovado antes do seed, valendo de P(5): a linha da crise passa a cobri-lo (alerta).
    const pending = (
      await pool.query<{ id: string }>(
        `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
         SELECT $1, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, 'decree:antes_da_crise' FROM fiscal_params ORDER BY id DESC LIMIT 1
         RETURNING id`,
        [P(5)],
      )
    ).rows[0]!;
    expect(await crisisSeeded(pool)).toBe(false);
    const first = await seedFiscalCrisis(pool, GOV);
    expect(await crisisSeeded(pool)).toBe(true);
    expect(first).toMatchObject({ already: false, first_week: P(3) });
    revenueRef = first.revenue_ref_cents!;
    expect(revenueRef).toBeGreaterThan(0);
    const counts = async () =>
      Promise.all(
        ['gov_fiscal_crisis', 'gov_bonds', 'gov_payables', 'gov_credit_ratings', 'fiscal_params', 'ledger_transactions'].map((t) => count(`SELECT count(*) AS n FROM ${t}`)),
      );
    const once = await counts();
    expect(await seedFiscalCrisis(pool, GOV)).toEqual({ already: true });
    expect(await counts()).toEqual(once);

    // Caixa: -18/9,3 da receita semanal; o lançamento de abertura leva o saldo até lá.
    const cash = scaled(revenueRef, CRISIS_SCALE.cash);
    expect(await balance()).toBe(-cash);
    expect(first.opening_cents).toBe(before + cash);
    expect(first).toMatchObject({ previous_balance_cents: before, shadowed_fiscal_params: 1 });
    const alert = (await pool.query(`SELECT detail FROM system_alerts WHERE kind = 'gov.fiscal_crisis_seeded'`)).rows;
    expect(alert).toHaveLength(1);
    expect(alert[0].detail).toMatchObject({
      first_week: P(3),
      previous_balance_cents: before,
      opening_cents: before + cash,
      shadowed_fiscal_params: [{ id: Number(pending.id), valid_from_week: P(5), caused_by: 'decree:antes_da_crise' }],
    });
    expect((await fiscalParamsFor(pool, P(5)))!.caused_by).toBe('seed:gov:crisis');
    // Linha fiscal da crise: 14% / 12% e custeio 13,8/9,3, valendo da semana seguinte ao seed.
    const fiscal = (await fiscalParamsFor(pool, P(3)))!;
    expect(fiscal).toMatchObject({ income_tax_bps: 1400, consumption_tax_bps: 1200, spending_weekly_cents: scaled(revenueRef, CRISIS_SCALE.spending), caused_by: 'seed:gov:crisis' });
    expect((await fiscalParamsFor(pool, P(2)))!.caused_by).toBe('seed:gov:fiscal');
    // Dívida: 620/9,3 da receita, 0,45% por semana.
    const bond = (await pool.query(`SELECT id, principal_cents, rate_bps_week, grade, issued_week FROM gov_bonds`)).rows[0];
    expect(Number(bond.principal_cents)).toBe(scaled(revenueRef, CRISIS_SCALE.debt));
    expect(bond).toMatchObject({ rate_bps_week: 45, grade: 'B-', issued_week: P(2) });
    seedBond = Number(bond.id);
    // Atrasados: folha de saúde e segurança (9 dias) e fornecedores das quatro áreas (15 dias).
    const pay = (await pool.query(`SELECT kind, area, amount_cents, due_virtual FROM gov_payables ORDER BY id`)).rows;
    const payroll = pay.filter((p) => p.kind === 'payroll');
    expect(payroll.map((p) => p.area)).toEqual(['health', 'security']);
    expect(payroll.reduce((s, p) => s + Number(p.amount_cents), 0)).toBe(scaled(revenueRef, CRISIS_SCALE.payroll));
    expect(payroll.every((p) => CRISIS_VT.getTime() - p.due_virtual.getTime() === 9 * DAY)).toBe(true);
    const suppliers = pay.filter((p) => p.kind === 'supplier');
    expect(suppliers).toHaveLength(4);
    expect(suppliers.reduce((s, p) => s + Number(p.amount_cents), 0)).toBe(scaled(revenueRef, CRISIS_SCALE.suppliers));
    expect(pay.every((p) => Number(p.amount_cents) % 100 === 0)).toBe(true);
    // Nota B-, perspectiva negativa, saúde 22; revisão em 12 dias.
    const rating = (await pool.query(`SELECT review_no, grade, outlook, fiscal_health, next_review_virtual FROM gov_credit_ratings`)).rows;
    expect(rating).toEqual([{ review_no: 0, grade: 'B-', outlook: 'negative', fiscal_health: 22, next_review_virtual: new Date(CRISIS_VT.getTime() + 12 * DAY) }]);
    const state = (await crisisState(pool, CRISIS_VT))!;
    expect(state).toMatchObject({ health: 22, payroll_max_days: 9, supplier_max_days: 15, cash_cents: -cash });
  });

  it('painel: Resumo e Fiscal mostram caixa, dívida, nota e atrasados (só acrescenta)', async () => {
    const summary = await act('panel.view');
    const rows = rowsOf(summary);
    expect(summary.sections.map((s) => s.title)).toContain('Contas do estado');
    expect(summary.sections.map((s) => s.title)).toContain('Tesouro do estado');
    expect(rows).toContain('Nota de crédito: B-, perspectiva negativa');
    expect(rows).toContain('Saúde fiscal: 22 de 100');
    expect(rows.some((r) => /^Folha atrasada: \$ [\d.]+ \(9 dias\)$/.test(r))).toBe(true);
    expect(rows.some((r) => /^Fornecedores vencidos: \$ [\d.]+ \(até 15 dias\)$/.test(r))).toBe(true);
    const fiscal = await act('panel.view', { view: 'fiscal' });
    expect(rowsOf(fiscal)).toContain('Taxa de títulos novos: 0,60% por semana');
    expect(fiscal.options.some((o) => o.action === 'debt.issue')).toBe(true);
    expect(fiscal.options.some((o) => o.action === 'budget.decree')).toBe(true);
    expect(rowsOf(fiscal)).toContain('Nota que os números pedem hoje: C (déficit)');
    // Gabinete v2: o data passa no esquema do contrato (act confere) e ninguém gravou data inválido.
    for (const p of [summary, fiscal]) {
      const blocks = p.data!.blocks;
      const titles = blocks.map((b) => b.title);
      expect(new Set(titles).size).toBe(titles.length);
      const crisis = blocks.find((b) => b.kind === 'kpis' && b.title === 'Crise fiscal');
      expect(crisis).toBeDefined();
      const items = Object.fromEntries((crisis as { items: Array<{ key: string; good?: string; value?: number }> }).items.map((i) => [i.key, i]));
      expect(items.cash!.good).toBe('up');
      expect(items.fiscal_health).toMatchObject({ good: 'up', value: 22 });
      expect(items.arrears!.good).toBe('down');
      expect(items.debt!.good).toBeUndefined();
    }
    expect(await count(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.panel_data_invalid'`)).toBe(0);
  });

  it('semana antes da primeira da crise fecha normal; a primeira paga juros, folha antes de fornecedor, no limite', async () => {
    const w2 = (await close(GOV))!;
    expect(w2.week).toBe(P(2));
    expect(w2.crisis).toBeUndefined();
    expect((await keyLines(`gov:spend:${P(2)}:%`)).rows).toHaveLength(4);

    // Com a crise semeada e a flag desligada, P(3) ainda fecharia normal (transação desfeita).
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const off = await closeTreasuryWeek(c, at(7), GOV_OFF);
      expect(off!.crisis).toBeUndefined();
      expect((await c.query(`SELECT 1 FROM ledger_transactions WHERE idempotency_key LIKE $1`, [`gov:spend:${P(3)}:%`])).rows).toHaveLength(4);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }

    const w3 = (await close(GOV))!;
    expect(w3.week).toBe(P(3));
    const s = w3.crisis!;
    expect(s.revenue).toBe(Object.values(w3.cohort_tax).reduce((a, b) => a + b, 0));
    // Juros do título do seed: 0,45% do principal, sempre pago.
    const debt = scaled(revenueRef, CRISIS_SCALE.debt);
    expect(s.interest).toBe(applyBps(debt, 45));
    expect((await keyLines(`gov:interest:${P(3)}:%`)).rows).toEqual([{ key: `gov:interest:${P(3)}:${seedBond}`, amount: String(-applyBps(debt, 45)) }]);
    // Nenhum gov:spend na semana da crise: o custeio virou contas a pagar, por área.
    expect((await keyLines(`gov:spend:${P(3)}:%`)).rows).toEqual([]);
    const fiscal = (await fiscalParamsFor(pool, P(3)))!;
    const comp = (await pool.query(`SELECT area, sum(amount_cents)::bigint AS s FROM gov_payables WHERE week = $1 GROUP BY area`, [P(3)])).rows;
    const spend = spendOf(fiscal);
    expect(Object.fromEntries(comp.map((r) => [r.area, Number(r.s)]))).toEqual(spend);
    const payrollOf = (await pool.query(`SELECT area, amount_cents, due_virtual FROM gov_payables WHERE week = $1 AND kind = 'payroll'`, [P(3)])).rows;
    expect(payrollOf.every((r) => Number(r.amount_cents) === applyBps(spend[r.area as 'health'], 6000))).toBe(true);
    // Folha de P(3) (25 a 31 de janeiro) vence no dia de pagamento: o fechamento de P(4) (semana do dia 5).
    expect(payrollOf.every((r) => r.due_virtual.getTime() === weekInstant(weekByPeriod(P(4))).getTime())).toBe(true);
    expect(s.open_payroll_cents).toBeGreaterThan(0);
    expect(s.payroll_overdue_cents).toBe(0);
    // Limite do cheque especial nunca furado; a fila não pula: aberta uma folha, nenhum fornecedor foi pago.
    const marker = (await pool.query(`SELECT overdraft_limit_cents FROM gov_fiscal_crisis`)).rows[0];
    expect(s.balance).toBe(await balance());
    expect(s.balance).toBeGreaterThanOrEqual(-Number(marker.overdraft_limit_cents));
    const paid = (await pool.query(`SELECT id, kind, amount_cents FROM gov_payables WHERE paid_week = $1 ORDER BY id`, [P(3)])).rows;
    expect(paid.map((r) => Number(r.id))).toEqual([...s.paid].sort((a, b) => a - b));
    // A fila paga o que venceu: com folha vencida aberta, nenhum fornecedor foi pago.
    const open = (await pool.query(`SELECT kind FROM gov_payables WHERE paid_virtual IS NULL AND due_virtual <= $1`, [weekInstant(weekByPeriod(P(3)))])).rows;
    if (open.some((r) => r.kind === 'payroll')) expect(paid.every((r) => r.kind === 'payroll')).toBe(true);
    // As folhas do seed (9 dias antes do seed) saem pagas no primeiro fechamento: o atraso total
    // passa de 2 semanas, mas o do governo do jogador (desde o início de P(3)) é de 6 dias: sem
    // penalidade herdada, nenhuma pesquisa nova.
    expect(s.payroll_paid_late_days).toBe(Math.floor((weekByPeriod(P(3)).end.getTime() - 1 - (CRISIS_VT.getTime() - 9 * DAY)) / DAY));
    expect(s.payroll_penalty_days).toBe(6);
    expect(s.penalties.find((p) => p.kind === 'payroll_late')!.days).toBe(6);
    expect(s.penalty_effect).toBeUndefined();
    expect(await count(`SELECT count(*) AS n FROM opinion_snapshots WHERE week = $1`, [P(3)])).toBe(0);
    // Revisão da nota: venceu (seed + 12 dias ≤ fim de P(3)); pelo déficit (custeio + juros > receita
    // em 78%), o alvo é C, e a nota desce um degrau: B- negativa → C (roteiro, dia 12).
    expect(s.review).toMatchObject({ review_no: 1, grade: 'C', outlook: 'stable', target: 'C' });
    const review = (await pool.query(`SELECT review_no, grade, outlook, inputs, next_review_virtual FROM gov_credit_ratings WHERE review_no = 1`)).rows[0];
    const inputs = review.inputs as HealthInputs;
    expect(review).toMatchObject({ review_no: 1, ...reviewGrade('B-', targetGrade(inputs).target) });
    expect(review.inputs.reads).toEqual(targetGrade(inputs));
    expect(inputs.interest_cents).toBe(applyBps(debt, 45));
    expect(review.inputs.cash_cents).toBe(s.balance);
    expect(review.next_review_virtual).toEqual(new Date(CRISIS_VT.getTime() + 26 * DAY));
    expect(await count(`SELECT count(*) AS n FROM gov_crisis_weeks WHERE week = $1`, [P(3)])).toBe(1);

    // E6 exata (com o caixa inicial na primeira semana da crise) e E1/E5 da economia intactas.
    for (const w of [P(2), P(3)]) {
      const e6 = await withTransaction(pool, (c2) => computeTreasuryCheck(c2, w));
      expect(e6.detail).toMatchObject({ bad_family: [], spend: [], crisis: [], cohort_tax: [] });
      expect(e6.ok).toBe(true);
      const econ = await withTransaction(pool, (c2) => computeEconomyCheck(c2, w, ECON));
      expect(econ.detail.e1).toEqual([]);
      expect(econ.detail.e5).toMatchObject({ issued: 0, sunk: 0, other: 0 });
    }
    expect((await keyLines(`gov:opening:${P(3)}:cash`)).rows).toHaveLength(1);
  });

  it('emissão de títulos: taxa da nota, dinheiro no fechamento da semana, juros na seguinte; teto e E6', async () => {
    await setClock(new Date(at(4).getTime() + 3_600_000));
    const rating = (await pool.query(`SELECT grade, outlook FROM gov_credit_ratings ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(rating.grade).toBe('C');
    // Nota C: até a próxima revisão cabem 8 semanas da receita atual.
    const state = (await crisisState(pool, at(4)))!;
    expect(state.issue_cap_cents).toBe(8 * state.revenue_cents);
    const max = issueMaxDollars(state);
    expect(max).toBe(Math.floor(state.issue_cap_cents / 100));
    const tooMuch = await act('debt.issue', { amount: max + 1 });
    expect(tooMuch.notice?.code).toBe('out_of_range');
    // Meia semana de receita: alivia, mas não tira o estado da crise.
    const amount = Math.max(1, Math.floor(max / 20));
    const ok = await act('debt.issue', { amount });
    expect(ok.notice?.code).toBe('ok');
    const bond = (await pool.query(`SELECT id, series, principal_cents, rate_bps_week, issued_week FROM gov_bonds WHERE series <> 'seed'`)).rows;
    expect(bond).toHaveLength(1);
    expect(bond[0]).toMatchObject({ principal_cents: String(amount * 100), rate_bps_week: marketRateBps(rating), issued_week: P(4) });
    // A soma desde a revisão respeita o teto.
    const second = await act('debt.issue', { amount: max - amount + 1 });
    expect(second.notice?.code).toBe('out_of_range');

    const w4 = (await close(GOV))!;
    // P(4) fechou com o relógio ainda em P(4): a emissão seguinte entra na semana aberta, P(5).
    const late = await act('debt.issue', { amount: 1 });
    expect(late.notice?.code).toBe('ok');
    const lateBond = (await pool.query(`SELECT series, issued_week FROM gov_bonds WHERE principal_cents = 100`)).rows;
    expect(lateBond).toEqual([expect.objectContaining({ issued_week: P(5) })]);
    expect(w4.week).toBe(P(4));
    expect(w4.crisis!.bonds_cash).toBe(amount * 100);
    expect((await keyLines(`gov:bond:${P(4)}:%`)).rows).toEqual([{ key: `gov:bond:${P(4)}:${bond[0].series}`, amount: String(amount * 100) }]);
    expect(w4.crisis!.interest).toBe(applyBps(scaled(revenueRef, CRISIS_SCALE.debt), 45));
    const w5 = (await close(GOV))!;
    expect(w5.crisis!.bonds_cash).toBe(100);
    expect((await keyLines(`gov:bond:${P(5)}:%`)).rows).toEqual([{ key: `gov:bond:${P(5)}:${lateBond[0].series}`, amount: '100' }]);
    expect(w5.crisis!.interest).toBe(applyBps(scaled(revenueRef, CRISIS_SCALE.debt), 45) + applyBps(amount * 100, bond[0].rate_bps_week));
    // Segunda revisão: 14 dias depois da primeira (fim de P(5) ≥ seed + 26 dias).
    expect(w5.crisis!.review?.review_no).toBe(2);
    for (const w of [P(4), P(5)]) {
      const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, w));
      expect(e6.detail.crisis).toEqual([]);
      expect(e6.ok).toBe(true);
    }
  });

  it('atraso de folha: a fila acumula, a folha atrasada entra nos dias de atraso e na saúde fiscal', async () => {
    const w6 = (await close(GOV))!;
    expect(w6.week).toBe(P(6));
    const state = (await crisisState(pool, weekByPeriod(P(6)).end))!;
    const end = weekByPeriod(P(6)).end;
    const open = (await pool.query(`SELECT kind, amount_cents, due_virtual FROM gov_payables WHERE paid_virtual IS NULL`)).rows;
    expect(state.payroll_open_cents).toBe(open.filter((r) => r.kind === 'payroll').reduce((s, r) => s + Number(r.amount_cents), 0));
    expect(state.payroll_overdue_cents).toBe(open.filter((r) => r.kind === 'payroll' && r.due_virtual < end).reduce((s, r) => s + Number(r.amount_cents), 0));
    expect(state.supplier_open_cents).toBe(open.filter((r) => r.kind === 'supplier').reduce((s, r) => s + Number(r.amount_cents), 0));
    // O déficit não tem quem pague. A folha vem primeiro na fila: a do mês venceu no dia 5 (fechamento
    // de P(4)) e saiu paga no fechamento seguinte, 7 dias depois (abaixo dos 8 da penalidade); quem
    // acumula são os fornecedores, semana a semana.
    const p5 = (await pool.query(`SELECT detail FROM gov_crisis_weeks WHERE week = $1`, [P(5)])).rows[0].detail;
    expect(p5.payroll_paid_late_days).toBe(7);
    expect(p5.penalty_effect).toBeUndefined();
    const supplierWeek = Object.values(spendOf((await fiscalParamsFor(pool, P(6)))!)).reduce((t, v) => t + v - applyBps(v, 6000), 0);
    expect(state.supplier_open_cents).toBeGreaterThanOrEqual(2 * supplierWeek);
    expect(state.supplier_max_days).toBeGreaterThanOrEqual(14);
    expect(state.health).toBeLessThan(22);
    const detail = (await pool.query(`SELECT detail FROM gov_crisis_weeks WHERE week = $1`, [P(6)])).rows[0].detail;
    expect(detail.penalties.some((p: { kind: string }) => p.kind === 'supplier_late')).toBe(true);
    expect(detail.reads).toMatchObject({ deficit: 'C', target: 'C' });
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, P(6)));
    expect(e6.ok).toBe(true);
    // O painel mostra a semana da crise com o que foi pago (contas + juros), não gov:spend = 0.
    const fiscal = await act('panel.view', { view: 'fiscal' });
    const paidOut = w6.crisis!.paid_cents + w6.crisis!.interest;
    expect(rowsOf(fiscal).some((r) => r.startsWith(`${P(6)}: `) && r.includes(`/ $ ${String(Math.trunc(paidOut / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} /`))).toBe(true);
    // E no Gabinete v2: a despesa e o resultado da semana são os da crise (não gov:spend = 0).
    const kpis = fiscal.data!.blocks.find((b) => b.kind === 'kpis' && b.title === 'Contas do estado') as { items: Array<{ key: string; value?: number; trend?: Array<{ x: string; v: number }> }> };
    const spendKpi = kpis.items.find((i) => i.key === 'spend')!;
    expect(spendKpi.value).toBe(paidOut);
    expect(spendKpi.trend!.at(-1)).toEqual({ x: P(6).slice(5), v: paidOut });
    expect(kpis.items.find((i) => i.key === 'result')!.value).toBe(w6.crisis!.revenue - paidOut);
    const series = fiscal.data!.blocks.find((b) => b.kind === 'series' && b.title === 'Receita e despesa por semana') as { lines: Array<{ key: string; points: Array<{ x: string; v: number }> }> };
    expect(series.lines.find((l) => l.key === 'spend')!.points.at(-1)).toEqual({ x: P(6).slice(5), v: paidOut });
  });

  it('B6: a Receita leva a curva da crise em cada imposto; a 40% a tela estima menos que a arrecadação de hoje', async () => {
    const revenue = await act('panel.view', { view: 'revenue' });
    const taxes = revenue.data!.blocks.find((b) => b.kind === 'taxes') as { week: string; items: Array<TaxItem & { key: 'income' | 'consumption'; rate_bps: number; revenue_cents: number }> };
    expect(taxes.week).toBe(P(6));
    for (const it of taxes.items) {
      expect(it.laffer).toEqual({ ref_bps: it.key === 'income' ? CRISIS_INCOME_TAX_BPS : CRISIS_CONSUMPTION_TAX_BPS, base_cents: expect.any(Number), curve: TAX_BASE_CURVE, floor_bps: TAX_BASE_FLOOR_BPS });
      // Hoje (alíquota da semana), a tela reproduz a arrecadação gravada (a menos do arredondamento por
      // região, que o fechamento faz e a estimativa sobre a base total não); a 40%, fica abaixo dela.
      expect(Math.abs(nuiEstimate(it, it.rate_bps)! - it.revenue_cents)).toBeLessThan(1_000);
      expect(nuiEstimate(it, 4000)!).toBeLessThan(it.revenue_cents);
      expect(nuiEstimate(it, 4000)).toBe(estimateRevenue(it.key, it.base_cents!, it.rate_bps, 4000, P(6), { first_week: P(3) }).cents);
    }
    expect(await count(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.panel_data_invalid'`)).toBe(0);
  });

  it('penalidade de folha atrasada: pesada pelos servidores (renda média inteira, baixa metade, alta nada)', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const effect = await approvalPenalty(c, { week: P(10), vt: weekByPeriod(P(10)).end, penalties: [{ kind: 'payroll_late', days: 22, amount_cents: 100 }] });
      expect(effect).toEqual({ approval_points: -3, by_band: { low: 1, mid: 3, high: 0 }, snapshots: 9 });
      const polls = (
        await c.query(
          `SELECT n.income_band, n.approval AS now, n.inputs, o.approval AS before FROM opinion_snapshots n
             JOIN LATERAL (SELECT approval FROM opinion_snapshots o WHERE o.region_code = n.region_code AND o.income_band = n.income_band AND o.week < $1
                            ORDER BY o.week DESC LIMIT 1) o ON true
            WHERE n.week = $1`,
          [P(10)],
        )
      ).rows;
      expect(polls).toHaveLength(9);
      const drop = { low: 1, mid: 3, high: 0 } as Record<string, number>;
      expect(polls.every((r) => r.now === Math.max(-100, r.before - drop[r.income_band]!) && r.inputs.crisis_penalty === drop[r.income_band])).toBe(true);
      // Atraso de 7 dias (ou menos) não mexe na pesquisa.
      expect(await approvalPenalty(c, { week: P(11), vt: weekByPeriod(P(11)).end, penalties: [{ kind: 'payroll_late', days: 7, amount_cents: 100 }] })).toBeUndefined();
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('penalidade não passa por cima de pesquisa já gravada na semana: alerta, nada gravado', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
         SELECT region_code, income_band, $1, approval, inputs, rules_version, 'tick:poll:test' FROM opinion_snapshots WHERE week = $2`,
        [P(9), P(0)],
      );
      const effect = await approvalPenalty(c, { week: P(9), vt: weekByPeriod(P(9)).end, penalties: [{ kind: 'payroll_late', days: 15, amount_cents: 100 }] });
      expect(effect).toEqual({ approval_points: -2, by_band: { low: 1, mid: 2, high: 0 }, snapshots: 0, skipped_existing: 9 });
      expect((await c.query(`SELECT detail FROM system_alerts WHERE kind = 'gov.crisis_penalty_not_applied'`)).rows[0].detail).toMatchObject({ week: P(9), points: 2 });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('E6 acusa família da crise fora do modo crise e pagamento sem conta paga', async () => {
    expect((await withTransaction(pool, (c) => computeTreasuryCheck(c, P(1)))).ok).toBe(true);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const treasury = await treasuryAccountId(c);
      const vt = weekByPeriod(P(1)).end;
      await sinkToWorld(c, { idempotency_key: `gov:pay:${P(1)}:999`, description: 'x', caused_by: 'task:x', virtual_time: vt, account: { account_id: treasury }, amount_cents: 100 });
      await sinkToWorld(c, { idempotency_key: `gov:pay:${P(6)}:999`, description: 'x', caused_by: 'task:x', virtual_time: vt, account: { account_id: treasury }, amount_cents: 200 });
      const off = await computeTreasuryCheck(c, P(1));
      expect(off.ok).toBe(false);
      expect(off.detail.crisis).toEqual([{ item: `gov:pay:${P(1)}:999`, expected: 0, actual: -100 }]);
      const on = await computeTreasuryCheck(c, P(6));
      expect(on.ok).toBe(false);
      expect(on.detail.crisis).toEqual([{ item: `gov:pay:${P(6)}:999`, expected: 0, actual: -200 }]);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
