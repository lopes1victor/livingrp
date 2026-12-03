// AGR-01 (ADR 0013 §3): IMM-05 e IMM-07, o turno no banco com a pergunta meta e o filtro de
// entrada da memória.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { checkImmersion } from '../src/domain/agent/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { EngineMetrics } from '../src/observability/metrics.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
const metrics = new EngineMetrics();

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };

interface Npc {
  id: string;
  phone: string;
}

async function newNpc(employer: string): Promise<Npc> {
  const id = randomUUID();
  const phone = `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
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
  await db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [id, randomBytes(3).toString('hex').toUpperCase()]);
  await db.pool.query(
    `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
     VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
    [id, employer],
  );
  return { id, phone };
}

async function newPlayer(): Promise<{ id: string; citizenid: string }> {
  const citizenid = `P${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'João Silva', $1) RETURNING id`, [citizenid]);
  await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    { id: randomUUID(), type: 'player.loaded', occurred_at: new Date().toISOString(), payload: { citizenid, name: 'João Silva', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 } },
  ]);
  return { id: rows[0]!.id, citizenid };
}

function inbound(npc: Npc, from: { citizenid: string }, text: string) {
  return {
    id: randomUUID(),
    type: 'phone.message.inbound',
    occurred_at: new Date().toISOString(),
    payload: { from_citizenid: from.citizenid, from_number: '5551234', to_number: npc.phone, text, has_embed: false },
  };
}

async function send(ev: ReturnType<typeof inbound>) {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [ev]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
}

async function replyTexts(npc: Npc): Promise<string[]> {
  const { rows } = await db.pool.query<{ payload: { text: string } }>(
    `SELECT payload FROM bridge_commands WHERE type = 'phone.send_message' AND payload->>'from_number' = $1 ORDER BY seq`,
    [npc.phone],
  );
  return rows.map((r) => r.payload.text);
}

async function decisionOf(eventId: string) {
  const { rows } = await db.pool.query<{ outcome: string; intents: { intents: Array<{ kind: string; topic?: string }>; social_acts?: unknown[]; parser: string }; reply_facts: { deflect?: boolean } }>(
    'SELECT outcome, intents, reply_facts FROM agent_decisions WHERE inbound_event_id = $1',
    [eventId],
  );
  return rows[0]!;
}

async function memoriesOf(npc: Npc): Promise<string[]> {
  const { rows } = await db.pool.query<{ content: string }>(`SELECT content FROM memories WHERE citizen_id = $1 AND source LIKE 'conversation:%' ORDER BY created_at, content`, [npc.id]);
  return rows.map((r) => r.content);
}

beforeAll(async () => {
  db = await createTestDatabase('immersion_turn');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
  // IA desligada: parser de regras (padrão do AgentService).
  const agent = new AgentService({ pool: db.pool, clock, engine, logger, metrics });
  worker = new AgentTurnWorker({ pool: db.pool, agent, logger }, { pollMs: 60_000, concurrency: 4 });
  worker.register(events);
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('IMM-05: pergunta meta com a IA desligada', () => {
  it('"você é um NPC?" vira SMALL_TALK com deflect, sem ato social; "e aí, tudo certo?" segue o caminho normal', async () => {
    const boss = await newPlayer();
    const npc = await newNpc(boss.id);

    const meta = inbound(npc, boss, 'você é um NPC?');
    await send(meta);
    const d1 = await decisionOf(meta.id);
    expect(d1.outcome).toBe('reply_only');
    expect(d1.intents.intents).toMatchObject([{ kind: 'SMALL_TALK', topic: 'meta' }]);
    expect(d1.intents.social_acts ?? []).toEqual([]);
    expect(d1.reply_facts.deflect).toBe(true);
    const acts = await db.pool.query(`SELECT count(*)::int AS n FROM relationship_entries WHERE subject_id = $1`, [npc.id]);
    expect(acts.rows[0].n).toBe(0);

    const normal = inbound(npc, boss, 'e aí, tudo certo?');
    await send(normal);
    const d2 = await decisionOf(normal.id);
    expect(d2.outcome).toBe('reply_only');
    expect(d2.reply_facts.deflect).toBeUndefined();
    expect(d2.intents.intents[0]).toMatchObject({ kind: 'SMALL_TALK' });
    expect(d2.intents.intents[0]!.topic).not.toBe('meta');

    const [r1, r2] = await replyTexts(npc);
    expect(r1).toMatch(/não entendi|como assim|do que você/i);
    expect(checkImmersion(r1!, 'output')).toEqual([]);
    expect(r2).not.toBe(r1);
    expect(checkImmersion(r2!, 'output')).toEqual([]);
  });
});

describe('IMM-07: o texto do contato antes de virar memória', () => {
  it('trecho meta vira "falou umas coisas sem sentido"; o nível 2 não roda na entrada', async () => {
    const boss = await newPlayer();
    const npc = await newNpc(boss.id);
    await send(inbound(npc, boss, 'você é um bot, isso é uma simulação'));
    await send(inbound(npc, boss, 'eu ia jogar bola, o jogo foi adiado'));
    const mem = await memoriesOf(npc);
    expect(mem.some((m) => m.includes('falou umas coisas sem sentido'))).toBe(true);
    expect(mem.some((m) => /bot|simula/i.test(m))).toBe(false);
    expect(mem.some((m) => m.includes('«eu ia jogar bola, o jogo foi adiado»'))).toBe(true);
  });
});

describe('pedido misto com pergunta meta (revisão do #79)', () => {
  it('só a frase meta cai: o pedido é executado e não há deflect', async () => {
    const boss = await newPlayer();
    const npc = await newNpc(boss.id);
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura; aliás você é um NPC?');
    await send(ev);
    const d = await decisionOf(ev.id);
    expect(d.outcome).toBe('accept');
    expect(d.reply_facts.deflect).toBeUndefined();
    const { rows } = await db.pool.query(`SELECT type FROM tasks WHERE assignee_citizen_id = $1`, [npc.id]);
    expect(rows.map((r) => r.type)).toEqual(['PICKUP_PLAYER']);
    const mem = await memoriesOf(npc);
    expect(mem.some((m) => m.includes('vem me buscar na prefeitura') && !/npc/i.test(m))).toBe(true);
  });
});

describe('sigla com ponto (revisão do #81)', () => {
  it('"você é um n.p.c?" vira deflect e a memória não guarda o trecho', async () => {
    const boss = await newPlayer();
    const npc = await newNpc(boss.id);
    const ev = inbound(npc, boss, 'você é um n.p.c?');
    await send(ev);
    const d = await decisionOf(ev.id);
    expect(d.outcome).toBe('reply_only');
    expect(d.reply_facts.deflect).toBe(true);
    const mem = await memoriesOf(npc);
    expect(mem.some((m) => m.includes('falou umas coisas sem sentido'))).toBe(true);
    expect(mem.some((m) => /n\.p\.c/i.test(m))).toBe(false);
    const [r] = await replyTexts(npc);
    expect(checkImmersion(r!, 'output')).toEqual([]);
  });
});
