// Aceite do caso real: a Paula Gomes (secretária estadual de Infraestrutura) recebe do governador
// "preciso que obstrua e negocie o que for preciso para parar com os projetos de redução de imposto".
// Antes: o parser só conhecia intenções de motorista e mensagem, anotava DECLINE not_my_job, a R12
// recusava e o compositor copiava "Agora não vai dar, governador. Foi mal.". Agora: POLITICAL_REQUEST
// obstruct, a regra do cargo encaminha (o governo não tem líder na Assembleia), o projeto é achado pelo
// tema (PL 2), o parser sabe o cargo dela, o compositor recebe o pedido e o motivo, e o template de
// reserva fala no registro do governo. Parser LLM com cliente FALSO (sem rede, sem chave).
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
import type { AgentContext, Decision, ReplyCandidate, ReplyComposeInput, ReplyTextComposer } from '../src/domain/agent/index.js';
import { InMemoryAiBudget } from '../src/domain/agent/budget/AiBudget.js';
import { CircuitBreaker } from '../src/domain/agent/parser/llm/CircuitBreaker.js';
import { LlmIntentParser, type LlmMessagesClient } from '../src/domain/agent/parser/llm/LlmIntentParser.js';
import { renderIntentPrompt } from '../src/domain/agent/parser/llm/prompt.js';
import type { LlmTurnWire, WireIntent } from '../src/domain/agent/parser/llm/wire.js';
import type { IntentParser } from '../src/domain/agent/parser/IntentParser.js';
import { RuleBasedIntentParser } from '../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import { renderReplyPrompt } from '../src/domain/agent/reply/llm/prompt.js';
import { bindPlayerGovernor, ensureAdvisorPhones, govOptions, seedGovernment } from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'SK10YLWN';
const PAULA_PHONE = '5550100204';
const PAULA_SMS = 'preciso que obstrua e negocie o que for preciso para parar com os projetos de redução de imposto';
const SLANG_RE = /foi mal|\bbeleza\b|\bvaleu\b|\btmj\b|\bmano\b/i;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let paulaId = '';

/** Wire que o LLM falso devolve (o que um modelo bem instruído anotaria no SMS da Paula). */
function wire(over: Partial<WireIntent>): LlmTurnWire {
  const intent: WireIntent = {
    kind: 'SMALL_TALK',
    confirm_answer: 'none',
    place: { kind: 'none', text: null },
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
    ...over,
  };
  return { intents: [intent], confidence: 0.9 };
}

let nextWire: LlmTurnWire = wire({});
const fakeClient = {
  messages: {
    parse: vi.fn(async () => ({
      id: 'msg_fake',
      type: 'message',
      role: 'assistant',
      content: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 600, output_tokens: 80, cache_read_input_tokens: null, cache_creation_input_tokens: null },
      parsed_output: nextWire,
    })),
  },
} as unknown as LlmMessagesClient;

const rules = new RuleBasedIntentParser({ gov: true });
const llm = new LlmIntentParser(
  fakeClient,
  { model: 'modelo-ficticio-de-teste', maxTokens: 512, timeoutMs: 1000, maxRetries: 0 },
  rules,
  new InMemoryAiBudget({ tokensPerNpcPerDay: 0, monthlyTokens: 0, monthlyMicroUsd: 0, prices: { inputPerMTokUsd: 1, outputPerMTokUsd: 5, cacheReadPerMTokUsd: 0.1 } }),
  new CircuitBreaker({ failureThreshold: 5, openMs: 300_000 }),
  undefined,
  true,
);
/** Guarda o contexto que o parser recebeu (o mesmo que vai para o prompt do LLM). */
const contexts: AgentContext[] = [];
const parser: IntentParser = {
  name: 'llm',
  parse: async (input) => {
    contexts.push(input.context);
    return llm.parse(input);
  },
};

/** Compositor falso: grava a entrada e devolve "sem verba" (vale o template de reserva). */
const composed: ReplyComposeInput[] = [];
const composer: ReplyTextComposer = {
  name: 'llm',
  compose: async (input): Promise<ReplyCandidate> => {
    composed.push(input);
    return { ok: false, reason: 'budget_exhausted' };
  },
};

async function online(citizenid: string): Promise<void> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid, name: 'Jogador Teste', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  expect(r.rejected).toEqual([]);
}

async function sms(text: string) {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id,
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: GOVERNOR, from_number: '5551234', to_number: PAULA_PHONE, text, has_embed: false },
    },
  ]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  return (
    await pool.query<{ id: string; outcome: string; reasons: string[]; citizen_id: string; decision: Decision; reply_target: { composed?: { text: string; source: string } } }>(
      'SELECT id, outcome, reasons, citizen_id, decision, reply_target FROM agent_decisions WHERE inbound_event_id = $1',
      [id],
    )
  ).rows[0]!;
}

beforeAll(async () => {
  db = await createTestDatabase('govpolitical');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await ensureAdvisorPhones(pool);
  // A secretária de Infraestrutura do caso real: Paula Gomes.
  paulaId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE phone_number = $1', [PAULA_PHONE])).rows[0]!.id;
  await pool.query(`UPDATE citizens SET first_name = 'Paula', last_name = 'Gomes', sex = 'f' WHERE id = $1`, [paulaId]);

  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  const outbox = new CommandOutbox({ pool, notifier, logger });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox, ticks: new TickRegistry() });
  const agent = new AgentService({
    pool,
    clock,
    engine,
    logger,
    parser,
    rulesParser: rules,
    replyComposer: composer,
    config: { civic: true, memoryTokens: 350 },
  });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  await online(GOVERNOR);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('caso Paula Gomes: pedido político à secretária de Infraestrutura', () => {
  it('não recusa: encaminha o pedido de obstruir o PL 2 à bancada da base, no registro do governo', async () => {
    contexts.length = 0;
    composed.length = 0;
    nextWire = wire({ kind: 'POLITICAL_REQUEST', political_action: 'obstruct', bill_number: null, bill_theme: 'redução de imposto' });
    const d = await sms(PAULA_SMS);
    expect(d.citizen_id).toBe(paulaId);

    // Parser: sabe o cargo dela e anota o pedido político (nunca DECLINE).
    const ctx = contexts.at(-1)!;
    expect(ctx.npc.role).toBe('secretária estadual de Infraestrutura');
    expect(renderIntentPrompt(ctx, { gov: true }).user).toContain('"cargo": "secretária estadual de Infraestrutura"');

    // Regra: encaminha, sem R12 e sem tarefa; o tema achou o PL 2 (fato público da Assembleia).
    expect(d.outcome).toBe('reply_only');
    expect(d.reasons).toEqual([]);
    expect(d.decision.primary_intent).toBe('POLITICAL_REQUEST');
    expect(d.decision.plan).toEqual([]);
    expect(d.decision.reply_facts).toMatchObject({
      register: 'governo',
      political: { action: 'obstruct', answer: 'forwarded', role: 'secretary', bill_number: 2, bill_title: 'Alívio no imposto de renda' },
    });
    const tasks = await pool.query('SELECT 1 FROM tasks WHERE assignee_citizen_id = $1', [paulaId]);
    expect(tasks.rowCount).toBe(0);

    // Compositor: recebe o pedido, a resposta da regra, o próximo passo, o cargo e o registro.
    const input = composed.at(-1)!;
    expect(input.decision.reply_facts.political?.answer).toBe('forwarded');
    expect(input.persona.role).toBe('secretária estadual de Infraestrutura');
    const prompt = renderReplyPrompt(input).user;
    expect(prompt).toContain('obstruir o PL 2');
    expect(prompt).toContain('bancada da base');
    expect(prompt).toContain('"registro": "governo"');
    expect(input.template).not.toMatch(SLANG_RE);

    // Resposta de reserva (o LLM falso não escreveu): explica e encaminha, sem "foi mal".
    const text = d.reply_target.composed?.text ?? '';
    expect(text).toContain('PL 2');
    expect(text).toContain('bancada da base');
    expect(text).not.toMatch(SLANG_RE);
  });

  it('a memória do pedido fica em palavras e volta no contexto da próxima conversa', async () => {
    const mem = await pool.query<{ content: string }>(`SELECT content FROM memories WHERE citizen_id = $1 AND content LIKE '%bancada%'`, [paulaId]);
    expect(mem.rows[0]?.content).toContain('obstruir o PL 2');
    expect(mem.rows[0]?.content).not.toMatch(/R\d\d_|not_my_job|reply_only/);

    contexts.length = 0;
    composed.length = 0;
    nextWire = wire({ kind: 'SMALL_TALK' });
    await sms('e aí, conseguiu falar com a bancada?');
    const ctx = contexts.at(-1)!;
    expect(ctx.memories.some((m) => m.text.includes('obstruir o PL 2'))).toBe(true);
    // O compositor também lembra (sem a própria conversa desta decisão).
    const input = composed.at(-1)!;
    expect(input.memories?.some((m) => m.includes('obstruir o PL 2'))).toBe(true);
    expect(input.memories?.some((m) => m.includes('conseguiu falar com a bancada'))).toBe(false);
  });

  it('o mesmo pedido anotado pelas regras (LLM fora) também encaminha', async () => {
    const turn = rules.parseText(PAULA_SMS, { now: PLAY_VT.toISOString() });
    expect(turn.intents[0]).toMatchObject({ kind: 'POLITICAL_REQUEST', action: 'obstruct' });
    expect(turn.intents.some((i) => i.kind === 'DECLINE')).toBe(false);
  });
});
