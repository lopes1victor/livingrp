// Fluxos demográficos (F3-03; ADR 0006 §9, TCK-03; documento §6.1–§6.4): nascimentos, óbitos e
// envelhecimento no tick `demographic`, com reconciliação R1–R3 sempre fechando.
import { pino } from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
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
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T12:00:00.000Z');
const DAY_S = 86_400;
const dbs: TestDatabase[] = [];

afterAll(async () => {
  for (const db of dbs) await db.drop();
});

async function freshDb(name: string): Promise<TestDatabase> {
  const db = await createTestDatabase(name);
  dbs.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
  return db;
}

/** Mundo do MVP: Carlos e família + coortes até 1.000 + gerador até 10%. */
async function mvpDb(name: string, seed = 's1'): Promise<TestDatabase> {
  const db = await freshDb(name);
  await seedCarlos(db.pool);
  await seedPopulationMvp(db.pool);
  for (const region of ['los_santos', 'sandy_shores']) await generateIndividuals(db.pool, { seed, region, virtualTime: VT });
  return db;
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

    // Mesmo tick de novo (retry/recuperação): nada novo.
    const eventsBefore = (await a.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n;
    const again = await flowsAt(a.pool, TICK0, opts);
    expect(again).toMatchObject({ deaths: 0, births: 0, aged: 0, familyBirths: 0, failures: 0 });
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
    const alive = (await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND status = 'alive'`)).rows[0].n;
    const rates = resolvePopulationRates({
      mortality: { '0_4': 50, '5_14': 50, '15_24': 50, '25_34': 50, '35_44': 50, '45_54': 50, '55_64': 50, '65_plus': 50 },
      fertility: { '15_24': 0, '25_34': 0, '35_44': 0, '45_54': 0 },
    });
    const r = await flowsAt(db.pool, TICK0, { seed: 'd', rates, dtYears: 1 });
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

  it('quem está em deslocamento ou com tarefa ativa não morre pelo fluxo', async () => {
    const db = await mvpDb('flw_ind_protect');
    const { carlos, marta, lucas } = SEED_IDS.citizens;
    await db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
       VALUES ('PICKUP_PLAYER', true, $1, 'in_progress', 'test:tarefa', '2026-12-31T00:00:00Z')`,
      [carlos],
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
    await flowsAt(db.pool, TICK0, { seed: 'p', rates: resolvePopulationRates({ mortality: all50 }), dtYears: 1 });
    const st = await db.pool.query(`SELECT id, status FROM citizens WHERE id = ANY($1::uuid[])`, [[carlos, marta, lucas]]);
    expect(Object.fromEntries(st.rows.map((r) => [r.id, r.status]))).toEqual({ [carlos]: 'alive', [marta]: 'alive', [lucas]: 'dead' });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('nascimento em família individualizada: cidadão novo no domicílio, evento birth; um por domicílio e sem repetir', async () => {
    const db = await mvpDb('flw_fam_birth');
    const rates = resolvePopulationRates({ fertility: { '15_24': 50, '25_34': 50, '35_44': 50, '45_54': 50 }, mortality: { '0_4': 0 } });
    const totalBefore = await stateTotal(db.pool);
    const r1 = await flowsAt(db.pool, TICK0, { seed: 'b', rates, dtYears: 1 });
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
    expect((await flowsAt(db.pool, TICK0, { seed: 'b', rates, dtYears: 1 })).familyBirths).toBe(0);
    expect((await flowsAt(db.pool, TICK0 + 1n, { seed: 'b', rates, dtYears: 1 })).familyBirths).toBe(0);
    const sums = await sumByType(db.pool);
    expect(await stateTotal(db.pool)).toBe(totalBefore + (sums.birth ?? 0) + (sums.death ?? 0));
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });
});

describe('um ano virtual acelerado', () => {
  it('365 ticks demographic com as taxas padrão: a conta fecha (§6.4) e R1–R3 ok em todos os ticks', async () => {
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
      intervals: { fast: 3650 * DAY_S, medium: 3650 * DAY_S, slow: 3650 * DAY_S, demographic: DAY_S },
      maxCatchUp: 400,
    });
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(1);
    t += 365 * 1000; // 365 dias virtuais
    const ran = (await scheduler.runDue()).filter((r) => r.kind === 'demographic');
    expect(ran).toHaveLength(365);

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
    expect(rec.rows[0]).toEqual({ n: 366, ok: 366 });
    // Retomar depois (reinício): nenhum tick a mais, nenhum evento duplicado.
    const events = (await db.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n;
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(0);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM demographic_events')).rows[0].n).toBe(events);
  }, 300_000);
});

// Ajuda de tipo para quem chama o handler fora do agendador.
export type _Ctx = Pick<TickContext, 'client'>;
