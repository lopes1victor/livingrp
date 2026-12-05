import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { AiBudget, AiReservation } from '../../budget/AiBudget.js';
import type { CircuitBreaker } from './CircuitBreaker.js';
import type { LlmConfig, LlmMessagesClient } from './LlmIntentParser.js';

/**
 * Juiz da escolha da história por voz (voz no jogo, src/voice/match.ts): quando as regras ficam em
 * dúvida, o LLM diz qual das opções da cena o jogador quis dizer. Fica aqui, entre os arquivos do LLM
 * (ARC-01): a voz recebe o juiz pronto da raiz de composição (factory.ts, createOptionJudge).
 */

export interface JudgeOption {
  id: string;
  label: string;
}

export interface JudgeMatch {
  option: string | null;
  /** 0 a 1. */
  confidence: number;
  by: 'llm';
}

export interface JudgeInput {
  text: string;
  options: readonly JudgeOption[];
  citizenId: string | null;
  title?: string;
}

/** O rótulo como se fala: sem o que vem entre parênteses (o mesmo do src/voice/match.ts). */
const spokenLabel = (label: string) => label.replace(/\s*\([^)]*\)/g, '').trim();

export const JudgeWire = z.object({ option: z.string().nullable(), confidence: z.number().min(0).max(1) });
const judgeFormat = zodOutputFormat(JudgeWire);
type JudgeParse = { ok: true; value: z.infer<typeof JudgeWire> } | { ok: false };
/** Não lança no JSON inválido: o uso da resposta precisa ser lançado no orçamento. */
const JUDGE_OUTPUT_FORMAT = {
  ...judgeFormat,
  parse(content: string): JudgeParse {
    try {
      return { ok: true, value: judgeFormat.parse(content) };
    } catch {
      return { ok: false };
    }
  },
};

const JUDGE_MAX_TOKENS = 256;

/**
 * Juiz por LLM: mesmo cliente, modelo, orçamento (purpose 'intent') e disjuntor do parser. Só roda
 * com o cidadão do jogador no motor (o orçamento é por cidadão).
 */
export class LlmOptionJudge {
  constructor(
    private readonly client: LlmMessagesClient,
    private readonly cfg: LlmConfig,
    private readonly budget: AiBudget,
    private readonly breaker: CircuitBreaker,
    private readonly log: { warn: (o: object, m: string) => void },
  ) {}

  async judge(input: JudgeInput): Promise<JudgeMatch | null> {
    if (!input.citizenId || this.breaker.isOpen()) return null;
    const system =
      'Você classifica o que um jogador falou em voz alta (transcrição automática, pode ter erros) numa das opções de uma escolha do jogo. ' +
      'Responda com o id da opção que ele quis dizer e a confiança de 0 a 1. Se ele não escolheu nenhuma, option null.';
    const user = JSON.stringify({ escolha: input.title ?? null, opcoes: input.options.map((o) => ({ id: o.id, texto: spokenLabel(o.label) })), fala: input.text });
    const maxTokens = Math.min(this.cfg.maxTokens, JUDGE_MAX_TOKENS);
    let reservation: AiReservation | null = null;
    try {
      reservation = await this.budget.tryReserve({
        citizenId: input.citizenId,
        purpose: 'intent',
        estimatedInput: Math.ceil((system.length + user.length) / 3),
        maxOutput: maxTokens,
        model: this.cfg.model,
      });
    } catch {
      reservation = null;
    }
    if (!reservation) return null;
    let committed = false;
    let responded = false;
    try {
      const res = await this.client.messages.parse(
        {
          model: this.cfg.model,
          max_tokens: maxTokens,
          system,
          messages: [{ role: 'user', content: user }],
          output_config: { format: JUDGE_OUTPUT_FORMAT, ...(this.cfg.effort ? { effort: this.cfg.effort } : {}) },
        },
        { timeout: this.cfg.timeoutMs, maxRetries: 0 },
      );
      responded = true;
      await this.budget.commit(reservation, res.usage);
      committed = true;
      const out = res.parsed_output;
      if (!out || !out.ok) {
        // Resposta fora do formato conta como falha do LLM (revisão do PR 118): o circuito abre também por isso.
        this.breaker.failure();
        this.log.warn({}, 'voz: juiz LLM respondeu fora do formato; fica a regra');
        return null;
      }
      this.breaker.success();
      const option = out.value.option && input.options.some((o) => o.id === out.value.option) ? out.value.option : null;
      return { option, confidence: option ? out.value.confidence : 0, by: 'llm' };
    } catch (err) {
      if (!committed) {
        const timeout = err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError;
        if (timeout || responded) await this.budget.commitEstimated(reservation);
        else await this.budget.release(reservation);
      }
      this.breaker.failure();
      this.log.warn({ err }, 'voz: juiz LLM falhou; fica a regra');
      return null;
    }
  }
}
