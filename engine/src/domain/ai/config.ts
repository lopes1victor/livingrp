// Tetos e preços do orçamento de IA por env (ADR 0004 §10.2, ADR 0005 §4, ADR 0007 §4.5).
// Sem tabela de preços no código: tudo vem do env.
import { z } from 'zod';
import type { AiPurpose } from '../agent/budget/AiBudget.js';
import { hasEffectiveCap, type PgAiBudgetOptions } from './PgAiBudget.js';

const num = (def: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().min(0).default(def));
const int = (def: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().int().min(0).default(def));

const schema = z.object({
  LW_AI_TOKENS_PER_NPC_PER_DAY: int(20_000),
  LW_AI_MONTHLY_TOKENS: int(0),
  // ADR 0015 §8.1 (decisão do usuário): teto global de US$ 20/mês (15 conversa, 2 plano, 3 voz).
  LW_AI_MONTHLY_BUDGET_USD: num(20),
  LW_AI_PLAN_MONTHLY_BUDGET_USD: num(2),
  LW_AI_PLAN_MONTHLY_TOKENS: int(0),
  // ADR 0015 §8.1: subteto do diretor político (director:global), dentro do teto do planejamento.
  // Padrão 1 (R4 da revisão da #134): metade dos 2 do planejamento, para o diretor nunca deixar a
  // camada B sem orçamento.
  LW_AI_DIRECTOR_MONTHLY_BUDGET_USD: num(1),
  LW_VOICE_MONTHLY_BUDGET_USD: num(3),
  LW_VOICE_PLAYER_DAILY_USD: num(0.25),
  LW_LLM_PRICE_IN_PER_MTOK_USD: num(0),
  LW_LLM_PRICE_OUT_PER_MTOK_USD: num(0),
  LW_LLM_PRICE_CACHE_READ_PER_MTOK_USD: num(0),
  LW_TTS_PRICE_PER_KCHAR_USD: num(0),
  LW_STT_PRICE_PER_MIN_USD: num(0),
});

const micro = (usd: number) => Math.round(usd * 1_000_000);

export function loadAiBudgetEnv(env: NodeJS.ProcessEnv = process.env): Omit<PgAiBudgetOptions, 'now' | 'logger'> {
  const e = schema.parse(env);
  return {
    tokensPerNpcPerDay: e.LW_AI_TOKENS_PER_NPC_PER_DAY,
    monthlyTokens: e.LW_AI_MONTHLY_TOKENS,
    monthlyMicroUsd: micro(e.LW_AI_MONTHLY_BUDGET_USD),
    planMonthlyMicroUsd: micro(e.LW_AI_PLAN_MONTHLY_BUDGET_USD),
    planMonthlyTokens: e.LW_AI_PLAN_MONTHLY_TOKENS,
    // Nunca acima do teto do planejamento (o diretor vive dentro dele, §8.1).
    directorMonthlyMicroUsd: Math.min(micro(e.LW_AI_DIRECTOR_MONTHLY_BUDGET_USD), micro(e.LW_AI_PLAN_MONTHLY_BUDGET_USD)),
    voiceMonthlyMicroUsd: micro(e.LW_VOICE_MONTHLY_BUDGET_USD),
    voicePlayerDailyMicroUsd: micro(e.LW_VOICE_PLAYER_DAILY_USD),
    prices: {
      inputPerMTokUsd: e.LW_LLM_PRICE_IN_PER_MTOK_USD,
      outputPerMTokUsd: e.LW_LLM_PRICE_OUT_PER_MTOK_USD,
      cacheReadPerMTokUsd: e.LW_LLM_PRICE_CACHE_READ_PER_MTOK_USD,
    },
    voicePrices: { ttsPerKCharUsd: e.LW_TTS_PRICE_PER_KCHAR_USD, sttPerMinUsd: e.LW_STT_PRICE_PER_MIN_USD },
  };
}

/** Purposes sem teto efetivo com esta configuração (log na subida; a reserva os recusa). */
export function uncappedPurposes(cfg: Omit<PgAiBudgetOptions, 'now' | 'logger'>): AiPurpose[] {
  const all: AiPurpose[] = ['intent', 'reply', 'summary', 'plan', 'tts', 'stt'];
  return all.filter((p) => !hasEffectiveCap(cfg, p));
}
