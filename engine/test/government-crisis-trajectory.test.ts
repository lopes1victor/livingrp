// Estado quebrado: coerência da economia em trajetórias de 13 semanas (revisão do PR 113, B1).
// Três governos a partir do mesmo seed, cada um numa transação desfeita no fim:
//  - sem ação: a nota cai a C na primeira revisão e chega a D;
//  - emitir o teto toda semana: o dinheiro paga os atrasados, mas juros, déficit e estoque sobem, a
//    nota cai (nunca melhora) e a saúde fiscal termina abaixo da inicial;
//  - ajuste fiscal (custeio cortado até fechar o déficit): a nota se segura em B- e a saúde sobe.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import { closeCohortWeek, economyOptions } from '../src/domain/economy/index.js';
import {
  CRISIS_SHARES_BPS,
  closeTreasuryWeek,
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
  target?: Grade;
}

/** Roda WEEKS fechamentos numa transação desfeita; `before` age no começo de cada semana. */
async function trajectory(before: (c: PoolClient, vt: Date, k: number) => Promise<number>): Promise<Step[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out: Step[] = [];
    for (let k = 0; k < WEEKS; k++) {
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
        ...(s.review ? { target: s.review.target } : {}),
      });
    }
    return out;
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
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
});
