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

/**
 * Implementação padrão sobre o banco:
 * - tarefa ativa: `tasks.is_movement` com status em ACTIVE_MOVEMENT_TASK_STATUSES (ADR 0004;
 *   `pending` = aguardando, não ocupa);
 * - materializado: último `npc.entity.state` do cidadão em world_events (ordem de ingestão)
 *   diferente de `dematerialized`. Provisório até C3/C6 terem um registro de presença física
 *   próprio; basta trocar esta função.
 */
export const pgRoutineGuards: RoutineGuards = {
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
    if (ids.length === 0) return new Set();
    const { rows } = await client.query<{ id: string }>(
      `SELECT last.citizen_id AS id
         FROM (
           SELECT DISTINCT ON (payload ->> 'citizen_id') payload ->> 'citizen_id' AS citizen_id, payload ->> 'state' AS state
             FROM world_events
            WHERE type = 'npc.entity.state' AND payload ->> 'citizen_id' = ANY($1::text[])
            ORDER BY payload ->> 'citizen_id', ingest_seq DESC
         ) last
        WHERE last.state <> 'dematerialized'`,
      [ids],
    );
    return new Set(rows.map((r) => r.id));
  },
};
