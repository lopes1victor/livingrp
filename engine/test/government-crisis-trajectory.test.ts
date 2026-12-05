// Estado quebrado: coerência da economia em trajetórias de 13 semanas (revisão do PR 113, B1).
// Três governos a partir do mesmo seed, cada um numa transação desfeita no fim:
//  - sem ação: a nota cai a C na primeira revisão e chega a D;
//  - emitir o teto toda semana: o dinheiro paga os atrasados, mas juros, déficit e estoque sobem, a
//    nota cai (nunca melhora) e a saúde fiscal termina abaixo da inicial;
//  - ajuste fiscal (custeio cortado até fechar o déficit): a nota se segura em B- e a saúde sobe;
//  - imposto no teto (renda e consumo em 40%): a base encolhe (Laffer), a receita não salva a conta e
//    a aprovação cai na semana da lei (revisão do PR 113, B3);
//  - ajuste sério (renda 18%, consumo 17%, custeio −30%): a nota sobe a B;
//  - custo de opinião do imposto (revisão do PR 113, B4): subir aos poucos custa o mesmo que de uma
//    vez, a lei da primeira semana também custa, e a semana que já tinha pesquisa deixa o custo pendente.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import { closeCohortWeek, economyOptions } from '../src/domain/economy/index.js';
import { weekOf } from '../src/domain/economy/weeks.js';
import {
  CRISIS_SHARES_BPS,
  CRISIS_INCOME_TAX_BPS,
  closeTreasuryWeek,
  crisisMarker,
  taxBaseFactorBps,
  type CrisisWeekSummary,
  crisisState,
  currentRating,
  debtIssue,
  GovReject,
  GRADES,
  govOptions,
  issueMaxDollars,
  seedFiscalCrisis,
  seedGovernment,
  type GovActor,
  type GovOptions,
  type Grade,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const W0 = new Date('2027-01-04T00:00:00.000Z');
const at = (weeks: number) => new Date(W0.getTime() + weeks * WEEK);
const CRISIS_VT = new Date(at(2).getTime() + 3_600_000);
const WEEKS = 13;
const END = at(3 + WEEKS + 1);
const ECON = economyOptions();
const GOV: GovOptions = govOptions({ fiscalCrisis: true });
const GOV_OFF: GovOptions = govOptions();

let db: TestDatabase;
let pool: Pool;

const rank = (g: Grade) => GRADES.indexOf(g);

interface Step {
  week: string;
  grade: Grade;
  health: number;
  debt: number;
  cash: number;
  arrears: number;
  issued: number;
  revenue: number;
  /** Aprovação média (última pesquisa de cada região e faixa até a semana). */
  approval: number;
  target?: Grade;
  /** crisis_tax gravado na pesquisa da semana, por faixa (um valor por região). */
  tax: Record<string, number[]>;
  summary: CrisisWeekSummary;
}

const BANDS = ['low', 'mid', 'high'] as const;
/** Soma do crisis_tax por faixa ao longo da trajetória. */
const taxSum = (t: Step[]) => Object.fromEntries(BANDS.map((b) => [b, t.reduce((n, s) => n + (s.tax[b] ?? []).reduce((x, y) => x + y, 0), 0)]));

/** Roda WEEKS fechamentos numa transação desfeita; `before` age no começo de cada semana. */
async function trajectory(before: (c: PoolClient, vt: Date, k: number) => Promise<number>, weeks = WEEKS): Promise<Step[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out: Step[] = [];
    for (let k = 0; k < weeks; k++) {
      const vt = new Date(at(3 + k).getTime() + 3_600_000);
      const issued = await before(c, vt, k);
      const w = (await closeTreasuryWeek(c, END, GOV))!;
      const s = w.crisis!;
      const state = (await crisisState(c, new Date(at(4 + k).getTime() - 1)))!;
      out.push({
        week: w.week,
        grade: (await currentRating(c))!.grade,
        health: s.health,
        debt: state.debt_cents,
        cash: s.balance,
        arrears: s.payroll_overdue_cents + s.open_supplier_cents,
        issued,
        revenue: s.revenue,
        approval: await approvalAt(c, w.week),
        ...(s.review ? { target: s.review.target } : {}),
        tax: await taxAt(c, w.week),
        summary: s,
      });
    }
    return out;
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

async function approvalAt(c: PoolClient, week: string): Promise<number> {
  const { rows } = await c.query<{ a: string }>(
    `SELECT avg(approval) AS a FROM (SELECT DISTINCT ON (region_code, income_band) approval FROM opinion_snapshots WHERE week <= $1
       ORDER BY region_code, income_band, week DESC) l`,
    [week],
  );
  return Math.round(Number(rows[0]!.a) * 10) / 10;
}

async function taxAt(c: PoolClient, week: string): Promise<Record<string, number[]>> {
  const { rows } = await c.query<{ income_band: string; v: number[] }>(
    `SELECT income_band, array_agg(coalesce((inputs->>'crisis_tax')::int, 0) ORDER BY region_code) AS v
       FROM opinion_snapshots WHERE week = $1 GROUP BY income_band`,
    [week],
  );
  return Object.fromEntries(rows.map((r) => [r.income_band, r.v]));
}

/** Lei fiscal a partir da semana corrente (linha nova de fiscal_params, como a sanção grava). */
async function law(c: PoolClient, vt: Date, p: { income?: number; consumption?: number; spendingBps?: number }): Promise<void> {
  await c.query(
    `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
     SELECT $4, coalesce($1, income_tax_bps), coalesce($2, consumption_tax_bps),
            floor(spending_weekly_cents * $3::bigint / 1000000) * 100, shares_bps, 'law:teste'
       FROM fiscal_params ORDER BY id DESC LIMIT 1`,
    [p.income ?? null, p.consumption ?? null, p.spendingBps ?? 10_000, weekOf(vt).period],
  );
}

/** Emite o que a nota deixa (o teto até a revisão), como o governador pelo painel. */
async function issueMax(c: PoolClient, vt: Date): Promise<number> {
  const s = (await crisisState(c, vt))!;
  if (!s.rating || s.rating.grade === 'D') return 0;
  const max = issueMaxDollars(s);
  if (max < 1) return 0;
  const id = randomUUID();
  try {
    await debtIssue.run({
      client: c,
      actor: {} as GovActor,
      params: { amount: max },
      eventId: id,
      causedBy: `event:${id}`,
      virtualTime: vt,
      options: { decreeShiftBps: 500, actionRate: { max: 1000, windowS: 10 } },
    });
  } catch (e) {
    if (e instanceof GovReject) return 0;
    throw e;
  }
  return max * 100;
}

let seedHealth = 0;

beforeAll(async () => {
  db = await createTestDatabase('govcrisistraj');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [new Date(W0.getTime() + 3_600_000)]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV_OFF);
  for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) {
    while (await withTransaction(pool, (c) => closeCohortWeek(c, r, END, ECON)));
  }
  // Duas semanas normais, a crise semeada na segunda de P(2) e P(2) fechada normal.
  await withTransaction(pool, (c) => closeTreasuryWeek(c, at(2), GOV_OFF));
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [CRISIS_VT]);
  expect((await seedFiscalCrisis(pool, GOV)).already).toBe(false);
  await withTransaction(pool, (c) => closeTreasuryWeek(c, END, GOV));
  seedHealth = (await crisisState(pool, CRISIS_VT))!.health;
  expect(seedHealth).toBe(22);
});

afterAll(async () => {
  await db?.drop();
});

describe('estado quebrado: trajetórias de 13 semanas', () => {
  it('sem ação: a primeira revisão rebaixa para C (déficit) e a nota chega a D (atrasados)', async () => {
    const t = await trajectory(async () => 0);
    expect(t[0]!.grade).toBe('C');
    expect(t[0]!.target).toBe('C');
    expect(t.at(-1)!.grade).toBe('D');
    expect(t.every((s) => rank(s.grade) >= rank('C'))).toBe(true);
    expect(t.at(-1)!.health).toBeLessThan(seedHealth);
    // Os atrasados crescem: o déficit não tem quem pague.
    expect(t.at(-1)!.arrears).toBeGreaterThan(t[0]!.arrears);
  });

  it('emitir o teto toda semana: a nota nunca melhora, cai a D, e a saúde termina abaixo da inicial', async () => {
    const t = await trajectory((c, vt) => issueMax(c, vt));
    const total = t.reduce((s, x) => s + x.issued, 0);
    expect(total).toBeGreaterThan(0);
    // O teto é por revisão: não dá para emitir toda semana, e com D o mercado fecha.
    expect(t.filter((x) => x.issued > 0).length).toBeLessThan(WEEKS);
    expect(t.every((s) => rank(s.grade) >= rank('B-'))).toBe(true);
    expect(t.at(-1)!.grade).toBe('D');
    expect(t.at(-1)!.health).toBeLessThan(seedHealth);
    // O dinheiro existe (caixa positivo), mas a dívida subiu e a nota caiu mesmo assim.
    expect(t.at(-1)!.debt).toBeGreaterThan(t[0]!.debt - t[0]!.issued);
    expect(t.some((s) => s.cash > 0)).toBe(true);
  });

  it('ajuste fiscal (custeio cortado até o superávit): a nota fica em B- e a saúde sobe', async () => {
    const t = await trajectory(async (c, _vt, k) => {
      if (k === 0) {
        const s = (await crisisState(c, CRISIS_VT))!;
        // Custeio = 60% da receita: com os juros (30%), superávit de 10% da receita.
        const spending = Math.floor((s.revenue_cents * 6) / 1000) * 100;
        await c.query(
          `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
           SELECT valid_from_week, income_tax_bps, consumption_tax_bps, $1, $2::jsonb, 'decree:ajuste' FROM fiscal_params ORDER BY id DESC LIMIT 1`,
          [spending, JSON.stringify(CRISIS_SHARES_BPS)],
        );
      }
      return 0;
    });
    expect(t.every((s) => s.grade === 'B-')).toBe(true);
    expect(t.at(-1)!.health).toBeGreaterThan(seedHealth);
  });

  it('imposto no teto (renda e consumo 40%): a receita cai, a nota não passa de B- e a aprovação despenca', async () => {
    const before = await trajectory(async () => 0);
    const t = await trajectory(async (c, vt, k) => {
      // A lei vale da semana k = 1 (depois da primeira semana da crise, como uma sanção de verdade).
      if (k === 1) await law(c, vt, { income: 4000, consumption: 4000 });
      return 0;
    });
    if (process.env.LW_TRACE) console.log(JSON.stringify(t.map((x) => [x.week, x.grade, x.health, x.revenue, x.approval])));
    // Laffer: com a base encolhida, a receita no teto fica abaixo da de antes da lei.
    expect(t[1]!.revenue).toBeLessThan(t[0]!.revenue);
    expect(t.every((s) => rank(s.grade) >= rank('B-'))).toBe(true);
    expect(t.every((s) => s.health <= 80)).toBe(true);
    // A pesquisa cai na semana da lei, muito mais que sem a lei.
    expect(t[1]!.approval).toBeLessThan(before[1]!.approval - 20);
  });

  it('ajuste sério (renda 18%, consumo 17%, custeio −30%): a receita sobe e a nota chega a B', async () => {
    const t = await trajectory(async (c, vt, k) => {
      if (k === 1) await law(c, vt, { income: 1800, consumption: 1700, spendingBps: 7000 });
      return 0;
    });
    if (process.env.LW_TRACE) console.log(JSON.stringify(t.map((x) => [x.week, x.grade, x.health, x.revenue, x.approval])));
    expect(t[1]!.revenue).toBeGreaterThan(t[0]!.revenue);
    expect(t.some((s) => s.grade === 'B')).toBe(true);
    // Custa aprovação, mas proporcional: bem menos que o teto.
    expect(t[1]!.approval).toBeLessThan(t[0]!.approval);
    expect(t[1]!.approval).toBeGreaterThan(t[0]!.approval - 10);
  });

  it('B4: subir o consumo em degraus de 0,5 pp custa na pesquisa o mesmo que a lei única de 5 pp', async () => {
    const single = await trajectory(async (c, vt, k) => {
      if (k === 1) await law(c, vt, { consumption: 1700 });
      return 0;
    }, 11);
    const steps = await trajectory(async (c, vt, k) => {
      // +0,5 pp por semana, de 12% a 17%: cada degrau sozinho fica abaixo de 1 ponto em toda faixa.
      if (k >= 1 && k <= 10) await law(c, vt, { consumption: 1200 + 50 * k });
      return 0;
    }, 11);
    const n = single[1]!.tax.low!.length;
    expect(n).toBeGreaterThan(0);
    // 5 pp de consumo: renda baixa −5, média −3, alta −1 (e meio ponto pendente) por região.
    expect(taxSum(single)).toEqual({ low: -5 * n, mid: -3 * n, high: -1 * n });
    expect(taxSum(steps)).toEqual(taxSum(single));
    expect(single.at(-1)!.summary.tax_opinion!.pending_milli).toEqual({ low: 0, mid: 0, high: -500 });
    expect(steps.at(-1)!.summary.tax_opinion!.pending_milli).toEqual({ low: 0, mid: 0, high: -500 });
    // Nos degraus o custo vem aos poucos: a primeira semana só acumula.
    expect(steps[1]!.summary.tax_opinion).toMatchObject({ points: { low: 0, mid: 0, high: 0 }, pending_milli: { low: -500, mid: -300, high: -150 } });
  });

  it('B4: a lei que vale desde a primeira semana da crise custa (o "antes" é 14% e 12%); o fator da Laffer fica gravado', async () => {
    const first = (await crisisMarker(pool))!.first_week;
    const t = await trajectory(async (c, vt, k) => {
      if (k === 0) await law(c, vt, { income: 1800 });
      return 0;
    }, 2);
    expect(t[0]!.week).toBe(first);
    // +4 pp de renda: baixa −1,2, média −3,2, alta −4 pontos; os inteiros na pesquisa, o resto pendente.
    expect(new Set(t[0]!.tax.low)).toEqual(new Set([-1]));
    expect(new Set(t[0]!.tax.mid)).toEqual(new Set([-3]));
    expect(new Set(t[0]!.tax.high)).toEqual(new Set([-4]));
    expect(t[0]!.summary.tax_opinion).toMatchObject({ delta_milli: { low: -1200, mid: -3200, high: -4000 }, applied: true, pending_milli: { low: -200, mid: -200, high: 0 } });
    expect(t[0]!.summary.tax_base_factor_bps).toEqual({ income: taxBaseFactorBps(1800, CRISIS_INCOME_TAX_BPS), consumption: 10_000 });
    expect(t[0]!.summary.tax_base_factor_bps!.income).toBe(9_744);
    // Sem lei nova, a semana seguinte não cobra de novo (o resto continua pendente).
    expect(t[1]!.summary.tax_opinion).toMatchObject({ delta_milli: { low: 0, mid: 0, high: 0 }, points: { low: 0, mid: 0, high: 0 }, pending_milli: { low: -200, mid: -200, high: 0 } });
    // Sem lei, a primeira semana não cobra nada (a crise põe 14/12, que é o "antes").
    const none = await trajectory(async () => 0, 1);
    expect(none[0]!.summary.tax_opinion).toBeUndefined();
  });

  it('B4: com a semana já tendo pesquisa, o custo do imposto fica pendente e entra na pesquisa seguinte', async () => {
    const single = await trajectory(async (c, vt, k) => {
      if (k === 1) await law(c, vt, { consumption: 1700 });
      return 0;
    }, 3);
    const t = await trajectory(async (c, vt, k) => {
      if (k === 1) {
        await law(c, vt, { consumption: 1700 });
        const week = weekOf(vt).period;
        await c.query(
          `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
           SELECT region_code, income_band, $1, approval, '{}'::jsonb, rules_version, 'tick:gov:' || $1
             FROM opinion_snapshots ORDER BY week DESC LIMIT 1`,
          [week],
        );
      }
      return 0;
    }, 3);
    expect(t[1]!.summary.tax_opinion).toMatchObject({ points: { low: -5, mid: -3, high: -1 }, applied: false, pending_milli: { low: -5000, mid: -3000, high: -1500 } });
    expect(taxSum([t[1]!])).toEqual({ low: 0, mid: 0, high: 0 });
    expect(t[2]!.summary.tax_opinion).toMatchObject({ carried_milli: { low: -5000, mid: -3000, high: -1500 }, applied: true, pending_milli: { low: 0, mid: 0, high: -500 } });
    expect(taxSum(t)).toEqual(taxSum(single));
  });
});
