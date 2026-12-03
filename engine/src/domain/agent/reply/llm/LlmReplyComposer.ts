// LlmReplyComposer (ADR 0004 §6): põe em palavras a Decision já gravada, com structured output
// `{ text }`, sob o mesmo cliente, modelo e orçamento do parser (purpose = 'reply').
// Não decide nada e não acessa banco, HTTP do motor nem a ponte (ARC-01): recebe dados e devolve
// um candidato, que o motor ainda passa pelo ReplyGuard e pelo ImmersionGuard.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { AiBudget, AiReservation } from '../../budget/AiBudget.js';
import type { LlmConfig, LlmMessagesClient } from '../../parser/llm/LlmIntentParser.js';
import type { CircuitBreaker } from '../../parser/llm/CircuitBreaker.js';
import { silentLogger, type AgentLogger } from '../../parser/IntentParser.js';
import type { ReplyCandidate, ReplyComposeInput, ReplyFallback, ReplyTextComposer } from '../compose.js';
import { estimateReplyTokens, renderReplyPrompt } from './prompt.js';

/** Teto de saída da resposta: 280 caracteres cabem com folga; o raciocínio, se houver, também conta. */
export const REPLY_MAX_TOKENS = 1024;

/**
 * Texto e a posição dele sobre ir até o contato. O stance é conferido contra a Decision e o plano
 * (checkStance) antes do ReplyGuard: decline/clarify/conversa/contraproposta sem ida real não
 * aceitam coming; aceite com tarefa de movimento não aceita not_coming.
 */
export const ReplyWire = z.object({ text: z.string(), stance: z.enum(['coming', 'not_coming', 'neutral']) });
const zodFormat = zodOutputFormat(ReplyWire);

type ReplyParseResult = { ok: true; value: z.infer<typeof ReplyWire> } | { ok: false; error: string };

/** Não lança no JSON inválido: o `usage` da resposta precisa ser contabilizado (como no parser). */
export const REPLY_OUTPUT_FORMAT = {
  ...zodFormat,
  parse(content: string): ReplyParseResult {
    try {
      return { ok: true, value: zodFormat.parse(content) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export class LlmReplyComposer implements ReplyTextComposer {
  readonly name = 'llm' as const;

  constructor(
    private readonly client: LlmMessagesClient,
    private readonly cfg: LlmConfig,
    private readonly budget: AiBudget,
    private readonly breaker: CircuitBreaker,
    private readonly log: AgentLogger = silentLogger,
  ) {}

  async compose(input: ReplyComposeInput, signal?: AbortSignal): Promise<ReplyCandidate> {
    if (this.breaker.isOpen()) return { ok: false, reason: 'circuit_open' };
    const prompt = renderReplyPrompt(input);
    const maxTokens = Math.min(this.cfg.maxTokens, REPLY_MAX_TOKENS);

    let reservation: AiReservation | null;
    try {
      reservation = await this.budget.tryReserve({
        citizenId: input.npc_citizen_id,
        purpose: 'reply',
        estimatedInput: estimateReplyTokens(prompt),
        maxOutput: maxTokens,
        inboundEventId: input.inbound_event_id,
        model: this.cfg.model,
        virtualAt: input.now_virtual,
      });
    } catch (err) {
      this.log.error({ err, decision_id: input.decision_id }, 'orçamento de IA indisponível; resposta pelo template');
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
            format: REPLY_OUTPUT_FORMAT,
            ...(this.cfg.effort ? { effort: this.cfg.effort } : {}),
          },
        },
        { timeout: this.cfg.timeoutMs, maxRetries: this.cfg.maxRetries, ...(signal ? { signal } : {}) },
      );
      responded = true;
      await this.budget.commit(reservation, res.usage);
      committed = true;
      if (res.stop_reason === 'refusal') return { ok: false, reason: 'refusal' };
      if (res.stop_reason === 'max_tokens' || !res.parsed_output) return { ok: false, reason: 'max_tokens' };
      if (!res.parsed_output.ok) return { ok: false, reason: 'schema_invalid' };
      this.breaker.success();
      return { ok: true, text: res.parsed_output.value.text, stance: res.parsed_output.value.stance };
    } catch (err) {
      const reason: ReplyFallback =
        err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError ? 'timeout' : 'api_error';
      if (!committed) {
        // Resposta recebida e falha só ao lançar o uso: o gasto aconteceu, fica o estimado.
        if (reason === 'timeout' || responded) await this.budget.commitEstimated(reservation);
        else await this.budget.release(reservation);
      }
      this.breaker.failure();
      this.log.warn({ err, reason, decision_id: input.decision_id }, 'llm reply composer fallback');
      return { ok: false, reason };
    }
  }
}
