// Turno do agente ponta a ponta no banco (ADR 0004 §4 e §11): phone.message.inbound →
// worker de turno → InboundRouter → parser → Validator → DecisionCommitter → TaskEngine →
// resposta numa 2ª transação (PER-04).
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BasicContextAssembler, type ContextAssembler } from '../src/agent/ContextAssembler.js';
import {
  AgentService,
  AGGREGATED_REPLY,
  errorFingerprint,
  INBOUND_LOCK_CLASS,
  isPermanentReplyError,
  isTransientError,
  TURN_FAILED_REPLY,
  TurnDeadlineError,
} from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { listNpcNumbers } from '../src/domain/citizens/repository.js';
import { ensureCell, moveCell, moveCitizen, openEvent } from '../src/domain/population/index.js';
import { orderArrest, recordArrest, recordIncident, recordPerception } from '../src/domain/justice/index.js';
import { DEFAULT_VALIDATOR_CONFIG, InMemoryAiBudget, RuleBasedIntentParser, selectReply, type Decision, type IntentParser, type ValidatorConfig } from '../src/domain/agent/index.js';
import { createIntentParser, effectiveTurnTimeoutMs, llmWorstCaseMs, TURN_DEADLINE_MARGIN_MS } from '../src/domain/agent/parser/factory.js';
import type { LlmMessagesClient } from '../src/domain/agent/parser/llm/LlmIntentParser.js';
import type { LlmTurnWire, WireIntent } from '../src/domain/agent/parser/llm/wire.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, InvalidCommandError } from '../src/commands/outbox.js';
import { createPool, withTransaction, type Pool } from '../src/db.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
// Variantes de aceite (com e sem acento): "Já tô indo", "to saindo", "chego em", ...
const ACCEPT_RE = /(t[oô] indo|t[oô] saindo|chego em|vou (te )?buscar|j[aá] estou a caminho)/i;
let db: TestDatabase;
let wide: Pool;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let events: EventHandlerRegistry;
/** Registro SEM o worker: o evento é gravado e fica na fila (como se o motor caísse logo depois). */
let bare: EventHandlerRegistry;
let agent: AgentService;
let worker: AgentTurnWorker;

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };
const HOME_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'home', place_id: SEED_IDS.places.ramosHome }] };
const PHYSICAL = ['npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize'];

interface Npc {
  id: string;
  phone: string;
}

async function newNpc(opts: { schedule?: object; employers?: string[]; status?: string } = {}): Promise<Npc> {
  const id = randomUUID();
  const phone = `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Teste',
    status: opts.status ?? 'alive',
    schedule: opts.schedule ?? WORK_ALL_DAY,
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: phone,
  });
  await db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [
    id,
    randomBytes(3).toString('hex').toUpperCase(),
  ]);
  for (const employer of opts.employers ?? []) {
    await db.pool.query(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
       VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
      [id, employer],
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
  // online: player.loaded sem player.dropped depois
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

function inbound(npc: Npc, from: { citizenid: string }, text: string, id: string = randomUUID(), fromNumber = '5551234') {
  return {
    id,
    type: 'phone.message.inbound',
    occurred_at: new Date().toISOString(),
    payload: { from_citizenid: from.citizenid, from_number: fromNumber, to_number: npc.phone, text, has_embed: false },
  };
}

/** Grava o evento (ingestão) e espera o worker esvaziar a fila. */
async function send(ev: ReturnType<typeof inbound>, pool: Pool = db.pool) {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [ev]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  return r;
}

/** Só grava (sem worker): o turno fica pendente na fila reconstruível. */
async function record(evs: ReturnType<typeof inbound>[]) {
  const r = await ingestEvents({ pool: db.pool, registry: bare, logger, clock }, evs);
  expect(r.accepted).toHaveLength(evs.length);
}

async function decisionOf(eventId: string) {
  const { rows } = await db.pool.query(
    'SELECT id, outcome, reasons, parser, fallback_reason, replied_at, created_at FROM agent_decisions WHERE inbound_event_id = $1',
    [eventId],
  );
  return rows;
}

async function tasksOf(npc: Npc) {
  const { rows } = await db.pool.query('SELECT id, type, status FROM tasks WHERE assignee_citizen_id = $1 ORDER BY created_at', [npc.id]);
  return rows;
}

/** Comandos do NPC: os físicos (payload.citizen_id) e as mensagens dele (from_number). */
async function commandsOf(npc: Npc) {
  const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown>; idempotency_key: string | null; caused_by: string }>(
    `SELECT type, payload, idempotency_key, caused_by FROM bridge_commands
      WHERE payload->>'citizen_id' = $1 OR payload->>'from_number' = $2 ORDER BY seq`,
    [npc.id, npc.phone],
  );
  return rows;
}

const replies = async (npc: Npc) => (await commandsOf(npc)).filter((c) => c.type === 'phone.send_message');

/** Serviço e worker próprios (parser/registro isolados), sem varredura periódica. */
function serviceWith(parser: IntentParser, timeoutMs = 12_000, assembler?: ContextAssembler, validator?: ValidatorConfig, talkEnabled = true) {
  const engine = new TaskEngine({ clock, logger });
  const reg = new EventHandlerRegistry();
  const svc = new AgentService({ pool: db.pool, clock, engine, logger, parser, config: { turnTimeoutMs: timeoutMs, talkEnabled, ...(validator ? { validator } : {}) }, ...(assembler ? { assembler } : {}) });
  const w = new AgentTurnWorker({ pool: db.pool, agent: svc, logger }, { pollMs: 60_000, concurrency: 4 });
  w.register(reg);
  ownWorkers.push(w);
  return { reg, svc, worker: w };
}

/** Workers próprios dos testes: parados no fim de cada teste (sem timer de backoff pendente). */
const ownWorkers: AgentTurnWorker[] = [];

beforeAll(async () => {
  db = await createTestDatabase('agent_turn');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  wide = createPool(db.url, 8);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  bare = new EventHandlerRegistry();
  engine.register({ events, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
  agent = new AgentService({ pool: db.pool, clock, engine, logger, config: { talkEnabled: true } });
  // Sem start(): sem varredura periódica; cada teste acorda e esvazia a fila (drain).
  worker = new AgentTurnWorker({ pool: db.pool, agent, logger }, { pollMs: 60_000, concurrency: 4 });
  worker.register(events);
});

// Isolamento entre testes (PR #65, CI): todos os workers varrem a MESMA fila (world_events do
// banco do arquivo). Um setTimeout(kick) de backoff deixado por um teste (ex.: o deferred do
// CON-02 no worker global) acordava o worker durante o teste seguinte e decidia o evento dele com
// o parser errado. O worker global só é usado via drain(), que agora cancela as esperas de
// backoff quando a fila esvazia; os workers próprios são parados ao fim de cada teste (o stop()
// também cancela as esperas).
afterEach(async () => {
  await Promise.all(ownWorkers.splice(0).map((w) => w.stop()));
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await wide?.end();
  await db?.drop();
});

describe('teto do apressar por pedido (M7)', () => {
  it('busca + corrida encadeadas num só pedido contam 1 pedido, não 2 tarefas', async () => {
    const { reg, worker: w } = serviceWith(new RuleBasedIntentParser(), 12_000, undefined, { ...DEFAULT_VALIDATOR_CONFIG, rushEnabled: true, rushMaxPerDay: 2 });
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'é urgente, vem me buscar na prefeitura e me leva pro hospital');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept' });
    const tasks = await db.pool.query("SELECT count(*)::int AS n FROM tasks WHERE assignee_citizen_id = $1 AND params->>'rush' = 'true'", [npc.id]);
    expect(tasks.rows[0].n).toBe(2);
    const { readNpcSnapshot, readRequesterSnapshot } = await import('../src/agent/snapshot.js');
    const now = new Date(clock.nowMs());
    const req = await withTransaction(db.pool, async (c) => {
      const s = (await readNpcSnapshot(c, npc.id, now, { defaultReservationWageCents: 15000 })).snapshot;
      return readRequesterSnapshot(c, s, boss.id, now);
    });
    expect(req.rush_requests_today).toBe(1);
  });
});

describe('sobreaviso do patrão (bug 2)', () => {
  it('patrão às 21h com o NPC acordado e fora do expediente (padrões de produção): aceita direto, sem preço', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: HOME_ALL_DAY });
    const ev = inbound(npc, boss, 'Carlos, vem me buscar na prefeitura');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept', reasons: [] });
    expect(await tasksOf(npc)).toMatchObject([{ type: 'PICKUP_PLAYER' }]);
    const [r] = await replies(npc);
    expect(String(r!.payload.text)).not.toMatch(/^Tava dormindo/);
    expect(String(r!.payload.text)).not.toMatch(/R\$|Fechado\?/);
    const offers = await db.pool.query("SELECT kind FROM agent_offers WHERE npc_citizen_id = $1", [npc.id]);
    expect(offers.rows).toEqual([]);
    // Custo leve na relação, sem dinheiro: nenhuma cobrança de hora extra.
    const rel = await db.pool.query("SELECT 1 FROM relationship_entries WHERE kind = 'off_shift_call' AND caused_by = $1", [`decision:${d.id}`]);
    expect(rel.rowCount).toBe(1);
  });

  it('às 3h com o NPC dormindo (padrões de produção): acorda, abre com "tava dormindo, mas já vou" e aceita', async () => {
    const sleepAllDay = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'sleep', place_id: SEED_IDS.places.ramosHome }] };
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: sleepAllDay });
    const ev = inbound(npc, boss, 'Carlos, vem me buscar na prefeitura');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept', reasons: [] });
    expect(await tasksOf(npc)).toMatchObject([{ type: 'PICKUP_PLAYER' }]);
    const [r] = await replies(npc);
    expect(String(r!.payload.text)).toMatch(/^Tava dormindo, chefe, mas já vou/);
    expect(String(r!.payload.text)).not.toMatch(/R\$|Fechado\?/);
    const offers = await db.pool.query("SELECT kind FROM agent_offers WHERE npc_citizen_id = $1", [npc.id]);
    expect(offers.rows).toEqual([]);
  });
});

describe('reprocessamento dos custos do patrão', () => {
  async function entries(npcId: string, kind: string) {
    const r = await db.pool.query('SELECT count(*)::int AS n FROM relationship_entries WHERE subject_id = $1 AND kind = $2', [npcId, kind]);
    return r.rows[0].n as number;
  }

  it('off_shift_call: o mesmo inbound reprocessado não grava de novo', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: HOME_ALL_DAY });
    const ev = inbound(npc, boss, 'Carlos, vem me buscar na prefeitura');
    await send(ev);
    expect(await entries(npc.id, 'off_shift_call')).toBe(1);
    expect((await send(ev)).duplicates).toEqual([ev.id]);
    expect(await agent.processInbound(ev.id)).toMatchObject({ status: 'duplicate' });
    expect(await entries(npc.id, 'off_shift_call')).toBe(1);
    expect(await tasksOf(npc)).toHaveLength(1);
  });

  it('woken_up: o mesmo inbound reprocessado não grava de novo', async () => {
    const sleepAllDay = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'sleep', place_id: SEED_IDS.places.ramosHome }] };
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: sleepAllDay });
    const ev = inbound(npc, boss, 'Carlos, vem me buscar na prefeitura');
    await send(ev);
    expect(await entries(npc.id, 'woken_up')).toBe(1);
    expect((await send(ev)).duplicates).toEqual([ev.id]);
    expect(await agent.processInbound(ev.id)).toMatchObject({ status: 'duplicate' });
    expect(await entries(npc.id, 'woken_up')).toBe(1);
    expect(await entries(npc.id, 'off_shift_call')).toBe(0);
  });
});

describe('turno do agente', () => {
  it('aceite: "vem me buscar na prefeitura" → decisão accept, PICKUP en_route, comandos físicos e resposta', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'Carlos, terminei a reunião; vem me buscar na prefeitura.');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept', reasons: [] });
    const tasks = await tasksOf(npc);
    expect(tasks).toMatchObject([{ type: 'PICKUP_PLAYER', status: 'en_route' }]);
    const cmds = await commandsOf(npc);
    // #30: o NPC está longe da Prefeitura — parte em viagem abstrata; o npc.materialize só sai
    // no raio do jogador (tick rápido). No aceite, só a resposta.
    expect(cmds.map((c) => c.type)).toEqual(['phone.send_message']);
    expect(cmds[0]!.payload).toMatchObject({ to_citizenid: boss.citizenid });
    expect(String(cmds[0]!.payload.text)).not.toMatch(/João|Silva/); // nunca o nome Qbox
    const pos = await db.pool.query('SELECT logical_position, position_caused_by FROM citizens WHERE id = $1', [npc.id]);
    expect(pos.rows[0]).toMatchObject({ logical_position: { kind: 'in_transit' }, position_caused_by: `task:${tasks[0]!.id}` });
  });

  it('CAU-01: patrão fora do expediente → atendido direto (sem preço), 1 tarefa, 1 phone.send_message, memórias', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: HOME_ALL_DAY });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept', reasons: [] });
    expect(await tasksOf(npc)).toMatchObject([{ type: 'PICKUP_PLAYER' }]);
    const cmds = await commandsOf(npc);
    expect(cmds.map((c) => c.type)).toEqual(['phone.send_message']);
    expect(String(cmds[0]!.payload.text)).not.toMatch(/R\$|Fechado\?/);
    const mem = await db.pool.query('SELECT caused_by FROM memories WHERE citizen_id = $1 ORDER BY caused_by', [npc.id]);
    expect(mem.rows.map((r) => r.caused_by).sort()).toEqual([`decision:${d.id}`, `event:${ev.id}`].sort());
  });

  it('CAU-02: sem contrato → decline R02, zero tarefas e zero comandos físicos', async () => {
    const stranger = await newPlayer();
    const npc = await newNpc();
    const ev = inbound(npc, stranger, 'me busca na prefeitura');
    await send(ev);
    expect((await decisionOf(ev.id))[0]).toMatchObject({ outcome: 'decline', reasons: ['R02_NO_ACTIVE_CONTRACT'] });
    expect(await tasksOf(npc)).toEqual([]);
    expect((await commandsOf(npc)).filter((c) => c.type !== 'phone.send_message')).toEqual([]);
  });

  it('CAU-07: o mesmo inbound 3 vezes (inclusive reprocesso direto, como após reinício) → 1 decisão, 1 conjunto de tarefas, 1 resposta', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await send(ev);
    expect((await send(ev)).duplicates).toEqual([ev.id]);
    const again = await agent.processInbound(ev.id);
    expect(again).toMatchObject({ status: 'duplicate', outcome: 'accept' });
    expect(await decisionOf(ev.id)).toHaveLength(1);
    expect(await tasksOf(npc)).toHaveLength(1);
    expect(await replies(npc)).toHaveLength(1);
    const mem = await db.pool.query('SELECT count(*)::int AS n FROM memories WHERE citizen_id = $1', [npc.id]);
    expect(mem.rows[0].n).toBe(2);
  });

  it('CON-01: com PICKUP ativo para A, o pedido de B (também contratante) é recusado com R05', async () => {
    const a = await newPlayer();
    const b = await newPlayer();
    const npc = await newNpc({ employers: [a.id, b.id] });
    await send(inbound(npc, a, 'vem me buscar na prefeitura'));
    const evB = inbound(npc, b, 'me busca no hospital');
    await send(evB);
    expect((await decisionOf(evB.id))[0]).toMatchObject({ outcome: 'decline', reasons: ['R05_MOVEMENT_TASK_ACTIVE'] });
    expect(await tasksOf(npc)).toHaveLength(1);
  });

  it('CON-02: duas mensagens simultâneas do mesmo jogador → exatamente 1 tarefa ativa, sem erro', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const e1 = inbound(npc, boss, 'vem me buscar na prefeitura');
    const e2 = inbound(npc, boss, 'me pega no hospital');
    const results = await Promise.all([
      ingestEvents({ pool: wide, registry: events, logger, clock }, [e1]),
      ingestEvents({ pool: wide, registry: events, logger, clock }, [e2]),
    ]);
    await worker.drain();
    expect(results.flatMap((r) => r.accepted).sort()).toEqual([e1.id, e2.id].sort());
    const outcomes = [...(await decisionOf(e1.id)), ...(await decisionOf(e2.id))].map((d) => d.outcome).sort();
    expect(outcomes).toEqual(['accept', 'reply_only']);
    const active = (await tasksOf(npc)).filter((t) => ['accepted', 'en_route', 'arrived', 'in_progress'].includes(t.status));
    expect(active).toHaveLength(1);
  });

  it('FIS-05a: NPC desaparecido → decline R04, zero tarefas e zero comandos físicos', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], status: 'missing' });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await send(ev);
    expect((await decisionOf(ev.id))[0]).toMatchObject({ outcome: 'decline', reasons: ['R04_NPC_UNAVAILABLE'] });
    expect(await tasksOf(npc)).toEqual([]);
    expect((await commandsOf(npc)).filter((c) => c.type !== 'phone.send_message')).toEqual([]);
  });

  it('número que não é de NPC → agent.inbound_ignored, sem decisão', async () => {
    const p = await newPlayer();
    const ev = inbound({ id: randomUUID(), phone: '5550999999' }, p, 'oi');
    await send(ev);
    expect(await decisionOf(ev.id)).toEqual([]);
    const ig = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(ig.rowCount).toBe(1);
  });
});

describe('turno que falha não trava a ponte nem a fila (PLAN §5.6)', () => {
  it('erro de domínio no turno: evento aceito, agent.turn_failed, resposta neutra, sem decisão/tarefa/comando físico', async () => {
    const { reg, worker: w } = serviceWith({ name: 'rules', parse: async () => Promise.reject(new Error('bug determinístico')) });
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    const next = { id: randomUUID(), type: 'player.dropped', occurred_at: new Date().toISOString(), payload: { citizenid: 'X', reason: 'q' } };
    const r = await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev, next]);
    expect(r).toEqual({ accepted: [ev.id, next.id], duplicates: [], rejected: [] }); // o lote não trava
    await w.drain();
    expect(await decisionOf(ev.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
    const cmds = await commandsOf(npc);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ type: 'phone.send_message', payload: { text: TURN_FAILED_REPLY, to_citizenid: boss.citizenid } });
    const failed = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.turn_failed' AND caused_by = $1`, [`event:${ev.id}`]);
    // sem a mensagem crua: código/classe + hash (o texto fica só no log)
    expect(failed.rows[0].payload).toEqual({ citizen_id: npc.id, ...errorFingerprint(new Error('bug determinístico')) });
    expect(JSON.stringify(failed.rows[0].payload)).not.toContain('bug determinístico');
  });

  it('parse lento não segura a ingestão; o parser por regras que estoura o teto vira turno falho (resposta neutra)', async () => {
    const slow: IntentParser = {
      name: 'rules',
      parse: (input) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('nunca')), 10_000);
          input.signal?.addEventListener('abort', () => clearTimeout(t));
        }),
    };
    const { reg, worker: w } = serviceWith(slow, 200);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    const started = Date.now();
    const r = await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.accepted).toEqual([ev.id]);
    await w.drain();
    const failed = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.turn_failed' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(failed.rows[0].payload).toEqual({ citizen_id: npc.id, ...errorFingerprint(new TurnDeadlineError(200)) });
  });

  it('erro transitório (40P01): o evento fica gravado e pendente; o worker tenta de novo e decide uma vez', async () => {
    const rules = new RuleBasedIntentParser();
    let calls = 0;
    const flaky: IntentParser = {
      name: 'rules',
      parse: async (input) => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('deadlock'), { code: '40P01' });
        return rules.parse(input);
      },
    };
    const { reg, worker: w } = serviceWith(flaky);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    expect((await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev])).accepted).toEqual([ev.id]);
    await w.drain();
    expect(calls).toBe(2);
    expect(await decisionOf(ev.id)).toMatchObject([{ outcome: 'accept' }]);
    expect(await replies(npc)).toHaveLength(1);
    const failed = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'agent.turn_failed' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(failed.rowCount).toBe(0);
  });

  it('a ingestão não roda o turno: na transação do evento não há decisão nem resposta; depois do COMMIT o worker decide', async () => {
    const { reg, worker: w } = serviceWith(new RuleBasedIntentParser());
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: HOME_ALL_DAY });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    const seen: number[] = [];
    reg.on('phone.message.inbound', 'conta', async (_e, ctx) => {
      const { rows } = await ctx.client.query(
        `SELECT (SELECT count(*) FROM agent_decisions WHERE inbound_event_id = $1)
              + (SELECT count(*) FROM bridge_commands WHERE payload->>'from_number' = $2) AS n`,
        [ev.id, npc.phone],
      );
      seen.push(Number(rows[0].n));
    });
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    expect(seen).toEqual([0]);
    await w.drain();
    expect(await decisionOf(ev.id)).toHaveLength(1);
    expect(await replies(npc)).toHaveLength(1);
  });
});

describe('(e) memória shared_location', () => {
  it('busca na posição compartilhada ("me pega aqui") grava o fato shared_location com fonte told_by:<jogador>; reentrega não duplica', async () => {
    const boss = await newPlayer(); // player.loaded recente com coords
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'me pega aqui');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept' });
    const fact = await db.pool.query(
      `SELECT kind, subject_ref, predicate, source, caused_by, content FROM memories
        WHERE citizen_id = $1 AND predicate = 'shared_location'`,
      [npc.id],
    );
    expect(fact.rows).toHaveLength(1);
    expect(fact.rows[0]).toMatchObject({
      kind: 'fact',
      subject_ref: `citizen:${boss.id}`,
      source: `told_by:${boss.id}`,
      caused_by: `decision:${d.id}`,
    });
    await agent.processInbound(ev.id);
    const again = await db.pool.query(`SELECT count(*)::int AS n FROM memories WHERE citizen_id = $1 AND predicate = 'shared_location'`, [npc.id]);
    expect(again.rows[0].n).toBe(1);
  });

  it('busca num lugar nomeado não grava shared_location', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    await send(inbound(npc, boss, 'vem me buscar na prefeitura'));
    const fact = await db.pool.query(`SELECT 1 FROM memories WHERE citizen_id = $1 AND predicate = 'shared_location'`, [npc.id]);
    expect(fact.rowCount).toBe(0);
  });
});

describe('NPC rebaixado (agregado) fora da camada ativa (ADR 0006 §8, revisão do #44)', () => {
  it('sai da agenda da ponte; mensagem para ele é recusada com R04, sem turno, decisão nem tarefa', async () => {
    const npc = await newNpc({ employers: [] });
    const player = await newPlayer();
    expect((await listNpcNumbers(db.pool)).map((n) => n.citizen_id)).toContain(npc.id);
    await withTransaction(db.pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: `agg:${npc.id}`, type: 'demotion', caused_by: 'admin:teste', virtual_time: new Date() });
      const cell = await ensureCell(c, { region_code: 'los_santos', age_band: '25_34', sex: 'm', income_band: 'none', work_status: 'unemployed' });
      await moveCitizen(c, ev!, npc.id, 'los_santos', -1);
      await moveCell(c, ev!, cell, 1);
      await c.query(`UPDATE citizens SET population_tier = 'aggregated', aggregated_in_cohort = $2 WHERE id = $1`, [npc.id, cell]);
    });
    expect((await listNpcNumbers(db.pool)).map((n) => n.citizen_id)).not.toContain(npc.id);

    const ev = inbound(npc, player, 'vem me buscar no aeroporto, urgente');
    await send(ev);
    await send(ev); // reentrega: nada duplicado
    expect(await agent.processInbound(ev.id)).toEqual({ status: 'duplicate' });
    expect(await decisionOf(ev.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
    const cmds = await commandsOf(npc);
    expect(cmds).toEqual([
      expect.objectContaining({ type: 'phone.send_message', payload: expect.objectContaining({ text: AGGREGATED_REPLY, to_citizenid: player.citizenid }) }),
    ]);
    const ignored = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(ignored.rows).toEqual([{ payload: expect.objectContaining({ reason: 'npc_aggregated', decline: 'R04_NPC_UNAVAILABLE', citizen_id: npc.id }) }]);
  });
});

describe('NPC preso (ADR 0009 §6.4, etapa 2)', () => {
  it('mensagem para quem está sob custódia (ou sendo conduzido) é ignorada: sem turno, sem decisão, sem tarefa e sem resposta', async () => {
    const npc = await newNpc({ employers: [] });
    const player = await newPlayer();
    const officer = await insertNpc(db.pool, { first_name: 'Policial', last_name: 'Teste' });
    await db.pool.query(
      `INSERT INTO occupations (citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
       VALUES ($1, 'Policial militar', 'self_employed', 300000, '2000-01-01', 'seed:teste')`,
      [officer],
    );
    const vt = (await db.pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
    await withTransaction(db.pool, async (c) => {
      const inc = await recordIncident(c, {
        key: `incident:${randomUUID()}`,
        crime: 'theft',
        perpetrator_citizen_id: npc.id,
        coords: { x: 0, y: 0, z: 30 },
        at: vt,
        caused_by: 'test:incident',
      });
      await recordPerception(c, {
        key: `perception:${randomUUID()}`,
        incident_id: inc.id,
        observer_citizen_id: officer,
        channel: 'witnessed',
        identified_citizen_id: npc.id,
        confidence: 95,
        at: vt,
        caused_by: 'test:perception',
      });
      const o = await orderArrest(c, { key: randomUUID(), target_citizen_id: npc.id, at: vt, caused_by: 'test:arrest_order' });
      const attempt = (await c.query<{ id: string }>('SELECT id FROM capture_attempts WHERE operation_id = $1', [o.operation_id])).rows[0]!.id;
      expect(
        await recordArrest(c, { operation_id: o.operation_id!, attempt_id: attempt, mode: 'abstract', at: vt, now: vt, from: null, caused_by: 'test:arrest' }),
      ).toBe(true);
    });

    const ev = inbound(npc, player, 'vem me buscar no aeroporto');
    await send(ev);
    await send(ev); // reentrega: nada duplicado
    expect(await decisionOf(ev.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
    expect((await commandsOf(npc)).filter((c) => c.type === 'phone.send_message')).toEqual([]);
    const ignored = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(ignored.rows).toEqual([{ payload: { citizen_id: npc.id, reason: 'recipient_in_custody' } }]);
  });
});

describe('worker de turno (ADR 0004 §4.1/§4.5, PER-04)', () => {
  /** Parser por regras que conta as chamadas (prova de "sem reparsear"). */
  function countingRules() {
    const rules = new RuleBasedIntentParser();
    const parser: IntentParser & { calls: number } = {
      name: 'rules',
      calls: 0,
      parse: async (input) => {
        parser.calls++;
        return rules.parse(input);
      },
    };
    return parser;
  }

  it('reinício no meio do turno (antes da decisão): a fila se reconstrói de world_events e o novo worker decide e responde uma vez', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await record([ev]); // gravado; o motor "caiu" antes do turno
    expect(await decisionOf(ev.id)).toEqual([]);

    // Motor novo: outro serviço e outro worker, nada em memória; start() varre a fila.
    const parser = countingRules();
    const { worker: restarted } = serviceWith(parser);
    expect(await restarted.pendingCounts()).toMatchObject({ inbound: expect.any(Number) });
    await restarted.start();
    await restarted.drain();
    await restarted.stop();
    expect(parser.calls).toBe(1);
    expect(await decisionOf(ev.id)).toMatchObject([{ outcome: 'accept', replied_at: expect.any(Date) }]);
    expect(await tasksOf(npc)).toHaveLength(1);
    expect(await replies(npc)).toHaveLength(1);
  });

  it('reinício no meio do turno (entre a decisão e a resposta): a decisão sem resposta é recomposta da decisão gravada, sem reparsear', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await record([ev]);
    // 1ª transação feita; o motor cai antes da 2ª (resposta).
    const decided = await agent.decide(ev.id);
    expect(decided).toMatchObject({ status: 'decided', outcome: 'accept' });
    expect(await decisionOf(ev.id)).toMatchObject([{ replied_at: null }]);
    expect(await replies(npc)).toEqual([]);
    const pending = await worker.pendingCounts();
    expect(pending.replies).toBeGreaterThanOrEqual(1);

    const parser = countingRules();
    const { worker: restarted } = serviceWith(parser);
    await restarted.start();
    await restarted.drain();
    await restarted.stop();
    expect(parser.calls).toBe(0); // sem reparsear
    expect(await decisionOf(ev.id)).toMatchObject([{ id: decided.decision_id, replied_at: expect.any(Date) }]);
    const sent = await replies(npc);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      idempotency_key: `decision:${decided.decision_id}:reply`,
      caused_by: `decision:${decided.decision_id}`,
      payload: { to_citizenid: boss.citizenid },
    });
    // Determinístico: o texto é exatamente o recomposto da decisão GRAVADA (variante pela semente
    // decision_id), não depende de qual variante do template saiu.
    const stored = await db.pool.query<{ decision: Decision; reply_target: { requester_label: string; npc_name: string } }>(
      'SELECT decision, reply_target FROM agent_decisions WHERE id = $1',
      [decided.decision_id],
    );
    const { decision, reply_target: t } = stored.rows[0]!;
    expect(decision.outcome).toBe('accept');
    expect(sent[0]!.payload.text).toBe(
      selectReply(decision, { decision_id: decided.decision_id!, requester_label: t.requester_label, npc_name: t.npc_name }).text,
    );
    expect(String(sent[0]!.payload.text)).toMatch(ACCEPT_RE);
    expect(await tasksOf(npc)).toHaveLength(1);
  });

  it('ACCEPT_RE cobre as variantes com acento', () => {
    for (const t of ['Já tô indo', 'Tô saindo agora', 'to indo', 'Chego em 5 min', 'Vou te buscar', 'Já estou a caminho', 'ja estou a caminho']) {
      expect(t).toMatch(ACCEPT_RE);
    }
  });

  it('resposta não duplicada: dois workers, reprocesso direto e reentrega disputando a mesma decisão → 1 phone.send_message', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await record([ev]);
    const decided = await agent.decide(ev.id); // decisão sem resposta
    const a = serviceWith(countingRules());
    const b = serviceWith(countingRules());
    const results = await Promise.all([
      a.worker.drain(),
      b.worker.drain(),
      a.svc.deliverReply(decided.decision_id!),
      b.svc.processInbound(ev.id),
      agent.deliverReply(decided.decision_id!),
    ]);
    // Só uma das entregas diretas pode ter enfileirado (as demais viram no-op).
    expect(results.slice(2).filter((r) => r === true).length).toBeLessThanOrEqual(1);
    expect(await agent.deliverReply(decided.decision_id!)).toBe(false);
    expect(await agent.processInbound(ev.id)).toMatchObject({ status: 'duplicate', decision_id: decided.decision_id });
    expect(await decisionOf(ev.id)).toHaveLength(1);
    const sent = await replies(npc);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.idempotency_key).toBe(`decision:${decided.decision_id}:reply`);
  });

  it('ordem por cidadão: a 2ª mensagem do mesmo NPC espera a 1ª (mesmo com o parse da 1ª lento); outro NPC não espera', async () => {
    const rules = new RuleBasedIntentParser();
    const slowFirst: IntentParser = {
      name: 'rules',
      parse: async (input) => {
        if (input.context.message.text.includes('prefeitura')) await new Promise((r) => setTimeout(r, 400));
        return rules.parse(input);
      },
    };
    const { reg, worker: w } = serviceWith(slowFirst);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const other = await newNpc({ employers: [boss.id] });
    const first = inbound(npc, boss, 'vem me buscar na prefeitura');
    const second = inbound(npc, boss, 'me pega no hospital');
    const elsewhere = inbound(other, boss, 'me pega no hospital');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [first, second, elsewhere]);
    await w.drain();

    const [d1] = await decisionOf(first.id);
    const [d2] = await decisionOf(second.id);
    const [d3] = await decisionOf(elsewhere.id);
    // Na ordem de chegada: a 1ª aceita e a 2ª (mesmo solicitante) só recebe o status da corrida em andamento, sem tarefa nova (reply_only).
    expect(d1).toMatchObject({ outcome: 'accept' });
    expect(d2).toMatchObject({ outcome: 'reply_only', reasons: ['R05_MOVEMENT_TASK_ACTIVE'] });
    expect(d1.created_at.getTime()).toBeLessThanOrEqual(d2.created_at.getTime());
    // O outro NPC roda em paralelo: decide antes da 1ª (que está presa no parse lento).
    expect(d3).toMatchObject({ outcome: 'accept' });
    expect(d3.created_at.getTime()).toBeLessThan(d1.created_at.getTime());
    // As respostas saem na mesma ordem das mensagens.
    const sent = await replies(npc);
    expect(sent.map((c) => c.idempotency_key)).toEqual([`decision:${d1.id}:reply`, `decision:${d2.id}:reply`]);
  });

  it('ordem por cidadão entre instâncias: com a mensagem anterior pendente, a posterior é adiada (deferred), sem decisão', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const first = inbound(npc, boss, 'vem me buscar na prefeitura');
    const second = inbound(npc, boss, 'me pega no hospital');
    await record([first, second]);
    expect(await agent.processInbound(second.id)).toEqual({ status: 'deferred' });
    expect(await decisionOf(second.id)).toEqual([]);
    expect(await agent.processInbound(first.id)).toMatchObject({ status: 'decided', outcome: 'accept' });
    expect(await agent.processInbound(second.id)).toMatchObject({ status: 'decided', outcome: 'reply_only' });
  });

  it('recusa sem tarefa pelo worker: decline com zero tarefas e zero comandos físicos; só a resposta, causada pela decisão', async () => {
    const stranger = await newPlayer();
    const npc = await newNpc();
    const ev = inbound(npc, stranger, 'vem me buscar na prefeitura, urgente');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'decline', replied_at: expect.any(Date) });
    expect(await tasksOf(npc)).toEqual([]);
    const cmds = await commandsOf(npc);
    expect(cmds.filter((c) => PHYSICAL.includes(c.type))).toEqual([]);
    expect(cmds).toEqual([expect.objectContaining({ type: 'phone.send_message', caused_by: `decision:${d.id}` })]);
    expect(String(cmds[0]!.payload.text)).not.toMatch(ACCEPT_RE);
  });

  it('erro não transitório no preparo (contexto) vira agent.turn_failed com resposta neutra e não trava a fila do NPC', async () => {
    const base = new BasicContextAssembler();
    let calls = 0;
    const flaky: ContextAssembler = {
      assemble: async (client, input) => {
        calls++;
        if (calls === 1) throw new Error('contexto quebrado');
        return base.assemble(client, input);
      },
    };
    const { reg, worker: w } = serviceWith(new RuleBasedIntentParser(), 12_000, flaky);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const first = inbound(npc, boss, 'vem me buscar na prefeitura');
    const second = inbound(npc, boss, 'me pega no hospital');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [first, second]);
    await w.drain();
    expect(await decisionOf(first.id)).toEqual([]);
    const failed = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.turn_failed' AND caused_by = $1`, [`event:${first.id}`]);
    expect(failed.rows[0].payload).toEqual({ citizen_id: npc.id, ...errorFingerprint(new Error('contexto quebrado')) });
    // A mensagem seguinte do mesmo NPC é processada (a fila não travou).
    expect(await decisionOf(second.id)).toMatchObject([{ outcome: 'accept', replied_at: expect.any(Date) }]);
    const sent = await replies(npc);
    expect(sent.map((c) => c.payload.text)).toEqual([TURN_FAILED_REPLY, expect.any(String)]);
    expect(sent[0]).toMatchObject({ idempotency_key: `event:${first.id}:turn_failed`, caused_by: `event:${first.id}` });
  });

  it('destinatário com formatação ("555-1234") é normalizado na decisão e a resposta vai para 5551234', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura', randomUUID(), '(555) 12-34');
    await send(ev);
    expect(await decisionOf(ev.id)).toMatchObject([{ outcome: 'accept', replied_at: expect.any(Date) }]);
    const sent = await replies(npc);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({ to_number: '5551234', to_citizenid: boss.citizenid });
  });

  it('remetente sem endereço de resposta válido: agent.inbound_ignored (reply_target_invalid), sem decisão, tarefa nem comando', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const parser = countingRules();
    const { reg, worker: w } = serviceWith(parser);
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura', randomUUID(), 'abc');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    expect(parser.calls).toBe(0); // recusado antes do parse
    expect(await decisionOf(ev.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
    expect(await commandsOf(npc)).toEqual([]);
    const ig = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(ig.rows).toEqual([{ payload: { citizen_id: npc.id, reason: 'reply_target_invalid' } }]);
  });

  it('erro permanente ao enfileirar a resposta: agent.reply_failed, replied_at preenchido, sem repetir para sempre', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await record([ev]);
    const decided = await agent.decide(ev.id);
    expect(decided).toMatchObject({ status: 'decided' });
    // Corrompe o destinatário gravado (o outbox recusa o payload: erro permanente).
    await db.pool.query(`UPDATE agent_decisions SET reply_target = jsonb_set(reply_target, '{to_number}', '"abc"') WHERE id = $1`, [
      decided.decision_id,
    ]);
    const { worker: w } = serviceWith(countingRules());
    await w.drain(); // termina: a decisão sai da fila de respostas (drain com fila presa estouraria)
    expect(await decisionOf(ev.id)).toMatchObject([{ replied_at: expect.any(Date) }]);
    expect(await replies(npc)).toEqual([]);
    const rf = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.reply_failed' AND caused_by = $1`, [
      `decision:${decided.decision_id}`,
    ]);
    expect(rf.rows).toHaveLength(1);
    expect(rf.rows[0].payload).toMatchObject({ decision_id: decided.decision_id, citizen_id: npc.id, error_code: expect.any(String) });
    expect(await agent.deliverReply(decided.decision_id!)).toBe(false); // idempotente
  });

  it('falha de rede/conexão (sem SQLSTATE) ao enfileirar a resposta é transitória: sem reply_failed; o worker repete e a resposta sai', async () => {
    expect(isTransientError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isTransientError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isPermanentReplyError(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isPermanentReplyError(new InvalidCommandError('payload inválido'))).toBe(true);
    expect(isPermanentReplyError(Object.assign(new Error('x'), { name: 'ZodError' }))).toBe(true);

    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await record([ev]);
    const decided = await agent.decide(ev.id);
    // Conexão cai no meio da 2ª transação (as duas primeiras tentativas).
    const errors = [new Error('Connection terminated unexpectedly'), Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })];
    const flakyClock: Pick<VirtualClock, 'peek' | 'stamp'> = {
      peek: (c) => clock.peek(c),
      stamp: async (c) => {
        const e = errors.shift();
        if (e) throw e;
        return clock.stamp(c);
      },
    };
    const svc = new AgentService({ pool: db.pool, clock: flakyClock, engine: new TaskEngine({ clock, logger }), logger });
    await expect(svc.deliverReply(decided.decision_id!)).rejects.toThrow(/Connection terminated/);
    expect(await decisionOf(ev.id)).toMatchObject([{ replied_at: null }]);
    const w = new AgentTurnWorker({ pool: db.pool, agent: svc, logger }, { pollMs: 60_000, concurrency: 4, backoffMs: 20 });
    ownWorkers.push(w);
    await w.drain();
    expect(errors).toEqual([]); // as duas falhas aconteceram
    const sent = await replies(npc);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.idempotency_key).toBe(`decision:${decided.decision_id}:reply`);
    expect(await decisionOf(ev.id)).toMatchObject([{ replied_at: expect.any(Date) }]);
    const rf = await db.pool.query(`SELECT 1 FROM world_events WHERE type = 'agent.reply_failed' AND caused_by = $1`, [`decision:${decided.decision_id}`]);
    expect(rf.rowCount).toBe(0);
  });

  it('corrida da varredura de velhas com o turno: evento com o lock do turno não é marcado inbound_stale; o turno que grava ganha', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const busy = inbound(npc, boss, 'vem me buscar na prefeitura');
    const idle = inbound(npc, boss, 'me pega no hospital');
    await record([busy, idle]);
    await db.pool.query(`UPDATE world_events SET received_at = now() - interval '2 hours' WHERE id = ANY($1::uuid[])`, [[busy.id, idle.id]]);
    const markers = async (id: string) =>
      (
        await db.pool.query<{ type: string; reason: string | null }>(
          `SELECT type, payload->>'reason' AS reason FROM world_events
            WHERE type IN ('agent.inbound_ignored', 'agent.turn_failed') AND caused_by = $1 ORDER BY ingest_seq`,
          [`event:${id}`],
        )
      ).rows;
    const { worker: w } = serviceWith(countingRules());

    // Um "turno" segura o lock do evento numa transação (como a decisão em andamento).
    const turn = await db.pool.connect();
    try {
      await turn.query('BEGIN');
      await turn.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INBOUND_LOCK_CLASS, busy.id]);
      await w.sweepStale(); // não espera o lock: pula o evento ocupado e marca o outro
      expect(await markers(busy.id)).toEqual([]);
      expect(await markers(idle.id)).toEqual([{ type: 'agent.inbound_ignored', reason: 'inbound_stale' }]);
      // O turno grava o seu desfecho e confirma.
      await turn.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, caused_by)
         VALUES (gen_random_uuid(), 'agent.turn_failed', jsonb_build_object('citizen_id', $1::text), now(), $2)`,
        [npc.id, `event:${busy.id}`],
      );
      await turn.query('COMMIT');
    } finally {
      turn.release();
    }
    await w.sweepStale();
    // Só o desfecho do turno: a varredura não marcou o evento por cima.
    expect(await markers(busy.id)).toEqual([{ type: 'agent.turn_failed', reason: null }]);
  });

  it('mensagem velha demais na fila não é respondida: start() a marca agent.inbound_ignored (inbound_stale)', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await record([ev]);
    await db.pool.query(`UPDATE world_events SET received_at = now() - interval '2 hours' WHERE id = $1`, [ev.id]);
    const { worker: w } = serviceWith(countingRules());
    await w.start();
    await w.drain();
    await w.stop();
    expect(await decisionOf(ev.id)).toEqual([]);
    expect(await commandsOf(npc)).toEqual([]);
    const ig = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(ig.rows).toEqual([{ payload: { reason: 'inbound_stale' } }]);
  });
});

describe('LLM no turno (desligado por padrão; sempre sob o teto)', () => {
  const MODEL = 'modelo-ficticio-de-teste';
  const PRICES = { inputPerMTokUsd: 0, outputPerMTokUsd: 0, cacheReadPerMTokUsd: 0 };

  function wire(kind: WireIntent['kind'], place: string): LlmTurnWire {
    const intent: WireIntent = {
      kind,
      confirm_answer: 'none',
      place: { kind: 'named', text: place },
      then_place: { kind: 'none', text: null },
      contact_relation: 'none',
      contact_name: null,
      contact_number: null,
      gist: null,
      decline_reason: 'none',
      negotiate_topic: 'none',
      amount_cents: null,
      delay_minutes: null,
      quit_initiated_by: 'none',
      urgency: 'normal',
      trigger: 'now',
      trigger_minutes: null,
      trigger_at: null,
      missing: [],
      evidence: null,
    };
    return { intents: [intent], confidence: 0.95 };
  }

  function fakeClient() {
    const parse = vi.fn(async () => ({
      id: 'msg_fake',
      type: 'message',
      role: 'assistant',
      content: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 600, output_tokens: 80, cache_read_input_tokens: null, cache_creation_input_tokens: null },
      parsed_output: { ok: true, value: wire('PICKUP_PLAYER', 'prefeitura') },
    }));
    return { client: { messages: { parse } } as unknown as LlmMessagesClient, parse };
  }

  const budgetOf = (monthlyTokens: number) => new InMemoryAiBudget({ tokensPerNpcPerDay: 0, monthlyTokens, monthlyMicroUsd: 0, prices: PRICES });

  async function turnWith(parser: IntentParser) {
    const { reg, worker: w } = serviceWith(parser);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    const [d] = await decisionOf(ev.id);
    return { d, npc };
  }

  it.each([
    ['env vazio (padrão)', {}],
    ['LW_LLM_ENABLED=false com modelo e teto', { LW_LLM_ENABLED: 'false', LW_LLM_MODEL: MODEL, LW_AI_MONTHLY_TOKENS: '1000000' }],
    ['LW_LLM_ENABLED=true sem teto global efetivo', { LW_LLM_ENABLED: 'true', LW_LLM_MODEL: MODEL }],
    ['LW_LLM_ENABLED=true sem modelo', { LW_LLM_ENABLED: 'true', LW_AI_MONTHLY_TOKENS: '1000000' }],
  ])('LLM desligado (%s) não chama o adaptador: o turno usa as regras', async (_n, env) => {
    const { client, parse } = fakeClient();
    const parser = createIntentParser({ env, client, budget: budgetOf(1_000_000) });
    expect(parser.name).toBe('rules');
    const { d } = await turnWith(parser);
    expect(d).toMatchObject({ parser: 'rules', outcome: 'accept', fallback_reason: null });
    expect(parse).not.toHaveBeenCalled();
  });

  it('LW_LLM_ENABLED=true com modelo e teto: o AgentService aceita o adaptador e o turno usa o LLM sob o orçamento', async () => {
    const { client, parse } = fakeClient();
    const budget = budgetOf(1_000_000);
    const parser = createIntentParser({ env: { LW_LLM_ENABLED: 'true', LW_LLM_MODEL: MODEL, LW_AI_MONTHLY_TOKENS: '1000000' }, client, budget });
    expect(parser.name).toBe('llm');
    const { d } = await turnWith(parser);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(d).toMatchObject({ parser: 'llm', outcome: 'accept', fallback_reason: null });
    expect([...budget.records.values()]).toEqual([expect.objectContaining({ status: 'committed', reservation: expect.objectContaining({ purpose: 'intent' }) })]);
  });

  it('teto esgotado: o adaptador não é chamado e o turno recai nas regras (budget_exhausted)', async () => {
    const { client, parse } = fakeClient();
    const parser = createIntentParser({ env: { LW_LLM_ENABLED: 'true', LW_LLM_MODEL: MODEL, LW_AI_MONTHLY_TOKENS: '10' }, client, budget: budgetOf(10) });
    expect(parser.name).toBe('llm');
    const { d } = await turnWith(parser);
    expect(parse).not.toHaveBeenCalled();
    expect(d).toMatchObject({ parser: 'rules', outcome: 'accept', fallback_reason: 'budget_exhausted' });
  });

  it('motivo do fallback distinguido: prazo do turno → timeout; saída fora do schema → schema_invalid; outro erro → api_error', async () => {
    const zodLike = Object.assign(new Error('bad'), { name: 'ZodError' });
    const cases: [string, IntentParser['parse'], number][] = [
      ['timeout', (input) => new Promise((_, reject) => input.signal?.addEventListener('abort', () => reject(new Error('aborted')))), 200],
      ['schema_invalid', async () => Promise.reject(zodLike), 12_000],
      ['api_error', async () => Promise.reject(new Error('boom')), 12_000],
    ];
    for (const [reason, parse, ms] of cases) {
      const { reg, worker: w } = serviceWith({ name: 'llm', parse }, ms);
      const boss = await newPlayer();
      const npc = await newNpc({ employers: [boss.id] });
      const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
      await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
      await w.drain();
      expect(await decisionOf(ev.id)).toMatchObject([{ parser: 'rules', outcome: 'accept', fallback_reason: reason }]);
    }
  });
});

describe('prazo do turno × pior caso do LLM', () => {
  it('com o LLM ligado, o prazo fica acima de LW_LLM_TIMEOUT_MS × (1 + LW_LLM_MAX_RETRIES); desligado, fica o configurado', () => {
    const on = { LW_LLM_ENABLED: 'true', LW_LLM_MODEL: 'modelo-ficticio-de-teste', LW_AI_MONTHLY_TOKENS: '1000' };
    expect(llmWorstCaseMs(on)).toBe(16_000); // padrões: 8000 × (1 + 1)
    expect(effectiveTurnTimeoutMs(20_000, on)).toEqual({ ms: 20_000 });
    expect(effectiveTurnTimeoutMs(12_000, on)).toMatchObject({ ms: 16_000 + TURN_DEADLINE_MARGIN_MS, raisedFrom: 12_000 });
    expect(effectiveTurnTimeoutMs(12_000, { ...on, LW_LLM_TIMEOUT_MS: '5000', LW_LLM_MAX_RETRIES: '3' }).ms).toBeGreaterThan(20_000);
    expect(effectiveTurnTimeoutMs(12_000, {})).toEqual({ ms: 12_000 });
  });
});

describe('esperas de backoff não vazam para o teste seguinte (PR #65)', () => {
  it('o drain que esvazia a fila cancela o kick de backoff pendente: outro worker não decide o evento do parse lento', async () => {
    const rules = new RuleBasedIntentParser();
    let calls = 0;
    const flaky: IntentParser = {
      name: 'rules',
      parse: async (input) => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('deadlock'), { code: '40P01' });
        return rules.parse(input);
      },
    };
    const A = serviceWith(flaky);
    const boss0 = await newPlayer();
    const npc0 = await newNpc({ employers: [boss0.id] });
    await ingestEvents({ pool: db.pool, registry: A.reg, logger, clock }, [inbound(npc0, boss0, 'vem me buscar na prefeitura')]);
    await A.worker.drain();
    // O erro transitório agendou um kick de backoff (250 ms) no worker A. Sem cancelá-lo no fim do
    // drain, ele acordava A durante o parse lento abaixo, e A decidia o evento com o parser normal.
    const slow: IntentParser = {
      name: 'rules',
      parse: (input) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('nunca')), 10_000);
          input.signal?.addEventListener('abort', () => clearTimeout(t));
        }),
    };
    const { reg, worker: w } = serviceWith(slow, 400);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    const failed = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.turn_failed' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(failed.rows[0].payload).toEqual({ citizen_id: npc.id, ...errorFingerprint(new TurnDeadlineError(400)) });
  });
});

describe('canal presencial (extensão conversa-presencial)', () => {
  const say = async (npc: Npc) => {
    const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM bridge_commands WHERE type = 'npc.say' AND payload->>'npc_citizen_id' = $1 ORDER BY seq`,
      [npc.id],
    );
    return rows;
  };

  it('presencial: a resposta sai como npc.say (texto + tom), nunca como SMS', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'Carlos, vem me buscar na prefeitura');
    (ev.payload as Record<string, unknown>).channel = 'presencial';
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'accept' });
    expect(await replies(npc)).toEqual([]);
    const s = await say(npc);
    expect(s).toHaveLength(1);
    expect(s[0]!.payload).toMatchObject({ npc_citizen_id: npc.id, to_citizenid: boss.citizenid, tone: 'concordar' });
    expect(String(s[0]!.payload.text)).toMatch(ACCEPT_RE);
    // As tarefas e os comandos físicos são os mesmos do SMS.
    expect(await tasksOf(npc)).toMatchObject([{ type: 'PICKUP_PLAYER', status: 'en_route' }]);
  });

  it('presencial: conversa fiada de saudação sai com tom "saudacao"', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'oi Carlos, tudo bem?');
    (ev.payload as Record<string, unknown>).channel = 'presencial';
    await send(ev);
    const s = await say(npc);
    expect(s).toHaveLength(1);
    expect(s[0]!.payload).toMatchObject({ tone: 'saudacao' });
  });

  it('presencial: recusa (sem contrato, R02) vira npc.say com tom "recusar"', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ status: 'alive' });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    (ev.payload as Record<string, unknown>).channel = 'presencial';
    await send(ev);
    expect(await replies(npc)).toEqual([]);
    const s = await say(npc);
    expect(s).toHaveLength(1);
    expect(s[0]!.payload.tone).toBe('recusar');
  });

  it('sem a capacidade talk: a resposta a uma mensagem presencial volta pelo SMS normal (I2)', async () => {
    const { reg, worker: w } = serviceWith(new RuleBasedIntentParser(), 12_000, undefined, undefined, false);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'oi Carlos, tudo bem?');
    (ev.payload as Record<string, unknown>).channel = 'presencial';
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    expect(await say(npc)).toEqual([]);
    expect((await replies(npc)).length).toBe(1);
  });

  it('com a capacidade talk: a mesma mensagem presencial sai como npc.say e não como SMS (I2)', async () => {
    const { reg, worker: w } = serviceWith(new RuleBasedIntentParser(), 12_000, undefined, undefined, true);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'oi Carlos, tudo bem?');
    (ev.payload as Record<string, unknown>).channel = 'presencial';
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    await w.drain();
    expect((await say(npc)).length).toBe(1);
    expect(await replies(npc)).toEqual([]);
  });

  it('a legenda sai sem códigos de formatação do GTA nem tags, também com o nome do jogador (I1)', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'oi Carlos ~r~~h~VOCÊ FOI BANIDO~n~~n~ <font size=99>tudo bem?');
    (ev.payload as Record<string, unknown>).channel = 'presencial';
    await send(ev);
    const s = await say(npc);
    expect(s).toHaveLength(1);
    expect(String(s[0]!.payload.text)).not.toMatch(/[~<>]/);
  });

  describe('com o passageiro a bordo (M4)', () => {
    /** Busca presencial, entra no carro e pede a corrida; devolve a tarefa de corrida em andamento. */
    async function ride(boss: { id: string; citizenid: string }, npc: Npc, validator?: ValidatorConfig, driveText = 'me leva pra prefeitura') {
      const svc = serviceWith(new RuleBasedIntentParser(), 12_000, undefined, validator);
      const talk = async (text: string) => {
        const ev = inbound(npc, boss, text);
        (ev.payload as Record<string, unknown>).channel = 'presencial';
        await ingestEvents({ pool: db.pool, registry: svc.reg, logger, clock }, [ev]);
        await svc.worker.drain();
        return ev;
      };
      await talk('Carlos, vem me buscar na prefeitura');
      const [pickup] = await tasksOf(npc);
      const driveEv = await talk(driveText);
      // O passageiro entra no carro: o snapshot do NPC lê a ocupação do último evento de estado da entidade
      // (gravado direto: sem ticks neste arquivo, a entidade física não é materializada).
      await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'npc.entity.state', $2::jsonb, now())`, [
        randomUUID(),
        JSON.stringify({ citizen_id: npc.id, task_id: pickup!.id, state: 'player_entered_vehicle', coords: { x: 1, y: 2, z: 3 }, heading: 0, citizenid: boss.citizenid }),
      ]);
      const { readNpcSnapshot } = await import('../src/agent/snapshot.js');
      const snap = await withTransaction(db.pool, async (c) => (await readNpcSnapshot(c, npc.id, new Date(clock.nowMs()), { defaultReservationWageCents: 15000 })).snapshot);
      expect(snap.aboard).toMatchObject({ requester_citizen_id: boss.id });
      return { talk, svc, driveEv };
    }
    const openRide = async (npc: Npc) => (await tasksOf(npc)).filter((t) => !['completed', 'failed', 'cancelled'].includes(t.status));

    it('"para aqui" cancela a corrida e a resposta sai como npc.say, sem SMS', async () => {
      const boss = await newPlayer();
      const npc = await newNpc({ employers: [boss.id] });
      const { talk } = await ride(boss, npc);
      expect((await openRide(npc)).length).toBeGreaterThan(0);
      const before = (await say(npc)).length;
      const ev = await talk('para aqui');
      const [d] = await decisionOf(ev.id);
      expect(d).toMatchObject({ outcome: 'accept' });
      expect(await openRide(npc)).toHaveLength(0);
      expect((await say(npc)).length).toBe(before + 1);
      expect(await replies(npc)).toEqual([]);
    });

    it('"cancela" também para a corrida pelo canal presencial', async () => {
      const boss = await newPlayer();
      const npc = await newNpc({ employers: [boss.id] });
      const { talk } = await ride(boss, npc);
      const ev = await talk('cancela');
      expect((await decisionOf(ev.id))[0]).toMatchObject({ outcome: 'accept' });
      expect(await openRide(npc)).toHaveLength(0);
      expect(await replies(npc)).toEqual([]);
    });

    it('STATUS ("cadê você?") responde em npc.say com a situação, sem SMS', async () => {
      const boss = await newPlayer();
      const npc = await newNpc({ employers: [boss.id] });
      const { talk } = await ride(boss, npc);
      const before = (await say(npc)).length;
      const ev = await talk('onde você está?');
      expect((await decisionOf(ev.id))[0]).toMatchObject({ outcome: 'reply_only' });
      expect((await say(npc)).length).toBe(before + 1);
      expect(await replies(npc)).toEqual([]);
    });

    it('apressar ("é urgente") com a capacidade rush grava a pressa de fato (decisão e tarefas) e responde em npc.say', async () => {
      const boss = await newPlayer();
      const npc = await newNpc({ employers: [boss.id] });
      const { svc, driveEv } = await ride(boss, npc, { ...DEFAULT_VALIDATOR_CONFIG, rushEnabled: true, rushMaxPerDay: 3 }, 'é urgente, me leva pra prefeitura');
      void svc;
      const d = await db.pool.query("SELECT outcome, decision->>'rush_request' AS rush FROM agent_decisions WHERE inbound_event_id = $1", [driveEv.id]);
      expect(d.rows[0]).toMatchObject({ outcome: 'accept', rush: 'granted' });
      const rushed = await db.pool.query("SELECT type FROM tasks WHERE assignee_citizen_id = $1 AND params->>'rush' = 'true'", [npc.id]);
      expect(rushed.rowCount).toBeGreaterThan(0);
      expect((await say(npc)).length).toBeGreaterThanOrEqual(2);
      expect(await replies(npc)).toEqual([]);
    });
  });

  it('SMS (sem canal) continua igual: phone.send_message e nenhum npc.say', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'oi Carlos');
    await send(ev);
    expect((await replies(npc)).length).toBe(1);
    expect(await say(npc)).toEqual([]);
  });
});
