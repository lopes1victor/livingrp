// TaskEngine (ADR 0004 §7, §11): máquina de estados sobre Postgres real, com sinais vindos
// de eventos da ponte (ingestEvents), resultados de comando (CommandOutbox.report) e ticks.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import { notifyText, type PlannedTask, type ResolvedLocation } from '../src/domain/agent/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { distanceM } from '../src/domain/routine/plan.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let notifier: PgCommandNotifier;
const real = { t: 0 };
let clock: VirtualClock;
let engine: TaskEngine;
let outbox: CommandOutbox;
let events: EventHandlerRegistry;
let ticks: TickRegistry;
let playerId: string;
let wifePlayerId: string;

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

/** Monta engine + registros (como o runtime faz). `fresh` = "reinício": instâncias novas, mesmo banco. */
async function boot(): Promise<void> {
  clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: () => real.t });
  // Os NPCs físicos dos casos se acumulam no mesmo banco (ninguém limpa a ponte de mentira): o
  // teto por região (F3-08, padrão 15) não é o assunto daqui.
  engine = new TaskEngine({ clock, logger, density: new PhysicalDensity({ maxPerRegion: 1000 }) });
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
  events = new EventHandlerRegistry();
  ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
}

/** Avança o tempo real falso (escala 60: 1 s real = 1 min virtual). */
const advanceMinutes = (min: number) => (real.t += min * 1000);

async function newNpc(): Promise<string> {
  const id = randomUUID();
  const phone = `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
  // No ponto de embarque (Prefeitura): o PICKUP materializa na hora, sem viagem abstrata (#30).
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Teste',
    status: 'alive',
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: phone,
  });
  await db.pool.query(
    `INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`,
    [id, randomBytes(3).toString('hex').toUpperCase()],
  );
  return id;
}

async function newPlayer(citizenid: string): Promise<string> {
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Jogador', $1, $2) RETURNING id`,
    // Contrato v0.2: phone.send_message exige to_number; fora da faixa 5550XXXXXX dos NPCs.
    [citizenid, `4155${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`],
  );
  return rows[0]!.id;
}

const inMinutes = (min: number) => new Date(clock.nowMs() + min * 60_000).toISOString();

function pickup(seq = 0, over: Partial<PlannedTask> = {}): PlannedTask {
  return {
    seq,
    intent_index: seq,
    type: 'PICKUP_PLAYER',
    is_movement: true,
    initial_status: 'accepted',
    start_condition: null,
    params: { pickup: CITY_HALL, requester_citizen_id: playerId },
    eta_minutes: 10,
    deadline_virtual: inMinutes(120),
    ...over,
  } as PlannedTask;
}

function driveTo(seq: number, over: Partial<PlannedTask> = {}): PlannedTask {
  return {
    seq,
    intent_index: seq,
    type: 'DRIVE_TO',
    is_movement: true,
    initial_status: 'pending',
    start_condition: { type: 'after_task', seq: seq - 1, state: 'completed' },
    params: { destination: HOSPITAL, requester_citizen_id: playerId },
    eta_minutes: 12,
    deadline_virtual: inMinutes(180),
    ...over,
  } as PlannedTask;
}

function notify(seq: number, contact: 'npc' | 'player', over: Partial<PlannedTask> = {}): PlannedTask {
  return {
    seq,
    intent_index: seq,
    type: 'NOTIFY_CONTACT',
    is_movement: false,
    initial_status: 'pending',
    start_condition: { type: 'eta_below', seq: seq - 1, minutes: 5 },
    params: {
      contact:
        contact === 'npc'
          ? { kind: 'npc', citizen_id: SEED_IDS.citizens.marta, phone_number: '5550100002', label: 'Marta' }
          : { kind: 'player', citizenid: 'WIFE01', phone_number: '5559999', label: 'Ana' },
      topic: 'arriving_home',
      requester_citizen_id: playerId,
    },
    deadline_virtual: inMinutes(180),
    ...over,
  } as PlannedTask;
}

async function insertPlan(npc: string, plan: PlannedTask[]): Promise<string[]> {
  const decision = randomUUID();
  // Posição fresca do jogador na Prefeitura (sem ela o PICKUP não materializa, #30).
  await db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'player.position', $2::jsonb, now())`,
    [randomUUID(), JSON.stringify({ citizenid: 'ABC123', coords: CITY_HALL.coords, heading: 0 })],
  );
  return withTransaction(db.pool, (client) =>
    engine.insertPlan(client, {
      npc_citizen_id: npc,
      requester_citizen_id: playerId,
      requester_label: 'chefe',
      decision_id: null,
      caused_by: `event:${randomUUID()}`,
      transition_caused_by: `decision:${decision}`,
      plan,
    }),
  );
}

async function status(taskId: string): Promise<{ status: string; failure_reason: string | null; attempts: number }> {
  const { rows } = await db.pool.query('SELECT status, failure_reason, attempts FROM tasks WHERE id = $1', [taskId]);
  return rows[0];
}

async function commands(taskId: string) {
  const { rows } = await db.pool.query<{ id: string; type: string; payload: Record<string, unknown>; status: string }>(
    'SELECT id, type, payload, status FROM bridge_commands WHERE task_id = $1 ORDER BY seq',
    [taskId],
  );
  return rows;
}

async function activeMovements(npc: string): Promise<number> {
  const { rows } = await db.pool.query(
    `SELECT count(*)::int AS n FROM tasks WHERE assignee_citizen_id = $1 AND is_movement
       AND status IN ('accepted', 'en_route', 'arrived', 'in_progress')`,
    [npc],
  );
  return rows[0].n;
}

/** Evento npc.entity.state como a ponte mandaria (passa pela ingestão real). */
async function entity(npc: string, taskId: string, state: string, id: string = randomUUID()): Promise<string> {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    {
      id,
      type: 'npc.entity.state',
      occurred_at: new Date().toISOString(),
      payload: { citizen_id: npc, task_id: taskId, state, coords: { x: 1, y: 2, z: 3 }, heading: 0 },
    },
  ]);
  expect(r.rejected).toEqual([]);
  return id;
}

async function lastCommand(taskId: string, type: string) {
  const all = (await commands(taskId)).filter((c) => c.type === type);
  return all[all.length - 1]!;
}

beforeAll(async () => {
  db = await createTestDatabase('tasks');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  playerId = await newPlayer('ABC123');
  wifePlayerId = await newPlayer('WIFE01');
  await boot();
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

describe('encadeamento PICKUP_PLAYER → DRIVE_TO (CON-03, CON-06)', () => {
  it('passo a passo, com um único deslocamento ativo e comandos idempotentes', async () => {
    const npc = await newNpc();
    const [p, d] = await insertPlan(npc, [pickup(), driveTo(1)]);
    // accepted → en_route com materialize + drive_to (task_id e chave determinística)
    expect(await status(p!)).toMatchObject({ status: 'en_route' });
    expect(await status(d!)).toMatchObject({ status: 'pending' });
    // encadeado pelos resultados: primeiro só o materialize; drive_to quando a entidade existir
    expect((await commands(p!)).map((c) => c.type)).toEqual(['npc.materialize']);
    await entity(npc, p!, 'materialized');
    expect((await commands(p!)).map((c) => c.type)).toEqual(['npc.materialize', 'npc.drive_to']);
    expect((await lastCommand(p!, 'npc.drive_to')).payload).toMatchObject({ target_citizenid: 'ABC123', driving_style: 'normal' });
    expect(await activeMovements(npc)).toBe(1);

    // CON-06: arrived (evento E) → 2 passos; reentrega de E e resultado ok posterior não mudam nada
    const E = await entity(npc, p!, 'arrived');
    await entity(npc, p!, 'arrived', E);
    const driveCmd = await lastCommand(p!, 'npc.drive_to');
    await outbox.report(driveCmd.id, { status: 'ok', data: { coords: { x: 1, y: 2, z: 3 } } });
    const tr = await db.pool.query('SELECT step, from_status, to_status FROM task_transitions WHERE task_id = $1 AND caused_by = $2 ORDER BY step', [
      p,
      `event:${E}`,
    ]);
    expect(tr.rows).toEqual([
      { step: 1, from_status: 'en_route', to_status: 'arrived' },
      { step: 2, from_status: 'arrived', to_status: 'in_progress' },
    ]);
    expect((await commands(p!)).filter((c) => c.type === 'npc.wait_for_player')).toHaveLength(1);
    expect((await commands(p!)).filter((c) => c.type === 'phone.send_message')).toHaveLength(1);
    const ignored = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'task.signal_ignored' AND caused_by = $1`, [
      `command:${driveCmd.id}`,
    ]);
    expect(ignored.rowCount).toBe(1);
    expect(await activeMovements(npc)).toBe(1);

    // embarque → PICKUP completed e DRIVE_TO accepted → en_route na mesma transação
    await entity(npc, p!, 'player_entered_vehicle');
    expect(await status(p!)).toMatchObject({ status: 'completed' });
    expect(await status(d!)).toMatchObject({ status: 'en_route' });
    expect(await activeMovements(npc)).toBe(1);
    // herdou o NPC materializado: só drive_to, sem nova materialização
    expect((await commands(d!)).map((c) => c.type)).toEqual(['npc.drive_to']);
    expect((await commands(d!))[0]!.payload).toMatchObject({ destination: HOSPITAL.coords });
    const act = await db.pool.query('SELECT caused_by, step, to_status FROM task_transitions WHERE task_id = $1 ORDER BY id', [d]);
    expect(act.rows.slice(1)).toEqual([
      { caused_by: `task:${p}:completed`, step: 1, to_status: 'accepted' },
      { caused_by: `task:${p}:completed`, step: 2, to_status: 'en_route' },
    ]);

    // chegada e desembarque → completed + dematerialize
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    expect(await status(d!)).toMatchObject({ status: 'completed' });
    expect((await commands(d!)).map((c) => c.type)).toContain('npc.dematerialize');
    expect(await activeMovements(npc)).toBe(0);
  });

  it('CON-04: sinal atrasado para tarefa cancelada é ignorado e registrado', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [p!], 'requester_cancel', `decision:${randomUUID()}`));
    expect(await status(p!)).toMatchObject({ status: 'cancelled', failure_reason: 'requester_cancel' });
    expect((await commands(p!)).map((c) => c.type)).toContain('npc.dematerialize');
    const E = await entity(npc, p!, 'arrived');
    expect(await status(p!)).toMatchObject({ status: 'cancelled' });
    const ev = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'task.signal_ignored' AND caused_by = $1`, [`event:${E}`]);
    expect(ev.rows[0].payload).toMatchObject({ task_id: p, status: 'cancelled' });
  });
});

describe('física (FIS)', () => {
  it('FIS-01: vehicle_destroyed falha a tarefa, cancela sucessores e marca o veículo', async () => {
    const npc = await newNpc();
    const [p, d] = await insertPlan(npc, [pickup(), driveTo(1)]);
    await entity(npc, p!, 'vehicle_destroyed');
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'vehicle_destroyed' });
    expect(await status(d!)).toMatchObject({ status: 'cancelled', failure_reason: 'predecessor_failed' });
    const v = await db.pool.query('SELECT state FROM vehicles WHERE owner_citizen_id = $1', [npc]);
    expect(v.rows[0].state).toBe('destroyed');
  });

  it('FIS-02: stuck recover:* não gera comando; failed stuck do drive_to → retry encadeado (dematerialize → materialize → drive_to careful) e, no limite, failed(stuck)', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    await outbox.report((await lastCommand(p!, 'npc.materialize')).id, { status: 'ok', data: {} }); // drive_to só sai com a entidade criada
    const before = (await commands(p!)).length;
    for (const d of ['recover:1', 'recover:2', 'recover:3', 'recover:3:skipped']) {
      await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
        {
          id: randomUUID(),
          type: 'npc.entity.state',
          occurred_at: new Date().toISOString(),
          payload: { citizen_id: npc, task_id: p, state: 'stuck', detail: d, coords: { x: 1, y: 2, z: 3 }, heading: 0 },
        },
      ]);
    }
    await entity(npc, p!, 'stuck'); // definitivo: só registra; decide o failed do comando
    expect((await commands(p!)).length).toBe(before);
    expect(await status(p!)).toMatchObject({ status: 'en_route', attempts: 0 });
    for (let i = 1; i <= 2; i++) {
      await outbox.report((await lastCommand(p!, 'npc.drive_to')).id, { status: 'failed', detail: 'stuck', data: {} });
      expect(await status(p!)).toMatchObject({ status: 'en_route', attempts: i });
      expect((await commands(p!)).at(-1)!.type).toBe('npc.dematerialize'); // entidade terminal: primeiro apagar
      await outbox.report((await lastCommand(p!, 'npc.dematerialize')).id, { status: 'ok', data: {} });
      expect((await commands(p!)).at(-1)!.type).toBe('npc.materialize');
      await outbox.report((await lastCommand(p!, 'npc.materialize')).id, { status: 'ok', data: {} });
      expect((await commands(p!)).at(-1)!.type).toBe('npc.drive_to');
    }
    await outbox.report((await lastCommand(p!, 'npc.drive_to')).id, { status: 'failed', detail: 'route_blocked', data: {} });
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'stuck' });
    const drives = (await commands(p!)).filter((c) => c.type === 'npc.drive_to');
    expect(drives.map((c) => c.payload.driving_style)).toEqual(['normal', 'careful', 'careful']);
    expect((await commands(p!)).map((c) => c.type)).toContain('npc.dematerialize');
  });

  it('FIS-03: player.dropped do solicitante com PICKUP chegado → failed(player_unreachable) + dematerialize', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'arrived');
    await ingestEvents({ pool: db.pool, registry: events, logger }, [
      { id: randomUUID(), type: 'player.dropped', occurred_at: new Date().toISOString(), payload: { citizenid: 'ABC123', reason: 'quit' } },
    ]);
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'player_unreachable' });
    expect((await commands(p!)).map((c) => c.type)).toContain('npc.dematerialize');
  });

  it('FIS-04: wait_for_player entered:false e failed/timeout → failed(player_no_show)', async () => {
    for (const body of [
      { status: 'ok' as const, data: { entered: false } },
      { status: 'failed' as const, detail: 'timeout', data: {} },
    ]) {
      const npc = await newNpc();
      const [p] = await insertPlan(npc, [pickup()]);
      await entity(npc, p!, 'arrived');
      const wait = await lastCommand(p!, 'npc.wait_for_player');
      await outbox.report(wait.id, body);
      expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'player_no_show' });
    }
  });

  it('FIS-05b: ped_dead falha o PICKUP, cancela a cadeia e não deixa tarefa aberta', async () => {
    const npc = await newNpc();
    const [p, d, n] = await insertPlan(npc, [pickup(), driveTo(1), notify(2, 'player')]);
    await entity(npc, p!, 'ped_dead');
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'ped_dead' });
    expect(await status(d!)).toMatchObject({ status: 'cancelled', failure_reason: 'predecessor_failed' });
    expect(await status(n!)).toMatchObject({ status: 'cancelled', failure_reason: 'predecessor_failed' });
    const open = await db.pool.query(
      `SELECT count(*)::int AS n FROM tasks WHERE assignee_citizen_id = $1 AND status NOT IN ('completed','failed','cancelled')`,
      [npc],
    );
    expect(open.rows[0].n).toBe(0);
  });

  it('FIS-05c: citizen.unavailable → failed(npc_unavailable) em todas as abertas', async () => {
    const npc = await newNpc();
    const [p, d] = await insertPlan(npc, [pickup(), driveTo(1)]);
    await withTransaction(db.pool, (c) => engine.citizenUnavailable(c, npc, `event:${randomUUID()}`));
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'npc_unavailable' });
    expect((await status(d!)).status).toMatch(/cancelled|failed/);
    expect((await commands(p!)).map((c) => c.type)).toContain('npc.dematerialize');
  });

  it('FIS-07: resultados de comando (deadline, rejected, materialize 3x, aviso falho) e reenvio idempotente', async () => {
    // (a) drive_to failed/deadline
    let npc = await newNpc();
    let [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized'); // drive_to só sai com a entidade criada
    let drive = await lastCommand(p!, 'npc.drive_to');
    await outbox.report(drive.id, { status: 'failed', detail: 'deadline', data: {} });
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'command_deadline' });
    const before = (await db.pool.query('SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1', [p])).rows[0].n;
    expect(await outbox.report(drive.id, { status: 'failed', detail: 'deadline', data: {} })).toMatchObject({ outcome: 'duplicate' });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1', [p])).rows[0].n).toBe(before);

    // (b) drive_to rejected
    npc = await newNpc();
    [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized'); // drive_to só sai com a entidade criada
    drive = await lastCommand(p!, 'npc.drive_to');
    await outbox.report(drive.id, { status: 'rejected', detail: 'coords fora do mapa' });
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'bridge_rejected' });

    // (c) materialize rejected 3 vezes
    npc = await newNpc();
    [p] = await insertPlan(npc, [pickup()]);
    for (let i = 0; i < 3; i++) {
      const mat = await lastCommand(p!, 'npc.materialize');
      await outbox.report(mat.id, { status: 'rejected', detail: 'modelo inválido' });
    }
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'materialize_failed', attempts: 2 });
    expect((await commands(p!)).filter((c) => c.type === 'npc.materialize')).toHaveLength(3);

    // (d) mensagem de andamento falhou: tarefa segue, task.notice_failed registrado
    npc = await newNpc();
    [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'arrived');
    const msg = await lastCommand(p!, 'phone.send_message');
    await outbox.report(msg.id, { status: 'failed', detail: 'npwd off', data: {} });
    expect(await status(p!)).toMatchObject({ status: 'in_progress' });
    const nf = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'task.notice_failed' AND caused_by = $1`, [`command:${msg.id}`]);
    expect(nf.rowCount).toBe(1);
  });

  it('FIS-06: watchdog falha a tarefa vencida (com dematerialize e sucessores cancelados), uma única vez', async () => {
    const npc = await newNpc();
    const [p, d] = await insertPlan(npc, [pickup(0, { deadline_virtual: inMinutes(10) }), driveTo(1)]);
    advanceMinutes(11);
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    const now = clock.now();
    const failed = await withTransaction(db.pool, (c) => engine.runWatchdog(c, now, 'tick:slow:1'));
    expect(failed).toContain(p);
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'timeout' });
    expect(await status(d!)).toMatchObject({ status: 'cancelled', failure_reason: 'predecessor_failed' });
    expect((await commands(p!)).map((c) => c.type)).toContain('npc.dematerialize');
    expect(await withTransaction(db.pool, (c) => engine.runWatchdog(c, now, 'tick:slow:2'))).not.toContain(p);
  });

  it('FIS-06 com reinício: relógio persistido passa do prazo com o motor parado; o 1º tick lento após o boot falha uma vez', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup(0, { deadline_virtual: inMinutes(30) })]);
    // motor "parado": o relógio persistido é empurrado além do prazo (outra instância/ajuste)
    await db.pool.query(`UPDATE world_clock SET virtual_time = virtual_time + interval '2 hours' WHERE id`);
    await boot(); // reinício: instâncias novas, mesmo banco
    const scheduler = new TickScheduler({
      pool: db.pool,
      clock,
      registry: ticks,
      logger,
      intervals: { fast: 60, medium: 900, slow: 3600, demographic: 86_400 },
    });
    await scheduler.runDue();
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'timeout' });
    const tr = await db.pool.query(`SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1 AND to_status = 'failed'`, [p]);
    expect(tr.rows[0].n).toBe(1);
    advanceMinutes(61);
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    await scheduler.runDue();
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1`, [p])).rows[0].n).toBe(
      tr.rows[0].n + 2, // null→accepted e accepted→en_route + failed (sem nova transição depois)
    );
  });
});

describe('persistência (PER)', () => {
  it('PER-01: reinício com drive_to pendente; long-poll devolve o mesmo comando; ok reenviado leva a arrived uma vez', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    await entity(npc, p!, 'materialized'); // drive_to só sai com a entidade criada
    const drive = await lastCommand(p!, 'npc.drive_to');
    await boot(); // reinício
    expect(await status(p!)).toMatchObject({ status: 'en_route' });
    expect((await outbox.pending(0n)).map((c) => c.id)).toContain(drive.id);
    await outbox.report(drive.id, { status: 'ok', data: { coords: { x: 0, y: 0, z: 0 } } });
    await outbox.report(drive.id, { status: 'ok', data: { coords: { x: 0, y: 0, z: 0 } } });
    expect(await status(p!)).toMatchObject({ status: 'in_progress' });
    const arrived = await db.pool.query(`SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1 AND to_status = 'arrived'`, [p]);
    expect(arrived.rows[0].n).toBe(1);
  });

  it('PER-02 / CHN-02: cadeia DRIVE_TO + NOTIFY(eta_below 5) com esposa jogadora; reinício antes do gatilho; dispara uma vez', async () => {
    const npc = await newNpc();
    const [d, n] = await insertPlan(npc, [
      driveTo(0, { initial_status: 'accepted', start_condition: null, eta_minutes: 12 }),
      notify(1, 'player'),
    ]);
    expect(await status(d!)).toMatchObject({ status: 'en_route' });
    const tick = (i: number) => withTransaction(db.pool, (c) => engine.evaluateStartConditions(c, clock.now(), `tick:fast:${i}`));
    expect(await tick(1)).toEqual([]); // ETA 12 min > 5
    await boot(); // reinício antes do gatilho
    advanceMinutes(8); // faltam ~4 min
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    expect(await tick(2)).toEqual([n]);
    expect(await tick(3)).toEqual([]);
    const msgs = (await commands(n!)).filter((c) => c.type === 'phone.send_message');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.payload).toMatchObject({ to_citizenid: 'WIFE01' });
    const text = String(msgs[0]!.payload.text);
    expect(text).toBe(notifyText('arriving_home', { contact_label: 'Ana', npc_name: 'Carlos', requester_label: 'chefe', eta_minutes: 4 }));
    expect(await status(n!)).toMatchObject({ status: 'in_progress' });
    await outbox.report(msgs[0]!.id, { status: 'ok', data: { delivered: true } });
    expect(await status(n!)).toMatchObject({ status: 'completed' });
    expect(wifePlayerId).toBeTypeOf('string');
  });

  it('CHN-01: esposa NPC recebe memória com fonte told_by:<Carlos> e o texto do template; nenhum comando para ela', async () => {
    const npc = await newNpc();
    const [, n] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null, eta_minutes: 3 }), notify(1, 'npc')]);
    await withTransaction(db.pool, (c) => engine.evaluateStartConditions(c, clock.now(), 'tick:fast:chn1'));
    expect(await status(n!)).toMatchObject({ status: 'completed' });
    expect(await commands(n!)).toEqual([]);
    const mem = await db.pool.query('SELECT content, source, caused_by FROM memories WHERE citizen_id = $1 AND caused_by = $2', [
      SEED_IDS.citizens.marta,
      `task:${n}:notify`,
    ]);
    expect(mem.rows).toHaveLength(1);
    expect(mem.rows[0]).toMatchObject({ source: `told_by:${npc}` });
    expect(mem.rows[0].content).toBe(
      notifyText('arriving_home', { contact_label: 'Marta', npc_name: 'Carlos', requester_label: 'chefe', eta_minutes: 3 }),
    );
  });
});

describe('ajustes da revisão do #26', () => {
  it('NPC sem posição lógica: a tarefa falha com no_logical_position, sem materializar (nem no jogador, nem em 0,0,0)', async () => {
    const npc = await newNpc();
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'test:sem_posicao')`);
      await c.query(`UPDATE citizens SET logical_position = '{}'::jsonb WHERE id = $1`, [npc]);
    });
    const [p, d] = await insertPlan(npc, [pickup(), driveTo(1)]);
    expect(await status(p!)).toMatchObject({ status: 'failed', failure_reason: 'no_logical_position' });
    expect(await status(d!)).toMatchObject({ status: 'cancelled', failure_reason: 'predecessor_failed' });
    expect(await commands(p!)).toEqual([]);
  });

  it('sinal só de efeito entregue 2x direto ao engine não conta attempts em dobro nem reemite drive_to', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    const cause = `event:${randomUUID()}`;
    const sig = { kind: 'command_result' as const, command: 'npc.drive_to' as const, status: 'failed' as const, detail: 'stuck', data: {} };
    await withTransaction(db.pool, (c) => engine.signal(c, p!, sig, cause));
    const again = await withTransaction(db.pool, (c) => engine.signal(c, p!, sig, cause));
    expect(again).toMatchObject({ applied: false, ignored: 'duplicate' });
    expect(await status(p!)).toMatchObject({ status: 'en_route', attempts: 1 });
    expect((await commands(p!)).filter((c) => c.type === 'npc.dematerialize')).toHaveLength(1);
  });

  it('enqueueCommand com a mesma idempotency_key e payload diferente é erro', async () => {
    const npc = await newNpc();
    const key = `teste:${randomUUID()}`;
    const base = { type: 'npc.dematerialize' as const, causedBy: 'test:x', idempotencyKey: key };
    await outbox.enqueue({ ...base, payload: { citizen_id: npc, task_id: randomUUID() } });
    await expect(outbox.enqueue({ ...base, payload: { citizen_id: npc, task_id: randomUUID() } })).rejects.toThrow(/já usada/);
  });
});

describe('contrato v0.2', () => {
  it('materialize leva relevant_citizenid; avisos levam to_number; left_relevance no PICKUP a caminho desmaterializa (#30)', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    expect((await lastCommand(p!, 'npc.materialize')).payload).toMatchObject({ relevant_citizenid: 'ABC123' });
    await entity(npc, p!, 'materialized');
    await entity(npc, p!, 'left_relevance');
    expect(await status(p!)).toMatchObject({ status: 'en_route', attempts: 1 });
    expect((await commands(p!)).map((c) => c.type)).toEqual(['npc.materialize', 'npc.drive_to', 'npc.dematerialize']);
    // aviso ao solicitante com to_number
    const npc2 = await newNpc();
    const [p2] = await insertPlan(npc2, [pickup()]);
    await entity(npc2, p2!, 'arrived');
    const msg = await lastCommand(p2!, 'phone.send_message');
    expect(msg.payload).toMatchObject({ to_citizenid: 'ABC123', to_number: expect.stringMatching(/^4155[0-9]{6}$/) });
  });

  it('NOTIFY para contato jogador sem número: não envia, registra e não lança', async () => {
    const npc = await newNpc();
    const plan = notify(1, 'player');
    (plan.params as { contact: { phone_number: string | null } }).contact.phone_number = null;
    const [, n] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null, eta_minutes: 3 }), plan]);
    await withTransaction(db.pool, (c) => engine.evaluateStartConditions(c, clock.now(), 'tick:fast:sem_numero'));
    expect(await commands(n!)).toEqual([]);
    const ev = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'task.notify_not_sent' AND payload->>'task_id' = $1`, [n]);
    expect(ev.rows[0].payload).toMatchObject({ reason: 'contact_without_number' });
  });
});

describe('pendências do C3', () => {
  async function position(npc: string) {
    const { rows } = await db.pool.query('SELECT logical_position, position_caused_by FROM citizens WHERE id = $1', [npc]);
    return rows[0];
  }

  it('(a) DRIVE_TO concluído grava a posição final no destino (sem salto, causa task:<id>); dematerialize ok com coords vence', async () => {
    const npc = await newNpc(); // at_place: prefeitura
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    expect(await status(d!)).toMatchObject({ status: 'completed' });
    expect(await position(npc)).toEqual({
      logical_position: { kind: 'at_place', place_id: HOSPITAL.place_id },
      position_caused_by: `task:${d}`,
    });
    // trajeto registrado (prefeitura → hospital), nunca salto direto
    const log = await db.pool.query(
      `SELECT to_position->>'kind' AS kind FROM citizen_position_log WHERE citizen_id = $1 AND caused_by = $2 ORDER BY id`,
      [npc, `task:${d}`],
    );
    expect(log.rows.map((r) => r.kind)).toEqual(['in_transit', 'at_place']);
    // a ponte apagou a entidade um pouco adiante: essa é a posição final (plausível: 10 min depois do materialize)
    advanceMinutes(10);
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    await outbox.report((await lastCommand(d!, 'npc.dematerialize')).id, {
      status: 'ok',
      data: { coords: { x: 320, y: -610, z: 43 }, heading: 0, hidden: true },
    });
    expect((await position(npc)).logical_position).toEqual({ kind: 'coords', x: 320, y: -610, z: 43 });
  });

  it('(a) NPC em trajeto da rotina: ao concluir, fica no destino da tarefa (a rotina não "chega" ao destino antigo)', async () => {
    const npc = await newNpc();
    const vt = clock.now();
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'tick:routine:teste')`);
      await c.query(`UPDATE citizens SET logical_position = $2 WHERE id = $1`, [
        npc,
        JSON.stringify({
          kind: 'in_transit',
          from: SEED_IDS.places.cityHall,
          to: SEED_IDS.places.taxiStand,
          departed_at_virtual: new Date(vt.getTime() - 60_000).toISOString(),
          eta_virtual: new Date(vt.getTime() + 600_000).toISOString(),
        }),
      ]);
    });
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    expect((await position(npc)).logical_position).toEqual({ kind: 'at_place', place_id: HOSPITAL.place_id });
  });

  it('(b) o sinal roda sob a trava do cidadão (espera quem a segura)', async () => {
    const npc = await newNpc();
    const [p] = await insertPlan(npc, [pickup()]);
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [npc]);
      let done = false;
      const pending = entity(npc, p!, 'materialized').then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await holder.query('COMMIT');
      await pending;
      expect(done).toBe(true);
    } finally {
      holder.release();
    }
  });
});

describe('follow-up do #37: trilha de posição', () => {
  async function trail(npc: string, taskId: string) {
    const { rows } = await db.pool.query<{ to_position: Record<string, unknown> }>(
      'SELECT to_position FROM citizen_position_log WHERE citizen_id = $1 AND caused_by = $2 ORDER BY id',
      [npc, `task:${taskId}`],
    );
    return rows.map((r) => r.to_position);
  }
  async function params(taskId: string) {
    const { rows } = await db.pool.query('SELECT params FROM tasks WHERE id = $1', [taskId]);
    return rows[0].params;
  }

  it('(1) duração real: o trecho parte no npc.materialize e chega na conclusão', async () => {
    const npc = await newNpc();
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    const materializedAt = (await params(d!)).materialized_at_virtual as string;
    advanceMinutes(12);
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    const transit = (await trail(npc, d!)).find((p) => p.kind === 'in_transit')!;
    expect(transit.departed_at_virtual).toBe(materializedAt);
    const minutes = (Date.parse(transit.eta_virtual as string) - Date.parse(materializedAt)) / 60_000;
    expect(minutes).toBeGreaterThanOrEqual(11.9);
  });

  it('(2) NPC em trajeto da rotina sai pelo ponto interpolado (a âncora do materialize), nunca direto para o destino', async () => {
    const npc = await newNpc();
    const vt = clock.now();
    const routine = {
      kind: 'in_transit',
      from: SEED_IDS.places.cityHall,
      to: SEED_IDS.places.taxiStand,
      departed_at_virtual: new Date(vt.getTime() - 60_000).toISOString(),
      eta_virtual: new Date(vt.getTime() + 600_000).toISOString(),
    };
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'tick:routine:teste')`);
      await c.query(`UPDATE citizens SET logical_position = $2 WHERE id = $1`, [npc, JSON.stringify(routine)]);
    });
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    const matP = await params(d!);
    advanceMinutes(5);
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    await entity(npc, d!, 'arrived');
    await entity(npc, d!, 'player_left_vehicle');
    const t = await trail(npc, d!);
    expect(t.map((p) => p.kind)).toEqual(['coords', 'in_transit', 'at_place']);
    // O ponto de saída é o interpolado da rotina no instante do materialize (a âncora enviada à ponte é
    // empurrada para a faixa de spawn, bug 16, e não é a posição lógica): Prefeitura + f * (ponto de táxi - Prefeitura).
    const ts = (await db.pool.query<{ x: number; y: number; z: number }>('SELECT x, y, z FROM places WHERE id = $1', [SEED_IDS.places.taxiStand])).rows[0]!;
    const departed = Date.parse(routine.departed_at_virtual);
    const f = (Date.parse(matP.materialized_at_virtual as string) - departed) / (Date.parse(routine.eta_virtual) - departed);
    const from = t[0] as unknown as { x: number; y: number; z: number };
    expect(from.x).toBeCloseTo(CITY_HALL.coords.x + f * (ts.x - CITY_HALL.coords.x), 2);
    expect(from.y).toBeCloseTo(CITY_HALL.coords.y + f * (ts.y - CITY_HALL.coords.y), 2);
    expect(distanceM(from, ts)).toBeGreaterThan(300); // nunca direto para o destino da rotina
    expect(matP.materialize_anchor).toBeDefined();
    expect(t[2]).toEqual({ kind: 'at_place', place_id: HOSPITAL.place_id });
  });

  it('(3) cancelado sem coords da ponte: usa o último npc.entity.state da tarefa', async () => {
    const npc = await newNpc();
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    advanceMinutes(3);
    await clock.checkpoint(db.pool); // como o agendador faria (o `at` é validado contra o relógio persistido)
    const seen = { x: -230, y: -930, z: 31 };
    await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
      {
        id: randomUUID(),
        type: 'npc.entity.state',
        occurred_at: new Date().toISOString(),
        payload: { citizen_id: npc, task_id: d, state: 'stuck', detail: 'recover:1', coords: seen, heading: 0 },
      },
    ]);
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [d!], 'requester_cancel', `decision:${randomUUID()}`));
    await outbox.report((await lastCommand(d!, 'npc.dematerialize')).id, { status: 'ok', data: { hidden: true } });
    expect((await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position).toEqual({
      kind: 'coords',
      ...seen,
    });
  });

  it('(3) cancelado sem coords e sem npc.entity.state: usa a âncora do npc.materialize', async () => {
    const npc = await newNpc();
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    const anchor = (await params(d!)).materialize_anchor as { x: number; y: number; z: number };
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [d!], 'requester_cancel', `decision:${randomUUID()}`));
    await outbox.report((await lastCommand(d!, 'npc.dematerialize')).id, { status: 'failed', detail: 'passenger_aboard', data: {} });
    expect((await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position).toEqual({
      kind: 'coords',
      ...anchor,
    });
    const unknown = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'task.end_position_unknown' AND payload->>'task_id' = $1`, [d]);
    expect(unknown.rowCount).toBe(0);
  });
});

describe('follow-up do #37: alerta end_position_unknown', () => {
  it('entidade existiu, mas não há coords da ponte, nem npc.entity.state, nem âncora: alerta', async () => {
    const npc = await newNpc();
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'ok', data: {} });
    await db.pool.query(`UPDATE tasks SET params = params - 'materialize_anchor' WHERE id = $1`, [d]); // tarefa legada
    const before = (await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position;
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [d!], 'requester_cancel', `decision:${randomUUID()}`));
    await outbox.report((await lastCommand(d!, 'npc.dematerialize')).id, { status: 'ok', data: { hidden: true } });
    const ev = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'task.end_position_unknown' AND payload->>'task_id' = $1`, [d]);
    expect(ev.rowCount).toBe(1);
    expect((await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position).toEqual(before);
  });

  it('tarefa pendente cancelada (nunca começou) não alerta nem move o NPC', async () => {
    const npc = await newNpc();
    const [p, d] = await insertPlan(npc, [pickup(), driveTo(1)]);
    const before = (await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position;
    await withTransaction(db.pool, (c) => engine.cancelTasks(c, [d!], 'requester_cancel', `decision:${randomUUID()}`));
    expect(await status(d!)).toMatchObject({ status: 'cancelled' });
    const ev = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'task.end_position_unknown' AND payload->>'task_id' = $1`, [d]);
    expect(ev.rowCount).toBe(0);
    expect((await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position).toEqual(before);
    expect(p).toBeTypeOf('string');
  });

  it('materialize_failed: a entidade nunca existiu; o NPC fica onde estava, sem alerta', async () => {
    const npc = await newNpc();
    const [d] = await insertPlan(npc, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    const before = (await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position;
    for (let i = 0; i < 3; i++) {
      await outbox.report((await lastCommand(d!, 'npc.materialize')).id, { status: 'rejected', detail: 'no_hidden_spawn' });
    }
    expect(await status(d!)).toMatchObject({ status: 'failed', failure_reason: 'materialize_failed' });
    expect((await db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position).toEqual(before);
    const ev = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'task.end_position_unknown' AND payload->>'task_id' = $1`, [d]);
    expect(ev.rowCount).toBe(0);
  });
});

describe('revisão delta do #136 (R2): DRIVE_TO a pé', () => {
  it('on_foot materializa o NPC sem o carro dele e o npc.drive_to sai a pé; sem on_foot, o carro vai junto', async () => {
    const walker = await newNpc(); // tem carro (asea)
    const [w] = await insertPlan(walker, [
      driveTo(0, { initial_status: 'accepted', start_condition: null, params: { destination: HOSPITAL, requester_citizen_id: playerId, on_foot: true } as never }),
    ]);
    const mat = await lastCommand(w!, 'npc.materialize');
    expect(mat.payload).not.toHaveProperty('vehicle');
    await outbox.report(mat.id, { status: 'ok', data: {} });
    expect((await lastCommand(w!, 'npc.drive_to')).payload).toMatchObject({ on_foot: true });

    const driver = await newNpc();
    const [d] = await insertPlan(driver, [driveTo(0, { initial_status: 'accepted', start_condition: null })]);
    const mat2 = await lastCommand(d!, 'npc.materialize');
    expect(mat2.payload).toHaveProperty('vehicle');
    await outbox.report(mat2.id, { status: 'ok', data: {} });
    expect((await lastCommand(d!, 'npc.drive_to')).payload).not.toHaveProperty('on_foot');
  });
});
