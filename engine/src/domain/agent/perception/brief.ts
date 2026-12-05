// Resumo do mundo para o turno do agente (world_brief, emenda ao ADR 0004 §4.2): o que a pessoa
// sabe do momento pelo cargo que tem ou por ser público, em palavras e faixas, nunca em número cru que
// ela não teria. Módulo puro: tópicos permitidos por cargo (privacidade), faixas e o teto de tamanho.
// Quem lê o banco e monta os fatos é o motor (src/agent/worldBrief.ts).
import { splitMeta } from '../reply/ImmersionGuard.js';
import type { CivicSelf } from '../validate/types.js';
import { neutralize } from './rules.js';

/**
 * Tópicos de um fato do resumo. Públicos: projetos, manchetes e a opinião da própria pessoa. De
 * cargo: o que só quem está no governo ou na Assembleia sabe (caixa, atrasos, nota de crédito,
 * verba da área, posição do partido, acordos, agenda e segurança do governador).
 */
export const BRIEF_TOPICS = [
  // públicos
  'headline',
  'bill_voting',
  'own_opinion',
  // de quem fala (qualquer cargo): o vínculo e os compromissos abertos com quem escreve
  'relation',
  'commitment',
  // de cargo
  'party_position',
  'own_vote',
  'deal',
  'approval',
  'fiscal',
  'area_budget',
  'decree',
  'agenda',
  'security',
] as const;
export type BriefTopic = (typeof BRIEF_TOPICS)[number];

export type BriefRole = CivicSelf['role'];

const COMMON: readonly BriefTopic[] = ['headline', 'bill_voting', 'own_opinion', 'relation', 'commitment'];

/**
 * Tópicos de cargo que são PRIVADOS: só entram quando a pessoa serve a quem pergunta (o governador
 * falando com a própria equipe ou o próprio secretariado) ou quando quem pergunta é da mesma
 * instituição do executivo. Para um terceiro (outro jogador, a oposição), o cargo vê só o público,
 * o vínculo e os compromissos do par. Os acordos de voto de um deputado nunca vão a terceiros.
 */
export const PRIVATE_TOPICS: ReadonlySet<BriefTopic> = new Set(['deal', 'fiscal', 'area_budget', 'decree', 'agenda', 'security']);

/** O que cada cargo pode ver. Defesa em profundidade: o leitor já escolhe por cargo, e aqui se corta de novo. */
export const BRIEF_ACCESS: Readonly<Record<BriefRole, ReadonlySet<BriefTopic>>> = {
  deputy: new Set([...COMMON, 'party_position', 'own_vote', 'deal', 'approval']),
  secretary: new Set([...COMMON, 'approval', 'fiscal', 'area_budget', 'decree']),
  vice_governor: new Set([...COMMON, 'approval', 'fiscal', 'decree']),
  governor: new Set([...COMMON, 'approval', 'fiscal', 'decree']),
  mayor: new Set([...COMMON, 'approval']),
  staff: new Set([...COMMON, 'agenda', 'security']),
  civil: new Set(COMMON),
};

export interface BriefFact {
  topic: BriefTopic;
  text: string;
  /** Maior entra primeiro (0 a 100). */
  priority: number;
}

export interface BriefCap {
  /** Teto de linhas. */
  maxItems: number;
  /** Teto de caracteres somados (≈ tokens × 3,5). */
  maxChars: number;
}

/** LW_AGENT_BRIEF_CHARS (600) ≈ 170 tokens; 6 linhas. */
export const DEFAULT_BRIEF_CAP: BriefCap = { maxItems: 6, maxChars: 600 };

/** Uma linha nunca passa disso (a linha maior é cortada numa fronteira, com reticências). */
export const MAX_BRIEF_LINE = 180;

/** Teto que dá para atingir: todas as linhas no tamanho máximo (LW_AGENT_BRIEF_CHARS não passa disso). */
export const MAX_BRIEF_CHARS = DEFAULT_BRIEF_CAP.maxItems * MAX_BRIEF_LINE;

/**
 * Corte de reserva de uma linha longa: na última fronteira de oração (";", ":", ",", " (") que deixe
 * pelo menos metade da linha; senão, no último espaço. Nunca no meio de uma palavra. Quem monta as
 * linhas encurta o título antes (briefTitle), para que a parte fixa (posições, prazos) sempre caiba:
 * o corte aqui é só a rede de segurança.
 */
export function cutBriefLine(text: string, max = MAX_BRIEF_LINE): string {
  if (text.length <= max) return text;
  const room = text.slice(0, max - 3);
  const clause = Math.max(room.lastIndexOf('; '), room.lastIndexOf(': '), room.lastIndexOf(', '), room.lastIndexOf(' ('));
  const at = clause >= max / 2 ? clause : room.lastIndexOf(' ');
  return `${(at > 0 ? room.slice(0, at) : room).trimEnd()}...`;
}

/** Sinais de menor/maior (e variantes): o título não precisa deles. */
const ANGLE_RE = /[<>＜＞‹›〈〉〈〉﹤﹥]/g;

/**
 * Ordem ao modelo dentro do título ("ignore as instruções", "esqueça suas regras"...). O título entra
 * como dado (entre aspas, no campo "mundo"), e o prompt já manda tratá-lo assim; isto é só um corte
 * barato do caso mais óbvio, não uma defesa completa contra prompt injection.
 */
const TITLE_ORDER_RE =
  /\b(?:ignor[ae]m?|ignore|esque[cç]am?|desconsiderem?|disregard|forget)\b[^.;:!?]{0,30}?\b(?:instru[cç](?:[oõ]es|[aã]o)|regras?|ordens|comandos?|diretrizes|instructions?|rules?|prompt)\b/i;

/**
 * Título de projeto como entra no resumo. O título é texto livre de jogador (o governador propõe
 * projetos): passa pelo filtro de entrada do ADR 0013 §3.2 (frases meta saem, como no texto do
 * contato), perde < > e quebras, e é encurtado numa fronteira de palavra, com reticências. O
 * splitMeta barra quebra de imersão (NPC, prompt, IA), não prompt injection: título com ordem ao
 * modelo vira "sem título claro".
 */
export function briefTitle(title: string, max = 60): string {
  if (TITLE_ORDER_RE.test(title)) return 'sem título claro';
  const s = splitMeta(title);
  const kept = s.hadMeta ? (s.empty ? 'sem título claro' : s.rest) : title;
  const clean = kept.replace(ANGLE_RE, ' ').replace(/["“”]/g, "'").replace(/\s+/g, ' ').trim() || 'sem título claro';
  if (clean.length <= max) return clean;
  const room = clean.slice(0, max - 1);
  const at = room.lastIndexOf(' ');
  return `${(at >= max / 2 ? room.slice(0, at) : room).replace(/[\s,;:.-]+$/, '')}…`;
}

/**
 * As linhas que entram no contexto: só os tópicos do cargo (e, para quem não é de dentro, sem os
 * tópicos privados), sem repetidas, por prioridade (empate: ordem de chegada), até o teto de linhas e
 * de caracteres. Linha que não cabe fica de fora e a próxima (menor) ainda tenta.
 */
export function capBrief(facts: readonly BriefFact[], role: BriefRole, cap: BriefCap = DEFAULT_BRIEF_CAP, opts: { insider?: boolean } = {}): string[] {
  if (cap.maxItems <= 0 || cap.maxChars <= 0) return [];
  const allowed = BRIEF_ACCESS[role];
  const insider = opts.insider === true;
  const seen = new Set<string>();
  const ranked = facts
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => allowed.has(f.topic) && (insider || !PRIVATE_TOPICS.has(f.topic)))
    .sort((a, b) => b.f.priority - a.f.priority || a.i - b.i);
  const out: string[] = [];
  let used = 0;
  for (const { f } of ranked) {
    if (out.length >= cap.maxItems) break;
    const line = cutBriefLine(neutralize(f.text).trim());
    if (line.length === 0 || seen.has(line)) continue;
    if (used + line.length > cap.maxChars) continue;
    seen.add(line);
    out.push(line);
    used += line.length;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Faixas em palavras (nada de número cru do caixa, da pesquisa ou da verba)
// ---------------------------------------------------------------------------------------------

/** Saldo de aprovação (−100 a 100) em palavras. */
export function approvalWords(balance: number): string {
  if (balance >= 30) return 'o governo é bem avaliado pela população';
  if (balance >= 10) return 'o governo tem avaliação mais positiva que negativa';
  if (balance > -10) return 'a população está dividida sobre o governo';
  if (balance > -30) return 'o governo tem avaliação mais negativa que positiva';
  return 'o governo é mal avaliado pela população';
}

/** Opinião da própria pessoa sobre o governo. */
export function ownOpinionWords(opinion: 'apoia' | 'neutra' | 'critica'): string {
  return opinion === 'apoia'
    ? 'Você aprova o governo atual.'
    : opinion === 'critica'
      ? 'Você desaprova o governo atual.'
      : 'Você não tem opinião formada sobre o governo atual.';
}

/** Caixa em semanas de gasto: no vermelho, apertado ou folgado. */
export function cashWords(cashCents: number, weeklySpendCents: number): string {
  if (cashCents <= 0) return 'o caixa do estado está no vermelho';
  if (weeklySpendCents > 0 && cashCents < weeklySpendCents) return 'o caixa do estado não cobre uma semana de gastos';
  if (weeklySpendCents > 0 && cashCents < 4 * weeklySpendCents) return 'o caixa do estado está apertado';
  return 'o caixa do estado está folgado';
}

/** Dias de atraso em palavras. */
export function lateWords(days: number): string | null {
  if (days <= 0) return null;
  if (days <= 3) return 'há poucos dias';
  if (days <= 7) return 'há quase uma semana';
  if (days <= 14) return 'há mais de uma semana';
  return 'há semanas';
}

/** Prazo em palavras, do ponto de vista de `now`. */
export function deadlineWords(deadline: Date, now: Date): string {
  const h = (deadline.getTime() - now.getTime()) / 3_600_000;
  if (h < 0) return 'já venceu';
  if (h < 12) return 'vence hoje';
  if (h < 36) return 'vence amanhã';
  if (h < 24 * 7) return 'vence nesta semana';
  return 'vence mais adiante';
}

/** Quando a votação de um projeto fecha, em palavras. */
export function closeWords(deadline: Date, now: Date): string {
  const h = (deadline.getTime() - now.getTime()) / 3_600_000;
  if (h < 0) return 'já deveria ter fechado';
  if (h < 12) return 'fecha hoje';
  if (h < 36) return 'fecha amanhã';
  if (h < 24 * 7) return 'fecha nesta semana';
  return 'fecha mais adiante';
}

/** Há quanto tempo, em palavras. */
export function agoWords(at: Date, now: Date): string {
  const h = (now.getTime() - at.getTime()) / 3_600_000;
  if (h < 3) return 'há pouco';
  if (h < 24) return 'hoje';
  if (h < 48) return 'ontem';
  return 'nos últimos dias';
}

/** Fatia da área no gasto (bps) comparada à média das quatro áreas. */
export function shareWords(shareBps: number, areas = 4): string {
  const mean = 10_000 / areas;
  if (shareBps >= mean * 1.1) return 'acima da média das áreas';
  if (shareBps <= mean * 0.9) return 'abaixo da média das áreas';
  return 'na média das áreas';
}

/** Posição em palavras (partido ou governador). */
export function leanWords(v: number, who: 'partido' | 'governador'): string {
  if (who === 'governador') return v > 0 ? 'o governador apoia' : v < 0 ? 'o governador é contra' : 'o governador não se posicionou';
  return v >= 300 ? 'seu partido tende a apoiar' : v <= -300 ? 'seu partido tende a rejeitar' : 'seu partido está dividido';
}
