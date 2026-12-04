// Polícia física, Leva 1: regra de viaturas pela verba de segurança, escolha dos policiais pela
// ocupação, o ciclo da viatura (materializa → patrulha → aborda → patrulha → dispensa), o desfecho
// da abordagem como evento, a dispensa (jogador saiu, verba caiu, viatura quebrou), o gatilho admin
// e o portão do extensão patrol do contrato.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { govOptions, seedGovernment } from '../src/domain/government/index.js';
import {
  PATROL_PED_MODEL,
  PATROL_VEHICLE_MODEL,
  POLICE_IDS,
  PatrolOccupants,
  officerFreeSql,
  PolicePatrol,
  availablePatrolOfficers,
  ensurePatrolRules,
  ensurePatrolSupport,
  orderStop,
  patrolCars,
  patrolRoute,
  seedPolicePatrol,
  weeklySecurityBudget,
  type StopEnded,
} from '../src/domain/police/index.js';
import { ensureJusticeRules } from '../src/domain/justice/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
/** Seed na segunda da 2027-W01; a lei fiscal do seed vale da W02. */
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const PLAYER = 'QBXPOL41';
const HOME = { x: 200, y: -800, z: 30 };
/** centsPerCar = 1: qualquer verba dá o máximo (2). */
const RICH = { centsPerCar: 1, minCars: 1, maxCars: 2, radiusM: 250 };
/** centsPerCar enorme: a verba não paga nenhuma, fica o mínimo (1). */
const POOR = { centsPerCar: 1_000_000_000_000, minCars: 1, maxCars: 2, radiusM: 250 };
const ADMIN = 'token-do-admin-de-teste-com-mais-de-32-caracteres-pol';

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let outbox: CommandOutbox;
let engine: TaskEngine;
let patrol: PolicePatrol;
let events: EventHandlerRegistry;
let app: FastifyInstance;
const ended: StopEnded[] = [];

async function ingest(type: string, payload: object): Promise<void> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id: randomUUID(), type, occurred_at: new Date().toISOString(), payload }]);
  expect(r.rejected).toEqual([]);
}

async function at(citizenid: string, coords: { x: number; y: number; z: number }): Promise<void> {
  await ingest('player.position', { citizenid, coords, heading: 0 });
}

/** Uma passada do tick da patrulha, com os comandos gravados no fim da transação (como o scheduler). */
async function tick(): Promise<void> {
  await withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    await patrol.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
  });
}

interface Unit {
  id: string;
  officer_citizen_id: string;
  slot: number;
  status: string;
  task_id: string | null;
  end_reason: string | null;
}
async function liveUnits(): Promise<Unit[]> {
  return (
    await pool.query<Unit>(
      `SELECT id, officer_citizen_id, slot, status, task_id, end_reason FROM police_patrol_units WHERE status NOT IN ('gone', 'lost') ORDER BY slot`,
    )
  ).rows;
}
async function unit(id: string): Promise<Unit> {
  return (await pool.query<Unit>('SELECT id, officer_citizen_id, slot, status, task_id, end_reason FROM police_patrol_units WHERE id = $1', [id])).rows[0]!;
}
/** Comando corrente da unidade (pela chave). */
async function current(unitId: string) {
  return (
    await pool.query<{ id: string; type: string; payload: Record<string, unknown>; caused_by: string; task_id: string | null; key: string }>(
      `SELECT b.id, b.type, b.payload, b.caused_by, b.task_id, b.idempotency_key AS key
         FROM police_patrol_units u JOIN bridge_commands b ON b.idempotency_key = u.cmd_key WHERE u.id = $1`,
      [unitId],
    )
  ).rows[0]!;
}
async function task(id: string) {
  return (await pool.query<{ type: string; status: string; is_movement: boolean; assignee_citizen_id: string; params: Record<string, unknown> }>(
    'SELECT type, status, is_movement, assignee_citizen_id, params FROM tasks WHERE id = $1',
    [id],
  )).rows[0]!;
}
/** Leva todas as viaturas vivas a patrol_sent (materialize ok + tick). */
async function toPatrol(): Promise<void> {
  for (const u of await liveUnits()) {
    if (u.status === 'materialize_sent') await outbox.report((await current(u.id)).id, { status: 'ok', data: { ped_net_id: 1, vehicle_net_id: 2 } });
  }
  await tick();
}

beforeAll(async () => {
  db = await createTestDatabase('policepatrol');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  outbox = new CommandOutbox({ pool, notifier, logger });
  engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
  patrol = new PolicePatrol({ clock, logger, playerFreshS: 90 });
  patrol.register({ ticks, outbox, tasks: engine });
  patrol.onStopEnded(async (_c, e) => {
    ended.push(e);
  });
  app = await buildApp({
    config: {
      LW_BRIDGE_TOKEN: 'token-da-ponte-de-teste-com-mais-de-32-caracteres',
      LW_ADMIN_TOKEN: ADMIN,
      LW_POLICE_PATROL_ENABLED: true,
      LW_BRIDGE_CAPABILITIES: ['patrol'],
    },
    pool,
    logger,
    adminRateLimit: { windowMs: 60_000, maxRequests: 10_000, maxAuthFailures: 10_000 },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await notifier?.close();
  await db?.drop();
});

describe('regra de viaturas e rota', () => {
  it('floor(verba / custo por viatura) entre o mínimo e o máximo; verba ausente fica no mínimo', () => {
    const r = { centsPerCar: 300_000, minCars: 1, maxCars: 2 };
    expect(patrolCars(r, 0)).toBe(1);
    expect(patrolCars(r, -5)).toBe(1);
    expect(patrolCars(r, Number.NaN)).toBe(1);
    expect(patrolCars(r, 599_999)).toBe(1);
    expect(patrolCars(r, 600_000)).toBe(2);
    expect(patrolCars(r, 50_000_000)).toBe(2);
    expect(patrolCars({ centsPerCar: 100, minCars: 0, maxCars: 6 }, 99)).toBe(0);
    expect(patrolCars({ centsPerCar: 100, minCars: 0, maxCars: 6 }, 450)).toBe(4);
  });

  it('rota: 4 pontos no raio em volta do jogador, girados por slot', () => {
    const a = patrolRoute(HOME, 250, 1);
    const b = patrolRoute(HOME, 250, 2);
    expect(a).toHaveLength(4);
    for (const p of [...a, ...b]) expect(Math.hypot(p.x - HOME.x, p.y - HOME.y)).toBeCloseTo(250, 0);
    expect(a[0]).toEqual({ x: 450, y: -800, z: 30 });
    expect(b[0]).not.toEqual(a[0]);
    expect(patrolRoute(HOME, 250, 1)).toEqual(a); // determinística
  });

  it('a verba de segurança da W02 vem da lei fiscal do seed; a W01 (antes da 1ª lei) usa a mesma lei', async () => {
    const w2 = await weeklySecurityBudget(pool, PLAY_VT);
    expect(w2.weekly_cents).toBeGreaterThan(0);
    expect(await weeklySecurityBudget(pool, SEED_VT)).toEqual({ week: '2027-W01', weekly_cents: w2.weekly_cents, initial_week: false, revenue_cents: null });
  });
});

describe('seed e escolha dos policiais', () => {
  it('4 PMs com viatura; rodar de novo não duplica; a regra só ganha linha nova se mudar', async () => {
    const r = await seedPolicePatrol(pool, RICH);
    expect(r.inserted).toEqual({ citizens: 4, vehicles: 4, occupations: 4 });
    expect(r.rules_inserted).toBe(true);
    const again = await seedPolicePatrol(pool, RICH);
    expect(again.inserted).toEqual({ citizens: 0, vehicles: 0, occupations: 0 });
    expect(again.rules_inserted).toBe(false);
    const v = await pool.query('SELECT DISTINCT model FROM vehicles WHERE owner_citizen_id = ANY($1::uuid[])', [POLICE_IDS.officers]);
    expect(v.rows).toEqual([{ model: PATROL_VEHICLE_MODEL }]);
  });

  it('ordem do id; ocupado (tarefa de deslocamento ativa) ou sem título policial fica de fora', async () => {
    const all = await availablePatrolOfficers(pool, 10);
    expect(all.map((o) => o.citizen_id)).toEqual([...POLICE_IDS.officers]);
    expect(all.map((o) => o.vehicle_id)).toEqual([...POLICE_IDS.vehicles]);
    // Dentro de uma transação desfeita no fim (o resto do arquivo usa os 4 livres).
    const undo = new Error('desfaz');
    const tx = withTransaction(pool, async (c) => {
      await c.query(
        `INSERT INTO tasks (type, is_movement, assignee_citizen_id, params, status, caused_by, virtual_created_at, started_at)
         VALUES ('PATROL', true, $1, '{}', 'in_progress', 'test:busy', $2, now())`,
        [POLICE_IDS.officers[0], PLAY_VT],
      );
      await c.query(`UPDATE occupations SET title = 'Padeiro' WHERE citizen_id = $1`, [POLICE_IDS.officers[1]]);
      expect((await availablePatrolOfficers(c, 10)).map((o) => o.citizen_id)).toEqual([POLICE_IDS.officers[2], POLICE_IDS.officers[3]]);
      throw undo;
    });
    await expect(tx).rejects.toBe(undo);
    expect(await availablePatrolOfficers(pool, 10)).toHaveLength(4);
  });
});

describe('ciclo da viatura', () => {
  let u1: Unit;
  let u2: Unit;

  it('sem jogador online, nenhuma viatura', async () => {
    await tick();
    expect(await liveUnits()).toEqual([]);
  });

  it('jogador online + verba alta: 2 viaturas nascem escondidas perto dele, com tarefa PATROL', async () => {
    await ingest('player.loaded', { citizenid: PLAYER, name: 'Jogador Teste', phone_number: '', coords: HOME, heading: 0 });
    await at(PLAYER, HOME);
    await tick();
    [u1, u2] = (await liveUnits()) as [Unit, Unit];
    expect([u1.officer_citizen_id, u2.officer_citizen_id]).toEqual([POLICE_IDS.officers[0], POLICE_IDS.officers[1]]);
    for (const u of [u1, u2]) {
      expect(u.status).toBe('materialize_sent');
      const c = await current(u.id);
      expect(c.type).toBe('npc.materialize');
      expect(c.task_id).toBeNull(); // o motor de tarefas não vê os comandos da viatura
      expect(c.payload).toMatchObject({ citizen_id: u.officer_citizen_id, task_id: u.id, ped_model: PATROL_PED_MODEL, relevant_citizenid: PLAYER });
      expect((c.payload.vehicle as { model: string }).model).toBe(PATROL_VEHICLE_MODEL);
      expect(await task(u.task_id!)).toMatchObject({ type: 'PATROL', status: 'in_progress', is_movement: true, assignee_citizen_id: u.officer_citizen_id });
    }
    // de novo: nada duplica
    await tick();
    expect((await liveUnits()).map((u) => u.id)).toEqual([u1.id, u2.id]);
  });

  it('materializada → npc.patrol com 4 pontos em volta do jogador; o npc.entity.state dela não vira signal_ignored', async () => {
    await toPatrol();
    for (const u of [u1, u2]) {
      expect((await unit(u.id)).status).toBe('patrol_sent');
      const c = await current(u.id);
      expect(c.type).toBe('npc.patrol');
      expect(c.payload.waypoints).toEqual(patrolRoute(HOME, 250, u.slot));
    }
    await ingest('npc.entity.state', { citizen_id: u1.officer_citizen_id, task_id: u1.id, state: 'en_route', coords: { x: 450, y: -800, z: 30 }, heading: 0 });
    const ignored = await pool.query(`SELECT 1 FROM world_events WHERE type = 'task.signal_ignored' AND payload->>'task_id' = $1`, [u1.id]);
    expect(ignored.rowCount).toBe(0);
  });

  it('o jogador se afastou: rota nova em volta dele; o resultado do patrol antigo (superseded) não muda nada', async () => {
    const old = await current(u1.id);
    const far = { x: HOME.x + 2000, y: HOME.y, z: 30 };
    await at(PLAYER, far);
    await tick();
    const now = await current(u1.id);
    expect(now.id).not.toBe(old.id);
    expect(now.payload.waypoints).toEqual(patrolRoute(far, 250, 1));
    await outbox.report(old.id, { status: 'failed', detail: 'superseded' });
    expect((await unit(u1.id)).status).toBe('patrol_sent');
    // volta para casa (o resto do teste usa HOME)
    await at(PLAYER, HOME);
    await tick();
  });

  it('patrol termina no prazo (ok): o tick manda outra volta', async () => {
    const c = await current(u2.id);
    await outbox.report(c.id, { status: 'ok', data: { laps: 3 } });
    expect((await unit(u2.id)).status).toBe('patrol_ended');
    await tick();
    const next = await current(u2.id);
    expect(next.type).toBe('npc.patrol');
    expect(next.id).not.toBe(c.id);
  });

  it('abordagem de uma posição: vai a viatura mais perto; sirene; tarefa troca para STOP_TARGET; desfecho vira evento', async () => {
    const spot = { x: HOME.x - 240, y: HOME.y + 10, z: 30 };
    // a 2 está perto do ponto
    await ingest('npc.entity.state', { citizen_id: u2.officer_citizen_id, task_id: u2.id, state: 'en_route', coords: { x: spot.x + 20, y: spot.y, z: 30 }, heading: 0 });
    const patrolTask = (await unit(u2.id)).task_id!;
    const r = await withTransaction(pool, (c) => orderStop(c, { requestKey: 'test:stop1', target: { coords: spot }, causedBy: 'test:stop', at: PLAY_VT }));
    expect(r).toMatchObject({ unit_id: u2.id, target_kind: 'position', created: true });
    if (!('stop_id' in r)) throw new Error('sem abordagem');
    // idempotente pela chave
    expect(await withTransaction(pool, (c) => orderStop(c, { requestKey: 'test:stop1', target: { coords: spot }, causedBy: 'test:stop', at: PLAY_VT }))).toMatchObject({
      stop_id: r.stop_id,
      created: false,
    });
    expect((await task(patrolTask)).status).toBe('completed');
    const stopTask = (await unit(u2.id)).task_id!;
    expect(await task(stopTask)).toMatchObject({ type: 'STOP_TARGET', status: 'in_progress', is_movement: true });

    await tick();
    const cmd = await current(u2.id);
    expect(cmd.type).toBe('npc.stop_target');
    expect(cmd.payload).toMatchObject({ citizen_id: u2.officer_citizen_id, task_id: u2.id, coords: spot, siren: true });
    expect(cmd.caused_by).toBe(`police_stop:${r.stop_id}`);
    expect((await pool.query('SELECT state FROM police_stops WHERE id = $1', [r.stop_id])).rows[0]).toEqual({ state: 'sent' });

    await outbox.report(cmd.id, { status: 'ok', data: { outcome: 'stopped', coords: spot, distance_m: 2 } });
    expect((await pool.query('SELECT state, detail FROM police_stops WHERE id = $1', [r.stop_id])).rows[0]).toEqual({ state: 'stopped', detail: null });
    expect(await task(stopTask)).toMatchObject({ status: 'completed', params: expect.objectContaining({ outcome: 'stopped', stop_id: r.stop_id }) });
    const ev = await pool.query<{ payload: Record<string, unknown>; caused_by: string }>(
      `SELECT payload, caused_by FROM world_events WHERE type = 'police.stop.ended' AND payload->>'stop_id' = $1`,
      [r.stop_id],
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0]!.payload).toMatchObject({ unit_id: u2.id, outcome: 'stopped', target_kind: 'position', ordered_by: 'test:stop' });
    expect(ended.at(-1)).toMatchObject({ stop_id: r.stop_id, outcome: 'stopped' });

    // volta a patrulhar, com tarefa PATROL nova
    await tick();
    const back = await unit(u2.id);
    expect(back.status).toBe('patrol_sent');
    expect(back.task_id).not.toBe(stopTask);
    expect(await task(back.task_id!)).toMatchObject({ type: 'PATROL', status: 'in_progress' });
  });

  it('abordagem do jogador: alvo vai pelo citizenid; o alvo fugiu → target_fled', async () => {
    // O cidadão do jogador nasce no 1º SMS (DecisionCommitter); aqui, a mesma linha à mão.
    await pool.query(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1) ON CONFLICT (qbox_citizenid) DO NOTHING`, [PLAYER]);
    const player = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [PLAYER])).rows[0]!.id;
    const r = await withTransaction(pool, (c) => orderStop(c, { requestKey: 'test:stop2', target: { citizen_id: player }, causedBy: 'test:stop', at: PLAY_VT }));
    if (!('stop_id' in r)) throw new Error('sem abordagem');
    expect(r.target_kind).toBe('player');
    await tick();
    const cmd = await current(r.unit_id);
    expect(cmd.payload).toMatchObject({ target_citizenid: PLAYER });
    expect(cmd.payload).not.toHaveProperty('coords');
    await outbox.report(cmd.id, { status: 'ok', data: { outcome: 'target_fled', distance_m: 80 } });
    expect(ended.at(-1)).toMatchObject({ stop_id: r.stop_id, outcome: 'target_fled', target_kind: 'player' });
    const ev = await pool.query(`SELECT payload FROM world_events WHERE type = 'police.stop.ended' AND payload->>'stop_id' = $1`, [r.stop_id]);
    expect(JSON.stringify(ev.rows[0])).not.toContain(PLAYER); // o evento não carrega o citizenid do jogador
    await tick();
  });

  it('abordagem que quebra a viatura (ped_dead): falha vira evento; a viatura é dispensada e outra assume a vaga depois do resfriamento', async () => {
    const r = await withTransaction(pool, (c) =>
      orderStop(c, { requestKey: 'test:stop3', target: { coords: { x: HOME.x, y: HOME.y + 100, z: 30 } }, causedBy: 'test:stop', at: PLAY_VT }),
    );
    if (!('stop_id' in r)) throw new Error('sem abordagem');
    await tick();
    const cmd = await current(r.unit_id);
    await outbox.report(cmd.id, { status: 'failed', detail: 'ped_dead' });
    expect(ended.at(-1)).toMatchObject({ stop_id: r.stop_id, outcome: 'failed', detail: 'ped_dead' });
    expect((await task((await pool.query<{ task_id: string }>('SELECT task_id FROM police_stops WHERE id = $1', [r.stop_id])).rows[0]!.task_id)).status).toBe('failed');
    await tick();
    const broken = await unit(r.unit_id);
    expect(broken).toMatchObject({ status: 'dismiss_sent', end_reason: 'ped_dead' });
    const dm = await current(r.unit_id);
    expect(dm.payload).toMatchObject({ mode: 'when_hidden' });
    await outbox.report(dm.id, { status: 'ok', data: { hidden: true } });
    expect((await unit(r.unit_id)).status).toBe('gone');

    await tick(); // resfriamento: a vaga ainda espera
    expect((await liveUnits()).map((u) => u.slot)).not.toContain(broken.slot);
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [r.unit_id]);
    await tick();
    const refill = (await liveUnits()).find((u) => u.slot === broken.slot)!;
    // o primeiro livre pela ordem do id (o corpo do PM continua vivo no motor: morte é outro fluxo)
    expect(refill.officer_citizen_id).toBe(POLICE_IDS.officers[1]);
    expect(refill.id).not.toBe(r.unit_id);
    await toPatrol();
  });

  it('a verba cai: a viatura acima do número novo é dispensada (over_budget)', async () => {
    await ensurePatrolRules(pool, POOR, 'test:rules');
    await tick();
    const units = await pool.query<{ slot: number; status: string; end_reason: string | null }>(
      `SELECT slot, status, end_reason FROM police_patrol_units WHERE status NOT IN ('gone', 'lost') ORDER BY slot`,
    );
    expect(units.rows).toEqual([
      { slot: 1, status: 'patrol_sent', end_reason: null },
      { slot: 2, status: 'dismiss_sent', end_reason: 'over_budget' },
    ]);
    const two = (await liveUnits()).find((u) => u.slot === 2)!;
    await outbox.report((await current(two.id)).id, { status: 'failed', detail: 'deadline' });
    expect((await unit(two.id)).status).toBe('lost');
    const alert = await pool.query(`SELECT 1 FROM system_alerts WHERE kind = 'police.patrol_lost'`);
    expect(alert.rowCount).toBe(1);
  });

  it('o jogador sai: a abordagem em curso termina primeiro; a ordem ainda não enviada é cancelada', async () => {
    const [only] = await liveUnits();
    const r = await withTransaction(pool, (c) => orderStop(c, { requestKey: 'test:stop4', target: { coords: HOME }, causedBy: 'test:stop', at: PLAY_VT }));
    if (!('stop_id' in r)) throw new Error('sem abordagem');
    await pool.query(`UPDATE world_events SET received_at = now() - interval '1 hour' WHERE type = 'player.position' AND payload->>'citizenid' = $1`, [PLAYER]);
    await tick();
    expect((await pool.query('SELECT state, detail FROM police_stops WHERE id = $1', [r.stop_id])).rows[0]).toEqual({
      state: 'cancelled',
      detail: 'unit_player_offline',
    });
    expect(ended.at(-1)).toMatchObject({ stop_id: r.stop_id, outcome: 'cancelled' });
    expect((await unit(only!.id))).toMatchObject({ status: 'dismiss_sent', end_reason: 'player_offline' });
    await outbox.report((await current(only!.id)).id, { status: 'ok', data: { hidden: true } });
    expect(await liveUnits()).toEqual([]);
    // nenhuma tarefa dos policiais fica aberta
    const open = await pool.query(
      `SELECT type, status FROM tasks WHERE assignee_citizen_id = ANY($1::uuid[]) AND status NOT IN ('completed', 'failed', 'cancelled')`,
      [POLICE_IDS.officers],
    );
    expect(open.rows).toEqual([]);
    // sem viatura: a ordem é recusada
    expect(await withTransaction(pool, (c) => orderStop(c, { requestKey: 'test:stop5', target: { coords: HOME }, causedBy: 'test:stop', at: PLAY_VT }))).toEqual({
      refused: 'no_patrol_unit',
    });
  });
});

describe('gatilho admin', () => {
  const auth = { authorization: `Bearer ${ADMIN}` };
  const post = (payload: object) => app.inject({ method: 'POST', url: '/v1/admin/police/stops', headers: auth, payload });

  it('valida, recusa sem viatura (409) e, com viatura, ordena com auditoria na mesma transação', async () => {
    expect((await app.inject({ method: 'POST', url: '/v1/admin/police/stops', payload: {} })).statusCode).toBe(401);
    expect((await post({ request_id: randomUUID(), operator: 'ops', note: 'x', target: {} })).statusCode).toBe(400);
    expect((await post({ request_id: randomUUID(), operator: 'ops', note: 'x', target: { coords: HOME, citizenid: PLAYER } })).statusCode).toBe(400);
    const none = await post({ request_id: randomUUID(), operator: 'ops', note: 'teste', target: { coords: HOME } });
    expect(none.statusCode).toBe(409);
    expect(none.json()).toMatchObject({ error: 'no_patrol_unit' });
    expect((await post({ request_id: randomUUID(), operator: 'ops', note: 'teste', target: { citizen_id: randomUUID() } })).statusCode).toBe(404);

    // jogador volta: uma viatura (verba baixa) na rua (sem esperar o resfriamento)
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE status IN ('gone', 'lost')`);
    await at(PLAYER, HOME);
    await tick();
    await toPatrol();
    const request_id = randomUUID();
    const res = await post({ request_id, operator: 'ops', note: 'abordar o carro parado', target: { citizenid: PLAYER }, player_citizenid: PLAYER });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ changed: true, created: true, target_kind: 'player', caused_by: 'admin:ops' });
    expect(JSON.stringify(body)).not.toContain(PLAYER);
    const again = await post({ request_id, operator: 'ops', note: 'abordar o carro parado', target: { citizenid: PLAYER } });
    expect(again.json()).toMatchObject({ changed: false, stop_id: body.stop_id });
    const audit = await pool.query<{ changed: boolean; target_id: string; caused_by: string }>(
      `SELECT changed, target_id, caused_by FROM admin_actions WHERE action = 'police.stop' ORDER BY id`,
    );
    expect(audit.rows).toEqual([
      { changed: true, target_id: body.stop_id, caused_by: 'admin:ops' },
      { changed: false, target_id: body.stop_id, caused_by: 'admin:ops' },
    ]);
    await tick();
    expect((await current(body.unit_id)).type).toBe('npc.stop_target');
  });
});

describe('teto físico, ponte cheia, reconciliação tardia e verba', () => {
  type Gate = { admitted: true; region: string } | { admitted: false; region: string; code: string; reason: 'cap'; occupants: number; ahead: number; releaseCandidate: null };
  const DENY: Gate = { admitted: false, region: 'downtown', code: 'region_density_cap', reason: 'cap', occupants: 30, ahead: 0, releaseCandidate: null };
  let gate: Gate = DENY;
  const admit = vi.fn(async () => gate);
  let p2: PolicePatrol;
  async function tick2(): Promise<void> {
    await withTransaction(pool, async (c) => {
      const cmds: EnqueueInput[] = [];
      await p2.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
      for (const x of cmds) await enqueueCommand(c, x);
    });
  }
  const detailOf = async (id: string) => (await pool.query<{ last_detail: string | null }>('SELECT last_detail FROM police_patrol_units WHERE id = $1', [id])).rows[0]!.last_detail;
  let u: Unit;

  it('preparação: a viatura da abordagem termina e sai com o jogador offline', async () => {
    p2 = new PolicePatrol({ clock, logger, playerFreshS: 90, density: { admit: admit as never } });
    const [busy] = await liveUnits();
    await outbox.report((await current(busy!.id)).id, { status: 'ok', data: { outcome: 'stopped', coords: HOME } });
    await pool.query(`UPDATE world_events SET received_at = now() - interval '1 hour' WHERE type = 'player.position' AND payload->>'citizenid' = $1`, [PLAYER]);
    await tick();
    for (const x of await liveUnits()) await outbox.report((await current(x.id)).id, { status: 'ok', data: { hidden: true } });
    expect(await liveUnits()).toEqual([]);
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE status IN ('gone', 'lost')`);
  });

  it('teto da região cheio: a viatura fica em planned (region_density_cap), sem comando, e entra quando abre vaga', async () => {
    await at(PLAYER, HOME);
    await tick2();
    [u] = (await liveUnits()) as [Unit];
    expect(u.status).toBe('planned');
    expect(await detailOf(u.id)).toBe('region_density_cap');
    expect((await pool.query(`SELECT 1 FROM bridge_commands WHERE idempotency_key LIKE $1`, [`police:${u.id}:%`])).rowCount).toBe(0);
    expect(admit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ taskId: u.id, citizenId: u.officer_citizen_id, priority: expect.objectContaining({ playerTask: false, distanceM: null }) }),
      'tick:test',
    );
    await tick2(); // ainda cheio: nenhuma transição repetida
    const capped = await pool.query(`SELECT 1 FROM police_patrol_transitions WHERE unit_id = $1 AND detail = 'region_density_cap'`, [u.id]);
    expect(capped.rowCount).toBe(1);
    gate = { admitted: true, region: 'downtown' };
    await tick2();
    expect((await unit(u.id)).status).toBe('materialize_sent');
    expect((await current(u.id)).type).toBe('npc.materialize');
  });

  it('ponte cheia (rejected capacity): volta a planned e só pede de novo depois da espera', async () => {
    const first = await current(u.id);
    await outbox.report(first.id, { status: 'rejected', detail: 'capacity' });
    expect((await unit(u.id)).status).toBe('planned');
    expect(await detailOf(u.id)).toBe('bridge_capacity');
    await tick2();
    expect((await unit(u.id)).status).toBe('planned'); // dentro da espera
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '1 minute' WHERE id = $1`, [u.id]);
    await tick2();
    expect((await unit(u.id)).status).toBe('materialize_sent');
    expect((await current(u.id)).id).not.toBe(first.id);
  });

  it('reconciliação tardia: o materialize "falhou" incerto e depois deu ok; o motor reabre a viatura e a dispensa fora da vista', async () => {
    const c = await current(u.id);
    await outbox.report(c.id, { status: 'failed', detail: 'execution_timeout', data: { uncertain: true } });
    expect((await unit(u.id)).status).toBe('gone');
    expect((await outbox.report(c.id, { status: 'ok', data: { ped_net_id: 9 } })).outcome).toBe('reconciled');
    expect(await unit(u.id)).toMatchObject({ status: 'materialized', end_reason: 'reconciled' });
    await tick2();
    expect((await unit(u.id)).status).toBe('dismiss_sent');
    const dm = await current(u.id);
    expect(dm).toMatchObject({ type: 'npc.dematerialize', payload: expect.objectContaining({ mode: 'when_hidden' }) });
    await outbox.report(dm.id, { status: 'ok', data: { hidden: true } });
    expect((await unit(u.id)).status).toBe('gone');
    const orphan = await pool.query(`SELECT 1 FROM system_alerts WHERE kind = 'police.patrol_orphan'`);
    expect(orphan.rowCount).toBe(0);
  });

  it('PatrolOccupants: a viatura conta no teto da região; release marca density_released e o tick a dispensa', async () => {
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE status IN ('gone', 'lost')`);
    await tick2();
    [u] = (await liveUnits()) as [Unit];
    await outbox.report((await current(u.id)).id, { status: 'ok', data: { ped_net_id: 1, vehicle_net_id: 2 } });
    const occ = new PatrolOccupants(() => 'downtown');
    expect(await occ.occupants(pool, null)).toEqual([
      // sem posição física ainda: no centro da rota (distância 0, finita)
      { citizen_id: u.officer_citizen_id, region: 'downtown', priority: { playerTask: false, sliceProtagonist: false, distanceM: 0, citizenId: u.officer_citizen_id } },
    ]);
    expect(await occ.occupants(pool, 'paleto')).toEqual([]);
    await withTransaction(pool, (c) => occ.release(c, u.officer_citizen_id));
    await withTransaction(pool, (c) => occ.release(c, u.officer_citizen_id)); // idempotente
    expect((await unit(u.id)).end_reason).toBe('density_released');
    await tick2();
    expect((await unit(u.id)).status).toBe('dismiss_sent');
    await outbox.report((await current(u.id)).id, { status: 'ok', data: { hidden: true } });
    expect(await occ.occupants(pool, null)).toEqual([]);
  });

  it('verba: a mesma base da escolta (semana inicial do tesouro fechada sem receita → 0, e a patrulha fica no mínimo)', async () => {
    const undo = new Error('desfaz');
    const tx = withTransaction(pool, async (c) => {
      await c.query(
        `INSERT INTO gov_treasury_weeks (week, fiscal_id, closed_virtual, caused_by)
         SELECT '2027-W02', id, '2027-01-18T00:00:00Z', 'tick:gov:2027-W02' FROM fiscal_params ORDER BY id LIMIT 1`,
      );
      const b = await weeklySecurityBudget(c, PLAY_VT);
      expect(b).toEqual({ week: '2027-W02', weekly_cents: 0, initial_week: true, revenue_cents: 0 });
      expect(patrolCars(RICH, b.weekly_cents)).toBe(RICH.minCars);
      throw undo;
    });
    await expect(tx).rejects.toBe(undo);
  });
});

describe('portão do contrato', () => {
  it('ponte sem a capacidade patrol: alerta police.patrol_unsupported; com ela, passa (o número do contrato não conta)', async () => {
    expect(await ensurePatrolSupport(pool, [], randomUUID())).toBe(false);
    expect(await ensurePatrolSupport(pool, ['rush', 'escort'], randomUUID())).toBe(false);
    expect(await ensurePatrolSupport(pool, ['patrol'], randomUUID())).toBe(true);
    expect(await ensurePatrolSupport(pool, ['rush', 'patrol', 'talk'], randomUUID())).toBe(true);
    const a = await pool.query(`SELECT detail FROM system_alerts WHERE kind = 'police.patrol_unsupported'`);
    expect(a.rows).toEqual([
      { detail: { capabilities: [], required: 'patrol' } },
      { detail: { capabilities: ['rush', 'escort'], required: 'patrol' } },
    ]);
  });
});

describe('revisão: saídas sem laço, teto real, reescala, recusa de configuração e gatilho', () => {
  const ONE = { centsPerCar: 1, minCars: 1, maxCars: 1, radiusM: 250 };
  const officers = [...POLICE_IDS.officers];
  const commandsOf = async (id: string) =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM bridge_commands WHERE idempotency_key LIKE $1`, [`police:${id}:%`])).rows[0]!.n;

  /** Tudo fora de serviço e fora do resfriamento (e da retenção de viatura lost). */
  async function reset(): Promise<void> {
    await pool.query(`UPDATE police_stops SET state = 'cancelled', ended_virtual = $1, updated_at = now() WHERE state IN ('ordered', 'sent')`, [PLAY_VT]);
    await pool.query(
      `UPDATE tasks SET status = 'cancelled', finished_at = now(), updated_at = now()
        WHERE type IN ('PATROL', 'STOP_TARGET') AND status NOT IN ('completed', 'failed', 'cancelled')`,
    );
    await pool.query(
      `UPDATE police_patrol_units SET status = 'gone', end_reason = coalesce(end_reason, 'test_reset'), ended_virtual = $1 WHERE status NOT IN ('gone', 'lost')`,
      [PLAY_VT],
    );
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '2 days'`);
  }
  /** Uma viatura nova do jogador até patrol_sent. */
  async function fresh(): Promise<Unit> {
    await reset();
    await at(PLAYER, HOME);
    await tick();
    const [u] = await liveUnits();
    expect(u!.status).toBe('materialize_sent');
    await outbox.report((await current(u!.id)).id, { status: 'ok', data: { ped_net_id: 1, vehicle_net_id: 2 } });
    await tick();
    expect((await unit(u!.id)).status).toBe('patrol_sent');
    return u!;
  }

  beforeAll(async () => {
    await ensurePatrolRules(pool, ONE, 'test:rules');
  });

  it('A1: npc.patrol volta failed bridge_restart: a viatura encerra (gone) sem dematerialize e o tick não manda outra volta', async () => {
    const u = await fresh();
    await outbox.report((await current(u.id)).id, { status: 'failed', detail: 'bridge_restart' });
    expect(await unit(u.id)).toMatchObject({ status: 'gone', end_reason: 'bridge_restart' });
    expect((await task(u.task_id!)).status).toBe('failed');
    const n = await commandsOf(u.id);
    await tick();
    await tick();
    expect(await commandsOf(u.id)).toBe(n);
  });

  it('A1: rejected not_materialized também encerra a viatura (nada ficou no mundo)', async () => {
    const u = await fresh();
    await outbox.report((await current(u.id)).id, { status: 'rejected', detail: 'not_materialized' });
    expect(await unit(u.id)).toMatchObject({ status: 'gone', end_reason: 'not_materialized' });
    const n = await commandsOf(u.id);
    await tick();
    expect(await commandsOf(u.id)).toBe(n);
  });

  it('A1: o dematerialized da ponte (engolido pelo dono do sinal) é lido pelo tick: a viatura parada encerra sem comando novo', async () => {
    const u = await fresh();
    await outbox.report((await current(u.id)).id, { status: 'ok', data: { laps: 1, coords: HOME, heading: 0 } });
    expect((await unit(u.id)).status).toBe('patrol_ended');
    await ingest('npc.entity.state', { citizen_id: u.officer_citizen_id, task_id: u.id, state: 'dematerialized', coords: HOME, heading: 0, detail: 'bridge_restart' });
    const ignored = await pool.query(`SELECT 1 FROM world_events WHERE type = 'task.signal_ignored' AND payload->>'task_id' = $1`, [u.id]);
    expect(ignored.rowCount).toBe(0);
    const n = await commandsOf(u.id);
    await tick();
    expect(await unit(u.id)).toMatchObject({ status: 'gone', end_reason: 'bridge_restart' });
    expect(await commandsOf(u.id)).toBe(n);
  });

  it('A1: invalid_state é fatal: a viatura é dispensada fora da vista', async () => {
    const u = await fresh();
    await outbox.report((await current(u.id)).id, { status: 'rejected', detail: 'invalid_state' });
    expect(await unit(u.id)).toMatchObject({ status: 'patrol_ended', end_reason: 'invalid_state' });
    await tick();
    expect((await unit(u.id)).status).toBe('dismiss_sent');
    expect((await current(u.id)).payload).toMatchObject({ mode: 'when_hidden' });
    await outbox.report((await current(u.id)).id, { status: 'ok', data: { hidden: true } });
    expect((await unit(u.id)).status).toBe('gone');
  });

  it('A2: com o PhysicalDensity real e o teto cheio por uma viatura, a segunda espera e nunca tira a viva', async () => {
    await reset();
    await ensurePatrolRules(pool, RICH, 'test:rules');
    const occ = new PatrolOccupants(() => 'downtown');
    const base = (await new PhysicalDensity({ regionOf: () => 'downtown' }, occ).occupancy(pool)).get('downtown') ?? 0;
    const p3 = new PolicePatrol({ clock, logger, playerFreshS: 90, density: new PhysicalDensity({ maxPerRegion: base + 1, regionOf: () => 'downtown' }, occ) });
    const tick3 = () =>
      withTransaction(pool, async (c) => {
        const cmds: EnqueueInput[] = [];
        await p3.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
        for (const x of cmds) await enqueueCommand(c, x);
      });
    await at(PLAYER, HOME);
    await tick3();
    const [one, two] = await liveUnits();
    expect([one!.status, two!.status]).toEqual(['materialize_sent', 'planned']);
    await outbox.report((await current(one!.id)).id, { status: 'ok', data: { ped_net_id: 1, vehicle_net_id: 2 } });
    for (let i = 0; i < 3; i++) await tick3();
    expect(await unit(one!.id)).toMatchObject({ status: 'patrol_sent', end_reason: null });
    expect(await unit(two!.id)).toMatchObject({ status: 'planned', end_reason: null });
    const released = await pool.query(`SELECT 1 FROM police_patrol_transitions WHERE unit_id = $1 AND to_state = 'dismiss_sent'`, [one!.id]);
    expect(released.rowCount).toBe(0);
    await ensurePatrolRules(pool, ONE, 'test:rules');
  });

  it('M2: PM chamado para uma operação da justiça sai da viatura (officer_reassigned); a justiça não escala PM em patrulha', async () => {
    const u = await fresh();
    const free = async () =>
      (await pool.query<{ id: string }>(`SELECT c.id FROM citizens c WHERE c.id = ANY($1::uuid[]) AND ${officerFreeSql('c.id')} ORDER BY c.id`, [officers])).rows.map((r) => r.id);
    expect(await free()).not.toContain(u.officer_citizen_id);
    await withTransaction(pool, async (c) => {
      const v = await ensureJusticeRules(c);
      const target = (
        await c.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND status = 'alive' AND id <> ALL($1::uuid[]) ORDER BY id LIMIT 1`, [officers])
      ).rows[0]!.id;
      const op = (
        await c.query<{ id: string }>(
          `INSERT INTO police_operations (idempotency_key, target_citizen_id, basis_kind, basis_id, opened_at_virtual, state_at_virtual, rules_version, caused_by)
           VALUES ('test:op:m2', $1, 'warrant', gen_random_uuid(), $2, $2, $3, 'test:m2') RETURNING id`,
          [target, PLAY_VT, v],
        )
      ).rows[0]!.id;
      await c.query(`INSERT INTO police_operation_members (operation_id, citizen_id, role, joined_at_virtual, caused_by) VALUES ($1, $2, 'unit', $3, 'test:m2')`, [
        op,
        u.officer_citizen_id,
        PLAY_VT,
      ]);
    });
    await tick();
    expect(await unit(u.id)).toMatchObject({ status: 'dismiss_sent', end_reason: 'officer_reassigned' });
    await outbox.report((await current(u.id)).id, { status: 'ok', data: { hidden: true } });
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [u.id]);
    await tick();
    const [next] = await liveUnits();
    expect(next!.officer_citizen_id).not.toBe(u.officer_citizen_id);
    await pool.query(`UPDATE police_operation_members SET left_at_virtual = $2 WHERE citizen_id = $1`, [u.officer_citizen_id, PLAY_VT]);
  });

  it('M3: viatura lost (a ponte não apagou) segura o PM até a ponte mandar o dematerialized dela', async () => {
    const u = await fresh();
    await pool.query(`UPDATE world_events SET received_at = now() - interval '1 hour' WHERE type = 'player.position' AND payload->>'citizenid' = $1`, [PLAYER]);
    await tick();
    expect((await unit(u.id)).status).toBe('dismiss_sent');
    await outbox.report((await current(u.id)).id, { status: 'failed', detail: 'deadline' });
    expect((await unit(u.id)).status).toBe('lost');
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [u.id]);
    const ids = async () => (await withTransaction(pool, (c) => availablePatrolOfficers(c, 4))).map((o) => o.citizen_id);
    expect(await ids()).not.toContain(u.officer_citizen_id);
    await ingest('npc.entity.state', { citizen_id: u.officer_citizen_id, task_id: u.id, state: 'dematerialized', coords: HOME, heading: 0, detail: 'safety_ttl' });
    expect(await ids()).toContain(u.officer_citizen_id);
  });

  it('dispensa que volta failed bridge_restart: a viatura vai a gone, sem o alerta police.patrol_lost', async () => {
    const u = await fresh();
    const lost = async () => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM system_alerts WHERE kind = 'police.patrol_lost'`)).rows[0]!.n;
    const before = await lost();
    await pool.query(`UPDATE world_events SET received_at = now() - interval '1 hour' WHERE type = 'player.position' AND payload->>'citizenid' = $1`, [PLAYER]);
    await tick();
    expect((await unit(u.id)).status).toBe('dismiss_sent');
    await outbox.report((await current(u.id)).id, { status: 'failed', detail: 'bridge_restart' });
    expect(await unit(u.id)).toMatchObject({ status: 'gone', end_reason: 'player_offline' });
    expect(await lost()).toBe(before);
  });

  it('B2: recusa de configuração no materialize (vehicle_type_unknown) grava alerta e o lugar espera 15 min', async () => {
    await reset();
    await at(PLAYER, HOME);
    await tick();
    const [u] = await liveUnits();
    await outbox.report((await current(u!.id)).id, { status: 'rejected', detail: 'vehicle_type_unknown' });
    expect((await unit(u!.id)).status).toBe('gone');
    const a = await pool.query(`SELECT detail FROM system_alerts WHERE kind = 'police.patrol_spawn_failed'`);
    expect(a.rows).toEqual([{ detail: { unit_id: u!.id, detail: 'vehicle_type_unknown', ped_model: 'csb_cop', vehicle_model: 'police' } }]);
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [u!.id]);
    await tick();
    expect(await liveUnits()).toEqual([]);
    await pool.query(`UPDATE police_patrol_units SET updated_at = now() - interval '20 minutes' WHERE id = $1`, [u!.id]);
    await tick();
    expect((await liveUnits()).length).toBe(1);
  });

  it('B3: duas ordens simultâneas com o mesmo request_id: uma cria e a outra devolve a mesma, sem erro', async () => {
    await fresh();
    const order = () => withTransaction(pool, (c) => orderStop(c, { requestKey: 'test:b3', target: { coords: HOME }, causedBy: 'test:stop', at: PLAY_VT }));
    const [a, b] = await Promise.all([order(), order()]);
    if (!('stop_id' in a) || !('stop_id' in b)) throw new Error('sem abordagem');
    expect(a.stop_id).toBe(b.stop_id);
    expect([a.created, b.created].sort()).toEqual([false, true]);
  });

  it('B4: sem a patrulha ligada (ou sem a capacidade patrol), o gatilho admin não existe (404)', async () => {
    const body = { operator: 'ana', request_id: 'b4-1', note: 'teste', target: { coords: HOME } };
    for (const extra of [{}, { LW_POLICE_PATROL_ENABLED: true, LW_BRIDGE_CAPABILITIES: [] }, { LW_POLICE_PATROL_ENABLED: false, LW_BRIDGE_CAPABILITIES: ['patrol'] }]) {
      const off = await buildApp({
        config: { LW_BRIDGE_TOKEN: 'token-da-ponte-de-teste-com-mais-de-32-caracteres', LW_ADMIN_TOKEN: ADMIN, ...extra },
        pool,
        logger,
        adminRateLimit: { windowMs: 60_000, maxRequests: 10_000, maxAuthFailures: 10_000 },
      });
      await off.ready();
      const r = await off.inject({ method: 'POST', url: '/v1/admin/police/stops', headers: { authorization: `Bearer ${ADMIN}` }, payload: body });
      expect(r.statusCode).toBe(404);
      await off.close();
    }
    await reset();
  });
});
