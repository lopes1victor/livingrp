// Densidade física por região (F3-08; documento §5.5): teto de NPCs materializados por região,
// prioridade quando o teto bate, adiamento (region_density_cap) em vez de falha, nunca tirar NPC
// em tarefa ativa de deslocamento, idempotência sob ticks concorrentes, métrica e alerta.
//
// Cada caso usa uma "zona" própria (regionOf de teste: quadrícula de 4 km) e um jogador próprio,
// para os ocupantes de um caso não contarem no outro. O ponto de embarque de cada PICKUP é o
// próprio ponto do NPC: ninguém anda, e a distância ao jogador (prioridade) fica fixa.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { loadConfig } from '../src/config.js';
import { withTransaction, type PoolClient } from '../src/db.js';
import type { PlannedTask } from '../src/domain/agent/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { collectMetrics } from '../src/http/admin/metrics.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import {
  comparePriority,
  DENSITY_ALERT_KIND,
  defaultRegionOf,
  PhysicalDensity,
  type AmbientOccupant,
  type PhysicalAmbient,
} from '../src/tasks/density.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

type Xyz = { x: number; y: number; z: number };

const logger = pino({ level: 'silent' });
const real = { t: 1_000_000 };
const regionOf = (p: Pick<Xyz, 'x' | 'y'>) => `z${Math.round(p.x / 4000)}:${Math.round(p.y / 4000)}`;
let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let outbox: CommandOutbox;
let events: EventHandlerRegistry;
let tickNo = 0;
let zoneNo = 0;
/** Teto por caso: cada engine é montado com o seu. */
const engines = new Map<number, TaskEngine>();

beforeAll(async () => {
  db = await createTestDatabase('density');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: () => real.t });
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
  events = new EventHandlerRegistry();
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

/** Engine com teto `max` (registrado no outbox uma vez por teto). */
function engineFor(max: number, ambient?: PhysicalAmbient): TaskEngine {
  if (!ambient && engines.has(max)) return engines.get(max)!;
  const e = new TaskEngine(
    { clock, logger, density: new PhysicalDensity({ maxPerRegion: max, fullAlertMin: 1, regionOf }, ambient) },
    { realNowMs: () => real.t },
  );
  if (!ambient) {
    // Um só engine por teto recebe os resultados (o outbox chama todos os registrados).
    if (engines.size === 0) e.register({ events, outbox, ticks: new TickRegistry() });
    engines.set(max, e);
  }
  return e;
}

/** Zona nova: centro numa quadrícula de 4 km (região própria). */
function newZone(): Xyz {
  const i = zoneNo++;
  return { x: ((i % 5) - 2) * 4000, y: (Math.floor(i / 5) - 2) * 4000, z: 30 };
}

interface Player {
  id: string;
  cid: string;
  at: Xyz;
}

async function newPlayer(at: Xyz): Promise<Player> {
  const cid = randomBytes(4).toString('hex').toUpperCase();
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Joana', $1, $2) RETURNING id`,
    [cid, `555${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`],
  );
  const p = { id: rows[0]!.id, cid, at };
  await seen(p);
  return p;
}

/** player.position fresco (vale LW_PLAYER_POSITION_TTL_S reais). */
async function seen(p: Player): Promise<void> {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    { id: randomUUID(), type: 'player.position', occurred_at: new Date().toISOString(), payload: { citizenid: p.cid, coords: p.at, heading: 0 } },
  ]);
  expect(r.rejected).toEqual([]);
}

async function npcAt(at: Xyz, cols: Record<string, unknown> = {}): Promise<string> {
  return insertNpc(db.pool, {
    first_name: 'Moto',
    last_name: 'Rista',
    logical_position: { kind: 'coords', ...at },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    ...cols,
  });
}

const near = (base: Xyz, dx: number): Xyz => ({ x: base.x + dx, y: base.y, z: base.z });
const inMinutes = (m: number) => new Date(clock.nowMs() + m * 60_000).toISOString();

function pickupPlan(player: Player, at: Xyz): PlannedTask[] {
  return [
    {
      seq: 0,
      intent_index: 0,
      type: 'PICKUP_PLAYER',
      is_movement: true,
      initial_status: 'accepted',
      start_condition: null,
      params: {
        pickup: { kind: 'live_position', citizenid: player.cid, coords: at, observed_at: new Date().toISOString() },
        requester_citizen_id: player.id,
      },
      eta_minutes: 10,
      deadline_virtual: inMinutes(600),
    } as PlannedTask,
  ];
}

function driveToPlan(player: Player, to: Xyz): PlannedTask[] {
  return [
    {
      seq: 0,
      intent_index: 0,
      type: 'DRIVE_TO',
      is_movement: true,
      initial_status: 'accepted',
      start_condition: null,
      params: {
        destination: { kind: 'live_position', citizenid: player.cid, coords: to, observed_at: new Date().toISOString() },
        requester_citizen_id: player.id,
      },
      eta_minutes: 10,
      deadline_virtual: inMinutes(600),
    } as PlannedTask,
  ];
}

async function accept(engine: TaskEngine, npc: string, player: Player, plan: PlannedTask[]): Promise<string> {
  const [id] = await withTransaction(db.pool, (client) =>
    engine.insertPlan(client, {
      npc_citizen_id: npc,
      requester_citizen_id: player.id,
      requester_label: 'chefe',
      decision_id: null,
      caused_by: `event:${randomUUID()}`,
      transition_caused_by: `decision:${randomUUID()}`,
      plan,
    }),
  );
  return id!;
}

/** PICKUP com o embarque no próprio ponto do NPC (que fica parado). */
async function pickupAt(engine: TaskEngine, player: Player, at: Xyz, cols: Record<string, unknown> = {}): Promise<{ npc: string; task: string }> {
  const npc = await npcAt(at, cols);
  return { npc, task: await accept(engine, npc, player, pickupPlan(player, at)) };
}

/** Um tick rápido (1 min virtual): viagem, reavaliação dos adiados e vigia do teto. */
async function fastTick(engine: TaskEngine): Promise<void> {
  real.t += 1000;
  tickNo++;
  const cause = `tick:fast:d${tickNo}`;
  await withTransaction(db.pool, async (c) => {
    await engine.advanceTravel(c, clock.now(), cause);
    await engine.retryDeferred(c, clock.now(), cause);
    await engine.densityWatch.run(c, cause);
  });
}

async function task(id: string) {
  const { rows } = await db.pool.query<{ status: string; physical: string | null; deferred: Record<string, unknown> | null; region: string | null }>(
    `SELECT status, params->>'physical' AS physical, params->'materialize_deferred' AS deferred, params->>'physical_region' AS region
       FROM tasks WHERE id = $1`,
    [id],
  );
  return rows[0]!;
}

async function commandTypes(taskId: string): Promise<string[]> {
  const { rows } = await db.pool.query<{ type: string }>('SELECT type FROM bridge_commands WHERE task_id = $1 ORDER BY seq', [taskId]);
  return rows.map((r) => r.type);
}

async function report(taskId: string, type: string, result: Parameters<CommandOutbox['report']>[1]): Promise<void> {
  const { rows } = await db.pool.query<{ id: string }>(
    `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = $2 AND status = 'pending' ORDER BY seq DESC LIMIT 1`,
    [taskId, type],
  );
  expect(rows[0], `${type} pendente da tarefa ${taskId}`).toBeDefined();
  await outbox.report(rows[0]!.id, result);
}

/** Libera a vaga: cancela a tarefa (dematerialize) e a ponte confirma. */
async function free(engine: TaskEngine, taskId: string): Promise<void> {
  await withTransaction(db.pool, (c) => engine.cancelTasks(c, [taskId], 'requester_cancel', `test:cancel:${randomUUID()}`));
  for (const t of ['npc.drive_to', 'npc.materialize']) {
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM bridge_commands WHERE task_id = $1 AND type = $2 AND status = 'pending'`, [taskId, t]);
    for (const r of rows) await outbox.report(r.id, { status: 'failed', detail: 'superseded', data: {} });
  }
  await report(taskId, 'npc.dematerialize', { status: 'ok', data: { coords: { x: 0, y: 0, z: 0 }, heading: 0, hidden: true } });
  expect(await task(taskId)).toMatchObject({ status: 'cancelled', physical: 'dematerialized' });
}

async function deferredEvents(taskId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await db.pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM world_events WHERE type = 'task.materialize_deferred' AND payload->>'task_id' = $1 ORDER BY ingest_seq`,
    [taskId],
  );
  return rows.map((r) => r.payload);
}

async function occupancy(engine: TaskEngine, region: string): Promise<number> {
  return (await engine.density.occupancy(db.pool)).get(region) ?? 0;
}

describe('prioridade (função pura)', () => {
  it('tarefa com jogador > slice_protagonist > mais perto do jogador > id', () => {
    const base = { playerTask: false, sliceProtagonist: false, distanceM: 100, citizenId: 'b' };
    expect(comparePriority({ ...base, playerTask: true, distanceM: 900 }, base)).toBeLessThan(0);
    expect(comparePriority({ ...base, sliceProtagonist: true, distanceM: 900 }, base)).toBeLessThan(0);
    expect(comparePriority({ ...base, playerTask: true }, { ...base, sliceProtagonist: true })).toBeLessThan(0);
    expect(comparePriority({ ...base, distanceM: 50 }, base)).toBeLessThan(0);
    expect(comparePriority({ ...base, distanceM: null }, base)).toBeGreaterThan(0);
    expect(comparePriority({ ...base, citizenId: 'a' }, base)).toBeLessThan(0);
    expect(comparePriority(base, { ...base })).toBe(0);
  });

  it('região padrão: Los Santos ao sul, Blaine County (sandy_shores) ao norte', () => {
    expect(defaultRegionOf({ x: -265, y: -963 })).toBe('los_santos');
    expect(defaultRegionOf({ x: 1850, y: 3700 })).toBe('sandy_shores');
    expect(defaultRegionOf({ x: -150, y: 6400 })).toBe('sandy_shores');
  });
});

describe('config', () => {
  const valid = { LW_DATABASE_URL: 'postgres://u:p@h/db', LW_REDIS_URL: 'redis://h', LW_BRIDGE_TOKEN: 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1eF3hJ5' };
  it('LW_PHYS_MAX_PER_REGION: padrão 15, faixa 10–20; LW_PHYS_FULL_ALERT_MIN: padrão 5', () => {
    const c = loadConfig(valid);
    expect(c.LW_PHYS_MAX_PER_REGION).toBe(15);
    expect(c.LW_PHYS_FULL_ALERT_MIN).toBe(5);
    expect(loadConfig({ ...valid, LW_PHYS_MAX_PER_REGION: '10' }).LW_PHYS_MAX_PER_REGION).toBe(10);
    expect(loadConfig({ ...valid, LW_PHYS_MAX_PER_REGION: '20' }).LW_PHYS_MAX_PER_REGION).toBe(20);
    expect(() => loadConfig({ ...valid, LW_PHYS_MAX_PER_REGION: '9' })).toThrow(/LW_PHYS_MAX_PER_REGION/);
    expect(() => loadConfig({ ...valid, LW_PHYS_MAX_PER_REGION: '21' })).toThrow(/LW_PHYS_MAX_PER_REGION/);
  });
});

describe('teto respeitado', () => {
  it('o terceiro pedido numa região com teto 2 fica adiado (region_density_cap), sem falhar, e sai quando abre vaga', async () => {
    const engine = engineFor(2);
    const z = newZone();
    const player = await newPlayer(z);
    const a = await pickupAt(engine, player, near(z, 40));
    const b = await pickupAt(engine, player, near(z, 80));
    const c = await pickupAt(engine, player, near(z, 120));

    expect(await task(a.task)).toMatchObject({ status: 'en_route', physical: 'materialize_sent', region: regionOf(z), deferred: null });
    expect(await task(b.task)).toMatchObject({ status: 'en_route', physical: 'materialize_sent', region: regionOf(z) });
    // Excedente: segue en_route, sem entidade e sem comando, com o marcador do adiamento.
    expect(await task(c.task)).toMatchObject({
      status: 'en_route',
      physical: 'none',
      deferred: { code: 'region_density_cap', region: regionOf(z), player_task: true, slice_protagonist: false, distance_m: 120 },
    });
    expect(await commandTypes(c.task)).toEqual([]);
    expect(await occupancy(engine, regionOf(z))).toBe(2);

    // Ticks com o teto cheio: continua adiado; um só registro do adiamento.
    await report(a.task, 'npc.materialize', { status: 'ok', data: { ped_net_id: 1, coords: near(z, 40), heading: 0 } });
    for (let i = 0; i < 3; i++) {
      await seen(player);
      await fastTick(engine);
    }
    expect(await task(c.task)).toMatchObject({ status: 'en_route', physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(await commandTypes(c.task)).toEqual([]);
    const evs = await deferredEvents(c.task);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ code: 'region_density_cap', region: regionOf(z), occupants: 2, ahead: 0, max_per_region: 2 });
    // O teto nunca tira quem está em tarefa ativa: nenhum dematerialize para A ou B.
    expect(await commandTypes(a.task)).toEqual(['npc.materialize', 'npc.drive_to']);
    expect(await commandTypes(b.task)).toEqual(['npc.materialize']);

    // Abre vaga: no próximo tick o adiado materializa e o marcador some.
    await free(engine, a.task);
    expect(await occupancy(engine, regionOf(z))).toBe(1);
    await seen(player);
    await fastTick(engine);
    expect(await task(c.task)).toMatchObject({ status: 'en_route', physical: 'materialize_sent', deferred: null, region: regionOf(z) });
    expect(await commandTypes(c.task)).toEqual(['npc.materialize']);
    expect(await occupancy(engine, regionOf(z))).toBe(2);
  });

  it('DRIVE_TO sem entidade herdada: adiado espera em queued e o tick rápido reavalia', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    const occ = await pickupAt(engine, player, near(z, 30));
    expect(await task(occ.task)).toMatchObject({ physical: 'materialize_sent' });

    const npc = await npcAt(near(z, 60));
    const d = await accept(engine, npc, player, driveToPlan(player, near(z, 2000)));
    expect(await task(d)).toMatchObject({ status: 'en_route', physical: 'queued', deferred: { code: 'region_density_cap' } });
    await fastTick(engine);
    expect(await task(d)).toMatchObject({ physical: 'queued' });
    expect(await commandTypes(d)).toEqual([]);

    await free(engine, occ.task);
    await fastTick(engine);
    expect(await task(d)).toMatchObject({ status: 'en_route', physical: 'materialize_sent', deferred: null });
    expect(await commandTypes(d)).toEqual(['npc.materialize']);
  });

  it('o jogador se afasta: o pedido adiado sai da fila (não segura vaga nem aparece na métrica)', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    await pickupAt(engine, player, near(z, 30));
    const w = await pickupAt(engine, player, near(z, 90));
    expect(await task(w.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    player.at = near(z, 1500);
    await seen(player);
    await fastTick(engine);
    expect(await task(w.task)).toMatchObject({ status: 'en_route', physical: 'none', deferred: null });
    const m = await collectMetrics(db.pool, { windowS: 3600, virtualDays: 7, physical: { density: engine.density } });
    expect(m.physical.deferred_requests[regionOf(z)]).toBeUndefined();
  });

  it('episódio físico em curso mantém a vaga: retry do materialize não passa pelo teto', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    const x = await pickupAt(engine, player, near(z, 200));
    const y = await pickupAt(engine, player, near(z, 20)); // mais perto, mas sem vaga
    expect(await task(y.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });

    // A ponte falha o spawn de X: o retry (mesma tarefa, mesmo episódio) sai mesmo com Y na fila.
    await report(x.task, 'npc.materialize', { status: 'failed', detail: 'spawn_failed', data: {} });
    expect(await task(x.task)).toMatchObject({ status: 'en_route', physical: 'materialize_sent' });
    expect(await commandTypes(x.task)).toEqual(['npc.materialize', 'npc.materialize']);
    expect(await task(y.task)).toMatchObject({ physical: 'none' });
  });
});

describe('fim do episódio sem entidade libera a vaga (revisão do #55)', () => {
  async function attempts(taskId: string): Promise<number> {
    const { rows } = await db.pool.query<{ attempts: number }>('SELECT attempts FROM tasks WHERE id = $1', [taskId]);
    return rows[0]!.attempts;
  }

  it('materialize que falha de vez grava physical none: a vaga abre e o próximo pedido materializa', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    const a = await pickupAt(engine, player, near(z, 30));
    const b = await pickupAt(engine, player, near(z, 60));
    expect(await task(b.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });

    // As 3 tentativas falham na ponte (falhas comuns de spawn).
    for (const detail of ['no_hidden_spawn', 'probe_timeout', 'spawn_error:ped']) {
      await report(a.task, 'npc.materialize', { status: 'failed', detail, data: {} });
    }
    expect(await task(a.task)).toMatchObject({ status: 'failed', physical: 'none' });
    expect(await occupancy(engine, regionOf(z))).toBe(0);

    await seen(player);
    await fastTick(engine);
    expect(await task(b.task)).toMatchObject({ status: 'en_route', physical: 'materialize_sent', deferred: null });
    expect(await occupancy(engine, regionOf(z))).toBe(1);
  });

  it('rejected capacity da ponte vira adiamento (bridge_capacity), sem gastar tentativa, e pede de novo depois do intervalo', async () => {
    const engine = engineFor(2);
    const z = newZone();
    const player = await newPlayer(z);
    const a = await pickupAt(engine, player, near(z, 30));
    expect(await task(a.task)).toMatchObject({ physical: 'materialize_sent' });

    // Mais recusas do que tentativas: a tarefa nunca falha por isso.
    for (let i = 0; i < 4; i++) {
      await report(a.task, 'npc.materialize', { status: 'rejected', detail: 'capacity', data: {} });
      expect(await task(a.task)).toMatchObject({
        status: 'en_route',
        physical: 'none',
        deferred: { code: 'region_density_cap', reason: 'bridge_capacity', region: regionOf(z) },
      });
      expect(await attempts(a.task)).toBe(0);
      expect(await occupancy(engine, regionOf(z))).toBe(0);
      // Antes do intervalo (15 s reais), o tick não pede de novo.
      await seen(player);
      await fastTick(engine);
      expect(await commandTypes(a.task)).toHaveLength(i + 1);
      // Depois do intervalo, pede de novo e volta a ocupar a vaga.
      real.t += 15_000;
      await seen(player);
      await fastTick(engine);
      expect(await commandTypes(a.task)).toHaveLength(i + 2);
      expect(await task(a.task)).toMatchObject({ physical: 'materialize_sent', deferred: null });
    }
    // Um só registro por episódio de recusa (o marcador sai quando o pedido sai).
    const evs = await deferredEvents(a.task);
    expect(evs.length).toBeGreaterThanOrEqual(1);
    expect(evs.every((e) => e.reason === 'bridge_capacity')).toBe(true);

    await report(a.task, 'npc.materialize', { status: 'ok', data: { ped_net_id: 1, coords: near(z, 30), heading: 0 } });
    expect(await task(a.task)).toMatchObject({ status: 'en_route', physical: 'materialized' });
  });

  it('DRIVE_TO recusado por capacidade espera em queued e o retryDeferred pede de novo depois do intervalo', async () => {
    const engine = engineFor(2);
    const z = newZone();
    const player = await newPlayer(z);
    const npc = await npcAt(near(z, 60));
    const d = await accept(engine, npc, player, driveToPlan(player, near(z, 2000)));
    expect(await task(d)).toMatchObject({ physical: 'materialize_sent' });
    await report(d, 'npc.materialize', { status: 'rejected', detail: 'capacity', data: {} });
    expect(await task(d)).toMatchObject({ status: 'en_route', physical: 'queued', deferred: { reason: 'bridge_capacity' } });
    await fastTick(engine);
    expect(await commandTypes(d)).toEqual(['npc.materialize']);
    real.t += 15_000;
    await fastTick(engine);
    expect(await commandTypes(d)).toEqual(['npc.materialize', 'npc.materialize']);
    expect(await task(d)).toMatchObject({ physical: 'materialize_sent', deferred: null });
    expect(await attempts(d)).toBe(0);
  });

  it('dematerialize que falha numa tarefa encerrada libera a vaga, com alerta', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    const a = await pickupAt(engine, player, near(z, 30));
    await report(a.task, 'npc.materialize', { status: 'ok', data: { ped_net_id: 1, coords: near(z, 30), heading: 0 } });
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [a.task], 'requester_cancel', `test:cancel:${randomUUID()}`));
    const { rows: pend } = await db.pool.query<{ id: string }>(
      `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to' AND status = 'pending'`,
      [a.task],
    );
    for (const r of pend) await outbox.report(r.id, { status: 'failed', detail: 'superseded', data: {} });
    expect(await task(a.task)).toMatchObject({ status: 'cancelled', physical: 'dematerialize_sent' });
    expect(await occupancy(engine, regionOf(z))).toBe(1);

    await report(a.task, 'npc.dematerialize', { status: 'failed', detail: 'passenger_aboard', data: {} });
    expect(await task(a.task)).toMatchObject({ status: 'cancelled', physical: 'none' });
    expect(await occupancy(engine, regionOf(z))).toBe(0);
    const { rows: alerts } = await db.pool.query<{ severity: string; detail: Record<string, unknown> }>(
      `SELECT severity, detail FROM system_alerts WHERE kind = 'physical.dematerialize_failed' AND detail->>'task_id' = $1`,
      [a.task],
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'warning', detail: { detail: 'passenger_aboard', region: regionOf(z) } });
  });

  it('a contagem de ocupantes usa os índices parciais da 0027', async () => {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL enable_seqscan = off');
      const plan = async (sql: string) =>
        (await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`)).rows.map((r) => r['QUERY PLAN']).join('\n');
      const occ = await plan(
        `SELECT 1 FROM tasks t WHERE t.status NOT IN ('completed', 'failed', 'cancelled')
           AND coalesce(t.params->>'physical', 'none') NOT IN ('none', 'queued')
         UNION ALL
         SELECT 1 FROM tasks t WHERE t.status IN ('completed', 'failed', 'cancelled')
           AND coalesce(t.params->>'physical', 'none') NOT IN ('none', 'queued') AND t.finished_at > now() - interval '24 hours'`,
      );
      expect(occ).toContain('tasks_physical_open_idx');
      expect(occ).toContain('tasks_physical_recent_idx');
      const waiting = await plan(
        `SELECT 1 FROM tasks WHERE status = 'en_route' AND params ? 'materialize_deferred' AND params->'materialize_deferred'->>'region' = 'x'`,
      );
      expect(waiting).toContain('tasks_materialize_deferred_idx');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('prioridade quando o teto bate', () => {
  async function scenario(cols: { first: Record<string, unknown>; second: Record<string, unknown>; firstDx: number; secondDx: number }) {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    const occ = await pickupAt(engine, player, near(z, 10));
    // O tick percorre por id de cidadão: o primeiro (id menor) é avaliado antes.
    const [id1, id2] = [randomUUID(), randomUUID()].sort();
    const first = await pickupAt(engine, player, near(z, cols.firstDx), { id: id1, ...cols.first });
    const second = await pickupAt(engine, player, near(z, cols.secondDx), { id: id2, ...cols.second });
    expect(await task(first.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(await task(second.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    await free(engine, occ.task);
    await seen(player);
    await fastTick(engine);
    return { engine, z, player, first: await task(first.task), second: await task(second.task), ids: { first: first.task, second: second.task } };
  }

  it('o mais perto do jogador ganha a vaga, mesmo avaliado depois', async () => {
    const r = await scenario({ first: {}, second: {}, firstDx: 250, secondDx: 50 });
    expect(r.second).toMatchObject({ physical: 'materialize_sent', deferred: null });
    expect(r.first).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap', distance_m: 250 } });
    // O que perdeu a vez continua adiado nos ticks seguintes (teto 1 ocupado).
    await seen(r.player);
    await fastTick(r.engine);
    expect(await task(r.ids.first)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
  });

  it('slice_protagonist ganha do mais perto', async () => {
    const r = await scenario({ first: {}, second: { demotion_locked_reason: 'slice_protagonist' }, firstDx: 30, secondDx: 280 });
    expect(r.second).toMatchObject({ physical: 'materialize_sent', deferred: null });
    expect(r.first).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap', slice_protagonist: false } });
  });
});

describe('extensão de ambientação (camada A): candidato a sair', () => {
  function fakeAmbient(list: AmbientOccupant[]) {
    const released: string[] = [];
    const ambient: PhysicalAmbient = {
      occupants: async (_c, region) => list.filter((o) => region === null || o.region === region),
      release: async (_c: PoolClient, id: string) => {
        released.push(id);
      },
    };
    return { ambient, released };
  }

  it('teto cheio de ambientação: o de menor prioridade fora de tarefa ativa recebe o pedido de sair; quem está em PICKUP nunca', async () => {
    const z = newZone();
    const player = await newPlayer(z);
    const far = await newPlayer(near(z, 3000)); // ninguém perto de A1
    // A1 tem PICKUP ativo (a caminho, abstrato): nunca sai, mesmo sendo o de menor prioridade.
    const a1 = await npcAt(near(z, 1500));
    const base = engineFor(1000);
    const a1Task = await accept(base, a1, far, pickupPlan(far, near(z, 1500)));
    expect(await task(a1Task)).toMatchObject({ status: 'en_route', physical: 'none' });
    const a2 = await npcAt(near(z, 500));
    const prio = (id: string, d: number) => ({ playerTask: false, sliceProtagonist: false, distanceM: d, citizenId: id });
    const { ambient, released } = fakeAmbient([
      { citizen_id: a1, region: regionOf(z), priority: prio(a1, 900) },
      { citizen_id: a2, region: regionOf(z), priority: prio(a2, 500) },
    ]);
    const engine = engineFor(2, ambient);

    const r = await pickupAt(engine, player, near(z, 50));
    expect(await task(r.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(released).toEqual([a2]);
    expect((await deferredEvents(r.task))[0]).toMatchObject({ occupants: 2, release_candidate: a2 });
    expect(await commandTypes(a1Task)).toEqual([]);
  });

  it('todos os da ambientação em tarefa ativa: ninguém sai e o pedido só espera', async () => {
    const z = newZone();
    const player = await newPlayer(z);
    const far = await newPlayer(near(z, 3000));
    const busy = await npcAt(near(z, 1500));
    await accept(engineFor(1000), busy, far, pickupPlan(far, near(z, 1500)));
    const { ambient, released } = fakeAmbient([
      { citizen_id: busy, region: regionOf(z), priority: { playerTask: false, sliceProtagonist: false, distanceM: 999, citizenId: busy } },
    ]);
    const engine = engineFor(1, ambient);
    const r = await pickupAt(engine, player, near(z, 50));
    expect(await task(r.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(released).toEqual([]);
    expect((await deferredEvents(r.task))[0]).not.toHaveProperty('release_candidate');
  });

  it('pedido de prioridade menor que a ambientação não tira ninguém', async () => {
    const z = newZone();
    const player = await newPlayer(z);
    const vip = await npcAt(near(z, 400));
    const { ambient, released } = fakeAmbient([
      // Ambientação com prioridade de tarefa com jogador (ex.: escolta): ganha de qualquer PICKUP mais longe.
      { citizen_id: vip, region: regionOf(z), priority: { playerTask: true, sliceProtagonist: true, distanceM: 1, citizenId: vip } },
    ]);
    const engine = engineFor(1, ambient);
    const r = await pickupAt(engine, player, near(z, 50));
    expect(await task(r.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(released).toEqual([]);
  });
});

describe('idempotência sob ticks concorrentes', () => {
  it('duas transações avaliando a mesma região ao mesmo tempo: só uma passa', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const player = await newPlayer(z);
    const occ = await pickupAt(engine, player, near(z, 10));
    const p = await pickupAt(engine, player, near(z, 60));
    const q = await pickupAt(engine, player, near(z, 90));
    await free(engine, occ.task);
    await seen(player);

    const c1 = await db.pool.connect();
    const c2 = await db.pool.connect();
    try {
      await c1.query('BEGIN');
      await c2.query('BEGIN');
      // T1 avalia P e segura a trava da região até o COMMIT; T2 avalia Q no meio.
      expect((await engine.signal(c1, p.task, { kind: 'approach' }, 'tick:fast:c1')).applied).toBe(true);
      expect((await engine.signal(c2, q.task, { kind: 'approach' }, 'tick:fast:c2')).applied).toBe(true);
      await c2.query('COMMIT');
      await c1.query('COMMIT');
    } finally {
      c1.release();
      c2.release();
    }
    expect(await task(p.task)).toMatchObject({ physical: 'materialize_sent', deferred: null });
    expect(await task(q.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(await occupancy(engine, regionOf(z))).toBe(1);

    // Depois do COMMIT de T1, Q é reavaliado e continua adiado (agora pelo teto).
    await fastTick(engine);
    expect(await task(q.task)).toMatchObject({ physical: 'none', deferred: { code: 'region_density_cap' } });
    expect(await commandTypes(q.task)).toEqual([]);
  });

  it('dois ticks rápidos em paralelo e o mesmo tick reentregue: nunca passa do teto nem duplica comando', async () => {
    const engine = engineFor(2);
    const z = newZone();
    const player = await newPlayer(z);
    const occ = await pickupAt(engine, player, near(z, 10));
    const occ2 = await pickupAt(engine, player, near(z, 15));
    const waiting = [];
    for (const dx of [40, 70, 100, 130]) waiting.push(await pickupAt(engine, player, near(z, dx)));
    await free(engine, occ.task);
    await free(engine, occ2.task);
    await seen(player);

    real.t += 1000;
    const vt = clock.now();
    const run = (cause: string) =>
      withTransaction(db.pool, async (c) => {
        await engine.advanceTravel(c, vt, cause);
        await engine.retryDeferred(c, vt, cause);
      });
    await Promise.all([run('tick:fast:par1'), run('tick:fast:par2')]);
    await run('tick:fast:par1'); // reentrega do mesmo tick
    expect(await occupancy(engine, regionOf(z))).toBe(2);
    const states = await Promise.all(waiting.map((w) => task(w.task)));
    expect(states.filter((s) => s.physical === 'materialize_sent')).toHaveLength(2);
    expect(states.filter((s) => s.physical === 'none' && s.deferred)).toHaveLength(2);
    // Os dois mais perto ficaram com as vagas (prioridade), cada um com um único materialize.
    expect(states[0]).toMatchObject({ physical: 'materialize_sent' });
    expect(states[1]).toMatchObject({ physical: 'materialize_sent' });
    for (const w of waiting.slice(0, 2)) expect(await commandTypes(w.task)).toEqual(['npc.materialize']);
    for (const w of waiting.slice(2)) expect(await commandTypes(w.task)).toEqual([]);
  });
});

describe('métrica physical_npcs{region} e alerta de teto cheio', () => {
  it('mede por região; alerta uma vez por episódio depois de N min reais de teto cheio', async () => {
    const engine = engineFor(1);
    const z = newZone();
    const region = regionOf(z);
    const player = await newPlayer(z);
    const occ = await pickupAt(engine, player, near(z, 10));
    const w = await pickupAt(engine, player, near(z, 50));

    const alerts = async () =>
      (
        await db.pool.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM system_alerts WHERE kind = $1 AND detail->>'region' = $2 ORDER BY id`,
          [DENSITY_ALERT_KIND, region],
        )
      ).rows.map((r) => r.detail);
    const watch = (cause: string) => withTransaction(db.pool, (c) => engine.densityWatch.run(c, cause));

    const first = await watch('tick:fast:w1');
    expect(first.byRegion[region]).toBe(1);
    expect(await alerts()).toEqual([]);
    real.t += 30_000;
    await watch('tick:fast:w2');
    expect(await alerts()).toEqual([]); // cheio há 30 s < 1 min
    real.t += 31_000;
    await Promise.all([watch('tick:fast:w3'), watch('tick:fast:w3b')]); // concorrentes
    await watch('tick:fast:w4');
    const a = await alerts();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ region, physical_npcs: 1, max_per_region: 1, full_for_min: 1 });

    const m = await collectMetrics(db.pool, { windowS: 3600, virtualDays: 7, physical: { density: engine.density, watch: engine.densityWatch } });
    expect(m.physical.max_per_region).toBe(1);
    expect(m.physical.physical_npcs[region]).toBe(1);
    expect(m.physical.deferred_requests[region]).toBe(1);
    expect(m.physical.full_since[region]).toBeDefined();

    // Esvazia: o episódio termina; cheio de novo, o novo episódio alerta de novo depois de N min.
    await free(engine, occ.task);
    await watch('tick:fast:w5');
    expect(engine.densityWatch.snapshot().full_since[region]).toBeUndefined();
    await seen(player);
    await fastTick(engine); // o adiado ocupa a vaga
    expect(await task(w.task)).toMatchObject({ physical: 'materialize_sent' });
    real.t += 61_000;
    await watch('tick:fast:w6');
    expect(await alerts()).toHaveLength(2);
  });

  it('/v1/admin/metrics sem o motor: teto padrão (15) e contagem do banco', async () => {
    const m = await collectMetrics(db.pool, { windowS: 3600, virtualDays: 7 });
    expect(m.physical.max_per_region).toBe(15);
    expect(Object.values(m.physical.physical_npcs).every((n) => typeof n === 'number')).toBe(true);
  });
});
