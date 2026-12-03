// Fluxos demográficos (F3-03; ADR 0006 §9, TCK-03; documento §6.1–§6.4): nascimentos, óbitos e
// envelhecimento no tick `demographic`, com reconciliação R1–R3 sempre fechando.
import { pino } from 'pino';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler, type TickContext } from '../src/clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import {
  ageBandOf,
  agedCell,
  computeReconciliation,
  ensureCell,
  generateIndividuals,
  moveCell,
  openEvent,
  populationFlowMetrics,
  populationTotals,
  registerPopulation,
  resolvePopulationRates,
  runDemographicFlows,
  runPendingReconciliations,
  seedPopulationMvp,
  type FlowOptions,
  type FlowReport,
} from '../src/domain/population/index.js';
import { loadConfig } from '../src/config.js';
import { DeferredCommands } from '../src/commands/outbox.js';
import { markCitizenDead } from '../src/domain/citizens/repository.js';
import { confirmJobOffer, createJobOffer, runPayrollTick } from '../src/domain/employment/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, createTestDatabaseFrom, type TestDatabase } from './helpers/db.js';

// Arquivo pesado: roda na fase "mundo" do vitest.config.ts (prazo de 180 s, hook de 300 s).

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T12:00:00.000Z');
const DAY_S = 86_400;
const dbs: TestDatabase[] = [];

// Cada teste apaga os próprios bancos (o teste de um ano é longo; não acumular conexões).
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

/** Mundo do MVP: Carlos e família + coortes até 1.000 + gerador até 10%. */
async function mvpDb(name: string, seed = 's1'): Promise<TestDatabase> {
  // Clonado de um modelo montado uma vez por execução e por `seed` (ver createTestDatabaseFrom).
  const db = await createTestDatabaseFrom(name, {
    key: `population_flows_${seed.replace(/[^a-z0-9]/gi, '_')}`,
    build: async (pool) => {
      await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
      await seedCarlos(pool);
      await seedPopulationMvp(pool);
      for (const region of ['los_santos', 'sandy_shores']) await generateIndividuals(pool, { seed, region, virtualTime: VT });
    },
  });
  dbs.push(db);
  return db;
}

/**
 * Tira a trava slice_protagonist do seed (#44) para testar o caminho comum de Carlos, Marta e
 * Lucas; a proteção em si tem teste próprio.
 */
async function unlockSlice(pool: Pool): Promise<void> {
  await pool.query(`UPDATE citizens SET demotion_locked_reason = NULL WHERE demotion_locked_reason = 'slice_protagonist'`);
}

/** Roda os fluxos de um tick N numa transação própria (como o agendador faria). */
async function flowsAt(pool: Pool, tickNo: bigint, opts: FlowOptions): Promise<FlowReport> {
  return withTransaction(pool, (client) =>
    runDemographicFlows(
      { client, tickNo, virtualTime: new Date(Number(tickNo) * DAY_S * 1000), causedBy: `tick:demographic:${tickNo}`, log: logger },
      opts,
    ),
  );
}

const TICK0 = BigInt(Math.floor(VT.getTime() / 1000 / DAY_S));

async function cohortMoves(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT e.type, e.idempotency_key LIKE 'tick:demographic:%' AS from_tick, c.region_code, c.age_band, c.sex, c.income_band, c.work_status, m.delta
       FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id JOIN population_cohorts c ON c.id = m.cohort_id
      WHERE e.type IN ('birth', 'death', 'aging')
      ORDER BY e.type, c.region_code, c.age_band, c.sex, c.income_band, c.work_status, m.delta`,
  );
  return rows;
}

async function citizenMoves(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT e.type, e.idempotency_key, m.citizen_id, m.region_code, m.delta
       FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
      WHERE m.citizen_id IS NOT NULL AND e.idempotency_key LIKE 'tick:demographic:%'
      ORDER BY e.idempotency_key, m.citizen_id`,
  );
  return rows;
}

async function sumByType(pool: Pool): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ type: string; s: string }>(
    `SELECT e.type, sum(m.delta) AS s FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id GROUP BY e.type`,
  );
  return Object.fromEntries(rows.map((r) => [r.type, Number(r.s)]));
}

async function stateTotal(pool: Pool): Promise<number> {
  return Object.values(await populationTotals(pool)).reduce((a, b) => a + b, 0);
}

describe('regras puras', () => {
  it('envelhecimento: transições de escola, trabalho e aposentadoria', () => {
    expect(agedCell({ age_band: '0_4', sex: 'f', income_band: 'none', work_status: 'child' })).toEqual({
      age_band: '5_14',
      sex: 'f',
      income_band: 'none',
      work_status: 'student',
    });
    expect(agedCell({ age_band: '15_24', sex: 'm', income_band: 'none', work_status: 'student' })).toMatchObject({
      age_band: '25_34',
      work_status: 'unemployed',
      income_band: 'none',
    });
    expect(agedCell({ age_band: '15_24', sex: 'm', income_band: 'low', work_status: 'employed' })).toMatchObject({
      age_band: '25_34',
      work_status: 'employed',
      income_band: 'low',
    });
    expect(agedCell({ age_band: '55_64', sex: 'f', income_band: 'none', work_status: 'unemployed' })).toMatchObject({
      age_band: '65_plus',
      work_status: 'retired',
      income_band: 'low',
    });
    expect(agedCell({ age_band: '55_64', sex: 'f', income_band: 'none', work_status: 'inactive' })).toMatchObject({
      age_band: '65_plus',
      work_status: 'inactive',
    });
    expect(agedCell({ age_band: '65_plus', sex: 'f', income_band: 'low', work_status: 'retired' })).toBeNull();
    expect([0, 4, 5, 14, 15, 64, 65, 99].map(ageBandOf)).toEqual(['0_4', '0_4', '5_14', '5_14', '15_24', '55_64', '65_plus', '65_plus']);
  });

  it('LW_POP_RATES: sobrescrita parcial validada; padrões nas demais faixas', () => {
    const base = { LW_DATABASE_URL: 'postgres://x', LW_REDIS_URL: 'redis://x', LW_BRIDGE_TOKEN: 'abcdefghijklmnopqrstuvwxyz012345' };
    const cfg = loadConfig({ ...base, LW_POP_RATES: '{"mortality":{"65_plus":0.08},"maleBirthRatio":0.5}' });
    const rates = resolvePopulationRates(cfg.LW_POP_RATES);
    expect(rates.mortality['65_plus']).toBe(0.08);
    expect(rates.mortality['0_4']).toBe(0.002);
    expect(rates.maleBirthRatio).toBe(0.5);
    expect(() => loadConfig({ ...base, LW_POP_RATES: '{"fertility":{"5_14":0.1}}' })).toThrow(/taxas demográficas/);
    expect(() => loadConfig({ ...base, LW_POP_RATES: '{"mortalidade":{}}' })).toThrow(/taxas demográficas/);
  });
});

describe('fluxos por coorte', () => {
  const HIGH = resolvePopulationRates({
    mortality: { '0_4': 0.2, '5_14': 0.2, '15_24': 0.2, '25_34': 0.2, '35_44': 0.2, '45_54': 0.2, '55_64': 0.2, '65_plus': 0.4 },
    fertility: { '15_24': 0.3, '25_34': 0.4, '35_44': 0.2 },
  });

  it('determinístico com semente: dois bancos iguais geram os mesmos eventos de coorte; reexecutar o tick não duplica', async () => {
    const [a, b] = [await mvpDb('flw_det_a'), await mvpDb('flw_det_b')];
    const opts: FlowOptions = { seed: 'flw', rates: HIGH, dtYears: 0.25 };
    const ra = await flowsAt(a.pool, TICK0, opts);
    await flowsAt(b.pool, TICK0, opts);
    expect(ra.deaths).toBeGreaterThan(0);
    expect(ra.births).toBeGreaterThan(0);
    expect(ra.aged).toBeGreaterThan(0);
    expect(await cohortMoves(a.pool)).toEqual(await cohortMoves(b.pool));
    // Individualizados também: óbitos e nascimentos com os mesmos ids nos dois bancos.
    expect(await citizenMoves(a.pool)).toEqual(await citizenMoves(b.pool));

    // Mesmo tick de novo (retry/recuperação): nada novo.
    const eventsBefore = (await a.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n;
    const again = await flowsAt(a.pool, TICK0, opts);
    expect(again).toMatchObject({ deaths: 0, births: 0, aged: 0, familyBirths: 0, individualDeaths: 0, failures: 0 });
    expect((await a.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n).toBe(eventsBefore);
    const dupKeys = await a.pool.query(`SELECT idempotency_key FROM demographic_events GROUP BY 1 HAVING count(*) > 1`);
    expect(dupKeys.rows).toEqual([]);

    // A conta fecha: total = inicial + nascimentos − óbitos; R1–R3 valem.
    const sums = await sumByType(a.pool);
    expect(await stateTotal(a.pool)).toBe(1000 + (sums.birth ?? 0) + (sums.death ?? 0));
    expect(sums.aging ?? 0).toBe(0);
    expect((await computeReconciliation(a.pool)).ok).toBe(true);
    // Chaves no formato do ADR §4.2.
    const keys = await a.pool.query<{ k: string }>(`SELECT idempotency_key AS k FROM demographic_events WHERE type IN ('aging') LIMIT 1`);
    expect(keys.rows[0]!.k).toMatch(new RegExp(`^tick:demographic:${TICK0}:aging:[0-9a-f-]{36}$`));
  });

  it('TCK-03: célula com size 2 e óbito que pediria 3 → célula 0, evento −2, sobra no carry, métrica sobe e o tick termina', async () => {
    const db = await freshDb('flw_tck03');
    const cellId = await withTransaction(db.pool, async (c) => {
      const id = await ensureCell(c, { region_code: 'sandy_shores', age_band: '65_plus', sex: 'f', income_band: 'low', work_status: 'retired' });
      const ev = await openEvent(c, { idempotency_key: 'seed:t03', type: 'seed', caused_by: 'seed:t03', virtual_time: VT });
      await moveCell(c, ev!, id, 2);
      // Fração acumulada de ticks anteriores: 1 óbito "devido".
      await c.query(`UPDATE population_cohorts SET carry = '{"death": 1}'::jsonb WHERE id = $1`, [id]);
      return id;
    });
    let t = 0;
    const clock = await VirtualClock.resume(db.pool, { scale: DAY_S, realNow: () => t });
    const registry = new TickRegistry();
    registerPopulation(registry, { flows: { seed: 't03', rates: resolvePopulationRates({ mortality: { '65_plus': 50 } }), dtYears: 1 } });
    const scheduler = new TickScheduler({
      pool: db.pool,
      clock,
      registry,
      logger,
      intervals: { fast: 3650 * DAY_S, medium: 3650 * DAY_S, slow: 3650 * DAY_S, demographic: DAY_S },
    });
    const clampedBefore = populationFlowMetrics.clampedTotal;
    const ran = (await scheduler.runDue()).filter((r) => r.kind === 'demographic');
    expect(ran).toHaveLength(1);
    const cell = await db.pool.query(`SELECT size, carry FROM population_cohorts WHERE id = $1`, [cellId]);
    expect(cell.rows[0].size).toBe(0);
    expect(cell.rows[0].carry).toMatchObject({ death: 1, tick: ran[0]!.tickNo.toString() });
    const ev = await db.pool.query(
      `SELECT e.idempotency_key, e.caused_by, sum(m.delta)::int AS s FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
        WHERE e.type = 'death' GROUP BY e.id`,
    );
    expect(ev.rows).toEqual([
      { idempotency_key: `tick:demographic:${ran[0]!.tickNo}:death:${cellId}`, caused_by: `tick:demographic:${ran[0]!.tickNo}`, s: -2 },
    ]);
    expect(populationFlowMetrics.clampedTotal).toBe(clampedBefore + 1);
    expect((await db.pool.query(`SELECT last_tick_no FROM world_ticks WHERE kind = 'demographic'`)).rows[0].last_tick_no).toBe(
      ran[0]!.tickNo.toString(),
    );
    // Célula vazia não é mais debitada (nem conta clamp de novo) no tick seguinte.
    t += 1000;
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(1);
    expect(populationFlowMetrics.clampedTotal).toBe(clampedBefore + 1);
    await runPendingReconciliations(db.pool, logger);
    expect((await db.pool.query(`SELECT ok FROM population_reconciliations ORDER BY id`)).rows).toEqual([{ ok: true }, { ok: true }]);
  });

  it('regressão (F3-04): os fluxos mesclam o carry; as chaves da migração (emigration, to:<r>, mtick) ficam', async () => {
    const db = await freshDb('flw_carry_merge');
    const cellId = await withTransaction(db.pool, async (c) => {
      const id = await ensureCell(c, { region_code: 'los_santos', age_band: '45_54', sex: 'm', income_band: 'mid', work_status: 'employed' });
      const ev = await openEvent(c, { idempotency_key: 'seed:merge', type: 'seed', caused_by: 'seed:merge', virtual_time: VT });
      await moveCell(c, ev!, id, 50);
      await c.query(
        `UPDATE population_cohorts SET carry = '{"emigration": 0.4, "to:sandy_shores": 0.7, "immigration": 0.2, "mtick": "5", "death": 0.1}'::jsonb WHERE id = $1`,
        [id],
      );
      return id;
    });
    const r = await flowsAt(db.pool, TICK0, { seed: 'm', rates: resolvePopulationRates(), dtYears: 0.25 });
    expect(r.failures).toBe(0);
    const { carry } = (await db.pool.query(`SELECT carry FROM population_cohorts WHERE id = $1`, [cellId])).rows[0];
    expect(carry).toMatchObject({ emigration: 0.4, 'to:sandy_shores': 0.7, immigration: 0.2, mtick: '5', tick: TICK0.toString() });
    expect(Object.keys(carry).sort()).toEqual(['aging', 'birth', 'death', 'emigration', 'immigration', 'mtick', 'tick', 'to:sandy_shores']);
    expect(carry.death).not.toBe(0.1); // a chave do F3-03 foi atualizada pelo tick
  });

  it('erro numa célula vira alerta e não derruba o tick; as demais células seguem', async () => {
    const db = await mvpDb('flw_err');
    // Divergência injetada (superusuário): qualquer movimento nessa célula cai no R2.
    const bad = (
      await db.pool.query(
        `SELECT id FROM population_cohorts WHERE region_code = 'los_santos' AND age_band = '65_plus' ORDER BY size DESC, id LIMIT 1`,
      )
    ).rows[0].id as string;
    const cl: PoolClient = await db.pool.connect();
    try {
      await cl.query(`SET session_replication_role = replica`);
      await cl.query('UPDATE population_cohorts SET size = size + 1 WHERE id = $1', [bad]);
      await cl.query(`SET session_replication_role = origin`);
    } finally {
      cl.release();
    }
    let t = 0;
    const clock = await VirtualClock.resume(db.pool, { scale: DAY_S, realNow: () => t });
    const registry = new TickRegistry();
    registerPopulation(registry, { flows: { seed: 'err', rates: HIGH, dtYears: 1 } });
    const scheduler = new TickScheduler({
      pool: db.pool,
      clock,
      registry,
      logger,
      intervals: { fast: 3650 * DAY_S, medium: 3650 * DAY_S, slow: 3650 * DAY_S, demographic: DAY_S },
    });
    const ran = (await scheduler.runDue()).filter((r) => r.kind === 'demographic');
    expect(ran).toHaveLength(1);
    const alerts = await db.pool.query(`SELECT detail FROM system_alerts WHERE kind = 'population.flow_failed'`);
    expect(alerts.rows.map((r) => r.detail.cohort_id)).toContain(bad);
    expect(alerts.rows.find((r) => r.detail.cohort_id === bad)!.detail.error).toMatch(/R2/);
    // A célula divergente ficou como estava (sem evento); outras tiveram fluxo.
    expect(
      (await db.pool.query(
        `SELECT count(*)::int AS n FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
          WHERE m.cohort_id = $1 AND e.caused_by LIKE 'tick:%'`,
        [bad],
      )).rows[0].n,
    ).toBe(0);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM demographic_events WHERE type = 'death'`)).rows[0].n).toBeGreaterThan(0);
    await runPendingReconciliations(db.pool, logger);
    const rec = await db.pool.query(`SELECT ok, detail FROM population_reconciliations`);
    expect(rec.rows[0].ok).toBe(false);
    expect(rec.rows[0].detail.r2.map((r: { cohort_id: string }) => r.cohort_id)).toEqual([bad]);
  });
});

describe('individualizados', () => {
  it('óbito de individualizado pelo tick usa markCitizenDead: evento death por episódio, causa do tick', async () => {
    const db = await mvpDb('flw_ind_death');
    await unlockSlice(db.pool);
    const alive = (await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND status = 'alive'`)).rows[0].n;
    const rates = resolvePopulationRates({
      mortality: { '0_4': 50, '5_14': 50, '15_24': 50, '25_34': 50, '35_44': 50, '45_54': 50, '55_64': 50, '65_plus': 50 },
      fertility: { '15_24': 0, '25_34': 0, '35_44': 0, '45_54': 0 },
    });
    const r = await flowsAt(db.pool, TICK0, { seed: 'd', rates, dtYears: 1, protectSlice: false });
    expect(r.individualDeaths).toBe(alive);
    const carlos = await db.pool.query(`SELECT status, status_caused_by FROM citizens WHERE id = $1`, [SEED_IDS.citizens.carlos]);
    expect(carlos.rows[0]).toEqual({ status: 'dead', status_caused_by: `tick:demographic:${TICK0}` });
    const ev = await db.pool.query(`SELECT caused_by, virtual_time FROM demographic_events WHERE idempotency_key = $1`, [
      `death:${SEED_IDS.citizens.carlos}:1`,
    ]);
    expect(ev.rows[0]).toEqual({ caused_by: `tick:demographic:${TICK0}`, virtual_time: new Date(Number(TICK0) * DAY_S * 1000) });
    // Todas as coortes também morreram (mortalidade 50/ano): o estado zera e a conta fecha.
    expect(await stateTotal(db.pool)).toBe(0);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('quem está em deslocamento, com tarefa não terminal ou materializado não morre pelo fluxo', async () => {
    const db = await mvpDb('flw_ind_protect');
    await unlockSlice(db.pool);
    const { carlos, marta, lucas } = SEED_IDS.citizens;
    const others = (
      await db.pool.query<{ id: string }>(
        `SELECT id FROM citizens WHERE kind = 'npc' AND status = 'alive' AND NOT (id = ANY($1::uuid[])) ORDER BY id LIMIT 5`,
        [[carlos, marta, lucas]],
      )
    ).rows.map((r) => r.id);
    const [accepted, enRoute, arrived, materialized, commanded] = others as [string, string, string, string, string];
    const task = (who: string, status: string) =>
      db.pool.query(
        `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
         VALUES ('PICKUP_PLAYER', true, $1, $2, 'test:tarefa', '2026-12-31T00:00:00Z')`,
        [who, status],
      );
    await task(carlos, 'in_progress');
    await task(accepted, 'accepted');
    await task(enRoute, 'en_route');
    await task(arrived, 'arrived');
    await db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'npc.entity.state', $2::jsonb, now())`,
      [randomUUID(), JSON.stringify({ citizen_id: materialized, state: 'materialized' })],
    );
    await db.pool.query(
      `INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('npc.materialize', $1::jsonb, 'test:cmd')`,
      [JSON.stringify({ citizen_id: commanded })],
    );
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'test:viagem')`);
      await c.query(
        `UPDATE citizens SET logical_position = jsonb_build_object('kind', 'in_transit', 'from', logical_position->'place_id',
                'to', logical_position->'place_id', 'departed_at_virtual', '2026-12-03T12:00:00.000Z', 'eta_virtual', '2026-12-03T13:00:00.000Z')
          WHERE id = $1`,
        [marta],
      );
    });
    const all50 = Object.fromEntries(['0_4', '5_14', '15_24', '25_34', '35_44', '45_54', '55_64', '65_plus'].map((b) => [b, 50]));
    await flowsAt(db.pool, TICK0, { seed: 'p', rates: resolvePopulationRates({ mortality: all50 }), dtYears: 1, protectSlice: false });
    const ids = [carlos, marta, lucas, ...others];
    const st = await db.pool.query(`SELECT id, status FROM citizens WHERE id = ANY($1::uuid[])`, [ids]);
    const status = Object.fromEntries(st.rows.map((r) => [r.id, r.status]));
    expect(status).toEqual({
      [carlos]: 'alive',
      [marta]: 'alive',
      [lucas]: 'dead',
      [accepted]: 'alive',
      [enRoute]: 'alive',
      [arrived]: 'alive',
      [materialized]: 'alive',
      [commanded]: 'alive',
    });
    // Nenhuma tarefa aberta ficou com dono morto.
    const zombie = await db.pool.query(
      `SELECT 1 FROM tasks t JOIN citizens c ON c.id = t.assignee_citizen_id
        WHERE c.status = 'dead' AND t.status NOT IN ('completed', 'failed', 'cancelled')`,
    );
    expect(zombie.rowCount).toBe(0);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('corrida: tarefa criada por outra conexão depois da lista de candidatos → reconferido sob a trava, não morre', async () => {
    const db = await mvpDb('flw_race');
    const all50 = Object.fromEntries(['0_4', '5_14', '15_24', '25_34', '35_44', '45_54', '55_64', '65_plus'].map((b) => [b, 50]));
    let victim: string | undefined;
    const r = await flowsAt(db.pool, TICK0, {
      seed: 'race',
      rates: resolvePopulationRates({ mortality: all50 }),
      dtYears: 1,
      hooks: {
        // Depois do SELECT de candidatos e antes do laço: o "turno do agente" (outra conexão,
        // já confirmada) cria uma tarefa aceita para o primeiro candidato.
        afterDeathCandidates: async (ids) => {
          victim = ids[0];
          await db.pool.query(
            `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
             VALUES ('PICKUP_PLAYER', true, $1, 'accepted', 'test:corrida', '2026-12-31T00:00:00Z')`,
            [victim],
          );
        },
      },
    });
    expect(victim).toBeDefined();
    expect(r.skippedBusy).toBe(1);
    expect(r.individualDeaths).toBeGreaterThan(0);
    expect((await db.pool.query(`SELECT status FROM citizens WHERE id = $1`, [victim])).rows[0].status).toBe('alive');
    const zombie = await db.pool.query(
      `SELECT 1 FROM tasks t JOIN citizens c ON c.id = t.assignee_citizen_id
        WHERE c.status = 'dead' AND t.status NOT IN ('completed', 'failed', 'cancelled')`,
    );
    expect(zombie.rowCount).toBe(0);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('protagonistas do slice não morrem nem têm filho pelo fluxo (LW_POP_PROTECT_SLICE e trava slice_protagonist)', async () => {
    const db = await mvpDb('flw_slice');
    const { carlos, marta, lucas } = SEED_IDS.citizens;
    // Um individualizado gerado com a trava do #44, e a família dele.
    const locked = (
      await db.pool.query<{ id: string; household_id: string }>(
        `SELECT c.id, m.household_id FROM citizens c JOIN household_members m ON m.citizen_id = c.id AND m.left_at IS NULL
          WHERE c.kind = 'npc' AND c.sex = 'f' AND c.birth_date > '1985-01-01' AND c.birth_date < '2005-01-01'
            AND m.household_id <> $1
            AND EXISTS (SELECT 1 FROM household_members o JOIN citizens a ON a.id = o.citizen_id
                         WHERE o.household_id = m.household_id AND o.left_at IS NULL AND a.id <> c.id AND a.birth_date < '2008-01-01')
            AND NOT EXISTS (SELECT 1 FROM household_members o JOIN citizens k ON k.id = o.citizen_id
                             WHERE o.household_id = m.household_id AND o.left_at IS NULL AND k.birth_date > '2025-11-01')
          ORDER BY c.id LIMIT 1`,
        [SEED_IDS.household],
      )
    ).rows[0]!;
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = 'slice_protagonist' WHERE id = $1`, [locked.id]);
    const all50 = Object.fromEntries(['15_24', '25_34', '35_44', '45_54'].map((b) => [b, 50]));
    const rates = resolvePopulationRates({ fertility: all50 });
    // Primeiro só nascimentos (mortalidade padrão, quase nula em 1 dia), depois só óbitos.
    const births = await flowsAt(db.pool, TICK0, { seed: 's', rates, dtYears: 1 });
    expect(births.familyBirths).toBeGreaterThan(0);
    const babiesIn = async (hh: string) =>
      (
        await db.pool.query(
          `SELECT 1 FROM demographic_events WHERE type = 'birth' AND idempotency_key LIKE '%:birth:hh:' || $1`,
          [hh],
        )
      ).rowCount;
    expect(await babiesIn(SEED_IDS.household)).toBe(0);
    expect(await babiesIn(locked.household_id)).toBe(0);
    const allMort = Object.fromEntries(['0_4', '5_14', '15_24', '25_34', '35_44', '45_54', '55_64', '65_plus'].map((b) => [b, 50]));
    // Sem a flag: só a trava slice_protagonist (do seed, #44) protege a família do Carlos.
    const deaths = await flowsAt(db.pool, TICK0 + 1n, { seed: 's', rates: resolvePopulationRates({ mortality: allMort }), dtYears: 1, protectSlice: false });
    expect(deaths.individualDeaths).toBeGreaterThan(0);
    const st = await db.pool.query(`SELECT id, status FROM citizens WHERE id = ANY($1::uuid[])`, [[carlos, marta, lucas, locked.id]]);
    expect(st.rows.every((r) => r.status === 'alive')).toBe(true);
    expect(st.rows).toHaveLength(4);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('nascimento em família individualizada: cidadão novo no domicílio, evento birth; um por domicílio e sem repetir', async () => {
    const db = await mvpDb('flw_fam_birth');
    await unlockSlice(db.pool);
    const rates = resolvePopulationRates({ fertility: { '15_24': 50, '25_34': 50, '35_44': 50, '45_54': 50 }, mortality: { '0_4': 0 } });
    const totalBefore = await stateTotal(db.pool);
    const r1 = await flowsAt(db.pool, TICK0, { seed: 'b', rates, dtYears: 1, protectSlice: false });
    expect(r1.familyBirths).toBeGreaterThan(0);
    const kid = await db.pool.query(
      `SELECT c.id, c.first_name, c.last_name, c.birth_date::text AS birth_date, c.region, c.population_tier, c.logical_position, m.role
         FROM household_members m JOIN citizens c ON c.id = m.citizen_id
        WHERE m.household_id = $1 AND c.birth_date >= '2026-01-01'`,
      [SEED_IDS.household],
    );
    expect(kid.rows).toHaveLength(1);
    const tickDate = new Date(Number(TICK0) * DAY_S * 1000).toISOString().slice(0, 10);
    expect(kid.rows[0]).toMatchObject({ last_name: 'Ramos', birth_date: tickDate, region: 'los_santos', population_tier: 'individual', role: 'child' });
    expect(kid.rows[0].logical_position).toMatchObject({ kind: 'at_place' });
    const ev = await db.pool.query(
      `SELECT e.type, e.caused_by, m.delta, m.region_code FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
        WHERE e.idempotency_key = $1`,
      [`tick:demographic:${TICK0}:birth:hh:${SEED_IDS.household}`],
    );
    expect(ev.rows).toEqual([{ type: 'birth', caused_by: `tick:demographic:${TICK0}`, delta: 1, region_code: 'los_santos' }]);
    // Mesmo tick de novo e tick seguinte: o bebê de menos de 1 ano bloqueia outro nascimento na casa.
    expect((await flowsAt(db.pool, TICK0, { seed: 'b', rates, dtYears: 1, protectSlice: false })).familyBirths).toBe(0);
    expect((await flowsAt(db.pool, TICK0 + 1n, { seed: 'b', rates, dtYears: 1, protectSlice: false })).familyBirths).toBe(0);
    const sums = await sumByType(db.pool);
    expect(await stateTotal(db.pool)).toBe(totalBefore + (sums.birth ?? 0) + (sums.death ?? 0));
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });
});

describe('morte e emprego', () => {
  it('a morte encerra o contrato (death), cancela a cobrança não entregue e a já entregue segue; a folha não cobra mais', async () => {
    const db = await freshDb('flw_contract');
    await seedCarlos(db.pool);
    const carlos = SEED_IDS.citizens.carlos;
    const player = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name, last_name, qbox_citizenid, phone_number) VALUES ('player', 'Joana', 'Silva', 'QBX00001', '4155550001') RETURNING id`,
      )
    ).rows[0]!.id;
    const T0 = VT;
    const at = (days: number) => new Date(T0.getTime() + days * DAY_S * 1000);
    const { offer } = await createJobOffer(db.pool, {
      idempotency_key: 'flw-hire',
      npc_citizen_id: carlos,
      employer_citizen_id: player,
      wage_cents: 30_000,
      pay_period: 'daily',
      ttl_minutes: 30,
      caused_by: 'decision:flw',
      virtual_time: T0,
    });
    const hired = await confirmJobOffer(
      db.pool,
      { offer_id: offer.id, employer_citizen_id: player, caused_by: 'event:hire', virtual_time: at(0.001) },
      { decideHire: () => ({ outcome: 'accept' }) },
    );
    if (hired.outcome !== 'hired') throw new Error(hired.outcome);
    const occ = hired.contract.occupation_id;
    const sent: string[] = [];
    const payroll = (tickNo: bigint, when: Date) =>
      withTransaction(db.pool, async (client) => {
        const deferred = new DeferredCommands();
        const ctx: TickContext = {
          client,
          kind: 'slow',
          tickNo,
          virtualTime: when,
          causedBy: `tick:slow:${tickNo}`,
          enqueueCommand: (input) => {
            sent.push(input.type);
            deferred.add(input);
          },
          log: logger,
        };
        const r = await runPayrollTick(ctx);
        await deferred.flush(client);
        return r;
      });
    await payroll(1n, at(2.01)); // períodos 0 e 1 vencidos → 2 cobranças
    expect(sent).toEqual(['money.charge_player', 'money.charge_player']);
    // A cobrança do período 0 já foi entregue à ponte; a do período 1 não.
    await db.pool.query(
      `UPDATE bridge_commands SET delivered_at = now(), delivery_count = 1 WHERE idempotency_key = $1`,
      [`salary:${occ}:0:a1`],
    );
    await markCitizenDead(db.pool, { citizenId: carlos, causedBy: 'event:acidente', virtualTime: at(2.5) });

    const contract = await db.pool.query(`SELECT ended_reason, ended_caused_by, valid_to FROM occupations WHERE id = $1`, [occ]);
    expect(contract.rows[0]).toMatchObject({ ended_reason: 'death', ended_caused_by: 'event:acidente', valid_to: at(2.5) });
    const periods = await db.pool.query(
      `SELECT p.period_no, p.status, mr.status AS mr_status, mr.failure_reason, b.status AS cmd_status, b.result->>'detail' AS cmd_detail
         FROM contract_pay_periods p JOIN money_requests mr ON mr.id = p.money_request_id
         JOIN bridge_commands b ON b.idempotency_key = 'salary:' || p.occupation_id || ':' || p.period_no || ':a1'
        WHERE p.occupation_id = $1 ORDER BY p.period_no`,
      [occ],
    );
    expect(periods.rows).toEqual([
      { period_no: 0, status: 'requested', mr_status: 'requested', failure_reason: null, cmd_status: 'pending', cmd_detail: null },
      { period_no: 1, status: 'failed', mr_status: 'failed', failure_reason: 'cancelled: morte do NPC', cmd_status: 'failed', cmd_detail: 'citizen_dead' },
    ]);
    // A ocupação autônoma não oferece mais o morto.
    expect((await db.pool.query(`SELECT available_for_hire FROM occupations WHERE id = $1`, [SEED_IDS.carlosOccupation])).rows[0].available_for_hire).toBe(false);

    // Folha seguinte (dias depois): nenhuma cobrança nova.
    sent.length = 0;
    await payroll(2n, at(6));
    expect(sent.filter((t) => t === 'money.charge_player')).toEqual([]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM contract_pay_periods WHERE occupation_id = $1`, [occ])).rows[0].n).toBe(2);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });
});

describe('um ano virtual acelerado', () => {
  it('um ano em 52 ticks demographic semanais com as taxas padrão: a conta fecha (§6.4) e R1–R3 ok em todos os ticks', async () => {
    const db = await mvpDb('flw_year');
    let t = 0;
    const clock = await VirtualClock.resume(db.pool, { scale: DAY_S, realNow: () => t });
    const registry = new TickRegistry();
    registerPopulation(registry, { flows: { seed: 'ano', rates: resolvePopulationRates() } });
    const scheduler = new TickScheduler({
      pool: db.pool,
      clock,
      registry,
      logger,
      // Tick semanal (Δt = 7 dias): o mesmo ano com 1/7 das transações (a suíte roda em paralelo).
      intervals: { fast: 3650 * DAY_S, medium: 3650 * DAY_S, slow: 3650 * DAY_S, demographic: 7 * DAY_S },
      maxCatchUp: 400,
    });
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(1);
    t += 364 * 1000; // 364 dias virtuais = 52 semanas
    const ran = (await scheduler.runDue()).filter((r) => r.kind === 'demographic');
    expect(ran).toHaveLength(52);

    const sums = await sumByType(db.pool);
    const births = sums.birth ?? 0;
    const deaths = -(sums.death ?? 0);
    // Pirâmide de 1.000 com as taxas ilustrativas: ~13 nascimentos e ~13 óbitos por ano.
    expect(births).toBeGreaterThan(3);
    expect(deaths).toBeGreaterThan(3);
    expect(sums.aging).toBe(0);
    expect(await stateTotal(db.pool)).toBe(1000 + births - deaths);
    const aged = await db.pool.query(`SELECT coalesce(sum(m.delta) FILTER (WHERE m.delta > 0), 0)::int AS n FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id WHERE e.type = 'aging'`);
    expect(aged.rows[0].n).toBeGreaterThan(50); // ~1/10 de cada faixa por ano
    // Ninguém fica sem chave de tick, e nenhuma chave repete.
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE type IN ('aging') AND caused_by NOT LIKE 'tick:demographic:%'`)).rowCount).toBe(0);
    expect((await db.pool.query(`SELECT idempotency_key FROM demographic_events GROUP BY 1 HAVING count(*) > 1`)).rowCount).toBe(0);
    expect((await db.pool.query(`SELECT 1 FROM system_alerts`)).rowCount).toBe(0);

    await runPendingReconciliations(db.pool, logger);
    const rec = await db.pool.query<{ n: number; ok: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE ok)::int AS ok FROM population_reconciliations`,
    );
    expect(rec.rows[0]).toEqual({ n: 53, ok: 53 });
    // Retomar depois (reinício): nenhum tick a mais, nenhum evento duplicado.
    const events = (await db.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n;
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(0);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n).toBe(events);
  }, 300_000);
});

// Ajuda de tipo para quem chama o handler fora do agendador.
export type _Ctx = Pick<TickContext, 'client'>;
