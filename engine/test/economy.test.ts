// Economia dos NPCs (ADR 0008; F4-01), parte 2: fechamento semanal, coortes e conferências.
// ECO-01 a ECO-12 e ECO-14 a ECO-20 (ECO-13 e ECO-21 estão em economy-schema.test.ts).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { Intent } from '../src/domain/agent/intent.js';
import { markCitizenDead } from '../src/domain/citizens/repository.js';
import {
  closeCohortWeek,
  computeEconomyCheck,
  economyUnits,
  economyOptions,
  resolveEconomyPrices,
  runEconomyPass,
  type EconomyOptions,
  type EconomyUnit,
  type WeekSummary,
} from '../src/domain/economy/index.js';
import {
  applyBridgeMoneyResult,
  cancelMoneyRequest,
  ensureCitizenAccount,
  ensureOwnerAccount,
  getBalance,
  getGlobalSum,
  issueFromWorld,
  LedgerValidationError,
  requestChargePlayer,
  requestPayPlayer,
  sinkToWorld,
} from '../src/domain/ledger/index.js';
import { demote, generateIndividuals, migrateIndividuals, moveCell, moveCitizen, openEvent, seedPopulationMvp } from '../src/domain/population/index.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { dueWeek, optionsVersion } from '../src/domain/economy/close.js';
import { DEFAULT_LAW_SEEDS, economyPolicyAt, seedValues } from '../src/domain/government/index.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Segunda-feira, início da semana ISO 2027-W01. */
const W0 = new Date('2027-01-04T00:00:00.000Z');
const at = (weeks: number, days = 0, ms = 0) => new Date(W0.getTime() + weeks * WEEK + days * DAY + ms);
const P = (n: number) => `2027-W${String(n).padStart(2, '0')}`;
const cause = (n: number) => `tick:econ:${P(n)}`;

/**
 * Nos cenários, o teto do dote por faixa de renda (§3.4) fica alto para não mascarar o que cada
 * teste confere; o teto em si é conferido no teste "dote limitado pela faixa de renda". A renda
 * mínima e o consumo discricionário (calibração F4-01) ficam desligados aqui, e o aluguel é o da
 * tabela ilustrativa anterior à calibração: os cenários conferem dívida, despejo e proteção com renda
 * zero e valores fixos; a calibração tem testes próprios (CAL-01..04, no fim).
 */
const NO_FLOOR = {
  minIncome: { los_santos: 0, sandy_shores: 0, paleto_bay: 0 },
  discretionaryBps: 0,
  rent: { los_santos: [25_000, 32_000, 40_000, 50_000], sandy_shores: [15_000, 19_000, 24_000, 30_000] } as Record<string, [number, number, number, number]>,
};
const BIG_CAPS = resolveEconomyPrices({ endowmentCap: { none: 10_000_000, low: 10_000_000, mid: 10_000_000, high: 10_000_000 }, ...NO_FLOOR });
const eo = (over: Partial<EconomyOptions> = {}) => economyOptions({ prices: BIG_CAPS, ...over });
const OPT = eo();
const NO_ENDOW = eo({ endowmentWeeks: 0 });

let db: TestDatabase;
let pool: Pool;

async function prepare(d: TestDatabase): Promise<void> {
  await runMigrations(d.pool);
  await d.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [W0]);
  await seedPopulationMvp(d.pool);
}

beforeAll(async () => {
  db = await createTestDatabase('econ');
  pool = db.pool;
  await prepare(db);
});

afterAll(async () => {
  await db?.drop();
});

interface PersonSpec {
  birth?: string;
  salary?: number;
  locked?: string;
}
interface HouseholdSpec {
  vt?: Date;
  people: PersonSpec[];
  place?: boolean;
  region?: string;
  cause?: string;
  ids?: { hh?: string; people?: string[]; occ?: string[]; place?: string };
}
interface Household {
  hh: string;
  ids: string[];
  occs: string[];
  place: string | null;
  unit: EconomyUnit;
}

/** Domicílio de teste, contado no livro demográfico na hora virtual dada (padrão: quarta da W01). */
async function mkHousehold(p: Pool, spec: HouseholdSpec): Promise<Household> {
  const vt = spec.vt ?? at(0, 2);
  const region = spec.region ?? 'los_santos';
  return withTransaction(p, async (c) => {
    let place: string | null = null;
    if (spec.place !== false) {
      place = spec.ids?.place ?? randomUUID();
      await c.query(
        `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source) VALUES ($1, $2, 'Casa de teste', 'residence', $3, 0, 0, 0, 0, 'teste')`,
        [place, `eco:${place}`, region],
      );
    }
    const hh = spec.ids?.hh ?? randomUUID();
    await c.query(`INSERT INTO households (id, address, region, place_id) VALUES ($1, 'Rua de Teste', $2, $3)`, [hh, region, place]);
    const ev = await openEvent(c, { idempotency_key: `seed:eco:${hh}`, type: spec.cause?.startsWith('event:') ? 'promotion' : 'seed', caused_by: spec.cause ?? 'seed:eco', virtual_time: vt });
    const ids: string[] = [];
    const occs: string[] = [];
    for (const [i, person] of spec.people.entries()) {
      const id = spec.ids?.people?.[i] ?? randomUUID();
      await c.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier, demotion_locked_reason)
         VALUES ($1, 'npc', $2, 'Economia', $3, 'm', $4, 'individual', $5)`,
        [id, `Pessoa${i}`, person.birth ?? '1990-01-01', region, person.locked ?? null],
      );
      // Entrada em hora virtual (0032), como no gerador: a mesma hora do evento do livro.
      await c.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, $3, $4)`, [hh, id, i === 0 ? 'head' : 'relative', vt]);
      await moveCitizen(c, ev!, id, region, 1);
      if (spec.cause?.startsWith('event:')) {
        // Promoção: a pessoa sai de uma célula agregada da região (o evento fecha a conta da região).
        const cell = await c.query<{ id: string }>('SELECT id FROM population_cohorts WHERE region_code = $1 AND size > 0 ORDER BY id LIMIT 1', [region]);
        await moveCell(c, ev!, cell.rows[0]!.id, -1);
      }
      if (person.salary) {
        const occ = spec.ids?.occ?.[i] ?? randomUUID();
        await c.query(
          `INSERT INTO occupations (id, citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
           VALUES ($1, $2, 'Atendente', $3, 'weekly', $4, 'seed:eco', 'employee')`,
          [occ, id, person.salary, vt],
        );
        occs.push(occ);
      }
      ids.push(id);
    }
    return { hh, ids, occs, place, unit: { key: hh, kind: 'household' } };
  });
}

/** Pessoa nova (nascimento/chegada) num domicílio existente. */
async function addPerson(p: Pool, hh: string, vt: Date, region = 'los_santos'): Promise<string> {
  return withTransaction(p, async (c) => {
    const id = randomUUID();
    await c.query(
      `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier)
       VALUES ($1, 'npc', 'Chegada', 'Economia', '1995-05-05', 'f', $2, 'individual')`,
      [id, region],
    );
    await c.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, 'relative', $3)`, [hh, id, vt]);
    const ev = await openEvent(c, { idempotency_key: `seed:eco:add:${id}`, type: 'seed', caused_by: 'seed:eco', virtual_time: vt });
    await moveCitizen(c, ev!, id, region, 1);
    return id;
  });
}

/** Re-promoção (volta de agregado a individual) pelo livro demográfico, na hora virtual dada. */
async function repromote(p: Pool, ids: string[], vt: Date): Promise<void> {
  await withTransaction(p, async (c) => {
    const ev = await openEvent(c, { idempotency_key: `repromote:${ids.join(',')}:${vt.toISOString()}`, type: 'promotion', caused_by: 'event:teste', virtual_time: vt });
    for (const id of ids) {
      const r = (await c.query<{ cell: string; region: string }>('SELECT aggregated_in_cohort AS cell, region FROM citizens WHERE id = $1', [id])).rows[0]!;
      await moveCell(c, ev!, r.cell, -1);
      await moveCitizen(c, ev!, id, r.region, 1);
      await c.query(`UPDATE citizens SET population_tier = 'individual', aggregated_in_cohort = NULL WHERE id = $1`, [id]);
    }
  });
}

const pass = (p: Pool, now: Date, units: EconomyUnit[], o: EconomyOptions = OPT) => runEconomyPass(p, o, { now, units });
/** Divergências da E2 só das ocupações dadas (o banco do arquivo é compartilhado entre os testes). */
const e2Of = (check: { detail: { e2: Array<{ key: string }> } }, occs: string[]) => check.detail.e2.filter((r) => occs.some((o) => r.key.includes(o)));

async function hhAccount(p: Pool, hh: string): Promise<string> {
  return (await ensureOwnerAccount(p, { owner_kind: 'household', owner_id: hh })).id;
}

async function balanceOf(p: Pool, accountId: string): Promise<number> {
  return (await getBalance(p, { account_id: accountId })).balance_cents;
}

async function txByKey(p: Pool, key: string): Promise<{ caused_by: string; virtual_time: Date; description: string; amount: number } | null> {
  const { rows } = await p.query<{ caused_by: string; virtual_time: Date; description: string; amount: string }>(
    `SELECT x.caused_by, x.virtual_time, x.description, max(abs(e.amount_cents)) AS amount
       FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id
      WHERE x.idempotency_key = $1 GROUP BY x.id`,
    [key],
  );
  const r = rows[0];
  return r ? { caused_by: r.caused_by, virtual_time: r.virtual_time, description: r.description, amount: Number(r.amount) } : null;
}

async function markers(p: Pool, hh: string): Promise<Array<{ period: string; seq: number; status: string; summary: WeekSummary }>> {
  return (
    await p.query<{ period: string; seq: number; status: string; summary: WeekSummary }>(
      'SELECT period, seq, status, summary FROM economy_household_weeks WHERE household_id = $1 ORDER BY seq',
      [hh],
    )
  ).rows;
}

async function debts(p: Pool, hh: string): Promise<Array<{ id: string; category: string; period: string; amount_cents: number; status: string; resolved_by: string | null; resolved_reason: string | null }>> {
  return (
    await p.query(
      `SELECT id, category, period, amount_cents::int AS amount_cents, status, resolved_by, resolved_reason
         FROM household_debts WHERE household_id = $1 ORDER BY period, category`,
      [hh],
    )
  ).rows;
}

async function counts(p: Pool): Promise<Record<string, number>> {
  const { rows } = await p.query<Record<string, string>>(
    `SELECT (SELECT count(*) FROM ledger_transactions) AS tx, (SELECT count(*) FROM household_debts) AS debts,
            (SELECT count(*) FROM household_debt_payments) AS payments, (SELECT count(*) FROM memories) AS memories,
            (SELECT count(*) FROM economy_household_weeks) AS markers, (SELECT count(*) FROM economy_endowments) AS endowments,
            (SELECT count(*) FROM abstract_wage_arrears) AS arrears`,
  );
  return Object.fromEntries(Object.entries(rows[0]!).map(([k, v]) => [k, Number(v)]));
}

describe('ECO-01/02: fechamento de um domicílio com dois adultos empregados', () => {
  let h: Household;
  beforeAll(async () => {
    h = await mkHousehold(pool, { people: [{ salary: 50_000 }, { salary: 50_000 }] });
  });

  it('ECO-01: salários econ:wage: com causa tick:, despesas por categoria, marcador seq 1 e soma global zero', async () => {
    const r = await pass(pool, at(2), [h.unit]);
    expect(r).toMatchObject({ closed: 1, failed: 0 });
    for (const occ of h.occs) {
      expect(await txByKey(pool, `econ:wage:${occ}:0`)).toMatchObject({ caused_by: cause(2), amount: 50_000, virtual_time: new Date(at(2).getTime() - 1) });
    }
    // Dote: 4 semanas × (comida de adulto + metade do aluguel de 2), por pessoa.
    expect(await txByKey(pool, `econ:endow:${h.hh}:${P(2)}`)).toMatchObject({ caused_by: cause(2), amount: 2 * 4 * (8_000 + 16_000) });
    expect(await txByKey(pool, `econ:expense:${h.hh}:food:${P(2)}`)).toMatchObject({ amount: 16_000 });
    expect(await txByKey(pool, `econ:expense:${h.hh}:rent:${P(2)}`)).toMatchObject({ amount: 32_000 });
    expect(await txByKey(pool, `econ:expense:${h.hh}:transport:${P(2)}`)).toMatchObject({ amount: 2 * 5 * 600 });
    expect(await txByKey(pool, `econ:expense:${h.hh}:fuel:${P(2)}`)).toBeNull();
    const m = await markers(pool, h.hh);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ period: P(2), seq: 1, status: 'closed' });
    expect(m[0]!.summary.version).toMatch(/^[0-9a-f]{12}$/);
    expect(await balanceOf(pool, await hhAccount(pool, h.hh))).toBe(100_000 + 192_000 - 16_000 - 32_000 - 6_000);
    expect(await getGlobalSum(pool)).toBe(0);
  });

  it('ECO-02: rodar de novo (ou recuperar depois de reinício) não grava nada', async () => {
    const before = await counts(pool);
    const r = await pass(pool, at(2), [h.unit]);
    expect(r).toMatchObject({ closed: 0, frozen: 0, failed: 0 });
    expect(await counts(pool)).toEqual(before);
  });
});

describe('ECO-03: saldo menor que a comida', () => {
  it('paga o que der (múltiplo de 100), abre dívida, grava memória; com renda, a dívida é paga antes', async () => {
    const h = await mkHousehold(pool, { people: [{}], place: false });
    const acc = await hhAccount(pool, h.hh);
    await issueFromWorld(pool, { idempotency_key: `test:eco3:${h.hh}:1`, description: 'teste', caused_by: 'seed:eco3', virtual_time: at(1, 1), account: { account_id: acc }, amount_cents: 3_050 });
    await pass(pool, at(2), [h.unit], NO_ENDOW);
    expect(await txByKey(pool, `econ:expense:${h.hh}:food:${P(2)}`)).toMatchObject({ amount: 3_000 });
    const d = await debts(pool, h.hh);
    expect(d).toEqual([expect.objectContaining({ category: 'food', period: P(2), amount_cents: 5_000, status: 'open' })]);
    expect(await balanceOf(pool, acc)).toBe(50);
    const mem = await pool.query('SELECT content, caused_by FROM memories WHERE source = $1', [`economy:${h.hh}:${P(2)}`]);
    expect(mem.rows).toEqual([{ content: 'Ficaram contas da semana em aberto.', caused_by: `econ:${h.hh}:${P(2)}:arrears` }]);

    await issueFromWorld(pool, { idempotency_key: `test:eco3:${h.hh}:2`, description: 'teste', caused_by: 'seed:eco3', virtual_time: at(2, 1), account: { account_id: acc }, amount_cents: 20_000 });
    await pass(pool, at(3), [h.unit], NO_ENDOW);
    const paid = await txByKey(pool, `econ:debt:${d[0]!.id}:${P(3)}`);
    expect(paid).toMatchObject({ amount: 5_000, caused_by: cause(3) });
    const payments = await pool.query('SELECT amount_cents::int AS amount FROM household_debt_payments WHERE debt_id = $1', [d[0]!.id]);
    expect(payments.rows).toEqual([{ amount: 5_000 }]);
    expect((await debts(pool, h.hh))[0]).toMatchObject({ status: 'paid', resolved_by: cause(3) });
    expect(await txByKey(pool, `econ:expense:${h.hh}:food:${P(3)}`)).toMatchObject({ amount: 8_000 });
    expect(await balanceOf(pool, acc)).toBe(50 + 20_000 - 5_000 - 8_000);
  });
});

describe('ECO-04: despejo depois de 4 semanas de aluguel', () => {
  it('place_id nulo, dívida de aluguel written_off com causa tick:, casa livre', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    await pass(pool, at(5), [h.unit], NO_ENDOW);
    const m = await markers(pool, h.hh);
    expect(m.map((x) => x.summary.eviction)).toEqual(['none', 'none', 'none', 'done']);
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBeNull();
    const rent = (await debts(pool, h.hh)).filter((x) => x.category === 'rent');
    expect(rent).toHaveLength(4);
    for (const r of rent) expect(r).toMatchObject({ status: 'written_off', resolved_by: cause(5), resolved_reason: 'despejo' });
    expect((await pool.query('SELECT count(*)::int AS n FROM households WHERE place_id = $1', [h.place])).rows[0].n).toBe(0);
    const ev = await pool.query('SELECT importance FROM memories WHERE caused_by = $1', [`econ:${h.hh}:${P(5)}:eviction`]);
    expect(ev.rows).toEqual([{ importance: 8 }]);
    // Depois do despejo, sem casa, não há aluguel novo.
    await pass(pool, at(6), [h.unit], NO_ENDOW);
    expect(await txByKey(pool, `econ:expense:${h.hh}:rent:${P(6)}`)).toBeNull();
    expect((await debts(pool, h.hh)).filter((x) => x.period === P(6)).map((x) => x.category)).toEqual(['food']);
  });
});

describe('ECO-05: salário da ponte na conta pessoal', () => {
  it('repasse com o disponível (reserva de pay_player fica); depois o domicílio rebaixa sem nonzero_balance', async () => {
    const h = await mkHousehold(pool, { people: [{}], place: false });
    const personal = (await ensureCitizenAccount(pool, h.ids[0]!)).id;
    const key = `eco5-${h.ids[0]}`.slice(0, 60);
    await requestChargePlayer(pool, { idempotency_key: `${key}:c`, citizenid: 'QB-ECO5', account: { account_id: personal }, amount_cents: 10_000, reason: 'Salário', caused_by: 'task:eco5', virtual_time: at(1, 1) });
    await applyBridgeMoneyResult(pool, { idempotency_key: `${key}:c`, status: 'ok', virtual_time: at(1, 1) });
    const pay = await requestPayPlayer(pool, { idempotency_key: `${key}:p`, citizenid: 'QB-ECO5', account: { account_id: personal }, amount_cents: 3_000, reason: 'Troco', caused_by: 'task:eco5', virtual_time: at(1, 2) });
    await pass(pool, at(2), [h.unit]);
    expect(await txByKey(pool, `econ:transfer:${h.ids[0]}:${P(2)}`)).toMatchObject({ amount: 7_000, caused_by: cause(2) });
    expect(await getBalance(pool, { account_id: personal })).toMatchObject({ balance_cents: 3_000, available_cents: 0 });

    await cancelMoneyRequest(pool, { request_id: pay.request.id, caused_by: 'admin:eco5', note: 'teste' });
    await pass(pool, at(3), [h.unit]);
    expect(await txByKey(pool, `econ:transfer:${h.ids[0]}:${P(3)}`)).toMatchObject({ amount: 3_000 });
    expect(await balanceOf(pool, personal)).toBe(0);
    const out = await demote(pool, { householdId: h.hh, source: 'tick:eco5', causedBy: 'tick:eco5', virtualTime: at(3, 1) });
    expect(out.outcome).toBe('demoted');
  });
});

describe('ECO-06: membro morre no meio da semana', () => {
  it('períodos encerrados antes são pagos; o seguinte não; comida e transporte sem ele', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 40_000 }, { salary: 40_000 }] });
    await markCitizenDead(pool, { citizenId: h.ids[1]!, causedBy: 'tick:demographic:eco6', virtualTime: at(2, 1) });
    await pass(pool, at(3), [h.unit]);
    expect(await txByKey(pool, `econ:wage:${h.occs[0]}:0`)).toMatchObject({ amount: 40_000, caused_by: cause(2) });
    expect(await txByKey(pool, `econ:wage:${h.occs[1]}:0`)).toMatchObject({ amount: 40_000, caused_by: cause(2) });
    expect(await txByKey(pool, `econ:wage:${h.occs[0]}:1`)).toMatchObject({ amount: 40_000, caused_by: cause(3) });
    expect(await txByKey(pool, `econ:wage:${h.occs[1]}:1`)).toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM abstract_wage_arrears WHERE occupation_id = $1', [h.occs[1]])).rows[0].n).toBe(0);
    expect(await txByKey(pool, `econ:expense:${h.hh}:food:${P(3)}`)).toMatchObject({ amount: 8_000 });
    expect(await txByKey(pool, `econ:expense:${h.hh}:transport:${P(3)}`)).toMatchObject({ amount: 3_000 });
    expect(await txByKey(pool, `econ:expense:${h.hh}:rent:${P(3)}`)).toMatchObject({ amount: 25_000 });
    expect((await markers(pool, h.hh)).map((x) => x.summary.members)).toEqual([2, 1]);
  });

  it('B1, salário semanal: morte na quinta, depois do fim do período (quarta), na mesma semana: o período é pago e a E2 confere', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 40_000 }, { salary: 40_000 }] });
    // Período 0 termina na quarta da W02; a morte é na quinta da W02.
    await markCitizenDead(pool, { citizenId: h.ids[1]!, causedBy: 'tick:demographic:eco6b', virtualTime: at(1, 3) });
    await pass(pool, at(2), [h.unit]);
    expect(await txByKey(pool, `econ:wage:${h.occs[1]}:0`)).toMatchObject({ amount: 40_000, caused_by: cause(2) });
    expect(await txByKey(pool, `econ:wage:${h.occs[0]}:0`)).toMatchObject({ amount: 40_000, caused_by: cause(2) });
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.summary.members, x.summary.income.wages])).toEqual([[P(2), 1, 80_000]]);
    expect(e2Of(await computeEconomyCheck(pool, P(2), OPT), h.occs)).toEqual([]);
  });

  it('B1, salário diário: morte na quarta à 01h: os períodos que terminam segunda, terça e quarta 00h são pagos; o resto não', async () => {
    const h = await mkHousehold(pool, { people: [{}, {}] });
    const occ = randomUUID();
    // Diário a partir da quarta da W01 (00h): na W02, os períodos 4, 5 e 6 terminam segunda, terça e quarta 00h.
    await pool.query(
      `INSERT INTO occupations (id, citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
       VALUES ($1, $2, 'Diarista', 6000, 'daily', $3, 'seed:eco', 'employee')`,
      [occ, h.ids[1], at(0, 2)],
    );
    await markCitizenDead(pool, { citizenId: h.ids[1]!, causedBy: 'tick:demographic:eco6c', virtualTime: at(1, 2, 3_600_000) });
    await pass(pool, at(2), [h.unit]);
    const keys = (
      await pool.query<{ k: string }>(`SELECT idempotency_key AS k FROM ledger_transactions WHERE idempotency_key LIKE $1 ORDER BY 1`, [`econ:wage:${occ}:%`])
    ).rows.map((r) => r.k);
    expect(keys).toEqual([4, 5, 6].map((n) => `econ:wage:${occ}:${n}`));
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.summary.income.wages])).toEqual([[P(2), 3 * 6_000]]);
    expect(e2Of(await computeEconomyCheck(pool, P(2), OPT), [occ])).toEqual([]);
  });

  it('B1: o único membro morre na quinta; a semana congela (extinto) e o período encerrado na quarta é pago', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 40_000 }] });
    await markCitizenDead(pool, { citizenId: h.ids[0]!, causedBy: 'tick:demographic:eco6d', virtualTime: at(1, 3) });
    await pass(pool, at(2), [h.unit]);
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.status, x.summary.frozen])).toEqual([[P(2), 'frozen', 'extinct']]);
    expect(await txByKey(pool, `econ:wage:${h.occs[0]}:0`)).toMatchObject({ amount: 40_000, caused_by: cause(2) });
    const check = await computeEconomyCheck(pool, P(2), OPT);
    expect(e2Of(check, h.occs)).toEqual([]);
    // O salário entrou numa conta congelada: aparece no Δcongelado da E5, não na emissão ativa.
    expect(check.detail.e5.frozen_delta).toBeGreaterThanOrEqual(40_000);
    expect(check.detail.e5.other).toBe(0);
  });

  it('E2 parte das ocupações: um período devido numa semana fechada, sem pagamento nem atraso, aparece', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    await pass(pool, at(2), [h.unit]);
    // Ocupação gravada depois do fechamento, vigente desde a W01: o período 0 (quarta da W02) ficou sem pagar.
    const occ = randomUUID();
    await pool.query(
      `INSERT INTO occupations (id, citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
       VALUES ($1, $2, 'Atendente', 40000, 'weekly', $3, 'seed:eco', 'employee')`,
      [occ, h.ids[0], at(0, 2)],
    );
    const check = await computeEconomyCheck(pool, P(2), OPT);
    expect(e2Of(check, [occ])).toEqual([{ key: `econ:wage:${occ}:0`, paid: 0, arrears: 0, salary: 40_000 }]);
    expect(check.ok).toBe(false);
  });
});

describe('domicílio de mortos sem semana qualificável (não bloqueante da revisão do #58)', () => {
  const listed = async (hh: string) => (await economyUnits(pool)).some((u) => u.key === hh);
  const econTxOf = async (keys: string[]) =>
    (
      await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ledger_transactions
          WHERE idempotency_key LIKE 'econ:%' AND EXISTS (SELECT 1 FROM unnest($1::text[]) k WHERE strpos(idempotency_key, k) > 0)`,
        [keys],
      )
    ).rows[0]!.n;
  const placeOf = async (hh: string) => (await pool.query<{ place_id: string | null }>('SELECT place_id FROM households WHERE id = $1', [hh])).rows[0]!.place_id;

  it('todos morreram antes da 1ª semana inteira: a semana congela como extinta e o domicílio sai da lista', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 40_000 }, {}] });
    // Entrada na quarta da W00; as mortes são na quinta e na sexta da W00, antes da 1ª semana inteira (W02 neste calendário).
    await markCitizenDead(pool, { citizenId: h.ids[0]!, causedBy: 'tick:demographic:ecodd', virtualTime: at(0, 3) });
    await markCitizenDead(pool, { citizenId: h.ids[1]!, causedBy: 'tick:demographic:ecodd', virtualTime: at(0, 4) });
    expect(await listed(h.hh)).toBe(true);
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBe(h.place);
    await pass(pool, at(3), [h.unit]);
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.status, x.summary.frozen, x.summary.members, x.summary.eviction])).toEqual([
      [P(2), 'frozen', 'extinct', 0, 'done'],
    ]);
    // A casa foi liberada.
    expect(await placeOf(h.hh)).toBeNull();
    // Ninguém estava contado na W01: nada pago, nada cobrado.
    expect(await econTxOf([h.hh, ...h.ids, ...h.occs])).toBe(0);
    expect(await listed(h.hh)).toBe(false);
    // Passadas seguintes não fazem mais nada com ele.
    await pass(pool, at(6), [h.unit]);
    expect(await markers(pool, h.hh)).toHaveLength(1);
  });

  it('morto que entrou no livro, mas sem evento `death` (agregado morto por ajuste; vínculo fechado por morte): congela, libera a casa e sai da lista', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    // Rebaixado antes da 1ª semana inteira; depois morre como agregado, sem movimento próprio no livro
    // (a troca de status vai com um evento adjustment, como no §6.5), e a 0024 fecha o vínculo por morte.
    expect(await demote(pool, { householdId: h.hh, source: 'tick:ecodd', causedBy: 'tick:ecodd', virtualTime: at(0, 3) })).toMatchObject({ outcome: 'demoted' });
    await withTransaction(pool, async (c) => {
      await openEvent(c, { idempotency_key: `ecodd:dead:${h.hh}`, type: 'adjustment', caused_by: 'admin:ecodd', reason: 'teste: morte de agregado', virtual_time: at(0, 4) });
      await c.query(`SELECT lw_set_cause('status_cause', 'admin:ecodd')`);
      await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [h.ids[0]]);
      await c.query(`UPDATE household_members SET left_at = now(), left_reason = 'death' WHERE household_id = $1 AND left_at IS NULL`, [h.hh]);
    });
    expect((await pool.query(`SELECT 1 FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id WHERE m.citizen_id = $1 AND e.type = 'death'`, [h.ids[0]])).rowCount).toBe(0);
    expect(await listed(h.hh)).toBe(true);
    expect(await placeOf(h.hh)).toBe(h.place);
    await pass(pool, at(3), [h.unit]);
    // Pelo histórico, a última saída dele do livro é o rebaixamento; como todos estão mortos, a casa é liberada.
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.status, x.summary.frozen, x.summary.eviction])).toEqual([[P(2), 'frozen', 'demoted', 'done']]);
    expect(await placeOf(h.hh)).toBeNull();
    expect(await econTxOf([h.hh, ...h.ids])).toBe(0);
    expect(await listed(h.hh)).toBe(false);
  });

  it('morto sem nenhum movimento no livro (morreu antes da 0017, backfill da 0024): o domicílio nem entra na lista e nada é gravado', async () => {
    const hh = randomUUID();
    const id = randomUUID();
    await withTransaction(pool, async (c) => {
      await openEvent(c, { idempotency_key: `ecodd:pre0017:${hh}`, type: 'adjustment', caused_by: 'admin:ecodd', reason: 'teste: morto antes da 0017', virtual_time: at(0, 1) });
      await c.query(`SELECT lw_set_cause('status_cause', 'admin:ecodd')`);
      await c.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier, status)
         VALUES ($1, 'npc', 'Antigo', 'Economia', '1950-01-01', 'm', 'los_santos', 'individual', 'dead')`,
        [id],
      );
      await c.query(`INSERT INTO households (id, address, region) VALUES ($1, 'Rua Antiga', 'los_santos')`, [hh]);
      await c.query(`INSERT INTO household_members (household_id, citizen_id, role, left_at, left_reason) VALUES ($1, $2, 'head', now(), 'death')`, [hh, id]);
    });
    expect((await pool.query('SELECT 1 FROM demographic_moves WHERE citizen_id = $1', [id])).rowCount).toBe(0);
    expect(await listed(hh)).toBe(false);
    await pass(pool, at(6), [{ key: hh, kind: 'household' }]);
    expect(await markers(pool, hh)).toEqual([]);
  });
});

describe('§6.5: extinção e rebaixamento pelo histórico, não pelo status atual', () => {
  it('domicílio rebaixado na W02 e morto por inteiro depois fecha a W02 como rebaixado, em tempo real e na recuperação', async () => {
    const rt = await mkHousehold(pool, { people: [{}, {}] });
    const rec = await mkHousehold(pool, { people: [{}, {}] });
    for (const h of [rt, rec]) {
      expect(await demote(pool, { householdId: h.hh, source: 'tick:eco65', causedBy: 'tick:eco65', virtualTime: at(1, 1) })).toMatchObject({ outcome: 'demoted' });
    }
    // Tempo real: fecha a W02 logo depois dela.
    await pass(pool, at(2), [rt.unit]);
    // Depois, todos morrem (status atual 'dead'); a recuperação só fecha a W02 agora.
    // (Agregados não têm movimento próprio no livro; a troca de status vai com um evento adjustment.)
    for (const h of [rt, rec]) {
      await withTransaction(pool, async (c) => {
        await openEvent(c, { idempotency_key: `eco65:dead:${h.hh}`, type: 'adjustment', caused_by: 'admin:eco65', reason: 'teste: mortes de agregados', virtual_time: at(4) });
        for (const id of h.ids) {
          await c.query(`SELECT lw_set_cause('status_cause', 'admin:eco65')`);
          await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [id]);
        }
      });
    }
    await pass(pool, at(6), [rt.unit]);
    await pass(pool, at(6), [rec.unit]);
    for (const h of [rt, rec]) {
      expect((await markers(pool, h.hh)).map((x) => [x.period, x.status, x.summary.frozen])).toEqual([[P(2), 'frozen', 'demoted']]);
      expect((await debts(pool, h.hh)).filter((d) => d.status === 'written_off')).toEqual([]);
    }
  });
});

describe('ECO-07: combustível pelos trechos com o carro próprio', () => {
  it('fuel = km × fator de rota × consumo × preço, arredondado para dólar, sem nomes na descrição', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 30_000 }], place: false });
    const v = await pool.query<{ id: string }>(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', 'ECO7', 'ok') RETURNING id`, [h.ids[0]]);
    const vehicle = v.rows[0]!.id;
    const leg = (from: object, to: object, dep: Date) => ({
      kind: 'in_transit',
      from,
      to,
      departed_at_virtual: dep.toISOString(),
      eta_virtual: new Date(dep.getTime() + 600_000).toISOString(),
      vehicle_id: vehicle,
    });
    const legs = [
      leg({ x: 0, y: 0, z: 0 }, { x: 6000, y: 0, z: 0 }, at(1, 1)),
      leg({ x: 0, y: 0, z: 0 }, { x: 6000, y: 0, z: 0 }, at(1, 1)), // mesmo trecho registrado duas vezes
      leg({ x: 6000, y: 0, z: 0 }, { x: 6000, y: 6000, z: 0 }, at(1, 3)),
      leg({ x: 0, y: 0, z: 0 }, { x: 50000, y: 0, z: 0 }, at(2, 1)), // semana seguinte
    ];
    for (const l of legs) {
      await pool.query(`INSERT INTO citizen_position_log (citizen_id, to_position, caused_by) VALUES ($1, $2::jsonb, 'test:eco7')`, [h.ids[0], JSON.stringify(l)]);
    }
    await pass(pool, at(2), [h.unit]);
    const fuel = await txByKey(pool, `econ:expense:${h.hh}:fuel:${P(2)}`);
    expect(fuel?.amount).toBe(Math.round((12 * 1.3 * (9 / 100) * 180) / 100) * 100);
    expect(fuel?.description).toContain('12.0 km');
    expect(fuel?.description).not.toMatch(/Pessoa|Economia/);
    // Dono de veículo não paga transporte.
    expect(await txByKey(pool, `econ:expense:${h.hh}:transport:${P(2)}`)).toBeNull();
  });
});

describe('ECO-08: promoção por event:', () => {
  it('o dote só aparece no fechamento seguinte, com causa tick:; issueFromWorld com event: é recusado', async () => {
    const h = await mkHousehold(pool, { people: [{}], place: false, cause: 'event:festa', vt: at(1, 3) });
    const acc = await hhAccount(pool, h.hh);
    expect(await balanceOf(pool, acc)).toBe(0);
    await expect(
      issueFromWorld(pool, { idempotency_key: `econ:endow:${h.hh}:x`, description: 'dote', caused_by: 'event:festa', virtual_time: at(1, 3), account: { account_id: acc }, amount_cents: 100 }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await pass(pool, at(2), [h.unit]);
    expect(await markers(pool, h.hh)).toEqual([]); // entrou na W02: a primeira semana inteira é a W03
    await pass(pool, at(3), [h.unit]);
    expect(await txByKey(pool, `econ:endow:${h.hh}:${P(3)}`)).toMatchObject({ caused_by: cause(3), amount: 4 * (8_000 + 25_000) });
    const ev = await pool.query(`SELECT count(*)::int AS n FROM ledger_transactions WHERE caused_by LIKE 'event:%' AND idempotency_key LIKE 'econ:%'`);
    expect(ev.rows[0].n).toBe(0);
  });
});

describe('ECO-09: domicílio rebaixado com saldo', () => {
  it('não fecha enquanto agregado; saldo intacto; re-promovido, volta a fechar daquela semana, sem dote novo', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    const acc = await hhAccount(pool, h.hh);
    await pass(pool, at(2), [h.unit]);
    const after2 = await balanceOf(pool, acc);
    expect(after2).toBe(4 * 33_000 - 33_000);
    expect(await demote(pool, { householdId: h.hh, source: 'tick:eco9', causedBy: 'tick:eco9', virtualTime: at(2, 1) })).toMatchObject({ outcome: 'demoted' });
    await pass(pool, at(5), [h.unit]);
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.status, x.summary.frozen ?? null])).toEqual([
      [P(2), 'closed', null],
      [P(3), 'frozen', 'demoted'],
    ]);
    expect(await balanceOf(pool, acc)).toBe(after2);

    await repromote(pool, h.ids, at(5, 3));
    await pass(pool, at(7), [h.unit]);
    expect((await markers(pool, h.hh)).map((x) => [x.period, x.seq, x.status])).toEqual([
      [P(2), 1, 'closed'],
      [P(3), 2, 'frozen'],
      [P(6), 3, 'closed'],
      [P(7), 4, 'closed'],
    ]);
    const endows = await pool.query(`SELECT idempotency_key FROM ledger_transactions WHERE idempotency_key LIKE $1`, [`econ:endow:${h.hh}:%`]);
    expect(endows.rows).toEqual([{ idempotency_key: `econ:endow:${h.hh}:${P(2)}` }]);
    expect(await balanceOf(pool, acc)).toBe(after2 - 2 * 33_000);
  });
});

describe('ECO-10: coortes', () => {
  it('cohort_consumption por categoria, nenhuma transação no ledger', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM ledger_transactions')).rows[0].n;
    let w;
    do {
      w = await withTransaction(pool, (c: PoolClient) => closeCohortWeek(c, 'los_santos', at(10), OPT));
    } while (w);
    expect((await pool.query('SELECT count(*)::int AS n FROM ledger_transactions')).rows[0].n).toBe(before);
    const rows = await pool.query<{ category: string; people: number; amount_cents: string; caused_by: string }>(
      `SELECT category, people, amount_cents, caused_by FROM cohort_consumption WHERE region_code = 'los_santos' AND period = $1 ORDER BY category`,
      [P(2)],
    );
    expect(rows.rows.map((r) => r.category)).toEqual(['food', 'fuel', 'other', 'rent', 'transport']);
    expect(rows.rows.find((r) => r.category === 'food')!.people).toBeGreaterThan(0);
    expect(rows.rows.every((r) => r.caused_by === cause(2))).toBe(true);
  });
});

describe('ECO-11: valor entre NPCs não vem de IA', () => {
  it('a intenção de pagar o aluguel do vizinho não passa no esquema Intent', () => {
    expect(Intent.safeParse({ kind: 'PAY', target: 'vizinho', amount_cents: 25_000 }).success).toBe(false);
    expect(Intent.safeParse({ kind: 'NEGOTIATE', topic: 'rent', proposed_amount_cents: 25_000 }).success).toBe(false);
    expect(Intent.safeParse({ kind: 'SMALL_TALK', amount_cents: 25_000 }).success).toBe(false);
  });
});

describe('ECO-14: salário acima do teto', () => {
  it('emite até o teto, excedente em abstract_wage_arrears com alerta; E2/E5 exatas; faixa baixa estoura o alerta', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 300_000 }] });
    await pass(pool, at(3), [h.unit]);
    const occ = h.occs[0]!;
    expect(await txByKey(pool, `econ:wage:${occ}:0`)).toMatchObject({ amount: 250_000 });
    expect(await txByKey(pool, `econ:wage:${occ}:0:arrears:${P(3)}`)).toMatchObject({ amount: 50_000, caused_by: cause(3) });
    expect(await txByKey(pool, `econ:wage:${occ}:1`)).toMatchObject({ amount: 200_000 });
    const arrears = await pool.query(
      `SELECT period_no, period, amount_cents::int AS amount, status FROM abstract_wage_arrears WHERE occupation_id = $1 ORDER BY period_no`,
      [occ],
    );
    expect(arrears.rows).toEqual([
      { period_no: 0, period: P(2), amount: 50_000, status: 'paid' },
      { period_no: 1, period: P(3), amount: 100_000, status: 'open' },
    ]);
    const alerts = await pool.query(`SELECT detail FROM system_alerts WHERE kind = 'economy.wage_cap_exceeded' AND detail->>'occupation_id' = $1`, [occ]);
    expect(alerts.rows).toHaveLength(2);
    for (const period of [P(2), P(3)]) {
      const check = await computeEconomyCheck(pool, period, OPT);
      expect(check.detail.e1).toEqual([]);
      expect(e2Of(check, h.occs)).toEqual([]);
      expect(check.detail.e4).toEqual([]);
      expect(check.detail.e5.other).toBe(0);
    }
    const tight = await computeEconomyCheck(pool, P(2), eo({ netIssueBand: [-100, 100] }));
    expect(tight.detail.e5.in_band).toBe(false);
    expect(tight.ok).toBe(false);
  });
});

describe('ECO-16: dote é por pessoa', () => {
  it('pessoas que já receberam dote, num domicílio novo, não recebem de novo; a pessoa nova recebe só a parte dela', async () => {
    const old = await mkHousehold(pool, { people: [{}] });
    await pass(pool, at(2), [old.unit]);
    const x = old.ids[0]!;
    expect(await demote(pool, { householdId: old.hh, source: 'tick:eco16', causedBy: 'tick:eco16', virtualTime: at(2, 1) })).toMatchObject({ outcome: 'demoted' });
    // Recriado como domicílio novo (outro id) com a mesma pessoa, re-promovida, e uma pessoa nova.
    const hh = randomUUID();
    await pool.query(`INSERT INTO households (id, address, region) VALUES ($1, 'Rua Nova', 'los_santos')`, [hh]);
    await pool.query('UPDATE household_members SET left_at = now() WHERE household_id = $1', [old.hh]);
    await pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [hh, x]);
    await repromote(pool, [x], at(3, 2));
    const y = await addPerson(pool, hh, at(3, 2));
    await pass(pool, at(5), [{ key: hh, kind: 'household' }]);
    const m = await markers(pool, hh);
    expect(m.map((k) => [k.period, k.status])).toEqual([
      [P(3), 'frozen'],
      [P(4), 'closed'],
      [P(5), 'closed'],
    ]);
    expect(await txByKey(pool, `econ:endow:${hh}:${P(4)}`)).toMatchObject({ amount: 4 * (8_000 + 16_000) });
    const e = await pool.query('SELECT citizen_id, household_id FROM economy_endowments WHERE citizen_id = ANY($1::uuid[]) ORDER BY period', [[x, y]]);
    expect(e.rows).toEqual([
      { citizen_id: x, household_id: old.hh },
      { citizen_id: y, household_id: hh },
    ]);
  });
});

describe('§3.4: dote limitado pela faixa de renda', () => {
  it('cada pessoa recebe min(parte na despesa × semanas, teto da faixa dela)', async () => {
    const h = await mkHousehold(pool, { people: [{}, { salary: 50_000 }, { birth: '1955-01-01' }] });
    await pass(pool, at(2), [h.unit], economyOptions({ prices: resolveEconomyPrices(NO_FLOOR) }));
    // Parte: 4 × (comida de adulto + aluguel de 3 ÷ 3) = 85.300; tetos: none 20.000, low 60.000.
    const rows = await pool.query<{ citizen_id: string; amount: number }>(
      'SELECT citizen_id, amount_cents::int AS amount FROM economy_endowments WHERE household_id = $1',
      [h.hh],
    );
    const by = Object.fromEntries(rows.rows.map((r) => [r.citizen_id, r.amount]));
    expect(by).toEqual({ [h.ids[0]!]: 20_000, [h.ids[1]!]: 60_000, [h.ids[2]!]: 60_000 });
    expect(await txByKey(pool, `econ:endow:${h.hh}:${P(2)}`)).toMatchObject({ amount: 140_000 });
  });
});

describe('§3.4: dote só para adultos (18+)', () => {
  it('quem tem 17 anos não recebe; recebe a parte dele no fechamento da semana em que faz 18', async () => {
    // 18 anos na quarta da W04 (2027-01-27).
    const h = await mkHousehold(pool, { people: [{}, { birth: '2009-01-27' }] });
    await pass(pool, at(4), [h.unit]);
    const rows = await pool.query<{ citizen_id: string; period: string }>('SELECT citizen_id, period FROM economy_endowments WHERE household_id = $1 ORDER BY period', [h.hh]);
    expect(rows.rows).toEqual([
      { citizen_id: h.ids[0], period: P(2) },
      { citizen_id: h.ids[1], period: P(4) },
    ]);
    expect(await txByKey(pool, `econ:endow:${h.hh}:${P(3)}`)).toBeNull();
    expect(await txByKey(pool, `econ:endow:${h.hh}:${P(4)}`)).toMatchObject({ caused_by: cause(4) });
  });
});

describe('LW_ECON_ENABLED', () => {
  const env = { LW_DATABASE_URL: 'postgres://u:p@127.0.0.1:55432/db', LW_REDIS_URL: 'redis://127.0.0.1:56379/0', LW_BRIDGE_TOKEN: 'token-da-ponte-de-teste-com-mais-de-32-caracteres' };
  it('a economia vem desligada por padrão até a calibração', () => {
    expect(loadConfig(env).LW_ECON_ENABLED).toBe(false);
    expect(loadConfig({ ...env, LW_ECON_ENABLED: 'true' }).LW_ECON_ENABLED).toBe(true);
    expect(loadConfig({ ...env, LW_ECON_PRICES: '{"endowmentCap":{"none":0}}' }).LW_ECON_PRICES).toEqual({ endowmentCap: { none: 0 } });
  });
});

describe('ECO-17: domicílio protegido do recorte', () => {
  it('com LW_ECON_PROTECT_SLICE: dívida registrada, sem despejo, sem written_off, sem hardship e sem memória', async () => {
    const h = await mkHousehold(pool, { people: [{ locked: 'slice_protagonist' }] });
    await pass(pool, at(7), [h.unit], eo({ endowmentWeeks: 0, protectSlice: true }));
    const m = await markers(pool, h.hh);
    expect(m).toHaveLength(6);
    expect(m.map((x) => x.summary.eviction)).toEqual(['none', 'none', 'none', 'protected', 'protected', 'protected']);
    expect(m.every((x) => x.summary.protected && !x.summary.hardship)).toBe(true);
    const d = await debts(pool, h.hh);
    expect(d.filter((x) => x.category === 'rent' && x.status === 'open')).toHaveLength(6);
    expect(d.some((x) => x.status === 'written_off')).toBe(false);
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBe(h.place);
    expect((await pool.query(`SELECT count(*)::int AS n FROM memories WHERE source LIKE $1`, [`economy:${h.hh}:%`])).rows[0].n).toBe(0);
  });

  it('sem a proteção, o despejo acontece', async () => {
    const h = await mkHousehold(pool, { people: [{ locked: 'slice_protagonist' }] });
    await pass(pool, at(5), [h.unit], eo({ endowmentWeeks: 0, protectSlice: false }));
    expect((await markers(pool, h.hh)).at(-1)!.summary.eviction).toBe('done');
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBeNull();
  });
});

describe('ECO-18: despejo adiado com membro ocupado', () => {
  it('adia sem reiniciar a contagem e despeja no primeiro fechamento depois que a tarefa termina', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    const t = await pool.query<{ id: string }>(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by) VALUES ('SMALL_TALK', false, $1, 'pending', 'test:eco18') RETURNING id`,
      [h.ids[0]],
    );
    await pass(pool, at(6), [h.unit], NO_ENDOW);
    expect((await markers(pool, h.hh)).map((x) => x.summary.eviction)).toEqual(['none', 'none', 'none', 'deferred', 'deferred']);
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBe(h.place);
    await pool.query(`UPDATE tasks SET status = 'cancelled', finished_at = now() WHERE id = $1`, [t.rows[0]!.id]);
    await pass(pool, at(7), [h.unit], NO_ENDOW);
    expect((await markers(pool, h.hh)).at(-1)!.summary.eviction).toBe('done');
    const rent = (await debts(pool, h.hh)).filter((x) => x.category === 'rent');
    expect(rent).toHaveLength(6);
    expect(rent.every((x) => x.status === 'written_off' && x.resolved_by === cause(7))).toBe(true);
  });
});

describe('LEI-08 (ADR 0014): prazo de despejo de 8 semanas por lei', () => {
  it('com a lei L1-08 vigente, o domicílio sem renda é despejado na 8ª semana, não na 4ª; a E5 fecha', async () => {
    // A lei vale desde a W01 em todo o estado; só quem liga o gancho policyAt (LW_LAWS_L1_ENABLED) lê.
    await pool.query(
      `INSERT INTO policy_params (param, scope, value, valid_from_week, caused_by, created_virtual) VALUES ('econ.eviction_weeks', 'state', 8, $1, $2, $3)`,
      [P(1), `bill:${randomUUID()}:enacted`, at(0)],
    );
    const LAW = eo({ endowmentWeeks: 0, policyAt: economyPolicyAt(seedValues(DEFAULT_LAW_SEEDS)) });
    const h = await mkHousehold(pool, { people: [{}] });
    await pass(pool, at(5), [h.unit], LAW);
    expect((await markers(pool, h.hh)).map((x) => x.summary.eviction)).toEqual(['none', 'none', 'none', 'none']);
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBe(h.place);
    await pass(pool, at(9), [h.unit], LAW);
    const m = await markers(pool, h.hh);
    expect(m.map((x) => x.summary.eviction)).toEqual(['none', 'none', 'none', 'none', 'none', 'none', 'none', 'done']);
    expect(m.at(-1)!.period).toBe(P(9));
    expect((await pool.query('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0].place_id).toBeNull();
    const rent = (await debts(pool, h.hh)).filter((x) => x.category === 'rent');
    expect(rent).toHaveLength(8);
    expect(rent.every((x) => x.status === 'written_off' && x.resolved_by === cause(9))).toBe(true);
    // A versão da configuração gravada leva o prazo lido (8), não o da configuração (4).
    expect(new Set(m.map((x) => x.summary.version))).toEqual(new Set([optionsVersion({ ...LAW, evictionWeeks: 8 })]));
    expect(optionsVersion({ ...LAW, evictionWeeks: 8 })).not.toBe(optionsVersion(LAW));
    const check = await computeEconomyCheck(pool, P(9), LAW);
    expect(check.detail.e5.other).toBe(0);
  });
});

describe('ECO-19: pagamento de dívida reprocessado', () => {
  it('falha depois do sinkToWorld e antes do COMMIT volta tudo; reprocessar depois do COMMIT não paga em dobro', async () => {
    const h = await mkHousehold(pool, { people: [{}], place: false });
    const acc = await hhAccount(pool, h.hh);
    await pass(pool, at(2), [h.unit], NO_ENDOW);
    const [debt] = await debts(pool, h.hh);
    expect(debt).toMatchObject({ category: 'food', amount_cents: 8_000, status: 'open' });
    await issueFromWorld(pool, { idempotency_key: `test:eco19:${h.hh}`, description: 'teste', caused_by: 'seed:eco19', virtual_time: at(2, 1), account: { account_id: acc }, amount_cents: 20_000 });

    let fail = true;
    const failing = eo({
      endowmentWeeks: 0,
      hooks: {
        afterDebtPayment: async () => {
          if (fail) {
            fail = false;
            throw new Error('falha injetada');
          }
        },
      },
    });
    const r1 = await pass(pool, at(3), [h.unit], failing);
    expect(r1.failed).toBe(1);
    expect(await txByKey(pool, `econ:debt:${debt!.id}:${P(3)}`)).toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM household_debt_payments WHERE debt_id = $1', [debt!.id])).rows[0].n).toBe(0);
    expect((await markers(pool, h.hh)).map((x) => x.period)).toEqual([P(2)]);

    const r2 = await pass(pool, at(3), [h.unit], failing);
    expect(r2).toMatchObject({ closed: 1, failed: 0 });
    await pass(pool, at(3), [h.unit], failing);
    const payments = await pool.query('SELECT amount_cents::int AS amount FROM household_debt_payments WHERE debt_id = $1', [debt!.id]);
    expect(payments.rows).toEqual([{ amount: 8_000 }]);
    // Depois do COMMIT: a mesma chave devolve a transação existente, sem pagar de novo.
    const again = await sinkToWorld(pool, { idempotency_key: `econ:debt:${debt!.id}:${P(3)}`, description: 'Pagamento de dívida com fornecedor abstrato', caused_by: cause(3), virtual_time: new Date(at(3).getTime() - 1), account: { account_id: acc }, amount_cents: 8_000 });
    expect(again.created).toBe(false);
    expect((await computeEconomyCheck(pool, P(3), OPT)).detail.e4).toEqual([]);
  });
});

describe('ECO-20: concorrência com a folha do C5 e com a morte de outro membro', () => {
  it('sem deadlock; repasse com o disponível; o morto entra ou não na semana, coerente com E2–E5', async () => {
    const occs20: string[] = [];
    for (let round = 0; round < 3; round++) {
      const h = await mkHousehold(pool, { people: [{ salary: 30_000 }, { salary: 30_000 }] });
      occs20.push(...h.occs);
      const personal = (await ensureCitizenAccount(pool, h.ids[0]!)).id;
      const key = `eco20-${h.ids[0]}`.slice(0, 60);
      await requestChargePlayer(pool, { idempotency_key: key, citizenid: 'QB-ECO20', account: { account_id: personal }, amount_cents: 5_000, reason: 'Folha', caused_by: 'task:eco20', virtual_time: at(1, 3) });
      const [closeRes, , dead] = await Promise.all([
        pass(pool, at(2), [h.unit]),
        applyBridgeMoneyResult(pool, { idempotency_key: key, status: 'ok', virtual_time: at(1, 3) }),
        markCitizenDead(pool, { citizenId: h.ids[1]!, causedBy: 'tick:demographic:eco20', virtualTime: at(1, 4) }),
      ]);
      expect(closeRes.failed).toBe(0);
      expect(dead).toBeTruthy();
      const [m] = await markers(pool, h.hh);
      expect([1, 2]).toContain(m!.summary.members);
      const wageB = await txByKey(pool, `econ:wage:${h.occs[1]}:0`);
      // B1: o período 0 do morto terminou na quarta, antes da morte (sexta): é pago nos dois casos.
      expect(wageB).toMatchObject({ amount: 30_000, caused_by: cause(2) });
      const transfer = await txByKey(pool, `econ:transfer:${h.ids[0]}:${P(2)}`);
      expect([0, 5_000]).toContain(transfer?.amount ?? 0);
      expect((await getBalance(pool, { account_id: personal })).balance_cents).toBe(5_000 - (transfer?.amount ?? 0));
    }
    const check = await computeEconomyCheck(pool, P(2), OPT);
    expect(check.detail.e1).toEqual([]);
    expect(e2Of(check, occs20)).toEqual([]);
    expect(check.detail.e3).toEqual([]);
    expect(check.detail.e4).toEqual([]);
    expect(check.detail.e5.other).toBe(0);
    expect(await getGlobalSum(pool)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ECO-15: tempo real × recuperação embaralhada, em dois bancos iguais.
// ---------------------------------------------------------------------------

interface Fixed {
  h1: { hh: string; people: string[]; occ: string[]; place: string };
  h2: { hh: string; people: string[]; place: string };
  h3: { hh: string; people: string[]; occ: string[]; place: string };
}

function fixedIds(): Fixed {
  return {
    h1: { hh: randomUUID(), people: [randomUUID(), randomUUID()], occ: [randomUUID(), randomUUID()], place: randomUUID() },
    h2: { hh: randomUUID(), people: [randomUUID()], place: randomUUID() },
    h3: { hh: randomUUID(), people: [randomUUID()], occ: [randomUUID()], place: randomUUID() },
  };
}

async function buildScenario(p: Pool, f: Fixed): Promise<EconomyUnit[]> {
  const h1 = await mkHousehold(p, { people: [{ salary: 60_000 }, { birth: '2018-03-03' }], ids: f.h1 });
  const h2 = await mkHousehold(p, { people: [{}], ids: f.h2 });
  const h3 = await mkHousehold(p, { people: [{ salary: 320_000 }], ids: f.h3 });
  const acc2 = await hhAccount(p, f.h2.hh);
  await issueFromWorld(p, { idempotency_key: `test:eco15:${f.h2.hh}`, description: 'bico', caused_by: 'seed:eco15', virtual_time: at(7, 1), account: { account_id: acc2 }, amount_cents: 30_000 });
  return [h1.unit, h2.unit, h3.unit];
}

async function dump(p: Pool): Promise<unknown> {
  const owner = `CASE WHEN a.code IS NOT NULL THEN a.code ELSE a.owner_kind || ':' || a.owner_id END`;
  const tx = await p.query(
    `SELECT x.idempotency_key, x.caused_by, x.description, x.virtual_time,
            (SELECT json_agg(json_build_array(${owner}, e.amount_cents) ORDER BY ${owner}, e.amount_cents)
               FROM ledger_entries e JOIN accounts a ON a.id = e.account_id WHERE e.transaction_id = x.id) AS entries
       FROM ledger_transactions x WHERE x.idempotency_key LIKE 'econ:%' ORDER BY x.idempotency_key`,
  );
  const debtRows = await p.query(
    `SELECT household_id, category, period, amount_cents, status, resolved_by, resolved_reason FROM household_debts ORDER BY household_id, period, category`,
  );
  const payments = await p.query(
    `SELECT d.household_id, d.category, d.period, x.idempotency_key, p.amount_cents
       FROM household_debt_payments p JOIN household_debts d ON d.id = p.debt_id JOIN ledger_transactions x ON x.id = p.ledger_transaction_id
      ORDER BY x.idempotency_key`,
  );
  const mem = await p.query(
    `SELECT citizen_id, content, source, importance, caused_by, virtual_time FROM memories WHERE source LIKE 'economy:%' ORDER BY caused_by, citizen_id`,
  );
  const marks = await p.query(`SELECT household_id, period, seq, status, caused_by, summary FROM economy_household_weeks ORDER BY household_id, seq`);
  const arrears = await p.query(`SELECT occupation_id, period_no, household_id, period, amount_cents, status FROM abstract_wage_arrears ORDER BY 1, 2`);
  const endow = await p.query(`SELECT citizen_id, household_id, amount_cents, period FROM economy_endowments ORDER BY citizen_id`);
  return { tx: tx.rows, debts: debtRows.rows, payments: payments.rows, memories: mem.rows, markers: marks.rows, arrears: arrears.rows, endow: endow.rows };
}

describe('filiação em hora virtual (0030 + 0032): troca de domicílio no meio da recuperação', () => {
  /** Semanas da unidade: período, status e resumo (o resumo não tem ids). */
  const weeks = async (key: string) => (await markers(pool, key)).map((k) => ({ period: k.period, status: k.status, summary: k.summary }));
  const members = async (key: string) => (await markers(pool, key)).map((k) => [k.period, k.summary.members]);
  /** Fecha cada unidade até `now`, na ordem dada (várias passadas, se preciso). */
  const closeAll = async (units: EconomyUnit[], now: Date) => {
    for (const u of units) for (let i = 0; i < 4; i++) await pass(pool, now, [u]);
  };

  it('saída em vida na migração interna: o domicílio antigo conta a pessoa até a semana anterior à saída, e o "domicílio de um" dela começa na semana da saída, em tempo real e na recuperação', async () => {
    const rt = await mkHousehold(pool, { people: [{ salary: 40_000 }, { salary: 30_000 }] });
    const rec = await mkHousehold(pool, { people: [{ salary: 40_000 }, { salary: 30_000 }] });
    // Saída parcial (só o segundo membro) na quarta da P(4); left_virtual_at = hora da migração (0030).
    const leave = (h: Household) =>
      withTransaction(pool, (c) =>
        migrateIndividuals(c, { citizenIds: [h.ids[1]!], toRegion: 'sandy_shores', idempotencyKey: `ecojv:mig:${h.hh}`, causedBy: 'tick:ecojv', virtualTime: at(3, 2) }),
      );
    const solo = (h: Household): EconomyUnit => ({ key: h.ids[1]!, kind: 'solo' });

    // Tempo real: P(2) e P(3) fecham antes da migração; o resto depois.
    await closeAll([rt.unit], at(3));
    expect((await leave(rt)).membersLeft).toEqual([rt.ids[1]]);
    await closeAll([rt.unit, solo(rt)], at(6));
    // Recuperação: a migração já está gravada quando nada foi fechado; o "domicílio de um" fecha antes do domicílio.
    expect((await leave(rec)).membersLeft).toEqual([rec.ids[1]]);
    await closeAll([solo(rec), rec.unit], at(6));

    expect(await members(rt.hh)).toEqual([[P(2), 2], [P(3), 2], [P(4), 1], [P(5), 1], [P(6), 1]]);
    expect(await members(rt.ids[1]!)).toEqual([[P(4), 1], [P(5), 1], [P(6), 1]]);
    expect(await weeks(rec.hh)).toEqual(await weeks(rt.hh));
    expect(await weeks(rec.ids[1]!)).toEqual(await weeks(rt.ids[1]!));
    // Os salários de quem saiu (períodos pagos, de que conta e com que causa) são os mesmos nos dois modos.
    const wagesOf = async (h: Household) =>
      (
        await pool.query<{ n: string; caused_by: string; to_solo: boolean }>(
          `SELECT split_part(x.idempotency_key, ':', 4) AS n, x.caused_by,
                  bool_or(a.owner_kind = 'citizen') AS to_solo
             FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id AND e.amount_cents > 0
             JOIN accounts a ON a.id = e.account_id
            WHERE x.idempotency_key LIKE $1 GROUP BY x.id ORDER BY split_part(x.idempotency_key, ':', 4)::int`,
          [`econ:wage:${h.occs[1]}:%`],
        )
      ).rows;
    const paid = await wagesOf(rt);
    expect(paid.length).toBeGreaterThan(0);
    expect(await wagesOf(rec)).toEqual(paid);
  });

  it('troca de domicílio (sai de um, entra em outro na mesma hora virtual): cada semana conta a pessoa numa unidade só, igual em tempo real e na recuperação', async () => {
    const make = async () => ({ from: await mkHousehold(pool, { people: [{}, { salary: 30_000 }] }), to: await mkHousehold(pool, { people: [{}] }) });
    const rt = await make();
    const rec = await make();
    // A segunda pessoa de `from` vai para `to` na quarta da P(4): saída e entrada em hora virtual.
    const swap = (x: { from: Household; to: Household }) =>
      withTransaction(pool, async (c) => {
        const who = x.from.ids[1]!;
        await c.query(`UPDATE household_members SET left_at = now(), left_virtual_at = $3 WHERE household_id = $1 AND citizen_id = $2`, [x.from.hh, who, at(3, 2)]);
        await c.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, 'relative', $3)`, [x.to.hh, who, at(3, 2)]);
      });

    await closeAll([rt.from.unit, rt.to.unit], at(3));
    await swap(rt);
    await closeAll([rt.from.unit, rt.to.unit], at(6));
    await swap(rec);
    await closeAll([rec.to.unit, rec.from.unit], at(6));

    expect(await members(rt.from.hh)).toEqual([[P(2), 2], [P(3), 2], [P(4), 1], [P(5), 1], [P(6), 1]]);
    expect(await members(rt.to.hh)).toEqual([[P(2), 1], [P(3), 1], [P(4), 2], [P(5), 2], [P(6), 2]]);
    expect(await weeks(rec.from.hh)).toEqual(await weeks(rt.from.hh));
    expect(await weeks(rec.to.hh)).toEqual(await weeks(rt.to.hh));
  });

  it('domicílio novo formado por quem já estava no mundo começa na semana da entrada (sem buraco entre a unidade antiga e a nova)', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    const hh = randomUUID();
    await withTransaction(pool, async (c) => {
      await c.query(`INSERT INTO households (id, address, region) VALUES ($1, 'Rua Nova', 'los_santos')`, [hh]);
      await c.query(`UPDATE household_members SET left_at = now(), left_virtual_at = $2 WHERE household_id = $1`, [h.hh, at(2, 3)]);
      await c.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, 'head', $3)`, [hh, h.ids[0], at(2, 3)]);
    });
    await closeAll([{ key: hh, kind: 'household' }, h.unit], at(6));
    // A pessoa está no livro desde a P(1) e trocou de domicílio na quinta da P(3): o antigo a conta na
    // P(2); o novo, a partir da P(3), a semana da troca.
    expect((await members(h.hh))[0]).toEqual([P(2), 1]);
    expect(await members(hh)).toEqual([[P(3), 1], [P(4), 1], [P(5), 1], [P(6), 1]]);
    expect((await markers(pool, h.hh)).filter((k) => k.period === P(3) && k.summary.members > 0)).toEqual([]);
  });

  it('quem sai em vida na primeira semana inteira do domicílio recebe o dote na unidade nova (revisão do #76)', async () => {
    for (const order of ['rt', 'rec'] as const) {
      const h = await mkHousehold(pool, { people: [{}, {}] }); // entrada at(0,2): o domicílio começa na P(2)
      const solo: EconomyUnit = { key: h.ids[1]!, kind: 'solo' };
      const leave = () =>
        withTransaction(pool, (c) =>
          migrateIndividuals(c, { citizenIds: [h.ids[1]!], toRegion: 'sandy_shores', idempotencyKey: `ecojv:dote:${h.hh}`, causedBy: 'tick:ecojv', virtualTime: at(1, 2) }),
        ); // sai na quarta da P(2): não pertence a nenhuma semana do domicílio
      if (order === 'rt') {
        await leave();
        await closeAll([h.unit, solo], at(4));
      } else {
        await leave();
        await closeAll([solo, h.unit], at(4));
      }
      const e = await pool.query<{ citizen_id: string; household_id: string; period: string }>(
        'SELECT citizen_id, household_id, period FROM economy_endowments WHERE citizen_id = ANY($1::uuid[]) ORDER BY citizen_id',
        [h.ids],
      );
      expect(new Map(e.rows.map((r) => [r.citizen_id, [r.household_id, r.period]]))).toEqual(
        new Map([
          [h.ids[0]!, [h.hh, P(2)]],
          [h.ids[1]!, [h.ids[1]!, P(2)]],
        ]),
      );
      expect(await members(h.hh)).toEqual([[P(2), 1], [P(3), 1], [P(4), 1]]);
    }
  });

  it('o "já estava no mundo" do início do domicílio é o último +1 até a entrada: quem volta ao mundo junto com o domicílio novo começa na primeira semana inteira', async () => {
    const h = await mkHousehold(pool, { people: [{}] }); // +1 em at(0,2)
    const hh = randomUUID();
    await withTransaction(pool, async (c) => {
      await c.query(`UPDATE household_members SET left_at = now(), left_virtual_at = $2 WHERE household_id = $1`, [h.hh, at(2, 3)]);
      await c.query(`INSERT INTO households (id, address, region) VALUES ($1, 'Rua Nova', 'los_santos')`, [hh]);
      // Emigra na quinta da P(3) (-1 no livro) e volta (+1, imigração) junto com o domicílio novo, na quarta da P(5).
      const out = await openEvent(c, { idempotency_key: `ecojv:sai:${hh}`, type: 'emigration', caused_by: 'seed:eco', virtual_time: at(2, 3) });
      await moveCitizen(c, out!, h.ids[0]!, 'los_santos', -1);
      const ev = await openEvent(c, { idempotency_key: `ecojv:volta:${hh}`, type: 'immigration', caused_by: 'seed:eco', virtual_time: at(4, 2) });
      await moveCitizen(c, ev!, h.ids[0]!, 'los_santos', 1);
      await c.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, 'head', $3)`, [hh, h.ids[0], at(4, 2)]);
    });
    const due = await dueWeek(pool, { key: hh, kind: 'household' }, [h.ids[0]!], at(9));
    expect(due?.week.period).toBe(P(6));
  });

  it('domicílio vazio numa semana e com entrada depois dela: congela como "empty", sem liberar a casa, e volta na semana da entrada', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    const g = await mkHousehold(pool, { people: [{}] });
    // O morador sai em vida na quinta da P(3); quem estava em g entra em h na quarta da P(5).
    await withTransaction(pool, async (c) => {
      await c.query(`UPDATE household_members SET left_at = now(), left_virtual_at = $2 WHERE household_id = $1`, [h.hh, at(2, 3)]);
      await c.query(`UPDATE household_members SET left_at = now(), left_virtual_at = $2 WHERE household_id = $1`, [g.hh, at(4, 2)]);
      await c.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, 'head', $3)`, [h.hh, g.ids[0], at(4, 2)]);
    });
    await closeAll([h.unit], at(7));
    expect((await markers(pool, h.hh)).map((k) => [k.period, k.status, k.summary.frozen ?? null, k.summary.members])).toEqual([
      [P(2), 'closed', null, 1],
      [P(3), 'frozen', 'empty', 0],
      [P(5), 'closed', null, 1],
      [P(6), 'closed', null, 1],
      [P(7), 'closed', null, 1],
    ]);
    expect((await pool.query<{ place_id: string | null }>('SELECT place_id FROM households WHERE id = $1', [h.hh])).rows[0]!.place_id).toBe(h.place);
    expect((await markers(pool, h.hh)).find((k) => k.period === P(3))?.summary.eviction).toBe('none');
    // Nada mais a fechar até a P(7): a unidade não volta sem gravar nada.
    expect(await pass(pool, at(7), [h.unit])).toMatchObject({ closed: 0, frozen: 0, failed: 0 });
  });
});

describe('ECO-15: recuperação de 8 semanas igual ao tempo real', () => {
  let a: TestDatabase;
  let b: TestDatabase;
  beforeAll(async () => {
    [a, b] = await Promise.all([createTestDatabase('econ_rt'), createTestDatabase('econ_rec')]);
    await prepare(a);
    await prepare(b);
  });
  afterAll(async () => {
    await a?.drop();
    await b?.drop();
  });

  it('transações, dívidas, pagamentos, memórias e marcadores idênticos; nenhum marcador fora de sequência', async () => {
    const f = fixedIds();
    const unitsA = await buildScenario(a.pool, f);
    const unitsB = await buildScenario(b.pool, f);

    // A: semana a semana, em tempo real.
    for (let k = 2; k <= 9; k++) await pass(a.pool, at(k), unitsA);

    // B: tudo de uma vez, com vários workers, unidades embaralhadas, passadas curtas e uma falha injetada.
    let fail = true;
    const flaky = eo({
      maxWeeksPerRun: 3,
      hooks: {
        afterDebtPayment: async () => {
          if (fail) {
            fail = false;
            throw new Error('falha injetada');
          }
        },
      },
    });
    let seed = 7;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const shuffled = () => [...unitsB].sort(() => rnd() - 0.5);
    for (let round = 0; round < 10; round++) {
      const reports = await Promise.all([0, 1, 2, 3].map(() => pass(b.pool, at(9), shuffled(), flaky)));
      if (reports.every((r) => r.closed + r.frozen === 0 && r.failed === 0)) break;
    }

    const da = await dump(a.pool);
    const dbb = await dump(b.pool);
    expect(dbb).toEqual(da);
    const marks = (da as { markers: Array<{ household_id: string; seq: number; period: string }> }).markers;
    expect(marks).toHaveLength(3 * 8);
    for (const u of unitsA) {
      const mine = marks.filter((x) => x.household_id === u.key);
      expect(mine.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(mine.map((x) => x.period)).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map(P));
    }
    // O cenário exercita dívida, pagamento, atraso de salário e despejo.
    const d = da as { debts: unknown[]; payments: unknown[]; arrears: unknown[]; markers: Array<{ summary: WeekSummary }> };
    expect(d.debts.length).toBeGreaterThan(0);
    expect(d.payments.length).toBeGreaterThan(0);
    expect(d.arrears.length).toBeGreaterThan(0);
    expect(d.markers.some((x) => x.summary.eviction === 'done')).toBe(true);
  });

  it('com a calibração padrão (renda mínima e consumo discricionário ligados, unidade solo com renda de fora): recuperação igual ao tempo real', async () => {
    const f = fixedIds();
    const g = { hh: randomUUID(), people: [randomUUID(), randomUUID()], occ: [randomUUID()], place: randomUUID() };
    // Cenário do ECO-15 mais um domicílio cuja segunda pessoa sai em vida (unidade solo em Sandy
    // Shores) e recebe salário real na P(4) e na P(7) (chave salary:, fora de econ:; o caminho da liquidação real, money_request:<id>, está no CAL-05 e no CAL-06).
    const build = async (p: Pool): Promise<EconomyUnit[]> => {
      const units = await buildScenario(p, f);
      const h = await mkHousehold(p, { people: [{ salary: 15_000 }, {}], ids: g });
      await withTransaction(p, (c) =>
        migrateIndividuals(c, { citizenIds: [g.people[1]!], toRegion: 'sandy_shores', idempotencyKey: `eco15cal:mig:${g.hh}`, causedBy: 'tick:eco15cal', virtualTime: at(1, 2) }),
      );
      const acc = (await ensureCitizenAccount(p, g.people[1]!)).id;
      for (const k of [3, 6]) {
        await issueFromWorld(p, { idempotency_key: `salary:eco15cal:${g.people[1]}:${k}`, description: 'salário', caused_by: 'seed:eco15cal', virtual_time: at(k, 2), account: { account_id: acc }, amount_cents: 45_000 });
      }
      return [...units, h.unit, { key: g.people[1]!, kind: 'solo' }];
    };
    const unitsA = await build(a.pool);
    const unitsB = await build(b.pool);
    const keys = new Set(unitsA.map((u) => u.key));

    // A: semana a semana, em tempo real, com as opções padrão.
    const CALON = economyOptions();
    for (let k = 2; k <= 9; k++) await pass(a.pool, at(k), unitsA, CALON);

    // B: tudo de uma vez, com vários workers, unidades embaralhadas, passadas curtas e uma falha injetada.
    let fail = true;
    const flaky = economyOptions({
      maxWeeksPerRun: 3,
      hooks: {
        afterDebtPayment: async () => {
          if (fail) {
            fail = false;
            throw new Error('falha injetada');
          }
        },
      },
    });
    let seed = 11;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const shuffled = () => [...unitsB].sort(() => rnd() - 0.5);
    for (let round = 0; round < 10; round++) {
      const reports = await Promise.all([0, 1, 2, 3].map(() => pass(b.pool, at(9), shuffled(), flaky)));
      if (reports.every((r) => r.closed + r.frozen === 0 && r.failed === 0)) break;
    }

    const da = await dump(a.pool);
    expect(await dump(b.pool)).toEqual(da);
    const marks = (da as { markers: Array<{ household_id: string; seq: number; period: string; summary: WeekSummary }> }).markers.filter((x) =>
      keys.has(x.household_id),
    );
    for (const u of unitsA) {
      const mine = marks.filter((x) => x.household_id === u.key);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.map((x) => x.seq)).toEqual(mine.map((_, i) => i + 1));
    }
    // O cenário exercita a renda mínima, o consumo discricionário e a renda de fora da unidade solo.
    expect(marks.some((x) => (x.summary.income.min_income ?? 0) > 0)).toBe(true);
    expect(marks.some((x) => (x.summary.paid.other ?? 0) > 0)).toBe(true);
    const solo = marks.filter((x) => x.household_id === g.people[1]);
    expect(solo.filter((x) => (x.summary.income.external ?? 0) > 0).map((x) => x.period)).toEqual([P(4), P(7)]);
    expect(await getGlobalSum(a.pool)).toBe(0);
    expect(await getGlobalSum(b.pool)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Calibração F4-01: renda mínima e consumo discricionário, com a tabela padrão (prices.ts).
// ---------------------------------------------------------------------------

/** Salário pelo caminho real: pedido de cobrança com hora virtual do vencimento e liquidação da ponte (chave money_request:<id>). */
async function settleSalary(p: Pool, citizen: string, account: string, cents: number, due: Date): Promise<void> {
  const key = `salary:cal:${randomUUID()}`;
  await requestChargePlayer(p, { idempotency_key: key, citizenid: `QB-${citizen.slice(0, 8)}`, account: { account_id: account }, amount_cents: cents, reason: 'Salário', caused_by: 'task:cal', virtual_time: due });
  await applyBridgeMoneyResult(p, { idempotency_key: key, status: 'ok' });
}

describe('CAL: renda mínima e consumo discricionário (F4-01)', () => {
  const CAL = economyOptions({ endowmentWeeks: 0 });
  const check = async (n: number) => withTransaction(pool, (c) => computeEconomyCheck(c, P(n), CAL));

  it('CAL-01: adulto sem renda recebe o piso da região (aluguel de 1 + comida de 1 adulto) e não se endivida', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    await pass(pool, at(3), [h.unit], CAL);
    // Los Santos: 20.000 + 8.000 por semana, chave por unidade e semana, causa tick:.
    for (const n of [2, 3]) {
      expect(await txByKey(pool, `econ:wage:floor:${h.hh}:${P(n)}`)).toMatchObject({ caused_by: cause(n), amount: 28_000 });
      expect(await txByKey(pool, `econ:expense:${h.hh}:rent:${P(n)}`)).toMatchObject({ amount: 20_000 });
      expect(await txByKey(pool, `econ:expense:${h.hh}:food:${P(n)}`)).toMatchObject({ amount: 8_000 });
    }
    expect(await debts(pool, h.hh)).toEqual([]);
    expect((await markers(pool, h.hh)).map((m) => m.summary.income.min_income)).toEqual([28_000, 28_000]);
    // Sem sobra, sem consumo discricionário; saldo zerado toda semana.
    expect(await txByKey(pool, `econ:expense:${h.hh}:other:${P(2)}`)).toBeNull();
    expect(await balanceOf(pool, await hhAccount(pool, h.hh))).toBe(0);
    // A E2 confere o pago contra o marcador (nenhuma divergência desta unidade).
    expect((await check(3)).detail.e2.filter((r) => r.key.includes(h.hh))).toEqual([]);
    // Reprocessar não paga de novo.
    const before = await counts(pool);
    await pass(pool, at(3), [h.unit], CAL);
    expect(await counts(pool)).toEqual(before);
  });

  it('CAL-02: o piso soma a comida dos dependentes; com salário abaixo do piso, só o complemento', async () => {
    const kids = await mkHousehold(pool, { people: [{}, { birth: '2016-06-01' }] });
    const low = await mkHousehold(pool, { region: 'sandy_shores', people: [{ salary: 10_000 }] });
    await pass(pool, at(2), [kids.unit, low.unit], CAL);
    // Adulto + criança de 5–14: 20.000 + 8.000 + 5.000; o aluguel de 2 (23.000) fica acima do piso.
    expect(await txByKey(pool, `econ:wage:floor:${kids.hh}:${P(2)}`)).toMatchObject({ amount: 33_000 });
    // Sandy Shores: piso 12.000 + 8.000 = 20.000; salário de 10.000 → complemento de 10.000.
    expect(await txByKey(pool, `econ:wage:floor:${low.hh}:${P(2)}`)).toMatchObject({ amount: 10_000 });
    // Piso 0 na região desliga a renda mínima (também a parte dos dependentes).
    const off = economyOptions({ endowmentWeeks: 0, prices: resolveEconomyPrices({ minIncome: { los_santos: 0 } }) });
    const h = await mkHousehold(pool, { people: [{}, { birth: '2016-06-01' }] });
    await pass(pool, at(2), [h.unit], off);
    expect(await txByKey(pool, `econ:wage:floor:${h.hh}:${P(2)}`)).toBeNull();
  });

  it('CAL-03: quem ganha acima do básico gasta 60% da sobra em consumo discricionário (nunca vira dívida)', async () => {
    const h = await mkHousehold(pool, { people: [{ salary: 90_000 }] });
    await pass(pool, at(2), [h.unit], CAL);
    // Devido: aluguel 20.000 + comida 8.000 + transporte 5 × 600 = 31.000; sobra 59.000 × 60% = 35.400.
    expect(await txByKey(pool, `econ:wage:floor:${h.hh}:${P(2)}`)).toBeNull();
    expect(await txByKey(pool, `econ:expense:${h.hh}:other:${P(2)}`)).toMatchObject({ caused_by: cause(2), amount: 35_400 });
    expect(await balanceOf(pool, await hhAccount(pool, h.hh))).toBe(90_000 - 31_000 - 35_400);
    expect(await debts(pool, h.hh)).toEqual([]);
  });

  it('CAL-04: a E2 acusa renda mínima paga sem marcador que a sustente', async () => {
    const h = await mkHousehold(pool, { people: [{}] });
    await pass(pool, at(2), [h.unit], CAL);
    // Emissão forjada na família (o banco aceita a chave; a conferência pega).
    const acc = await hhAccount(pool, h.hh);
    const forged = `econ:wage:floor:${randomUUID()}:${P(2)}`;
    await withTransaction(pool, (c) =>
      issueFromWorld(c, { idempotency_key: forged, description: 'forjada', caused_by: cause(2), virtual_time: new Date(at(2).getTime() - 1), account: { account_id: acc }, amount_cents: 1_000 }),
    );
    expect((await check(2)).detail.e2).toContainEqual({ key: forged, paid: 1_000, arrears: 0, salary: 0 });
  });

  it('CAL-05: unidade solo conta como renda os créditos de fora da família econ: (salary:, money_request:<id>, bridge) no piso e no discricionário', async () => {
    // A segunda pessoa sai em vida na quarta da P(2) e vira unidade solo (conta pessoal) em Sandy Shores.
    const h = await mkHousehold(pool, { people: [{}, {}] });
    const who = h.ids[1]!;
    await withTransaction(pool, (c) =>
      migrateIndividuals(c, { citizenIds: [who], toRegion: 'sandy_shores', idempotencyKey: `cal05:mig:${h.hh}`, causedBy: 'tick:cal05', virtualTime: at(1, 2) }),
    );
    const solo: EconomyUnit = { key: who, kind: 'solo' };
    const acc = (await ensureCitizenAccount(pool, who)).id;
    // US$ 500 de salário real creditados na P(3) pela liquidação real (chave money_request:<id>,
    // contrapartida ext:qbox), fora da família econ:.
    await settleSalary(pool, who, acc, 50_000, at(2, 1));
    await pass(pool, at(3), [solo], CAL);
    const byPeriod = new Map((await markers(pool, who)).map((m) => [m.period, m.summary]));
    // P(2), sem renda: piso de Sandy Shores (12.000 + 8.000).
    expect(byPeriod.get(P(2))!.income.min_income).toBe(20_000);
    // P(3): a renda de fora cobre o piso; o discricionário é 60% da sobra sobre o devido.
    const w3 = byPeriod.get(P(3))!;
    expect(w3.income.external).toBe(50_000);
    expect(w3.income.min_income).toBe(0);
    expect(await txByKey(pool, `econ:wage:floor:${who}:${P(3)}`)).toBeNull();
    const due = Object.values(w3.due).reduce((a, v) => a + v, 0);
    expect(due).toBeGreaterThan(0);
    const other = Math.floor(Math.floor(((50_000 - due) * 6_000) / 10_000) / 100) * 100;
    expect(other).toBeGreaterThan(0);
    expect(await txByKey(pool, `econ:expense:${who}:other:${P(3)}`)).toMatchObject({ caused_by: cause(3), amount: other });
    expect(w3.paid.other).toBe(other);
    expect(await debts(pool, who)).toEqual([]);
  });

  it('CAL-06: crédito liquidado atrasado (money_request:<id>, hora virtual de semana já fechada) entra na semana seguinte, uma só vez', async () => {
    const h = await mkHousehold(pool, { people: [{}, {}] });
    const who = h.ids[1]!;
    await withTransaction(pool, (c) =>
      migrateIndividuals(c, { citizenIds: [who], toRegion: 'sandy_shores', idempotencyKey: `cal06:mig:${h.hh}`, causedBy: 'tick:cal06', virtualTime: at(1, 2) }),
    );
    const solo: EconomyUnit = { key: who, kind: 'solo' };
    const acc = (await ensureCitizenAccount(pool, who)).id;
    // As semanas P(2) e P(3) fecham sem renda de fora: piso inteiro nas duas.
    await pass(pool, at(3), [solo], CAL);
    let byPeriod = new Map((await markers(pool, who)).map((m) => [m.period, m.summary]));
    expect(byPeriod.get(P(3))!.income.external).toBe(0);
    expect(byPeriod.get(P(3))!.income.min_income).toBe(20_000);
    // A confirmação chega depois: US$ 500 com a chave real da liquidação e hora virtual do vencimento (P(3)).
    await settleSalary(pool, who, acc, 50_000, at(2, 1));
    await pass(pool, at(5), [solo], CAL);
    byPeriod = new Map((await markers(pool, who)).map((m) => [m.period, m.summary]));
    // P(4) conta o crédito (cobre o piso); P(5) não conta de novo e volta ao piso.
    expect(byPeriod.get(P(4))!.income.external).toBe(50_000);
    expect(byPeriod.get(P(4))!.income.min_income).toBe(0);
    expect(byPeriod.get(P(5))!.income.external).toBe(0);
    expect(byPeriod.get(P(5))!.income.min_income).toBe(20_000);
    // Marcadores antigos intactos.
    expect(byPeriod.get(P(3))!.income.external).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ECO-12: um ano virtual com o MVP (100 individualizados).
// ---------------------------------------------------------------------------

describe('ECO-12: um ano virtual acelerado com o MVP', () => {
  let y: TestDatabase;
  beforeAll(async () => {
    y = await createTestDatabase('econ_year');
    await runMigrations(y.pool);
    await y.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [W0]);
    await seedCarlos(y.pool);
    await seedPopulationMvp(y.pool);
    for (const region of ['los_santos', 'sandy_shores']) await generateIndividuals(y.pool, { seed: 'eco12', region, virtualTime: W0 });
  });
  afterAll(async () => {
    await y?.drop();
  });

  it('E1–E5 ok em todas as semanas, soma global zero, nenhum alerta', async () => {
    // Padrões calibrados (F4-01): renda mínima, consumo discricionário e a faixa padrão da E5
    // (−US$ 100 a +US$ 200 por pessoa e semana), sem alargar.
    const o = economyOptions({ maxWeeksPerRun: 60 });
    const report = await runEconomyPass(y.pool, o, { now: at(53) });
    expect(report.failed).toBe(0);
    expect(report.closed).toBeGreaterThan(40 * 50);
    const checks = await y.pool.query<{ period: string; ok: boolean; detail: unknown }>('SELECT period, ok, detail FROM economy_checks ORDER BY period');
    expect(checks.rows.length).toBeGreaterThanOrEqual(52);
    expect(checks.rows.filter((r) => !r.ok)).toEqual([]);
    const alerts = await y.pool.query(`SELECT kind, detail FROM system_alerts WHERE kind LIKE 'economy.%'`);
    expect(alerts.rows).toEqual([]);
    expect(await getGlobalSum(y.pool)).toBe(0);
    // A maioria das unidades não termina o ano endividada (renda mínima, F4-01).
    const share = (
      await y.pool.query<{ debt: number; units: number }>(
        `SELECT (SELECT count(DISTINCT household_id)::int FROM household_debts WHERE status = 'open') AS debt,
                (SELECT count(DISTINCT household_id)::int FROM economy_household_weeks WHERE status = 'closed') AS units`,
      )
    ).rows[0]!;
    expect(share.debt / share.units).toBeLessThan(0.25);
    const individuals = (await y.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE kind = 'npc' AND population_tier = 'individual'`)).rows[0].n;
    expect(individuals).toBeGreaterThanOrEqual(90);
  }, 900_000);
});
