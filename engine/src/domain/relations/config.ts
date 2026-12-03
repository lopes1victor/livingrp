// Configuração das relações (ADR 0010 §10). Mudar uma meia-vida ou fator muda o replay: a
// configuração que entra na conta é gravada em rel_rules_versions (hash) e cada entrada do
// livro guarda a versão usada.
import { createHash } from 'node:crypto';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

export const relEnvSchema = z.object({
  LW_REL_ENABLED: bool.default(true),
  LW_REL_TEMPERAMENT_VERSION: z.coerce.number().int().min(1).max(100).default(1),
  LW_REL_ANGER_HALFLIFE_H: z.coerce.number().positive().max(10_000).default(12),
  LW_REL_GRUDGE_HALFLIFE_D: z.coerce.number().positive().max(10_000).default(30),
  LW_REL_AFFECTION_HALFLIFE_D: z.coerce.number().positive().max(10_000).default(60),
  LW_REL_TRUST_HALFLIFE_D: z.coerce.number().positive().max(10_000).default(90),
  LW_REL_ACT_WINDOW_H: z.coerce.number().positive().max(10_000).default(24),
  LW_REL_REPEAT_FACTOR_POS: z.coerce.number().min(0).max(1).default(0.5),
  LW_REL_REPEAT_FACTOR_NEG: z.coerce.number().min(0).max(1).default(0.7),
  LW_REL_POSITIVE_CAP: z.coerce.number().positive().max(100).default(10),
  LW_REL_MAX_PAIRS_PER_SUBJECT: z.coerce.number().int().min(2).max(100_000).default(200),
  LW_REL_PRUNE_AFTER_D: z.coerce.number().positive().max(100_000).default(180),
  LW_REL_PRUNE_EPSILON: z.coerce.number().min(0).max(100).default(2),
  LW_REL_CONFIRM_WINDOW_MSGS: z.coerce.number().int().min(1).max(5).default(1),
  LW_REL_CONFIRM_WINDOW_H: z.coerce.number().positive().max(10_000).default(24),
  LW_REP_HALFLIFE_D: z.coerce.number().positive().max(100_000).default(120),
  LW_REP_MEMORY_SCALE: z.coerce.number().positive().max(100).default(10),
  LW_REP_PAIR_WEIGHT: z.coerce.number().min(0).max(1).default(0.6),
  LW_COMMITMENT_DEFAULT_DEADLINE_H: z.coerce.number().positive().max(10_000).default(72),
  LW_REL_UPSET_DECLINE: bool.default(true),
  LW_PRESSURE_ARREST_MAX_PER_DAY: z.coerce.number().int().min(1).max(20).default(3),
  LW_KARMA_HALFLIFE_D: z.coerce.number().positive().max(100_000).default(365),
  LW_REL_WORKER_POLL_MS: z.coerce.number().int().min(100).max(3_600_000).default(5000),
});

/** Parâmetros que entram no replay (hash em rel_rules_versions). */
export interface RelRules {
  temperamentVersion: number;
  angerHalfLifeH: number;
  grudgeHalfLifeD: number;
  affectionHalfLifeD: number;
  trustHalfLifeD: number;
}

export interface RelConfig {
  enabled: boolean;
  rules: RelRules;
  actWindowH: number;
  repeatFactorPos: number;
  repeatFactorNeg: number;
  positiveCap: number;
  maxPairsPerSubject: number;
  pruneAfterD: number;
  pruneEpsilon: number;
  confirmWindowMsgs: number;
  /** Teto em horas virtuais da pergunta de confirmação pendente. */
  confirmWindowH: number;
  repHalfLifeD: number;
  repMemoryScale: number;
  repPairWeight: number;
  /** Prazo de compromisso sem prazo próprio (meet/deliver_task sem horário). */
  commitmentDefaultDeadlineH: number;
  upsetDecline: boolean;
  pressureArrestMaxPerDay: number;
  karmaHalfLifeD: number;
  workerPollMs: number;
}

export function loadRelConfig(env: Record<string, string | undefined>): RelConfig {
  const e = relEnvSchema.parse(Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('LW_') && v !== undefined && v !== '')));
  return {
    enabled: e.LW_REL_ENABLED,
    rules: {
      temperamentVersion: e.LW_REL_TEMPERAMENT_VERSION,
      angerHalfLifeH: e.LW_REL_ANGER_HALFLIFE_H,
      grudgeHalfLifeD: e.LW_REL_GRUDGE_HALFLIFE_D,
      affectionHalfLifeD: e.LW_REL_AFFECTION_HALFLIFE_D,
      trustHalfLifeD: e.LW_REL_TRUST_HALFLIFE_D,
    },
    actWindowH: e.LW_REL_ACT_WINDOW_H,
    repeatFactorPos: e.LW_REL_REPEAT_FACTOR_POS,
    repeatFactorNeg: e.LW_REL_REPEAT_FACTOR_NEG,
    positiveCap: e.LW_REL_POSITIVE_CAP,
    maxPairsPerSubject: e.LW_REL_MAX_PAIRS_PER_SUBJECT,
    pruneAfterD: e.LW_REL_PRUNE_AFTER_D,
    pruneEpsilon: e.LW_REL_PRUNE_EPSILON,
    confirmWindowMsgs: e.LW_REL_CONFIRM_WINDOW_MSGS,
    confirmWindowH: e.LW_REL_CONFIRM_WINDOW_H,
    repHalfLifeD: e.LW_REP_HALFLIFE_D,
    repMemoryScale: e.LW_REP_MEMORY_SCALE,
    repPairWeight: e.LW_REP_PAIR_WEIGHT,
    commitmentDefaultDeadlineH: e.LW_COMMITMENT_DEFAULT_DEADLINE_H,
    upsetDecline: e.LW_REL_UPSET_DECLINE,
    pressureArrestMaxPerDay: e.LW_PRESSURE_ARREST_MAX_PER_DAY,
    karmaHalfLifeD: e.LW_KARMA_HALFLIFE_D,
    workerPollMs: e.LW_REL_WORKER_POLL_MS,
  };
}

export const DEFAULT_REL_CONFIG: RelConfig = loadRelConfig({});

/** Hash estável dos parâmetros do replay. */
export function rulesHash(r: RelRules): string {
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1))));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}
