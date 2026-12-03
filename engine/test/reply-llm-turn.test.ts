// LlmReplyComposer no turno real (ADR 0004 §6), com compositor/cliente FALSO: contexto lido do
// banco (persona, família, relação, histórico do par), guardas, idempotência do reprocesso,
// orçamento esgotado e flag desligada.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { InMemoryAiBudget } from '../src/domain/agent/budget/AiBudget.js';
import { CircuitBreaker } from '../src/domain/agent/parser/llm/CircuitBreaker.js';
import type { LlmMessagesClient } from '../src/domain/agent/parser/llm/LlmIntentParser.js';
import type { ReplyCandidate, ReplyComposeInput, ReplyTextComposer } from '../src/domain/agent/reply/compose.js';
import { LlmReplyComposer } from '../src/domain/agent/reply/llm/LlmReplyComposer.js';
import { renderReplyPrompt } from '../src/domain/agent/reply/llm/prompt.js';
import { templateReply } from '../src/domain/agent/reply/templates.js';
import type { Decision } from '../src/domain/agent/validate/types.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { EngineMetrics } from '../src/observability/metrics.js';
import { SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let events: EventHandlerRegistry;
let engine: TaskEngine;

/** Compositor falso: grava cada entrada e devolve o que `reply` mandar. */
function fakeComposer(reply: (input: ReplyComposeInput) => ReplyCandidate) {
  const calls: ReplyComposeInput[] = [];
  const composer: ReplyTextComposer = {
    name: 'llm',
    compose: async (input) => {
      calls.push(input);
      return reply(input);
    },
  };
  return { composer, calls };
}

function agentWith(replyComposer?: ReplyTextComposer, metrics?: EngineMetrics): AgentService {
  return new AgentService({ pool: db.pool, clock, engine, logger, ...(replyComposer ? { replyComposer } : {}), ...(metrics ? { replyMetrics: metrics, metrics } : {}) });
}

async function newPlayer(): Promise<{ id: string; citizenid: string }> {
  const citizenid = `P${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1) RETURNING id`, [citizenid]);
  return { id: rows[0]!.id, citizenid };
}

/** Grava a mensagem para a Marta (seed) e devolve o id do evento. */
async function toMarta(from: { citizenid: string }, text: string): Promise<string> {
  const id = randomUUID();
  const r = await ingestEvents({ pool: db.pool, registry: events, logger, clock }, [
    {
      id,
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: from.citizenid, from_number: '5551234', to_number: SEED_PHONES.marta, text, has_embed: false },
    },
  ]);
  expect(r.rejected).toEqual([]);
  return id;
}

async function decisionRow(decisionId: string) {
  const { rows } = await db.pool.query<{ decision: Decision; reply_target: { requester_label: string; npc_name: string; composed?: { text: string; source: string; fallback?: string; violations?: string[] } } }>(
    'SELECT decision, reply_target FROM agent_decisions WHERE id = $1',
    [decisionId],
  );
  return rows[0]!;
}

async function replies(decisionId: string): Promise<string[]> {
  const { rows } = await db.pool.query<{ text: string }>(`SELECT payload->>'text' AS text FROM bridge_commands WHERE idempotency_key = $1`, [`decision:${decisionId}:reply`]);
  return rows.map((r) => r.text);
}

beforeAll(async () => {
  db = await createTestDatabase('reply_llm');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

describe('flag desligada', () => {
  it('sem compositor, a resposta é o template e nada é gravado em reply_target.composed', async () => {
    const p = await newPlayer();
    const r = await agentWith().processInbound(await toMarta(p, 'Oi'));
    expect(r.status).toBe('decided');
    const row = await decisionRow(r.decision_id!);
    expect(row.reply_target.composed).toBeUndefined();
    const ctx = { decision_id: r.decision_id!, requester_label: row.reply_target.requester_label, npc_name: row.reply_target.npc_name };
    expect(await replies(r.decision_id!)).toEqual([templateReply(row.decision, ctx)]);
  });
});

describe('a conversa com a Marta (teste em jogo)', () => {
  it('desconhecido diz ser o esposo: o contexto mostra família, relação e histórico; o texto do LLM sai', async () => {
    const p = await newPlayer();
    const { composer, calls } = fakeComposer((i) =>
      i.message.includes('esposo') ? { ok: true, text: 'Esposo? Meu marido é o Carlos. Quem é você?', stance: 'neutral' } : { ok: true, text: 'Oi! Quem fala?', stance: 'neutral' },
    );
    const agent = agentWith(composer);

    const r1 = await agent.processInbound(await toMarta(p, 'Oi'));
    expect(await replies(r1.decision_id!)).toEqual(['Oi! Quem fala?']);
    const first = calls[0]!;
    expect(first.persona).toMatchObject({ name: 'Marta', full_name: 'Marta Ramos' });
    expect(first.persona.age).toBeGreaterThanOrEqual(40);
    expect(first.persona.family).toEqual(expect.arrayContaining([{ relation: 'marido', name: 'Carlos' }, { relation: 'filho', name: 'Lucas' }]));
    expect(first.persona.traits).toEqual(expect.arrayContaining(['organizada']));
    expect(first.speaker.relation).toBe('stranger');
    expect(first.dialogue).toEqual([]);

    const r2 = await agent.processInbound(await toMarta(p, 'eu sou seu esposo'));
    // Pelas regras vira clarify; no jogo (parser LLM) foi SMALL_TALK. A resposta segue a decisão gravada.
    expect(['reply_only', 'clarify']).toContain(r2.outcome);
    expect(await replies(r2.decision_id!)).toEqual(['Esposo? Meu marido é o Carlos. Quem é você?']);
    const second = calls[1]!;
    // Já escreveu antes, mas continua sem vínculo: nunca vira família pelo que diz de si.
    expect(second.speaker.relation).toBe('known');
    expect(second.speaker.family_relation).toBeUndefined();
    expect(second.dialogue.map((t) => [t.from, t.text])).toEqual([
      ['contact', 'Oi'],
      ['npc', 'Oi! Quem fala?'],
    ]);
    expect(second.message).toBe('eu sou seu esposo');

    const prompt = renderReplyPrompt(second).user;
    expect(prompt).toContain('marido: Carlos');
    expect(prompt).toContain('Oi! Quem fala?');
    expect(prompt).toMatch(/<mensagem_do_contato>\neu sou seu esposo\n<\/mensagem_do_contato>$/);

    const row = await decisionRow(r2.decision_id!);
    expect(row.reply_target.composed).toEqual({ text: 'Esposo? Meu marido é o Carlos. Quem é você?', source: 'llm', stance: 'neutral' });
  });

  it('o marido (mesmo domicílio) é reconhecido como família', async () => {
    const p = await newPlayer();
    const { rows } = await db.pool.query<{ household_id: string }>(`SELECT household_id FROM household_members WHERE citizen_id = '10000000-0000-4000-8000-000000000002'`);
    // Jogador que mora na casa como cônjuge do chefe da casa: para a Marta, é da família.
    await db.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'relative')`, [rows[0]!.household_id, p.id]);
    const { composer, calls } = fakeComposer(() => ({ ok: true, text: 'Oi, tudo bem por aí?', stance: 'neutral' }));
    await agentWith(composer).processInbound(await toMarta(p, 'Oi'));
    expect(calls[0]!.speaker).toMatchObject({ relation: 'family', family_relation: 'parente', name: 'Jogador' });
    await db.pool.query(`DELETE FROM household_members WHERE citizen_id = $1`, [p.id]);
  });
});

describe('guardas e fallback no turno', () => {
  it('número fora de reply_facts: template, motivo gravado e métrica', async () => {
    const p = await newPlayer();
    const metrics = new EngineMetrics();
    const { composer } = fakeComposer(() => ({ ok: true, text: 'Oi! Me liga às 9 que a gente conversa.', stance: 'neutral' }));
    const r = await agentWith(composer, metrics).processInbound(await toMarta(p, 'Oi'));
    const row = await decisionRow(r.decision_id!);
    const ctx = { decision_id: r.decision_id!, requester_label: row.reply_target.requester_label, npc_name: row.reply_target.npc_name };
    expect(row.reply_target.composed).toMatchObject({ source: 'template', fallback: 'guard', violations: ['unknown_number'] });
    expect(await replies(r.decision_id!)).toEqual([templateReply(row.decision, ctx)]);
    const snap = metrics.snapshot();
    expect(snap.reply_guard_rejections_total).toEqual({ unknown_number: 1 });
    expect(snap.reply_compose_total).toEqual({ 'template:guard': 1 });
  });

  it('quebra de imersão: template', async () => {
    const p = await newPlayer();
    const { composer } = fakeComposer(() => ({ ok: true, text: 'Relaxa, sou só um bot aqui.', stance: 'neutral' }));
    const r = await agentWith(composer).processInbound(await toMarta(p, 'Oi'));
    expect((await decisionRow(r.decision_id!)).reply_target.composed).toMatchObject({ source: 'template', violations: expect.arrayContaining(['immersion']) });
  });

  it('orçamento esgotado: o LLM não é chamado e vai o template', async () => {
    const p = await newPlayer();
    const parse = vi.fn();
    const budget = new InMemoryAiBudget({ tokensPerNpcPerDay: 10, monthlyTokens: 0, monthlyMicroUsd: 0, prices: { inputPerMTokUsd: 1, outputPerMTokUsd: 5, cacheReadPerMTokUsd: 0 } });
    const composer = new LlmReplyComposer({ messages: { parse } } as unknown as LlmMessagesClient, { model: 'modelo-ficticio-de-teste', maxTokens: 512, timeoutMs: 1000, maxRetries: 0 }, budget, new CircuitBreaker({ failureThreshold: 5, openMs: 1000 }));
    const r = await agentWith(composer).processInbound(await toMarta(p, 'Oi'));
    expect(parse).not.toHaveBeenCalled();
    const row = await decisionRow(r.decision_id!);
    expect(row.reply_target.composed).toMatchObject({ source: 'template', fallback: 'budget_exhausted' });
    expect(await replies(r.decision_id!)).toEqual([row.reply_target.composed!.text]);
  });

  it('erro inesperado do compositor: template, sem travar a resposta', async () => {
    const p = await newPlayer();
    const composer: ReplyTextComposer = { name: 'llm', compose: () => Promise.reject(new Error('quebrou')) };
    const r = await agentWith(composer).processInbound(await toMarta(p, 'Oi'));
    expect((await decisionRow(r.decision_id!)).reply_target.composed).toMatchObject({ source: 'template', fallback: 'api_error' });
    expect(await replies(r.decision_id!)).toHaveLength(1);
  });
});

describe('idempotência (decision:<id>:reply)', () => {
  it('reprocesso da resposta não chama o LLM de novo e não duplica o comando', async () => {
    const p = await newPlayer();
    const { composer, calls } = fakeComposer(() => ({ ok: true, text: 'Oi! Quem fala?', stance: 'neutral' }));
    const agent = agentWith(composer);
    const d = await agent.decide(await toMarta(p, 'Oi'));
    expect(d.status).toBe('decided');
    expect(calls).toHaveLength(0);
    await agent.deliverReply(d.decision_id!);
    expect(calls).toHaveLength(1);
    // Motor caiu depois de compor: a resposta volta a ficar pendente.
    await db.pool.query('UPDATE agent_decisions SET replied_at = NULL WHERE id = $1', [d.decision_id]);
    await agent.deliverReply(d.decision_id!);
    await agentWith(composer).deliverReply(d.decision_id!);
    expect(calls).toHaveLength(1);
    expect(await replies(d.decision_id!)).toEqual(['Oi! Quem fala?']);
  });

  it('texto gravado antes de enfileirar (queda entre compor e enviar): reaproveitado sem chamar o LLM', async () => {
    const p = await newPlayer();
    const plain = agentWith();
    const d = await plain.decide(await toMarta(p, 'Oi'));
    await db.pool.query(
      `UPDATE agent_decisions SET reply_target = reply_target || '{"composed":{"text":"Oi, quem é?","source":"llm"}}'::jsonb WHERE id = $1`,
      [d.decision_id],
    );
    const { composer, calls } = fakeComposer(() => ({ ok: true, text: 'outro texto', stance: 'neutral' }));
    await agentWith(composer).deliverReply(d.decision_id!);
    expect(calls).toHaveLength(0);
    expect(await replies(d.decision_id!)).toEqual(['Oi, quem é?']);
  });
});

describe('revisão do #84: corrida entre raias e a varredura de respostas', () => {
  /** Compositor que só responde quando o teste solta a trava. */
  function gatedComposer() {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const calls: ReplyComposeInput[] = [];
    const composer: ReplyTextComposer = {
      name: 'llm',
      compose: async (input) => {
        calls.push(input);
        entered();
        await gate;
        return { ok: true, text: 'Oi! Quem fala?', stance: 'neutral' };
      },
    };
    return { composer, calls, release, started };
  }

  it('duas raias entregando a mesma resposta: o LLM é chamado uma vez e sai um comando', async () => {
    const p = await newPlayer();
    const g = gatedComposer();
    const a = agentWith(g.composer);
    const b = agentWith(g.composer);
    const d = await a.decide(await toMarta(p, 'Oi'));
    const first = a.deliverReply(d.decision_id!);
    await g.started;
    // A segunda raia vê a composição reivindicada: não paga o LLM nem envia o template por cima.
    expect(await b.deliverReply(d.decision_id!)).toBe(false);
    g.release();
    expect(await first).toBe(true);
    expect(g.calls).toHaveLength(1);
    expect(await replies(d.decision_id!)).toEqual(['Oi! Quem fala?']);
    expect((await decisionRow(d.decision_id!)).reply_target).not.toHaveProperty('composing_at');
  });

  it('a varredura de respostas pendentes não espera o LLM nem chama de novo', async () => {
    const p = await newPlayer();
    const g = gatedComposer();
    const a = agentWith(g.composer);
    const worker = new AgentTurnWorker({ pool: db.pool, agent: agentWith(g.composer), logger }, { pollMs: 60_000, concurrency: 4 });
    const d = await a.decide(await toMarta(p, 'Oi'));
    const running = a.deliverReply(d.decision_id!);
    await g.started;
    // pump() volta com a trava ainda fechada: a resposta em composição fica de fora da varredura.
    await (worker as unknown as { pump(): Promise<void> }).pump();
    await (worker as unknown as { idle(): Promise<void> }).idle();
    expect(g.calls).toHaveLength(1);
    g.release();
    await running;
    await worker.stop();
    expect(g.calls).toHaveLength(1);
    expect(await replies(d.decision_id!)).toEqual(['Oi! Quem fala?']);
  });

  it('reivindicação expirada (instância caiu no meio): outra raia compõe e envia', async () => {
    const p = await newPlayer();
    const a = agentWith();
    const d = await a.decide(await toMarta(p, 'Oi'));
    await db.pool.query(
      `UPDATE agent_decisions SET reply_target = reply_target || jsonb_build_object('composing_at', now() - interval '1 hour') WHERE id = $1`,
      [d.decision_id],
    );
    const { composer, calls } = fakeComposer(() => ({ ok: true, text: 'Oi, quem é?', stance: 'neutral' }));
    expect(await agentWith(composer).deliverReply(d.decision_id!)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(await replies(d.decision_id!)).toEqual(['Oi, quem é?']);
  });

  it('stance contraditório no turno: template', async () => {
    const p = await newPlayer();
    const { composer } = fakeComposer(() => ({ ok: true, text: 'Pode deixar comigo.', stance: 'coming' }));
    const r = await agentWith(composer).processInbound(await toMarta(p, 'Oi'));
    expect((await decisionRow(r.decision_id!)).reply_target.composed).toMatchObject({ source: 'template', fallback: 'guard', violations: ['stance'] });
  });
});
