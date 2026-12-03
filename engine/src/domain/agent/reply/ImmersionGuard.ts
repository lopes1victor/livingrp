// ImmersionGuard (ADR 0013 §3.3): filtro determinístico, sem IA, do que chega ao mundo.
// A pessoa não sabe que é uma personagem, nem que existe um servidor ou uma simulação.
// Função pura: recebe um texto e um modo e devolve as violações (ou lista vazia).
//
// Léxico versionado em `IMMERSION_LEXICON_VERSION`. Este arquivo é o único que pode conter os
// termos barrados: o teste IMM-01 varre prompts, templates e personas e deixa este fora.
import { normalizeText, stripAccents } from '../parser/rules/normalize.js';

export const IMMERSION_LEXICON_VERSION = 'immersion_lexicon_v1';

/** `output`: nível 1, nível 2 e autorreferência. `input`: só nível 1 e autorreferência. */
export type ImmersionMode = 'output' | 'input';

export interface ImmersionViolation {
  level: 1 | 2 | 'selfref';
  /** Termo do léxico (nunca o texto do usuário inteiro). */
  term: string;
}

/** Superfícies que contam rejeições (`immersion_guard_rejections_total{surface}`). */
export type ImmersionSurface = 'reply' | 'bark' | 'summary' | 'voice' | 'news' | 'notice' | 'memory';

/** Contador injetado por quem tem métricas; o módulo puro não guarda estado. */
export interface ImmersionMetricsSink {
  recordImmersionRejection(surface: ImmersionSurface): void;
}

// ---------------------------------------------------------------------------------------------
// Nível 1: sempre barrado.
// ---------------------------------------------------------------------------------------------
const LEVEL1_RE = new RegExp(
  `\\b(?:${[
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
    'rp',
    'fivem',
    'gta\\d*',
    'qbox',
    '(?:re)?spawn\\w*',
    'quarta parede',
    // fornecedores e modelos de IA
    'openai',
    'anthropic',
    'chat ?gpt',
    'gpt\\d*',
    'claude',
    'gemini',
    'copilot',
    'llama',
    'deepseek',
  ].join('|')})\\b`,
  'g',
);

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
const SELFREF: ReadonlyArray<{ term: string; re: RegExp }> = [
  {
    term: 'self_is_entity',
    re: /\b(?:eu so sou|eu sou|sou so|sou|tu es)\s+(?:so\s+)?(?:um|uma)\s+(?:npc|ia|ai|bot|robo|programa|maquina|personagem|simulacao)\b/,
  },
  {
    // "voce e uma maquina" é elogio comum em pt-BR: a máquina só reprova com "eu sou".
    term: 'you_are_entity',
    re: /\b(?:voce e|vc e|tu e|tu es|voces sao)\s+(?:so\s+)?(?:um|uma)\s+(?:npc|ia|ai|bot|robo|programa|personagem|simulacao)\b/,
  },
  {
    term: 'this_is_a_game',
    re: /\b(?:isso|isso aqui|aqui|tudo isso|este mundo|esse mundo|a vida)\s+(?:e so|e|eh|parece)\s+(?:um|uma)\s+(?:jogo|simulacao)\b/,
  },
];

/** Só no modo `input` (detecta a pergunta meta). Sem depender de "?" (a pontuação é removida). */
const INPUT_ONLY: ReadonlyArray<{ term: string; re: RegExp }> = [
  { term: 'are_you_real', re: /\b(?:voce|vc|tu)\s+(?:e|eh|es)\s+(?:de verdade|real|humano|humana)\b/ },
];

/** Texto sem pontuação, depois do `normalizeText` (sem acento, minúsculas, espaços colapsados). */
function plain(text: string): string {
  return normalizeText(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function checkImmersion(text: string, mode: ImmersionMode): ImmersionViolation[] {
  const out: ImmersionViolation[] = [];
  const s = plain(text);
  if (s.length === 0) return out;

  for (const m of s.matchAll(LEVEL1_RE)) out.push({ level: 1, term: m[0] });
  if (out.length === 0) {
    for (const form of looseForms(text)) {
      for (const term of LOOSE_TERMS) {
        if (form.includes(term)) out.push({ level: 1, term });
      }
    }
  }

  for (const { term, re } of SELFREF) if (re.test(s)) out.push({ level: 'selfref', term });
  if (mode === 'input') {
    for (const { term, re } of INPUT_ONLY) if (re.test(s)) out.push({ level: 'selfref', term });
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
  return isImmersionOk(label, 'output') ? label : fallback;
}
