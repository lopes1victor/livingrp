import type { PoolClient } from '../db.js';
import { presenceLateral, type Presence } from '../domain/routine/guards.js';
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

export interface PlayerXy {
  x: number;
  y: number;
}

/**
 * Última posição de cada jogador, lida UMA vez por passada do worker (ADR 0007; follow-up do #46).
 *
 * A consulta é uma varredura solta (loose index scan) no índice da 0009
 * (`world_events_player_position_idx`: `(payload->>'citizenid', ingest_seq DESC) WHERE type =
 * 'player.position'`): pula de jogador em jogador e lê só a linha mais recente de cada um. O custo
 * cresce com o número de jogadores, não com o histórico de posições (a 1 Hz, 86 400 linhas por dia).
 * A posição só conta se for da janela (`virtual_time >= windowStart`).
 *
 * Nota: a 0022 tentou criar um índice por `virtual_time` com o MESMO nome do índice da 0009; com
 * `IF NOT EXISTS`, ele nunca foi criado. Esta consulta não precisa dele.
 */
export async function latestPlayerPositions(client: Pick<PoolClient, 'query'>, windowStart: Date): Promise<PlayerXy[]> {
  const { rows } = await client.query<{ x: number; y: number }>(
    `WITH RECURSIVE players(cid) AS (
       (SELECT payload ->> 'citizenid' FROM world_events
         WHERE type = 'player.position' AND payload ->> 'citizenid' IS NOT NULL
         ORDER BY payload ->> 'citizenid' LIMIT 1)
       UNION ALL
       SELECT (SELECT payload ->> 'citizenid' FROM world_events
                WHERE type = 'player.position' AND payload ->> 'citizenid' > p.cid
                ORDER BY payload ->> 'citizenid' LIMIT 1)
         FROM players p WHERE p.cid IS NOT NULL
     )
     SELECT last.x, last.y
       FROM players p
       CROSS JOIN LATERAL (
         SELECT (e.payload -> 'coords' ->> 'x')::float8 AS x, (e.payload -> 'coords' ->> 'y')::float8 AS y, e.virtual_time
           FROM world_events e
          WHERE e.type = 'player.position' AND e.payload ->> 'citizenid' = p.cid
          ORDER BY e.payload ->> 'citizenid', e.ingest_seq DESC LIMIT 1
       ) last
      WHERE p.cid IS NOT NULL AND last.virtual_time >= $1`,
    [windowStart],
  );
  return rows.map((r) => ({ x: Number(r.x), y: Number(r.y) }));
}

/**
 * Cache de uma passada do worker: as posições dos jogadores são as mesmas para os N jobs de
 * relevância da passada. A chave é o início da janela; uma janela nova (relógio andou) relê.
 */
export class PassCache {
  private players: { key: number; value: Promise<PlayerXy[]> } | undefined;
  reads = 0;

  playerPositions(client: Pick<PoolClient, 'query'>, windowStart: Date): Promise<PlayerXy[]> {
    const key = windowStart.getTime();
    if (!this.players || this.players.key !== key) {
      this.reads++;
      const value = latestPlayerPositions(client, windowStart);
      this.players = { key, value };
      // Falha não fica em cache: o próximo job tenta de novo.
      value.catch(() => {
        if (this.players?.value === value) this.players = undefined;
      });
    }
    return this.players.value;
  }
}

/**
 * Lê os sinais de relevância de um NPC na hora virtual `now` (só SELECT). Uma consulta por NPC:
 * sinais, posição lógica e presença física (guards.ts) juntos. As posições dos jogadores vêm do cache da
 * passada (`pass`), ou são lidas aqui sem ele.
 */
export async function readSignals(
  client: PoolClient,
  citizenId: string,
  now: Date,
  cfg: Pick<ActivityConfig, 'chatWindowMs' | 'presenceTimeoutMs'>,
  pass?: PassCache,
): Promise<RelevanceSignals> {
  const windowStart = new Date(now.getTime() - cfg.chatWindowMs);
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const { rows } = await client.query<{
    player_task: boolean;
    recent_chat: boolean;
    player_contract: boolean;
    employed: boolean;
    narrative: boolean;
    x: number | null;
    y: number | null;
    presence: Presence | null;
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
                WHERE m.citizen_id = c.id AND m.importance >= 8 AND m.virtual_time >= $4) AS narrative,
       CASE c.logical_position ->> 'kind'
         WHEN 'at_place' THEN p.x WHEN 'coords' THEN (c.logical_position ->> 'x')::float8 END AS x,
       CASE c.logical_position ->> 'kind'
         WHEN 'at_place' THEN p.y WHEN 'coords' THEN (c.logical_position ->> 'y')::float8 END AS y,
       pres.presence
     FROM citizens c
     LEFT JOIN places p ON c.logical_position ->> 'kind' = 'at_place' AND p.id::text = c.logical_position ->> 'place_id'
     ${presenceLateral('c.id::text', 'c.id', '$5')}
     WHERE c.id = $1`,
    [citizenId, windowStart, now, weekAgo, cfg.presenceTimeoutMs],
  );
  const r = rows[0];
  // Mesma regra dos guardas da rotina: presença "unknown" (sem sinal e sem tarefa) não conta.
  const materialized = r?.presence === 'materialized';

  // Jogador online mais próximo (distância no plano): posição lógica do NPC (lugar ou coords; em
  // trânsito = desconhecida) contra a última posição de cada jogador na janela.
  let nearestPlayerM: number | null = null;
  if (r && r.x !== null && r.y !== null) {
    const me = { x: Number(r.x), y: Number(r.y) };
    const players = pass ? await pass.playerPositions(client, windowStart) : await latestPlayerPositions(client, windowStart);
    for (const p of players) {
      const d = Math.hypot(p.x - me.x, p.y - me.y);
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
