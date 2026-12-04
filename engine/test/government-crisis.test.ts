// Estado quebrado, base econômica (roteiro v1 §2 e §10.1 itens 1 a 3; flag LW_GOV_FISCAL_CRISIS):
// seed idempotente do estado inicial, fechamento com juros e contas a pagar, atraso de folha com
// penalidade na aprovação, revisão da nota, emissão de títulos pelo painel e a E6 da crise.
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { govPanelSchema, type GovPanel } from '../src/bridge/contract.js';
import { withTransaction, type Pool } from '../src/db.js';
import { closeCohortWeek, computeEconomyCheck, economyOptions } from '../src/domain/economy/index.js';
import { weekByPeriod } from '../src/domain/economy/weeks.js';
import {
  applyBps,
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
  it('saúde fiscal do estado inicial: 1 + 4 + 7 + 10 = 22, nota-alvo B-; a revisão anda um degrau', () => {
    const r = 9_300_000_00;
    const parts = healthParts(
      { cash_cents: -scaled(r, CRISIS_SCALE.cash), debt_cents: scaled(r, CRISIS_SCALE.debt), arrears_cents: scaled(r, CRISIS_SCALE.suppliers + CRISIS_SCALE.payroll), revenue_cents: r },
      'B-',
    );
    expect(parts).toEqual({ cash: 1, debt: 4, arrears: 7, grade: 10, total: 22 });
    expect(targetGrade(parts.cash + parts.debt + parts.arrears)).toBe('B-');
    expect(reviewGrade('B-', 'D')).toEqual({ grade: 'C', outlook: 'negative' });
    expect(reviewGrade('B-', 'C')).toEqual({ grade: 'C', outlook: 'stable' });
    expect(reviewGrade('B-', 'A')).toEqual({ grade: 'B', outlook: 'positive' });
    expect(reviewGrade('B-', 'B-')).toEqual({ grade: 'B-', outlook: 'stable' });
    expect(marketRateBps({ grade: 'B-', outlook: 'negative' })).toBe(GRADE_RATE_BPS['B-'] + NEGATIVE_OUTLOOK_BPS);
    expect(marketRateBps({ grade: 'B-', outlook: 'negative' })).toBe(60);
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
    const first = await seedFiscalCrisis(pool, GOV);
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
    const payrollOf = (await pool.query(`SELECT area, amount_cents FROM gov_payables WHERE week = $1 AND kind = 'payroll'`, [P(3)])).rows;
    expect(payrollOf.every((r) => Number(r.amount_cents) === applyBps(spend[r.area as 'health'], 6000))).toBe(true);
    // Limite do cheque especial nunca furado; a fila não pula: aberta uma folha, nenhum fornecedor foi pago.
    const marker = (await pool.query(`SELECT overdraft_limit_cents FROM gov_fiscal_crisis`)).rows[0];
    expect(s.balance).toBe(await balance());
    expect(s.balance).toBeGreaterThanOrEqual(-Number(marker.overdraft_limit_cents));
    const paid = (await pool.query(`SELECT id, kind, amount_cents FROM gov_payables WHERE paid_week = $1 ORDER BY id`, [P(3)])).rows;
    expect(paid.map((r) => Number(r.id))).toEqual([...s.paid].sort((a, b) => a - b));
    const open = (await pool.query(`SELECT kind FROM gov_payables WHERE paid_virtual IS NULL`)).rows;
    if (open.some((r) => r.kind === 'payroll')) expect(paid.every((r) => r.kind === 'payroll')).toBe(true);
    // As folhas do seed (9 dias antes do seed) saem pagas com mais de 3 semanas de atraso: -3 na pesquisa.
    expect(s.payroll_paid_late_days).toBe(Math.floor((weekByPeriod(P(3)).end.getTime() - 1 - (CRISIS_VT.getTime() - 9 * DAY)) / DAY));
    expect(s.penalties.find((p) => p.kind === 'payroll_late')!.days).toBeGreaterThanOrEqual(21);
    const polls = (
      await pool.query(
        `SELECT n.region_code, n.income_band, n.approval AS now, o.approval AS before FROM opinion_snapshots n
           JOIN opinion_snapshots o ON o.region_code = n.region_code AND o.income_band = n.income_band AND o.week = $2
          WHERE n.week = $1`,
        [P(3), P(0)],
      )
    ).rows;
    expect(polls).toHaveLength(9);
    expect(polls.every((r) => r.now === Math.max(-100, r.before - 3))).toBe(true);
    expect(s.penalty_effect).toEqual({ approval_points: -3, snapshots: 9 });
    // Revisão da nota: venceu (seed + 12 dias ≤ fim de P(3)); um degrau no máximo, alvo das partes.
    expect(s.review).toBeDefined();
    const review = (await pool.query(`SELECT review_no, grade, outlook, inputs, next_review_virtual FROM gov_credit_ratings WHERE review_no = 1`)).rows[0];
    const parts = healthParts(
      { cash_cents: review.inputs.cash_cents, debt_cents: review.inputs.debt_cents, arrears_cents: review.inputs.arrears_cents, revenue_cents: review.inputs.revenue_cents },
      'B-',
    );
    expect(review).toMatchObject({ review_no: 1, ...reviewGrade('B-', targetGrade(parts.cash + parts.debt + parts.arrears)) });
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
    const max = Math.floor(revenueRef / 10);
    const tooMuch = await act('debt.issue', { amount: max + 1 });
    expect(tooMuch.notice?.code).toBe('out_of_range');
    // Meia semana de receita: alivia, mas não tira o estado da crise.
    const amount = Math.max(1, Math.floor(max / 20));
    const ok = await act('debt.issue', { amount });
    expect(ok.notice?.code).toBe('ok');
    const bond = (await pool.query(`SELECT id, series, principal_cents, rate_bps_week, issued_week FROM gov_bonds WHERE series <> 'seed'`)).rows;
    expect(bond).toHaveLength(1);
    expect(bond[0]).toMatchObject({ principal_cents: String(amount * 100), rate_bps_week: marketRateBps(rating), issued_week: P(4) });
    // A soma da semana respeita o teto.
    const second = await act('debt.issue', { amount: max - amount + 1 });
    expect(second.notice?.code).toBe('out_of_range');

    const w4 = (await close(GOV))!;
    expect(w4.week).toBe(P(4));
    expect(w4.crisis!.bonds_cash).toBe(amount * 100);
    expect((await keyLines(`gov:bond:${P(4)}:%`)).rows).toEqual([{ key: `gov:bond:${P(4)}:${bond[0].series}`, amount: String(amount * 100) }]);
    expect(w4.crisis!.interest).toBe(applyBps(scaled(revenueRef, CRISIS_SCALE.debt), 45));
    const w5 = (await close(GOV))!;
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
    const open = (await pool.query(`SELECT kind, amount_cents, due_virtual FROM gov_payables WHERE paid_virtual IS NULL`)).rows;
    expect(state.payroll_open_cents).toBe(open.filter((r) => r.kind === 'payroll').reduce((s, r) => s + Number(r.amount_cents), 0));
    expect(state.supplier_open_cents).toBe(open.filter((r) => r.kind === 'supplier').reduce((s, r) => s + Number(r.amount_cents), 0));
    // Fornecedores do seed seguem abertos (a folha vem antes) e já passam de um mês de atraso.
    expect(state.supplier_max_days).toBeGreaterThanOrEqual(30);
    expect(state.health).toBeLessThan(22);
    // Penalidade da semana registrada no fechamento (a folha paga ou aberta com atraso).
    const detail = (await pool.query(`SELECT detail FROM gov_crisis_weeks WHERE week = $1`, [P(6)])).rows[0].detail;
    expect(detail.penalties.some((p: { kind: string }) => p.kind === 'supplier_late')).toBe(true);
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, P(6)));
    expect(e6.ok).toBe(true);
    // O painel mostra a semana da crise com o que foi pago (contas + juros), não gov:spend = 0.
    const fiscal = await act('panel.view', { view: 'fiscal' });
    const paidOut = w6.crisis!.paid_cents + w6.crisis!.interest;
    expect(rowsOf(fiscal).some((r) => r.startsWith(`${P(6)}: `) && r.includes(`/ $ ${String(Math.trunc(paidOut / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} /`))).toBe(true);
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
