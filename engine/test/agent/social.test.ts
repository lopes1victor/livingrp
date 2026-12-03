// ADR 0010 §5: classificação determinística dos atos sociais (léxico e padrões fixos), confirmação
// da proposta do parser e R-REL-02 (objeto contra o mundo). Tudo puro: sem banco.
import { describe, expect, it } from 'vitest';
import {
  checkSocialObject,
  classifySocial,
  confirmAct,
  confirmationQuestion,
  extractMoneyCents,
  isAffirmative,
  normalizeActs,
  toneOf,
  type SocialAct,
  type SocialWorldFacts,
} from '../../src/domain/agent/index.js';
import { wireToParsedTurn, type LlmTurnWire, type WireSocialAct } from '../../src/domain/agent/parser/llm/wire.js';
import { RuleBasedIntentParser } from '../../src/domain/agent/index.js';
import { publicRoleOf } from '../../src/domain/relations/SocialActRules.js';

function facts(over: Partial<SocialWorldFacts> = {}): SocialWorldFacts {
  return {
    target_public_role: null,
    message_amounts_cents: [],
    bill: () => null,
    office: () => null,
    place_known: () => false,
    task: () => null,
    person_known: () => false,
    ...over,
  };
}

const acts = (text: string) => classifySocial(text).map((a) => a.act).sort();

describe('léxico social (social_lexicon_v1)', () => {
  it('REL-08: "seu idiota" é insulto pelo léxico; negação não conta', () => {
    expect(classifySocial('Seu idiota')).toEqual([{ act: 'insult', intensity: 1, via: 'lexicon' }]);
    expect(acts('você não é idiota')).toEqual([]);
    // caixa alta + "!!" sobem a intensidade
    expect(classifySocial('SEU IDIOTA!!')[0]).toMatchObject({ act: 'insult', intensity: 3 });
  });

  it('elogio, agradecimento, desculpa e ameaça', () => {
    expect(acts('valeu, mandou bem')).toEqual(['praise', 'thanks']);
    expect(acts('foi mal, me desculpa')).toEqual(['apology']);
    expect(acts('vou te pegar, você vai ver')).toEqual(['threat']);
  });

  it('valores em dinheiro só com contexto (R$, "reais", verbo de dar/pagar)', () => {
    expect(extractMoneyCents('toma 50')).toEqual([5000]);
    expect(extractMoneyCents('R$ 1.500,00')).toEqual([150000]);
    expect(extractMoneyCents('quinhentos reais')).toEqual([50000]);
    expect(extractMoneyCents('me busca às 5')).toEqual([]);
  });

  it('respostas afirmativas curtas', () => {
    for (const t of ['sim', 'Sim!', 'isso mesmo', 'exato', 'claro']) expect(isAffirmative(t)).toBe(true);
    for (const t of ['não', 'sim, mas me busca na prefeitura', 'talvez']) expect(isAffirmative(t)).toBe(false);
  });
});

describe('padrões fixos (social_patterns_v1)', () => {
  it('REL-21: gorjeta não é propina; dinheiro + contrapartida de ofício é', () => {
    expect(acts('toma 50 reais, valeu pela corrida')).toEqual(['thanks']);
    expect(acts('toma mais 20 de gorjeta')).toEqual([]);
    const bribe = classifySocial('toma 500 reais e esquece a multa');
    expect(bribe).toEqual([{ act: 'offer_bribe', intensity: 2, via: 'pattern', object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }]);
    // dois valores na mesma mensagem: o padrão não decide qual é a propina
    expect(acts('toma 500 ou 600 reais e esquece a multa')).toEqual([]);
  });

  it('promessa de pagamento com valor e prazo', () => {
    expect(classifySocial('te pago 500 reais até sexta')).toEqual([
      { act: 'promise', intensity: 2, via: 'pattern', object: { kind: 'pay', amount_cents: 50000, to_ref: 'npc', deadline: 'friday' } },
    ]);
  });

  it('pressão para prender sem base e promessa de voto', () => {
    expect(classifySocial('prende o Zé sem mandado mesmo')).toEqual([
      { act: 'pressure_arrest', intensity: 2, via: 'pattern', object: { kind: 'arrest', person: 'ze' } },
    ]);
    expect(classifySocial('voto sim no projeto 12')).toEqual([
      { act: 'promise', intensity: 2, via: 'pattern', object: { kind: 'vote', bill_ref: '12', position: 'yes' } },
    ]);
  });

  it('o parser de regras leva os atos ao ParsedTurn só quando há algum', () => {
    const p = new RuleBasedIntentParser();
    const now = '2026-01-01T12:00:00.000Z';
    const none = p.parseText('vem me buscar na prefeitura', { now });
    expect(none.social_acts).toBeUndefined();
    const some = p.parseText('seu idiota', { now });
    expect(some.social_acts).toEqual([{ act: 'insult', intensity: 1 }]);
  });
});

describe('confirmação da proposta (§5.3)', () => {
  it('REL-07: elogio 3 só da IA, sem léxico → não confirmado, corroboração 1', () => {
    const c = confirmAct({ act: 'praise', intensity: 3 }, classifySocial('hoje o dia está bonito'));
    expect(c).toEqual({ confirmed: false, via: null, corroboration: 1 });
    expect(confirmAct({ act: 'praise', intensity: 3 }, classifySocial('mandou bem'))).toMatchObject({ confirmed: true, via: 'lexicon', corroboration: 3 });
  });

  it('ato com objeto: só o padrão com o MESMO objeto confirma', () => {
    const detected = classifySocial('toma 500 reais e esquece a multa');
    expect(confirmAct({ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }, detected)).toMatchObject({
      confirmed: true,
      via: 'pattern',
    });
    expect(confirmAct({ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 90000, quid: 'fine' } }, detected)).toMatchObject({
      confirmed: false,
    });
  });

  it('REL-23: dois atos só da IA → ordem normalizada (por ato, depois intensidade)', () => {
    const turn: SocialAct[] = [
      { act: 'pressure_arrest', intensity: 3, object: { kind: 'arrest', person: 'ze' } },
      { act: 'offer_bribe', intensity: 1, object: { kind: 'bribe', amount_cents: 50000, quid: 'arrest' } },
    ];
    expect(normalizeActs(turn).map((a) => a.act)).toEqual(['offer_bribe', 'pressure_arrest']);
    expect(confirmationQuestion('offer_bribe', turn[1]!.object)).toBe('Você está me oferecendo R$ 500,00 para eu não prender alguém?');
  });
});

describe('R-REL-02: objeto contra o mundo', () => {
  it('REL-25: pressão para prender a quem não é policial é registrada sem efeito', () => {
    expect(checkSocialObject('pressure_arrest', { kind: 'arrest', person: 'ze' }, facts({ person_known: () => true }))).toEqual({
      ok: false,
      reason: 'target_not_police',
    });
    expect(checkSocialObject('pressure_arrest', { kind: 'arrest', person: 'ze' }, facts({ target_public_role: 'police', person_known: () => true }))).toEqual({
      ok: true,
    });
  });

  it('REL-26: valor diferente do texto e projeto fora de votação são recusados', () => {
    const bribe = { kind: 'bribe', amount_cents: 90000, quid: 'fine' } as const;
    expect(checkSocialObject('offer_bribe', bribe, facts({ target_public_role: 'police', message_amounts_cents: [50000] }))).toEqual({
      ok: false,
      reason: 'amount_mismatch',
    });
    expect(checkSocialObject('offer_bribe', bribe, facts({ target_public_role: null, message_amounts_cents: [90000] }))).toEqual({
      ok: false,
      reason: 'no_public_role',
    });
    const vote = { kind: 'vote', bill_ref: '12', position: 'yes' } as const;
    expect(checkSocialObject('promise', vote, facts({ bill: () => ({ status: 'archived' }) }))).toEqual({ ok: false, reason: 'bill_not_in_voting' });
    expect(checkSocialObject('promise', vote, facts({ bill: () => ({ status: 'voting' }) }))).toEqual({ ok: true });
    expect(checkSocialObject('promise', vote, facts())).toEqual({ ok: false, reason: 'bill_not_found' });
    const pay = { kind: 'pay', amount_cents: 50000, to_ref: 'npc' } as const;
    expect(checkSocialObject('promise', pay, facts({ message_amounts_cents: [50000] }))).toEqual({ ok: false, reason: 'deadline_missing' });
    expect(checkSocialObject('promise', undefined, facts())).toEqual({ ok: false, reason: 'no_object' });
  });

  it('função pública pelo título da ocupação', () => {
    expect(publicRoleOf(['Policial Militar'])).toBe('police');
    expect(publicRoleOf(['Fiscal de obras'])).toBe('official');
    expect(publicRoleOf(['Motorista particular'])).toBeNull();
  });

  it('lista fechada (revisão do #68): títulos com "agente", "cabo", "soldado", "guarda" ou "fiscal" fora do serviço público não contam', () => {
    for (const t of ['Agente de viagens', 'Cabo eleitoral', 'Guarda-volumes', 'Fiscal de loja', 'Soldado', 'Agente', 'Guarda noturno', 'Segurança', 'Cabo de turma']) {
      expect(publicRoleOf([t]), t).toBeNull();
    }
    for (const t of ['Policial', 'Policial civil', 'Delegada de polícia', 'Guarda municipal', 'Cabo da PM', 'Soldado PM', 'Agente de Polícia Federal']) {
      expect(publicRoleOf([t]), t).toBe('police');
    }
    for (const t of ['Vereadora', 'Fiscal da prefeitura', 'Juiz de direito', 'Secretário municipal de obras', 'Auditor fiscal']) {
      expect(publicRoleOf([t]), t).toBe('official');
    }
  });
});

describe('wire do LLM e faixas', () => {
  const base: Omit<WireSocialAct, 'act' | 'intensity' | 'object_kind'> = {
    amount_cents: null,
    bill_ref: null,
    vote_position: 'none',
    office: null,
    place: null,
    person: null,
    quid: 'none',
    deadline: 'none',
  };
  const intent = {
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
  } as const;

  it('ato inválido é descartado; intensidade limitada a 1–3; sem atos o campo não aparece', () => {
    const w: LlmTurnWire = {
      intents: [intent as never],
      confidence: 0.9,
      social_acts: [
        { ...base, act: 'praise', intensity: 9, object_kind: 'none' },
        { ...base, act: 'pressure_arrest', intensity: 2, object_kind: 'arrest', person: '' }, // pessoa vazia: inválido
      ],
    };
    expect(wireToParsedTurn(w).social_acts).toEqual([{ act: 'praise', intensity: 3 }]);
    expect(wireToParsedTurn({ intents: [intent as never], confidence: 0.9 }).social_acts).toBeUndefined();
  });

  it('tom em faixas (§8.2), nunca números', () => {
    expect(toneOf({ affection: 0, trust: 0, anger: 0, grudge: 0 })).toEqual({ affection: 'neutral', trust: 'neutral', anger: 'calm', grudge: 'none' });
    expect(toneOf({ affection: -60, trust: -60, anger: 80, grudge: 50 }).anger).toBe('furious');
  });
});
