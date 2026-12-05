// Escolta chega junto com o motorista de prontidão (bug do teste em jogo, 04/12): o Carlos materializa no
// turno do aceite e chega em ~60 s; a escolta não pode esperar o tick rápido (no log, as SUVs nasceram 22 s
// depois e só receberam o npc.escort_follow 60 s mais tarde, longe). Aqui, sem nenhum tick:
//  - o resultado ok do npc.materialize do Carlos já manda o materialize das viaturas, atrás dele na direção
//    do carro (o 1º a 35 m, o 2º a 70 m);
//  - o resultado ok de cada viatura já manda o npc.escort_follow (o 1º segue o Carlos, o 2º segue o 1º);
//  - a comitiva acompanha a corrida inteira: o PICKUP conclui no embarque, mas com o governador a bordo a
//    escolta continua, e o pedido seguinte ("me leva pra prefeitura") estende a mesma comitiva;
//  - só o desembarque, com a corrida encerrada, desfaz a escolta (fora da vista).
// Nos dois fluxos (pedido ao Roberto e chamada direta ao Carlos), o 1º carro segue o carro oficial e leva o
// protect_citizenid do governador: é o segurança dele que desce e abre a porta (#106, door_veh na ponte).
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
  bindPlayerGovernor,
  CHIEF_PHONE,
  ESCORT_SPAWN_BEHIND_M,
  escortSpawnAnchor,
  GovDriverStandby,
  GovEscort,
  govOptions,
  seedGovernment,
  seedGovernorStaff,
  STAFF_IDS,
} from '../src/domain/government/index.js';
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
const GOVERNOR = 'QBXGOVSY';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;
/** LW_TIME_SCALE=1 (o do servidor do usuário). */
const SCALE = 1;

const probes = { total: 0, held: [] as string[] };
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

/** Comando corrente de cada carro de escolta (pela chave). */
async function escortCommands(id: string) {
  return (
    await pool.query<{ id: string; type: string; payload: Record<string, unknown>; slot: number; status: string }>(
      `SELECT b.id, b.type, b.payload, m.slot, m.status FROM motorcade_members m
         JOIN bridge_commands b ON b.idempotency_key = m.cmd_key
        WHERE m.motorcade_id = $1 ORDER BY m.slot`,
      [id],
    )
  ).rows;
}

/** Comando físico pendente do Carlos numa tarefa (o motor de tarefas manda um por vez). */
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

/** Uma passada do tick da escolta (como o scheduler). */
async function tick(): Promise<void> {
  await withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    await escort.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
  });
}

/** Volta o Carlos ao ponto de táxi, longe do governador (próximo caso com a prontidão de novo). */
async function park(): Promise<void> {
  await withTransaction(pool, async (c) => {
    const at = JSON.stringify({ kind: 'at_place', place_id: SEED_IDS.places.taxiStand });
    await c.query(`SELECT lw_set_cause('position_cause', 'test:park')`);
    await c.query('UPDATE citizens SET logical_position = $2 WHERE id = $1', [CARLOS, at]);
    for (const v of (await c.query<{ id: string }>('SELECT id FROM vehicles WHERE owner_citizen_id = $1', [CARLOS])).rows) {
      await c.query(`SELECT lw_set_cause('position_cause', 'test:park')`);
      await c.query('UPDATE vehicles SET logical_position = $2 WHERE id = $1', [v.id, at]);
    }
  });
}

/**
 * O pedido aceito até a escolta seguindo, só com resultados da ponte (nenhum tick): o Carlos nasce
 * (posição e direção no resultado), as viaturas nascem atrás dele e seguem em fila.
 */
async function rideUntilFollowing(decisionId: string) {
  const m = (await pool.query('SELECT id, cars, chain_task_ids FROM motorcades WHERE decision_id = $1', [decisionId])).rows[0];
  expect(m).toMatchObject({ cars: 2 });
  const pickup = m.chain_task_ids[0] as string;
  // prontidão: o materialize do Carlos sai no turno do aceite; a escolta ainda espera o carro dele
  const mat = await carlosCommand(pickup, 'npc.materialize');
  expect(mat).toBeDefined();
  expect((await motorcade(m.id)).state).toBe('planned');
  expect(await escortCommands(m.id)).toEqual([]);

  // 0 s → 2 s do log: o Carlos nasceu. No MESMO resultado: drive_to dele e materialize das duas viaturas.
  const at = { x: gov.x + 150, y: gov.y, z: gov.z };
  expect((await outbox.report(mat!.id, { status: 'ok', data: { ped_net_id: 10, vehicle_net_id: 11, coords: at, heading: 90 } })).outcome).toBe('recorded');
  expect(await carlosCommand(pickup, 'npc.drive_to')).toBeDefined();
  expect((await motorcade(m.id)).state).toBe('forming');
  const mats = await escortCommands(m.id);
  expect(mats.map((c) => [c.type, c.payload.citizen_id])).toEqual([
    ['npc.materialize', STAFF_IDS.guard1],
    ['npc.materialize', STAFF_IDS.guard2],
  ]);
  // atrás do carro do Carlos (heading 90 = virado para oeste, então atrás = leste), em fila
  expect(mats[0]!.payload.coords).toEqual(escortSpawnAnchor(at, 90, 1));
  expect(mats[1]!.payload.coords).toEqual(escortSpawnAnchor(at, 90, 2));
  expect((mats[0]!.payload.coords as Xyz).x).toBeCloseTo(at.x + ESCORT_SPAWN_BEHIND_M, 1);
  expect((mats[1]!.payload.coords as Xyz).x).toBeCloseTo(at.x + 2 * ESCORT_SPAWN_BEHIND_M, 1);

  // as viaturas nasceram: o follow sai no próprio resultado de cada uma (no log: 60 s depois, no tick seguinte)
  await outbox.report(mats[0]!.id, { status: 'ok', data: { ped_net_id: 20, vehicle_net_id: 21 } });
  let cmds = await escortCommands(m.id);
  expect(cmds.map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.materialize']);
  await outbox.report(mats[1]!.id, { status: 'ok', data: { ped_net_id: 22, vehicle_net_id: 23 } });
  cmds = await escortCommands(m.id);
  expect(cmds.map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.escort_follow']);
  expect((await motorcade(m.id)).state).toBe('following');
  // fila: o 1º segue o carro oficial (o segurança dele abre a porta, #106); o 2º segue o 1º
  expect(cmds[0]!.payload).toMatchObject({ citizen_id: STAFF_IDS.guard1, leader_citizen_id: CARLOS, follow_citizen_id: CARLOS, protect_citizenid: GOVERNOR });
  expect(cmds[1]!.payload).toMatchObject({ citizen_id: STAFF_IDS.guard2, leader_citizen_id: CARLOS, follow_citizen_id: STAFF_IDS.guard1, protect_citizenid: GOVERNOR });
  return { id: m.id as string, pickup };
}

beforeAll(async () => {
  db = await createTestDatabase('govescortsync');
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
  // mesma ordem do runtime: motor de tarefas, depois a escolta
  engine.register({ events, outbox, ticks });
  escort = new GovEscort({ clock, logger, capabilities: ['escort', 'guards'], guards: true });
  escort.register({ ticks, outbox, tasks: engine });
  // Sonda (revisão da fase A): depois de todos os handlers de resultado, a trava de `seq`
  // (advisory 4100000002 do trigger de bridge_commands) ainda não foi pega; os comandos de
  // tarefas e escolta saem no fim da transação, depois das travas da comitiva.
  for (const type of ['npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.escort_follow', 'npc.dematerialize'] as const) {
    outbox.onResult(type, 'teste.sonda_seq', async (ctx) => {
      probes.total++;
      const held = await ctx.client.query(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND classid = 0 AND objid = 4100000002 AND objsubid = 1`,
      );
      if (held.rowCount) probes.held.push(`${ctx.command.type}:${ctx.command.id}`);
    });
  }
  const standby = new GovDriverStandby({ cfg: { enabled: true, maxEtaS: 60, timeScale: SCALE }, logger });
  standby.register({ ticks, tasks: engine });
  const agent = new AgentService({ pool, clock, engine, logger, delegation: escort, standby, config: { talkEnabled: true } });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  // governador a 2 km do Carlos: a prontidão faz o carro nascer a 150 m dele e chegar em ~60 s
  const vt = await withTransaction(pool, (c) => clock.peek(c));
  const carlos = await positionXyzAt(pool, (await getCitizen(pool, CARLOS))!.logical_position!, vt);
  gov = { x: carlos.x + 2000, y: carlos.y, z: carlos.z };
  await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: '', coords: gov, heading: 0 });
  await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  // chamada direta ao Carlos: o governador também o contratou (como no servidor)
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

describe('escolta em comboio com o motorista de prontidão (sem esperar o tick)', () => {
  afterAll(() => {
    // nenhum handler de resultado segurou a trava de seq (rodou em todos os resultados acima)
    expect(probes.total).toBeGreaterThan(0);
    expect(probes.held).toEqual([]);
  });

  it('pedido ao Roberto: o Carlos nasce, as viaturas nascem atrás dele e seguem em fila no próprio resultado', async () => {
    const d = await sms(CHIEF_PHONE, 'me busca aqui');
    expect(d).toMatchObject({ outcome: 'accept' });
    const ride = await rideUntilFollowing(d.id);

    // o Carlos chega (double_parked) e espera o governador: a escolta continua colada nele
    const drive = (await carlosCommand(ride.pickup, 'npc.drive_to'))!;
    await outbox.report(drive.id, { status: 'ok', detail: 'double_parked', data: { coords: { x: gov.x + 8, y: gov.y, z: gov.z }, parked: false } });
    const wait = await carlosCommand(ride.pickup, 'npc.wait_for_player');
    expect(wait).toBeDefined();
    await tick();
    expect((await escortCommands(ride.id)).map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.escort_follow']);

    // embarque: o PICKUP conclui, mas o governador está a bordo; a escolta NÃO se desfaz (no log, sumiu aqui)
    await ingest('npc.entity.state', {
      citizen_id: CARLOS, task_id: ride.pickup, state: 'player_entered_vehicle', coords: { x: gov.x + 8, y: gov.y, z: gov.z }, heading: 90, citizenid: GOVERNOR, seat: 1,
    });
    await outbox.report(wait!.id, { status: 'ok', data: { entered: true, seat: 1 } });
    expect((await pool.query('SELECT status FROM tasks WHERE id = $1', [ride.pickup])).rows[0].status).toBe('completed');
    await tick();
    await tick();
    expect((await motorcade(ride.id)).state).toBe('following');
    expect((await escortCommands(ride.id)).map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.escort_follow']);

    // a corrida segue: o pedido seguinte estende a MESMA comitiva (o Carlos troca de comando, a escolta fica presa a ele)
    const before = Number((await pool.query('SELECT count(*) AS n FROM motorcades')).rows[0].n);
    const next = await sms(CHIEF_PHONE, 'agora me leva pra prefeitura');
    expect(next.outcome, JSON.stringify(next.reasons)).toBe('accept');
    expect(Number((await pool.query('SELECT count(*) AS n FROM motorcades')).rows[0].n)).toBe(before);
    const chain = (await motorcade(ride.id)).chain_task_ids as string[];
    expect(chain.length).toBeGreaterThan(1);
    await tick();
    expect((await motorcade(ride.id)).state).toBe('following');

    // desembarque com a corrida encerrada: só agora a escolta se desfaz, fora da vista
    await withTransaction(pool, async (c) => engine.cancelTasks(c, await carlosOpenTasks(), 'requester_cancel', 'decision:teste'));
    await ingest('npc.entity.state', {
      citizen_id: CARLOS, task_id: chain[chain.length - 1]!, state: 'player_left_vehicle', coords: { x: gov.x, y: gov.y, z: gov.z }, heading: 90, citizenid: GOVERNOR,
    });
    await tick();
    expect((await motorcade(ride.id)).state).toBe('dissolving');
    const out = await escortCommands(ride.id);
    expect(out.map((c) => [c.type, c.payload.mode])).toEqual([
      ['npc.dematerialize', 'when_hidden'],
      ['npc.dematerialize', 'when_hidden'],
    ]);
    for (const c of out) await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
    expect((await motorcade(ride.id)).state).toBe('dissolved');
  });

  it('chamada direta ao Carlos: mesma escolta, no mesmo ritmo, e o 1º carro protege o governador (porta, #106)', async () => {
    // a corrida anterior terminou: a ponte tira o Carlos do mundo (um comando físico por vez)
    for (const c of (await pool.query<{ id: string; type: string }>(`SELECT id, type FROM bridge_commands WHERE status = 'pending' AND payload->>'citizen_id' = $1 ORDER BY seq`, [CARLOS])).rows) {
      if (c.type === 'npc.dematerialize') await outbox.report(c.id, { status: 'ok', data: { hidden: true, coords: { x: gov.x + 300, y: gov.y, z: gov.z }, heading: 0 } });
      else await outbox.report(c.id, { status: 'failed', detail: 'superseded' });
    }
    await park();
    await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
    const d = await sms(SEED_PHONES.carlos, 'me busca aqui');
    expect(d).toMatchObject({ outcome: 'accept' });
    const ride = await rideUntilFollowing(d.id);
    await withTransaction(pool, async (c) => engine.cancelTasks(c, await carlosOpenTasks(), 'requester_cancel', 'decision:teste'));
    await tick();
    expect((await motorcade(ride.id)).state).toBe('dissolving');
  });
});
