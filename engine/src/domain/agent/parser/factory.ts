// Monta o IntentParser a partir do env. Padrão: só regras. Com o LLM ligado e válido, o
// LlmIntentParser envolve as regras como fallback. O orçamento é OBRIGATÓRIO e injetado pela
// raiz de composição (em produção, `PgAiBudget`; nos testes, `InMemoryAiBudget`). Este módulo
// alcança o SDK e por isso não pode importar o banco (ARC-01).
import Anthropic from '@anthropic-ai/sdk';
import type { AiBudget } from '../budget/AiBudget.js';
import { silentLogger, type AgentLogger, type IntentParser } from './IntentParser.js';
import { CircuitBreaker } from './llm/CircuitBreaker.js';
import { isReplyLlmEnabled, loadLlmEnv } from './llm/config.js';
import { LlmIntentParser, type LlmMessagesClient } from './llm/LlmIntentParser.js';
import { LlmOptionJudge } from './llm/LlmOptionJudge.js';
import { RuleBasedIntentParser } from './rules/RuleBasedIntentParser.js';
import type { ReplyTextComposer } from '../reply/compose.js';
import { LlmReplyComposer } from '../reply/llm/LlmReplyComposer.js';
import type { PoliticalChooser } from '../validate/political.js';
import { LlmPoliticalChooser } from './llm/LlmPoliticalChooser.js';

export interface CreateIntentParserOptions {
  /** Env do processo, passado pela raiz de composição (o módulo do agente não lê `process`). */
  env: NodeJS.ProcessEnv;
  log?: AgentLogger;
  /** Sem orçamento, o LLM não liga (o motor loga e usa só regras). */
  budget?: AiBudget;
  /** Para testes: cliente falso. Sem ele, `new Anthropic()` lê ANTHROPIC_API_KEY do ambiente. */
  client?: LlmMessagesClient;
  /** Governo ligado (LW_GOV_ENABLED): regras e prompt com o pedido de voto num projeto. */
  gov?: boolean;
}

/**
 * Pior caso de uma chamada do LLM com as tentativas do SDK: LW_LLM_TIMEOUT_MS × (1 +
 * LW_LLM_MAX_RETRIES). null se o LLM não está ligado. O prazo do turno precisa ficar acima disso,
 * senão a última tentativa nunca é aproveitada.
 */
export function llmWorstCaseMs(rawEnv: NodeJS.ProcessEnv): number | null {
  const env = loadLlmEnv(rawEnv);
  if (!env.enabled) return null;
  return env.settings.llm.timeoutMs * (1 + env.settings.llm.maxRetries);
}

/** Folga do prazo do turno sobre o pior caso do LLM (fallback para regras + gravação). */
export const TURN_DEADLINE_MARGIN_MS = 2000;

/** Prazo efetivo do turno: o configurado, elevado acima do pior caso do LLM quando ele está ligado. */
export function effectiveTurnTimeoutMs(configuredMs: number, rawEnv: NodeJS.ProcessEnv): { ms: number; raisedFrom?: number; llmWorstCaseMs?: number } {
  const worst = llmWorstCaseMs(rawEnv);
  if (worst === null || configuredMs > worst) return { ms: configuredMs };
  return { ms: worst + TURN_DEADLINE_MARGIN_MS, raisedFrom: configuredMs, llmWorstCaseMs: worst };
}

export function createIntentParser(opts: CreateIntentParserOptions): IntentParser {
  const log = opts.log ?? silentLogger;
  const env = loadLlmEnv(opts.env);
  const rules = new RuleBasedIntentParser({ notifyEtaMinutes: env.notifyEtaMinutes, gov: opts.gov === true });
  if (!env.enabled) {
    if (env.error) log.error({}, env.error);
    return rules;
  }
  if (!opts.budget) {
    log.error({}, 'LW_LLM_ENABLED=true sem orçamento persistente injetado; usando só regras');
    return rules;
  }
  const { settings } = env;
  return new LlmIntentParser(opts.client ?? new Anthropic(), settings.llm, rules, opts.budget, new CircuitBreaker(settings.breaker), log, opts.gov === true);
}

/**
 * Cliente do SDK compartilhado pelo parser e pelo compositor da resposta. undefined com o LLM
 * desligado (nenhum cliente é criado).
 */
export function createLlmClient(env: NodeJS.ProcessEnv): LlmMessagesClient | undefined {
  return loadLlmEnv(env).enabled ? new Anthropic() : undefined;
}

/**
 * Juiz da escolha da história por voz (voz no jogo): com o LLM ligado, um cliente e o orçamento, o
 * LlmOptionJudge (mesmo modelo, orçamento purpose 'intent' e um disjuntor próprio); senão null (só
 * as regras do src/voice/match.ts).
 */
export function createOptionJudge(opts: { env: NodeJS.ProcessEnv; log: { warn: (o: object, m: string) => void }; budget?: AiBudget; client?: LlmMessagesClient }): LlmOptionJudge | null {
  const env = loadLlmEnv(opts.env);
  if (!env.enabled || !opts.client || !opts.budget) return null;
  return new LlmOptionJudge(opts.client, env.settings.llm, opts.budget, new CircuitBreaker(env.settings.breaker), opts.log);
}

export interface CreateReplyComposerOptions {
  env: NodeJS.ProcessEnv;
  log?: AgentLogger;
  /** O mesmo orçamento do parser (purpose 'reply'). Sem ele, só templates. */
  budget?: AiBudget;
  /** O mesmo cliente do parser; nos testes, um cliente falso. */
  client?: LlmMessagesClient;
}

/**
 * LlmReplyComposer (ADR 0004 §6) com LW_LLM_ENABLED, LW_LLM_REPLY_ENABLED e teto global efetivo;
 * senão null (resposta só por template, como antes).
 */
export function createReplyComposer(opts: CreateReplyComposerOptions): ReplyTextComposer | null {
  if (!isReplyLlmEnabled(opts.env)) return null;
  const env = loadLlmEnv(opts.env);
  if (!env.enabled) return null;
  const log = opts.log ?? silentLogger;
  if (!opts.budget) {
    log.error({}, 'LW_LLM_REPLY_ENABLED=true sem orçamento persistente injetado; resposta só por template');
    return null;
  }
  const { settings } = env;
  return new LlmReplyComposer(opts.client ?? new Anthropic(), settings.llm, opts.budget, new CircuitBreaker(settings.breaker), log);
}

/**
 * A IA que escolhe a resposta a um pedido político dentro das opções da regra: com LW_LLM_ENABLED e
 * orçamento (o mesmo do parser). Sem ela, null e vale o escore determinístico da regra.
 */
export function createPoliticalChooser(opts: CreateReplyComposerOptions): PoliticalChooser | null {
  const env = loadLlmEnv(opts.env);
  if (!env.enabled || !opts.budget) return null;
  const { settings } = env;
  return new LlmPoliticalChooser(opts.client ?? new Anthropic(), settings.llm, opts.budget, new CircuitBreaker(settings.breaker), opts.log ?? silentLogger);
}
