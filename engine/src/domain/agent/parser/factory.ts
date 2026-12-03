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
