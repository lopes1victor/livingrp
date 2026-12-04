// Motorista do governador de prontidão (Task F, LW_GOV_DRIVER_STANDBY_ENABLED): com o Carlos a 2 km, a
// busca pedida pelo governador ONDE ELE ESTÁ é aceita com ETA de no máximo 60 s reais, materializa no
// mesmo turno, escondida a 150 m dele, e a resposta diz "chego em 1 minuto" (com a comitiva de escolta
// planejada junto); embarque longe dele ("me busca no aeroporto") segue o fluxo de sempre. Depois da
// corrida só o motorista vai para o ponto de espera (300–600 m da última posição do governador, causa
// gov_standby) e a rotina (com a flag) não o puxa de volta no expediente (volta a mandar no fim dele); do ponto de
// espera, "já estou chegando". Outro jogador, outro patrão do mesmo NPC e a flag desligada seguem o
// fluxo de sempre.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { getCitizen, positionXyzAt, type Xyz } from '../src/domain/citizens/index.js';
import {
  bindPlayerGovernor,
  CHIEF_PHONE,
  GovDriverStandby,
  GovEscort,
  govOptions,
  seedGovernment,
  seedGovernorStaff,
  STANDBY_MAX_M,
  STANDBY_MIN_M,
  STANDBY_SPOT_M,
  STAFF_IDS,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { routineStep } from '../src/domain/routine/handler.js';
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
/** Terça, 10 h (UTC): expediente do Carlos (07:30–12:00). */
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXGOVF6';
const OTHER = 'QBXOUTF6';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;
/** LW_TIME_SCALE=1 (o do servidor do usuário): 60 s reais = 60 s virtuais. */
const SCALE = 1;
const MAX_ETA_S = 60;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let engine: TaskEngine;
let standby: GovDriverStandby;
let governorId = '';

const dist = (a: Xyz, b: Xyz) => Math.hypot(a.x - b.x, a.y - b.y);

async function ingest(type: string, payload: Record<string, unknown>, id = randomUUID()): Promise<string> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id, type, occurred_at: new Date().toISOString(), payload } as never]);
  expect(r.rejected).toEqual([]);
  return id;
}

async function online(citizenid: string, coords: Xyz): Promise<void> {
  await ingest('player.loaded', { citizenid, name: 'Jogador Teste', phone_number: '', coords, heading: 0 });
  await ingest('player.position', { citizenid, coords, heading: 0 });
}

async function sms(from: string, to: string, text: string) {
  const id = await ingest('phone.message.inbound', { from_citizenid: from, from_number: from === GOVERNOR ? '5551234' : '5554321', to_number: to, text, has_embed: false });
  await worker.drain();
  const d = (await pool.query<{ id: string; outcome: string; reasons: string[] }>('SELECT id, outcome, reasons FROM agent_decisions WHERE inbound_event_id = $1', [id])).rows[0]!;
  const reply = (
    await pool.query<{ text: string }>(`SELECT payload->>'text' AS text FROM bridge_commands WHERE type = 'phone.send_message' AND idempotency_key = $1`, [
      `decision:${d.id}:reply`,
    ])
  ).rows[0]?.text;
  const task = (
    await pool.query<{ id: string; eta_virtual: Date | null; created_vt: Date }>(
      `SELECT t.id, t.eta_virtual, d.virtual_time AS created_vt FROM tasks t JOIN agent_decisions d ON d.id = t.decision_id
        WHERE t.decision_id = $1 AND t.type = 'PICKUP_PLAYER'`,
      [d.id],
    )
  ).rows[0];
  return { ...d, reply, task };
}

async function carlosXyz(at: Date): Promise<Xyz> {
  const c = (await getCitizen(pool, CARLOS))!;
  return positionXyzAt(pool, c.logical_position!, at);
}

async function materializeOf(taskId: string) {
  return (await pool.query<{ payload: { coords: Xyz } }>(`SELECT payload FROM bridge_commands WHERE type = 'npc.materialize' AND task_id = $1`, [taskId])).rows;
}

/** Hora virtual agora (o relógio corre na escala 1). */
const now = () => withTransaction(pool, (c) => clock.peek(c));

/** Salta o relógio do mundo para `to` (nunca para trás) e devolve a hora virtual. */
async function jump(to: Date): Promise<Date> {
  await pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [to]);
  return now();
}

async function finish(taskId: string): Promise<void> {
  await pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [taskId]);
  // a ponte executou os comandos físicos da corrida
  await pool.query(`UPDATE bridge_commands SET status = 'ok', completed_at = now(), result = '{}'::jsonb WHERE task_id = $1 AND status = 'pending'`, [taskId]);
  // a ponte já devolveu a entidade (direto no log: sem os handlers do motor de tarefas)
  await pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at)
     VALUES ($1, 'npc.entity.state', $2, now(), $3, now())`,
    [randomUUID(), JSON.stringify({ citizen_id: CARLOS, task_id: taskId, state: 'dematerialized', coords: { x: 0, y: 0, z: 0 }, heading: 0 }), await now()],
  );
}

beforeAll(async () => {
  db = await createTestDatabase('govstandby');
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
  const outbox = new CommandOutbox({ pool, notifier, logger });
  engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
  // com a capacidade `escort`: o chefe delega ao Carlos e planeja a comitiva (caso com comboio)
  const escort = new GovEscort({ clock, logger, capabilities: ['escort'] });
  standby = new GovDriverStandby({ cfg: { enabled: true, maxEtaS: MAX_ETA_S, timeScale: SCALE }, logger });
  standby.register({ ticks, tasks: engine });
  const agent = new AgentService({ pool, clock, engine, logger, delegation: escort, standby });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('busca de prontidão do governador', () => {
  let gov: Xyz;
  let firstTask = '';

  beforeAll(async () => {
    const vt = await withTransaction(pool, (c) => clock.peek(c));
    const carlos = await carlosXyz(vt);
    // governador a 2 km do Carlos (o caso do teste ao vivo: "chego em 15 minutos")
    gov = { x: carlos.x + 2000, y: carlos.y, z: carlos.z };
    await online(GOVERNOR, gov);
    const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
    expect(bound.outcome).toBe('bound');
    governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
  });

  it('embarque longe do governador ("me busca no aeroporto"): fluxo de sempre, sem "1 minuto" nem spawn perto dele', async () => {
    const parked = (await pool.query<{ logical_position: unknown }>('SELECT logical_position FROM citizens WHERE id = $1', [CARLOS])).rows[0]!;
    const cars = (await pool.query<{ id: string; logical_position: unknown }>('SELECT id, logical_position FROM vehicles WHERE owner_citizen_id = $1', [CARLOS])).rows;
    const d = await sms(GOVERNOR, CHIEF_PHONE, 'me busca no aeroporto');
    expect(d.outcome).toBe('accept');
    expect(d.reply).not.toMatch(/Chego em 1 minuto|Já estou chegando/);
    expect(d.reply).toMatch(/uns \d+ minutos/);
    expect(d.task).toBeDefined();
    const after = await now();
    // a viagem abstrata de sempre até o aeroporto (bem mais que 60 s), e nenhum carro nascendo perto do governador
    expect((d.task!.eta_virtual!.getTime() - after.getTime()) / 1000 / SCALE).toBeGreaterThan(MAX_ETA_S);
    expect(await materializeOf(d.task!.id)).toEqual([]);
    await withTransaction(pool, (c) => engine.cancelTasks(c, [d.task!.id], 'requester_cancel', 'test:far'));
    // cancelada no caminho, a viagem lógica para onde estava: o Carlos (e o carro) voltam ao ponto de partida para o caso seguinte
    await withTransaction(pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'test:far-reset')`);
      await c.query('UPDATE citizens SET logical_position = $2 WHERE id = $1', [CARLOS, JSON.stringify(parked.logical_position)]);
      for (const car of cars) {
        await c.query(`SELECT lw_set_cause('position_cause', 'test:far-reset')`);
        await c.query('UPDATE vehicles SET logical_position = $2 WHERE id = $1', [car.id, JSON.stringify(car.logical_position)]);
      }
    });
  });

  it('partindo de 2 km: aceita, ETA de no máximo 60 s reais, materializa no mesmo turno a 150 m e diz "chego em 1 minuto"', async () => {
    await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
    const d = await sms(GOVERNOR, CHIEF_PHONE, 'me busca aqui');
    expect(d.outcome).toBe('accept');
    expect(d.reply).toBe('Beleza, governador. Chego em 1 minuto.');
    expect(d.task).toBeDefined();
    firstTask = d.task!.id;
    // prazo contado do aceite (a hora virtual logo depois do turno é >= a do efeito que o gravou)
    const after = await now();
    expect(d.task!.eta_virtual!.getTime()).toBeGreaterThan(d.task!.created_vt.getTime());
    expect((d.task!.eta_virtual!.getTime() - after.getTime()) / 1000 / SCALE).toBeLessThanOrEqual(MAX_ETA_S);
    // o npc.materialize sai no turno do aceite (sem a viagem abstrata de 2 km), o mais perto da faixa
    const mats = await materializeOf(firstTask);
    expect(mats).toHaveLength(1);
    expect(dist(mats[0]!.payload.coords, gov)).toBeCloseTo(150, 0);
    // e na reta governador → Carlos
    const carlos = await carlosXyz(after);
    expect(mats[0]!.payload.coords.x).toBeGreaterThan(gov.x - 151);
    expect(Math.sign(mats[0]!.payload.coords.x - gov.x)).toBe(Math.sign(carlos.x - gov.x));
    // comboio: a comitiva de escolta do Carlos (a do caso anterior, estendida) cobre esta corrida, sem mudar a busca
    const m = (
      await pool.query<{ state: string; chain_task_ids: string[] }>(
        `SELECT state, chain_task_ids FROM motorcades WHERE leader_citizen_id = $1 AND $2::uuid = ANY (chain_task_ids)`,
        [CARLOS, firstTask],
      )
    ).rows[0];
    expect(m).toBeDefined();
    expect(m!.state).toBe('planned');
    expect(m!.chain_task_ids).toContain(firstTask);
    const phys = (await pool.query<{ physical: string | null }>(`SELECT params->>'physical' AS physical FROM tasks WHERE id = $1`, [firstTask])).rows[0];
    expect(phys!.physical).toBe('materialize_sent');
  });

  it('depois da corrida: ponto de espera a 300–600 m do governador (causa gov_standby), e a rotina não puxa de volta no expediente', async () => {
    await finish(firstTask);
    const vt = await now();
    const moved = await withTransaction(pool, (c) => standby.reposition(c, vt, 'tick:t1'));
    // só o motorista: os seguranças ficam onde estão
    expect(moved).toEqual([CARLOS]);
    let c = (await getCitizen(pool, CARLOS))!;
    expect(c.logical_position).toMatchObject({ kind: 'in_transit' });
    expect(c.position_caused_by).toBe('gov_standby:tick:t1');
    // o carro vai junto (não fica para trás)
    expect((c.logical_position as { vehicle_id?: string }).vehicle_id).toBeDefined();
    // chegada pelo próprio tick
    const later = await jump(new Date(vt.getTime() + 30 * 60_000));
    expect(await withTransaction(pool, (cl) => standby.reposition(cl, later, 'tick:t2'))).toContain(CARLOS);
    c = (await getCitizen(pool, CARLOS))!;
    expect(c.logical_position).toMatchObject({ kind: 'coords' });
    const at = await positionXyzAt(pool, c.logical_position!, later);
    expect(dist(at, gov)).toBeCloseTo(STANDBY_SPOT_M, 0);
    // dentro da faixa: o tick não mexe
    expect(await withTransaction(pool, (cl) => standby.reposition(cl, later, 'tick:t3'))).not.toContain(CARLOS);
    // a rotina (expediente) não leva o Carlos de volta ao ponto de táxi
    await withTransaction(pool, (cl) => routineStep(cl, CARLOS, { virtualTime: later, causedBy: 'job:standby-test', log: logger }, { standbyHold: true }));
    expect((await getCitizen(pool, CARLOS))!.logical_position).toEqual(c.logical_position);
    // sem a flag (prontidão desligada) a rotina manda como sempre (desfeito: só confere)
    const probe = await pool.connect();
    try {
      await probe.query('BEGIN');
      await routineStep(probe, CARLOS, { virtualTime: later, causedBy: 'job:standby-off', log: logger });
      expect((await getCitizen(probe, CARLOS))!.position_caused_by).toBe('job:standby-off');
    } finally {
      await probe.query('ROLLBACK');
      probe.release();
    }
  });

  it('do ponto de espera: "já estou chegando", ETA de no máximo 60 s, materializa a 150 m', async () => {
    await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
    const d = await sms(GOVERNOR, CHIEF_PHONE, 'me busca aqui');
    expect(d.outcome).toBe('accept');
    expect(d.reply).toBe('Já estou chegando, governador.');
    expect((d.task!.eta_virtual!.getTime() - (await now()).getTime()) / 1000 / SCALE).toBeLessThanOrEqual(MAX_ETA_S);
    const mats = await materializeOf(d.task!.id);
    expect(mats).toHaveLength(1);
    expect(dist(mats[0]!.payload.coords, gov)).toBeCloseTo(150, 0);
    await finish(d.task!.id);
  });

  it('o governador se afasta: o ponto de espera segue a última posição conhecida', async () => {
    const before = await carlosXyz(await now());
    gov = { x: gov.x, y: gov.y + 3000, z: gov.z };
    await ingest('player.position', { citizenid: GOVERNOR, coords: gov, heading: 0 });
    const t = await jump(new Date(PLAY_VT.getTime() + 70 * 60_000));
    expect(await withTransaction(pool, (c) => standby.reposition(c, t, 'tick:t4'))).toContain(CARLOS);
    const end = await jump(new Date(t.getTime() + 30 * 60_000));
    await withTransaction(pool, (c) => standby.reposition(c, end, 'tick:t5'));
    const after = await carlosXyz(end);
    expect(dist(after, gov)).toBeGreaterThanOrEqual(STANDBY_MIN_M);
    expect(dist(after, gov)).toBeLessThanOrEqual(STANDBY_MAX_M);
    expect(dist(after, before)).toBeGreaterThan(1000);
  });

  it('fim do expediente: a rotina volta a mandar e o tick não reposiciona fora do serviço', async () => {
    const evening = await jump(new Date('2027-01-12T18:30:00.000Z'));
    expect(await withTransaction(pool, (c) => standby.reposition(c, evening, 'tick:t6'))).not.toContain(CARLOS);
    const s = await withTransaction(pool, (c) => routineStep(c, CARLOS, { virtualTime: evening, causedBy: 'job:standby-evening', log: logger }, { standbyHold: true }));
    expect(s.departed).toBe(1);
    expect((await getCitizen(pool, CARLOS))!.position_caused_by).toBe('job:standby-evening');
  });
});

describe('só para o governador em exercício', () => {
  it('outro jogador falando com o chefe: recusa de sempre, sem materialize', async () => {
    await online(OTHER, { x: 0, y: 0, z: 30 });
    const d = await sms(OTHER, CHIEF_PHONE, 'me busca aqui');
    expect(d.outcome).not.toBe('accept');
    expect(d.task).toBeUndefined();
  });

  it('outro patrão do mesmo NPC: raio de sempre (sem prontidão, sem spawn de longe)', async () => {
    const otherId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [OTHER])).rows[0]!.id;
    await pool.query(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
       VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
      [CARLOS, otherId],
    );
    const at = await now();
    const carlos = await carlosXyz(at);
    const far = { x: carlos.x + 2000, y: carlos.y, z: carlos.z };
    await ingest('player.position', { citizenid: OTHER, coords: far, heading: 0 });
    const d = await sms(OTHER, SEED_PHONES.carlos, 'me busca aqui');
    expect(d.reply).not.toMatch(/Chego em 1 minuto|Já estou chegando/);
    if (d.task) {
      expect(await materializeOf(d.task.id)).toEqual([]);
      expect((d.task.eta_virtual!.getTime() - (await now()).getTime()) / 1000 / SCALE).toBeGreaterThan(MAX_ETA_S);
      await withTransaction(pool, (c) => engine.cancelTasks(c, [d.task!.id], 'requester_cancel', 'test:other'));
    }
    expect(d.outcome).toBe('accept');
    await withTransaction(pool, async (c) => {
      expect(await standby.forRequest(c, CARLOS, otherId)).toBeNull();
      expect(await standby.standbyRadius(c, { type: 'PICKUP_PLAYER', assignee_citizen_id: CARLOS, requester_citizen_id: otherId })).toBeNull();
    });
  });

  it('forRequest/standbyRadius: motorista do governador + mandato ativo (com a posição fresca dele); desligado, nada', async () => {
    await ingest('player.position', { citizenid: GOVERNOR, coords: { x: 10, y: 20, z: 30 }, heading: 0 });
    await withTransaction(pool, async (c) => {
      expect(await standby.forRequest(c, CARLOS, governorId)).toEqual({
        max_eta_minutes: 1,
        eta_real_minutes: 1,
        near_m: STANDBY_MAX_M,
        requester_xyz: { x: 10, y: 20, z: 30 },
      });
      // os seguranças não são de prontidão
      expect(await standby.forRequest(c, STAFF_IDS.guard1, governorId)).toBeNull();
      const other = (await c.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [OTHER])).rows[0]?.id ?? SEED_IDS.citizens.marta;
      expect(await standby.forRequest(c, CARLOS, other)).toBeNull();
      expect(await standby.forRequest(c, SEED_IDS.citizens.marta, governorId)).toBeNull();
      expect(await standby.standbyRadius(c, { type: 'DRIVE_TO', assignee_citizen_id: CARLOS, requester_citizen_id: governorId })).toBeNull();
      expect(await standby.standbyRadius(c, { type: 'PICKUP_PLAYER', assignee_citizen_id: CARLOS, requester_citizen_id: governorId })).toBe(STANDBY_MAX_M);
      const off = new GovDriverStandby({ cfg: { enabled: false, maxEtaS: MAX_ETA_S, timeScale: SCALE }, logger });
      expect(await off.forRequest(c, CARLOS, governorId)).toBeNull();
      expect(await off.reposition(c, await clock.peek(c), 'tick:off')).toEqual([]);
    });
  });
});
