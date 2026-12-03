// Monta o IntentParser a partir do env. Padrão: só regras. Com o LLM ligado e válido, o
// LlmIntentParser envolve as regras como fallback. O orçamento é OBRIGATÓRIO e injetado pela
// raiz de composição (em produção, `PgAiBudget`; nos testes, `InMemoryAiBudget`). Este módulo
// alcança o SDK e por isso não pode importar o banco (ARC-01).
import Anthropic from '@anthropic-ai/sdk';
import type { AiBudget } from '../budget/AiBudget.js';
import { silentLogger, type AgentLogger, type IntentParser } from './IntentParser.js';
import { CircuitBreaker } from './llm/CircuitBreaker.js';
import { loadLlmEnv } from './llm/config.js';
import { LlmIntentParser, type LlmMessagesClient } from './llm/LlmIntentParser.js';
import { RuleBasedIntentParser } from './rules/RuleBasedIntentParser.js';

export interface CreateIntentParserOptions {
  /** Env do processo, passado pela raiz de composição (o módulo do agente não lê `process`). */
  env: NodeJS.ProcessEnv;
  log?: AgentLogger;
  /** Sem orçamento, o LLM não liga (o motor loga e usa só regras). */
  budget?: AiBudget;
  /** Para testes: cliente falso. Sem ele, `new Anthropic()` lê ANTHROPIC_API_KEY do ambiente. */
  client?: LlmMessagesClient;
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
  const rules = new RuleBasedIntentParser({ notifyEtaMinutes: env.notifyEtaMinutes });
  if (!env.enabled) {
    if (env.error) log.error({}, env.error);
    return rules;
  }
  if (!opts.budget) {
    log.error({}, 'LW_LLM_ENABLED=true sem orçamento persistente injetado; usando só regras');
    return rules;
  }
  const { settings } = env;
  return new LlmIntentParser(opts.client ?? new Anthropic(), settings.llm, rules, opts.budget, new CircuitBreaker(settings.breaker), log);
}
