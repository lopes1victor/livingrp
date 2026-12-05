// Resumo do mundo para o turno do agente (world_brief, emenda ao ADR 0004 §4.2): o que a pessoa
// sabe do momento pelo cargo que tem ou por ser público, em palavras e faixas, nunca em número cru que
// ela não teria. Módulo puro: tópicos permitidos por cargo (privacidade), faixas e o teto de tamanho.
// Quem lê o banco e monta os fatos é o motor (src/agent/worldBrief.ts).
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

/** Uma linha nunca passa disso (a linha maior é cortada com reticências). */
export const MAX_BRIEF_LINE = 180;

/**
 * As linhas que entram no contexto: só os tópicos do cargo, sem repetidas, por prioridade (empate:
 * ordem de chegada), até o teto de linhas e de caracteres. Linha que não cabe fica de fora e a
 * próxima (menor) ainda tenta.
 */
export function capBrief(facts: readonly BriefFact[], role: BriefRole, cap: BriefCap = DEFAULT_BRIEF_CAP): string[] {
  if (cap.maxItems <= 0 || cap.maxChars <= 0) return [];
  const allowed = BRIEF_ACCESS[role];
  const seen = new Set<string>();
  const ranked = facts
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => allowed.has(f.topic))
    .sort((a, b) => b.f.priority - a.f.priority || a.i - b.i);
  const out: string[] = [];
  let used = 0;
  for (const { f } of ranked) {
    if (out.length >= cap.maxItems) break;
    const clean = neutralize(f.text).trim();
    const line = clean.length > MAX_BRIEF_LINE ? `${clean.slice(0, MAX_BRIEF_LINE - 3).trimEnd()}...` : clean;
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
