// PICKUP fora de cena (ADR 0004 CON-05; documento §3.2; PLAN §1.6): o NPC parte de onde
// está em viagem abstrata, o tick rápido interpola a posição lógica e npc.materialize só sai
// quando a posição entra no raio do jogador.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, type TickContext } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import type { PlannedTask, ResolvedLocation } from '../src/domain/agent/index.js';
import { getCitizen, getPositionHistory, type LogicalPosition } from '../src/domain/citizens/index.js';
import { distanceM, runRoutineTick, travelSeconds } from '../src/domain/routine/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { CARLOS_SCHEDULE, SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
const RADIUS = 300;
let db: TestDatabase;
let notifier: PgCommandNotifier;
const real = { t: 0 };
let clock: VirtualClock;
let engine: TaskEngine;
let events: EventHandlerRegistry;
let outbox: CommandOutbox;
let playerId: string;
let tickNo = 0;

const CITY_HALL: ResolvedLocation = {
  kind: 'place',
  place_id: SEED_IDS.places.cityHall,
  code: 'city_hall',
  label: 'Prefeitura',
  coords: { x: -265.0, y: -963.6, z: 31.2 },
  heading: 0,
};
const SANDY_SHORES = { x: 1850.0, y: 3700.0, z: 33.0 };
const PALETO_BAY = { x: -150.0, y: 6400.0, z: 31.0 };

beforeAll(async () => {
  db = await createTestDatabase('pickup');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Joana', 'ABC123', '5551234567') RETURNING id`,
  );
  playerId = rows[0]!.id;
  clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: () => real.t });
  // Histerese de 5 s reais (o relógio real falso anda 1 s por tick rápido) e virtuais.
  engine = new TaskEngine({ clock, logger }, { materializeRadiusM: RADIUS, materializeLeadS: 0, rematerializeMinIntervalS: 5, realNowMs: () => real.t });
  events = new EventHandlerRegistry();
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
  engine.register({ events, outbox, ticks: new TickRegistry() });
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

const advanceMinutes = (m: number) => (real.t += m * 1000);
const inMinutes = (m: number) => new Date(clock.nowMs() + m * 60_000).toISOString();

/** NPC novo com carro próprio, os dois parados em `at` (coords). */
async function npcAt(at: { x: number; y: number; z: number }): Promise<{ npc: string; car: string }> {
  const npc = randomUUID();
  const pos = JSON.stringify({ kind: 'coords', ...at });
  await insertNpc(db.pool, {
    id: npc,
    first_name: 'Carlos',
    last_name: 'Teste',
    logical_position: JSON.parse(pos),
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
  });
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO vehicles (owner_citizen_id, model, plate, logical_position, position_caused_by, position_updated_at)
     VALUES ($1, 'asea', $2, $3::jsonb, 'seed:teste', clock_timestamp()) RETURNING id`,
    [npc, randomBytes(3).toString('hex').toUpperCase(), pos],
  );
  return { npc, car: rows[0]!.id };
}

function pickupPlan(): PlannedTask[] {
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
      deadline_virtual: inMinutes(240),
    } as PlannedTask,
  ];
}

async function acceptPickup(npc: string): Promise<string> {
  const [id] = await withTransaction(db.pool, (client) =>
    engine.insertPlan(client, {
      npc_citizen_id: npc,
      requester_citizen_id: playerId,
      requester_label: 'chefe',
      decision_id: null,
      caused_by: `event:${randomUUID()}`,
      transition_caused_by: `decision:${randomUUID()}`,
      plan: pickupPlan(),
    }),
  );
  return id!;
}

async function playerAt(coords: { x: number; y: number; z: number }): Promise<void> {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    { id: randomUUID(), type: 'player.position', occurred_at: new Date().toISOString(), payload: { citizenid: 'ABC123', coords, heading: 0 } },
  ]);
  expect(r.rejected).toEqual([]);
}

async function entity(npc: string, task: string, state: string, coords = { x: 0, y: 0, z: 0 }): Promise<void> {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    { id: randomUUID(), type: 'npc.entity.state', occurred_at: new Date().toISOString(), payload: { citizen_id: npc, task_id: task, state, coords, heading: 0 } },
  ]);
  expect(r.rejected).toEqual([]);
}

/** Um tick rápido de viagem (1 min virtual depois). */
async function fastTick(): Promise<void> {
  advanceMinutes(1);
  tickNo++;
  await withTransaction(db.pool, (c) => engine.advanceTravel(c, clock.now(), `tick:fast:t${tickNo}`));
}

async function commands(task: string) {
  const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown> }>(
    'SELECT type, payload FROM bridge_commands WHERE task_id = $1 ORDER BY seq',
    [task],
  );
  return rows;
}

async function npcPoint(npc: string): Promise<{ x: number; y: number; z: number }> {
  const pos = (await getCitizen(db.pool, npc))!.logical_position!;
  if (pos.kind === 'coords') return pos;
  if (pos.kind === 'at_place') return CITY_HALL.coords;
  const from = typeof pos.from === 'string' ? CITY_HALL.coords : pos.from;
  return from; // re-ancorado a cada tick: a origem é o ponto atual
}

/** Como a ponte: resultado ok do último npc.materialize (o drive_to sai no ok, encadeamento do #35). */
async function materializedOk(task: string): Promise<void> {
  const { rows } = await db.pool.query<{ id: string }>(
    `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.materialize' AND status = 'pending' ORDER BY seq DESC LIMIT 1`,
    [task],
  );
  await outbox.report(rows[0]!.id, { status: 'ok', data: { ped_net_id: 1, coords: { x: 0, y: 0, z: 0 }, heading: 0 } });
}

/** Como a ponte ao receber o dematerialize: encerra o drive_to em curso com failed/superseded. */
async function supersedeDrive(task: string): Promise<void> {
  const { rows } = await db.pool.query<{ id: string }>(
    `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to' AND status = 'pending'`,
    [task],
  );
  for (const r of rows) await outbox.report(r.id, { status: 'failed', detail: 'superseded', data: {} });
}

async function carPos(car: string): Promise<unknown> {
  const { rows } = await db.pool.query('SELECT logical_position FROM vehicles WHERE id = $1', [car]);
  return rows[0].logical_position;
}

describe('CON-05: busca a partir de Sandy Shores', () => {
  it('ETA ≥ distância/velocidade e npc.materialize só quando a posição lógica entra no raio', async () => {
    const { npc, car } = await npcAt(SANDY_SHORES);
    await playerAt(CITY_HALL.coords);
    const t0 = clock.now();
    const task = await acceptPickup(npc);

    // Aceito: parte de onde está, de carro, sem nenhum comando físico.
    expect(await commands(task)).toEqual([]);
    const start = (await getCitizen(db.pool, npc))!.logical_position as Extract<LogicalPosition, { kind: 'in_transit' }>;
    expect(start).toMatchObject({ kind: 'in_transit', from: SANDY_SHORES, to: CITY_HALL.place_id, vehicle_id: car });
    const minTravel = travelSeconds(SANDY_SHORES, CITY_HALL.coords, 'car');
    const { rows } = await db.pool.query<{ eta_virtual: Date }>('SELECT eta_virtual FROM tasks WHERE id = $1', [task]);
    expect(rows[0]!.eta_virtual.getTime() - t0.getTime()).toBeGreaterThanOrEqual(minTravel * 1000);
    expect(Date.parse(start.eta_virtual)).toBe(rows[0]!.eta_virtual.getTime());
    expect(await carPos(car)).toEqual(start);

    // Tick a tick: sem materialização enquanto fora do raio.
    let lastDistance = distanceM(SANDY_SHORES, CITY_HALL.coords);
    let materialize: Record<string, unknown> | undefined;
    for (let i = 0; i < 30 && !materialize; i++) {
      await fastTick();
      const cmds = await commands(task);
      materialize = cmds.find((c) => c.type === 'npc.materialize')?.payload;
      if (!materialize) {
        const d = distanceM(await npcPoint(npc), CITY_HALL.coords);
        expect(d).toBeGreaterThan(RADIUS);
        expect(d).toBeLessThan(lastDistance); // está mesmo se aproximando
        lastDistance = d;
      }
    }
    expect(materialize).toBeDefined();
    const anchor = materialize!.coords as { x: number; y: number; z: number };
    // Âncora empurrada para a faixa [min, max] de spawn em torno do jogador (bug 16), não colada nele.
    expect(distanceM(anchor, CITY_HALL.coords)).toBeLessThanOrEqual(330 + 1);
    expect(materialize).toMatchObject({ relevant_citizenid: 'ABC123', citizen_id: npc, task_id: task });
    // Encadeamento por resultados (#35): só o materialize; o drive_to sai com a entidade criada.
    expect((await commands(task)).map((c) => c.type)).toEqual(['npc.materialize']);
    await materializedOk(task);
    expect((await commands(task)).map((c) => c.type)).toEqual(['npc.materialize', 'npc.drive_to']);
    expect((await commands(task))[1]!.payload).toMatchObject({ destination: CITY_HALL.coords, target_citizenid: 'ABC123' });

    // A viagem ficou no histórico com causa task:<id>; o carro andou junto.
    const moves = (await getPositionHistory(db.pool, npc)).filter((h) => h.caused_by === `task:${task}`);
    expect(moves.length).toBeGreaterThan(3);
    expect(await carPos(car)).toEqual((await getCitizen(db.pool, npc))!.logical_position);

    // Já materializado: novos ticks não mexem mais na posição lógica nem rematerializam.
    const before = moves.length;
    await fastTick();
    expect((await getPositionHistory(db.pool, npc)).filter((h) => h.caused_by === `task:${task}`)).toHaveLength(before);
    expect((await commands(task)).filter((c) => c.type === 'npc.materialize')).toHaveLength(1);
  });
});

describe('jogador fora do raio', () => {
  it('se o jogador se afasta antes, o NPC segue abstrato, chega ao embarque e só materializa quando o jogador volta', async () => {
    const { npc } = await npcAt({ x: 400, y: -200, z: 40 }); // ~1 km da Prefeitura
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    await playerAt(PALETO_BAY); // foi embora antes de o NPC chegar perto
    for (let i = 0; i < 10; i++) await fastTick();
    expect((await getCitizen(db.pool, npc))!.logical_position).toEqual({ kind: 'at_place', place_id: CITY_HALL.place_id });
    // Chegou e o jogador não está: "Cheguei..., cadê você?" uma vez só (sem materializar).
    const waiting = await commands(task);
    expect(waiting.map((c) => c.type)).toEqual(['phone.send_message']);
    expect(waiting[0]!.payload).toMatchObject({ to_citizenid: 'ABC123', to_number: '5551234567' });
    expect(String(waiting[0]!.payload.text)).toContain('Cadê você?');

    await playerAt({ x: CITY_HALL.coords.x + 50, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await fastTick();
    const cmds = await commands(task);
    expect(cmds.map((c) => c.type)).toEqual(['phone.send_message', 'npc.materialize']);
    // Embarque a 50 m do jogador: a âncora é empurrada para fora do raio mínimo de spawn (150 m), no lado do embarque.
    const a = cmds[1]!.payload.coords as { x: number; y: number; z: number };
    expect(distanceM(a, { x: CITY_HALL.coords.x + 50, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z })).toBeCloseTo(150, 0);
  });

  it('materializado e fora do escopo (left_relevance): desmaterializa e volta à viagem abstrata de onde estava', async () => {
    const { npc } = await npcAt({ x: CITY_HALL.coords.x + 900, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    for (let i = 0; i < 10 && (await commands(task)).length === 0; i++) await fastTick();
    expect((await commands(task)).map((c) => c.type)).toEqual(['npc.materialize']);
    await materializedOk(task);
    expect((await commands(task)).map((c) => c.type)).toEqual(['npc.materialize', 'npc.drive_to']);

    await entity(npc, task, 'left_relevance');
    await supersedeDrive(task);
    expect((await commands(task)).map((c) => c.type)).toContain('npc.dematerialize');
    // A ponte o apaga 2 min depois, a 700 m: plausível para um carro nesse tempo.
    advanceMinutes(2);
    const lost = { x: CITY_HALL.coords.x + 700, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z };
    await entity(npc, task, 'dematerialized', lost);
    const pos = (await getCitizen(db.pool, npc))!.logical_position;
    expect(pos).toMatchObject({ kind: 'in_transit', from: lost, to: CITY_HALL.place_id });
    const { rows } = await db.pool.query(`SELECT status, params->>'physical' AS physical FROM tasks WHERE id = $1`, [task]);
    expect(rows[0]).toEqual({ status: 'en_route', physical: 'dematerialized' });

    // O resultado do dematerialize chega depois do evento: não retoma de novo.
    const { rows: dm } = await db.pool.query<{ id: string }>(
      `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.dematerialize'`,
      [task],
    );
    await outbox.report(dm[0]!.id, { status: 'ok', data: { coords: { x: 1, y: 1, z: 1 }, heading: 0, hidden: true } });
    expect((await getCitizen(db.pool, npc))!.logical_position).toEqual(pos);

    // Segue abstrato e materializa de novo ao reentrar no raio (com histerese: ≤ 0,7 × raio).
    for (let i = 0; i < 10 && (await commands(task)).filter((c) => c.type === 'npc.materialize').length < 2; i++) await fastTick();
    const mats = (await commands(task)).filter((c) => c.type === 'npc.materialize');
    expect(mats).toHaveLength(2);
    expect(distanceM(mats[1]!.payload.coords as { x: number; y: number; z: number }, CITY_HALL.coords)).toBeLessThanOrEqual(RADIUS * 0.7);
  });
});

describe('revisão do #30: episódio físico e laço de escopo', () => {
  /** NPC materializado a 80 m do jogador (no raio). */
  async function materializedNearby(): Promise<{ npc: string; task: string }> {
    const { npc } = await npcAt({ x: CITY_HALL.coords.x + 80, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    expect((await commands(task)).map((c) => c.type)).toEqual(['npc.materialize']);
    await materializedOk(task);
    expect((await commands(task)).map((c) => c.type)).toEqual(['npc.materialize', 'npc.drive_to']);
    return { npc, task };
  }
  const materializeCount = async (task: string) => (await commands(task)).filter((c) => c.type === 'npc.materialize').length;
  const dematerializeId = async (task: string) =>
    (await db.pool.query<{ id: string }>(`SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.dematerialize' ORDER BY seq DESC LIMIT 1`, [task]))
      .rows[0]!.id;

  for (const order of ['evento → resultado', 'resultado → evento'] as const) {
    it(`evento e resultado do mesmo dematerialize com o NPC no raio (${order}): exatamente 1 materialize novo`, async () => {
      const { npc, task } = await materializedNearby();
      await entity(npc, task, 'left_relevance');
    await supersedeDrive(task);
      const dm = await dematerializeId(task);
      const here = { x: CITY_HALL.coords.x + 80, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z };
      const event = () => entity(npc, task, 'dematerialized', here);
      const result = () => outbox.report(dm, { status: 'ok', data: { coords: here, heading: 0, hidden: true } });
      if (order === 'evento → resultado') {
        await event();
        await result();
      } else {
        await result();
        await event();
      }
      expect(await materializeCount(task)).toBe(1); // histerese: nada no mesmo instante
      for (let i = 0; i < 6; i++) await fastTick(); // passa o intervalo mínimo (2 min)
      expect(await materializeCount(task)).toBe(2);
      const { rows } = await db.pool.query(`SELECT status, attempts FROM tasks WHERE id = $1`, [task]);
      expect(rows[0]).toEqual({ status: 'en_route', attempts: 1 });
    });
  }

  it('perder o escopo repetidamente termina em failed(materialize_failed), sem laço', async () => {
    const { npc, task } = await materializedNearby();
    const here = { x: CITY_HALL.coords.x + 80, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z };
    for (let cycle = 0; cycle < 5; cycle++) {
      const st = await db.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [task]);
      if (st.rows[0]!.status !== 'en_route') break;
      await entity(npc, task, 'left_relevance');
    await supersedeDrive(task);
      const after = await db.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [task]);
      if (after.rows[0]!.status !== 'en_route') break;
      await entity(npc, task, 'dematerialized', here);
      // O resultado do dematerialize fecha o comando físico em voo (a ponte só aceita um por vez).
      await outbox.report(await dematerializeId(task), { status: 'ok', data: { coords: here, heading: 0, hidden: true } });
      for (let i = 0; i < 6 && (await db.pool.query(`SELECT params->>'physical' AS p FROM tasks WHERE id = $1`, [task])).rows[0].p !== 'materialize_sent'; i++) {
        await fastTick();
      }
      await materializedOk(task);
    }
    const { rows } = await db.pool.query(`SELECT status, failure_reason, attempts FROM tasks WHERE id = $1`, [task]);
    expect(rows[0]).toEqual({ status: 'failed', failure_reason: 'materialize_failed', attempts: 3 });
    expect(await materializeCount(task)).toBe(3); // inicial + 2 rematerializações; nunca mais
    expect((await commands(task)).filter((c) => c.type === 'npc.dematerialize')).toHaveLength(3);
  });

  it('salto implausível vindo da ponte: alerta position_jump e mantém a âncora', async () => {
    const { npc, task } = await materializedNearby();
    await entity(npc, task, 'left_relevance');
    await supersedeDrive(task);
    await entity(npc, task, 'dematerialized', PALETO_BAY); // ~7 km no mesmo minuto
    const ev = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'task.position_jump' AND payload->>'task_id' = $1`, [task]);
    expect(ev.rowCount).toBe(1);
    // Retoma a viagem abstrata a partir da âncora do materialize, não de Paleto Bay.
    // (a âncora foi empurrada de +80 para +150 m do jogador, a distância mínima de spawn)
    const pos = (await getCitizen(db.pool, npc))!.logical_position;
    expect(pos).toMatchObject({ kind: 'in_transit', from: { x: CITY_HALL.coords.x + 150, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z } });
  });

  it('player.position velho (além de LW_PLAYER_POSITION_TTL_S) não conta: vale o ponto de embarque', async () => {
    const { npc } = await npcAt({ x: CITY_HALL.coords.x + 900, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    // Jogador "visto" perto do NPC há 10 min (ponte parou de mandar): não pode materializar ali.
    await playerAt({ x: CITY_HALL.coords.x + 900, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await db.pool.query(`UPDATE world_events SET received_at = now() - interval '10 minutes' WHERE type = 'player.position'`);
    const task = await acceptPickup(npc);
    expect(await commands(task)).toEqual([]); // embarque a 900 m: viaja em vez de materializar
    expect((await getCitizen(db.pool, npc))!.logical_position).toMatchObject({ kind: 'in_transit' });
  });
});

describe('integração com a rotina', () => {
  it('a rotina não move quem está na tarefa', async () => {
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(SEED_IDS.citizens.carlos);
    const before = (await getCitizen(db.pool, SEED_IDS.citizens.carlos))!;
    expect(before.position_caused_by).toBe(`task:${task}`);
    // 06:45 de quinta: pela agenda o Carlos iria para o ponto.
    const at = new Date('2026-12-03T06:45:00.000Z');
    expect(CARLOS_SCHEDULE.entries.some((e) => e.activity === 'commute')).toBe(true);
    const stats = await withTransaction(db.pool, (client) =>
      runRoutineTick({
        client,
        kind: 'medium',
        tickNo: 1n,
        virtualTime: at,
        causedBy: 'tick:medium:1',
        enqueueCommand: () => undefined,
        log: logger,
      } satisfies TickContext),
    );
    expect(stats.skippedBusy).toBe(1);
    expect((await getCitizen(db.pool, SEED_IDS.citizens.carlos))!.logical_position).toEqual(before.logical_position);
  });

  it('aceito no meio de um trajeto da rotina: parte do ponto interpolado desse trajeto', async () => {
    const { npc } = await npcAt(SANDY_SHORES);
    // Trajeto da rotina em curso (a pé, Sandy Shores → Prefeitura... longe), começado há 10 min.
    const departed = new Date(clock.nowMs() - 10 * 60_000);
    const routineTrip: LogicalPosition = {
      kind: 'in_transit',
      from: SANDY_SHORES,
      to: SEED_IDS.places.taxiStand,
      departed_at_virtual: departed.toISOString(),
      eta_virtual: new Date(departed.getTime() + 60 * 60_000).toISOString(),
    };
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'tick:medium:42')`);
      await c.query('UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1', [npc, JSON.stringify(routineTrip)]);
    });
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    const history = await getPositionHistory(db.pool, npc);
    const [interrupt, depart] = history.slice(-2);
    expect(interrupt).toMatchObject({ from_position: routineTrip, caused_by: `task:${task}`, to_position: { kind: 'coords' } });
    const p = interrupt!.to_position as { x: number; y: number };
    expect(p.x).not.toBe(SANDY_SHORES.x); // andou ~1/6 do caminho da rotina
    expect(depart).toMatchObject({ caused_by: `task:${task}`, to_position: { kind: 'in_transit', to: CITY_HALL.place_id } });
  });
});

describe('ponte reiniciada (pendência do #35)', () => {
  it('drive_to falha com bridge_restart: o PICKUP volta à viagem abstrata (com tentativa) e, no limite, falha', async () => {
    const { npc } = await npcAt({ x: CITY_HALL.coords.x + 80, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    await materializedOk(task);
    const lastDrive = async () =>
      (
        await db.pool.query<{ id: string }>(
          `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to' ORDER BY seq DESC LIMIT 1`,
          [task],
        )
      ).rows[0]!.id;
    const state = async () =>
      (await db.pool.query(`SELECT status, failure_reason, attempts, params->>'physical' AS physical FROM tasks WHERE id = $1`, [task])).rows[0];

    await outbox.report(await lastDrive(), { status: 'failed', detail: 'bridge_restart', data: {} });
    expect(await state()).toMatchObject({ status: 'en_route', attempts: 1, physical: 'dematerialized' });
    // Rematerializa depois do intervalo, com histerese, e segue o encadeamento.
    for (let i = 0; i < 6 && (await state()).physical !== 'materialize_sent'; i++) await fastTick();
    expect((await commands(task)).filter((c) => c.type === 'npc.materialize')).toHaveLength(2);
    await materializedOk(task);

    await outbox.report(await lastDrive(), { status: 'failed', detail: 'bridge_restart', data: {} });
    expect(await state()).toMatchObject({ status: 'en_route', attempts: 2 });
    for (let i = 0; i < 6 && (await state()).physical !== 'materialize_sent'; i++) await fastTick();
    await materializedOk(task);
    await outbox.report(await lastDrive(), { status: 'failed', detail: 'bridge_restart', data: {} });
    expect(await state()).toMatchObject({ status: 'failed', failure_reason: 'bridge_restart', attempts: 3 });
  });

  it('entidade some sozinha (dematerialized por evento com o NPC materializado): volta ao abstrato', async () => {
    const { npc } = await npcAt({ x: CITY_HALL.coords.x + 80, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    await materializedOk(task);
    await entity(npc, task, 'dematerialized', { x: CITY_HALL.coords.x + 60, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    const { rows } = await db.pool.query(`SELECT status, attempts, params->>'physical' AS physical FROM tasks WHERE id = $1`, [task]);
    expect(rows[0]).toEqual({ status: 'en_route', attempts: 1, physical: 'dematerialized' });
    expect((await getCitizen(db.pool, npc))!.logical_position).toMatchObject({ kind: 'in_transit', to: CITY_HALL.place_id });
  });
});

describe('re-revisão do #30: uma queda da ponte = um episódio; posição com um dono só', () => {
  async function setup() {
    const { npc } = await npcAt({ x: CITY_HALL.coords.x + 80, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z });
    await playerAt(CITY_HALL.coords);
    const task = await acceptPickup(npc);
    await materializedOk(task);
    const drive = (
      await db.pool.query<{ id: string }>(`SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to'`, [task])
    ).rows[0]!.id;
    return { npc, task, drive };
  }
  const state = async (task: string) =>
    (await db.pool.query(`SELECT status, attempts, params->>'physical' AS physical FROM tasks WHERE id = $1`, [task])).rows[0];
  const taskMoves = async (npc: string, task: string) =>
    (await db.pool.query<{ to_position: { kind: string } }>(
      `SELECT to_position FROM citizen_position_log WHERE citizen_id = $1 AND caused_by = $2 ORDER BY id`,
      [npc, `task:${task}`],
    )).rows;

  for (const order of ['evento → resultado', 'resultado → evento'] as const) {
    it(`queda da ponte (${order}): evento dematerialized{bridge_restart} e failed bridge_restart contam 1 tentativa`, async () => {
      const { npc, task, drive } = await setup();
      const lost = { x: CITY_HALL.coords.x + 70, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z };
      const event = async () => {
        const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
          {
            id: randomUUID(),
            type: 'npc.entity.state',
            occurred_at: new Date().toISOString(),
            payload: { citizen_id: npc, task_id: task, state: 'dematerialized', coords: lost, heading: 0, detail: 'bridge_restart' },
          },
        ]);
        expect(r.rejected).toEqual([]);
      };
      const result = () => outbox.report(drive, { status: 'failed', detail: 'bridge_restart', data: {} });
      if (order === 'evento → resultado') {
        await event();
        await result();
      } else {
        await result();
        await event();
      }
      expect(await state(task)).toMatchObject({ status: 'en_route', attempts: 1, physical: 'dematerialized' });
      expect((await getCitizen(db.pool, npc))!.logical_position).toMatchObject({ kind: 'in_transit', to: CITY_HALL.place_id });
    });

    it(`fim do episódio de left_relevance (${order}): uma escrita de posição e o in_transit retomado preservado`, async () => {
      const { npc, task } = await setup();
      await entity(npc, task, 'left_relevance');
      await supersedeDrive(task);
      advanceMinutes(2);
      const before = (await taskMoves(npc, task)).length;
      const lost = { x: CITY_HALL.coords.x + 70, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z };
      const dm = (
        await db.pool.query<{ id: string }>(
          `SELECT id FROM bridge_commands WHERE task_id = $1 AND type = 'npc.dematerialize' ORDER BY seq DESC LIMIT 1`,
          [task],
        )
      ).rows[0]!.id;
      // O resultado traz outras coords (ex.: onde o carro parou de fato): não pode sobrescrever.
      const result = () => outbox.report(dm, { status: 'ok', data: { coords: { x: 1, y: 1, z: 1 }, heading: 0, hidden: true } });
      if (order === 'evento → resultado') {
        await entity(npc, task, 'dematerialized', lost);
        await result();
      } else {
        await result();
        await entity(npc, task, 'dematerialized', lost);
      }
      const moves = (await taskMoves(npc, task)).slice(before).map((m) => m.to_position.kind);
      // Um único dono: sync (coords) + partida (in_transit), sem segunda gravação do outro sinal.
      expect(moves).toEqual(['coords', 'in_transit']);
      const pos = (await getCitizen(db.pool, npc))!.logical_position;
      expect(pos).toMatchObject({ kind: 'in_transit', to: CITY_HALL.place_id });
      expect(await state(task)).toMatchObject({ status: 'en_route', attempts: 1, physical: 'dematerialized' });
    });
  }
});
