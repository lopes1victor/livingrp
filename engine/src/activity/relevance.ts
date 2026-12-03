import type { PoolClient } from '../db.js';
import { pgRoutineGuards } from '../domain/routine/guards.js';
import type { ActivityConfig, ActivityWeights } from './config.js';

/**
 * Escore de relevância e transições de camada (ADR 0007 §3.3 e §3.4). As funções puras ficam
 * separadas da leitura dos sinais no banco, para os testes de histerese não precisarem de banco.
 */

export type Layer = 'A' | 'B' | 'C';

export interface RelevanceSignals {
  materialized: boolean;
  playerTask: boolean;
  recentChat: boolean;
  /** Distância lógica (m) até o jogador online mais próximo; null = desconhecida. */
  nearestPlayerM: number | null;
  playerContract: boolean;
  decisionPoint: boolean;
  narrative: boolean;
}

export function relevanceScore(s: RelevanceSignals, w: ActivityWeights): number {
  let score = 0;
  if (s.materialized) score += w.materialized;
  if (s.playerTask) score += w.playerTask;
  if (s.recentChat) score += w.recentChat;
  if (s.nearestPlayerM !== null) {
    if (s.nearestPlayerM <= 500) score += w.near500;
    else if (s.nearestPlayerM <= 2000) score += w.near2000;
  }
  if (s.playerContract) score += w.playerContract;
  if (s.decisionPoint) score += w.decisionPoint;
  if (s.narrative) score += w.narrative;
  return Math.min(9999, Math.round(score * 100) / 100);
}

export interface LayerState {
  layer: Layer;
  layerSince: Date;
  pinned: Layer | null;
}

/**
 * Camada desejada pelo escore, com histerese (§3.4). Não olha vaga em C: quem chama decide
 * (promoção por evento e job de relevância usam a mesma trava, ver promote.ts).
 * - → C: escore >= 60;
 * - C → B: escore < 40, dwell mínimo em C e NÃO materializado (senão fica em C);
 * - → B: 30 <= escore < 60, ou ponto de decisão pendente;
 * - B → A: escore < 20 e dwell mínimo em B.
 */
export function desiredLayer(
  st: LayerState,
  score: number,
  signals: Pick<RelevanceSignals, 'materialized' | 'decisionPoint'>,
  now: Date,
  cfg: Pick<ActivityConfig, 'cMinDwellMs' | 'bMinDwellMs'>,
): Layer {
  if (st.pinned) return st.pinned;
  const dwell = now.getTime() - st.layerSince.getTime();
  if (score >= 60) return 'C';
  switch (st.layer) {
    case 'C':
      if (signals.materialized) return 'C';
      if (score >= 40 || dwell < cfg.cMinDwellMs) return 'C';
      return 'B'; // C desce um degrau por vez (B → A depois do dwell em B)
    case 'B':
      if (score >= 20 || signals.decisionPoint) return 'B';
      return dwell < cfg.bMinDwellMs ? 'B' : 'A';
    case 'A':
      return score >= 30 || signals.decisionPoint ? 'B' : 'A';
  }
}

interface Xyz {
  x: number;
  y: number;
  z: number;
}

/** Coordenadas lógicas do NPC (at_place → lugar; coords → coords; em trânsito → desconhecida). */
async function npcXyz(client: PoolClient, citizenId: string): Promise<Xyz | null> {
  const { rows } = await client.query<{ x: number | null; y: number | null; z: number | null }>(
    `SELECT CASE c.logical_position ->> 'kind'
              WHEN 'at_place' THEN p.x WHEN 'coords' THEN (c.logical_position ->> 'x')::float8 END AS x,
            CASE c.logical_position ->> 'kind'
              WHEN 'at_place' THEN p.y WHEN 'coords' THEN (c.logical_position ->> 'y')::float8 END AS y,
            CASE c.logical_position ->> 'kind'
              WHEN 'at_place' THEN p.z WHEN 'coords' THEN (c.logical_position ->> 'z')::float8 END AS z
       FROM citizens c
       LEFT JOIN places p ON c.logical_position ->> 'kind' = 'at_place' AND p.id::text = c.logical_position ->> 'place_id'
      WHERE c.id = $1`,
    [citizenId],
  );
  const r = rows[0];
  return r && r.x !== null && r.y !== null && r.z !== null ? { x: Number(r.x), y: Number(r.y), z: Number(r.z) } : null;
}

/** Lê os sinais de relevância de um NPC na hora virtual `now` (só SELECT). */
export async function readSignals(
  client: PoolClient,
  citizenId: string,
  now: Date,
  cfg: Pick<ActivityConfig, 'chatWindowMs'>,
): Promise<RelevanceSignals> {
  const windowStart = new Date(now.getTime() - cfg.chatWindowMs);
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const { rows } = await client.query<{
    player_task: boolean;
    recent_chat: boolean;
    player_contract: boolean;
    employed: boolean;
    narrative: boolean;
  }>(
    `SELECT
       EXISTS (SELECT 1 FROM tasks t JOIN citizens r ON r.id = t.requester_citizen_id
                WHERE t.assignee_citizen_id = c.id AND r.kind = 'player'
                  AND t.status IN ('pending', 'accepted', 'en_route', 'arrived', 'in_progress')) AS player_task,
       EXISTS (SELECT 1 FROM world_events e
                WHERE e.type IN ('phone.message.inbound', 'phone.call.inbound')
                  AND e.payload ->> 'to_number' = c.phone_number
                  AND e.virtual_time >= $2) AS recent_chat,
       EXISTS (SELECT 1 FROM occupations o JOIN citizens emp ON emp.id = o.employer_citizen_id
                WHERE o.citizen_id = c.id AND emp.kind = 'player' AND (o.valid_to IS NULL OR o.valid_to > $3)) AS player_contract,
       EXISTS (SELECT 1 FROM occupations o
                WHERE o.citizen_id = c.id AND (o.valid_to IS NULL OR o.valid_to > $3)) AS employed,
       EXISTS (SELECT 1 FROM memories m
                WHERE m.citizen_id = c.id AND m.importance >= 8 AND m.virtual_time >= $4) AS narrative
     FROM citizens c WHERE c.id = $1`,
    [citizenId, windowStart, now, weekAgo],
  );
  const r = rows[0];
  const materialized = (await pgRoutineGuards.materialized(client, [citizenId])).has(citizenId);

  // Jogador online mais próximo: última player.position de cada jogador na janela.
  let nearestPlayerM: number | null = null;
  const me = await npcXyz(client, citizenId);
  if (me) {
    const players = await client.query<{ x: number; y: number }>(
      `SELECT DISTINCT ON (payload ->> 'citizenid')
              (payload -> 'coords' ->> 'x')::float8 AS x, (payload -> 'coords' ->> 'y')::float8 AS y
         FROM world_events
        WHERE type = 'player.position' AND virtual_time >= $1
        ORDER BY payload ->> 'citizenid', ingest_seq DESC`,
      [windowStart],
    );
    for (const p of players.rows) {
      const d = Math.hypot(Number(p.x) - me.x, Number(p.y) - me.y);
      if (nearestPlayerM === null || d < nearestPlayerM) nearestPlayerM = d;
    }
  }

  return {
    materialized,
    playerTask: r?.player_task ?? false,
    recentChat: r?.recent_chat ?? false,
    nearestPlayerM,
    playerContract: r?.player_contract ?? false,
    // Ponto de decisão (§3.3): por ora, desempregado. Dívida e mensagem sem resposta entram depois.
    decisionPoint: r ? !r.employed : false,
    narrative: r?.narrative ?? false,
  };
}
