// LlmDirectorChooser (ADR 0015 §7.1, §8): o LLM recebe as opções que a regra já montou e as faixas do
// NPC e devolve UMA intenção (o id de uma opção, ou NOOP) com o texto do ato. Não cria opção, não
// muda parâmetro e não toca no banco, na ponte nem no ledger (ARC-01): devolve um candidato, que o
// motor passa pelo `validatePlan` (R19), pelo `ImmersionGuard` e pelo `DirectorTextGuard`.
// Orçamento: purpose 'plan' com o subescopo `director:global` (global → plan:global → director:global
// → npc), uma reserva por evento da avaliação. Toda saída fecha a reserva (commit, estimado ou
// devolução): nenhuma fica aberta.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { AiBudget, AiReservation } from '../../budget/AiBudget.js';
import type { CircuitBreaker } from '../../parser/llm/CircuitBreaker.js';
import type { LlmConfig, LlmMessagesClient } from '../../parser/llm/LlmIntentParser.js';
import { silentLogger, type AgentLogger } from '../../parser/IntentParser.js';
import type { DirectorChoice, DirectorChoiceInput, DirectorChooser, DirectorFallback, DirectorProposedIntent } from '../chooser.js';
import { estimateDirectorTokens, renderDirectorPrompt } from './prompt.js';

/** Teto de saída da escolha (§8.1: 300 tokens de referência; o raciocínio, se houver, também conta). */
export const DIRECTOR_MAX_TOKENS = 1024;

/**
 * O formato plano que o LLM preenche (structured outputs não aceitam união discriminada). O
 * mapeamento abaixo produz a intenção crua no formato do `PlanIntent`; quem confere é o validatePlan.
 */
export const DirectorWire = z.object({
  intents: z.array(z.object({ kind: z.string(), option_id: z.string().nullable(), text: z.string().nullable() })),
});
type DirectorWireT = z.infer<typeof DirectorWire>;
const zodFormat = zodOutputFormat(DirectorWire);

type WireParseResult = { ok: true; value: DirectorWireT } | { ok: false; error: string };

/** Não lança no JSON inválido: o `usage` da resposta precisa ser contabilizado. */
export const DIRECTOR_OUTPUT_FORMAT = {
  ...zodFormat,
  parse(content: string): WireParseResult {
    try {
      return { ok: true, value: zodFormat.parse(content) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

/** Wire → intenções cruas (sem chave nula: o PlanIntent é `strict`). */
export function wireToIntents(w: DirectorWireT): DirectorProposedIntent[] {
  return w.intents.map((i) => {
    const out: DirectorProposedIntent = { kind: i.kind };
    if (i.option_id !== null) out.option_id = i.option_id;
    if (i.text !== null && i.text.trim() !== '') out.text = i.text.trim();
    return out;
  });
}

export class LlmDirectorChooser implements DirectorChooser {
  readonly name = 'llm' as const;

  constructor(
    private readonly client: LlmMessagesClient,
    private readonly cfg: LlmConfig,
    private readonly budget: AiBudget,
    private readonly breaker: CircuitBreaker,
    private readonly log: AgentLogger = silentLogger,
  ) {}

  async choose(input: DirectorChoiceInput, signal?: AbortSignal): Promise<DirectorChoice> {
    if (this.breaker.isOpen()) return { ok: false, reason: 'circuit_open' };
    const prompt = renderDirectorPrompt(input);
    const maxTokens = Math.min(this.cfg.maxTokens, DIRECTOR_MAX_TOKENS);

    let reservation: AiReservation | null;
    try {
      reservation = await this.budget.tryReserve({
        citizenId: input.citizenId,
        purpose: 'plan',
        scope: 'director',
        estimatedInput: estimateDirectorTokens(prompt),
        maxOutput: maxTokens,
        inboundEventId: input.eventId,
        model: this.cfg.model,
        virtualAt: input.virtualAt,
      });
    } catch (err) {
      this.log.error({ err, event_id: input.eventId }, 'diretor: orçamento de IA indisponível; escolha pela regra');
      reservation = null;
    }
    if (!reservation) return { ok: false, reason: 'budget_exhausted' };

    let committed = false;
    let responded = false;
    try {
      const res = await this.client.messages.parse(
        {
          model: this.cfg.model,
          max_tokens: maxTokens,
          system: prompt.system,
          messages: [{ role: 'user', content: prompt.user }],
          output_config: {
            format: DIRECTOR_OUTPUT_FORMAT,
            ...(this.cfg.effort ? { effort: this.cfg.effort } : {}),
          },
        },
        // Uma tentativa só: o prazo do diretor (LW_DIR_LLM_TIMEOUT_MS) vem pelo signal e pelo timeout.
        { timeout: this.cfg.timeoutMs, maxRetries: 0, ...(signal ? { signal } : {}) },
      );
      responded = true;
      await this.budget.commit(reservation, res.usage);
      committed = true;
      if (res.stop_reason === 'refusal') return { ok: false, reason: 'refusal' };
      if (res.stop_reason === 'max_tokens' || !res.parsed_output) return { ok: false, reason: 'max_tokens' };
      if (!res.parsed_output.ok) return { ok: false, reason: 'schema_invalid' };
      this.breaker.success();
      return { ok: true, intents: wireToIntents(res.parsed_output.value) };
    } catch (err) {
      const reason: DirectorFallback =
        err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError ? 'timeout' : 'api_error';
      if (!committed) {
        // Resposta recebida e falha só ao lançar o uso: o gasto aconteceu, fica o estimado.
        if (reason === 'timeout' || responded) await this.budget.commitEstimated(reservation);
        else await this.budget.release(reservation);
      }
      this.breaker.failure();
      this.log.warn({ err, reason, event_id: input.eventId }, 'diretor: escolha do LLM caiu para a regra');
      return { ok: false, reason };
    }
  }
}
