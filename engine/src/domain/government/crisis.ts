import type { PoolClient } from '../../db.js';
import { nextWeek, weekOf, type Week } from '../economy/weeks.js';
import { getBalance, issueFromWorld, sinkToWorld } from '../ledger/index.js';
import { worldVirtualTime } from '../population/index.js';
import { applyBps, floor100, mulDiv } from './math.js';
import { AREAS, MUNICIPALITIES, type Area, type GovOptions } from './options.js';
import { cohortBases, currentCells, treasuryAccountId } from './seed.js';
import { withTransaction, type Pool } from '../../db.js';
import { treasuryBalance } from './panel.js';

/**
 * Estado quebrado, base econômica (roteiro v1, §2 e §10.1 itens 1 a 3; flag LW_GOV_FISCAL_CRISIS).
 *
 *  1. Caixa e folha: o tesouro aceita saldo negativo até o limite do cheque especial. O custeio de
 *     cada área vira contas a pagar (folha e fornecedores) com vencimento no fechamento da semana;
 *     o tesouro paga na ordem folha → fornecedores, da mais antiga para a mais nova, enquanto cabe no
 *     limite. A que não cabe fica aberta: atraso em dias, no ledger só quando paga (gov:pay:).
 *  2. Dívida e juros: estoque de títulos (gov_bonds), juros semanais pela taxa gravada na emissão,
 *     pagos sempre no fechamento (serviço da dívida, gov:interest:); título novo entra no caixa no
 *     fechamento da semana em que foi emitido (gov:bond:), com a taxa de mercado da nota.
 *  3. Nota de crédito (A a D) com perspectiva, revista a cada 14 dias virtuais; muda a taxa dos
 *     títulos novos. Índice de saúde fiscal 0 a 100 (caixa, dívida/receita, atrasados e nota).
 *
 * Tudo em centavos inteiros. Os valores do roteiro estão em milhões de dólares sobre uma receita de
 * $ 9,3 mi por semana; o motor mantém AS PROPORÇÕES sobre a receita semanal do modelo (as coortes
 * atuais com as alíquotas da crise), para a crise ter o mesmo peso em qualquer população.
 */

export const CRISIS_CAUSE = 'seed:gov:crisis';
export const GRADES = ['A', 'B+', 'B', 'B-', 'C', 'D'] as const;
export type Grade = (typeof GRADES)[number];
export type Outlook = 'positive' | 'stable' | 'negative';

/** Taxa semanal de título novo por nota (bps por semana); perspectiva negativa soma 15 (0,15 pp). */
export const GRADE_RATE_BPS: Record<Grade, number> = { A: 20, 'B+': 30, B: 38, 'B-': 45, C: 60, D: 90 };
export const NEGATIVE_OUTLOOK_BPS = 15;
const GRADE_PART: Record<Grade, number> = { A: 25, 'B+': 20, B: 15, 'B-': 10, C: 5, D: 0 };

/** Roteiro §2: imposto de renda 14%, consumo 12%; custeio por área (saúde 3,9; segurança 3,6; educação 3,4; infra 2,9). */
export const CRISIS_INCOME_TAX_BPS = 1400;
export const CRISIS_CONSUMPTION_TAX_BPS = 1200;
export const CRISIS_SHARES_BPS: Record<Area, number> = { security: 2609, health: 2826, education: 2464, infrastructure: 2101 };

/**
 * Proporções do roteiro, em décimos de milhão sobre a receita semanal (93 = $ 9,3 mi): custeio 13,8;
 * caixa -18; dívida 620; fornecedores vencidos 11; folha atrasada 2,2; limite do cheque especial 25.
 */
export const CRISIS_SCALE = { revenue: 93, spending: 138, cash: 180, debt: 6200, suppliers: 110, payroll: 22, overdraft: 250 } as const;
export const PAYROLL_SHARE_BPS = 6000;
export const SEED_BOND_RATE_BPS = 45;
export const SEED_PAYROLL_LATE_DAYS = 9;
export const SEED_SUPPLIER_LATE_DAYS = 15;
export const REVIEW_FIRST_DAYS = 12;
export const REVIEW_EVERY_DAYS = 14;
/** Atraso de folha (dias) a partir do qual a aprovação cai (gancho mínimo de penalidade). */
export const PAYROLL_PENALTY_DAYS = 7;

const DAY = 86_400_000;
type Db = Pick<PoolClient, 'query'>;

export const scaled = (revenue: number, n: number) => floor100(mulDiv(revenue, n, CRISIS_SCALE.revenue));

// --------------------------------------------------------------------------------------------
// Leituras
// --------------------------------------------------------------------------------------------

export interface CrisisMarker {
  first_week: string;
  revenue_ref_cents: number;
  overdraft_limit_cents: number;
  payroll_share_bps: number;
  opening_cents: number;
  virtual_time: Date;
}

export async function crisisMarker(client: Db): Promise<CrisisMarker | null> {
  const { rows } = await client.query<{
    first_week: string;
    revenue_ref_cents: string;
    overdraft_limit_cents: string;
    payroll_share_bps: number;
    opening_cents: string;
    virtual_time: Date;
  }>('SELECT first_week, revenue_ref_cents, overdraft_limit_cents, payroll_share_bps, opening_cents, virtual_time FROM gov_fiscal_crisis');
  const r = rows[0];
  return r
    ? {
        first_week: r.first_week,
        revenue_ref_cents: Number(r.revenue_ref_cents),
        overdraft_limit_cents: Number(r.overdraft_limit_cents),
        payroll_share_bps: r.payroll_share_bps,
        opening_cents: Number(r.opening_cents),
        virtual_time: r.virtual_time,
      }
    : null;
}

export interface Rating {
  review_no: number;
  grade: Grade;
  outlook: Outlook;
  fiscal_health: number;
  week: string;
  next_review_virtual: Date;
}

export async function currentRating(client: Db): Promise<Rating | null> {
  const { rows } = await client.query<Rating>(
    'SELECT review_no, grade, outlook, fiscal_health, week, next_review_virtual FROM gov_credit_ratings ORDER BY id DESC LIMIT 1',
  );
  return rows[0] ?? null;
}

export interface Bond {
  id: number;
  series: string;
  principal_cents: number;
  rate_bps_week: number;
  issued_week: string;
}

/** Títulos em circulação até a semana `week` (inclusive). Sem resgate nesta versão. */
export async function bondsUpTo(client: Db, week: string | null): Promise<Bond[]> {
  const { rows } = await client.query<{ id: string; series: string; principal_cents: string; rate_bps_week: number; issued_week: string }>(
    `SELECT id, series, principal_cents, rate_bps_week, issued_week FROM gov_bonds WHERE $1::text IS NULL OR issued_week <= $1 ORDER BY id`,
    [week],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), principal_cents: Number(r.principal_cents) }));
}

export interface Payable {
  id: number;
  kind: 'payroll' | 'supplier';
  area: Area;
  week: string;
  amount_cents: number;
  due_virtual: Date;
}

export async function openPayables(client: Db): Promise<Payable[]> {
  const { rows } = await client.query<Payable & { id: string; amount_cents: string }>(
    `SELECT id, kind, area, week, amount_cents, due_virtual FROM gov_payables WHERE paid_virtual IS NULL
      ORDER BY CASE kind WHEN 'payroll' THEN 0 ELSE 1 END, due_virtual, id`,
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), amount_cents: Number(r.amount_cents) }));
}

export const daysLate = (due: Date, at: Date) => Math.max(0, Math.floor((at.getTime() - due.getTime()) / DAY));

export interface HealthInputs {
  cash_cents: number;
  debt_cents: number;
  arrears_cents: number;
  revenue_cents: number;
}

/**
 * Índice de saúde fiscal (0 a 100): quatro partes de 0 a 25. Caixa (zero com o negativo de duas
 * semanas de receita), dívida (zero com 156 semanas de receita, três anos), atrasados (zero com 1,9
 * semana de receita) e a nota. No estado inicial: 1 + 4 + 7 + 10 = 22.
 */
export function healthParts(h: HealthInputs, grade: Grade): { cash: number; debt: number; arrears: number; grade: number; total: number } {
  const r = Math.max(1, h.revenue_cents);
  const cash = h.cash_cents < 0 ? 25 - Math.min(25, mulDiv(-h.cash_cents, 25, 2 * r)) : 25;
  const debt = 25 - Math.min(25, mulDiv(h.debt_cents, 50, 156 * r));
  const arrears = 25 - Math.min(25, mulDiv(h.arrears_cents, 250, 19 * r));
  const g = GRADE_PART[grade];
  return { cash, debt, arrears, grade: g, total: cash + debt + arrears + g };
}

/** Nota-alvo pela base (caixa + dívida + atrasados, 0 a 75). */
export function targetGrade(base: number): Grade {
  if (base >= 60) return 'A';
  if (base >= 45) return 'B+';
  if (base >= 30) return 'B';
  if (base >= 8) return 'B-';
  if (base >= 3) return 'C';
  return 'D';
}

/** Revisão: a nota anda no máximo um degrau em direção ao alvo; a perspectiva aponta o que falta. */
export function reviewGrade(current: Grade, target: Grade): { grade: Grade; outlook: Outlook } {
  const ci = GRADES.indexOf(current);
  const ti = GRADES.indexOf(target);
  const ni = ti < ci ? ci - 1 : ti > ci ? ci + 1 : ci;
  const grade = GRADES[ni]!;
  return { grade, outlook: ti < ni ? 'positive' : ti > ni ? 'negative' : 'stable' };
}

export const marketRateBps = (r: Pick<Rating, 'grade' | 'outlook'>) => GRADE_RATE_BPS[r.grade] + (r.outlook === 'negative' ? NEGATIVE_OUTLOOK_BPS : 0);

export interface CrisisState {
  marker: CrisisMarker;
  rating: Rating | null;
  cash_cents: number;
  debt_cents: number;
  interest_week_cents: number;
  avg_rate_bps: number;
  payroll_open_cents: number;
  supplier_open_cents: number;
  supplier_overdue_cents: number;
  payroll_max_days: number;
  supplier_max_days: number;
  revenue_cents: number;
  health: number;
}

/** Retrato da crise agora (só SELECT; o painel usa). Null sem o marcador. */
export async function crisisState(client: Db, at: Date): Promise<CrisisState | null> {
  const marker = await crisisMarker(client);
  if (!marker) return null;
  const rating = await currentRating(client);
  const cash = (await treasuryBalance(client)).balance;
  const bonds = await bondsUpTo(client, null);
  const debt = bonds.reduce((s, b) => s + b.principal_cents, 0);
  const interest = bonds.reduce((s, b) => s + applyBps(b.principal_cents, b.rate_bps_week), 0);
  const weighted = bonds.reduce((s, b) => s + BigInt(b.principal_cents) * BigInt(b.rate_bps_week), 0n);
  const open = await openPayables(client);
  let payroll = 0;
  let supplier = 0;
  let overdue = 0;
  let pDays = 0;
  let sDays = 0;
  for (const p of open) {
    const d = daysLate(p.due_virtual, at);
    if (p.kind === 'payroll') {
      payroll += p.amount_cents;
      pDays = Math.max(pDays, d);
    } else {
      supplier += p.amount_cents;
      if (p.due_virtual.getTime() < at.getTime()) overdue += p.amount_cents;
      sDays = Math.max(sDays, d);
    }
  }
  const revenue = await lastRevenue(client, marker);
  const health = healthParts({ cash_cents: cash, debt_cents: debt, arrears_cents: payroll + supplier, revenue_cents: revenue }, rating?.grade ?? 'B-').total;
  return {
    marker,
    rating,
    cash_cents: cash,
    debt_cents: debt,
    interest_week_cents: interest,
    avg_rate_bps: debt > 0 ? Number(weighted / BigInt(debt)) : 0,
    payroll_open_cents: payroll,
    supplier_open_cents: supplier,
    supplier_overdue_cents: overdue,
    payroll_max_days: pDays,
    supplier_max_days: sDays,
    revenue_cents: revenue,
    health,
  };
}

/** Receita das coortes da última semana fechada em modo crise; antes disso, a de referência do seed. */
async function lastRevenue(client: Db, marker: CrisisMarker): Promise<number> {
  const { rows } = await client.query<{ revenue: string | null }>(
    `SELECT (detail->>'revenue') AS revenue FROM gov_crisis_weeks ORDER BY week DESC LIMIT 1`,
  );
  const r = Number(rows[0]?.revenue ?? 0);
  return r > 0 ? r : marker.revenue_ref_cents;
}

// --------------------------------------------------------------------------------------------
// Seed do estado inicial (idempotente pelo marcador gov_fiscal_crisis)
// --------------------------------------------------------------------------------------------

export interface CrisisSeedReport {
  already: boolean;
  skipped?: 'no_government';
  first_week?: string;
  revenue_ref_cents?: number;
  opening_cents?: number;
}

/** Receita semanal do modelo com as alíquotas da crise: as coortes atuais, como o gasto_seed. */
export async function modelWeeklyRevenue(client: Db, o: GovOptions): Promise<number> {
  let revenue = 0;
  for (const r of MUNICIPALITIES) {
    const b = cohortBases(r, await currentCells(client, r), o);
    revenue += applyBps(b.consumption, CRISIS_CONSUMPTION_TAX_BPS) + applyBps(b.income, CRISIS_INCOME_TAX_BPS);
  }
  return revenue;
}

/** Divide `total` (múltiplo de 100) pelas fatias, em múltiplos de 100; o resto fica na última. */
function splitByShares(total: number, shares: Array<[Area, number]>): Array<[Area, number]> {
  const out: Array<[Area, number]> = [];
  let left = total;
  shares.forEach(([a, s], i) => {
    const v = i === shares.length - 1 ? left : applyBps(total, s);
    left -= v;
    out.push([a, v]);
  });
  return out;
}

/**
 * Semeia o estado inicial da crise, uma vez (o marcador fica com os valores semeados). Exige o
 * governo semeado (fiscal_params). Grava, com a causa seed:gov:crisis:
 *  - a linha de fiscal_params da crise (alíquotas 14%/12%, custeio e fatias do roteiro), valendo da
 *    semana seguinte (a primeira semana em modo crise);
 *  - o caixa inicial: `gov:opening:<primeira semana>:cash` leva o saldo a -caixa do roteiro;
 *  - o título do estoque inicial (série `seed`, 0,45% por semana), sem lançamento (dívida antiga);
 *  - os atrasados: folha de saúde e segurança com 9 dias e fornecedores das quatro áreas com 15;
 *  - a nota inicial B- com perspectiva negativa e saúde fiscal 22; revisão em 12 dias.
 */
export async function seedFiscalCrisis(pool: Pool, o: GovOptions): Promise<CrisisSeedReport> {
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:treasury'))`);
    if (await crisisMarker(client)) return { already: true };
    const fiscal = await client.query('SELECT 1 FROM fiscal_params LIMIT 1');
    if (!fiscal.rows[0]) return { already: false, skipped: 'no_government' };
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:fiscal_params'))`);

    const vt = await worldVirtualTime(client);
    const seedWeek = weekOf(vt);
    const firstWeek = nextWeek(seedWeek).period;
    const revenue = await modelWeeklyRevenue(client, o);
    if (revenue <= 0) throw new Error('crise fiscal: receita do modelo zero (sem coortes)');
    const spending = scaled(revenue, CRISIS_SCALE.spending);
    const cashTarget = scaled(revenue, CRISIS_SCALE.cash);
    const debt = scaled(revenue, CRISIS_SCALE.debt);
    const suppliers = scaled(revenue, CRISIS_SCALE.suppliers);
    const payroll = scaled(revenue, CRISIS_SCALE.payroll);
    const overdraft = scaled(revenue, CRISIS_SCALE.overdraft);

    await client.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [firstWeek, CRISIS_INCOME_TAX_BPS, CRISIS_CONSUMPTION_TAX_BPS, spending, JSON.stringify(CRISIS_SHARES_BPS), CRISIS_CAUSE],
    );

    const treasury = await treasuryAccountId(client);
    const balance = Number((await getBalance(client, { account_id: treasury })).balance_cents);
    const opening = Math.max(0, balance + cashTarget);
    if (opening > 0) {
      await sinkToWorld(client, {
        idempotency_key: `gov:opening:${firstWeek}:cash`,
        description: 'Caixa inicial do estado quebrado (roteiro v1, §2)',
        caused_by: CRISIS_CAUSE,
        virtual_time: vt,
        account: { account_id: treasury },
        amount_cents: opening,
      });
    }

    await client.query(
      `INSERT INTO gov_bonds (series, principal_cents, rate_bps_week, grade, issued_week, issued_virtual, caused_by)
       VALUES ('seed', $1, $2, 'B-', $3, $4, $5)`,
      [debt, SEED_BOND_RATE_BPS, seedWeek.period, vt, CRISIS_CAUSE],
    );

    // Folha atrasada: saúde e segurança, na proporção do custeio das duas (3,9 : 3,6).
    const payrollHealth = floor100(mulDiv(payroll, 39, 75));
    const late: Array<{ kind: 'payroll' | 'supplier'; area: Area; amount: number; days: number }> = [
      { kind: 'payroll', area: 'health', amount: payrollHealth, days: SEED_PAYROLL_LATE_DAYS },
      { kind: 'payroll', area: 'security', amount: payroll - payrollHealth, days: SEED_PAYROLL_LATE_DAYS },
      ...splitByShares(
        suppliers,
        AREAS.map((a) => [a, CRISIS_SHARES_BPS[a]] as [Area, number]),
      ).map(([area, amount]) => ({ kind: 'supplier' as const, area, amount, days: SEED_SUPPLIER_LATE_DAYS })),
    ];
    for (const p of late) {
      if (p.amount <= 0) continue;
      await client.query(
        `INSERT INTO gov_payables (kind, area, week, amount_cents, due_virtual, caused_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [p.kind, p.area, seedWeek.period, p.amount, new Date(vt.getTime() - p.days * DAY), CRISIS_CAUSE],
      );
    }

    const health = healthParts({ cash_cents: -cashTarget, debt_cents: debt, arrears_cents: payroll + suppliers, revenue_cents: revenue }, 'B-');
    await client.query(
      `INSERT INTO gov_credit_ratings (review_no, grade, outlook, fiscal_health, week, next_review_virtual, inputs, virtual_time, caused_by)
       VALUES (0, 'B-', 'negative', $1, $2, $3, $4::jsonb, $5, $6)`,
      [health.total, seedWeek.period, new Date(vt.getTime() + REVIEW_FIRST_DAYS * DAY), JSON.stringify({ parts: health, seed: true }), vt, CRISIS_CAUSE],
    );

    await client.query(
      `INSERT INTO gov_fiscal_crisis (first_week, revenue_ref_cents, overdraft_limit_cents, payroll_share_bps, opening_cents, detail, virtual_time, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        firstWeek,
        revenue,
        overdraft,
        PAYROLL_SHARE_BPS,
        opening,
        JSON.stringify({ scale: CRISIS_SCALE, spending_weekly_cents: spending, cash_cents: -cashTarget, debt_cents: debt, suppliers_cents: suppliers, payroll_cents: payroll, seed_week: seedWeek.period }),
        vt,
        CRISIS_CAUSE,
      ],
    );
    return { already: false, first_week: firstWeek, revenue_ref_cents: revenue, opening_cents: opening };
  });
}

// --------------------------------------------------------------------------------------------
// Fechamento da semana em modo crise (chamado pelo closeTreasuryWeek, na mesma transação)
// --------------------------------------------------------------------------------------------

export interface CrisisPenalty {
  kind: 'payroll_late' | 'supplier_late';
  days: number;
  amount_cents: number;
}

/** Gancho das penalidades do atraso (a parte seguinte do roteiro liga serviços, greve, etc.). */
export type CrisisPenaltyHook = (client: PoolClient, ctx: { week: string; vt: Date; penalties: CrisisPenalty[] }) => Promise<Record<string, unknown> | void>;

/**
 * Efeito mínimo na aprovação: com folha atrasada 7 dias ou mais (aberta, ou paga atrasada nesta
 * semana), a pesquisa da semana (se ainda não existe) repete a última de cada região e faixa menos
 * 1 ponto por semana de atraso (no máximo 3).
 */
export const approvalPenalty: CrisisPenaltyHook = async (client, { week, penalties }) => {
  const payroll = penalties.find((p) => p.kind === 'payroll_late');
  if (!payroll || payroll.days < PAYROLL_PENALTY_DAYS) return;
  const points = Math.min(3, Math.floor(payroll.days / 7));
  const r = await client.query(
    `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
     SELECT DISTINCT ON (region_code, income_band) region_code, income_band, $1,
            greatest(-100, least(100, approval - $2)),
            jsonb_build_object('from_week', week, 'crisis_payroll_days_late', $3::int, 'crisis_penalty', $2::int),
            rules_version, $4
       FROM opinion_snapshots WHERE week < $1
      ORDER BY region_code, income_band, week DESC
     ON CONFLICT (region_code, income_band, week) DO NOTHING`,
    [week, points, payroll.days, `tick:gov:${week}`],
  );
  return { approval_points: -points, snapshots: r.rowCount ?? 0 };
};

export interface CrisisWeekSummary {
  revenue: number;
  interest: number;
  bonds_cash: number;
  paid: number[];
  paid_cents: number;
  open_payroll_cents: number;
  open_supplier_cents: number;
  /** Maior atraso (dias) das contas que ficaram abertas no fechamento. */
  payroll_max_days: number;
  supplier_max_days: number;
  /** Maior atraso (dias) das contas pagas neste fechamento (pagas depois do vencimento). */
  payroll_paid_late_days: number;
  supplier_paid_late_days: number;
  balance: number;
  health: number;
  penalties: CrisisPenalty[];
  penalty_effect?: Record<string, unknown>;
  review?: { review_no: number; grade: Grade; outlook: Outlook; target: Grade };
}

export async function closeCrisisWeek(
  client: PoolClient,
  ctx: { w: Week; vt: Date; cause: string; treasury: string; revenue: number; spend: Record<Area, number>; marker: CrisisMarker },
  hook: CrisisPenaltyHook = approvalPenalty,
): Promise<CrisisWeekSummary> {
  const { w, vt, cause, treasury, marker } = ctx;
  const s: CrisisWeekSummary = {
    revenue: ctx.revenue,
    interest: 0,
    bonds_cash: 0,
    paid: [],
    paid_cents: 0,
    open_payroll_cents: 0,
    open_supplier_cents: 0,
    payroll_max_days: 0,
    supplier_max_days: 0,
    payroll_paid_late_days: 0,
    supplier_paid_late_days: 0,
    balance: 0,
    health: 0,
    penalties: [],
  };
  const bonds = await bondsUpTo(client, w.period);
  // 2. Juros dos títulos anteriores à semana (sempre pagos: serviço da dívida).
  for (const b of bonds) {
    if (b.issued_week >= w.period) continue;
    const amount = applyBps(b.principal_cents, b.rate_bps_week);
    if (amount <= 0) continue;
    s.interest += amount;
    await sinkToWorld(client, {
      idempotency_key: `gov:interest:${w.period}:${b.id}`,
      description: `Juros do título ${b.series} (${w.period})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: amount,
    });
  }
  // 3. Títulos emitidos na semana: o dinheiro entra no fechamento.
  for (const b of bonds) {
    if (b.issued_week !== w.period) continue;
    s.bonds_cash += b.principal_cents;
    await issueFromWorld(client, {
      idempotency_key: `gov:bond:${w.period}:${b.series}`,
      description: `Emissão do título ${b.series} (${w.period})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: b.principal_cents,
    });
  }
  // 4. Custeio da semana vira contas a pagar, vencendo agora: folha e fornecedores por área.
  for (const a of AREAS) {
    const spend = ctx.spend[a];
    if (spend <= 0) continue;
    const payroll = applyBps(spend, marker.payroll_share_bps);
    for (const [kind, amount] of [['payroll', payroll], ['supplier', spend - payroll]] as const) {
      if (amount <= 0) continue;
      await client.query(
        `INSERT INTO gov_payables (kind, area, week, amount_cents, due_virtual, caused_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [kind, a, w.period, amount, vt, cause],
      );
    }
  }
  // 5. Pagamentos: folha antes de fornecedor, a mais antiga primeiro; para na primeira que não cabe
  //    no limite do cheque especial (a fila não pula ninguém).
  let balance = Number((await getBalance(client, { account_id: treasury })).balance_cents);
  for (const p of await openPayables(client)) {
    if (balance - p.amount_cents < -marker.overdraft_limit_cents) break;
    await sinkToWorld(client, {
      idempotency_key: `gov:pay:${w.period}:${p.id}`,
      description: `Pagamento de ${p.kind === 'payroll' ? 'folha' : 'fornecedores'} de ${p.area} (${p.week})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: p.amount_cents,
    });
    await client.query(`UPDATE gov_payables SET paid_virtual = $2, paid_week = $3 WHERE id = $1`, [p.id, vt, w.period]);
    balance -= p.amount_cents;
    const late = daysLate(p.due_virtual, vt);
    if (p.kind === 'payroll') s.payroll_paid_late_days = Math.max(s.payroll_paid_late_days, late);
    else s.supplier_paid_late_days = Math.max(s.supplier_paid_late_days, late);
    s.paid.push(p.id);
    s.paid_cents += p.amount_cents;
  }
  s.balance = balance;
  for (const p of await openPayables(client)) {
    const d = daysLate(p.due_virtual, vt);
    if (p.kind === 'payroll') {
      s.open_payroll_cents += p.amount_cents;
      s.payroll_max_days = Math.max(s.payroll_max_days, d);
    } else {
      s.open_supplier_cents += p.amount_cents;
      s.supplier_max_days = Math.max(s.supplier_max_days, d);
    }
  }
  // 7. Penalidades (gancho): o maior atraso da semana, de conta aberta ou paga atrasada agora.
  const payrollDays = Math.max(s.payroll_max_days, s.payroll_paid_late_days);
  const supplierDays = Math.max(s.supplier_max_days, s.supplier_paid_late_days);
  if (payrollDays > 0) s.penalties.push({ kind: 'payroll_late', days: payrollDays, amount_cents: s.open_payroll_cents });
  if (supplierDays > 0) s.penalties.push({ kind: 'supplier_late', days: supplierDays, amount_cents: s.open_supplier_cents });
  if (s.penalties.length > 0) {
    const effect = await hook(client, { week: w.period, vt, penalties: s.penalties });
    if (effect) s.penalty_effect = effect;
  }
  // 8. Saúde fiscal e revisão da nota (quando vencida).
  const debt = bonds.reduce((t, b) => t + b.principal_cents, 0);
  const inputs: HealthInputs = {
    cash_cents: balance,
    debt_cents: debt,
    arrears_cents: s.open_payroll_cents + s.open_supplier_cents,
    revenue_cents: s.revenue > 0 ? s.revenue : marker.revenue_ref_cents,
  };
  let rating = await currentRating(client);
  if (rating && rating.next_review_virtual.getTime() <= vt.getTime()) {
    const parts = healthParts(inputs, rating.grade);
    const target = targetGrade(parts.cash + parts.debt + parts.arrears);
    const next = reviewGrade(rating.grade, target);
    const health = healthParts(inputs, next.grade);
    const review_no = rating.review_no + 1;
    await client.query(
      `INSERT INTO gov_credit_ratings (review_no, grade, outlook, fiscal_health, week, next_review_virtual, inputs, virtual_time, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        review_no,
        next.grade,
        next.outlook,
        health.total,
        w.period,
        new Date(rating.next_review_virtual.getTime() + REVIEW_EVERY_DAYS * DAY),
        JSON.stringify({ ...inputs, parts: health, target, previous: rating.grade }),
        vt,
        cause,
      ],
    );
    s.review = { review_no, grade: next.grade, outlook: next.outlook, target };
    rating = await currentRating(client);
  }
  s.health = healthParts(inputs, rating?.grade ?? 'B-').total;
  await client.query(`INSERT INTO gov_crisis_weeks (week, detail, closed_virtual, caused_by) VALUES ($1, $2::jsonb, $3, $4)`, [
    w.period,
    JSON.stringify(s),
    vt,
    cause,
  ]);
  return s;
}

/** Semana em que um título emitido agora entra no caixa: a corrente, nunca antes da primeira em crise. */
export function issueWeekFor(vt: Date, marker: CrisisMarker): string {
  const w = weekOf(vt).period;
  return w < marker.first_week ? marker.first_week : w;
}
