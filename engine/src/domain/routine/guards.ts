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
}

/** Estados de tarefa que ocupam o corpo do cidadão (ADR 0004 §7). */
export const ACTIVE_MOVEMENT_TASK_STATUSES = ['accepted', 'en_route', 'arrived', 'in_progress'] as const;

/** Padrão de LW_NPC_PRESENCE_TIMEOUT_MIN (minutos reais). */
export const DEFAULT_PRESENCE_TIMEOUT_MS = 30 * 60_000;

/**
 * Presença física de um NPC pelo último `npc.entity.state` (ordem de ingestão):
 * - `none`: nunca materializou;
 * - `dematerialized`: o último estado é `dematerialized`;
 * - `materialized`: o último estado é outro (spawned, moving, materialized...) E (o evento é recente,
 *   recebido há no máximo o timeout, OU o NPC tem tarefa não terminal);
 * - `unknown`: materializado no último sinal, mas sem `npc.entity.state` há mais que o timeout e sem
 *   tarefa ativa. A ponte remove NPC ocioso sem tarefa em `lw_npc_idle_ttl_s` (300 s) e avisa com
 *   `dematerialized`; passar do timeout sem aviso é perda de sinal (ponte caiu sem `bridge_restart`,
 *   evento perdido). Nesse caso a rotina volta a agir, em vez de prender o NPC para sempre.
 *   **Nunca** vale para NPC com tarefa ativa: aí ele continua `materialized`.
 */
export type Presence = 'none' | 'dematerialized' | 'materialized' | 'unknown';

export interface PresenceRow {
  citizen_id: string;
  presence: Presence;
  /** Último `npc.entity.state` do cidadão (para a chave idempotente do aviso). */
  last_event_id: string | null;
}

/**
 * Fragmento SQL (LATERAL) com a presença do cidadão (`idText`: o citizen_id como texto, para o
 * índice de world_events; `idUuid`: como uuid, para o de tasks) e o timeout em ms no parâmetro
 * `timeoutParam`. Usado pelos guardas e pela leitura de sinais da
 * relevância, para as duas verem a mesma coisa numa consulta só. Usa o índice da 0009
 * (`world_events_npc_entity_state_idx`).
 */
export function presenceLateral(idText: string, idUuid: string, timeoutParam: string): string {
  return `LEFT JOIN LATERAL (
      SELECT e.id::text AS last_event_id,
             CASE
               WHEN e.payload ->> 'state' = 'dematerialized' THEN 'dematerialized'
               WHEN e.received_at >= now() - make_interval(secs => ${timeoutParam}::float8 / 1000) THEN 'materialized'
               WHEN EXISTS (SELECT 1 FROM tasks t
                             WHERE t.assignee_citizen_id = ${idUuid}
                               AND t.status NOT IN ('completed', 'failed', 'cancelled')) THEN 'materialized'
               ELSE 'unknown'
             END AS presence
        FROM world_events e
       WHERE e.type = 'npc.entity.state' AND e.payload ->> 'citizen_id' = ${idText}
       ORDER BY e.payload ->> 'citizen_id', e.ingest_seq DESC
       LIMIT 1
    ) pres ON true`;
}

/** Presença de cada cidadão de `ids` (os sem evento vêm como `none`). */
export async function readPresence(
  client: Pick<PoolClient, 'query'>,
  ids: readonly string[],
  timeoutMs: number = DEFAULT_PRESENCE_TIMEOUT_MS,
): Promise<Map<string, PresenceRow>> {
  const out = new Map<string, PresenceRow>();
  if (ids.length === 0) return out;
  const { rows } = await client.query<{ citizen_id: string; presence: Presence | null; last_event_id: string | null }>(
    `SELECT ids.id AS citizen_id, pres.presence, pres.last_event_id
       FROM unnest($1::text[]) AS ids(id)
       ${presenceLateral('ids.id', 'ids.id::uuid', '$2')}`,
    [ids, timeoutMs],
  );
  for (const r of rows) out.set(r.citizen_id, { citizen_id: r.citizen_id, presence: r.presence ?? 'none', last_event_id: r.last_event_id });
  return out;
}

/**
 * Implementação sobre o banco:
 * - tarefa ativa: `tasks.is_movement` com status em ACTIVE_MOVEMENT_TASK_STATUSES (ADR 0004;
 *   `pending` = aguardando, não ocupa);
 * - materializado: presença `materialized` (acima). Presença `unknown` (sem sinal há mais que o
 *   timeout e sem tarefa ativa) NÃO conta: a rotina volta a agir. Provisório até C3/C6 terem um
 *   registro de presença física próprio; basta trocar esta função.
 */
export function createPgRoutineGuards(opts: { presenceTimeoutMs?: number } = {}): RoutineGuards {
  const timeoutMs = opts.presenceTimeoutMs ?? DEFAULT_PRESENCE_TIMEOUT_MS;
  return {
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
      const presence = await readPresence(client, ids, timeoutMs);
      return new Set([...presence.values()].filter((p) => p.presence === 'materialized').map((p) => p.citizen_id));
    },
  };
}

/** Guardas com o timeout padrão de presença (30 min). */
export const pgRoutineGuards: RoutineGuards = createPgRoutineGuards();
