// Configuração do LLM por env (ADR 0004 §5.2 e §10.2). Desligado por padrão.
// O modelo vem SÓ de LW_LLM_MODEL: não há valor padrão no código.
import { z } from 'zod';
import type { LlmConfig, LlmEffort } from './LlmIntentParser.js';

const bool = z
  .string()
  .trim()
  .toLowerCase()
  .optional()
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const intFrom = (def: number, min: number, max: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().int().min(min).max(max).default(def));

const numFrom = (def: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().min(0).default(def));

const llmEnvSchema = z.object({
  LW_LLM_ENABLED: bool,
  LW_LLM_MODEL: z.string().trim().optional(),
  LW_LLM_MAX_TOKENS: intFrom(2048, 1, 128_000),
  LW_LLM_TIMEOUT_MS: intFrom(8000, 100, 120_000),
  LW_LLM_MAX_RETRIES: intFrom(1, 0, 5),
  LW_LLM_EFFORT: z.string().trim().optional(),
  LW_LLM_EFFORT_ALLOWED: z.string().trim().optional(),
  LW_LLM_BREAKER_FAILURES: intFrom(5, 1, 1000),
  LW_LLM_BREAKER_OPEN_S: intFrom(300, 1, 86_400),
  LW_AI_TOKENS_PER_NPC_PER_DAY: intFrom(20_000, 0, 1_000_000_000),
  LW_AI_MONTHLY_TOKENS: intFrom(0, 0, 1_000_000_000_000),
  LW_AI_MONTHLY_BUDGET_USD: numFrom(10),
  LW_LLM_PRICE_IN_PER_MTOK_USD: numFrom(0),
  LW_LLM_PRICE_OUT_PER_MTOK_USD: numFrom(0),
  LW_LLM_PRICE_CACHE_READ_PER_MTOK_USD: numFrom(0),
  LW_NOTIFY_ETA_MIN: intFrom(5, 1, 60),
});

const DEFAULT_EFFORT_ALLOWED = 'low,medium,high,xhigh,max';

export interface LlmSettings {
  llm: LlmConfig;
  breaker: { failureThreshold: number; openMs: number };
  budget: {
    tokensPerNpcPerDay: number;
    monthlyTokens: number;
    monthlyMicroUsd: number;
    prices: { inputPerMTokUsd: number; outputPerMTokUsd: number; cacheReadPerMTokUsd: number };
  };
}

export type LlmEnvResult =
  | { enabled: false; notifyEtaMinutes: number; error?: string }
  | { enabled: true; notifyEtaMinutes: number; settings: LlmSettings };

/**
 * Lê o env. Com LW_LLM_ENABLED=true e configuração inválida (ex.: LW_LLM_MODEL vazio), devolve
 * `enabled: false` com `error`: o motor loga e sobe só com o parser por regras (ADR §5.2).
 */
export function loadLlmEnv(env: NodeJS.ProcessEnv): LlmEnvResult {
  const parsed = llmEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return { enabled: false, notifyEtaMinutes: 5, error: `configuração do LLM inválida: ${issues}` };
  }
  const e = parsed.data;
  const notifyEtaMinutes = e.LW_NOTIFY_ETA_MIN;
  if (!e.LW_LLM_ENABLED) return { enabled: false, notifyEtaMinutes };
  if (!e.LW_LLM_MODEL) {
    return { enabled: false, notifyEtaMinutes, error: 'LW_LLM_ENABLED=true exige LW_LLM_MODEL (sem valor padrão); usando só regras' };
  }
  // Teto global efetivo é obrigatório (ADR §10.2): em dinheiro (preços > 0 e orçamento > 0)
  // ou em tokens. Com preços 0, o teto em USD nunca dispararia.
  const moneyCap =
    e.LW_LLM_PRICE_IN_PER_MTOK_USD > 0 && e.LW_LLM_PRICE_OUT_PER_MTOK_USD > 0 && e.LW_AI_MONTHLY_BUDGET_USD > 0;
  if (!moneyCap && e.LW_AI_MONTHLY_TOKENS <= 0) {
    return {
      enabled: false,
      notifyEtaMinutes,
      error:
        'LW_LLM_ENABLED=true exige teto global efetivo: LW_LLM_PRICE_IN/OUT_PER_MTOK_USD > 0 com ' +
        'LW_AI_MONTHLY_BUDGET_USD > 0, ou LW_AI_MONTHLY_TOKENS > 0; usando só regras',
    };
  }
  let effort: LlmEffort | undefined;
  if (e.LW_LLM_EFFORT) {
    const allowed = (e.LW_LLM_EFFORT_ALLOWED || DEFAULT_EFFORT_ALLOWED).split(',').map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes(e.LW_LLM_EFFORT)) {
      return {
        enabled: false,
        notifyEtaMinutes,
        error: `LW_LLM_EFFORT="${e.LW_LLM_EFFORT}" fora de LW_LLM_EFFORT_ALLOWED; usando só regras`,
      };
    }
    effort = e.LW_LLM_EFFORT as LlmEffort;
  }
  return {
    enabled: true,
    notifyEtaMinutes,
    settings: {
      llm: {
        model: e.LW_LLM_MODEL,
        maxTokens: e.LW_LLM_MAX_TOKENS,
        timeoutMs: e.LW_LLM_TIMEOUT_MS,
        maxRetries: e.LW_LLM_MAX_RETRIES,
        ...(effort ? { effort } : {}),
      },
      breaker: { failureThreshold: e.LW_LLM_BREAKER_FAILURES, openMs: e.LW_LLM_BREAKER_OPEN_S * 1000 },
      budget: {
        tokensPerNpcPerDay: e.LW_AI_TOKENS_PER_NPC_PER_DAY,
        monthlyTokens: e.LW_AI_MONTHLY_TOKENS,
        monthlyMicroUsd: Math.round(e.LW_AI_MONTHLY_BUDGET_USD * 1_000_000),
        prices: {
          inputPerMTokUsd: e.LW_LLM_PRICE_IN_PER_MTOK_USD,
          outputPerMTokUsd: e.LW_LLM_PRICE_OUT_PER_MTOK_USD,
          cacheReadPerMTokUsd: e.LW_LLM_PRICE_CACHE_READ_PER_MTOK_USD,
        },
      },
    },
  };
}

/**
 * LW_LLM_REPLY_ENABLED (ADR 0004 §6): liga o LlmReplyComposer. Só vale com o LLM ligado e válido
 * (LW_LLM_ENABLED, LW_LLM_MODEL e teto global efetivo): usa o mesmo cliente, modelo e orçamento.
 */
export function isReplyLlmEnabled(env: NodeJS.ProcessEnv): boolean {
  return bool.parse(env.LW_LLM_REPLY_ENABLED) && loadLlmEnv(env).enabled;
}
