// Turno do agente ponta a ponta no banco (ADR 0004 §4 e §11): phone.message.inbound →
// InboundRouter → parser por regras → Validator → DecisionCommitter → TaskEngine.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService, AGGREGATED_REPLY, errorFingerprint, TURN_FAILED_REPLY } from '../src/agent/DecisionCommitter.js';
import { listNpcNumbers } from '../src/domain/citizens/repository.js';
import { ensureCell, moveCell, moveCitizen, openEvent } from '../src/domain/population/index.js';
import type { IntentParser } from '../src/domain/agent/index.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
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
const ACCEPT_RE = /\b(to indo|tô saindo|to saindo|chego em|vou (te )?buscar|já estou a caminho)\b/i;
let db: TestDatabase;
let wide: Pool;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let events: EventHandlerRegistry;
let agent: AgentService;

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };
const HOME_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'home', place_id: SEED_IDS.places.ramosHome }] };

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

function inbound(npc: Npc, from: { citizenid: string }, text: string, id: string = randomUUID()) {
  return {
    id,
    type: 'phone.message.inbound',
    occurred_at: new Date().toISOString(),
    payload: { from_citizenid: from.citizenid, from_number: '5551234', to_number: npc.phone, text, has_embed: false },
  };
}

async function send(ev: ReturnType<typeof inbound>, pool: Pool = db.pool) {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [ev]);
  expect(r.rejected).toEqual([]);
  return r;
}

async function decisionOf(eventId: string) {
  const { rows } = await db.pool.query('SELECT id, outcome, reasons FROM agent_decisions WHERE inbound_event_id = $1', [eventId]);
  return rows;
}

async function tasksOf(npc: Npc) {
  const { rows } = await db.pool.query('SELECT id, type, status FROM tasks WHERE assignee_citizen_id = $1 ORDER BY created_at', [npc.id]);
  return rows;
}

/** Comandos do NPC: os físicos (payload.citizen_id) e as mensagens dele (from_number). */
async function commandsOf(npc: Npc) {
  const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM bridge_commands
      WHERE payload->>'citizen_id' = $1 OR payload->>'from_number' = $2 ORDER BY seq`,
    [npc.id, npc.phone],
  );
  return rows;
}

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
  engine.register({ events, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
  agent = new AgentService({ clock, engine, logger });
  agent.register(events);
});

afterAll(async () => {
  await notifier?.close();
  await wide?.end();
  await db?.drop();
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

  it('CAU-01: fora do expediente → decline R03, 0 tarefas, só 1 phone.send_message sem aceite, memórias da mensagem e da recusa', async () => {
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: HOME_ALL_DAY });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await send(ev);
    const [d] = await decisionOf(ev.id);
    expect(d).toMatchObject({ outcome: 'decline', reasons: ['R03_OFF_SHIFT'] });
    expect(await tasksOf(npc)).toEqual([]);
    const cmds = await commandsOf(npc);
    expect(cmds.map((c) => c.type)).toEqual(['phone.send_message']);
    expect(String(cmds[0]!.payload.text)).not.toMatch(ACCEPT_RE);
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
    const again = await withTransaction(db.pool, (c) => agent.handleInbound(c, ev.id, ev.payload));
    expect(again).toMatchObject({ created: false, outcome: 'accept' });
    expect(await decisionOf(ev.id)).toHaveLength(1);
    expect(await tasksOf(npc)).toHaveLength(1);
    expect((await commandsOf(npc)).filter((c) => c.type === 'phone.send_message')).toHaveLength(1);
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
    const results = await Promise.all([send(e1, wide), send(e2, wide)]);
    expect(results.flatMap((r) => r.accepted).sort()).toEqual([e1.id, e2.id].sort());
    const outcomes = [...(await decisionOf(e1.id)), ...(await decisionOf(e2.id))].map((d) => d.outcome).sort();
    expect(outcomes).toEqual(['accept', 'decline']);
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

describe('turno que falha não trava a ponte (PLAN §5.6)', () => {
  function serviceWith(parser: IntentParser, timeoutMs = 12_000) {
    const engine = new TaskEngine({ clock, logger });
    const reg = new EventHandlerRegistry();
    const svc = new AgentService({ clock, engine, logger, parser, config: { turnTimeoutMs: timeoutMs } });
    svc.register(reg);
    return reg;
  }

  it('só aceita o parser por regras até existir o worker de turno', () => {
    const llm = { name: 'llm', parse: async () => ({}) } as unknown as IntentParser;
    expect(() => new AgentService({ clock, engine: new TaskEngine({ clock, logger }), logger, parser: llm })).toThrow(/worker de turno/);
  });

  it('erro de domínio no turno: evento aceito, agent.turn_failed, resposta neutra, sem decisão/tarefa/comando físico', async () => {
    const reg = serviceWith({ name: 'rules', parse: async () => Promise.reject(new Error('bug determinístico')) });
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    const next = { id: randomUUID(), type: 'player.dropped', occurred_at: new Date().toISOString(), payload: { citizenid: 'X', reason: 'q' } };
    const r = await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev, next]);
    expect(r).toEqual({ accepted: [ev.id, next.id], duplicates: [], rejected: [] }); // o lote não trava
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

  it('parse que estoura o teto de tempo vira turno falho (resposta neutra), não trava o lote', async () => {
    const slow: IntentParser = {
      name: 'rules',
      parse: (input) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('nunca')), 10_000);
          input.signal?.addEventListener('abort', () => clearTimeout(t));
        }),
    };
    const reg = serviceWith(slow, 200);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    const started = Date.now();
    const r = await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.accepted).toEqual([ev.id]);
    const failed = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.turn_failed' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(failed.rows[0].payload).toEqual({ citizen_id: npc.id, ...errorFingerprint(new Error('parse excedeu 200 ms')) });
  });

  it('erro transitório (40P01) sobe: a ingestão falha (503) e nada do evento fica', async () => {
    const reg = serviceWith({ name: 'rules', parse: async () => Promise.reject(Object.assign(new Error('deadlock'), { code: '40P01' })) });
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id] });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    await expect(ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev])).rejects.toThrow('deadlock');
    expect((await db.pool.query('SELECT 1 FROM world_events WHERE id = $1', [ev.id])).rowCount).toBe(0);
  });

  it('a resposta sai pelo enfileiramento adiado do evento (depois dos demais handlers)', async () => {
    const reg = new EventHandlerRegistry();
    const engine = new TaskEngine({ clock, logger });
    new AgentService({ clock, engine, logger }).register(reg);
    const boss = await newPlayer();
    const npc = await newNpc({ employers: [boss.id], schedule: HOME_ALL_DAY });
    const ev = inbound(npc, boss, 'vem me buscar na prefeitura');
    const replies: number[] = [];
    reg.on('phone.message.inbound', 'conta', async (_e, ctx) => {
      const { rows } = await ctx.client.query(
        `SELECT count(*)::int AS n FROM bridge_commands WHERE payload->>'from_number' = $1`,
        [npc.phone],
      );
      replies.push(rows[0].n);
    });
    await ingestEvents({ pool: db.pool, registry: reg, logger, clock }, [ev]);
    expect(replies).toEqual([0]); // ainda não inserida enquanto os handlers rodam
    expect((await commandsOf(npc)).filter((c) => c.type === 'phone.send_message')).toHaveLength(1);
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
    await withTransaction(db.pool, (c) => agent.handleInbound(c, ev.id, ev.payload));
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
    expect(await decisionOf(ev.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
    const cmds = await commandsOf(npc);
    expect(cmds).toEqual([{ type: 'phone.send_message', payload: expect.objectContaining({ text: AGGREGATED_REPLY, to_citizenid: player.citizenid }) }]);
    const ignored = await db.pool.query(`SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${ev.id}`]);
    expect(ignored.rows).toEqual([{ payload: expect.objectContaining({ reason: 'npc_aggregated', decline: 'R04_NPC_UNAVAILABLE', citizen_id: npc.id }) }]);
  });
});
