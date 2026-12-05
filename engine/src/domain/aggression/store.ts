// Persistência da agressão (ADR 0013 §10): versão das regras, gatilhos, cenas e avaliações.
// A cena e as avaliações só mudam por estas funções de serviço, com `caused_by` e evento na
// mesma transação. Tudo roda dentro da transação do job, já sob a advisory `agr:world`.
import type { PoolClient } from '../../db.js';
import { agrRulesHash, rulesParams, type AggressionConfig } from './config.js';

type Q = Pick<PoolClient, 'query'>;

/** Advisory externa do mundo: antes de qualquer trava de cidadão (ADR 0013 §4.5, ADR 0010 §8.3). */
export const AGR_WORLD_LOCK = `SELECT pg_advisory_xact_lock(hashtext('agr:world'))`;

const versionByHash = new Map<string, number>();

/** Versão (smallint) da configuração de regras vigente; grava na primeira vez (hash estável). */
export async function ensureAgrRulesVersion(client: Q, cfg: AggressionConfig): Promise<number> {
  const hash = agrRulesHash(cfg);
  const cached = versionByHash.get(hash);
  if (cached !== undefined) {
    const ok = await client.query('SELECT 1 FROM agr_rules_versions WHERE version = $1 AND config_hash = $2', [cached, hash]);
    if ((ok.rowCount ?? 0) > 0) return cached;
  }
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('agr:rules_version'))`);
  const found = await client.query<{ version: number }>('SELECT version FROM agr_rules_versions WHERE config_hash = $1', [hash]);
  let version = found.rows[0]?.version;
  if (version === undefined) {
    const ins = await client.query<{ version: number }>(
      `INSERT INTO agr_rules_versions (version, config_hash, config)
       VALUES ((SELECT coalesce(max(version), 0) + 1 FROM agr_rules_versions), $1, $2::jsonb) RETURNING version`,
      [hash, JSON.stringify(rulesParams(cfg))],
    );
    version = ins.rows[0]!.version;
  }
  versionByHash.set(hash, version);
  return version;
}

export interface TriggerRow {
  seq: number;
  npc_citizen_id: string;
  target_ref: string;
  kind: 'provocation' | 'encounter' | 'scene_step' | 'contract';
  event_id: string;
  p_milli: number;
  virtual_time: Date;
  caused_by: string;
}

/** Gatilhos do NPC ainda não consumidos por nenhuma avaliação, do maior P para o menor. */
export async function unconsumedTriggers(client: Q, npcId: string): Promise<TriggerRow[]> {
  const { rows } = await client.query<TriggerRow & { seq: string }>(
    `SELECT t.seq::text AS seq, t.npc_citizen_id, t.target_ref, t.kind, t.event_id, t.p_milli, t.virtual_time, t.caused_by
       FROM aggression_triggers t
      WHERE t.npc_citizen_id = $1
        AND t.seq > coalesce((SELECT max(e.trigger_seq) FROM aggression_evaluations e WHERE e.npc_citizen_id = $1), 0)
      ORDER BY t.p_milli DESC, t.seq`,
    [npcId],
  );
  return rows.map((r) => ({ ...r, seq: Number(r.seq) }));
}

export interface SceneRow {
  id: string;
  npc_citizen_id: string;
  target_ref: string;
  task_id: string | null;
  status: 'active' | 'closing' | 'closed';
  step: number;
  max_step: number;
  unrestrained: boolean;
  rolls: Record<string, number>;
  outcome: string | null;
  first_hit_by: 'npc' | 'target' | null;
  hits_dealt: number;
  hits_taken: number;
  incident_id: string | null;
  started_virtual: Date;
  closed_virtual: Date | null;
  started_real: Date;
  step_since_real: Date;
  contact_real: Date | null;
  /** Hora REAL em que o resultado do `npc.confront` chegou (0059; o fechamento espera 10 s sem queda). */
  result_real: Date | null;
  caused_by: string;
  rules_version: number;
}

const SCENE_COLS = `id, npc_citizen_id, target_ref, task_id, status, step, max_step, unrestrained, rolls, outcome, first_hit_by,
  hits_dealt, hits_taken, incident_id, started_virtual, closed_virtual, started_real, step_since_real, contact_real, result_real, caused_by, rules_version`;

/** Cena aberta (ativa ou em fechamento) do NPC, travada. */
export async function openSceneOf(client: Q, npcId: string, forUpdate = true): Promise<SceneRow | null> {
  const { rows } = await client.query<SceneRow>(
    `SELECT ${SCENE_COLS} FROM aggression_scenes WHERE npc_citizen_id = $1 AND status IN ('active', 'closing') ${forUpdate ? 'FOR UPDATE' : ''}`,
    [npcId],
  );
  return rows[0] ?? null;
}

export async function sceneById(client: Q, id: string, forUpdate = false): Promise<SceneRow | null> {
  const { rows } = await client.query<SceneRow>(`SELECT ${SCENE_COLS} FROM aggression_scenes WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [id]);
  return rows[0] ?? null;
}

/** Existe cena ativa de OUTRO NPC no mundo (no MVP, uma cena ativa por vez)? */
export async function otherActiveScene(client: Q, npcId: string): Promise<boolean> {
  const r = await client.query(`SELECT 1 FROM aggression_scenes WHERE status = 'active' AND npc_citizen_id <> $1 LIMIT 1`, [npcId]);
  return (r.rowCount ?? 0) > 0;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type LimitReason = 'npc_cooldown' | 'pair_cooldown';

/**
 * Cooldowns de COMEÇAR uma cena (§4.5). Depois de uma cena com D2 ou mais o NPC espera
 * `LW_AGR_NPC_COOLDOWN_H`, e o mesmo par `LW_AGR_PAIR_COOLDOWN_H`; depois de uma cena que ficou no
 * D1, o par espera `LW_AGR_PAIR_COOLDOWN_VERBAL_H`. Conta pelo fim da cena (hora virtual).
 */
export async function startCooldown(client: Q, cfg: AggressionConfig, npcId: string, targetRef: string, now: Date): Promise<LimitReason | null> {
  const npc = await client.query(
    `SELECT 1 FROM aggression_scenes
      WHERE npc_citizen_id = $1 AND max_step >= 2 AND coalesce(closed_virtual, started_virtual) > $2 LIMIT 1`,
    [npcId, new Date(now.getTime() - cfg.npcCooldownH * HOUR_MS)],
  );
  if ((npc.rowCount ?? 0) > 0) return 'npc_cooldown';
  const pair = await client.query(
    `SELECT 1 FROM aggression_scenes
      WHERE npc_citizen_id = $1 AND target_ref = $2
        AND coalesce(closed_virtual, started_virtual) > CASE WHEN max_step >= 2 THEN $3::timestamptz ELSE $4::timestamptz END LIMIT 1`,
    [npcId, targetRef, new Date(now.getTime() - cfg.pairCooldownH * HOUR_MS), new Date(now.getTime() - cfg.pairCooldownVerbalH * HOUR_MS)],
  );
  return (pair.rowCount ?? 0) > 0 ? 'pair_cooldown' : null;
}

export type ContactLimit = 'day_cap' | 'player_day_cap' | 'real_gap';

/**
 * Limites de CONTATO (subir a D2 ou mais, §4.5): cenas com contato por dia virtual no mundo e
 * contra o jogador, e intervalo REAL mínimo entre cenas com contato contra o jogador. Conta nas
 * tabelas, sob a advisory `agr:world`.
 */
export async function contactLimit(client: Q, cfg: AggressionConfig, targetRef: string, now: Date, sceneId: string): Promise<ContactLimit | null> {
  const day = new Date(now.getTime() - (now.getTime() % DAY_MS));
  const counts = await client.query<{ world: string; player: string }>(
    `SELECT count(*)::text AS world, count(*) FILTER (WHERE target_ref LIKE 'player:%')::text AS player
       FROM aggression_scenes
      WHERE id <> $3 AND max_step >= 2 AND started_virtual >= $1 AND started_virtual < $2`,
    [day, new Date(day.getTime() + DAY_MS), sceneId],
  );
  const c = counts.rows[0]!;
  if (Number(c.world) >= cfg.maxScenesPerDay) return 'day_cap';
  if (targetRef.startsWith('player:') && Number(c.player) >= cfg.maxVsPlayerPerDay) return 'player_day_cap';
  if (targetRef.startsWith('player:') && cfg.minRealGapMin > 0) {
    const gap = await client.query(
      `SELECT 1 FROM aggression_scenes
        WHERE id <> $3 AND target_ref LIKE 'player:%' AND contact_real IS NOT NULL AND contact_real > $1::timestamptz - make_interval(secs => $2::float8) LIMIT 1`,
      [new Date(cfg.realNowMs()), cfg.minRealGapMin * 60, sceneId],
    );
    if ((gap.rowCount ?? 0) > 0) return 'real_gap';
  }
  return null;
}

/** Cenas sem freio (ou com D4 e D5) na semana virtual: o teto semanal da escala letal (§4.5). */
export async function lethalThisWeek(client: Q, now: Date, excludeScene: string): Promise<number> {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM aggression_scenes WHERE id <> $2 AND (unrestrained OR max_step >= 4) AND started_virtual > $1`,
    [new Date(now.getTime() - 7 * DAY_MS), excludeScene],
  );
  return Number(r.rows[0]!.n);
}

export interface EvaluationInput {
  key: string;
  npcId: string;
  targetRef: string;
  sceneId: string | null;
  trigger: TriggerRow['kind'];
  triggerSeq: number;
  inputs: Record<string, unknown>;
  netMilli: number | null;
  allowedStep: number;
  rollMilli: number | null;
  decidedStep: number;
  action: 'none' | 'start' | 'rise' | 'hold' | 'disengage' | 'blocked';
  blockedReason: string | null;
  virtualTime: Date;
  causedBy: string;
  rulesVersion: number;
}

/** Grava a avaliação (só acréscimo). Devolve false se a chave já existia (reprocessamento). */
export async function insertEvaluation(client: Q, e: EvaluationInput): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO aggression_evaluations (idempotency_key, npc_citizen_id, target_ref, scene_id, trigger, trigger_seq, inputs, net_milli,
                                         allowed_step, roll_milli, decided_step, action, blocked_reason, virtual_time, caused_by, rules_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [e.key, e.npcId, e.targetRef, e.sceneId, e.trigger, e.triggerSeq, JSON.stringify(e.inputs), e.netMilli, e.allowedStep, e.rollMilli,
      e.decidedStep, e.action, e.blockedReason, e.virtualTime, e.causedBy, e.rulesVersion],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Evento do mundo da cena (`agr.scene_started`, `agr.scene_step`, `agr.scene_closed`), com a causa. */
export async function recordAgrEvent(client: Q, type: string, payload: Record<string, unknown>, vt: Date, causedBy: string): Promise<void> {
  await client.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
     VALUES (gen_random_uuid(), $1, $2::jsonb, now(), $3, $4)`,
    [type, JSON.stringify(payload), vt, causedBy],
  );
}
