// Contratar pelo celular, ponta a ponta no banco (ADR 0004 §4.6; F2-10): a conversa real do
// teste em jogo. A oferta que o NPC põe na mesa é gravada (job_offers / agent_offers, 0037), o
// snapshot do turno seguinte a carrega e o "sim" vira contrato em occupations (confirmJobOffer),
// na mesma transação da decisão e antes das tarefas do plano.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BasicContextAssembler } from '../src/agent/ContextAssembler.js';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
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

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let events: EventHandlerRegistry;
let agent: AgentService;
let worker: AgentTurnWorker;

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };

interface Npc {
  id: string;
  phone: string;
}

/** NPC motorista autônomo disponível para contratação (como o Carlos do seed). */
async function hireableNpc(): Promise<Npc> {
  const id = randomUUID();
  const phone = `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Contrato',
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
  await db.pool.query(
    `INSERT INTO occupations (citizen_id, title, employment_type, available_for_hire, salary_cents, pay_period, schedule, valid_from, caused_by)
     VALUES ($1, 'Motorista particular autônomo', 'self_employed', true, 0, 'daily', $2::jsonb, '2000-01-01', 'seed:teste')`,
    [id, JSON.stringify(WORK_ALL_DAY)],
  );
  return { id, phone };
}

async function newPlayer(): Promise<{ id: string; citizenid: string }> {
  const citizenid = `H${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1) RETURNING id`,
    [citizenid],
  );
  await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid, name: 'Jogador', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  return { id: rows[0]!.id, citizenid };
}

/** Manda a mensagem do jogador e processa o turno; devolve a decisão e o texto da resposta. */
async function say(npc: Npc, from: { citizenid: string }, text: string, id: string = randomUUID()) {
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    {
      id,
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: from.citizenid, from_number: '5551234', to_number: npc.phone, text, has_embed: false },
    },
  ]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  const { rows } = await db.pool.query<{ id: string; outcome: string; reasons: string[]; decision: Record<string, unknown> }>(
    'SELECT id, outcome, reasons, decision FROM agent_decisions WHERE inbound_event_id = $1',
    [id],
  );
  if (!rows[0]) {
    const m = await db.pool.query("SELECT type, payload FROM world_events WHERE caused_by = $1", [`event:${id}`]);
    throw new Error(`sem decisão para '${text}': ${JSON.stringify(m.rows)}`);
  }
  const d = rows[0];
  const reply = await db.pool.query<{ text: string }>(`SELECT payload->>'text' AS text FROM bridge_commands WHERE idempotency_key = $1`, [
    `decision:${d.id}:reply`,
  ]);
  return { id, decision: d, reply: reply.rows[0]?.text ?? '' };
}

async function contracts(npc: Npc, employer: string) {
  const { rows } = await db.pool.query<{ salary_cents: string; job_offer_id: string }>(
    `SELECT salary_cents, job_offer_id FROM occupations WHERE citizen_id = $1 AND employer_citizen_id = $2 AND valid_to IS NULL`,
    [npc.id, employer],
  );
  return rows.map((r) => ({ wage: Number(r.salary_cents), job_offer_id: r.job_offer_id }));
}

async function tasksOf(npc: Npc) {
  const { rows } = await db.pool.query<{ type: string; status: string }>(
    'SELECT type, status FROM tasks WHERE assignee_citizen_id = $1 ORDER BY created_at',
    [npc.id],
  );
  return rows;
}

beforeAll(async () => {
  db = await createTestDatabase('agent_hire');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
  agent = new AgentService({ pool: db.pool, clock, engine, logger });
  worker = new AgentTurnWorker({ pool: db.pool, agent, logger }, { pollMs: 60_000, concurrency: 2 });
  worker.register(events);
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('contratar pelo celular (conversa real do teste em jogo)', () => {
  it('"quer ser meu motorista" → proposta gravada → "fechado" → contratado pelo valor da proposta', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    const t1 = await say(npc, p, 'carlos, quer trabalhar de motorista para mim');
    expect(t1.decision).toMatchObject({ outcome: 'negotiate' });
    expect(t1.reply).toMatch(/R\$ 150,00 por dia/);
    const offers = await db.pool.query(`SELECT status, wage_cents::int AS wage FROM job_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(offers.rows).toEqual([{ status: 'pending', wage: 15_000 }]);

    const t2 = await say(npc, p, 'fechado');
    expect(t2.decision).toMatchObject({ outcome: 'accept', decision: { job_action: { kind: 'accept_job', wage_cents_per_day: 15_000 } } });
    expect(t2.reply).toMatch(/Pode contar comigo como motorista, por R\$ 150,00 por dia/);
    expect(await contracts(npc, p.id)).toMatchObject([{ wage: 15_000 }]);
    const after = await db.pool.query(`SELECT status FROM job_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(after.rows).toEqual([{ status: 'accepted' }]);

    // Já contratado: o vínculo vale para os pedidos seguintes (sem R02).
    const t3 = await say(npc, p, 'vem me buscar na prefeitura');
    expect(t3.decision.reasons).not.toContain('R02_NO_ACTIVE_CONTRACT');
    expect(t3.decision.outcome).toBe('accept');
  });

  it('proposta → "sim, vem me buscar na prefeitura" → contratado + PICKUP aceito no mesmo turno', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    const t2 = await say(npc, p, 'sim, vem me buscar na prefeitura');
    expect(t2.decision).toMatchObject({ outcome: 'accept', reasons: [] });
    expect(t2.decision.reasons).not.toContain('R02_NO_ACTIVE_CONTRACT');
    expect(await contracts(npc, p.id)).toHaveLength(1);
    expect(await tasksOf(npc)).toMatchObject([{ type: 'PICKUP_PLAYER' }]);
    expect(t2.reply).toMatch(/por R\$ 150,00 por dia\. Já tô indo pra/);
  });

  it('proposta → "te pago 200" → nova oferta de R$ 200 → "fechado" → contrato a R$ 200', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    const t2 = await say(npc, p, 'te pago 200');
    expect(t2.decision).toMatchObject({ outcome: 'negotiate' });
    expect(t2.reply).toMatch(/R\$ 200,00 por dia/);
    const offers = await db.pool.query(`SELECT status, wage_cents::int AS wage FROM job_offers WHERE npc_citizen_id = $1 ORDER BY created_at`, [npc.id]);
    expect(offers.rows).toEqual([
      { status: 'superseded', wage: 15_000 },
      { status: 'pending', wage: 20_000 },
    ]);
    await say(npc, p, 'fechado');
    expect(await contracts(npc, p.id)).toMatchObject([{ wage: 20_000 }]);
  });

  it('oferta vencida (tempo virtual) → "Essa proposta já expirou" e nenhum contrato', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    await db.pool.query(
      `UPDATE job_offers SET created_virtual = created_virtual - interval '2 hours', expires_at_virtual = created_virtual - interval '90 minutes'
        WHERE npc_citizen_id = $1`,
      [npc.id],
    );
    const t2 = await say(npc, p, 'fechado');
    expect(t2.decision.outcome).toBe('reply_only');
    expect(t2.reply).toMatch(/Essa proposta já expirou/);
    expect(await contracts(npc, p.id)).toEqual([]);
  });

  it('reprocessar o mesmo evento não duplica oferta nem contrato', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    const t1 = await say(npc, p, 'quer ser meu motorista');
    expect(await agent.processInbound(t1.id)).toMatchObject({ status: 'duplicate' });
    const t2 = await say(npc, p, 'fechado');
    expect(await agent.processInbound(t2.id)).toMatchObject({ status: 'duplicate', outcome: 'accept' });
    const offers = await db.pool.query(`SELECT count(*)::int AS n FROM job_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(offers.rows[0]).toEqual({ n: 1 });
    expect(await contracts(npc, p.id)).toHaveLength(1);
  });

  it('"não, tá caro" recusa a proposta: a oferta fica recusada e o "fechado" depois não contrata', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    const t2 = await say(npc, p, 'não, tá caro');
    expect(t2.decision.outcome).toBe('reply_only');
    const offers = await db.pool.query(`SELECT status FROM job_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(offers.rows).toEqual([{ status: 'declined' }]);
    const t3 = await say(npc, p, 'fechado');
    expect(t3.reply).toMatch(/Não tenho proposta pendente/);
    expect(await contracts(npc, p.id)).toEqual([]);
  });

  it('"sim, vem me buscar" com o contrato recusado na transação (NPC deixou de aceitar) → R14, nenhuma tarefa', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    await db.pool.query(`UPDATE occupations SET available_for_hire = false WHERE citizen_id = $1 AND employment_type = 'self_employed'`, [npc.id]);
    const t2 = await say(npc, p, 'sim, vem me buscar na prefeitura');
    expect(t2.decision).toMatchObject({ outcome: 'decline', reasons: ['R14_JOB_RULES'] });
    expect(await contracts(npc, p.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
    const cmds = await db.pool.query(`SELECT 1 FROM bridge_commands WHERE payload->>'citizen_id' = $1`, [npc.id]);
    expect(cmds.rowCount).toBe(0);
  });

  it('"sim, vem me buscar" com a oferta vencida pelo tick na transação → "já expirou", nenhuma tarefa', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    // O tick lento marcou a oferta como vencida (o Validator ainda a via viva pelo horário).
    await db.pool.query(
      `UPDATE job_offers SET status = 'expired', resolved_virtual = created_virtual, resolved_caused_by = 'tick:teste' WHERE npc_citizen_id = $1`,
      [npc.id],
    );
    const t2 = await say(npc, p, 'sim, vem me buscar na prefeitura');
    expect(t2.decision.outcome).toBe('reply_only');
    expect(t2.reply).toMatch(/Essa proposta já expirou/);
    expect(await contracts(npc, p.id)).toEqual([]);
    expect(await tasksOf(npc)).toEqual([]);
  });

  it('histórico do contexto: só as trocas do próprio jogador com o NPC (dois jogadores, mesmo NPC)', async () => {
    const npc = await hireableNpc();
    const a = await newPlayer();
    const b = await newPlayer();
    await say(npc, a, 'quer ser meu motorista');
    await say(npc, b, 'oi, tudo bem?');
    const now = (await clock.peek(db.pool)).toISOString();
    const client = await db.pool.connect();
    try {
      const ctxB = await new BasicContextAssembler().assemble(client, {
        npc_citizen_id: npc.id,
        requester_citizen_id: b.id,
        requester_label: 'amigo',
        message_text: 'e aí?',
        received_at: now,
        now_virtual: now,
        self_state: { activity: 'work', logical_place_label: '', on_shift: true, vehicle_ok: true },
      });
      const texts = ctxB.recent_dialogue.map((t) => t.text).join(' | ');
      expect(texts).toContain('oi, tudo bem?');
      expect(texts).not.toContain('motorista');
      expect(texts).not.toMatch(/R$/);
      expect(ctxB.pending_offer).toBeUndefined();
    } finally {
      client.release();
    }
  });

  it('hora extra/atraso (outros tipos) ficam em agent_offers e só a mais recente vale', async () => {
    const npc = await hireableNpc();
    const p = await newPlayer();
    await say(npc, p, 'quer ser meu motorista');
    // NEGOTIATE do jogador grava oferta de hora extra, que substitui a de emprego.
    await say(npc, p, 'quanto você cobra de hora extra?');
    const job = await db.pool.query(`SELECT status FROM job_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(job.rows).toEqual([{ status: 'superseded' }]);
    const ag = await db.pool.query(`SELECT kind, status FROM agent_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(ag.rows).toEqual([{ kind: 'overtime_fee', status: 'pending' }]);
    await say(npc, p, 'fechado');
    expect(await contracts(npc, p.id)).toEqual([]);
    const ag2 = await db.pool.query(`SELECT status FROM agent_offers WHERE npc_citizen_id = $1`, [npc.id]);
    expect(ag2.rows).toEqual([{ status: 'accepted' }]);
  });
});
