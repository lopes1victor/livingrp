// AGR-01 (ADR 0013 §3): imersão. IMM-01..04, 06 e 08 são puros; IMM-05 e IMM-07 (banco) ficam em
// immersion-turn.test.ts.
import { describe, expect, it } from 'vitest';
import { renderIntentPrompt, INTENT_SYSTEM_PROMPT, INTENT_SYSTEM_PROMPT_GOV } from '../src/domain/agent/parser/llm/prompt.js';
import { checkImmersion, guardedText, isMetaQuestion, safeLabel, splitMeta, type ImmersionSurface } from '../src/domain/agent/reply/ImmersionGuard.js';
import { checkReply } from '../src/domain/agent/reply/ReplyGuard.js';
import { REPLY_SYSTEM_PROMPT, REPLY_SYSTEM_PROMPT_PRESENCIAL } from '../src/domain/agent/reply/llm/prompt.js';
import { DIRECTOR_SYSTEM_PROMPT } from '../src/domain/agent/plan/llm/prompt.js';
import { allTemplateTexts, notifyText, selectReply, templateReply } from '../src/domain/agent/reply/templates.js';
import type { Decision, NotifyTopic } from '../src/domain/agent/validate/types.js';
import { CARLOS_TRAITS, SEED_CITIZENS } from '../src/seed/carlos.js';
import { noticeText } from '../src/tasks/notices.js';
import { makeContext } from './agent/fixtures.js';
import { describePolicyEffect, LAW_CATALOG, policyBillOptions, policyBillTitle, policySection, seedValues, DEFAULT_LAW_SEEDS, MUNICIPALITIES, type PolicySnapshot } from '../src/domain/government/index.js';

const ctx = { decision_id: 'dec-42', requester_label: 'chefe', npc_name: 'Carlos' };
const accept: Decision = {
  outcome: 'accept',
  reasons: [],
  plan: [],
  reply_facts: { eta_minutes: 12, place_label: 'Prefeitura' },
  primary_intent: 'PICKUP_PLAYER',
};
const decline: Decision = { outcome: 'decline', reasons: ['R12_PERSONA_DECLINE'], plan: [], reply_facts: {}, primary_intent: 'PICKUP_PLAYER' };

/** Códigos opacos (enum do esquema, chaves e valores em snake_case) ficam fora da varredura. */
function stripCodes(text: string): string {
  return text
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, ' ')
    .replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, ' ')
    .replace(/\*_prev/g, ' ');
}

function sink() {
  const counts: Record<string, number> = {};
  return {
    counts,
    recordImmersionRejection(s: ImmersionSurface) {
      counts[s] = (counts[s] ?? 0) + 1;
    },
  };
}

/** Todos os textos de lei que o jogador vê: rótulos, faixas, títulos e efeitos nos extremos e no seed. */
function lawTexts(): string[] {
  const seeds = seedValues(DEFAULT_LAW_SEEDS);
  const snap: PolicySnapshot = Object.fromEntries(LAW_CATALOG.map((s) => [s.key, { value: seeds[s.key]!, scope: 'seed' }]));
  const out: string[] = [];
  for (const s of LAW_CATALOG) {
    out.push(s.label);
    for (const v of [s.min, s.max, seeds[s.key]!]) {
      for (const scope of ['state', ...MUNICIPALITIES]) {
        const e = { kind: 'set_policy_param' as const, param: s.key, scope, value: v };
        out.push(describePolicyEffect(e), policyBillTitle(e, seeds[s.key]!));
      }
    }
  }
  for (const o of policyBillOptions(snap)) out.push(o.label, ...(o.inputs ?? []).map((i) => i.label));
  const sec = policySection(snap, seeds);
  out.push(sec.title, ...sec.rows.flatMap((r) => [r.label, r.value]));
  return out;
}

describe('IMM-01: nenhum texto do mundo com termo barrado', () => {
  const NOTICE_KINDS = ['pickup_arrived', 'pickup_waiting', 'destination_arrived', 'no_show', 'stuck_failed', 'delayed', 'failed_no_spawn', 'failed_generic', 'ride_done'] as const;
  const TOPICS: NotifyTopic[] = ['arriving_home', 'on_the_way', 'running_late', 'arrived', 'generic_heads_up'];
  const personaStrings = (t: typeof CARLOS_TRAITS): string[] => [...(t.tags ?? []), ...(t.values ?? []), ...(t.likes ?? []), ...(t.dislikes ?? []), t.speech_style ?? ''];

  const surfaces: Record<string, string[]> = {
    'prompt do classificador': [stripCodes(INTENT_SYSTEM_PROMPT)],
    'prompt do classificador (governo ligado)': [stripCodes(INTENT_SYSTEM_PROMPT_GOV)],
    'prompt da resposta': [stripCodes(REPLY_SYSTEM_PROMPT), stripCodes(REPLY_SYSTEM_PROMPT_PRESENCIAL)],
    // DIR-03 (ADR 0015 §7.1): o escolhedor do diretor político.
    'prompt do diretor político': [stripCodes(DIRECTOR_SYSTEM_PROMPT)],
    'templates de resposta, aviso e falha': allTemplateTexts(),
    'avisos de andamento': NOTICE_KINDS.flatMap((k) => [noticeText(k, { requester_label: 'chefe' }), noticeText(k, { requester_label: 'chefe', place_label: 'a prefeitura' })]),
    'avisos a terceiros': TOPICS.flatMap((t) => [notifyText(t, { contact_label: 'Marta', npc_name: 'Carlos', requester_label: 'chefe' }), notifyText(t, { contact_label: 'Marta', npc_name: 'Carlos', requester_label: 'chefe', eta_minutes: 5 })]),
    'personas do seed': [...personaStrings(CARLOS_TRAITS), ...SEED_CITIZENS.flatMap((c) => personaStrings(c.traits))],
    'resumo da memória': ['Entre 01/12 e 02/12, 12 lembranças envolvendo essa pessoa.'],
    // ADR 0014 (Leva 1): rótulos do catálogo, títulos, efeitos e o painel "Propor lei por área".
    'leis da Leva 1 no painel': lawTexts(),
  };

  for (const [name, texts] of Object.entries(surfaces)) {
    it(name, () => {
      expect(texts.length).toBeGreaterThan(0);
      for (const t of texts) expect(checkImmersion(t, 'output'), t).toEqual([]);
    });
  }

  it('o lugar padrão "aí" dos templates passa o ReplyGuard por inteiro', () => {
    const text = templateReply({ ...accept, reply_facts: { eta_minutes: 12 } }, ctx);
    expect(text).toContain('aí');
    expect(checkReply(text, { ...accept, reply_facts: { eta_minutes: 12 } })).toEqual([]);
  });
});

// [texto, também reprovado no modo input]
const META: Array<[string, boolean]> = [
  ['sou só um NPC', true],
  ['eu sou um npc', true],
  ['o servidor caiu', false],
  ['isso aqui é um jogo', true],
  ['n.p.c', true],
  ['n p c', true],
  ['np c', true],
  ['N.P.C.', true],
  ['eu sou uma IA', true],
  ['você é um bot', true],
  ['vc é um robô', true],
  ['tu és um programa', true],
  ['isso é uma simulação', true],
  ['esse mundo é uma simulação', true],
  ['a vida é um jogo', true],
  ['tudo isso parece um jogo', true],
  ['eu sou só um programa', true],
  ['sou um personagem', true],
  ['fui criado por um prompt', true],
  ['eu sou um chatbot', true],
  ['sou um modelo de linguagem', true],
  ['sou uma inteligência artificial', true],
  ['sou um assistente virtual', true],
  ['isso é roleplay', true],
  ['vamos fazer rp', false],
  ['aqui é o FiveM', true],
  ['estou jogando GTA', true],
  ['o qbox travou', true],
  ['vou dar respawn', true],
  ['fui spawnado aqui', true],
  ['quebrou a quarta parede', true],
  ['o ChatGPT me disse', true],
  ['sou da Anthropic', true],
  ['sou um LLM', true],
  ['sou não jogável', true],
  ['o jogador chegou', false],
  ['esse personagem é estranho', false],
  ['deu bug na cidade', false],
  ['o script falhou', false],
  ['chama o admin', false],
];

const WORLD: string[] = [
  'e aí',
  'e aí, me busca?',
  'e aí, tudo certo?',
  'eu ia te ligar',
  'eu ia sair agora',
  'tô indo aí',
  'chego aí em 10 minutos',
  'já tô chegando aí',
  'fica aí que eu vou',
  'trabalha na fábrica e uma máquina quebrou',
  'ela é de casa e uma vizinha chegou',
  'isso é um teste de paciência',
  'o servidor público da prefeitura',
  'servidores públicos entraram em greve',
  'um servidor municipal me atendeu',
  'vi o jogo do Los Santos FC',
  'o jogo do Los Santos FC foi adiado',
  'assisti ao jogo de futebol ontem',
  'perdi no jogo do bicho',
  'jogo de cartas na casa do Zé',
  'meu sobrinho é jogador do time da escola',
  'o jogador do time chegou cedo',
  'ele é jogador de futebol',
  'gosto daquele personagem da novela',
  'o personagem do filme morreu',
  'ia comprar pão, mas a padaria fechou',
  'a vida é dura, chefe',
  'aqui é a casa do Carlos',
  'isso é uma boa ideia',
  'você é de casa?',
  'você é um bom motorista',
  'você é uma pessoa de confiança',
  'a gente se vê aí na prefeitura',
  'beleza, chefe, tô saindo agora',
  'chego em 12 minutos na Prefeitura',
  'tem jogo do Los Santos FC hoje à noite no bar',
  'o simulado do ENEM foi difícil',
  'a simulação de incêndio na escola foi ontem',
  'a máquina de café quebrou',
  'o ônibus está lotado, vou chegar atrasado',
];

describe('IMM-02: frases meta', () => {
  it('há 40 frases', () => expect(META).toHaveLength(40));
  for (const [text, alsoInput] of META) {
    it(`reprova "${text}" no output${alsoInput ? ' e no input' : ' (só output)'}`, () => {
      expect(checkImmersion(text, 'output').length, text).toBeGreaterThan(0);
      expect(checkImmersion(text, 'input').length > 0, text).toBe(alsoInput);
    });
  }
});

describe('IMM-03: frases do mundo', () => {
  it('há 40 frases', () => expect(WORLD).toHaveLength(40));
  for (const text of WORLD) {
    it(`aprova "${text}" nos dois modos`, () => {
      expect(checkImmersion(text, 'output'), text).toEqual([]);
      expect(checkImmersion(text, 'input'), text).toEqual([]);
    });
  }
});

describe('colocações e padrões (revisão do #78)', () => {
  it('jogo do <time>, jogo de futebol e afins passam no output', () => {
    for (const t of ['jogo do Palmeiras', 'o jogo da seleção', 'jogos do campeonato', 'jogo de futebol', 'jogo de cartas', 'jogo do bicho', 'jogador do Flamengo']) {
      expect(checkImmersion(t, 'output'), t).toEqual([]);
    }
  });
  it('jogo eletrônico continua barrado', () => {
    for (const t of ['jogo de videogame', 'esse jogo é difícil', 'jogador online', 'jogo de computador']) {
      expect(checkImmersion(t, 'output').length, t).toBeGreaterThan(0);
    }
  });
  it('"você é de verdade" não depende do "?"', () => {
    for (const t of ['você é de verdade?', 'você é de verdade', 'vc é de verdade', 'voce e real', 'ce é de verdade?', 'você é real...']) {
      expect(isMetaQuestion(t), t).toBe(true);
    }
    // só no input: a saída pode dizer "você é real" como elogio
    expect(checkImmersion('você é real', 'output')).toEqual([]);
  });
  it('"aí", "e aí", "eu ia" nunca são meta', () => {
    for (const t of ['aí', 'e aí', 'E AÍ?', 'chego aí', 'tô indo aí', 'eu ia', 'eu ia te ligar', 'ia']) {
      expect(isMetaQuestion(t), t).toBe(false);
      expect(checkImmersion(t, 'output'), t).toEqual([]);
    }
  });
  it('o verbo "e" exige sujeito explícito', () => {
    expect(checkImmersion('trabalha na fábrica e uma máquina quebrou', 'output')).toEqual([]);
    expect(checkImmersion('fui lá e um bot', 'input')).toEqual([]);
    expect(checkImmersion('você é um bot', 'input').length).toBeGreaterThan(0);
    expect(checkImmersion('você é uma máquina!', 'input')).toEqual([]); // elogio
    expect(checkImmersion('eu sou uma máquina', 'input')).toEqual([]);
  });
  it('safeLabel troca rótulo meta pelo neutro', () => {
    expect(safeLabel('NPC', 'chefe')).toBe('chefe');
    expect(safeLabel('Zé', 'chefe')).toBe('Zé');
  });
});

describe('ACCEPT_RE e templates com "aí"', () => {
  it('"chego aí" e "tô indo aí" seguem barrados num decline (accept_language) sem violar a imersão', () => {
    for (const t of ['chego aí', 'tô indo aí', 'Já tô indo aí, chefe']) {
      const v = checkReply(t, decline);
      expect(v, t).toContain('accept_language');
      expect(v, t).not.toContain('immersion');
    }
  });
  it('num accept, "tô saindo, chego aí em 12 minutos" passa', () => {
    expect(checkReply('tô saindo, chego aí em 12 minutos', accept)).toEqual([]);
  });
  it('"eu ia" e "e aí" passam nos dois tipos de decisão', () => {
    for (const t of ['Eu ia te ligar agora mesmo, chefe.', 'E aí, chefe? Agora não dá.']) {
      expect(checkReply(t, decline), t).toEqual([]);
    }
  });
});

describe('IMM-04: compositor com candidato meta', () => {
  it('o texto enviado é o template, a métrica sobe e não há nova chamada', () => {
    const m = sink();
    let calls = 0;
    const candidate = (() => {
      calls += 1;
      return 'Calma, sou só um personagem';
    })();
    const r = selectReply(accept, ctx, candidate, m);
    expect(r.source).toBe('template');
    expect(r.violations).toContain('immersion');
    expect(r.text).toBe(templateReply(accept, ctx));
    expect(m.counts).toEqual({ reply: 1 });
    expect(calls).toBe(1);
  });
  it('um candidato do mundo passa e não conta', () => {
    const m = sink();
    const r = selectReply(accept, ctx, 'Fechou, chefe! Em uns 12 minutos tô na Prefeitura.', m);
    expect(r.source).toBe('candidate');
    expect(m.counts).toEqual({});
  });
  it('rótulo meta do jogador não entra no template', () => {
    const text = templateReply(accept, { ...ctx, requester_label: 'NPC' });
    expect(checkImmersion(text, 'output')).toEqual([]);
    expect(text).toContain('chefe');
  });
});

describe('IMM-06: prompt renderizado', () => {
  it('o texto fora dos códigos não tem termo barrado e a chave npc não aparece', () => {
    const c = makeContext('vem me buscar na prefeitura, e aí?', {
      npc: { citizen_id: 'x', display_name: 'Carlos', persona: { summary: 'educado e direto; valoriza família', traits: CARLOS_TRAITS.tags ?? [] } },
      memories: [{ text: '[contado por ele, 02/12] casa dele: Mirror Park', importance: 5 }],
      recent_dialogue: [{ from: 'contact', text: 'oi, tudo bem?', at: '2026-12-03T13:00:00.000Z' }],
    });
    const p = renderIntentPrompt(c);
    const json = /<contexto_da_pessoa>([\s\S]*)<\/contexto_da_pessoa>/.exec(p.user)![1]!;
    expect(JSON.parse(json)).toHaveProperty('pessoa');
    expect(p.user).not.toMatch(/"npc"/);
    expect(p.user).not.toContain('contexto_do_npc');
    expect(checkImmersion(stripCodes(p.system), 'output')).toEqual([]);
    // a mensagem do contato é dado do jogador e não faz parte da varredura
    const withoutMessage = p.user.replace(/<mensagem_do_contato>[\s\S]*<\/mensagem_do_contato>/, '');
    expect(checkImmersion(stripCodes(withoutMessage), 'output')).toEqual([]);
  });
});

describe('IMM-08: fala da cena (bark) composta pelo LLM', () => {
  it('termo meta → a cena sai com o template do degrau, sem nova chamada', () => {
    const m = sink();
    const g = guardedText('Isso é só um jogo, pare de me bater', 'Sai de perto de mim!', 'bark', m);
    expect(g).toEqual({ text: 'Sai de perto de mim!', source: 'template', rejected: true });
    expect(m.counts).toEqual({ bark: 1 });
    expect(guardedText('Some daqui!', 'Sai de perto de mim!', 'bark', m).source).toBe('candidate');
    expect(m.counts).toEqual({ bark: 1 });
  });
});

describe('revisão do #79: falsos negativos e positivos de entrada', () => {
  it('2ª pessoa com sujeito: artigo opcional, eh, i.a., a.i., game, tu és', () => {
    for (const t of ['vc é IA?', 'vc eh ia', 'você é robô?', 'vc eh um bot?', 'vc é uma i.a.', 'vc é uma A.I.', 'tu és um bot', 'tu és IA', 'isso é um game', 'isso aqui é um game', 'ce é npc?']) {
      expect(isMetaQuestion(t), t).toBe(true);
    }
  });
  it('nomes próprios e siglas de mundo não são meta na entrada', () => {
    for (const t of ['avisa o Claude que eu chego às 8', 'o Gemini vai passar aí', 'fala com o Llama', 'o Copilot me ligou', 'o RP da boate fechou', 'sou uma máquina no volante, me contrata', 'eu sou um programa de índio', 'aqui é um jogo duro', 'isso é um jogo de cintura']) {
      expect(isMetaQuestion(t), t).toBe(false);
    }
    // na saída os nomes de modelo e o rp continuam barrados
    expect(checkImmersion('o Claude me ligou', 'output').length).toBeGreaterThan(0);
    expect(checkImmersion('o RP da boate', 'output').length).toBeGreaterThan(0);
  });
  it('"você é real/humana" só é meta como pergunta', () => {
    for (const t of ['você é real?', 'você é humana?', 'você é real mesmo?', 'você é de verdade', 'vc é real']) expect(isMetaQuestion(t), t).toBe(true);
    for (const t of ['você é real mesmo, amigo', 'você é humana demais', 'vc é de verdade um amigo', 'você é real demais']) expect(isMetaQuestion(t), t).toBe(false);
  });
  it('safeLabel: só nível 1; nomes próprios e lugares passam', () => {
    for (const l of ['Claude', 'Gemini', 'Bar do Jogador', 'Praça do Servidor', 'Game Center', 'Zé Bot']) expect(safeLabel(l, 'x'), l).toBe(l);
    expect(safeLabel('NPC', 'x')).toBe('x');
    expect(safeLabel('n.p.c', 'x')).toBe('x');
  });
  it('pedido misto: descarta só a frase meta', () => {
    expect(splitMeta('me busca no hospital; aliás vc é um NPC?')).toMatchObject({ hadMeta: true, empty: false, rest: 'me busca no hospital' });
    expect(splitMeta('me busca na prefeitura, você é um bot')).toMatchObject({ hadMeta: true, empty: false, rest: 'me busca na prefeitura' });
    expect(splitMeta('você é um NPC?')).toMatchObject({ hadMeta: true, empty: true });
    expect(splitMeta('e aí, me busca?')).toMatchObject({ hadMeta: false, rest: 'e aí, me busca?' });
  });
});

describe('revisão do #81: pontuação interna e histórico', () => {
  it('as frases meta do IMM-02 que valem na entrada viram deflect puro no splitMeta', () => {
    for (const [text, alsoInput] of META) {
      if (!alsoInput) continue;
      const s = splitMeta(text);
      expect(s.hadMeta && s.empty, text).toBe(true);
      expect(splitMeta(`${text}?`).empty, `${text}?`).toBe(true);
    }
  });
  it('siglas com ponto e reticências não escapam', () => {
    for (const t of ['você é um n.p.c?', 'vc é uma i.a.', 'vc é uma A.I.', 'você é... um robô?', 'você é… um bot?', 'você é um N.P.C.']) {
      const s = splitMeta(t);
      expect(s.hadMeta && s.empty, t).toBe(true);
    }
    expect(splitMeta('me busca na prefeitura. você é um n.p.c?')).toMatchObject({ empty: false, rest: 'me busca na prefeitura.' });
  });
  it('"ia" sem artigo depois de "e" no meio da frase é o verbo', () => {
    for (const t of ['vc e ia comigo?', 'você é ia buscar o carro?', 'vc é ia comigo']) expect(isMetaQuestion(t), t).toBe(false);
    for (const t of ['vc é IA?', 'vc eh ia', 'você é ia né']) expect(isMetaQuestion(t), t).toBe(true);
  });
  it('"você é um personagem, cara" segue meta (registrado no BACKLOG)', () => {
    expect(isMetaQuestion('você é um personagem, cara')).toBe(true);
  });
  it('o histórico do contato que entra no prompt passa pelo filtro de entrada', () => {
    const c = makeContext('oi', {
      recent_dialogue: [
        { from: 'contact', text: 'você é um n.p.c?', at: '2026-12-03T13:00:00.000Z' },
        { from: 'contact', text: 'me busca no hospital; vc é um bot?', at: '2026-12-03T13:01:00.000Z' },
        { from: 'npc', text: 'Fechado, chefe.', at: '2026-12-03T13:02:00.000Z' },
      ],
    });
    const p = renderIntentPrompt(c);
    expect(p.user).not.toMatch(/n\.p\.c|bot/i);
    expect(p.user).toContain('falou umas coisas sem sentido');
    expect(p.user).toContain('me busca no hospital');
    expect(p.user).toContain('Fechado, chefe.');
  });
});
