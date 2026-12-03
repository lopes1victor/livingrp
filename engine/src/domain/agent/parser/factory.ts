// Monta o IntentParser a partir do env. Padrão: só regras. Com o LLM ligado e válido, o
// LlmIntentParser envolve as regras como fallback. O orçamento é injetado (a versão
// persistente vem no PR de tarefas; até lá, a implementação em memória).
import Anthropic from '@anthropic-ai/sdk';
import { InMemoryAiBudget, type AiBudget } from '../budget/AiBudget.js';
import { silentLogger, type AgentLogger, type IntentParser } from './IntentParser.js';
import { CircuitBreaker } from './llm/CircuitBreaker.js';
import { loadLlmEnv } from './llm/config.js';
import { LlmIntentParser, type LlmMessagesClient } from './llm/LlmIntentParser.js';
import { RuleBasedIntentParser } from './rules/RuleBasedIntentParser.js';

export interface CreateIntentParserOptions {
  /** Env do processo, passado pela raiz de composição (o módulo do agente não lê `process`). */
  env: NodeJS.ProcessEnv;
  log?: AgentLogger;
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
  const { settings } = env;
  return new LlmIntentParser(
    opts.client ?? new Anthropic(),
    settings.llm,
    rules,
    opts.budget ?? new InMemoryAiBudget(settings.budget),
    new CircuitBreaker(settings.breaker),
    log,
  );
}
