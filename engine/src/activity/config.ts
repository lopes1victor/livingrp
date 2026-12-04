// Configuração das camadas de atividade (ADR 0007), por env. Padrões do ADR.
import { loadAggressionConfig, type AggressionConfig } from '../domain/aggression/config.js';
import type { PresenceConfig } from '../domain/routine/guards.js';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const truthy = /^(1|true|yes|on)$/i;
const bool = (def: boolean) =>
  z.preprocess((v) => (v === undefined || v === '' ? def : truthy.test(String(v))), z.boolean());
const int = (def: number, min = 0, max = 1_000_000) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().int().min(min).max(max).default(def));
const num = (def: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().min(0).default(def));

export const DEFAULT_WEIGHTS = {
  materialized: 100,
  playerTask: 80,
  recentChat: 60,
  near500: 50,
  near2000: 20,
  playerContract: 15,
  decisionPoint: 30,
  narrative: 10,
} as const;

const weightsSchema = z
  .object({
    materialized: z.number().min(0),
    playerTask: z.number().min(0),
    recentChat: z.number().min(0),
    near500: z.number().min(0),
    near2000: z.number().min(0),
    playerContract: z.number().min(0),
    decisionPoint: z.number().min(0),
    narrative: z.number().min(0),
  })
  .partial();

const schema = z.object({
  LW_ACTIVITY_ENABLED: bool(true),
  // Camada B: desligada por padrão enquanto não houver LLM/worker de turno (o planner por regras
  // é só infraestrutura). Ligue para testar o fluxo.
  LW_ACTIVITY_B_ENABLED: bool(false),
  LW_ACTIVITY_B_USE_LLM: bool(false),
  LW_ACTIVITY_C_MAX: int(20, 1, 10_000),
  LW_ACTIVITY_C_MIN_DWELL_MIN: num(10),
  LW_ACTIVITY_B_MIN_DWELL_MIN: num(60),
  LW_ACTIVITY_CHAT_WINDOW_MIN: num(10),
  LW_ACTIVITY_RELEVANCE_BATCH: int(500, 1),
  LW_ACTIVITY_A_BATCH: int(1000, 1),
  LW_ACTIVITY_B_MAX_PER_SLOW_TICK: int(10, 1),
  LW_ACTIVITY_TICK_LOCK_TIMEOUT_MS: int(200, 1, 60_000),
  LW_ACTIVITY_TICK_STATEMENT_TIMEOUT_MS: int(2000, 1, 600_000),
  LW_ACTIVITY_JOB_LEASE_S: int(60, 1, 3600),
  LW_ACTIVITY_JOB_HEARTBEAT_S: int(10, 1, 3600),
  LW_ACTIVITY_JOB_MAX_ATTEMPTS: int(5, 1, 100),
  LW_ACTIVITY_B_RETRY_AFTER_MIN: num(60),
  LW_ACTIVITY_B_INTERVAL_H: num(6),
  LW_ACTIVITY_WORKERS_A: int(4, 0, 64),
  LW_ACTIVITY_WORKERS_B: int(2, 0, 64),
  LW_ACTIVITY_WORKERS_C: int(4, 0, 64),
  LW_ACTIVITY_JOB_RETENTION_H: num(24),
  LW_ACTIVITY_DEAD_RETENTION_D: num(30),
  LW_ACTIVITY_LOG_RETENTION_D: num(180),
  LW_ACTIVITY_POLL_MS: int(500, 10, 60_000),
  // Sem npc.entity.state há mais que isto (min reais) e sem tarefa ativa: presença "desconhecida".
  LW_NPC_PRESENCE_TIMEOUT_MIN: int(30, 5, 1440),
  // Mesmo nome e limites de config.ts: o raio que materializa o NPC perto do jogador também diz
  // "jogador perto da entidade" na presença (guards.ts, revisão do #61).
  LW_MATERIALIZE_RADIUS_M: z.preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().positive().max(2000).default(300)),
  LW_ACTIVITY_WEIGHTS: z
    .string()
    .default('{}')
    .transform((v, ctx) => {
      try {
        const custom = Object.fromEntries(Object.entries(weightsSchema.parse(JSON.parse(v))).filter(([, n]) => n !== undefined));
        return { ...DEFAULT_WEIGHTS, ...custom } as ActivityWeights;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'LW_ACTIVITY_WEIGHTS: JSON {"materialized": 100, ...} inválido' });
        return z.NEVER;
      }
    }),
  LW_INSTANCE_ID: z.string().trim().min(1).max(200).optional(),
});

export type ActivityWeights = Record<keyof typeof DEFAULT_WEIGHTS, number>;

export interface ActivityConfig {
  enabled: boolean;
  /** Task F: a rotina deixa o motorista de prontidão no ponto de espera no expediente (runtime liga). */
  standbyHold?: boolean;
  bEnabled: boolean;
  bUseLlm: boolean;
  cMax: number;
  cMinDwellMs: number;
  bMinDwellMs: number;
  chatWindowMs: number;
  relevanceBatch: number;
  aBatch: number;
  bMaxPerSlowTick: number;
  tickLockTimeoutMs: number;
  tickStatementTimeoutMs: number;
  jobLeaseS: number;
  jobHeartbeatS: number;
  jobMaxAttempts: number;
  bRetryAfterMs: number;
  bIntervalMs: number;
  workers: { A: number; B: number; C: number };
  jobRetentionH: number;
  deadRetentionD: number;
  logRetentionD: number;
  pollMs: number;
  /** Presença física (guards.ts): LW_NPC_PRESENCE_TIMEOUT_MIN em ms e LW_MATERIALIZE_RADIUS_M. */
  presence: PresenceConfig;
  weights: ActivityWeights;
  instanceId: string;
  /** Agressão autônoma (ADR 0013, LW_AGR_*): desligada por padrão. */
  agr: AggressionConfig;
}

const MIN = 60_000;

export function loadActivityConfig(env: NodeJS.ProcessEnv = process.env): ActivityConfig {
  const e = schema.parse(env);
  return {
    enabled: e.LW_ACTIVITY_ENABLED,
    bEnabled: e.LW_ACTIVITY_B_ENABLED,
    bUseLlm: e.LW_ACTIVITY_B_USE_LLM,
    cMax: e.LW_ACTIVITY_C_MAX,
    cMinDwellMs: e.LW_ACTIVITY_C_MIN_DWELL_MIN * MIN,
    bMinDwellMs: e.LW_ACTIVITY_B_MIN_DWELL_MIN * MIN,
    chatWindowMs: e.LW_ACTIVITY_CHAT_WINDOW_MIN * MIN,
    relevanceBatch: e.LW_ACTIVITY_RELEVANCE_BATCH,
    aBatch: e.LW_ACTIVITY_A_BATCH,
    bMaxPerSlowTick: e.LW_ACTIVITY_B_MAX_PER_SLOW_TICK,
    tickLockTimeoutMs: e.LW_ACTIVITY_TICK_LOCK_TIMEOUT_MS,
    tickStatementTimeoutMs: e.LW_ACTIVITY_TICK_STATEMENT_TIMEOUT_MS,
    jobLeaseS: e.LW_ACTIVITY_JOB_LEASE_S,
    jobHeartbeatS: e.LW_ACTIVITY_JOB_HEARTBEAT_S,
    jobMaxAttempts: e.LW_ACTIVITY_JOB_MAX_ATTEMPTS,
    bRetryAfterMs: e.LW_ACTIVITY_B_RETRY_AFTER_MIN * MIN,
    bIntervalMs: e.LW_ACTIVITY_B_INTERVAL_H * 60 * MIN,
    workers: { A: e.LW_ACTIVITY_WORKERS_A, B: e.LW_ACTIVITY_WORKERS_B, C: e.LW_ACTIVITY_WORKERS_C },
    jobRetentionH: e.LW_ACTIVITY_JOB_RETENTION_H,
    deadRetentionD: e.LW_ACTIVITY_DEAD_RETENTION_D,
    logRetentionD: e.LW_ACTIVITY_LOG_RETENTION_D,
    pollMs: e.LW_ACTIVITY_POLL_MS,
    presence: { timeoutMs: e.LW_NPC_PRESENCE_TIMEOUT_MIN * MIN, nearRadiusM: e.LW_MATERIALIZE_RADIUS_M },
    weights: e.LW_ACTIVITY_WEIGHTS,
    instanceId: e.LW_INSTANCE_ID ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`,
    agr: loadAggressionConfig(env),
  };
}
