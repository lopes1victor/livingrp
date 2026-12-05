// Pedido político (POLITICAL_REQUEST), registro do governo e memórias no contexto: parser de regras,
// wire do LLM, regra do cargo, templates, ReplyGuard e prompt do compositor. Tudo puro (sem banco).
import { describe, expect, it } from 'vitest';
import type { Intent } from '../../src/domain/agent/intent.js';
import { selectMemories } from '../../src/domain/agent/perception/ContextAssembler.js';
import type { MemoryRecord } from '../../src/domain/agent/perception/types.js';
import { renderIntentPrompt } from '../../src/domain/agent/parser/llm/prompt.js';
import { wireToParsedTurn, type WireIntent } from '../../src/domain/agent/parser/llm/wire.js';
import { RuleBasedIntentParser } from '../../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import type { ReplyComposeInput } from '../../src/domain/agent/reply/compose.js';
import { renderReplyPrompt } from '../../src/domain/agent/reply/llm/prompt.js';
import { allowedNumbers, checkReply } from '../../src/domain/agent/reply/ReplyGuard.js';
import { allTemplateTexts, templateReply } from '../../src/domain/agent/reply/templates.js';
import { reasonWords } from '../../src/domain/agent/validate/reasons.js';
import type { CivicSelf, Decision, ResolvedBill } from '../../src/domain/agent/validate/types.js';
import { politicalVerdict, validate } from '../../src/domain/agent/validate/Validator.js';
import { CARLOS, CFG, makeContext, makeReq, makeSnap, NOW, PLAYER, resolved } from './fixtures.js';

const PAULA_SMS = 'preciso que obstrua e negocie o que for preciso para parar com os projetos de redução de imposto';
const PL2: ResolvedBill = { number: 2, title: 'Alívio no imposto de renda', status: 'voting' };
const SLANG_RE = /foi mal|\bbeleza\b|\bvaleu\b|\btmj\b|\bmano\b|\bt[oô] (?:no|de)\b/i;

const gov = new RuleBasedIntentParser({ gov: true });
const plain = new RuleBasedIntentParser();
const parse = (p: RuleBasedIntentParser, text: string) => p.parseText(text, { now: NOW });
const political = (text: string) => parse(gov, text).intents.find((i) => i.kind === 'POLITICAL_REQUEST') as Extract<Intent, { kind: 'POLITICAL_REQUEST' }> | undefined;

function decide(civic: CivicSelf | undefined, opts: { governor?: boolean; relation?: 'governor' | undefined; bill?: ResolvedBill | null; action?: string } = {}): Decision {
  const it = resolved(
    { kind: 'POLITICAL_REQUEST', action: opts.action ?? 'obstruct', bill: { theme: 'redução de imposto' } },
    opts.bill === undefined ? { bill: PL2 } : { bill: opts.bill },
  );
  const snap = makeSnap({ employer_citizen_id: null, ...(civic ? { civic } : {}) });
  const req = makeReq({
    has_active_contract: false,
    label: 'governador',
    ...(opts.governor === false ? { governor: false } : { governor: true }),
    ...(opts.relation ? { relation: opts.relation } : {}),
  });
  return validate([it], snap, req, { now: NOW }, CFG);
}

const ctx = { decision_id: 'dec-politico', requester_label: 'governador', npc_name: 'Paula' };

describe('parser de regras: pedido político (governo ligado)', () => {
  it('o SMS da Paula vira POLITICAL_REQUEST obstruct sobre a redução de imposto, nunca DECLINE', () => {
    const turn = parse(gov, PAULA_SMS);
    expect(turn.intents.some((i) => i.kind === 'DECLINE')).toBe(false);
    const p = political(PAULA_SMS);
    expect(p).toMatchObject({ kind: 'POLITICAL_REQUEST', action: 'obstruct' });
    expect(p?.bill?.theme).toContain('redução de imposto');
  });

  it.each([
    ['segura o PL 2 na assembleia', 'delay', 2],
    ['preciso que você apoie o projeto 3', 'support', 3],
    ['barra o PL 12 de qualquer jeito', 'obstruct', 12],
  ])('"%s" → %s do PL %i', (text, action, number) => {
    expect(political(text)).toMatchObject({ action, bill: { number } });
  });

  it('pedido de defesa na imprensa vira press_statement', () => {
    expect(political('fala com a imprensa defendendo o projeto da saúde')?.action).toBe('press_statement');
  });

  it('sem governo ligado, ou sem assunto político, não há POLITICAL_REQUEST', () => {
    expect(parse(plain, PAULA_SMS).intents.some((i) => i.kind === 'POLITICAL_REQUEST')).toBe(false);
    expect(political('vem me buscar na prefeitura')).toBeUndefined();
    expect(political('bom dia, tudo bem?')).toBeUndefined();
  });
});

describe('wire do LLM: POLITICAL_REQUEST', () => {
  const blank = (over: Partial<WireIntent>): WireIntent => ({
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
  });

  it('mapeia ação, número e tema', () => {
    const turn = wireToParsedTurn({
      intents: [blank({ kind: 'POLITICAL_REQUEST', political_action: 'obstruct', bill_number: null, bill_theme: 'redução de imposto' })],
      confidence: 0.9,
    });
    expect(turn.intents[0]).toMatchObject({ kind: 'POLITICAL_REQUEST', action: 'obstruct', bill: { theme: 'redução de imposto' } });
    const byNumber = wireToParsedTurn({ intents: [blank({ kind: 'POLITICAL_REQUEST', political_action: 'delay', bill_number: 2, bill_theme: null })], confidence: 0.9 });
    expect(byNumber.intents[0]).toMatchObject({ action: 'delay', bill: { number: 2 } });
  });

  it('sem ação o wire é inválido (o parser cai nas regras)', () => {
    expect(() => wireToParsedTurn({ intents: [blank({ kind: 'POLITICAL_REQUEST', political_action: 'none' })], confidence: 0.9 })).toThrow();
  });
});

describe('regra do cargo (politicalVerdict)', () => {
  const it0 = { kind: 'POLITICAL_REQUEST', action: 'obstruct', urgency: 'normal', when: { type: 'now' } } as Extract<Intent, { kind: 'POLITICAL_REQUEST' }>;

  it.each<[string, CivicSelf | undefined, boolean, string, string | undefined]>([
    ['deputado da base, relação boa', { role: 'deputy', bloc: 'base', regard: 'good' }, true, 'accepted', undefined],
    ['deputado da base, relação neutra', { role: 'deputy', bloc: 'base', regard: 'neutral' }, true, 'accepted', undefined],
    ['deputado da base, relação ruim', { role: 'deputy', bloc: 'base', regard: 'bad' }, true, 'refused', 'relation'],
    ['deputado de fora da base, relação boa: condiciona', { role: 'deputy', bloc: 'outside', regard: 'good' }, true, 'conditioned', undefined],
    ['deputado de fora da base, relação neutra', { role: 'deputy', bloc: 'outside', regard: 'neutral' }, true, 'refused', 'opposition'],
    ['deputado, quem pede não é o governador', { role: 'deputy', bloc: 'base' }, false, 'refused', 'not_governor'],
    ['secretária', { role: 'secretary' }, true, 'forwarded', undefined],
    ['vice', { role: 'vice_governor' }, true, 'forwarded', undefined],
    ['secretária, quem pede não é o governador', { role: 'secretary' }, false, 'refused', 'not_governor'],
    ['motorista do governador', { role: 'staff' }, true, 'out_of_reach', 'no_mandate'],
    ['cidadão comum', { role: 'civil' }, true, 'out_of_reach', 'no_mandate'],
    ['sem cargo lido', undefined, true, 'out_of_reach', 'no_mandate'],
  ])('%s', (_name, civic, governor, answer, why) => {
    const v = politicalVerdict(it0, { bill: PL2 }, civic ? { civic } : {}, { governor });
    expect(v.political.answer).toBe(answer);
    expect(v.political.why).toBe(why);
    expect(v.political).toMatchObject({ bill_number: 2, bill_title: 'Alívio no imposto de renda' });
  });

  it('secretário falando à imprensa a pedido do governador: aceita', () => {
    const v = politicalVerdict({ ...it0, action: 'press_statement' }, { bill: null }, { civic: { role: 'secretary' } }, { governor: true });
    expect(v).toMatchObject({ outcome: 'accept', political: { answer: 'accepted' } });
  });

  it('nenhum desfecho cria tarefa nem mexe no voto (plano vazio)', () => {
    for (const civic of [{ role: 'deputy', bloc: 'base' }, { role: 'secretary' }, { role: 'civil' }] as CivicSelf[]) {
      const d = decide(civic, { relation: civic.role === 'secretary' ? 'governor' : undefined });
      expect(d.plan).toEqual([]);
    }
  });

  it('secretária: reply_only encaminhado, sem R12 nem DECLINE', () => {
    const d = decide({ role: 'secretary' }, { relation: 'governor' });
    expect(d.outcome).toBe('reply_only');
    expect(d.reasons).toEqual([]);
    expect(d.reply_facts).toMatchObject({ register: 'governo', political: { answer: 'forwarded', action: 'obstruct', bill_number: 2 } });
  });

  it('cidadão comum: R19 fora do alcance, sem registro do governo', () => {
    const d = decide({ role: 'civil' });
    expect(d).toMatchObject({ outcome: 'decline', reasons: ['R19_POLITICAL_OUT_OF_REACH'] });
    expect(d.reply_facts.register).toBeUndefined();
  });

  it('deputado da base falando com o governador usa o registro do governo', () => {
    expect(decide({ role: 'deputy', bloc: 'base', regard: 'good' }).reply_facts).toMatchObject({ register: 'governo', political: { answer: 'accepted' } });
  });
});

describe('templates: registro do governo e pedido político', () => {
  it('a secretária explica e encaminha, sem gíria e sem "foi mal"', () => {
    const d = decide({ role: 'secretary' }, { relation: 'governor' });
    const text = templateReply(d, ctx);
    expect(text).toContain('PL 2');
    expect(text).toContain('bancada da base');
    expect(text).toMatch(/deputad/);
    expect(text).not.toMatch(SLANG_RE);
    expect(checkReply(text, d)).toEqual([]);
  });

  it('projeto não achado: cita o tema dito, sem número', () => {
    const d = decide({ role: 'secretary' }, { relation: 'governor', bill: null });
    const text = templateReply(d, ctx);
    expect(text).toContain('o projeto de redução de imposto');
    expect(text).not.toMatch(/\d/);
  });

  it('R12 no registro do governo nunca diz "foi mal"; no civil continua igual', () => {
    const decline = (relation?: 'governor') =>
      validate(
        [resolved({ kind: 'DECLINE', reason_code: 'other' })],
        makeSnap(),
        makeReq({ label: 'governador', ...(relation ? { relation } : {}) }),
        { now: NOW },
        CFG,
      );
    const govText = templateReply(decline('governor'), ctx);
    expect(govText).not.toMatch(SLANG_RE);
    expect(templateReply(decline(), ctx)).toContain('Foi mal');
  });

  it('todo texto do registro do governo passa sem gíria', () => {
    const texts = allTemplateTexts().filter((t) => /governo|ordens|Pois não|Certo, |Combinado, |com todo o respeito/i.test(t));
    expect(texts.length).toBeGreaterThan(5);
    for (const t of texts) expect(t).not.toMatch(/foi mal|\btmj\b|\bmano\b/i);
  });
});

describe('ReplyGuard: número do projeto', () => {
  it('o número do projeto é permitido; outros números não', () => {
    const d = decide({ role: 'secretary' }, { relation: 'governor' });
    expect([...allowedNumbers(d)]).toContain('2');
    expect(checkReply('Vou levar o PL 2 à bancada, governador.', d)).toEqual([]);
    expect(checkReply('Vou levar o PL 7 à bancada, governador.', d)).toContain('unknown_number');
  });
});

describe('motivo em palavras', () => {
  it('nunca devolve o código da regra', () => {
    expect(reasonWords(['R12_PERSONA_DECLINE'], { decline_reason: 'not_my_job' })).toBe('não é o meu trabalho');
    expect(reasonWords(['R20_POLITICAL_REFUSED'], { political: { action: 'obstruct', answer: 'refused', why: 'opposition', role: 'deputy' } })).toBe(
      'sou de fora da base do governo',
    );
    expect(reasonWords(['R06_NO_VEHICLE'], {})).not.toMatch(/R\d/);
  });
});

describe('memórias no contexto (selectMemories)', () => {
  const mem = (i: number, over: Partial<MemoryRecord> = {}): MemoryRecord => ({
    id: `m${i}`,
    citizen_id: CARLOS,
    kind: 'episodic',
    content: `Lembrança número ${i} com um texto comprido o bastante para pesar no orçamento de tokens do contexto.`,
    summary: `Lembrança ${i}.`,
    source: 'conversation:evt',
    importance: 5,
    confidence: 1,
    subject_ref: `citizen:${PLAYER}`,
    predicate: null,
    virtual_time: NOW,
    ...over,
  });

  it('respeita o teto de tokens e de itens, e usa o resumo quando a inteira não cabe', () => {
    const records = Array.from({ length: 20 }, (_, i) => mem(i));
    const out = selectMemories(records, { npcId: CARLOS, requesterId: PLAYER, message: 'oi', now: NOW, budget: { maxTokens: 120, maxItems: 8 } });
    const tokens = out.reduce((n, m) => n + Math.ceil(m.text.length / 3.5) + 1, 0);
    expect(tokens).toBeLessThanOrEqual(120);
    expect(out.length).toBeGreaterThan(0);
    expect(out.some((m) => m.text.includes('Lembrança') && !m.text.includes('comprido'))).toBe(true);
    expect(selectMemories(records, { npcId: CARLOS, requesterId: PLAYER, message: 'oi', now: NOW, budget: { maxTokens: 5000, maxItems: 3 } })).toHaveLength(3);
  });

  it('memória de outro cidadão ou sem fonte válida nunca entra', () => {
    const out = selectMemories([mem(1, { citizen_id: 'outro' }), mem(2, { source: 'inventado' })], {
      npcId: CARLOS,
      requesterId: PLAYER,
      message: 'oi',
      now: NOW,
      budget: { maxTokens: 1000, maxItems: 8 },
    });
    expect(out).toEqual([]);
  });

  it('as memórias e o cargo chegam ao prompt do parser', () => {
    const p = renderIntentPrompt(makeContext(PAULA_SMS, { npc: { citizen_id: CARLOS, display_name: 'Paula', persona: { summary: 'Paula Gomes' }, role: 'secretária estadual de Infraestrutura' }, memories: [{ text: '[conversa, 03/12] O governador pediu verba para estradas.', importance: 5 }] }), { gov: true });
    expect(p.user).toContain('"cargo": "secretária estadual de Infraestrutura"');
    expect(p.user).toContain('O governador pediu verba para estradas.');
    expect(p.system).toContain('POLITICAL_REQUEST');
  });
});

describe('prompt do compositor: pedido, motivo, registro e memórias', () => {
  const base = (d: Decision): ReplyComposeInput => ({
    decision_id: 'dec-1',
    inbound_event_id: 'evt-1',
    npc_citizen_id: CARLOS,
    now_virtual: NOW,
    decision: d,
    template: templateReply(d, ctx),
    persona: { name: 'Paula', full_name: 'Paula Gomes', sex: 'f', role: 'secretária estadual de Infraestrutura', traits: ['direta'], family: [] },
    speaker: { relation: 'governor', label: 'governador' },
    dialogue: [],
    message: PAULA_SMS,
    memories: ['[conversa, 03/12] O governador cobrou as obras da ponte.'],
  });

  it('a secretária recebe o pedido, o encaminhamento, o registro, o cargo e o que lembra', () => {
    const p = renderReplyPrompt(base(decide({ role: 'secretary' }, { relation: 'governor' })));
    expect(p.user).toContain('"pedido_politico"');
    expect(p.user).toContain('obstruir o PL 2');
    expect(p.user).toContain('bancada da base');
    expect(p.user).toContain('"registro": "governo"');
    expect(p.user).toContain('"cargo": "secretária estadual de Infraestrutura"');
    expect(p.user).toContain('O governador cobrou as obras da ponte.');
    expect(p.system).toContain('Sem gíria, sem "foi mal"');
    expect(p.system).toContain('"sentido" é só um texto de reserva');
  });

  it('recusa do deputado de fora da base leva o motivo em palavras, sem código', () => {
    const p = renderReplyPrompt(base(decide({ role: 'deputy', bloc: 'outside' })));
    expect(p.user).toContain('sou de fora da base do governo');
    expect(p.user).not.toMatch(/R20|R12|not_my_job/);
  });

  it('R12 comum leva o motivo da persona em palavras', () => {
    const d = validate([resolved({ kind: 'DECLINE', reason_code: 'busy' })], makeSnap(), makeReq(), { now: NOW }, CFG);
    const p = renderReplyPrompt({ ...base(d), speaker: { relation: 'employer', label: 'chefe' } });
    expect(p.user).toContain('"motivo": "estou ocupado"');
    expect(p.user).not.toContain('R12');
  });
});
