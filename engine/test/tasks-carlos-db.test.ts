// TaskEngine sobre Postgres real: correções do teste ao vivo do motorista (bugs 5/7, 6, 13, 14, 15, 16).
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import type { PlannedTask, ResolvedLocation } from '../src/domain/agent/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
const CITYHALL_XY = { x: -265.0, y: -963.6, z: 31.2 };
let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let engine: TaskEngine;
let outbox: CommandOutbox;
let events: EventHandlerRegistry;
let playerId: string;

const CITY_HALL: ResolvedLocation = { kind: 'place', place_id: SEED_IDS.places.cityHall, code: 'city_hall', label: 'Prefeitura', coords: CITYHALL_XY, heading: 0 };
const HOSPITAL: ResolvedLocation = {
  kind: 'place',
  place_id: '30000000-0000-4000-8000-000000000004',
  code: 'hospital:pillbox',
  label: 'Hospital Pillbox Hill',
  coords: { x: 304.27, y: -600.33, z: 43.28 },
  heading: 0,
};

async function newNpc(): Promise<string> {
  const id = randomUUID();
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Teste',
    status: 'alive',
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
  });
  await db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [id, randomBytes(3).toString('hex').toUpperCase()]);
  return id;
}

async function playerAt(coords: { x: number; y: number; z: number }): Promise<void> {
  await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'player.position', $2::jsonb, now())`, [
    randomUUID(),
    JSON.stringify({ citizenid: 'ABC123', coords, heading: 0 }),
  ]);
}

const inMinutes = (min: number) => new Date(clock.nowMs() + min * 60_000).toISOString();

function pickup(over: Partial<PlannedTask> = {}, pickupLoc: ResolvedLocation = CITY_HALL): PlannedTask {
  return {
    seq: 0,
    intent_index: 0,
    type: 'PICKUP_PLAYER',
    is_movement: true,
    initial_status: 'accepted',
    start_condition: null,
    params: { pickup: pickupLoc, requester_citizen_id: playerId },
    eta_minutes: 10,
    deadline_virtual: inMinutes(120),
    ...over,
  } as PlannedTask;
}

function driveNow(params: Record<string, unknown> = {}): PlannedTask {
  return {
    seq: 0,
    intent_index: 0,
    type: 'DRIVE_TO',
    is_movement: true,
    initial_status: 'accepted',
    start_condition: null,
    params: { destination: HOSPITAL, requester_citizen_id: playerId, ...params },
    eta_minutes: 12,
    deadline_virtual: inMinutes(180),
  } as PlannedTask;
}

async function insertPlan(npc: string, plan: PlannedTask[]): Promise<string[]> {
  return withTransaction(db.pool, (client) =>
    engine.insertPlan(client, {
      npc_citizen_id: npc,
      requester_citizen_id: playerId,
      requester_label: 'chefe',
      decision_id: null,
      caused_by: `event:${randomUUID()}`,
      transition_caused_by: `decision:${randomUUID()}`,
      plan,
    }),
  );
}

async function commands(taskId: string) {
  const { rows } = await db.pool.query<{ id: string; type: string; payload: Record<string, any>; status: string }>(
    'SELECT id, type, payload, status FROM bridge_commands WHERE task_id = $1 ORDER BY seq',
    [taskId],
  );
  return rows;
}
const lastCommand = async (taskId: string, type: string) => (await commands(taskId)).filter((c) => c.type === type).at(-1)!;
const params = async (taskId: string) => (await db.pool.query('SELECT params, status, failure_reason FROM tasks WHERE id = $1', [taskId])).rows[0];

async function entity(npc: string, taskId: string, state: string): Promise<void> {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    { id: randomUUID(), type: 'npc.entity.state', occurred_at: new Date().toISOString(), payload: { citizen_id: npc, task_id: taskId, state, coords: { x: 1, y: 2, z: 3 }, heading: 0 } },
  ]);
  expect(r.rejected).toEqual([]);
}

const dist2d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

beforeAll(async () => {
  db = await createTestDatabase('tasks_carlos');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Jogador', 'ABC123', '4155123456') RETURNING id`,
  );
  playerId = rows[0]!.id;
  clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: () => Date.now() });
  engine = new TaskEngine({ clock, logger, density: new PhysicalDensity({ maxPerRegion: 1000 }) }, { orphanRetryAfterS: 0 });
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox, ticks: new TickRegistry() });
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

describe('bug 16: âncora fora do raio mínimo de spawn', () => {
  it('NPC colado no jogador materializa com a âncora a LW_MATERIALIZE_MIN_DISTANCE_M (150 m)', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    const mat = await lastCommand(p!, 'npc.materialize');
    expect(dist2d(mat.payload.coords, CITYHALL_XY)).toBeCloseTo(150, 0);
    expect((await params(p!)).params.materialize_anchor).toMatchObject({ x: mat.payload.coords.x });
  });

  it('com pressa a âncora fica mais perto (130 m)', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup({ params: { pickup: CITY_HALL, requester_citizen_id: playerId, rush: true } as never })]);
    const mat = await lastCommand(p!, 'npc.materialize');
    expect(dist2d(mat.payload.coords, CITYHALL_XY)).toBeCloseTo(130, 0);
    // o drive_to sai no estilo rush depois do materialize ok
    await entity(npc, p!, 'materialized');
    expect((await lastCommand(p!, 'npc.drive_to')).payload.driving_style).toBe('rush');
  });
});

describe('bugs 5/7: materializar a tempo', () => {
  it('NPC a ~1 km do jogador (fora do raio de 300 m) já materializa pela antecedência, com a âncora a no máximo 330 m', async () => {
    const npc = await newNpc();
    const player = { x: CITYHALL_XY.x + 1000, y: CITYHALL_XY.y, z: CITYHALL_XY.z };
    await playerAt(player);
    const [p] = await insertPlan(npc, [pickup({}, { kind: 'live_position', citizenid: 'ABC123', coords: player, observed_at: new Date().toISOString() })]);
    const mat = await lastCommand(p!, 'npc.materialize');
    expect(mat).toBeDefined();
    expect(dist2d(mat.payload.coords, player)).toBeLessThanOrEqual(330.5);
    expect(dist2d(mat.payload.coords, player)).toBeGreaterThanOrEqual(149);
  });

  it('NPC a 5 km segue em viagem abstrata (sem materialize)', async () => {
    const npc = await newNpc();
    const player = { x: CITYHALL_XY.x + 5000, y: CITYHALL_XY.y, z: CITYHALL_XY.z };
    await playerAt(player);
    const [p] = await insertPlan(npc, [pickup({}, { kind: 'live_position', citizenid: 'ABC123', coords: player, observed_at: new Date().toISOString() })]);
    expect((await commands(p!)).filter((c) => c.type === 'npc.materialize')).toHaveLength(0);
  });
});

describe('bug 6: o embarque segue o jogador', () => {
  it('jogador que andou mais de 100 m: o pickup passa a apontar a posição atual', async () => {
    const npc = await newNpc();
    const p0 = { x: CITYHALL_XY.x + 5000, y: CITYHALL_XY.y, z: CITYHALL_XY.z };
    await playerAt(p0);
    const [p] = await insertPlan(npc, [pickup({}, { kind: 'live_position', citizenid: 'ABC123', coords: p0, observed_at: new Date().toISOString() })]);
    const p1 = { x: p0.x + 600, y: p0.y + 100, z: p0.z };
    await playerAt(p1);
    await withTransaction(db.pool, (c) => engine.advanceTravel(c, new Date(clock.nowMs()), 'tick:test:retarget'));
    const row = await params(p!);
    expect(row.params.pickup.coords.x).toBeCloseTo(p1.x, 1);
    const { rows } = await db.pool.query(`SELECT logical_position FROM citizens WHERE id = $1`, [npc]);
    expect(rows[0].logical_position).toMatchObject({ kind: 'in_transit', to: { x: p1.x } });
  });

  it('jogador parado: o ponto do pedido não muda', async () => {
    const npc = await newNpc();
    const p0 = { x: CITYHALL_XY.x + 5000, y: CITYHALL_XY.y, z: CITYHALL_XY.z };
    await playerAt(p0);
    const [p] = await insertPlan(npc, [pickup({}, { kind: 'live_position', citizenid: 'ABC123', coords: p0, observed_at: new Date().toISOString() })]);
    await playerAt({ ...p0, x: p0.x + 20 });
    await withTransaction(db.pool, (c) => engine.advanceTravel(c, new Date(clock.nowMs()), 'tick:test:still'));
    expect((await params(p!)).params.pickup.coords.x).toBe(p0.x);
  });
});

describe('bug 13: passageiro a bordo, DRIVE_TO sobre a entidade já materializada', () => {
  it('o DRIVE_TO herda a entidade: só npc.drive_to, nenhum novo npc.materialize', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized');
    await entity(npc, p!, 'arrived');
    await entity(npc, p!, 'player_entered_vehicle');
    expect((await params(p!)).status).toBe('completed');

    const [d] = await insertPlan(npc, [driveNow({ inherit_entity_from_task_id: p })]);
    const types = (await commands(d!)).map((c) => c.type);
    expect(types).toEqual(['npc.drive_to']);
    const row = await params(d!);
    expect(row.status).toBe('en_route');
    expect(row.params.physical).toBe('materialized');
    expect(row.params.materialize_anchor).toBeDefined();
    // chegou e o passageiro desce: conclui e apaga a entidade (uma vez)
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    expect((await params(d!)).status).toBe('completed');
    expect((await commands(d!)).filter((c) => c.type === 'npc.dematerialize')).toHaveLength(1);
  });

  it('fonte sem entidade: a herança é descartada e o DRIVE_TO materializa normalmente', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [d] = await insertPlan(npc, [driveNow({ inherit_entity_from_task_id: randomUUID() })]);
    expect((await commands(d!)).map((c) => c.type)).toEqual(['npc.materialize']);
    expect((await params(d!)).params.inherit_entity_from_task_id).toBeUndefined();
  });

  it('o snapshot do NPC sabe que o solicitante está a bordo (último evento de ocupação)', async () => {
    const { readNpcSnapshot } = await import('../src/agent/snapshot.js');
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized');
    await entity(npc, p!, 'arrived');
    await entity(npc, p!, 'player_entered_vehicle');
    const snap = await withTransaction(db.pool, async (c) => (await readNpcSnapshot(c, npc, new Date(clock.nowMs()), { defaultReservationWageCents: 15000 })).snapshot);
    expect(snap.aboard).toEqual({ task_id: p, requester_citizen_id: playerId });
    await entity(npc, p!, 'player_left_vehicle');
    const after = await withTransaction(db.pool, async (c) => (await readNpcSnapshot(c, npc, new Date(clock.nowMs()), { defaultReservationWageCents: 15000 })).snapshot);
    expect(after.aboard).toBeUndefined();
  });
});

describe('M4: corrida só de busca', () => {
  it('o passageiro desce do PICKUP concluído sem sucessor: aviso "tô liberado" e dematerialize (uma vez)', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized');
    await entity(npc, p!, 'arrived');
    await entity(npc, p!, 'player_entered_vehicle');
    expect((await params(p!)).status).toBe('completed');
    await entity(npc, p!, 'player_left_vehicle');
    await entity(npc, p!, 'player_left_vehicle'); // reentrega: não duplica
    const cmds = await commands(p!);
    expect(cmds.filter((c) => c.type === 'npc.dematerialize')).toHaveLength(1);
    const sms = cmds.filter((c) => c.type === 'phone.send_message' && String(c.payload.text).includes('liberado'));
    expect(sms).toHaveLength(1);
  });
});

describe('M3: aboard por jogador e herança pelo estado físico mais recente', () => {
  const snapOf = async (npc: string) => {
    const { readNpcSnapshot } = await import('../src/agent/snapshot.js');
    return withTransaction(db.pool, async (c) => (await readNpcSnapshot(c, npc, new Date(clock.nowMs()), { defaultReservationWageCents: 15000 })).snapshot);
  };
  const occupancy = async (npc: string, taskId: string, state: string, citizenid: string) => {
    const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
      { id: randomUUID(), type: 'npc.entity.state', occurred_at: new Date().toISOString(), payload: { citizen_id: npc, task_id: taskId, state, citizenid, coords: { x: 1, y: 2, z: 3 }, heading: 0 } },
    ]);
    expect(r.rejected).toEqual([]);
  };

  it('dois ocupantes: B entra, A entra, B desce → A segue a bordo; só B → B, nunca A', async () => {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Outro', 'XYZ789', '4155999999') RETURNING id`,
    );
    const bId = rows[0]!.id;
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized');
    await occupancy(npc, p!, 'player_entered_vehicle', 'XYZ789');
    expect((await snapOf(npc)).aboard).toEqual({ task_id: p, requester_citizen_id: bId });
    await occupancy(npc, p!, 'player_entered_vehicle', 'ABC123');
    await occupancy(npc, p!, 'player_left_vehicle', 'XYZ789');
    expect((await snapOf(npc)).aboard).toEqual({ task_id: p, requester_citizen_id: playerId });
    await occupancy(npc, p!, 'player_left_vehicle', 'ABC123');
    expect((await snapOf(npc)).aboard).toBeUndefined();
  });

  it('a herança usa a tarefa física mais recente do NPC, não a do evento de embarque', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized');
    await entity(npc, p!, 'arrived');
    await entity(npc, p!, 'player_entered_vehicle');
    // O estado físico vivo mudou para outra tarefa: a antiga (encerrada) fica com o params dela.
    await db.pool.query(`UPDATE tasks SET params = jsonb_set(params, '{physical}', '"none"') WHERE id = $1`, [p]);
    const open = await db.pool.query<{ id: string }>(`SELECT id FROM bridge_commands WHERE status = 'pending' AND payload->>'citizen_id' = $1 AND type LIKE 'npc.%'`, [npc]);
    for (const r of open.rows) await outbox.report(r.id, { status: 'ok', data: {} });
    const [d] = await insertPlan(npc, [driveNow({ inherit_entity_from_task_id: p })]);
    // Sem entidade viva conhecida: materializa normalmente em vez de herdar uma fantasma.
    expect((await commands(d!)).map((c) => c.type)).toEqual(['npc.materialize']);
  });
});

describe('bug 15: falha física gera SMS ao jogador', () => {
  it('materialize recusado 3 vezes (no_hidden_spawn): tarefa falha e o jogador recebe o aviso', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    for (let i = 0; i < 3; i++) {
      const mat = await lastCommand(p!, 'npc.materialize');
      await outbox.report(mat.id, { status: 'failed', detail: 'no_hidden_spawn', data: {} });
    }
    const row = await params(p!);
    expect(row).toMatchObject({ status: 'failed', failure_reason: 'materialize_failed' });
    const sms = (await commands(p!)).filter((c) => c.type === 'phone.send_message');
    expect(sms).toHaveLength(1);
    expect(sms[0]!.payload.text).toContain('Não consegui sair');
    expect(sms[0]!.payload.to_citizenid).toBe('ABC123');
  });
});

describe('bug 14: entidade que ficou no mundo', () => {
  it('dematerialize recusado/falhado é reenviado: sempre when_hidden (nunca some à vista), espera maior depois da 1ª, limitado', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized');
    await entity(npc, p!, 'arrived');
    await entity(npc, p!, 'player_entered_vehicle');
    const [d] = await insertPlan(npc, [driveNow({ inherit_entity_from_task_id: p })]);
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    const first = await lastCommand(d!, 'npc.dematerialize');
    // a ponte de mentira não responde sozinha: encerra os comandos anteriores (a corrida já acabou)
    const open = await db.pool.query<{ id: string }>(`SELECT id FROM bridge_commands WHERE status = 'pending' AND payload->>'citizen_id' = $1 AND id <> $2 AND type LIKE 'npc.%'`, [npc, first.id]);
    for (const r of open.rows) await outbox.report(r.id, { status: 'ok', data: {} });
    await outbox.report(first.id, { status: 'failed', detail: 'passenger_aboard', data: {} });
    expect((await params(d!)).params.dematerialize_failed).toBeDefined();

    await new Promise((r) => setTimeout(r, 20));
    const sent1 = await withTransaction(db.pool, (c) => engine.retryOrphanDematerialize(c, new Date(clock.nowMs()), 'tick:test:o1'));
    expect(sent1).toContain(d);
    const second = await lastCommand(d!, 'npc.dematerialize');
    expect(second.id).not.toBe(first.id);
    expect(second.payload.mode).toBeUndefined(); // when_hidden: nunca some à vista
    await outbox.report(second.id, { status: 'failed', detail: 'deadline', data: {} });

    await new Promise((r) => setTimeout(r, 20));
    await withTransaction(db.pool, (c) => engine.retryOrphanDematerialize(c, new Date(clock.nowMs()), 'tick:test:o2'));
    const third = await lastCommand(d!, 'npc.dematerialize');
    expect(third.payload.mode).toBeUndefined();
    expect(third.payload.timeout_s).toBe(300);
    await outbox.report(third.id, { status: 'ok', data: { coords: { x: 1, y: 2, z: 3 }, hidden: false } });
    expect((await params(d!)).params.physical).toBe('dematerialized');

    // resolvido: não reenvia mais
    const sent = await withTransaction(db.pool, (c) => engine.retryOrphanDematerialize(c, new Date(clock.nowMs()), 'tick:test:o3'));
    expect(sent).not.toContain(d);
  });

  it('o jogador desceu: recebe o SMS de "tô liberado"', async () => {
    const npc = await newNpc();
    await playerAt(CITYHALL_XY);
    const [d] = await insertPlan(npc, [driveNow()]);
    await entity(npc, d!, 'materialized');
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    const sms = (await commands(d!)).filter((c) => c.type === 'phone.send_message').map((c) => c.payload.text as string);
    expect(sms.some((t) => t.includes('Deixei você'))).toBe(true);
  });
});
