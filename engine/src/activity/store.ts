import type { PoolClient } from '../db.js';
import { createPgRoutineGuards, type RoutineGuards } from '../domain/routine/guards.js';
import type { ActivityConfig } from './config.js';
import type { Layer } from './relevance.js';

/** Linha de citizen_activity. */
export interface ActivityRow {
  citizen_id: string;
  layer: Layer;
  relevance: number;
  layer_caused_by: string;
  layer_since: Date;
  signal_at: Date | null;
  relevance_at: Date | null;
  next_a_at: Date | null;
  next_b_at: Date | null;
  pinned_layer: Layer | null;
}

/** Guardas da rotina com o timeout de presença da configuração (uma instância por valor). */
const guardsByTimeout = new Map<number, RoutineGuards>();
export function guardsFor(cfg: Pick<ActivityConfig, 'presenceTimeoutMs'>): RoutineGuards {
  let g = guardsByTimeout.get(cfg.presenceTimeoutMs);
  if (!g) {
    g = createPgRoutineGuards({ presenceTimeoutMs: cfg.presenceTimeoutMs });
    guardsByTimeout.set(cfg.presenceTimeoutMs, g);
  }
  return g;
}

export const COLS = `citizen_id, layer, relevance::float8 AS relevance, layer_caused_by, layer_since, signal_at, relevance_at,
              next_a_at, next_b_at, pinned_layer`;

export async function getActivity(client: Pick<PoolClient, 'query'>, citizenId: string, forUpdate = false): Promise<ActivityRow | null> {
  const { rows } = await client.query<ActivityRow>(
    `SELECT ${COLS} FROM citizen_activity WHERE citizen_id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [citizenId],
  );
  return rows[0] ?? null;
}

/**
 * Troca de camada: grava a linha e o log. Ao entrar em B sem vaga de plano agendada, agenda
 * `next_b_at` = agora (ADR 0007 §4.4). Não faz nada se a camada já é `to`.
 */
export async function setLayer(
  client: PoolClient,
  row: Pick<ActivityRow, 'citizen_id' | 'layer' | 'next_b_at'>,
  to: Layer,
  relevance: number,
  causedBy: string,
  now: Date,
): Promise<boolean> {
  if (row.layer === to) return false;
  await client.query(
    `UPDATE citizen_activity
        SET layer = $2, layer_caused_by = $3, layer_since = $4, relevance = $5, updated_at = now(),
            next_b_at = CASE WHEN $2 = 'B' AND next_b_at IS NULL THEN $4 ELSE next_b_at END
      WHERE citizen_id = $1`,
    [row.citizen_id, to, causedBy, now, relevance],
  );
  await client.query(
    `INSERT INTO citizen_activity_log (citizen_id, from_layer, to_layer, relevance, caused_by, virtual_time)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [row.citizen_id, row.layer, to, relevance, causedBy, now],
  );
  return true;
}

/** Sinal novo (mensagem, tarefa, materialização): só avança `signal_at` (§3.3). */
export async function touchSignal(client: Pick<PoolClient, 'query'>, citizenId: string, at: Date): Promise<void> {
  await client.query(
    `UPDATE citizen_activity SET signal_at = $2, updated_at = now()
      WHERE citizen_id = $1 AND (signal_at IS NULL OR signal_at < $2)`,
    [citizenId, at],
  );
}

// Trava só das promoções para C (curta): duas promoções simultâneas não leem a mesma vaga.
export const C_LOCK = `SELECT pg_advisory_xact_lock(hashtext('lw:activity:c'))`;

/**
 * Ordem de travas das camadas (follow-up do #46; ADR 0007 §4.3): **cidadão → trava de C →
 * citizen_activity**. O gatilho de posição (`lw_activity_position_changed`) trava o cidadão (a linha
 * que muda) e depois a linha de camada dele; o motor de tarefas e o turno do agente travam o
 * cidadão primeiro. Quem precisa das duas trava o cidadão antes.
 */
export async function lockCitizen(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<void> {
  await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [citizenId]);
}

export interface PromoteResult {
  promoted: boolean;
  /** Entrou acima do limite porque todos em C estão materializados (activity_c_over_cap). */
  overCap: boolean;
  /** NPC que desceu de C para B para abrir vaga. */
  displaced: string | null;
}

/**
 * Sobe o NPC para C (ADR 0007 §4.2). Trava o cidadão, depois a trava de C, depois a linha. Com vaga, sobe. Sem vaga, o NPC de menor escore em C
 * SEM entidade materializada desce para B; se todos estão materializados, entra mesmo assim
 * (interação com jogador nunca é negada por limite) e devolve overCap. Sem linha (jogador,
 * rebaixado): nada.
 */
export async function promoteToC(
  client: PoolClient,
  citizenId: string,
  causedBy: string,
  now: Date,
  cfg: Pick<ActivityConfig, 'cMax' | 'presenceTimeoutMs'>,
  relevance?: number,
): Promise<PromoteResult> {
  const none: PromoteResult = { promoted: false, overCap: false, displaced: null };
  await lockCitizen(client, citizenId); // cidadão → trava de C → linha (ordem das camadas)
  await client.query(C_LOCK);
  const row = await getActivity(client, citizenId, true);
  if (!row) return none;
  if (row.pinned_layer && row.pinned_layer !== 'C') return none;
  await touchSignal(client, citizenId, now);
  if (row.layer === 'C') return none;

  const inC = await client.query<{ citizen_id: string; relevance: number }>(
    `SELECT citizen_id, relevance::float8 AS relevance FROM citizen_activity
      WHERE layer = 'C' AND citizen_id <> $1 ORDER BY relevance, citizen_id`,
    [citizenId],
  );
  let overCap = false;
  let displaced: string | null = null;
  if (inC.rows.length >= cfg.cMax) {
    const physical = await guardsFor(cfg).materialized(client, inC.rows.map((r) => r.citizen_id));
    const victim = inC.rows.find((r) => !physical.has(r.citizen_id) && r.citizen_id !== citizenId);
    if (victim) {
      const v = await getActivity(client, victim.citizen_id, true);
      if (v && !v.pinned_layer) {
        await setLayer(client, v, 'B', v.relevance, causedBy, now);
        displaced = victim.citizen_id;
      } else {
        overCap = true;
      }
    } else {
      overCap = true;
    }
  }
  await setLayer(client, row, 'C', relevance ?? Math.max(row.relevance, 60), causedBy, now);
  return { promoted: true, overCap, displaced };
}
