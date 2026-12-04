import { describe, expect, it } from 'vitest';
import { ParsedTurn } from '../../src/domain/agent/intent.js';
import { normalizeText, splitClauses } from '../../src/domain/agent/parser/rules/normalize.js';
import { parseMoneyCents, RuleBasedIntentParser } from '../../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import { makeContext, NOW } from './fixtures.js';
import { RULE_CASES } from './rules.cases.js';

const parser = new RuleBasedIntentParser();

describe('RUL-01 corpus de regras pt-BR', () => {
  it('tem pelo menos 40 frases', () => {
    expect(RULE_CASES.length).toBeGreaterThanOrEqual(40);
  });

  it.each(RULE_CASES.map((c) => [c.text, c] as const))('%s', async (_text, c) => {
    const ctx = c.jobOfferLive
      ? makeContext(c.text, { pending_offer: { kind: 'job_wage', amount_cents: 15_000, unit: 'day', expires_at: '2026-12-03T14:30:00.000Z' } })
      : makeContext(c.text);
    const turn = await parser.parse({ context: ctx, inbound_event_id: 'evt-1' });
    expect(ParsedTurn.safeParse(turn).success).toBe(true);
    expect(turn.parser).toBe('rules');
    expect(turn.intents).toHaveLength(c.intents.length);
    c.intents.forEach((exp, i) => expect(turn.intents[i]).toMatchObject(exp));
    if (c.confidence !== undefined) expect(turn.confidence).toBe(c.confidence);
  });

  it('nunca propõe DECLINE nem coordenadas', () => {
    for (const c of RULE_CASES) {
      const turn = parser.parseText(c.text, { now: NOW, npcName: 'Carlos' });
      const json = JSON.stringify(turn);
      expect(turn.intents.some((i) => i.kind === 'DECLINE')).toBe(false);
      expect(json).not.toMatch(/"(?:x|y|z|coords)"/);
    }
  });

  it('é determinístico', () => {
    for (const c of RULE_CASES) {
      expect(parser.parseText(c.text, { now: NOW })).toEqual(parser.parseText(c.text, { now: NOW }));
    }
  });

  it('limita a 3 intenções', () => {
    const turn = parser.parseText('oi. me busca aqui. avisa minha mae que estou chegando. valeu. bom dia', { now: NOW });
    expect(turn.intents.length).toBeLessThanOrEqual(3);
  });

  it('o nome do próprio NPC não vira contato a avisar ("Fala Carlos")', () => {
    const turn = parser.parseText('Fala Carlos, tudo bem?', { now: NOW, npcName: 'Carlos' });
    expect(turn.intents[0]?.kind).toBe('SMALL_TALK');
  });

  it('trunca a mensagem em 500 caracteres', () => {
    const turn = parser.parseText(`${'a'.repeat(600)} me busca aqui`, { now: NOW });
    expect(turn.intents[0]?.kind).toBe('ASK_CLARIFICATION');
  });
});

describe('normalização', () => {
  it('remove acentos, colapsa espaços e expande abreviações', () => {
    expect(normalizeText('  Vc  TÁ   onde?? ')).toBe('voce esta onde??');
    expect(normalizeText('avisa minha mulher q tô chegando')).toBe('avisa minha mulher que estou chegando');
    expect(normalizeText('me leva pro hospital pfv')).toBe('me leva para o hospital por favor');
  });

  it('segmenta em cláusulas', () => {
    expect(splitClauses(normalizeText('vamos para casa e avisa minha esposa. depois cancela?'))).toEqual([
      { text: 'vamos para casa', question: false },
      { text: 'avisa minha esposa', question: false },
      { text: 'cancela', question: true },
    ]);
  });

  it('converte valores em centavos', () => {
    expect(parseMoneyCents('r$ 1000')).toBe(100_000);
    expect(parseMoneyCents('r$1.500,00')).toBe(150_000);
    expect(parseMoneyCents('150,50 reais')).toBe(15_050);
    expect(parseMoneyCents('nada')).toBeUndefined();
  });
});
