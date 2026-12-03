import type { PoolClient } from '../../db.js';

/**
 * Ganchos que dizem à rotina (C4) quem ela NÃO pode mover. A rotina só consulta; quem
 * cria/encerra tarefas é o motor de tarefas (C3) e quem materializa é a ponte (B4/C6).
 */
export interface RoutineGuards {
  /** Cidadãos (dentre `ids`) com tarefa de deslocamento ativa. */
  withActiveMovementTask(client: PoolClient, ids: readonly string[]): Promise<Set<string>>;
  /** Cidadãos (dentre `ids`) materializados na ponte agora. */
  materialized(client: PoolClient, ids: readonly string[]): Promise<Set<string>>;
  /**
   * Presença de cada cidadão (opcional). Com ela, o tick da rotina sem as camadas avisa quem ficou
   * `unknown` (evento e alerta), como o job `layer_a` faz.
   */
  presence?(client: PoolClient, ids: readonly string[]): Promise<Map<string, PresenceRow>>;
  /** Configuração da presença destes guardas (para o aviso). */
  readonly presenceConfig?: PresenceConfig;
}

/** Estados de tarefa que ocupam o corpo do cidadão (ADR 0004 §7). */
export const ACTIVE_MOVEMENT_TASK_STATUSES = ['accepted', 'en_route', 'arrived', 'in_progress'] as const;

/** Padrão de LW_NPC_PRESENCE_TIMEOUT_MIN (minutos reais). */
export const DEFAULT_PRESENCE_TIMEOUT_MS = 30 * 60_000;
/** Padrão de LW_MATERIALIZE_RADIUS_M (o mesmo raio que materializa o NPC perto do jogador). */
export const DEFAULT_PRESENCE_NEAR_RADIUS_M = 300;

/** Prazo sem sinal e raio "perto de jogador" da presença. */
export interface PresenceConfig {
  timeoutMs: number;
  nearRadiusM: number;
}
export const DEFAULT_PRESENCE: PresenceConfig = { timeoutMs: DEFAULT_PRESENCE_TIMEOUT_MS, nearRadiusM: DEFAULT_PRESENCE_NEAR_RADIUS_M };

/**
 * Último `npc.entity.state` que deixa a entidade parada no mundo, sem sinal periódico: terminal
 * (ped morto, carro destruído, stuck; só um dematerialize bem-sucedido a tira, CONTRACT §2) ou
 * jogador dentro do carro.
 */
export const HOLDING_ENTITY_STATES = ['ped_dead', 'vehicle_destroyed', 'stuck', 'player_entered_vehicle'] as const;

/**
 * Presença física de um NPC pelo último `npc.entity.state` (ordem de ingestão):
 * - `none`: nunca materializou;
 * - `dematerialized`: o último estado é `dematerialized`;
 * - `materialized`: o último estado é outro e há indício de que a entidade continua no mundo
 *   (`reason`):
 *   - `signal`: o evento é recente (recebido há no máximo o timeout);
 *   - `holding_state`: o último estado é terminal ou "jogador no carro" (HOLDING_ENTITY_STATES);
 *   - `active_task`: o NPC tem tarefa não terminal;
 *   - `dematerialize_failed`: a última tarefa física dele terminou com `npc.dematerialize` sem ok
 *     (`passenger_aboard`, `when_hidden` com jogador por perto; o motor marca
 *     `params.dematerialize_failed`);
 *   - `player_near`: a última posição de algum jogador, recebida dentro do timeout, está a até
 *     `nearRadiusM` das últimas coords da entidade (revisão do #61, B1);
 * - `unknown`: nenhum desses. A ponte remove NPC ocioso sem tarefa em `lw_npc_idle_ttl_s` (300 s) e
 *   avisa com `dematerialized`; passar do timeout sem aviso e sem indício é perda de sinal (ponte
 *   caiu sem `bridge_restart`, evento perdido). Nesse caso a rotina volta a agir, em vez de prender o
 *   NPC para sempre.
 *
 * Diferença para a densidade (tasks/density.ts): lá a vaga da região conta pela situação física
 * da TAREFA (até 24 h depois de encerrada), um teto conservador do que a ponte pode ter no mundo.
 * Aqui a pergunta é outra: a rotina pode mover a posição lógica? Ela se apoia no sinal da entidade,
 * com o timeout de presença. As duas podem divergir (um NPC `unknown` ainda contar na vaga até o
 * dematerialize da tarefa), e a divergência é a favor da cautela nas duas.
 */
export type Presence = 'none' | 'dematerialized' | 'materialized' | 'unknown';
export type PresenceReason = 'signal' | 'holding_state' | 'active_task' | 'dematerialize_failed' | 'player_near';

export interface PresenceRow {
  citizen_id: string;
  presence: Presence;
  /** Por que conta como materializado (só com `presence = materialized`). */
  reason: PresenceReason | null;
  /** Último `npc.entity.state` do cidadão (para a chave idempotente do aviso). */
  last_event_id: string | null;
}

/**
 * Última posição de cada jogador (varredura solta no índice da 0009,
 * `(payload->>'citizenid', ingest_seq DESC) WHERE type='player.position'`): uma linha por jogador,
 * custo proporcional ao número de jogadores, não ao histórico. Colunas: cid, x, y, z, virtual_time,
 * received_at.
 */
export const LATEST_PLAYER_POSITIONS_SQL = `WITH RECURSIVE players(cid) AS (
       (SELECT payload ->> 'citizenid' FROM world_events
         WHERE type = 'player.position' AND payload ->> 'citizenid' IS NOT NULL
         ORDER BY payload ->> 'citizenid' LIMIT 1)
       UNION ALL
       SELECT (SELECT payload ->> 'citizenid' FROM world_events
                WHERE type = 'player.position' AND payload ->> 'citizenid' > p.cid
                ORDER BY payload ->> 'citizenid' LIMIT 1)
         FROM players p WHERE p.cid IS NOT NULL
     )
     SELECT p.cid, last.x, last.y, last.z, last.virtual_time, last.received_at
       FROM players p
       CROSS JOIN LATERAL (
         SELECT (e.payload -> 'coords' ->> 'x')::float8 AS x, (e.payload -> 'coords' ->> 'y')::float8 AS y,
                (e.payload -> 'coords' ->> 'z')::float8 AS z, e.virtual_time, e.received_at
           FROM world_events e
          WHERE e.type = 'player.position' AND e.payload ->> 'citizenid' = p.cid
          ORDER BY e.payload ->> 'citizenid', e.ingest_seq DESC LIMIT 1
       ) last
      WHERE p.cid IS NOT NULL`;

/**
 * Fragmento SQL (LATERAL `pres`, colunas presence, reason, last_event_id) com a presença do
 * cidadão. `idText`: o citizen_id como texto, para o índice de world_events; `idUuid`: como uuid,
 * para o de tasks. `timeoutParam` (ms) e `radiusParam` (m): parâmetros da consulta. Usado pelos
 * guardas e pela leitura de sinais da relevância, para as duas verem a mesma coisa numa consulta
 * só. Usa o índice da 0009 (`world_events_npc_entity_state_idx`). Os ramos depois do sinal recente
 * são subconsultas do CASE: só rodam para quem está sem sinal (poucos).
 */
export function presenceLateral(idText: string, idUuid: string, timeoutParam: string, radiusParam: string): string {
  const timeout = `make_interval(secs => ${timeoutParam}::float8 / 1000)`;
  const holding = HOLDING_ENTITY_STATES.map((s) => `'${s}'`).join(', ');
  return `LEFT JOIN LATERAL (
      SELECT e.id::text AS last_event_id,
             CASE
               WHEN e.payload ->> 'state' = 'dematerialized' THEN NULL
               WHEN e.received_at >= now() - ${timeout} THEN 'signal'
               WHEN e.payload ->> 'state' IN (${holding}) THEN 'holding_state'
               WHEN EXISTS (SELECT 1 FROM tasks t
                             WHERE t.assignee_citizen_id = ${idUuid}
                               AND t.status NOT IN ('completed', 'failed', 'cancelled')) THEN 'active_task'
               WHEN (SELECT t.params ? 'dematerialize_failed' FROM tasks t
                      WHERE t.assignee_citizen_id = ${idUuid} AND t.params ? 'materialized_at_virtual'
                      ORDER BY t.created_at DESC, t.chain_seq DESC NULLS LAST, t.id DESC LIMIT 1) THEN 'dematerialize_failed'
               WHEN jsonb_typeof(e.payload -> 'coords') = 'object' AND EXISTS (
                      SELECT 1 FROM (${LATEST_PLAYER_POSITIONS_SQL}) pp
                       WHERE pp.received_at >= now() - ${timeout}
                         AND sqrt(power(pp.x - (e.payload -> 'coords' ->> 'x')::float8, 2)
                                + power(pp.y - (e.payload -> 'coords' ->> 'y')::float8, 2)
                                + power(coalesce(pp.z, 0) - coalesce((e.payload -> 'coords' ->> 'z')::float8, 0), 2))
                             <= ${radiusParam}::float8) THEN 'player_near'
             END AS reason,
             e.payload ->> 'state' AS last_state
        FROM world_events e
       WHERE e.type = 'npc.entity.state' AND e.payload ->> 'citizen_id' = ${idText}
       ORDER BY e.payload ->> 'citizen_id', e.ingest_seq DESC
       LIMIT 1
    ) pres0 ON true
    LEFT JOIN LATERAL (
      SELECT pres0.last_event_id, pres0.reason,
             CASE WHEN pres0.last_event_id IS NULL THEN NULL
                  WHEN pres0.last_state = 'dematerialized' THEN 'dematerialized'
                  WHEN pres0.reason IS NOT NULL THEN 'materialized'
                  ELSE 'unknown' END AS presence
    ) pres ON true`;
}

/** Presença de cada cidadão de `ids` (os sem evento vêm como `none`). */
export async function readPresence(
  client: Pick<PoolClient, 'query'>,
  ids: readonly string[],
  cfg: PresenceConfig = DEFAULT_PRESENCE,
): Promise<Map<string, PresenceRow>> {
  const out = new Map<string, PresenceRow>();
  if (ids.length === 0) return out;
  const { rows } = await client.query<{ citizen_id: string; presence: Presence | null; reason: PresenceReason | null; last_event_id: string | null }>(
    `SELECT ids.id AS citizen_id, pres.presence, pres.reason, pres.last_event_id
       FROM unnest($1::text[]) AS ids(id)
       ${presenceLateral('ids.id', 'ids.id::uuid', '$2', '$3')}`,
    [ids, cfg.timeoutMs, cfg.nearRadiusM],
  );
  for (const r of rows) {
    const presence = r.presence ?? 'none';
    out.set(r.citizen_id, { citizen_id: r.citizen_id, presence, reason: presence === 'materialized' ? r.reason : null, last_event_id: r.last_event_id });
  }
  return out;
}

/**
 * Implementação sobre o banco:
 * - tarefa ativa: `tasks.is_movement` com status em ACTIVE_MOVEMENT_TASK_STATUSES (ADR 0004;
 *   `pending` = aguardando, não ocupa);
 * - materializado: presença `materialized` (acima). Presença `unknown` (sem sinal há mais que o
 *   timeout e sem nenhum indício de entidade no mundo) NÃO conta: a rotina volta a agir.
 *   Provisório até C3/C6 terem um registro de presença física próprio; basta trocar esta função.
 */
export function createPgRoutineGuards(opts: Partial<PresenceConfig> = {}): RoutineGuards {
  const cfg: PresenceConfig = { ...DEFAULT_PRESENCE, ...opts };
  return {
    presenceConfig: cfg,
    async withActiveMovementTask(client, ids) {
      if (ids.length === 0) return new Set();
      const { rows } = await client.query<{ id: string }>(
        `SELECT DISTINCT assignee_citizen_id AS id
           FROM tasks
          WHERE is_movement AND status = ANY($2::text[]) AND assignee_citizen_id = ANY($1::uuid[])`,
        [ids, ACTIVE_MOVEMENT_TASK_STATUSES],
      );
      return new Set(rows.map((r) => r.id));
    },

    async materialized(client, ids) {
      const presence = await readPresence(client, ids, cfg);
      return new Set([...presence.values()].filter((p) => p.presence === 'materialized').map((p) => p.citizen_id));
    },

    presence(client, ids) {
      return readPresence(client, ids, cfg);
    },
  };
}

/** Guardas com a presença padrão (30 min, 300 m). */
export const pgRoutineGuards: RoutineGuards = createPgRoutineGuards();

/**
 * Aviso de presença perdida (follow-up do #46): grava o evento `npc.presence_unknown` (id
 * determinístico pelo último sinal: um por episódio, mesmo com o job reentregue, o tick repetido ou
 * duas instâncias) e, só na primeira vez, o alerta `physical.presence_unknown`. Não faz nada se a
 * presença não é `unknown`. Devolve true quando gravou agora. Usado pelo job `layer_a` e pelo tick
 * da rotina sem as camadas.
 */
export async function recordUnknownPresence(
  client: Pick<PoolClient, 'query'>,
  p: PresenceRow,
  opts: { timeoutMs: number; virtualTime: Date; causedBy: string; log: { warn: (obj: object, msg: string) => void } },
): Promise<boolean> {
  if (p.presence !== 'unknown' || !p.last_event_id) return false;
  const timeoutMin = Math.round(opts.timeoutMs / 60_000);
  const detail = { citizen_id: p.citizen_id, last_event_id: p.last_event_id, timeout_min: timeoutMin };
  const ins = await client.query<{ id: string }>(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
     VALUES (md5('npc.presence_unknown:' || $1)::uuid, 'npc.presence_unknown', $2, now(), $3, $4)
     ON CONFLICT (id) DO NOTHING
     RETURNING id::text AS id`,
    [p.last_event_id, JSON.stringify(detail), opts.virtualTime, opts.causedBy],
  );
  const eventId = ins.rows[0]?.id;
  if (!eventId) return false;
  await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('physical.presence_unknown', 'warning', $1, $2)`, [
    `event:${eventId}`,
    JSON.stringify(detail),
  ]);
  opts.log.warn(
    { ...detail, alert: 'physical.presence_unknown' },
    'ALERTA: NPC sem sinal da ponte, sem tarefa e sem indício de entidade perto de jogador; presença desconhecida, a rotina volta a agir',
  );
  return true;
}
