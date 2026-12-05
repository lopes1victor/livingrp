// Comboio do governador em formação (fase B; LW_GOV_CONVOY_FORMATION_ENABLED e capacidade `convoy`).
// Ordem na rua, da frente para trás: viatura da PM (giroflex ligado, sirene muda), SUV da frente, carro
// oficial (o Carlos), SUV de trás. Cada carro nasce com a tripulação sentada (`crew` no npc.materialize):
// SUV = segurança ao volante e dois atrás; viatura = sargento ao volante e a cabo ao lado. Um segurança
// nasce no banco do passageiro do carro oficial (`board_citizen_id`). A verba decide as SUVs:
//  - 2 → frente e trás; 1 → só a de trás; 0 → só a viatura e o segurança do carro oficial.
// Nos dois fluxos (pedido ao Roberto e chamada direta ao Carlos). O seed dos novos seguranças e dos PMs é
// idempotente e os PMs da escolta nunca entram na patrulha.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { getCitizen, positionXyzAt, type Xyz } from '../src/domain/citizens/index.js';
import {
  boardRetryS,
  bindPlayerGovernor,
  CHIEF_PHONE,
  ESCORT_POLICE_PED_MODEL,
  formationAnchor,
  FRONT_GAP_M,
  GovDriverStandby,
  GovEscort,
  govOptions,
  GUARD_PED_MODEL,
  POLICE_GAP_M,
  seedGovernment,
  seedGovernorStaff,
  SPAWN_OFFSET_M,
  STAFF_IDS,
} from '../src/domain/government/index.js';
import { availablePatrolOfficers, officerFreeSql } from '../src/domain/police/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
/** Terça, 10 h (UTC): expediente do Carlos e verba de segurança da lei do seed. */
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXGOVFM';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;
const SCALE = 1;
/** Verba "infinita" para os limiares de teste (1 SUV / 0 SUV). */
const HUGE = 1_000_000_000_000;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let outbox: CommandOutbox;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let engine: TaskEngine;
let escort: GovEscort;
let gov: Xyz;

type Cmd = { id: string; type: string; payload: Record<string, unknown>; slot: number; kind: string; status: string };

async function ingest(type: string, payload: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id, type, occurred_at: new Date().toISOString(), payload } as never]);
  expect(r.rejected).toEqual([]);
  return id;
}

async function sms(to: string, text: string) {
  const id = await ingest('phone.message.inbound', { from_citizenid: GOVERNOR, from_number: '5551234', to_number: to, text, has_embed: false });
  await worker.drain();
  return (await pool.query<{ id: string; outcome: string; reasons: string[] }>('SELECT id, outcome, reasons FROM agent_decisions WHERE inbound_event_id = $1', [id])).rows[0]!;
}

async function motorcade(id: string) {
  return (await pool.query('SELECT * FROM motorcades WHERE id = $1', [id])).rows[0];
}

/** Membros com a tripulação (ordem de slot). */
async function members(id: string) {
  return (
    await pool.query<{ id: string; slot: number; kind: string; citizen_id: string; vehicle_id: string | null; status: string; crew: Array<{ citizen_id: string; seat: number }> }>(
      `SELECT m.id, m.slot, m.kind, m.citizen_id, m.vehicle_id, m.status,
              coalesce((SELECT json_agg(json_build_object('citizen_id', c.citizen_id, 'seat', c.seat) ORDER BY c.seat)
                          FROM motorcade_crew c WHERE c.member_id = m.id), '[]'::json) AS crew
         FROM motorcade_members m WHERE m.motorcade_id = $1 ORDER BY m.slot`,
      [id],
    )
  ).rows;
}

/** Comando corrente de cada membro (pela chave). */
async function escortCommands(id: string): Promise<Cmd[]> {
  return (
    await pool.query<Cmd>(
      `SELECT b.id, b.type, b.payload, m.slot, m.kind, m.status FROM motorcade_members m
         JOIN bridge_commands b ON b.idempotency_key = m.cmd_key
        WHERE m.motorcade_id = $1 ORDER BY m.slot`,
      [id],
    )
  ).rows;
}

async function carlosCommand(taskId: string, type: string) {
  return (
    await pool.query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id, payload FROM bridge_commands WHERE task_id = $1 AND type = $2 AND status = 'pending' ORDER BY seq DESC LIMIT 1`,
      [taskId, type],
    )
  ).rows[0];
}

async function carlosOpenTasks(): Promise<string[]> {
  return (
    await pool.query<{ id: string }>(`SELECT id FROM tasks WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')`, [CARLOS])
  ).rows.map((r) => r.id);
}

async function tick(): Promise<void> {
  await withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    await escort.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
  });
}

/** Regra nova (a vigente é a de maior id): muda quantas SUVs a verba da semana paga. */
async function rule(a: number, b: number): Promise<void> {
  await pool.query(`INSERT INTO gov_escort_rules (threshold_a_cents, threshold_b_cents, follow_distance_m, caused_by) VALUES ($1, $2, 12, 'test:regra')`, [a, b]);
}

/** A corrida anterior terminou: a ponte tira o Carlos do mundo, e ele volta ao ponto de táxi. */
async function freeCarlos(): Promise<void> {
  for (const c of (await pool.query<{ id: string; type: string }>(`SELECT id, type FROM bridge_commands WHERE status = 'pending' AND payload->>'citizen_id' = $1 ORDER BY seq`, [CARLOS])).rows) {
    if (c.type === 'npc.dematerialize') await outbox.report(c.id, { status: 'ok', data: { hidden: true, coords: { x: gov.x + 300, y: gov.y, z: gov.z }, heading: 0 } });
    else await outbox.report(c.id, { status: 'failed', detail: 'superseded' });
  }
  await withTransaction(pool, async (c) => {
    const at = JSON.stringify({ kind: 'at_place', place_id: SEED_IDS.places.taxiStand });
    await c.query(`SELECT lw_set_cause('position_cause', 'test:park')`);
    await c.query('UPDATE citizens SET logical_position = $2 WHERE id = $1', [CARLOS, at]);
    for (const v of (await c.query<{ id: string }>('SELECT id FROM vehicles WHERE owner_citizen_id = $1', [CARLOS])).rows) {
      await c.query(`SELECT lw_set_cause('position_cause', 'test:park')`);
      await c.query('UPDATE vehicles SET logical_position = $2 WHERE id = $1', [v.id, at]);
    }
  });
  await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
}

/** O Carlos nasce (resultado do materialize dele): a formação inteira nasce no mesmo resultado. */
async function carlosMaterialized(decisionId: string, cars: number) {
  const m = (await pool.query('SELECT id, cars, state, end_reason, chain_task_ids FROM motorcades WHERE decision_id = $1', [decisionId])).rows[0];
  expect(m).toMatchObject({ cars, state: 'planned', end_reason: null });
  const pickup = m.chain_task_ids[0] as string;
  const mat = await carlosCommand(pickup, 'npc.materialize');
  expect(mat).toBeDefined();
  expect(await escortCommands(m.id)).toEqual([]);
  const at = { x: gov.x + 150, y: gov.y, z: gov.z };
  expect((await outbox.report(mat!.id, { status: 'ok', data: { ped_net_id: 10, vehicle_net_id: 11, coords: at, heading: 90 } })).outcome).toBe('recorded');
  expect((await motorcade(m.id)).state).toBe('forming');
  return { id: m.id as string, at };
}

/** Desfaz a comitiva (corrida encerrada) e confirma os dematerialize de todos os membros. */
async function dissolve(id: string, n: number): Promise<void> {
  await withTransaction(pool, async (c) => engine.cancelTasks(c, await carlosOpenTasks(), 'requester_cancel', 'decision:teste'));
  await tick();
  expect((await motorcade(id)).state).toBe('dissolving');
  const out = await escortCommands(id);
  expect(out.map((c) => [c.type, c.payload.mode])).toEqual(Array.from({ length: n }, () => ['npc.dematerialize', 'when_hidden']));
  for (const c of out) await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
  expect((await motorcade(id)).state).toBe('dissolved');
}

beforeAll(async () => {
  db = await createTestDatabase('govescortformation');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await seedGovernorStaff(pool, RULES);

  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: SCALE });
  notifier = new PgCommandNotifier(pool, logger);
  outbox = new CommandOutbox({ pool, notifier, logger });
  engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
  escort = new GovEscort({ clock, logger, capabilities: ['escort', 'guards', 'convoy'], guards: true, formation: true });
  escort.register({ ticks, outbox, tasks: engine });
  const standby = new GovDriverStandby({ cfg: { enabled: true, maxEtaS: 60, timeScale: SCALE }, logger });
  standby.register({ ticks, tasks: engine });
  const agent = new AgentService({ pool, clock, engine, logger, delegation: escort, standby, config: { talkEnabled: true } });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  const vt = await withTransaction(pool, (c) => clock.peek(c));
  const carlos = await positionXyzAt(pool, (await getCitizen(pool, CARLOS))!.logical_position!, vt);
  gov = { x: carlos.x + 2000, y: carlos.y, z: carlos.z };
  await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: '', coords: gov, heading: 0 });
  await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  const govId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
  await pool.query(
    `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
     VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
    [CARLOS, govId],
  );
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('seed da equipe da formação', () => {
  it('5 seguranças sem carro e 2 PMs fixos, ids determinísticos, idempotente e sem nome repetido no elenco', async () => {
    const roles = async () =>
      (await pool.query<{ role: string; n: number }>(`SELECT role, count(*)::int AS n FROM gov_staff WHERE valid_to IS NULL GROUP BY role ORDER BY role`)).rows;
    const before = await roles();
    expect(before).toEqual([
      { role: 'chefe_seguranca', n: 1 },
      { role: 'motorista', n: 1 },
      { role: 'policial_escolta', n: 2 },
      { role: 'seguranca', n: 7 },
    ]);
    const again = await seedGovernorStaff(pool, RULES);
    expect(again.inserted).toEqual({ citizens: 0, vehicles: 0, occupations: 0, staff: 0 });
    expect(await roles()).toEqual(before);

    // os novos seguranças não têm carro (vão sentados); só o sargento tem a viatura
    const cars = (
      await pool.query<{ owner: string; model: string; plate: string }>(`SELECT owner_citizen_id AS owner, model, plate FROM vehicles WHERE owner_citizen_id = ANY($1::uuid[]) ORDER BY owner_citizen_id`, [
        [STAFF_IDS.guard3, STAFF_IDS.guard4, STAFF_IDS.guard5, STAFF_IDS.guard6, STAFF_IDS.guard7, STAFF_IDS.pm1, STAFF_IDS.pm2],
      ])
    ).rows;
    expect(cars).toEqual([{ owner: STAFF_IDS.pm1, model: 'police', plate: 'PM 0018' }]);
    expect((await pool.query('SELECT id FROM vehicles WHERE id = $1', [STAFF_IDS.pm1Vehicle])).rowCount).toBe(1);

    // nenhum nome da equipe repete outro cidadão
    const dup = await pool.query(
      `SELECT c.first_name, c.last_name FROM citizens c
        WHERE c.id IN (SELECT citizen_id FROM gov_staff)
          AND EXISTS (SELECT 1 FROM citizens o WHERE o.id <> c.id AND o.first_name = c.first_name AND o.last_name = c.last_name)`,
    );
    expect(dup.rows).toEqual([]);
  });

  it('os PMs da escolta nunca entram na patrulha nem nas operações da justiça', async () => {
    const free = async (id: string) => (await pool.query<{ free: boolean }>(`SELECT ${officerFreeSql('$1::uuid')} AS free`, [id])).rows[0]!.free;
    expect(await free(STAFF_IDS.pm1)).toBe(false);
    expect(await free(STAFF_IDS.pm2)).toBe(false);
    const patrol = await withTransaction(pool, (c) => availablePatrolOfficers(c, 50));
    expect(patrol.map((p) => p.citizen_id)).not.toContain(STAFF_IDS.pm1);
    expect(patrol.map((p) => p.citizen_id)).not.toContain(STAFF_IDS.pm2);
  });
});

describe('comboio em formação: viatura, SUV da frente, carro oficial, SUV de trás', () => {
  it('pedido ao Roberto (2 SUVs): todos nascem com a tripulação sentada, em fila, e seguem nas suas posições', async () => {
    const d = await sms(CHIEF_PHONE, 'me busca aqui');
    expect(d).toMatchObject({ outcome: 'accept' });
    const m0 = (await pool.query('SELECT id FROM motorcades WHERE decision_id = $1', [d.id])).rows[0];

    // alocação no aceite: o segurança do carro oficial, a viatura e as duas SUVs, cada um com a tripulação
    expect(await members(m0.id)).toEqual([
      expect.objectContaining({ slot: 0, kind: 'police', citizen_id: STAFF_IDS.pm1, vehicle_id: STAFF_IDS.pm1Vehicle, crew: [{ citizen_id: STAFF_IDS.pm2, seat: 0 }] }),
      expect.objectContaining({
        slot: 1, kind: 'suv', citizen_id: STAFF_IDS.guard1, vehicle_id: STAFF_IDS.guard1Vehicle,
        crew: [{ citizen_id: STAFF_IDS.guard4, seat: 1 }, { citizen_id: STAFF_IDS.guard5, seat: 2 }],
      }),
      expect.objectContaining({
        slot: 2, kind: 'suv', citizen_id: STAFF_IDS.guard2, vehicle_id: STAFF_IDS.guard2Vehicle,
        crew: [{ citizen_id: STAFF_IDS.guard6, seat: 1 }, { citizen_id: STAFF_IDS.guard7, seat: 2 }],
      }),
      expect.objectContaining({ slot: 3, kind: 'rider', citizen_id: STAFF_IDS.guard3, vehicle_id: null, crew: [] }),
    ]);

    const { id, at } = await carlosMaterialized(d.id, 2);
    const mats = await escortCommands(id);
    expect(mats.map((c) => [c.type, c.payload.citizen_id])).toEqual([
      ['npc.materialize', STAFF_IDS.pm1],
      ['npc.materialize', STAFF_IDS.guard1],
      ['npc.materialize', STAFF_IDS.guard2],
      ['npc.materialize', STAFF_IDS.guard3],
    ]);
    const [police, front, rear, rider] = mats as [Cmd, Cmd, Cmd, Cmd];
    // viatura: modelo da patrulha, cabo sentada ao lado; nasce à frente do carro oficial
    expect(police.payload).toMatchObject({
      ped_model: ESCORT_POLICE_PED_MODEL,
      vehicle: { model: 'police', plate: 'PM 0018' },
      crew: [{ citizen_id: STAFF_IDS.pm2, ped_model: ESCORT_POLICE_PED_MODEL, seat: 0 }],
      coords: formationAnchor(at, 90, SPAWN_OFFSET_M[0]!),
      relevant_citizenid: GOVERNOR,
    });
    // heading 90 = virado para oeste: à frente = oeste (x menor), atrás = leste
    expect((police.payload.coords as Xyz).x).toBeCloseTo(at.x - 40, 1);
    expect(front.payload).toMatchObject({
      ped_model: GUARD_PED_MODEL,
      crew: [
        { citizen_id: STAFF_IDS.guard4, ped_model: GUARD_PED_MODEL, seat: 1 },
        { citizen_id: STAFF_IDS.guard5, ped_model: GUARD_PED_MODEL, seat: 2 },
      ],
      coords: formationAnchor(at, 90, SPAWN_OFFSET_M[1]!),
    });
    expect((front.payload.coords as Xyz).x).toBeCloseTo(at.x - 20, 1);
    expect(rear.payload).toMatchObject({ coords: formationAnchor(at, 90, SPAWN_OFFSET_M[2]!) });
    expect((rear.payload.coords as Xyz).x).toBeCloseTo(at.x + 20, 1);
    // o segurança do carro oficial nasce sentado nele, sem carro próprio
    expect(rider.payload).toMatchObject({ citizen_id: STAFF_IDS.guard3, board_citizen_id: CARLOS, board_seat: 0, coords: at });
    expect(rider.payload.vehicle).toBeUndefined();
    expect(rider.payload.crew).toBeUndefined();

    // cada carro nasceu: o follow sai no próprio resultado, com a posição na formação
    await outbox.report(police.id, { status: 'ok', data: { ped_net_id: 20, vehicle_net_id: 21, crew: 1 } });
    await outbox.report(front.id, { status: 'ok', data: { ped_net_id: 22, vehicle_net_id: 23, crew: 2 } });
    await outbox.report(rear.id, { status: 'ok', data: { ped_net_id: 24, vehicle_net_id: 25, crew: 2 } });
    // o segurança do carro oficial ainda não sentou: a ponte recusa enquanto o carro está na vista e o motor tenta de novo
    await outbox.report(rider.id, { status: 'failed', detail: 'board_visible' });
    let mem = await members(id);
    expect(mem[3]).toMatchObject({ kind: 'rider', status: 'pending' });
    expect((await pool.query('SELECT retry_at > now() AS later FROM motorcade_members WHERE id = $1', [mem[3]!.id])).rows[0].later).toBe(true);
    await pool.query('UPDATE motorcade_members SET retry_at = NULL WHERE id = $1', [mem[3]!.id]);
    await tick();
    const [, , , rider2] = (await escortCommands(id)) as [Cmd, Cmd, Cmd, Cmd];
    expect(rider2).toMatchObject({ type: 'npc.materialize', payload: { board_citizen_id: CARLOS, board_seat: 0 } });
    expect(rider2.id).not.toBe(rider.id);
    // recusado de novo (o governador a bordo, carro à vista): a espera dobra (30 s, depois 60 s), em vez
    // de repetir a cada ~45 s a corrida inteira
    const wait = async () =>
      Number((await pool.query('SELECT extract(epoch FROM retry_at - now())::float AS s FROM motorcade_members WHERE id = $1', [mem[3]!.id])).rows[0].s);
    await outbox.report(rider2.id, { status: 'failed', detail: 'board_visible' });
    expect(await wait()).toBeGreaterThan(58);
    expect(await wait()).toBeLessThanOrEqual(60);
    expect([0, 1, 2, 3, 4, 5].map(boardRetryS)).toEqual([30, 60, 120, 240, 300, 300]);
    await pool.query('UPDATE motorcade_members SET retry_at = NULL WHERE id = $1', [mem[3]!.id]);
    await tick();
    const [, , , rider3] = (await escortCommands(id)) as [Cmd, Cmd, Cmd, Cmd];
    expect(rider3).toMatchObject({ type: 'npc.materialize', payload: { board_citizen_id: CARLOS, board_seat: 0 } });
    await outbox.report(rider3.id, { status: 'ok', data: { ped_net_id: 26, seat: 0 } });

    const follows = (await escortCommands(id)) as [Cmd, Cmd, Cmd, Cmd];
    expect(follows.map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.escort_follow', 'npc.escort_follow', 'npc.escort_follow']);
    // viatura: à frente a 24 m, giroflex ligado; não desce para a porta (é da PM)
    expect(follows[0].payload).toMatchObject({
      citizen_id: STAFF_IDS.pm1, leader_citizen_id: CARLOS, follow_citizen_id: CARLOS, position: 'ahead', distance_m: POLICE_GAP_M, lights: true,
    });
    expect(follows[0].payload.protect_citizenid).toBeUndefined();
    // SUV da frente: à frente a 12 m, sem giroflex, protege o governador (#106)
    expect(follows[1].payload).toMatchObject({
      citizen_id: STAFF_IDS.guard1, follow_citizen_id: CARLOS, position: 'ahead', distance_m: FRONT_GAP_M, protect_citizenid: GOVERNOR,
    });
    expect(follows[1].payload.lights).toBeUndefined();
    // SUV de trás: atrás do carro oficial, na distância da regra (todos presos ao líder, não uns aos outros)
    expect(follows[2].payload).toMatchObject({
      citizen_id: STAFF_IDS.guard2, follow_citizen_id: CARLOS, position: 'behind', distance_m: RULES.followDistanceM, protect_citizenid: GOVERNOR,
    });
    // fase C: o segurança do banco do passageiro vai `aboard` no carro oficial, sem distância, e faz o
    // ritual da porta (protect) no embarque e no destino
    expect(follows[3].payload).toMatchObject({
      citizen_id: STAFF_IDS.guard3, leader_citizen_id: CARLOS, follow_citizen_id: CARLOS, position: 'aboard', protect_citizenid: GOVERNOR,
    });
    expect(follows[3].payload.distance_m).toBeUndefined();
    expect(follows[3].payload.lights).toBeUndefined();
    mem = await members(id);
    expect(mem.map((x) => x.status)).toEqual(['follow_sent', 'follow_sent', 'follow_sent', 'follow_sent']);
    expect((await motorcade(id)).state).toBe('following');
    await tick();
    expect((await escortCommands(id)).map((c) => c.id)).toEqual(follows.map((c) => c.id));

    await dissolve(id, 4);
  });

  it('chamada direta ao Carlos com verba para 1 SUV: viatura na frente, a SUV atrás e o segurança no carro oficial', async () => {
    await freeCarlos();
    await rule(1, HUGE);
    const d = await sms(SEED_PHONES.carlos, 'me busca aqui');
    expect(d).toMatchObject({ outcome: 'accept' });
    const { id, at } = await carlosMaterialized(d.id, 1);
    const mats = (await escortCommands(id)) as [Cmd, Cmd, Cmd];
    expect(mats.map((c) => [c.slot, c.kind, c.type, c.payload.citizen_id])).toEqual([
      [0, 'police', 'npc.materialize', STAFF_IDS.pm1],
      [2, 'suv', 'npc.materialize', STAFF_IDS.guard1],
      [3, 'rider', 'npc.materialize', STAFF_IDS.guard3],
    ]);
    // a única SUV vai atrás, com os dois seguranças sentados
    expect(mats[1].payload).toMatchObject({
      coords: formationAnchor(at, 90, SPAWN_OFFSET_M[2]!),
      crew: [{ citizen_id: STAFF_IDS.guard4, seat: 1 }, { citizen_id: STAFF_IDS.guard5, seat: 2 }],
    });
    for (const c of mats) await outbox.report(c.id, { status: 'ok', data: { ped_net_id: 30 } });
    const f = (await escortCommands(id)) as [Cmd, Cmd, Cmd];
    expect(f.map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.escort_follow', 'npc.escort_follow']);
    expect(f[0].payload).toMatchObject({ position: 'ahead', distance_m: POLICE_GAP_M, lights: true });
    expect(f[1].payload).toMatchObject({ position: 'behind', follow_citizen_id: CARLOS, protect_citizenid: GOVERNOR });
    expect(f[2].payload).toMatchObject({ citizen_id: STAFF_IDS.guard3, position: 'aboard', follow_citizen_id: CARLOS, protect_citizenid: GOVERNOR });
    expect((await motorcade(id)).state).toBe('following');
    await dissolve(id, 3);
  });

  it('sem verba para SUVs: a comitiva sai mesmo assim com a viatura e o segurança no carro oficial', async () => {
    await freeCarlos();
    await rule(HUGE, HUGE + 1);
    const d = await sms(CHIEF_PHONE, 'me busca aqui');
    expect(d).toMatchObject({ outcome: 'accept' });
    const { id } = await carlosMaterialized(d.id, 0);
    const mats = (await escortCommands(id)) as [Cmd, Cmd];
    expect(mats.map((c) => [c.kind, c.payload.citizen_id])).toEqual([
      ['police', STAFF_IDS.pm1],
      ['rider', STAFF_IDS.guard3],
    ]);
    // o segurança do carro oficial é quem abre a porta (fase C): follow `aboard` com protect
    await outbox.report(mats[1].id, { status: 'ok', data: { ped_net_id: 40, seat: 0 } });
    expect((await motorcade(id)).state).toBe('following');
    await outbox.report(mats[0].id, { status: 'ok', data: { ped_net_id: 41, vehicle_net_id: 42 } });
    const f = (await escortCommands(id)) as [Cmd, Cmd];
    expect(f[0]).toMatchObject({ type: 'npc.escort_follow', payload: { position: 'ahead', lights: true } });
    expect(f[1]).toMatchObject({ type: 'npc.escort_follow', payload: { position: 'aboard', protect_citizenid: GOVERNOR } });

    // o carro oficial sai do mundo (viagem abstrata): o follow aboard acaba (leader_gone), o segurança sai
    // fora da vista com ele e volta sentado quando o carro voltar, depois da espera da volta
    const chain = (await motorcade(id)).chain_task_ids as string[];
    const leaderIn = (on: boolean) =>
      pool.query(`UPDATE tasks SET params = params || jsonb_build_object('physical', $2::text) WHERE id = ANY($1::uuid[])`, [
        chain,
        on ? 'materialized' : 'dematerialized',
      ]);
    await leaderIn(false);
    await outbox.report(f[1].id, { status: 'ok', detail: 'leader_gone' });
    const [, out] = (await escortCommands(id)) as [Cmd, Cmd];
    expect(out).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard3, mode: 'when_hidden' } });
    await outbox.report(out.id, { status: 'ok', data: { hidden: true } });
    expect((await members(id))[1]).toMatchObject({ kind: 'rider', status: 'pending' });
    await leaderIn(true);
    await pool.query(`UPDATE motorcade_members SET retry_at = now() - interval '1 second' WHERE motorcade_id = $1`, [id]);
    await tick();
    const [, back] = (await escortCommands(id)) as [Cmd, Cmd];
    expect(back).toMatchObject({ type: 'npc.materialize', payload: { citizen_id: STAFF_IDS.guard3, board_citizen_id: CARLOS, board_seat: 0 } });
    await outbox.report(back.id, { status: 'ok', data: { ped_net_id: 43, seat: 0 } });
    expect((await escortCommands(id))[1]).toMatchObject({ type: 'npc.escort_follow', payload: { position: 'aboard' } });
    await dissolve(id, 2);
  });
});
