// Aceite do caso real: a Paula Gomes (secretária estadual de Infraestrutura) recebe do governador
// "preciso que obstrua e negocie o que for preciso para parar com os projetos de redução de imposto".
// Antes: o parser só conhecia intenções de motorista e mensagem, anotava DECLINE not_my_job, a R12
// recusava e o compositor copiava "Agora não vai dar, governador. Foi mal.". Agora: POLITICAL_REQUEST
// obstruct, o projeto é achado pelo tema (PL 2), a regra monta as opções dela (cargo, relação com o
// governador, persona e o interesse da Infraestrutura no projeto), a IA (ou o escore da regra) escolhe,
// e a escolha mexe no mundo: compromisso dela, aviso aos deputados da base. O parser sabe o cargo dela,
// o compositor recebe o pedido, o interesse e a contrapartida, e o template fala no registro do governo.
// Parser LLM e IA que escolhe com clientes FALSOS (sem rede, sem chave).
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_CONTEXT, readMemorySnippets } from '../src/agent/ContextAssembler.js';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { resolveBills } from '../src/agent/IntentResolver.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import type {
  AgentContext,
  Decision,
  PoliticalChoice,
  PoliticalChoiceInput,
  PoliticalChooser,
  ReplyCandidate,
  ReplyComposeInput,
  ReplyTextComposer,
} from '../src/domain/agent/index.js';
import { InMemoryAiBudget } from '../src/domain/agent/budget/AiBudget.js';
import { CircuitBreaker } from '../src/domain/agent/parser/llm/CircuitBreaker.js';
import { LlmIntentParser, type LlmMessagesClient } from '../src/domain/agent/parser/llm/LlmIntentParser.js';
import { renderIntentPrompt } from '../src/domain/agent/parser/llm/prompt.js';
import type { LlmTurnWire, WireIntent } from '../src/domain/agent/parser/llm/wire.js';
import type { IntentParser } from '../src/domain/agent/parser/IntentParser.js';
import { RuleBasedIntentParser } from '../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import { renderReplyPrompt } from '../src/domain/agent/reply/llm/prompt.js';
import { bindPlayerGovernor, ensureAdvisorPhones, GovernmentPolitics, govOptions, seedGovernment } from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { latestFiscal } from '../src/domain/government/vote.js';
import { writeMemory } from '../src/domain/memory/index.js';
import { DEFAULT_VALIDATOR_CONFIG } from '../src/domain/agent/validate/types.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { setTemperamentOverride, writeEntry } from '../src/domain/relations/repository.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: process.env.TEST_LOG ?? 'silent' });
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
let governorId = '';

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

/** IA que escolhe, falsa: grava a entrada e devolve a escolha da vez (null = sem escolha, vale a regra). */
const chooserInputs: PoliticalChoiceInput[] = [];
let nextChoice: PoliticalChoice | null = null;
const chooser: PoliticalChooser = {
  choose: async (input) => {
    chooserInputs.push(input);
    return nextChoice;
  },
};

/** Muda como a Paula está com o governador (entrada no par Paula → governador; pontos, gravados em milésimos). */
async function relation(kind: string, d: { affection: number; trust: number; anger: number; grudge: number }): Promise<void> {
  await withTransaction(pool, (c) =>
    writeEntry(c, DEFAULT_REL_CONFIG, {
      subject: paulaId,
      object: governorId,
      kind,
      source: 'speech',
      idempotencyKey: `teste:${kind}:${randomUUID()}`,
      causedBy: `event:${randomUUID()}`,
      at: PLAY_VT,
      delta: () => ({ affection: d.affection * 1000, trust: d.trust * 1000, anger: d.anger * 1000, grudge: d.grudge * 1000 }),
    }),
  );
}

/**
 * Fixa o temperamento da Paula (override do seed, ADR 0010 §3.4). Sem isso, a persona sai do hash do
 * id dela, que a promoção sorteia por banco: cada banco de teste daria uma Paula diferente.
 */
type Traits = { temper: number; loyalty: number; warmth: number; grudge: number; trust_baseline: number };
const MEDIAN: Traits = { temper: 50, loyalty: 50, warmth: 50, grudge: 50, trust_baseline: 50 };
/** Pavio curto e pouco leal: com a relação ruim e o pedido contra a pasta, recusa. */
const HOTHEAD: Traits = { ...MEDIAN, temper: 100, loyalty: 0 };
/** Calma e leal: no mesmo caso, não fecha a porta; pede algo em troca. */
const STEADY: Traits = { ...MEDIAN, temper: 0, loyalty: 100 };
async function persona(t: Traits): Promise<void> {
  await withTransaction(pool, (c) => setTemperamentOverride(c, DEFAULT_REL_CONFIG, paulaId, t, `seed:teste-paula-${randomUUID()}`, PLAY_VT));
}

const obstructWire = () => wire({ kind: 'POLITICAL_REQUEST', political_action: 'obstruct', bill_number: null, bill_theme: 'redução de imposto', bill_plural: true });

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

async function sms(text: string, to = PAULA_PHONE) {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id,
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: GOVERNOR, from_number: '5551234', to_number: to, text, has_embed: false },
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
  // Persona fixa: o caso inteiro roda com a mesma Paula em qualquer banco.
  await persona(MEDIAN);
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
    politicalChooser: chooser,
    politics: new GovernmentPolitics(DEFAULT_REL_CONFIG, govOptions()),
    // O caso inteiro é uma conversa longa com a Paula: a taxa por minuto (R11) não é o assunto aqui.
    config: { civic: true, memoryTokens: 350, validator: { ...DEFAULT_VALIDATOR_CONFIG, maxTurnsPerMinute: 100 } },
  });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  await online(GOVERNOR);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  governorId = (await pool.query<{ id: string }>(`SELECT holder_citizen_id AS id FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.id;
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('caso Paula Gomes: pedido político à secretária de Infraestrutura', () => {
  it('pelo interesse da pasta, ela assume: compromete-se a articular a obstrução do PL 2, no registro do governo', async () => {
    contexts.length = 0;
    composed.length = 0;
    chooserInputs.length = 0;
    nextChoice = null;
    nextWire = obstructWire();
    const d = await sms(PAULA_SMS);
    expect(d.citizen_id).toBe(paulaId);

    // Parser: sabe o cargo dela e anota o pedido político (nunca DECLINE).
    const ctx = contexts.at(-1)!;
    expect(ctx.npc.role).toBe('secretária estadual de Infraestrutura');
    expect(renderIntentPrompt(ctx, { gov: true }).user).toContain('"cargo": "secretária estadual de Infraestrutura"');

    // A IA recebeu as opções válidas da regra (relação neutra, interesse da pasta a favor de obstruir).
    const asked = chooserInputs.at(-1)!;
    expect(asked.relation).toBe('neutra');
    expect(asked.interest).toBe('a redução de imposto tira receita da Infraestrutura');
    expect(asked.options.map((o) => o.id)).toEqual(expect.arrayContaining(['commit', 'forward', 'condition']));

    // Sem escolha da IA, o escore da regra: compromete-se (aceite sem tarefa, o PL 2 achado pelo tema).
    expect(d.outcome).toBe('accept');
    expect(d.reasons).toEqual([]);
    expect(d.decision.primary_intent).toBe('POLITICAL_REQUEST');
    expect(d.decision.plan).toEqual([]);
    expect(d.decision.reply_facts).toMatchObject({
      register: 'governo',
      political: {
        action: 'obstruct',
        answer: 'accepted',
        option: 'commit',
        chosen_by: 'regra',
        role: 'secretary',
        bill_number: 2,
        bill_title: 'Alívio no imposto de renda',
        interest_why: 'a redução de imposto tira receita da Infraestrutura',
      },
    });
    const tasks = await pool.query('SELECT 1 FROM tasks WHERE assignee_citizen_id = $1', [paulaId]);
    expect(tasks.rowCount).toBe(0);

    // Efeito no mundo: o compromisso dela e o aviso aos deputados da base.
    const promise = await pool.query<{ content: string }>(`SELECT content FROM memories WHERE citizen_id = $1 AND kind = 'commitment' AND caused_by = $2`, [
      paulaId,
      `decision:${d.id}`,
    ]);
    expect(promise.rows[0]?.content).toContain('prometi articular pessoalmente com a bancada da base');
    const told = await pool.query<{ citizen_id: string; content: string; subject_ref: string }>(
      `SELECT citizen_id, content, subject_ref FROM memories WHERE source = $1 AND caused_by = $2`,
      [`told_by:${paulaId}`, `decision:${d.id}`],
    );
    expect(told.rowCount).toBeGreaterThan(0);
    expect(told.rowCount).toBeLessThanOrEqual(5);
    for (const m of told.rows) {
      expect(m.content).toContain('o governador quer obstruir o PL 2');
      expect(m.subject_ref).toBe(`citizen:${governorId}`);
    }
    const deputies = await pool.query(
      `SELECT 1 FROM mandates m JOIN offices o ON o.code = m.office_code WHERE o.kind = 'deputy' AND m.status = 'active' AND m.holder_citizen_id = ANY($1::uuid[])`,
      [told.rows.map((r) => r.citizen_id)],
    );
    expect(deputies.rowCount).toBe(told.rowCount);

    // Compositor: recebe o pedido, a resposta da regra, o interesse, o próximo passo, o cargo e o registro.
    const input = composed.at(-1)!;
    expect(input.decision.reply_facts.political?.answer).toBe('accepted');
    expect(input.persona.role).toBe('secretária estadual de Infraestrutura');
    const prompt = renderReplyPrompt(input).user;
    expect(prompt).toContain('obstruir o PL 2');
    expect(prompt).toContain('bancada da base');
    expect(prompt).toContain('"interesse": "a redução de imposto tira receita da Infraestrutura"');
    expect(prompt).toContain('"registro": "governo"');
    expect(input.template).not.toMatch(SLANG_RE);

    // Resposta de reserva (o LLM falso não escreveu): compromete-se com a bancada, sem "foi mal".
    const text = d.reply_target.composed?.text ?? '';
    expect(text).toContain('PL 2');
    expect(text).toContain('bancada da base');
    expect(text).not.toMatch(SLANG_RE);
  });

  it('a memória do pedido fica em palavras e volta no contexto da próxima conversa', async () => {
    const mem = await pool.query<{ content: string }>(`SELECT content FROM memories WHERE citizen_id = $1 AND kind = 'episodic' AND content LIKE '%bancada%'`, [paulaId]);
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

  it('contra o interesse da pasta (aprovar a redução), com relação boa: ajuda só com mais verba para a Infraestrutura', async () => {
    await relation('teste_relacao_boa', { affection: 60, trust: 40, anger: 0, grudge: 0 });
    nextChoice = null;
    nextWire = wire({ kind: 'POLITICAL_REQUEST', political_action: 'support', bill_number: 2, bill_theme: null });
    const d = await sms('preciso que você ajude a aprovar o PL 2');
    expect(d.outcome).toBe('reply_only');
    expect(d.decision.reply_facts.political).toMatchObject({ answer: 'conditioned', option: 'condition', counterpart: 'mais verba para a Infraestrutura' });
    expect(d.reply_target.composed?.text).toContain('mais verba para a Infraestrutura');
    const promise = await pool.query<{ content: string }>(`SELECT content FROM memories WHERE citizen_id = $1 AND kind = 'commitment' AND caused_by = $2`, [
      paulaId,
      `decision:${d.id}`,
    ]);
    expect(promise.rows[0]?.content).toContain('desde que venha mais verba para a Infraestrutura');
  });

  it('a IA escolhe dentro das opções; uma escolha fora delas é ignorada e vale a regra', async () => {
    nextChoice = { option: 'forward', reason: 'quer ouvir a bancada antes de se expor' };
    nextWire = obstructWire();
    const ia = await sms(PAULA_SMS);
    expect(chooserInputs.at(-1)!.relation).toBe('boa');
    expect(ia.decision.reply_facts.political).toMatchObject({ answer: 'forwarded', chosen_by: 'ia', choice_reason: 'quer ouvir a bancada antes de se expor' });
    expect(ia.outcome).toBe('reply_only');

    nextChoice = { option: 'refuse' }; // relação boa e interesse a favor: recusar não está entre as opções
    expect(chooserInputs.at(-1)!.options.map((o) => o.id)).not.toContain('refuse');
    const fora = await sms(PAULA_SMS);
    expect(fora.decision.reply_facts.political).toMatchObject({ answer: 'accepted', chosen_by: 'regra' });
    nextChoice = null;
  });

  it('ofensa no mesmo pedido: com a relação boa, ela já não se compromete', async () => {
    chooserInputs.length = 0;
    nextChoice = null;
    nextWire = obstructWire();
    const d = await sms(`${PAULA_SMS}, sua incompetente idiota`);
    expect(chooserInputs.at(-1)!.relation).toBe('ruim');
    expect(d.decision.reply_facts.political?.option).not.toBe('commit');
    expect(d.outcome).not.toBe('accept');
  });

  it.each([
    ['pavio curto', HOTHEAD],
    ['calma e leal', STEADY],
  ] as const)('o mesmo pedido com a relação ruim (%s): pelo interesse da pasta ela entra, mas só com contrapartida (nunca de graça)', async (_name, traits) => {
    await relation('teste_relacao_ruim', { affection: -100, trust: -100, anger: 90, grudge: 60 });
    await persona(traits);
    try {
      chooserInputs.length = 0;
      nextWire = obstructWire();
      const d = await sms(PAULA_SMS);
      expect(chooserInputs.at(-1)!.relation).toBe('ruim');
      expect(chooserInputs.at(-1)!.options.map((o) => o.id)).toEqual(['condition', 'ask_return']);
      const pol = d.decision.reply_facts.political!;
      // Com o pedido a favor da pasta não há o que pedir em troca além da verba: condicionar vence
      // pelo escore em qualquer pavio (pedir algo em troca só empata no pavio máximo, e o empate é
      // de condicionar, que vem antes).
      expect(pol).toMatchObject({ answer: 'conditioned', option: 'condition', chosen_by: 'regra' });
      expect(pol.counterpart).toBe('mais verba para a Infraestrutura');
      expect(d.outcome).toBe('reply_only');
      expect(d.decision.plan).toEqual([]);
      expect(d.reply_target.composed?.text).not.toMatch(SLANG_RE);
    } finally {
      await persona(MEDIAN);
    }
  });

  it.each([
    ['pavio curto e pouco leal: recusa', HOTHEAD, 'refused'],
    ['calma e leal: pede algo em troca', STEADY, 'asked_return'],
  ] as const)('relação ruim e o pedido contra o interesse da pasta (aprovar a redução), %s; não se compromete nem avisa', async (_name, traits, answer) => {
    await persona(traits);
    try {
      chooserInputs.length = 0;
      nextWire = wire({ kind: 'POLITICAL_REQUEST', political_action: 'support', bill_number: 2, bill_theme: null });
      const d = await sms('preciso que você ajude a aprovar o PL 2');
      // A persona (pavio, lealdade) decide entre recusar e pedir algo em troca; condicionar e comprometer-se não existem.
      expect(chooserInputs.at(-1)!.relation).toBe('ruim');
      expect(chooserInputs.at(-1)!.options.map((o) => o.id)).toEqual(['ask_return', 'refuse']);
      expect(d.decision.reply_facts.political).toMatchObject({ answer, chosen_by: 'regra' });
      const promise = await pool.query(`SELECT 1 FROM memories WHERE citizen_id = $1 AND kind = 'commitment' AND caused_by = $2`, [paulaId, `decision:${d.id}`]);
      expect(promise.rowCount).toBe(0);
      const told = await pool.query(`SELECT 1 FROM memories WHERE source = $1 AND caused_by = $2`, [`told_by:${paulaId}`, `decision:${d.id}`]);
      expect(told.rowCount).toBe(0);
      expect(d.reply_target.composed?.text).not.toMatch(SLANG_RE);
    } finally {
      await persona(MEDIAN);
    }
  });

  it('suborno junto do pedido político não abre pergunta: o "sim" seguinte não confirma nada', async () => {
    nextWire = {
      ...obstructWire(),
      social_acts: [
        {
          act: 'offer_bribe',
          intensity: 2,
          object_kind: 'bribe',
          amount_cents: 1_000_000,
          bill_ref: null,
          vote_position: 'none',
          office: null,
          place: null,
          person: null,
          quid: 'none',
          deadline: 'none',
        },
      ],
    };
    const d = await sms('obstrua o PL 2 que te pago 10 mil');
    expect(d.decision.primary_intent).toBe('POLITICAL_REQUEST');
    expect(d.decision.reply_facts.social?.question).toBeUndefined();
    const acts = await pool.query<{ status: string; rejected_reason: string | null }>(
      `SELECT s.status, s.rejected_reason FROM social_acts s JOIN agent_decisions a ON a.inbound_event_id = s.inbound_event_id WHERE a.id = $1`,
      [d.id],
    );
    expect(acts.rows.length).toBeGreaterThan(0);
    expect(acts.rows.some((r) => r.status === 'awaiting_confirmation')).toBe(false);

    nextWire = wire({ kind: 'CONFIRM_OFFER', confirm_answer: 'yes' });
    const yes = await sms('sim');
    const confirmed = await pool.query(
      `SELECT 1 FROM social_acts s JOIN agent_decisions a ON a.inbound_event_id = s.inbound_event_id WHERE a.id = $1 AND s.confirms_act_id IS NOT NULL`,
      [yes.id],
    );
    expect(confirmed.rowCount).toBe(0);
  });

  it('deputado da base: o aviso da Paula chega a ele, e o voto prometido vira compromisso cobrado na votação', async () => {
    const dep = (
      await pool.query<{ id: string }>(
        `SELECT m.holder_citizen_id AS id FROM mandates m JOIN offices o ON o.code = m.office_code JOIN citizens c ON c.id = m.holder_citizen_id
          WHERE o.kind = 'deputy' AND m.status = 'active' AND c.kind = 'npc' AND c.status = 'alive' AND m.holder_citizen_id <> $1
            AND m.party_code = (SELECT party_code FROM mandates WHERE office_code = 'state.governor' AND status = 'active')
          ORDER BY m.holder_citizen_id LIMIT 1`,
        [paulaId],
      )
    ).rows[0]!.id;
    await pool.query(`UPDATE citizens SET phone_number = '5550109901' WHERE id = $1`, [dep]);
    // O PL 2 do seed já passou do prazo de votação neste instante do teste: reabre o prazo (a conta do voto vale).
    await pool.query(`UPDATE bills SET voting_deadline_virtual = $1 WHERE number = 2`, [new Date(PLAY_VT.getTime() + 3 * 86_400_000)]);
    // Dois projetos a mais com "imposto" no título: o PL 7 AUMENTA o imposto sobre consumo (o pedido de
    // "redução de imposto" nunca pode alcançá-lo) e o PL 9 reduz, mas com o prazo vencido (a conta do voto
    // não fecha: fica de fora, sem compromisso).
    const fiscal = await latestFiscal(pool);
    await pool.query(
      `INSERT INTO bills (number, author_ref, title, effects, status, voting_deadline_virtual, caused_by, created_virtual)
       VALUES (7, 'party:mercado', 'Aumento do imposto sobre consumo', $1, 'voting', $3, 'seed:teste_pl7', $4),
              (9, 'party:mercado', 'Menos imposto no consumo', $2, 'voting', $5, 'seed:teste_pl9', $4)`,
      [
        JSON.stringify([{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: fiscal.consumption_tax_bps + 500 }]),
        JSON.stringify([{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: Math.max(0, fiscal.consumption_tax_bps - 300) }]),
        new Date(PLAY_VT.getTime() + 3 * 86_400_000),
        PLAY_VT,
        new Date(PLAY_VT.getTime() - 86_400_000),
      ],
    );
    // O tema acha pela direção do efeito: os que reduzem alíquota (PL 2 e PL 9), nunca o aumento (PL 7).
    expect(await resolveBills(pool, { theme: 'redução de imposto', plural: true }, 'obstruct')).toMatchObject({ bills: [{ number: 2 }, { number: 9 }] });
    expect((await resolveBills(pool, { theme: 'aumento de imposto', plural: true }, 'obstruct')).bill?.number).toBe(7);
    contexts.length = 0;
    chooserInputs.length = 0;
    nextChoice = { option: 'commit', reason: 'o governo precisa da base unida' };
    nextWire = obstructWire();
    const d = await sms('preciso que o senhor obstrua os projetos de redução de imposto na votação', '5550109901');
    expect(d.citizen_id).toBe(dep);
    // O que a Paula contou (sobre o governador) aparece quando é o governador quem fala com ele.
    expect(contexts.at(-1)!.memories.some((m) => m.text.includes('avisou que o governador quer obstruir o PL 2'))).toBe(true);
    const pol = d.decision.reply_facts.political!;
    const offered = chooserInputs.at(-1)?.options.map((o) => o.id) ?? [];
    const votes = await pool.query<{ object: { position: string; bill_ref: string } }>(
      `SELECT object FROM commitments WHERE status = 'open' AND object->>'kind' = 'vote' AND debtor_ref = 'citizen:' || $1 AND creditor_ref = 'citizen:' || $2`,
      [dep, governorId],
    );
    // Deputado da base, com o PL em votação: a conta do voto (função S, com o pedido) fecha, então
    // comprometer-se é opção; a IA escolheu e o voto virou compromisso cobrado na votação.
    expect(offered).toEqual(expect.arrayContaining(['commit', 'condition']));
    expect(pol).toMatchObject({ answer: 'accepted', option: 'commit', chosen_by: 'ia' });
    expect(d.outcome).toBe('accept');
    expect(votes.rows.map((r) => r.object)).toEqual([expect.objectContaining({ bill_ref: '2', position: 'no' })]);
    // Plural: o PL 7 (aumento) nunca entrou; o PL 9 entrou pelo tema, mas a conta do voto não fecha e ele
    // fica de fora (sem compromisso, dito na resposta).
    expect(pol.more_bills).toBeUndefined();
    expect(pol.left_out_bills).toEqual([{ number: 9, title: 'Menos imposto no consumo' }]);
    expect(composed.at(-1)?.decision.reply_facts.political?.left_out_bills).toHaveLength(1);
    nextChoice = null;
  });

  it('o compromisso ligado a um projeto sai do contexto quando a votação fecha', async () => {
    await withTransaction(pool, (c) =>
      writeMemory(c, {
        citizen_id: paulaId,
        kind: 'commitment',
        content: 'Combinei com o governador segurar a bancada no PL 2 até a votação.',
        source: 'conversation:teste',
        importance: 7,
        subject_ref: `citizen:${governorId}`,
        predicate: 'commitment_bill_2',
        caused_by: `event:${randomUUID()}`,
        virtual_time: PLAY_VT.toISOString(),
      }),
    );
    const read = () =>
      withTransaction(pool, (c) =>
        readMemorySnippets(c, { npcId: paulaId, requesterId: governorId, message: 'e a bancada?', now: PLAY_VT.toISOString(), cfg: { ...DEFAULT_MEMORY_CONTEXT, maxTokens: 2000 } }),
      );
    expect((await read()).some((m) => m.text.includes('segurar a bancada no PL 2'))).toBe(true);
    await pool.query(`UPDATE bills SET status = 'rejected' WHERE number = 2`);
    expect((await read()).some((m) => m.text.includes('segurar a bancada no PL 2'))).toBe(false);
  });

  it('o mesmo pedido anotado pelas regras (LLM fora) também é pedido político', async () => {
    const turn = rules.parseText(PAULA_SMS, { now: PLAY_VT.toISOString() });
    expect(turn.intents[0]).toMatchObject({ kind: 'POLITICAL_REQUEST', action: 'obstruct', bill: { plural: true } });
    expect(turn.intents.some((i) => i.kind === 'DECLINE')).toBe(false);
  });
});
