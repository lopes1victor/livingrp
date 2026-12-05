// Monta o escolhedor do diretor político (ADR 0015 §7) a partir do env. Padrão: nenhum (a regra e os
// templates decidem). Com o LLM ligado e válido e o orçamento injetado, o LlmDirectorChooser, com o
// mesmo modelo do parser (LW_LLM_MODEL; nenhum modelo próprio). Este módulo alcança o SDK e por isso
// não pode importar o banco (ARC-01); só a raiz de composição o importa.
import Anthropic from '@anthropic-ai/sdk';
import type { AiBudget } from '../budget/AiBudget.js';
import { silentLogger, type AgentLogger } from '../parser/IntentParser.js';
import { CircuitBreaker } from '../parser/llm/CircuitBreaker.js';
import { loadLlmEnv } from '../parser/llm/config.js';
import type { LlmMessagesClient } from '../parser/llm/LlmIntentParser.js';
import type { DirectorChooser } from './chooser.js';
import { LlmDirectorChooser } from './llm/LlmDirectorChooser.js';

export interface CreateDirectorChooserOptions {
  /** Env do processo, passado pela raiz de composição (o módulo do agente não lê `process`). */
  env: NodeJS.ProcessEnv;
  /** LW_DIR_USE_LLM (a configuração do diretor é lida pela raiz). */
  useLlm: boolean;
  /** LW_DIR_LLM_TIMEOUT_MS: tempo máximo da chamada (§8.2). */
  timeoutMs: number;
  /** Sem orçamento, o LLM não liga. */
  budget?: AiBudget;
  log?: AgentLogger;
  /** O cliente do SDK compartilhado com o parser; nos testes, um cliente falso. */
  client?: LlmMessagesClient;
}

/** O escolhedor com LLM, ou undefined (só regras) com o LLM desligado, inválido ou sem orçamento. */
export function createDirectorChooser(opts: CreateDirectorChooserOptions): DirectorChooser | undefined {
  if (!opts.useLlm) return undefined;
  const log = opts.log ?? silentLogger;
  const env = loadLlmEnv(opts.env);
  if (!env.enabled) {
    log.error({}, env.error ?? 'LW_DIR_USE_LLM=true sem LW_LLM_ENABLED; diretor só por regras');
    return undefined;
  }
  if (!opts.budget) {
    log.error({}, 'LW_DIR_USE_LLM=true sem orçamento persistente injetado; diretor só por regras');
    return undefined;
  }
  const { settings } = env;
  return new LlmDirectorChooser(
    opts.client ?? new Anthropic(),
    { ...settings.llm, timeoutMs: opts.timeoutMs },
    opts.budget,
    new CircuitBreaker(settings.breaker),
    log,
  );
}
