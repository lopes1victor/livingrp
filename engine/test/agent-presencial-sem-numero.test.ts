// Conversa presencial sem número (M2 da revisão do #92): no canal presencial o NPC vai por
// to_citizen_id e os números são opcionais (NPC fora do diretório da ponte, jogador sem celular). A
// ingestão completa to_number com o número do NPC (o UUID manda); o turno resolve o NPC pelo UUID,
// responde por npc.say só com o citizenid e, com NPC sem número, a fila corre na raia do UUID. Fora do
// presencial os dois números continuam obrigatórios (e sem to_citizen_id); sem a capacidade talk e sem
// número, não há como responder (ignorada). Task G: a fala leva o nome do NPC (speaker_name), um número
// velho da ponte nunca fica no evento de um NPC sem número, SMS e presencial no mesmo NPC mantêm a ordem
// e a recomposição da resposta de um NPC sem número sai pelo npc.say.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { commandPayloadSchemas, eventPayloadSchemas } from '../src/bridge/contract.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const logger = pino({ level: 'silent' });
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };

let db: TestDatabase;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let agent: AgentService;
const ownWorkers: AgentTurnWorker[] = [];

interface Npc {
  id: string;
  phone: string | null;
}

async function newNpc(opts: { phone?: boolean; employer?: string } = {}): Promise<Npc> {
  const id = randomUUID();
  const phone = opts.phone === false ? null : `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Teste',
    status: 'alive',
    schedule: WORK_ALL_DAY,
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: phone,
  });
  await db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [
    id,
    randomBytes(3).toString('hex').toUpperCase(),
  ]);
  if (opts.employer) {
    await db.pool.query(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
       VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
      [id, opts.employer],
    );
  }
  return { id, phone };
}

async function newPlayer(): Promise<{ id: string; citizenid: string }> {
  const citizenid = `P${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'João Silva', $1) RETURNING id`,
    [citizenid],
  );
  // online e SEM celular (phone_number vazio no Qbox)
  await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid, name: 'João Silva', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  return { id: rows[0]!.id, citizenid };
}

/** Fala presencial como a ponte manda agora: o NPC pelo UUID, sem números. */
function talk(npc: Npc, from: { citizenid: string }, text: string, extra: Record<string, unknown> = {}) {
  return {
    id: randomUUID(),
    type: 'phone.message.inbound',
    occurred_at: new Date().toISOString(),
    payload: { from_citizenid: from.citizenid, to_citizen_id: npc.id, text, has_embed: false, channel: 'presencial', ...extra },
  };
}

async function stored(eventId: string) {
  return (await db.pool.query<{ payload: Record<string, unknown> }>('SELECT payload FROM world_events WHERE id = $1', [eventId])).rows[0]?.payload;
}

async function decisionOf(eventId: string) {
  return (await db.pool.query<{ id: string; outcome: string; reply_target: Record<string, unknown> }>(
    'SELECT id, outcome, reply_target FROM agent_decisions WHERE inbound_event_id = $1',
    [eventId],
  )).rows;
}

async function ignoredOf(eventId: string) {
  return (await db.pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`,
    [`event:${eventId}`],
  )).rows;
}

async function says(npc: Npc) {
  return (await db.pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM bridge_commands WHERE type = 'npc.say' AND payload->>'npc_citizen_id' = $1 ORDER BY seq`,
    [npc.id],
  )).rows;
}

async function sms(npc: Npc) {
  return (await db.pool.query(`SELECT 1 FROM bridge_commands WHERE type = 'phone.send_message' AND payload->>'from_number' = $1`, [npc.phone ?? '-'])).rows;
}

async function send(ev: ReturnType<typeof talk>) {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [ev]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
}

beforeAll(async () => {
  db = await createTestDatabase('talk_sem_numero');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
  agent = new AgentService({ pool: db.pool, clock, engine, logger, config: { talkEnabled: true } });
  worker = new AgentTurnWorker({ pool: db.pool, agent, logger }, { pollMs: 60_000, concurrency: 4 });
  worker.register(events);
});

afterEach(async () => {
  await Promise.all(ownWorkers.splice(0).map((w) => w.stop()));
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('contrato: phone.message.inbound sem número', () => {
  const schema = eventPayloadSchemas['phone.message.inbound'];
  const npc = '7d1e9a4c-2b8f-4e0d-8a5c-7b9e1f4a6c8d';
  it('presencial aceita só to_citizen_id (sem from_number nem to_number)', () => {
    expect(schema.safeParse({ from_citizenid: 'ABC1', to_citizen_id: npc, text: 'oi', channel: 'presencial' }).success).toBe(true);
    expect(schema.safeParse({ from_citizenid: 'ABC1', to_number: '5550100001', text: 'oi', channel: 'presencial' }).success).toBe(true);
  });
  it('presencial sem to_citizen_id nem to_number, e to_citizen_id fora de UUID, são recusados', () => {
    expect(schema.safeParse({ from_citizenid: 'ABC1', text: 'oi', channel: 'presencial' }).success).toBe(false);
    expect(schema.safeParse({ from_citizenid: 'ABC1', to_citizen_id: 'nao-uuid', text: 'oi', channel: 'presencial' }).success).toBe(false);
  });
  it('SMS continua exigindo os dois números', () => {
    expect(schema.safeParse({ from_citizenid: 'ABC1', from_number: '5551234', to_number: '5550100001', text: 'oi' }).success).toBe(true);
    expect(schema.safeParse({ from_citizenid: 'ABC1', to_number: '5550100001', text: 'oi' }).success).toBe(false);
    expect(schema.safeParse({ from_citizenid: 'ABC1', from_number: '5551234', to_citizen_id: npc, text: 'oi' }).success).toBe(false);
    expect(schema.safeParse({ from_citizenid: 'ABC1', from_number: '5551234', to_number: '5550100001', text: 'oi', channel: 'sms' }).success).toBe(true);
    expect(schema.safeParse({ from_citizenid: 'ABC1', to_number: '5550100001', text: 'oi', channel: 'sms' }).success).toBe(false);
  });
  it('to_citizen_id só no presencial: no SMS é recusado mesmo com os dois números', () => {
    expect(schema.safeParse({ from_citizenid: 'ABC1', from_number: '5551234', to_number: '5550100001', to_citizen_id: npc, text: 'oi' }).success).toBe(false);
    expect(
      schema.safeParse({ from_citizenid: 'ABC1', from_number: '5551234', to_number: '5550100001', to_citizen_id: npc, text: 'oi', channel: 'sms' }).success,
    ).toBe(false);
  });
  it('npc.say: speaker_name opcional, uma linha, até 64 caracteres', () => {
    const say = commandPayloadSchemas['npc.say'];
    const base = { npc_citizen_id: npc, to_citizenid: 'ABC1', text: 'oi', tone: 'neutro' };
    expect(say.safeParse(base).success).toBe(true);
    expect(say.safeParse({ ...base, speaker_name: 'Carlos' }).success).toBe(true);
    expect(say.safeParse({ ...base, speaker_name: 'Car\nlos' }).success).toBe(false);
    expect(say.safeParse({ ...base, speaker_name: 'x'.repeat(65) }).success).toBe(false);
  });
});

describe('conversa presencial sem número', () => {
  it('NPC fora do diretório e jogador sem celular: a ingestão completa to_number e o NPC responde por npc.say', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employer: boss.id });
    const ev = talk(npc, boss, 'Carlos, vem me buscar na prefeitura');
    await send(ev);
    expect(await stored(ev.id)).toMatchObject({ to_citizen_id: npc.id, to_number: npc.phone, channel: 'presencial' });
    expect((await stored(ev.id))!.from_number).toBeUndefined();
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept' });
    expect(d!.reply_target).toMatchObject({ channel: 'presencial', to_citizenid: boss.citizenid, to_number: '' });
    const s = await says(npc);
    expect(s).toHaveLength(1);
    // o nome do NPC vai junto: a ponte usa na legenda quando ele não está no diretório dela
    expect(s[0]!.payload).toMatchObject({ npc_citizen_id: npc.id, to_citizenid: boss.citizenid, speaker_name: 'Carlos' });
    expect(await sms(npc)).toEqual([]);
  });

  it('número velho do diretório da ponte: o UUID manda e o número gravado é o do motor', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employer: boss.id });
    const other = await newNpc();
    const ev = talk(npc, boss, 'oi Carlos, tudo bem?', { to_number: other.phone, from_number: '5551234' });
    await send(ev);
    expect((await stored(ev.id))!.to_number).toBe(npc.phone);
    expect(await decisionOf(ev.id)).toHaveLength(1);
    expect(await says(npc)).toHaveLength(1);
    expect(await says(other)).toEqual([]);
  });

  it('NPC sem número no motor: duas falas em sequência, as duas respondidas pela raia do UUID', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ phone: false, employer: boss.id });
    const a = talk(npc, boss, 'oi Carlos, tudo bem?');
    const b = talk(npc, boss, 'bom dia, Carlos');
    const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [a, b]);
    expect(r.rejected).toEqual([]);
    await worker.drain();
    expect((await stored(a.id))!.to_number).toBeUndefined();
    expect(await decisionOf(a.id)).toHaveLength(1);
    expect(await decisionOf(b.id)).toHaveLength(1);
    const [da] = await decisionOf(a.id);
    expect(da!.reply_target).toMatchObject({ from_number: '', to_number: '', to_citizenid: boss.citizenid });
    expect(await says(npc)).toHaveLength(2);
  });

  it('NPC sem número com um número velho da ponte: o to_number sai do evento e nada cai na fila do dono do número', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ phone: false, employer: boss.id });
    const other = await newNpc({ employer: boss.id });
    const ev = talk(npc, boss, 'oi Carlos, tudo bem?', { to_number: other.phone });
    await send(ev);
    const p = (await stored(ev.id))!;
    expect(p.to_citizen_id).toBe(npc.id);
    expect(p.to_number).toBeUndefined();
    const [d] = await decisionOf(ev.id);
    expect(d!.reply_target).toMatchObject({ to_number: '', to_citizenid: boss.citizenid });
    expect(await says(npc)).toHaveLength(1);
    expect(await says(other)).toEqual([]);
    expect(await sms(other)).toEqual([]);
  });

  it('SMS e presencial no mesmo NPC, no mesmo lote: as respostas saem na ordem das mensagens', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employer: boss.id });
    const first = {
      id: randomUUID(),
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: boss.citizenid, from_number: '5551234', to_number: npc.phone, text: 'oi Carlos, tudo bem?', has_embed: false },
    };
    const second = talk(npc, boss, 'bom dia, Carlos');
    const third = { ...first, id: randomUUID(), payload: { ...first.payload, text: 'Carlos, tá por aí?' } };
    const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [first, second, third]);
    expect(r.rejected).toEqual([]);
    await worker.drain();
    // a fala presencial entrou na fila do número do NPC (a mesma do SMS)
    expect((await stored(second.id))!.to_number).toBe(npc.phone);
    const order = (
      await db.pool.query<{ inbound_event_id: string }>(
        `SELECT d.inbound_event_id FROM bridge_commands b JOIN agent_decisions d ON b.idempotency_key = 'decision:' || d.id || ':reply'
          WHERE d.citizen_id = $1 ORDER BY b.seq`,
        [npc.id],
      )
    ).rows.map((x) => x.inbound_event_id);
    expect(order).toEqual([first.id, second.id, third.id]);
    expect(await says(npc)).toHaveLength(1);
    expect(await sms(npc)).toHaveLength(2);
  });

  it('recomposição da resposta de um NPC sem número (2ª transação): npc.say com o nome, sem números', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ phone: false, employer: boss.id });
    const ev = talk(npc, boss, 'oi Carlos, tudo bem?');
    // grava sem o worker (registro vazio): a decisão e a resposta vão separadas
    const r = await ingestEvents({ pool: db.pool, registry: new EventHandlerRegistry(), logger, clock }, [ev]);
    expect(r.rejected).toEqual([]);
    const decided = await agent.decide(ev.id);
    expect(decided).toMatchObject({ status: 'decided' });
    expect(await says(npc)).toEqual([]);
    expect(await agent.deliverReply(decided.decision_id!)).toBe(true);
    const s = await says(npc);
    expect(s).toHaveLength(1);
    expect(s[0]!.payload).toMatchObject({ npc_citizen_id: npc.id, to_citizenid: boss.citizenid, speaker_name: 'Carlos' });
    expect(await agent.deliverReply(decided.decision_id!)).toBe(false);
  });

  it('UUID que não é NPC do motor: ignorada (not_npc_number), sem resposta', async () => {
    const boss = await newPlayer();
    const ghost = { id: randomUUID(), phone: null };
    const ev = talk(ghost, boss, 'oi');
    await send(ev);
    expect(await decisionOf(ev.id)).toEqual([]);
    expect((await ignoredOf(ev.id))[0]!.payload).toMatchObject({ reason: 'not_npc_number', to_citizen_id: ghost.id });
  });

  it('sem a capacidade talk e sem celular: não há como responder por SMS (reply_target_invalid)', async () => {
    const engine = new TaskEngine({ clock, logger });
    const reg = new EventHandlerRegistry();
    const svc = new AgentService({ pool: db.pool, clock, engine, logger, config: { talkEnabled: false } });
    const w = new AgentTurnWorker({ pool: db.pool, agent: svc, logger }, { pollMs: 60_000, concurrency: 4 });
    w.register(reg);
    ownWorkers.push(w);
    const boss = await newPlayer();
    const npc = await newNpc({ employer: boss.id });
    const ev = talk(npc, boss, 'oi Carlos');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    expect(await decisionOf(ev.id)).toEqual([]);
    expect((await ignoredOf(ev.id))[0]!.payload).toMatchObject({ reason: 'reply_target_invalid' });
    expect(await says(npc)).toEqual([]);
    expect(await sms(npc)).toEqual([]);
  });

  it('a mensagem pelo número (como antes) segue igual', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employer: boss.id });
    const ev = talk(npc, boss, 'oi Carlos, tudo bem?', { to_number: npc.phone, from_number: '5551234' });
    delete (ev.payload as Record<string, unknown>).to_citizen_id;
    await send(ev);
    expect(await decisionOf(ev.id)).toHaveLength(1);
    expect(await says(npc)).toHaveLength(1);
  });
});
