// Migração (F3-04; documento §6.3–§6.4; ADR 0006 §4.3 e §9.2): emigração, imigração e migração
// interna no tick `demographic`, para coortes e domicílios individualizados, com R1–R3 fechando.
import { pino } from 'pino';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler } from '../src/clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import {
  computeReconciliation,
  DEFAULT_MIGRATION_RATES,
  ensureCell,
  generateIndividuals,
  migrationDestinations,
  migrationRatesOverrideSchema,
  moveCell,
  moveCitizen,
  openEvent,
  planCellMigration,
  populationTotals,
  prng,
  registerPopulation,
  resolveMigrationRates,
  resolvePopulationRates,
  scaleImmigration,
  runMigrationFlows,
  runPendingReconciliations,
  seedPopulationMvp,
  unitEmigrationRate,
  type MigrationFlowOptions,
  type MigrationReport,
} from '../src/domain/population/index.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_LAW_SEEDS, immigrationMultiplierAt, seedValues } from '../src/domain/government/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T12:00:00.000Z');
const DAY_S = 86_400;
const dbs: TestDatabase[] = [];

async function dropAll(): Promise<void> {
  while (dbs.length > 0) await dbs.pop()!.drop();
}
afterEach(dropAll, 180_000);
afterAll(dropAll, 180_000);

async function freshDb(name: string): Promise<TestDatabase> {
  const db = await createTestDatabase(name);
  dbs.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
  return db;
}

async function mvpDb(name: string, seed = 's1'): Promise<TestDatabase> {
  const db = await freshDb(name);
  await seedCarlos(db.pool);
  await seedPopulationMvp(db.pool);
  for (const region of ['los_santos', 'sandy_shores']) await generateIndividuals(db.pool, { seed, region, virtualTime: VT });
  return db;
}

// Tick do dia seguinte ao VT: as ocupações do gerador (valid_from = VT) já valem.
const TICK1 = BigInt(Math.floor(VT.getTime() / 1000 / DAY_S)) + 1n;
const tickTime = (n: bigint) => new Date(Number(n) * DAY_S * 1000);

async function migrationAt(pool: Pool, tickNo: bigint, opts: MigrationFlowOptions): Promise<MigrationReport> {
  return withTransaction(pool, (client) =>
    runMigrationFlows({ client, tickNo, virtualTime: tickTime(tickNo), causedBy: `tick:demographic:${tickNo}`, log: logger }, opts),
  );
}

const ALL = (v: number) =>
  ({ '0_4': v, '5_14': v, '15_24': v, '25_34': v, '35_44': v, '45_54': v, '55_64': v, '65_plus': v }) as const;

/** Só coortes (taxas de individualizados zeradas pela proteção total). */
const NONE = resolveMigrationRates({ emigration: ALL(0), immigration: ALL(0), internal: { los_santos: {}, sandy_shores: {} } });

async function sumByType(pool: Pool): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ type: string; s: string }>(
    `SELECT e.type, sum(m.delta) AS s FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id GROUP BY e.type`,
  );
  return Object.fromEntries(rows.map((r) => [r.type, Number(r.s)]));
}

async function stateTotal(pool: Pool): Promise<number> {
  return Object.values(await populationTotals(pool)).reduce((a, b) => a + b, 0);
}

async function migrationMoves(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT e.type, c.region_code, c.age_band, c.sex, c.income_band, c.work_status, m.delta
       FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id JOIN population_cohorts c ON c.id = m.cohort_id
      WHERE e.type IN ('emigration', 'immigration', 'internal_migration')
      ORDER BY e.type, c.region_code, c.age_band, c.sex, c.income_band, c.work_status, m.delta`,
  );
  return rows;
}

/** Trava todos os individualizados menos os de `keep` (a unidade só migra com todos livres). */
async function lockAllBut(pool: Pool, keep: string[]): Promise<void> {
  await pool.query(
    `UPDATE citizens SET demotion_locked_reason = 'test:fora' WHERE kind = 'npc' AND demotion_locked_reason IS NULL AND NOT (id = ANY($1::uuid[]))`,
    [keep],
  );
}

/** Um domicílio gerado em `region` (fora do seed do Carlos), com os membros vivos. */
async function generatedHousehold(pool: Pool, region: string, minMembers = 1): Promise<{ id: string; members: string[] }> {
  const { rows } = await pool.query<{ id: string; members: string[] }>(
    `SELECT h.id, array_agg(m.citizen_id::text ORDER BY m.citizen_id) AS members
       FROM households h JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL
      WHERE h.region = $1 AND h.id <> $2
      GROUP BY h.id HAVING count(*) >= $3 ORDER BY h.id LIMIT 1`,
    [region, SEED_IDS.household, minMembers],
  );
  return rows[0]!;
}

describe('regras puras', () => {
  it('LW_POP_MIGRATION_RATES: sobrescrita parcial validada; padrões no resto', () => {
    const r = resolveMigrationRates(migrationRatesOverrideSchema.parse({ emigration: { '25_34': 0.03 }, internal: { sandy_shores: { los_santos: 0.05 } } }));
    expect(r.emigration['25_34']).toBe(0.03);
    expect(r.emigration['65_plus']).toBe(DEFAULT_MIGRATION_RATES.emigration['65_plus']);
    expect(r.internal).toEqual({ sandy_shores: { los_santos: 0.05 }, los_santos: DEFAULT_MIGRATION_RATES.internal.los_santos });
    expect(() => migrationRatesOverrideSchema.parse({ internal: { los_santos: { los_santos: 0.1 } } })).toThrow();
    expect(() => migrationRatesOverrideSchema.parse({ emigration: { '25_34': -1 } })).toThrow();
    expect(() => migrationRatesOverrideSchema.parse({ foo: 1 })).toThrow();
    expect(() => migrationRatesOverrideSchema.parse({ internal: { 'Los Santos': { sandy_shores: 0.1 } } })).toThrow();
    const env = { LW_BRIDGE_TOKEN: 'k7Qm2Zp9Xw4Rt8Ln3Vb6Hy1Jc5Fd0Gs2', LW_ADMIN_TOKEN: undefined, LW_DATABASE_URL: 'postgres://u:p@127.0.0.1:1/d', LW_REDIS_URL: 'redis://127.0.0.1:1' };
    expect(loadConfig({ ...env, LW_POP_MIGRATION_RATES: '{"unemployedEmigrationFactor":3}' } as NodeJS.ProcessEnv).LW_POP_MIGRATION_RATES).toEqual({
      unemployedEmigrationFactor: 3,
    });
    expect(() => loadConfig({ ...env, LW_POP_MIGRATION_RATES: '{"internal":1}' } as NodeJS.ProcessEnv)).toThrow(/migração/);
  });

  it('destinos: só regiões existentes, diferentes da origem, com taxa > 0, em ordem de código', () => {
    const rates = resolveMigrationRates({ internal: { los_santos: { sandy_shores: 0.1, paleto_bay: 0.2, zz: 0 } } });
    expect(migrationDestinations(rates, 'los_santos', ['los_santos', 'sandy_shores'])).toEqual([{ to: 'sandy_shores', rate: 0.1 }]);
    expect(migrationDestinations(rates, 'los_santos', ['los_santos', 'paleto_bay', 'sandy_shores', 'zz']).map((d) => d.to)).toEqual([
      'paleto_bay',
      'sandy_shores',
    ]);
    expect(migrationDestinations(rates, 'nenhuma', ['los_santos'])).toEqual([]);
  });

  it('plano da célula: determinístico, saídas limitadas ao size, sobra no carry, imigração sem limite', () => {
    const rates = resolveMigrationRates({ emigration: ALL(50), immigration: ALL(1), internal: { los_santos: { sandy_shores: 50 } } });
    const cell = { size: 2, age_band: '25_34' as const, work_status: 'employed' as const, carry: { emigration: 1, immigration: 0.5 } };
    const dests = [{ to: 'sandy_shores', rate: 50 }];
    const a = planCellMigration(cell, rates, 1, dests, prng('x'));
    expect(a).toEqual(planCellMigration(cell, rates, 1, dests, prng('x')));
    expect(a.emigrants).toBe(2); // 2 esperados + 1 de carry = 3, só 2 cabem
    expect(a.moves).toEqual([]); // nada sobrou para migrar
    expect(a.clamped).toBe(3); // 1 da emigração + 2 da migração interna
    expect(a.carry.emigration).toBeCloseTo(1, 6);
    expect(a.carry['to:sandy_shores']).toBeCloseTo(2, 6);
    expect(a.immigrants + a.carry.immigration!).toBeCloseTo(2.5, 6); // 2 × 1 × 1 + 0,5
    // Desempregado sai mais: mesmo sorteio, fator 2.
    const low = resolveMigrationRates({ emigration: ALL(0.1), unemployedEmigrationFactor: 2 });
    const emp = planCellMigration({ ...cell, size: 100, carry: {} }, low, 1, [], prng('y'));
    const unemp = planCellMigration({ ...cell, size: 100, carry: {}, work_status: 'unemployed' }, low, 1, [], prng('y'));
    expect(unemp.emigrants).toBeGreaterThan(emp.emigrants);
  });

  it('taxa da unidade: média dos membros, fator de desemprego quando ninguém trabalha', () => {
    const r = resolveMigrationRates({ emigration: { '25_34': 0.02, '0_4': 0.01 }, unemployedEmigrationFactor: 3 });
    expect(unitEmigrationRate([30, 2], true, r)).toBeCloseTo(0.015, 9);
    expect(unitEmigrationRate([30, 2], false, r)).toBeCloseTo(0.045, 9);
    expect(unitEmigrationRate([], false, r)).toBe(0);
  });
});

describe('coortes', () => {
  const HIGH = resolveMigrationRates({
    emigration: ALL(0.2),
    immigration: ALL(0.3),
    internal: { sandy_shores: { los_santos: 0.4 }, los_santos: { sandy_shores: 0.1 } },
  });

  it('determinístico; reexecutar não duplica; a conta fecha (total = inicial + imigração − emigração) e a interna não muda o estado', async () => {
    const [a, b] = [await mvpDb('mig_det_a'), await mvpDb('mig_det_b')];
    // Individualizados fora (só coortes neste teste).
    for (const db of [a, b]) await lockAllBut(db.pool, []);
    const before = await populationTotals(a.pool);
    const opts: MigrationFlowOptions = { seed: 'mig', rates: HIGH, dtYears: 0.25 };
    const ra = await migrationAt(a.pool, TICK1, opts);
    await migrationAt(b.pool, TICK1, opts);
    expect(ra.emigrated).toBeGreaterThan(0);
    expect(ra.immigrated).toBeGreaterThan(0);
    expect(ra.movedInternally).toBeGreaterThan(0);
    expect(ra.failures).toBe(0);
    expect(ra.individualsEmigrated + ra.individualsMoved).toBe(0);
    expect(await migrationMoves(a.pool)).toEqual(await migrationMoves(b.pool));

    const events = (await a.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n;
    const again = await migrationAt(a.pool, TICK1, opts);
    expect(again).toMatchObject({ emigrated: 0, immigrated: 0, movedInternally: 0, failures: 0 });
    expect((await a.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n).toBe(events);

    const sums = await sumByType(a.pool);
    expect(sums.internal_migration ?? 0).toBe(0);
    expect(-(sums.emigration ?? 0)).toBe(ra.emigrated);
    expect(sums.immigration).toBe(ra.immigrated);
    expect(await stateTotal(a.pool)).toBe(1000 + ra.immigrated - ra.emigrated);
    // Por região: a interna tira de uma e põe na outra.
    const byRegion = await a.pool.query<{ region_code: string; type: string; s: number }>(
      `SELECT m.region_code, e.type, sum(m.delta)::int AS s FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
        WHERE e.type IN ('emigration', 'immigration', 'internal_migration') GROUP BY 1, 2`,
    );
    const after = await populationTotals(a.pool);
    for (const r of ['los_santos', 'sandy_shores']) {
      const delta = byRegion.rows.filter((x) => x.region_code === r).reduce((s, x) => s + x.s, 0);
      expect(after[r]).toBe(before[r]! + delta);
    }
    // A interna mexe nas duas regiões e se anula no estado.
    const internal = byRegion.rows.filter((x) => x.type === 'internal_migration');
    expect(internal.map((x) => x.region_code).sort()).toEqual(['los_santos', 'sandy_shores']);
    expect(internal.reduce((a, x) => a + x.s, 0)).toBe(0);
    // Chaves no formato do ADR §4.2.
    const keys = await a.pool.query<{ k: string }>(`SELECT idempotency_key AS k FROM demographic_events WHERE type = 'internal_migration' LIMIT 1`);
    expect(keys.rows[0]!.k).toMatch(new RegExp(`^tick:demographic:${TICK1}:internal_migration:[0-9a-f-]{36}:(los_santos|sandy_shores)$`));
    expect((await computeReconciliation(a.pool)).ok).toBe(true);
  });

  it('célula com size 2 e saída que pediria 3: célula 0, evento −2, sobra no carry; o tick seguinte não debita célula vazia', async () => {
    const db = await freshDb('mig_clamp');
    const cellId = await withTransaction(db.pool, async (c) => {
      const id = await ensureCell(c, { region_code: 'sandy_shores', age_band: '25_34', sex: 'f', income_band: 'low', work_status: 'employed' });
      const ev = await openEvent(c, { idempotency_key: 'seed:mig', type: 'seed', caused_by: 'seed:mig', virtual_time: VT });
      await moveCell(c, ev!, id, 2);
      await c.query(`UPDATE population_cohorts SET carry = '{"emigration": 1, "death": 0.25}'::jsonb WHERE id = $1`, [id]);
      return id;
    });
    const rates = resolveMigrationRates({ emigration: ALL(50), immigration: ALL(0), internal: { sandy_shores: {}, los_santos: {} } });
    const r = await migrationAt(db.pool, TICK1, { seed: 'c', rates, dtYears: 1 });
    expect(r).toMatchObject({ emigrated: 2, clamped: 1, failures: 0 });
    const cell = await db.pool.query(`SELECT size, carry FROM population_cohorts WHERE id = $1`, [cellId]);
    expect(cell.rows[0].size).toBe(0);
    // Chaves do F3-03 ficam (mescla), e o marcador próprio da migração.
    expect(cell.rows[0].carry).toMatchObject({ death: 0.25, mtick: TICK1.toString() });
    expect(cell.rows[0].carry.emigration).toBeCloseTo(1, 6);
    expect(await stateTotal(db.pool)).toBe(0);
    const next = await migrationAt(db.pool, TICK1 + 1n, { seed: 'c', rates, dtYears: 1 });
    expect(next).toMatchObject({ emigrated: 0, clamped: 0 });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('no agendador: roda depois dos fluxos do F3-03 no mesmo tick; o carry guarda as chaves dos dois e a reconciliação fica ok', async () => {
    const db = await mvpDb('mig_sched');
    let t = 0;
    const clock = await VirtualClock.resume(db.pool, { scale: DAY_S, realNow: () => t });
    const registry = new TickRegistry();
    registerPopulation(registry, {
      flows: { seed: 'f', rates: resolvePopulationRates(), dtYears: 0.25 },
      migration: { seed: 'm', rates: HIGH, dtYears: 0.25 },
    });
    expect(registry.handlersFor('demographic').map((h) => h.name)).toEqual([
      'population.flows',
      'population.migration',
      'population.promotions',
      'population.demotions',
      'population.reconcile',
    ]);
    const scheduler = new TickScheduler({
      pool: db.pool,
      clock,
      registry,
      logger,
      intervals: { fast: 3650 * DAY_S, medium: 3650 * DAY_S, slow: 3650 * DAY_S, demographic: DAY_S },
    });
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(1);
    t += 1000;
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(1);
    const both = await db.pool.query(`SELECT count(*)::int AS n FROM population_cohorts WHERE carry ? 'tick' AND carry ? 'mtick'`);
    expect(both.rows[0].n).toBeGreaterThan(0);
    expect((await db.pool.query(`SELECT 1 FROM system_alerts`)).rowCount).toBe(0);
    await runPendingReconciliations(db.pool, logger);
    const rec = await db.pool.query<{ n: number; ok: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE ok)::int AS ok FROM population_reconciliations`,
    );
    expect(rec.rows[0]).toEqual({ n: 2, ok: 2 });
  });
});

describe('individualizados', () => {
  const EMIGRATE = resolveMigrationRates({ emigration: ALL(50), immigration: ALL(0), internal: { los_santos: {}, sandy_shores: {} } });

  it('emigração: o domicílio inteiro sai (emigrated, evento emigration), empregos sem contrato encerram e a casa fica livre; quem tem trava fica', async () => {
    const db = await mvpDb('mig_emig');
    const hh = await generatedHousehold(db.pool, 'los_santos', 2);
    await lockAllBut(db.pool, hh.members);
    const place = (await db.pool.query<{ place_id: string }>(`SELECT place_id FROM households WHERE id = $1`, [hh.id])).rows[0]!.place_id;
    expect(place).not.toBeNull();
    const r = await migrationAt(db.pool, TICK1, { seed: 'e', rates: EMIGRATE, dtYears: 1 });
    expect(r).toMatchObject({ householdsEmigrated: 1, individualsEmigrated: hh.members.length, failures: 0 });
    const st = await db.pool.query<{ status: string; status_caused_by: string; region: string }>(
      `SELECT status, status_caused_by, region FROM citizens WHERE id = ANY($1::uuid[])`,
      [hh.members],
    );
    expect(st.rows.every((c) => c.status === 'emigrated' && c.status_caused_by === `tick:demographic:${TICK1}`)).toBe(true);
    const ev = await db.pool.query<{ type: string; s: number }>(
      `SELECT e.type, sum(m.delta)::int AS s FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
        WHERE e.idempotency_key = $1 GROUP BY e.type`,
      [`tick:demographic:${TICK1}:emigration:hh:${hh.id}`],
    );
    expect(ev.rows).toEqual([{ type: 'emigration', s: -hh.members.length }]);
    // Nada apagado: domicílio e membros ficam; a casa é liberada; empregos encerrados.
    const h = await db.pool.query(`SELECT place_id, (SELECT count(*)::int FROM household_members WHERE household_id = $1 AND left_at IS NULL) AS n FROM households WHERE id = $1`, [hh.id]);
    expect(h.rows[0]).toEqual({ place_id: null, n: hh.members.length });
    const jobs = await db.pool.query(
      `SELECT count(*)::int AS n FROM occupations WHERE citizen_id = ANY($1::uuid[]) AND (valid_to IS NULL OR valid_to > $2)`,
      [hh.members, tickTime(TICK1)],
    );
    expect(jobs.rows[0].n).toBe(0);
    // Só a família livre saiu (as coortes também emigram com a taxa máxima); a conta fecha.
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE status = 'emigrated'`)).rows[0].n).toBe(hh.members.length);
    const sums = await sumByType(db.pool);
    expect(await stateTotal(db.pool)).toBe(1000 + (sums.emigration ?? 0));
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
    // Reexecutar o tick: nada novo.
    expect(await migrationAt(db.pool, TICK1, { seed: 'e', rates: EMIGRATE, dtYears: 1 })).toMatchObject({ individualsEmigrated: 0 });
  });

  it('domicílio com um membro ocupado (tarefa, deslocamento) ou com protagonista do slice não emigra', async () => {
    const db = await mvpDb('mig_busy');
    const hh = await generatedHousehold(db.pool, 'los_santos', 2);
    // Só esta família e a do Carlos (sem a trava do #44) poderiam sair; LW_POP_PROTECT_SLICE segura o Carlos.
    await lockAllBut(db.pool, [...hh.members, ...Object.values(SEED_IDS.citizens)]);
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = NULL WHERE demotion_locked_reason = 'slice_protagonist'`);
    await db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
       VALUES ('PICKUP_PLAYER', true, $1, 'accepted', 'test:tarefa', '2026-12-31T00:00:00Z')`,
      [hh.members[0]],
    );
    const r = await migrationAt(db.pool, TICK1, { seed: 'b', rates: EMIGRATE, dtYears: 1 });
    expect(r.individualsEmigrated).toBe(0);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE status = 'emigrated'`)).rows[0].n).toBe(0);
    // Sem a proteção do slice, a família do Carlos sai inteira.
    const r2 = await migrationAt(db.pool, TICK1 + 1n, { seed: 'b', rates: EMIGRATE, dtYears: 1, protectSlice: false });
    expect(r2.individualsEmigrated).toBe(Object.values(SEED_IDS.citizens).length);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('família do Carlos (slice_protagonist) nunca migra, mesmo sem LW_POP_PROTECT_SLICE e com taxas máximas', async () => {
    const db = await mvpDb('mig_carlos');
    const family = Object.values(SEED_IDS.citizens);
    const locks = await db.pool.query<{ r: string | null }>(`SELECT demotion_locked_reason AS r FROM citizens WHERE id = ANY($1::uuid[])`, [family]);
    expect(locks.rows.every((x) => x.r === 'slice_protagonist')).toBe(true);
    await db.pool.query(`UPDATE occupations SET valid_to = valid_from + interval '1 millisecond' WHERE citizen_id = ANY($1::uuid[]) AND valid_to IS NULL AND job_offer_id IS NULL`, [family]);
    const rates = resolveMigrationRates({ emigration: ALL(50), immigration: ALL(0), internal: { los_santos: { sandy_shores: 50 }, sandy_shores: { los_santos: 50 } } });
    await migrationAt(db.pool, TICK1, { seed: 'k', rates, dtYears: 1, protectSlice: false });
    const c = await db.pool.query(`SELECT DISTINCT status, region FROM citizens WHERE id = ANY($1::uuid[])`, [family]);
    expect(c.rows).toEqual([{ status: 'alive', region: 'los_santos' }]);
    const ev = await db.pool.query(
      `SELECT 1 FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
        WHERE m.citizen_id = ANY($1::uuid[]) AND e.type IN ('emigration', 'internal_migration')`,
      [family],
    );
    expect(ev.rowCount).toBe(0);
    expect((await db.pool.query(`SELECT region, place_id IS NOT NULL AS home FROM households WHERE id = $1`, [SEED_IDS.household])).rows).toEqual([
      { region: 'los_santos', home: true },
    ]);
  });

  it('ponto de extensão (ADR 0008 §6): multiplicador por unidade; 0 segura a unidade, ausente vale 1', async () => {
    const db = await mvpDb('mig_mult');
    const hh = await generatedHousehold(db.pool, 'los_santos', 1);
    await lockAllBut(db.pool, hh.members);
    const seen: string[][] = [];
    const r0 = await migrationAt(db.pool, TICK1, {
      seed: 'x',
      rates: EMIGRATE,
      dtYears: 1,
      emigrationMultiplier: async (_c, keys) => {
        seen.push([...keys]);
        return new Map([[`hh:${hh.id}`, 0]]);
      },
    });
    expect(seen).toEqual([[`hh:${hh.id}`]]);
    expect(r0.individualsEmigrated).toBe(0);
    const r1 = await migrationAt(db.pool, TICK1 + 1n, { seed: 'x', rates: EMIGRATE, dtYears: 1, emigrationMultiplier: async () => new Map() });
    expect(r1.individualsEmigrated).toBe(hh.members.length);
  });

  it('corrida: membro travado por outra conexão depois da lista → unidade pulada (skippedBusy), nada gravado', async () => {
    const db = await mvpDb('mig_race');
    const hh = await generatedHousehold(db.pool, 'los_santos', 1);
    await lockAllBut(db.pool, hh.members);
    const other: PoolClient = await db.pool.connect();
    try {
      await other.query('BEGIN');
      const r = await migrationAt(db.pool, TICK1, {
        seed: 'r',
        rates: EMIGRATE,
        dtYears: 1,
        hooks: {
          afterUnitCandidates: async (units) => {
            expect(units).toEqual([`hh:${hh.id}`]);
            await other.query(`SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE`, [hh.members[0]]);
          },
        },
      });
      expect(r).toMatchObject({ skippedBusy: 1, individualsEmigrated: 0 });
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE status = 'emigrated'`)).rows[0].n).toBe(0);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM demographic_events WHERE idempotency_key LIKE '%:emigration:hh:%'`)).rows[0].n).toBe(0);
  });

  it('migração interna: domicílio sem emprego muda de região com casa nova (internal_migration −1/+1), estado igual; sem casa livre, fica', async () => {
    const db = await mvpDb('mig_internal');
    const hh = await generatedHousehold(db.pool, 'los_santos', 1);
    await lockAllBut(db.pool, hh.members);
    // Sem emprego vigente (quem trabalha fica perto do trabalho).
    await db.pool.query(`UPDATE occupations SET valid_to = valid_from + interval '1 millisecond' WHERE citizen_id = ANY($1::uuid[])`, [hh.members]);
    const rates = resolveMigrationRates({ emigration: ALL(0), immigration: ALL(0), internal: { los_santos: { sandy_shores: 50 }, sandy_shores: {} } });

    // Ocupa todas as casas de Sandy Shores: sem casa livre, a família fica.
    const free = await db.pool.query<{ id: string }>(
      `SELECT p.id FROM places p WHERE p.kind = 'residence' AND p.region = 'sandy_shores'
          AND NOT EXISTS (SELECT 1 FROM households h JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL WHERE h.place_id = p.id)`,
    );
    await db.pool.query(`UPDATE places SET kind = 'other' WHERE id = ANY($1::uuid[])`, [free.rows.map((r) => r.id)]);
    const none = await migrationAt(db.pool, TICK1, { seed: 'i', rates, dtYears: 1 });
    expect(none).toMatchObject({ noResidence: 1, individualsMoved: 0, failures: 0 });

    // Uma casa livre em Sandy Shores.
    const house = await db.pool.query<{ id: string }>(
      `INSERT INTO places (code, name, kind, region, x, y, z, source) VALUES ('test:ss:casa', 'Casa de teste', 'residence', 'sandy_shores', 1900, 3700, 32, 'teste')
       RETURNING id`,
    );
    const before = await populationTotals(db.pool);
    const r = await migrationAt(db.pool, TICK1 + 1n, { seed: 'i', rates, dtYears: 1 });
    expect(r).toMatchObject({ householdsMoved: 1, individualsMoved: hh.members.length, failures: 0 });
    const h = await db.pool.query(`SELECT region, place_id FROM households WHERE id = $1`, [hh.id]);
    expect(h.rows[0]).toEqual({ region: 'sandy_shores', place_id: house.rows[0]!.id });
    const c = await db.pool.query(`SELECT DISTINCT region, status FROM citizens WHERE id = ANY($1::uuid[])`, [hh.members]);
    expect(c.rows).toEqual([{ region: 'sandy_shores', status: 'alive' }]);
    const after = await populationTotals(db.pool);
    expect(after.los_santos).toBe(before.los_santos! - hh.members.length);
    expect(after.sandy_shores).toBe(before.sandy_shores! + hh.members.length);
    const ev = await db.pool.query<{ type: string }>(`SELECT type FROM demographic_events WHERE idempotency_key = $1`, [
      `tick:demographic:${TICK1 + 1n}:internal_migration:hh:${hh.id}`,
    ]);
    expect(ev.rows).toEqual([{ type: 'internal_migration' }]);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('quem trabalha não muda de região pelo fluxo', async () => {
    const db = await mvpDb('mig_working');
    const { rows } = await db.pool.query<{ household_id: string }>(
      `SELECT m.household_id FROM household_members m JOIN occupations o ON o.citizen_id = m.citizen_id
        JOIN households h ON h.id = m.household_id
        WHERE m.left_at IS NULL AND o.valid_to IS NULL AND h.region = 'los_santos' AND h.id <> $1 ORDER BY 1 LIMIT 1`,
      [SEED_IDS.household],
    );
    const members = (
      await db.pool.query<{ id: string }>(`SELECT citizen_id AS id FROM household_members WHERE household_id = $1 AND left_at IS NULL`, [
        rows[0]!.household_id,
      ])
    ).rows.map((r) => r.id);
    await lockAllBut(db.pool, members);
    const rates = resolveMigrationRates({ emigration: ALL(0), immigration: ALL(0), internal: { los_santos: { sandy_shores: 50 }, sandy_shores: {} } });
    const r = await migrationAt(db.pool, TICK1, { seed: 'w', rates, dtYears: 1 });
    expect(r).toMatchObject({ individualsMoved: 0, noResidence: 0 });
  });
});

describe('guarda por tipo de evento (0021)', () => {
  async function tryChange(pool: Pool, type: string, update: string): Promise<unknown> {
    return withTransaction(pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: `test:${type}:${update}`, type: type as never, caused_by: 'admin:teste', reason: 'teste', virtual_time: VT });
      await moveCitizen(c, ev!, SEED_IDS.citizens.carlos, 'los_santos', -1);
      if (update.includes('region')) await moveCitizen(c, ev!, SEED_IDS.citizens.carlos, 'sandy_shores', 1);
      await c.query(`SELECT lw_set_cause('status_cause', 'admin:teste')`);
      await c.query(`UPDATE citizens SET ${update} WHERE id = $1`, [SEED_IDS.citizens.carlos]);
    }).then(
      () => 'ok',
      (e: Error) => e.message,
    );
  }

  it('morrer só com death, emigrar só com emigration, mudar de região só com internal_migration (ou adjustment)', async () => {
    const db = await freshDb('mig_guard');
    await seedCarlos(db.pool);
    expect(await tryChange(db.pool, 'death', `status = 'emigrated'`)).toMatch(/emigrated .* só com evento emigration ou adjustment/);
    expect(await tryChange(db.pool, 'emigration', `status = 'dead'`)).toMatch(/dead .* só com evento death ou adjustment/);
    expect(await tryChange(db.pool, 'promotion', `region = 'sandy_shores'`)).toMatch(/troca de região .* só com evento internal_migration/);
    expect(await tryChange(db.pool, 'emigration', `status = 'emigrated'`)).toBe('ok');
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });
});

describe('LEI-09 (ADR 0014): política de imigração por região', () => {
  it('L1-09 a 15.000 em Sandy Shores: em 28 dias, as chegadas lá ≈ 1,5 × as do seed com a mesma semente; Los Santos igual', async () => {
    // 2 % por tick: chegadas suficientes para o arredondamento com carry não pesar. A razão fica um
    // pouco acima de 1,5 porque a célula que recebe mais também cresce mais (juros compostos em 28 ticks).
    const IMM = resolveMigrationRates({ emigration: ALL(0), immigration: ALL(2), internal: { los_santos: {}, sandy_shores: {} } });
    const [seed, law, scaled] = [await freshDb('mig_law_seed'), await freshDb('mig_law_on'), await freshDb('mig_law_x15')];
    for (const db of [seed, law, scaled]) await seedPopulationMvp(db.pool);
    await law.pool.query(
      `INSERT INTO policy_params (param, scope, value, valid_from_week, caused_by, created_virtual)
       VALUES ('population.immigration_bps', 'sandy_shores', 15000, '2026-W01', 'bill:00000000-0000-4000-8000-000000000009:enacted', $1)`,
      [VT],
    );
    const base: MigrationFlowOptions = { seed: 'lei09', rates: IMM, dtYears: 0.01 };
    const withLaw: MigrationFlowOptions = { ...base, immigrationMultiplier: immigrationMultiplierAt(seedValues(DEFAULT_LAW_SEEDS)) };
    for (let i = 0n; i < 28n; i++) {
      await migrationAt(seed.pool, TICK1 + i, base);
      await migrationAt(law.pool, TICK1 + i, withLaw);
      // Referência: as taxas de imigração × 1,5 em todas as regiões, sem a lei.
      await migrationAt(scaled.pool, TICK1 + i, { ...base, rates: { ...IMM, immigration: scaleImmigration(IMM.immigration, 1.5) } });
    }
    const arrivals = async (db: TestDatabase) =>
      Object.fromEntries(
        (
          await db.pool.query<{ region_code: string; s: number }>(
            `SELECT m.region_code, sum(m.delta)::int AS s FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
              WHERE e.type = 'immigration' GROUP BY 1`,
          )
        ).rows.map((r) => [r.region_code, r.s]),
      ) as Record<string, number>;
    const [a, b, x] = [await arrivals(seed), await arrivals(law), await arrivals(scaled)];
    expect(a.sandy_shores).toBeGreaterThan(100);
    // Mesma semente: Sandy Shores com a lei é exatamente o seed × 1,5; Los Santos é exatamente o seed.
    expect(b.sandy_shores).toBe(x.sandy_shores);
    expect(b.los_santos).toBe(a.los_santos);
    expect(b.sandy_shores! / a.sandy_shores!).toBeGreaterThan(1.5);
    expect(b.sandy_shores! / a.sandy_shores!).toBeLessThan(1.8);
    expect((await computeReconciliation(law.pool)).ok).toBe(true);
  });
});
