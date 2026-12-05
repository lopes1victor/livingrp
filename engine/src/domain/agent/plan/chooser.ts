// Escolhedor do diretor político (ADR 0015 §7.1): o que a regra entrega à IA e o que volta dela.
// Puro e sem SDK: o motor (activity/politicsJob.ts) monta a entrada com as opções que a regra já
// validou, e o LLM (plan/llm/) só aponta uma delas e escreve o texto. Quem decide se a escolha vale
// é o `validatePlan` com as opções oferecidas (R19); quem decide se o texto vale é o
// `DirectorTextGuard` e o `ImmersionGuard`.

/** Uma opção como o LLM a vê: id, tipo, nível, lado e o resumo curto (sem número além do projeto). */
export interface DirectorChoiceOption {
  id: string;
  kind: string;
  level: number;
  stance: 'hostile' | 'support' | 'neutral';
  summary: string;
}

/** Faixas do NPC (ADR 0010 §9: a IA recebe faixas, nunca números). */
export interface DirectorBands {
  /** Hostilidade ao governador: 'nenhuma' a 'extrema'. */
  hostility: string;
  /** Apoio ao governador: 'nenhum', 'moderado' ou 'forte'. */
  support: string;
  /** Rancor e raiva do par NPC → governador. */
  grudge: string;
  anger: string;
  /** Pavio curto ou calmo. */
  temper: string;
}

export interface DirectorChoiceInput {
  /** O NPC que avalia (escopo `npc:` do orçamento). */
  citizenId: string;
  /** O evento sintético da avaliação (`politics.eval_due`): uma reserva por evento. */
  eventId: string;
  /** Instante virtual ISO (só o dia virtual vai ao registro de uso). */
  virtualAt: string;
  persona: { name: string; office: string; party: string };
  bands: DirectorBands;
  /** O fato que moveu o NPC, em uma frase (o projeto só pelo número). */
  fact: string;
  /**
   * O projeto do fato. O título foi escrito por outra pessoa (o jogador, um deputado): vai ao prompt
   * num bloco próprio, sanitizado, como dado; nunca entra na lista de nomes que o texto pode citar
   * (R3 da revisão da #134).
   */
  bill?: { number: number; title: string };
  /** As opções válidas (NOOP sempre existe e não vem na lista). */
  options: DirectorChoiceOption[];
}

/** Uma intenção crua devolvida pelo LLM, no formato do `PlanIntent` (o validatePlan confere). */
export interface DirectorProposedIntent {
  kind: string;
  [k: string]: unknown;
}

/** Por que o LLM não deu escolha: o motor cai nas regras e nos templates. */
export type DirectorFallback = 'budget_exhausted' | 'timeout' | 'api_error' | 'circuit_open' | 'refusal' | 'max_tokens' | 'schema_invalid';

export type DirectorChoice = { ok: true; intents: DirectorProposedIntent[] } | { ok: false; reason: DirectorFallback };

/** O escolhedor com LLM. Fala com o SDK e com o orçamento; nunca com o banco, a ponte ou o ledger. */
export interface DirectorChooser {
  readonly name: 'llm';
  choose(input: DirectorChoiceInput, signal?: AbortSignal): Promise<DirectorChoice>;
}
