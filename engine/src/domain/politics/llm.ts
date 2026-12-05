// O que o diretor entrega ao escolhedor com LLM e como confere o texto que volta (ADR 0015 §7.1,
// §7.4). Puro e sem SDK: só os tipos de `domain/agent/plan` (a regra nunca alcança o SDK, DIR-T23).
// A IA recebe faixas, nunca números (ADR 0010 §9); o id de cada opção é o mesmo que a regra grava.
import type { DirectorBands, DirectorChoiceInput, DirectorFallback } from '../agent/plan/chooser.js';
import { checkDirectorText, type DirectorTextViolation } from '../agent/plan/DirectorTextGuard.js';
import { isImmersionOk, type ImmersionMetricsSink } from '../agent/reply/ImmersionGuard.js';
import type { AngerBand, GrudgeBand } from '../agent/social/tone.js';
import { FIRST_F, FIRST_M, LAST } from '../population/generator.js';
import { DIR_FORMULA } from './config.js';
import type { DirOption } from './options.js';
import type { Holder, TriggerFacts } from './select.js';
import { roleOf } from './templates.js';

const HOSTILITY = ['nenhuma', 'baixa', 'moderada', 'alta', 'muito alta', 'extrema'] as const;
const SUPPORT = ['nenhum', 'moderado', 'forte'] as const;
const GRUDGE: Record<GrudgeBand, string> = { none: 'nenhum', resentful: 'ressentido', bitter: 'amargo' };
const ANGER: Record<AngerBand, string> = { calm: 'calmo', irritated: 'irritado', furious: 'furioso' };

/** Faixas do NPC: a hostilidade pelos limiares do §5.3, o resto pelas faixas do tom e do temperamento. */
export function directorBands(b: { net: number; supportLevel: number; grudge: GrudgeBand; anger: AngerBand; temper: number }): DirectorBands {
  const passed = DIR_FORMULA.thresholds.filter((t) => b.net >= t).length;
  return {
    hostility: HOSTILITY[Math.min(passed, HOSTILITY.length - 1)]!,
    support: SUPPORT[Math.max(0, Math.min(b.supportLevel, SUPPORT.length - 1))]!,
    grudge: GRUDGE[b.grudge],
    anger: ANGER[b.anger],
    temper: b.temper >= 65 ? 'pavio curto' : b.temper <= 35 ? 'calmo' : 'equilibrado',
  };
}

/**
 * O fato que moveu o NPC, numa frase sem número além do projeto. O título do projeto não entra na
 * frase: vai num bloco próprio do prompt, sanitizado (R3 da revisão da #134).
 */
export function factSentence(f: TriggerFacts): string {
  const bill = f.bill ? `o PL ${f.bill.number}` : null;
  switch (f.trigger.kind) {
    case 'bill_event':
      return bill ? `Houve novidade sobre ${bill} na Assembleia.` : 'Houve novidade sobre um projeto na Assembleia.';
    case 'decree':
      return 'O governador publicou um decreto que mexe nas contas do estado.';
    case 'rating':
      return f.ratingSteps >= 0 ? 'A nota de crédito do estado subiu.' : 'A nota de crédito do estado caiu.';
    case 'poll':
      return 'Saiu uma pesquisa nova de aprovação do governador.';
    case 'commitment_due':
      return 'Venceu o prazo de um compromisso entre o governador e esta pessoa.';
    case 'act':
      return 'Outro político fez um movimento que envolve esta pessoa.';
  }
}

/** A entrada do escolhedor: as opções que a regra já validou, com os mesmos ids gravados. */
export function directorChoiceInput(a: {
  citizenId: string;
  eventId: string;
  at: Date;
  actor: Holder;
  bands: DirectorBands;
  facts: TriggerFacts;
  options: readonly DirOption[];
}): DirectorChoiceInput {
  return {
    citizenId: a.citizenId,
    eventId: a.eventId,
    virtualAt: a.at.toISOString(),
    persona: { name: a.actor.name, office: roleOf(a.actor).replace(/^(o|a) /, ''), party: a.actor.party.code },
    bands: a.bands,
    fact: factSentence(a.facts),
    ...(a.facts.bill ? { bill: { number: a.facts.bill.number, title: a.facts.bill.title } } : {}),
    options: a.options.map((o) => ({ id: o.id, kind: o.kind, level: o.level, stance: o.stance, summary: o.summary })),
  };
}

/** Rótulo do `dir_chooser_total{by}` (§11) quando o LLM foi pedido. */
export type ChooserOutcome = 'llm' | 'llm_rejected' | 'llm_timeout' | 'budget' | 'llm_error';

export function fallbackOutcome(reason: DirectorFallback): ChooserOutcome {
  if (reason === 'timeout') return 'llm_timeout';
  if (reason === 'budget_exhausted') return 'budget';
  // A resposta veio e não serviu (recusa, JSON fora do formato, corte por tamanho): rejeitada.
  if (reason === 'refusal' || reason === 'schema_invalid' || reason === 'max_tokens') return 'llm_rejected';
  return 'llm_error';
}

export type LlmTextViolation = 'immersion' | DirectorTextViolation;

export interface LlmTextResult {
  /** O texto que vale: o do LLM aprovado ou o template. */
  text: string;
  source: 'llm' | 'template';
  /** Violações quando o texto do LLM foi reprovado (vazio quando passou ou não veio texto). */
  rejected: LlmTextViolation[];
}

/**
 * O texto do LLM passa pelo ImmersionGuard (modo `output`) e depois pelo DirectorTextGuard (§7.4).
 * Reprovado: o template, sem nova chamada; a rejeição conta em
 * `immersion_guard_rejections_total{surface="director"}`, sem o texto.
 */
export function guardDirectorText(a: {
  candidate: string | undefined;
  template: string;
  option: DirOption;
  actor: Holder;
  facts: TriggerFacts;
  /** Nomes de pessoas do mundo (os titulares de cargo); a lista da população é somada aqui. */
  worldNames?: readonly string[];
  metrics?: ImmersionMetricsSink;
}): LlmTextResult {
  const cand = a.candidate?.trim();
  if (!cand) return { text: a.template, source: 'template', rejected: [] };
  const p = a.option.params;
  const numbers = new Set<number>();
  for (const n of [a.facts.bill?.number, p.bill_number, p.against_bill]) {
    if (n !== undefined && n !== null && Number.isFinite(Number(n))) numbers.add(Number(n));
  }
  for (const m of a.option.summary.matchAll(/\d+/g)) numbers.add(Number(m[0]));
  // Nomes que o texto pode citar: o do ator e os do resumo e dos parâmetros da opção. O título do
  // projeto (escrito por outra pessoa) não entra: o texto cita o projeto pelo número (R3 da #134).
  const names = [a.actor.name, a.option.summary, ...((p.target_names as string[] | undefined) ?? [])];
  // Nomes de pessoa conhecidos, para pegar o nome escrito em minúsculas (R2 da #134).
  const knownNames = [...FIRST_F, ...FIRST_M, ...LAST, ...(a.worldNames ?? [])];
  const rejected: LlmTextViolation[] = [];
  if (!isImmersionOk(cand, 'output')) rejected.push('immersion');
  rejected.push(...checkDirectorText({ text: cand, kind: a.option.kind, numbers: [...numbers], names, knownNames }));
  if (rejected.length === 0) return { text: cand, source: 'llm', rejected };
  a.metrics?.recordImmersionRejection('director');
  return { text: a.template, source: 'template', rejected };
}
