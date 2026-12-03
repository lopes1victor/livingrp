// Encadeamento dos comandos físicos pelos resultados, contra um stub que modela a FSM da
// ponte (test/helpers/fsmBridge.ts): materialize ok → drive_to → arrived → wait_for_player
// → drive_to destino → dematerialize. Um comando físico em voo por cidadão.
import { readPresence } from '../src/domain/routine/guards.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import type { PlannedTask, ResolvedLocation } from '../src/domain/agent/index.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { FsmBridge } from './helpers/fsmBridge.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let engine: TaskEngine;
let outbox: CommandOutbox;
let events: EventHandlerRegistry;
let playerId: string;

const CITY_HALL: ResolvedLocation = {
  kind: 'place',
  place_id: SEED_IDS.places.cityHall,
  code: 'city_hall',
  label: 'Prefeitura',
  coords: { x: -265.0, y: -963.6, z: 31.2 },
  heading: 0,
};
const HOSPITAL: ResolvedLocation = {
  kind: 'place',
  place_id: '30000000-0000-4000-8000-000000000004',
  code: 'hospital:pillbox',
  label: 'Hospital Pillbox Hill',
  coords: { x: 304.27, y: -600.33, z: 43.28 },
  heading: 0,
};

const inMinutes = (min: number) => new Date(clock.nowMs() + min * 60_000).toISOString();

function plan(): PlannedTask[] {
  return [
    {
      seq: 0,
      intent_index: 0,
      type: 'PICKUP_PLAYER',
      is_movement: true,
      initial_status: 'accepted',
      start_condition: null,
      params: { pickup: CITY_HALL, requester_citizen_id: playerId },
      eta_minutes: 10,
      deadline_virtual: inMinutes(120),
    },
    {
      seq: 1,
      intent_index: 1,
      type: 'DRIVE_TO',
      is_movement: true,
      initial_status: 'pending',
      start_condition: { type: 'after_task', seq: 0, state: 'completed' },
      params: { destination: HOSPITAL, requester_citizen_id: playerId },
      eta_minutes: 12,
      deadline_virtual: inMinutes(180),
    },
  ] as PlannedTask[];
}

async function newNpc(): Promise<string> {
  const id = randomUUID();
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Teste',
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
  });
  await db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [
    id,
    randomBytes(3).toString('hex').toUpperCase(),
  ]);
  return id;
}

async function insert(npc: string, p: PlannedTask[]): Promise<string[]> {
  // Posição fresca do jogador na Prefeitura (sem ela o PICKUP não materializa, #30).
  const cid = (await db.pool.query('SELECT qbox_citizenid FROM citizens WHERE id = $1', [playerId])).rows[0].qbox_citizenid;
  await db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'player.position', $2::jsonb, now())`,
    [randomUUID(), JSON.stringify({ citizenid: cid, coords: CITY_HALL.coords, heading: 0 })],
  );
  return withTransaction(db.pool, (c) =>
    engine.insertPlan(c, {
      npc_citizen_id: npc,
      requester_citizen_id: playerId,
      requester_label: 'chefe',
      decision_id: null,
      caused_by: `event:${randomUUID()}`,
      transition_caused_by: `decision:${randomUUID()}`,
      plan: p,
    }),
  );
}

async function task(id: string) {
  const { rows } = await db.pool.query(`SELECT status, failure_reason, params->>'physical' AS physical FROM tasks WHERE id = $1`, [id]);
  return rows[0];
}

async function types(taskId: string): Promise<string[]> {
  const { rows } = await db.pool.query<{ type: string }>(
    `SELECT type FROM bridge_commands WHERE task_id = $1 AND type LIKE 'npc.%' ORDER BY seq`,
    [taskId],
  );
  return rows.map((r) => r.type);
}

/** Ponte "rodando": busca lotes até não haver mais comandos. */
async function settle(bridge: FsmBridge): Promise<void> {
  for (let i = 0; i < 10 && (await bridge.pump()) > 0; i++);
}

beforeAll(async () => {
  db = await createTestDatabase('physical_chain');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Jogador', 'ABC123', '4155000001') RETURNING id`,
  );
  playerId = rows[0]!.id;
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  engine = new TaskEngine({ clock, logger });
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 60_000 });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox, ticks: new TickRegistry() });
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

describe('encadeamento físico pelos resultados (FSM da ponte)', () => {
  it('busca e corrida completas sem nenhum comando recusado pela ponte', async () => {
    const npc = await newNpc();
    const bridge = new FsmBridge({ pool: db.pool, outbox, events, logger, clock }, new Set([npc]));
    const [p, d] = await insert(npc, plan());

    // só o materialize sai no início; o drive_to espera a entidade existir
    expect(await types(p!)).toEqual(['npc.materialize']);
    await settle(bridge);
    expect(await types(p!)).toEqual(['npc.materialize', 'npc.drive_to']);
    expect(bridge.stateOf(npc)).toBe('driving');

    await bridge.arrive(npc);
    await settle(bridge);
    expect(await task(p!)).toMatchObject({ status: 'in_progress' });
    expect(bridge.stateOf(npc)).toBe('waiting');

    await bridge.board(npc);
    await settle(bridge);
    expect(await task(p!)).toMatchObject({ status: 'completed' });
    expect(await task(d!)).toMatchObject({ status: 'en_route', physical: 'materialized' });
    expect(await types(d!)).toEqual(['npc.drive_to']); // mesma entidade, sem rematerializar
    expect(bridge.stateOf(npc)).toBe('driving');

    await bridge.arrive(npc);
    await bridge.leave(npc);
    await settle(bridge);
    expect(await task(d!)).toMatchObject({ status: 'completed' });
    expect(bridge.stateOf(npc)).toBe('despawning');
    await bridge.despawned(npc);
    expect(await task(d!)).toMatchObject({ physical: 'dematerialized' });

    expect(bridge.results.filter((r) => r.status === 'rejected')).toEqual([]);
  });

  it('stuck: recover:* não interrompe a ponte; definitivo → retry encadeado sem recusa; limite → failed(stuck)', async () => {
    const npc = await newNpc();
    const bridge = new FsmBridge({ pool: db.pool, outbox, events, logger, clock }, new Set([npc]));
    const [p] = await insert(npc, [plan()[0]!]);
    await settle(bridge);
    for (const step of [1, 2, 3]) await bridge.stuckRecover(npc, step);
    await settle(bridge);
    expect(bridge.stateOf(npc)).toBe('driving'); // nenhum comando novo interrompeu a escada
    expect(bridge.results.filter((r) => r.detail === 'superseded')).toEqual([]);

    for (let i = 1; i <= 2; i++) {
      await bridge.stuckFinal(npc);
      await settle(bridge); // dematerialize aceito em FAILED → despawning
      expect(bridge.stateOf(npc)).toBe('despawning');
      await bridge.despawned(npc); // ok → materialize
      const mat = await db.pool.query(
        `SELECT payload FROM bridge_commands WHERE task_id = $1 AND type = 'npc.materialize' ORDER BY seq DESC LIMIT 1`,
        [p],
      );
      // o carro volta com a condição que tinha (a ponte aplica min(atual, pedido))
      expect(mat.rows[0].payload.vehicle.condition).toEqual({ fuel_pct: 40, engine_health: 350, body_health: 600 });
      await settle(bridge); // spawn → materialized → drive_to careful
      expect(bridge.stateOf(npc)).toBe('driving');
      expect(await task(p!)).toMatchObject({ status: 'en_route' });
    }
    await bridge.stuckFinal(npc);
    await settle(bridge);
    expect(await task(p!)).toMatchObject({ status: 'failed', failure_reason: 'stuck' });
    expect(bridge.results.filter((r) => r.status === 'rejected')).toEqual([]);
  });

  it('cancelar durante o drive_to: o drive_to encerrado como superseded é ignorado (comando não corrente)', async () => {
    const npc = await newNpc();
    const bridge = new FsmBridge({ pool: db.pool, outbox, events, logger, clock }, new Set([npc]));
    const [p] = await insert(npc, [plan()[0]!]);
    await settle(bridge);
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [p!], 'requester_cancel', `decision:${randomUUID()}`));
    await settle(bridge);
    expect(bridge.results.filter((r) => r.detail === 'superseded').map((r) => r.type)).toEqual(['npc.drive_to']);
    const stale = await db.pool.query(
      `SELECT 1 FROM world_events WHERE type = 'task.signal_ignored' AND payload->>'reason' = 'stale_command' AND payload->>'task_id' = $1`,
      [p],
    );
    expect(stale.rowCount).toBe(1);
    expect(await task(p!)).toMatchObject({ status: 'cancelled', failure_reason: 'requester_cancel' });
  });

  it('um comando físico em voo por cidadão: a nova materialização espera o dematerialize anterior terminar', async () => {
    const npc = await newNpc();
    const bridge = new FsmBridge({ pool: db.pool, outbox, events, logger, clock }, new Set([npc]));
    const [p] = await insert(npc, [plan()[0]!]);
    await settle(bridge);
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [p!], 'requester_cancel', `decision:${randomUUID()}`));
    await settle(bridge);
    expect(bridge.stateOf(npc)).toBe('despawning');

    const [p2] = await insert(npc, [plan()[0]!]);
    expect(await types(p2!)).toEqual([]); // enfileirada: dematerialize ainda em voo
    expect(await task(p2!)).toMatchObject({ status: 'en_route', physical: 'queued' });

    await bridge.despawned(npc); // dematerialize ok → libera
    expect(await types(p2!)).toEqual(['npc.materialize']);
    await settle(bridge);
    expect(await types(p2!)).toEqual(['npc.materialize', 'npc.drive_to']);
    expect(bridge.results.filter((r) => r.status === 'rejected')).toEqual([]);
  });

  it('resultado de dematerialize que não é ok libera a vaga, com alerta (revisão do #55)', async () => {
    const npc = await newNpc();
    const bridge = new FsmBridge({ pool: db.pool, outbox, events, logger, clock }, new Set([npc]));
    const [p] = await insert(npc, [plan()[0]!]);
    await settle(bridge);
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [p!], 'requester_cancel', `decision:${randomUUID()}`));
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.dematerialize'`,
      [p],
    );
    await outbox.report(rows[0]!.id, { status: 'failed', detail: 'passenger_aboard', data: {} });
    // A ponte não conseguiu remover a entidade: a vaga do motor é liberada mesmo assim
    // (a entidade órfã fica com a ponte, que tem o próprio teto), e um alerta fica gravado.
    expect(await task(p!)).toMatchObject({ status: 'cancelled', physical: 'none' });
    const alerts = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM system_alerts
        WHERE kind = 'physical.dematerialize_failed' AND detail->>'task_id' = $1`,
      [p],
    );
    expect(alerts.rows[0]!.n).toBe(1);
    // A tarefa guarda a falha: a presença da rotina segue "materializado" mesmo sem sinal novo
    // (revisão do #61, B1; ver activity-followups.test.ts).
    const params = await db.pool.query<{ f: { detail: string | null; at: string } }>(`SELECT params->'dematerialize_failed' AS f FROM tasks WHERE id = $1`, [p]);
    expect(params.rows[0]!.f).toMatchObject({ detail: 'passenger_aboard' });
    await db.pool.query(
      `UPDATE world_events SET received_at = now() - interval '45 minutes' WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1`,
      [npc],
    );
    expect((await readPresence(db.pool, [npc])).get(npc)).toMatchObject({ presence: 'materialized', reason: 'dematerialize_failed' });
  });
});
