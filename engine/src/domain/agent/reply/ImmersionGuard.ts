// ImmersionGuard (ADR 0013 §3.3): filtro determinístico, sem IA, do que chega ao mundo.
// A pessoa não sabe que é uma personagem, nem que existe um servidor ou uma simulação.
// Função pura: recebe um texto e um modo e devolve as violações (ou lista vazia).
//
// Léxico versionado em `IMMERSION_LEXICON_VERSION`. Este arquivo é o único que pode conter os
// termos barrados: o teste IMM-01 varre prompts, templates e personas e deixa este fora.
import { normalizeText, stripAccents } from '../parser/rules/normalize.js';

export const IMMERSION_LEXICON_VERSION = 'immersion_lexicon_v1';

/** `output`: nível 1, nível 2 e autorreferência. `input`: só nível 1 e autorreferência. */
export type ImmersionMode = 'output' | 'input' | 'label';
// `label`: rótulo vindo do jogador (nome salvo, lugar, contato). Só o nível 1 que vale em todo
// lugar: nomes próprios como Claude ou Llama, `rp` e colocações de lugar ("Bar do Jogador") passam.

export interface ImmersionViolation {
  level: 1 | 2 | 'selfref';
  /** Termo do léxico (nunca o texto do usuário inteiro). */
  term: string;
}

/** Superfícies que contam rejeições (`immersion_guard_rejections_total{surface}`). */
export type ImmersionSurface = 'reply' | 'bark' | 'summary' | 'voice' | 'news' | 'notice' | 'memory' | 'director';

/** Contador injetado por quem tem métricas; o módulo puro não guarda estado. */
export interface ImmersionMetricsSink {
  recordImmersionRejection(surface: ImmersionSurface): void;
}

// ---------------------------------------------------------------------------------------------
// Nível 1: sempre barrado.
// ---------------------------------------------------------------------------------------------
const LEVEL1_ALWAYS = [
  'npcs?',
  'nao jogaveis',
  'nao jogavel',
  'llms?',
  'prompts?',
  'chatbots?',
  'modelo de linguagem',
  'inteligencia artificial',
  'assistente virtual',
  'role ?play',
  'fivem',
  'gta\\d*',
  'qbox',
  '(?:re)?spawn\\w*',
  'quarta parede',
  // fornecedores e modelos de IA que não são nome de gente
  'openai',
  'anthropic',
  'chat ?gpt',
  'gpt\\d*',
  'deepseek',
];
/** Só na saída: `rp` solto é "relações públicas" e Claude/Gemini/Copilot/Llama são nomes próprios. */
const LEVEL1_OUTPUT_ONLY = ['rp', 'claude', 'gemini', 'copilot', 'llama'];
const mk = (terms: string[]) => new RegExp(`\\b(?:${terms.join('|')})\\b`, 'g');
const LEVEL1_ALWAYS_RE = mk(LEVEL1_ALWAYS);
const LEVEL1_OUTPUT_RE = mk([...LEVEL1_ALWAYS, ...LEVEL1_OUTPUT_ONLY]);

/** Termos que a comparação "frouxa" (n.p.c, np c, n9c) também procura; só no nível 1. */
const LOOSE_TERMS = ['npc', 'llm', 'gta', 'fivem', 'qbox'] as const;

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's' };

/** Junta letras soltas e fragmentos curtos ("n p c", "np c") e troca dígitos por letras. */
function looseForms(text: string): string[] {
  const raw = stripAccents(text).toLowerCase().replace(/[@$]/g, (c) => LEET[c] ?? c);
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  const mapped = tokens.map((t) => (/[a-z]/.test(t) && /\d/.test(t) ? t.replace(/\d/g, (d) => LEET[d] ?? d) : t));
  const runs: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= 2) runs.push(run.join(''));
    run = [];
  };
  for (const t of mapped) {
    if (t.length <= 2 && /^[a-z]+$/.test(t)) run.push(t);
    else flush();
  }
  flush();
  // Tokens com dígito trocado por letra entram também como palavra inteira.
  return [...runs, ...mapped.filter((t, i) => t !== tokens[i])];
}

// ---------------------------------------------------------------------------------------------
// Nível 2: só no modo `output`, a não ser que a ocorrência case uma colocação permitida.
// ---------------------------------------------------------------------------------------------
const LEVEL2_RE =
  /\b(?:jogos?|games?|jogador(?:es|a|as)?|players?|personagem|personagens|simulacao|simulacoes|simulad[oa]s?|simuladors?|simulador(?:es)?|servidor(?:es|a|as)?|servers?|bots?|scripts?|admins?|bugs?|lag)\b/g;

const GAME_NOT = '(?!(?:video|videogame|videogames|computador|pc|console|consoles|celular|online|rpg|mmo|eletronico|eletronicos|digital|mobile|virtual)\\b)';
const PREP = '(?:de|do|da|dos|das)';

/**
 * Colocações permitidas, ancoradas no início do termo. Cresce por PR, com teste (ADR §3.3).
 * Inclui `jogo do <time>` / `jogo de futebol` e afins de forma explícita.
 */
const ALLOWED: readonly RegExp[] = [
  // servidor público e afins
  /^servidor(?:es|a|as)? (?:publico|publica|publicos|publicas|municipal|municipais|estadual|estaduais|federal|federais)\b/,
  /^servidor(?:es|a|as)? (?:da|do|de|das|dos) (?:prefeitura|estado|governo|camara|assembleia|justica|saude|educacao|tribunal|municipio)\b/,
  // jogo de futebol, do bicho, de cartas...
  /^jogos? (?:de|do|da|dos|das) (?:futebol|bicho|cartas|baralho|tabuleiro|azar|truco|domino|damas|xadrez|bola|basquete|volei|sinuca|dados|bingo|poker|cintura|time|campeonato|copa|rodada|final|ontem|hoje|domingo|sabado|quarta|quinta|sexta|segunda|terca)\b/,
  // jogo do <time>, jogo da <equipe>: qualquer nome depois da preposição, menos jogo eletrônico
  new RegExp(`^jogos? (?:do|da|dos|das) ${GAME_NOT}[a-z]`),
  new RegExp(`^jogos? de ${GAME_NOT}[a-z]`),
  /^jogos? (?:limpo|duro|rapido|justo|sujo|decisivo|adiado|cancelado)\b/,
  // jogador do time, jogador de futebol
  new RegExp(`^jogador(?:es|a|as)? ${PREP} ${GAME_NOT}[a-z]`),
  // personagem da novela e afins
  /^personagem(?:ns)? (?:da|de|do|das|dos) (?:novela|filme|serie|livro|historia|desenho|quadrinhos?|teatro|peca|romance)\b/,
  // simulado de prova, simulação de incêndio
  /^simulad[oa]s? (?:do|da|de) (?:enem|vestibular|concurso|prova|escola|incendio|evacuacao|emergencia)\b/,
  /^simulacao (?:de|do) (?:incendio|evacuacao|emergencia|resgate)\b/,
  /^scripts? (?:do|da|de) (?:filme|novela|peca|teatro|serie)\b/,
];

// ---------------------------------------------------------------------------------------------
// Padrões de autorreferência (os dois modos; reprovam mesmo com colocação permitida).
// Todo padrão com o verbo `e` exige sujeito explícito: "trabalha na fabrica e uma maquina
// quebrou" não casa.
// ---------------------------------------------------------------------------------------------
const ENT = 'npc|ia|ai|bot|robo|personagem|simulacao|i a|a i';
// "vc e ia comigo?": `ia` sem artigo só é sigla no fim da frase (ou antes de "né/mesmo/hein"); no meio é o verbo.
const ENT_BARE = 'npc|bot|robo|i a|a i|ia(?=\\s*$|\\s+(?:ne|mesmo|hein)\\b)';
const SELFREF: ReadonlyArray<{ term: string; re: RegExp }> = [
  {
    // "sou uma maquina no volante" e "sou um programa de indio" são expressões comuns.
    term: 'self_is_entity',
    re: new RegExp(`\\b(?:eu so sou|eu sou|sou so|sou)\\s+(?:so\\s+)?(?:um|uma)\\s+(?:${ENT}|programa(?!\\s+de\\b))\\b`),
  },
  {
    // Com sujeito de 2ª pessoa colado ao verbo o artigo é opcional ("vc e IA", "voce eh robo").
    // "voce e uma maquina" é elogio comum em pt-BR e não entra.
    term: 'you_are_entity',
    re: new RegExp(
      `\\b(?:voce|vc|ce|tu|voces)\\s+(?:e|eh|es|sao)\\s+(?:so\\s+)?(?:(?:um|uma)\\s+(?:${ENT}|programa(?!\\s+de\\b))|(?:${ENT_BARE}))\\b`,
    ),
  },
  {
    term: 'this_is_a_game',
    re: new RegExp(
      `\\b(?:isso|isso aqui|aqui|tudo isso|este mundo|esse mundo|a vida)\\s+(?:e so|e|eh|parece)\\s+(?:um|uma)\\s+(?:(?:jogo|game)(?!\\s+(?:duro|limpo|rapido|justo|sujo|decisivo|adiado|cancelado|d[eoa]s?\\s+(?:cintura|futebol|cartas|bicho|baralho|tabuleiro|azar|truco|domino|damas|xadrez|bola|basquete|volei|sinuca|dados|bingo|poker|time|campeonato)))|simulacao)\\b`,
    ),
  },
];

/**
 * "Você é de verdade?" / "você é real". Só no `input` e por frase: com "?" aceita um enchimento
 * ("mesmo", "né"); sem "?" a frase tem de ser só isso. "Você é real mesmo, amigo" e "você é
 * humana demais" não são pergunta meta.
 */
const REAL_Q = /^(?:voce|vc|ce|tu)\s+(?:e|eh|es)\s+(?:de verdade|real|humano|humana)(?:\s+(?:mesmo|ne|hein))?$/;
const REAL_BARE = /^(?:voce|vc|ce|tu)\s+(?:e|eh|es)\s+(?:de verdade|real|humano|humana)$/;

/** "sou (só/apenas) uma assistente", sem complemento de profissão. */
const SELF_ASSISTANT_RE =
  /\b(?:eu so sou|eu sou|sou so|sou apenas|sou)\s+(?:so\s+|apenas\s+)?(?:um|uma)\s+assistente\b(?!\s+(?:de|da|do|dos|das|administrativ\w*|social|juridic\w*|tecnic\w*|pessoal|executiv\w*|medic\w*|contabil|financeir\w*))/;

interface Segment {
  text: string;
  /** Texto original da frase com a pontuação que a fecha. */
  raw: string;
  question: boolean;
}

const ELLIPSIS_MARK = '\u0001';
const ACRONYM_MARK = '\u0002';

/**
 * Frases e orações (., !, ?, ;, vírgula, quebra de linha), antes de qualquer normalização. Ponto
 * entre letras ("n.p.c", "i.a.") e reticências ("você é... um robô?") fazem parte da frase.
 */
function segments(text: string): Segment[] {
  const guarded = text
    .replace(/\.{2,}|…/g, (m) => ELLIPSIS_MARK.repeat(m.length))
    .replace(/(?<=\p{L})\.(?=\p{L})/gu, ACRONYM_MARK);
  const restore = (t: string) => t.replaceAll(ELLIPSIS_MARK, '.').replaceAll(ACRONYM_MARK, '.');
  const out: Segment[] = [];
  for (const m of guarded.matchAll(/([^.!?;,\n]*)([.!?;,\n]*)/g)) {
    if (m[0].length === 0) continue;
    out.push({ text: restore(m[1] ?? ''), raw: restore(m[0]), question: (m[2] ?? '').includes('?') });
  }
  return out;
}

function areYouReal(text: string): boolean {
  return segments(text).some((g) => {
    const t = plain(g.text);
    return g.question ? REAL_Q.test(t) : REAL_BARE.test(t);
  });
}

/** Texto sem pontuação, depois do `normalizeText` (sem acento, minúsculas, espaços colapsados). */
function plain(text: string): string {
  return normalizeText(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function checkImmersion(text: string, mode: ImmersionMode): ImmersionViolation[] {
  const out: ImmersionViolation[] = [];
  const s = plain(text);
  const l1 = mode === 'output' ? LEVEL1_OUTPUT_RE : LEVEL1_ALWAYS_RE;
  if (s.length === 0) return out;

  for (const m of s.matchAll(l1)) out.push({ level: 1, term: m[0] });
  if (out.length === 0) {
    for (const form of looseForms(text)) {
      for (const term of LOOSE_TERMS) {
        if (form.includes(term)) out.push({ level: 1, term });
      }
    }
  }

  if (mode !== 'label') {
    for (const { term, re } of SELFREF) if (re.test(s)) out.push({ level: 'selfref', term });
    if (mode === 'input' && areYouReal(text)) out.push({ level: 'selfref', term: 'are_you_real' });
    // Só na saída (texto livre da resposta): "sou uma assistente e não posso fingir". Profissão
    // ("assistente de enfermagem", "assistente administrativa") e o jogador falando de si passam.
    if (mode === 'output' && SELF_ASSISTANT_RE.test(s)) out.push({ level: 'selfref', term: 'self_is_assistant' });
  }

  if (mode === 'output') {
    for (const m of s.matchAll(LEVEL2_RE)) {
      const rest = s.slice(m.index);
      if (!ALLOWED.some((re) => re.test(rest))) out.push({ level: 2, term: m[0] });
    }
  }
  return out;
}

export function isImmersionOk(text: string, mode: ImmersionMode): boolean {
  return checkImmersion(text, mode).length === 0;
}

/**
 * Pergunta meta do jogador ("você é um NPC?", "isso é um jogo?"): só nível 1 e padrões de
 * autorreferência. Um "e aí" ou "eu ia te ligar" nunca cai aqui.
 */
export function isMetaQuestion(text: string): boolean {
  return checkImmersion(text, 'input').length > 0;
}

/**
 * Pedido misto ("me busca no hospital; aliás vc é um NPC?"): descarta só as frases meta e devolve
 * o resto. O deflect só vale quando não sobra nada (`rest` sem letra nem número).
 */
export function splitMeta(text: string): { rest: string; hadMeta: boolean; empty: boolean } {
  const kept: string[] = [];
  let hadMeta = false;
  for (const g of segments(text)) {
    if (g.text.trim().length > 0 && checkImmersion(g.raw, 'input').length > 0) hadMeta = true;
    else kept.push(g.raw);
  }
  if (!hadMeta) {
    // Nenhuma frase é meta, mas a mensagem inteira é (padrão que atravessa a pontuação).
    if (checkImmersion(text, 'input').length > 0) return { rest: '', hadMeta: true, empty: true };
    return { rest: text, hadMeta: false, empty: false };
  }
  const rest = kept.join('').replace(/^[\s.,;!?]+|[\s,;]+$/g, '').trim();
  return { rest, hadMeta: true, empty: !/[\p{L}\p{N}]/u.test(rest) };
}

export interface GuardedText {
  text: string;
  source: 'candidate' | 'template';
  rejected: boolean;
}

/**
 * Candidato (LLM, fala da cena, voz, notícia) só passa se o guard aprovar; senão, o template,
 * sem nova chamada à IA. A rejeição é contada sem o texto.
 */
export function guardedText(
  candidate: string | undefined,
  template: string,
  surface: ImmersionSurface,
  metrics?: ImmersionMetricsSink,
): GuardedText {
  if (candidate === undefined) return { text: template, source: 'template', rejected: false };
  if (isImmersionOk(candidate, 'output')) return { text: candidate.trim(), source: 'candidate', rejected: false };
  metrics?.recordImmersionRejection(surface);
  return { text: template, source: 'template', rejected: true };
}

/**
 * Rótulo que veio do jogador (nome salvo, lugar) vira texto do mundo: se o guard reprova, usa o
 * neutro. Nunca deixa um nome como "NPC" entrar em template.
 */
export function safeLabel(label: string | undefined, fallback: string): string {
  if (label === undefined) return fallback;
  return isImmersionOk(label, 'label') ? label : fallback;
}
