import { z } from 'zod';
import type { AdminExtension } from '../routes/admin.js';

/**
 * Listagens SÓ DE LEITURA de eventos do mundo, tarefas e comandos da ponte (#10 e #26), plugadas
 * no painel pelo gancho `extensions`: herdam o token admin, o freio por IP e o escopo /v1/admin.
 * Payloads e resultados vão como estão (jsonb); a UI os mostra como texto.
 */

const limit = z.coerce.number().int().min(1).max(200).default(50);
const uuid = z.uuid();

const eventsQuery = z.object({
  type: z.string().trim().min(1).max(100).optional(),
  limit,
});

const tasksQuery = z.object({
  status: z.enum(['pending', 'accepted', 'en_route', 'arrived', 'in_progress', 'completed', 'failed', 'cancelled']).optional(),
  citizen_id: uuid.optional(),
  limit,
});

const commandsQuery = z.object({
  status: z.enum(['pending', 'ok', 'failed', 'rejected']).optional(),
  type: z.string().trim().min(1).max(100).optional(),
  task_id: uuid.optional(),
  limit,
});

export const worldListings: AdminExtension = async (scope, { pool }) => {
  const parse = <S extends z.ZodType>(schema: S, value: unknown) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? { ok: true as const, data: parsed.data as z.output<S> } : { ok: false as const, message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  };

  scope.get('/events', async (request, reply) => {
    const q = parse(eventsQuery, request.query);
    if (!q.ok) return reply.code(400).send({ error: 'invalid_input', message: q.message });
    const { rows } = await pool.query(
      `SELECT id, ingest_seq, type, payload, occurred_at, received_at, virtual_time, caused_by
         FROM world_events
        WHERE ($1::text IS NULL OR type = $1)
        ORDER BY ingest_seq DESC
        LIMIT $2`,
      [q.data.type ?? null, q.data.limit],
    );
    return { items: rows };
  });

  scope.get('/tasks', async (request, reply) => {
    const q = parse(tasksQuery, request.query);
    if (!q.ok) return reply.code(400).send({ error: 'invalid_input', message: q.message });
    const { rows } = await pool.query(
      `SELECT t.id, t.type, t.status, t.failure_reason, t.caused_by, t.params, t.attempts,
              t.assignee_citizen_id, btrim(c.first_name || ' ' || c.last_name) AS assignee_name, t.chain_id, t.chain_seq,
              t.depends_on_task_id, t.eta_virtual, t.deadline_virtual, t.virtual_created_at,
              t.created_at, t.updated_at, t.started_at, t.finished_at
         FROM tasks t
         JOIN citizens c ON c.id = t.assignee_citizen_id
        WHERE ($1::text IS NULL OR t.status = $1)
          AND ($2::uuid IS NULL OR t.assignee_citizen_id = $2)
        ORDER BY t.created_at DESC, t.id
        LIMIT $3`,
      [q.data.status ?? null, q.data.citizen_id ?? null, q.data.limit],
    );
    return { items: rows };
  });

  scope.get('/commands', async (request, reply) => {
    const q = parse(commandsQuery, request.query);
    if (!q.ok) return reply.code(400).send({ error: 'invalid_input', message: q.message });
    const { rows } = await pool.query(
      `SELECT id, seq, type, status, payload, result, reconciliation, caused_by, task_id,
              issued_at, deadline, not_before, delivered_at, delivery_count, completed_at
         FROM bridge_commands
        WHERE ($1::text IS NULL OR status = $1)
          AND ($2::text IS NULL OR type = $2)
          AND ($3::uuid IS NULL OR task_id = $3)
        ORDER BY seq DESC
        LIMIT $4`,
      [q.data.status ?? null, q.data.type ?? null, q.data.task_id ?? null, q.data.limit],
    );
    return { items: rows };
  });
};
