// LlmIntentParser (ADR 0004 §5.2): Claude via @anthropic-ai/sdk com structured outputs
// (`messages.parse` + `zodOutputFormat`). É opcional e sempre recai no parser por regras.
// Este módulo NÃO acessa banco, HTTP do motor nem a ponte: recebe dados e devolve valores
// (teste de arquitetura ARC-01).
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { ZodError } from 'zod';
import type { FallbackReason, ParsedTurn } from '../../intent.js';
import type { AiBudget, AiReservation } from '../../budget/AiBudget.js';
import { silentLogger, type AgentLogger, type IntentParser, type ParseInput } from '../IntentParser.js';
import type { CircuitBreaker } from './CircuitBreaker.js';
import { estimateTokens, renderIntentPrompt } from './prompt.js';
import { LlmTurnWire, WireMappingError, wireToParsedTurn } from './wire.js';

export type LlmEffort = NonNullable<Anthropic.Messages.OutputConfig['effort']>;

export interface LlmConfig {
  /** LW_LLM_MODEL — obrigatório; nunca hard-coded. */
  model: string;
  /** LW_LLM_MAX_TOKENS (inclui tokens de raciocínio — ajustar junto com effort). */
  maxTokens: number;
  /** LW_LLM_TIMEOUT_MS — timeout por tentativa do SDK. */
  timeoutMs: number;
  /** LW_LLM_MAX_RETRIES — o SDK repete 408/409/429/5xx/conexão. */
  maxRetries: number;
  /** LW_LLM_EFFORT (opcional; omitido se vazio). */
  effort?: LlmEffort;
}

/** Só o que o parser usa do cliente; facilita injetar um cliente falso nos testes. */
export interface LlmMessagesClient {
  messages: { parse: Anthropic['messages']['parse'] };
}

type WireParseResult = { ok: true; value: LlmTurnWire } | { ok: false; error: string };

const zodFormat = zodOutputFormat(LlmTurnWire);

/**
 * Formato de saída que NÃO lança quando o JSON não bate com o wire schema: o SDK chama
 * `parse` dentro de `messages.parse`, e um throw ali perderia o `usage` da resposta, que
 * precisa ser contabilizado mesmo quando o wire é inválido (CAU-05).
 */
export const WIRE_OUTPUT_FORMAT = {
  ...zodFormat,
  parse(content: string): WireParseResult {
    try {
      return { ok: true, value: zodFormat.parse(content) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export class LlmIntentParser implements IntentParser {
  readonly name = 'llm' as const;

  constructor(
    private readonly client: LlmMessagesClient,
    private readonly cfg: LlmConfig,
    private readonly fallback: IntentParser,
    private readonly budget: AiBudget,
    private readonly breaker: CircuitBreaker,
    private readonly log: AgentLogger = silentLogger,
    /** Governo ligado: o prompt ensina o pedido de voto (ask_support com objeto vote). */
    private readonly gov: boolean = false,
  ) {}

  /** Disjuntor aberto: o próximo turno cai nas regras sem chamar o LLM. */
  unavailable(): boolean {
    return this.breaker.isOpen();
  }

  async parse(input: ParseInput): Promise<ParsedTurn> {
    if (this.breaker.isOpen()) return this.degrade(input, 'circuit_open');
    const prompt = renderIntentPrompt(input.context, { gov: this.gov });

    let reservation: AiReservation | null;
    try {
      reservation = await this.budget.tryReserve({
        citizenId: input.context.npc.citizen_id,
        purpose: 'intent',
        estimatedInput: estimateTokens(prompt),
        maxOutput: this.cfg.maxTokens,
        inboundEventId: input.inbound_event_id,
        model: this.cfg.model,
        virtualAt: input.context.now_virtual,
      });
    } catch (err) {
      this.log.error({ err, event: input.inbound_event_id }, 'orçamento de IA indisponível; usando regras');
      reservation = null;
    }
    if (!reservation) return this.degrade(input, 'budget_exhausted');

    let committed = false;
    try {
      const res = await this.client.messages.parse(
        {
          model: this.cfg.model,
          max_tokens: this.cfg.maxTokens,
          system: prompt.system, // estável → cacheável
          messages: [{ role: 'user', content: prompt.user }],
          output_config: {
            format: WIRE_OUTPUT_FORMAT,
            ...(this.cfg.effort ? { effort: this.cfg.effort } : {}),
          },
        },
        {
          timeout: this.cfg.timeoutMs,
          maxRetries: this.cfg.maxRetries,
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
      // Tokens reais assim que houver usage, mesmo se o wire depois for inválido.
      await this.budget.commit(reservation, res.usage);
      committed = true;
      if (res.stop_reason === 'refusal') return this.degrade(input, 'refusal');
      if (res.stop_reason === 'max_tokens' || !res.parsed_output) return this.degrade(input, 'max_tokens');
      if (!res.parsed_output.ok) {
        this.log.warn({ event: input.inbound_event_id, error: res.parsed_output.error }, 'wire do LLM inválido');
        return this.degrade(input, 'schema_invalid');
      }
      const turn = wireToParsedTurn(res.parsed_output.value); // + ParsedTurn.parse interno
      this.breaker.success();
      return turn;
    } catch (err) {
      // APIUserAbortError (nosso AbortSignal) estende APIError no SDK: precisa ser testado antes.
      // APIConnectionTimeoutError é o timeout por tentativa do SDK.
      const reason: FallbackReason =
        err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError
          ? 'timeout'
          : err instanceof Anthropic.APIError
            ? 'api_error'
            : err instanceof WireMappingError || err instanceof ZodError
              ? 'schema_invalid'
              : 'api_error';
      if (!committed) {
        // Sem usage: em timeout a API pode ter cobrado → fica com o estimado (conservador);
        // em erro HTTP (sem geração) devolve a reserva.
        if (reason === 'timeout') await this.budget.commitEstimated(reservation);
        else await this.budget.release(reservation);
      }
      if (reason !== 'schema_invalid') this.breaker.failure();
      this.log.warn({ err, reason, event: input.inbound_event_id }, 'llm intent parser fallback');
      return this.degrade(input, reason);
    }
  }

  private async degrade(input: ParseInput, reason: FallbackReason): Promise<ParsedTurn> {
    const t = await this.fallback.parse(input);
    return { ...t, fallback_reason: reason };
  }
}
