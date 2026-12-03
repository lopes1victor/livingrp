import { z } from 'zod';
import { operatorSchema, type AdminExtension } from '../routes/admin.js';
import { maskCommandPayload, maskCommandResult, maskEventPayload, maskTaskParams } from './privacy.js';

/**
 * Listagens SÓ DE LEITURA de eventos do mundo, tarefas e comandos da ponte (#10 e #26), plugadas
 * no painel pelo gancho `extensions`: herdam o token admin, o freio por IP e o escopo /v1/admin.
 *
 * Privacidade (./privacy.ts): `GET /events|tasks|commands` mascara tudo que não está na lista de
 * campos permitidos do tipo (texto, telefone, nome do personagem, detail livre, campos novos).
 * `POST /events|tasks|commands/reveal` devolve sem máscara: os filtros, `operator` e `note`
 * vão no CORPO (a nota não cai em log de URL) e a consulta é gravada em admin_actions
 * ('world.reveal') antes da resposta.
 *
 * Paginação: só `limit` (1..200, padrão 50), dos mais recentes para trás. Parâmetro
 * desconhecido (ex.: `offset`) → 400. Cursor fica para depois.
 */

const MAX_LIMIT = 200;
const limit = z.coerce.number().int().min(1).max(MAX_LIMIT).default(50);
const uuid = z.uuid();

const filters = {
  events: { type: z.string().trim().min(1).max(100).optional(), limit },
  tasks: {
    status: z.enum(['pending', 'accepted', 'en_route', 'arrived', 'in_progress', 'completed', 'failed', 'cancelled']).optional(),
    citizen_id: uuid.optional(),
    limit,
  },
  commands: {
    status: z.enum(['pending', 'ok', 'failed', 'rejected']).optional(),
    type: z.string().trim().min(1).max(100).optional(),
    task_id: uuid.optional(),
    limit,
  },
};

const revealFields = { operator: operatorSchema, note: z.string().trim().min(1).max(500) };

type Row = Record<string, unknown>;
type What = keyof typeof filters;

const queries: { [K in What]: (pool: Parameters<AdminExtension>[1]['pool'], f: z.output<z.ZodObject<(typeof filters)[K]>>) => Promise<Row[]> } = {
  events: async (pool, f) =>
    (
      await pool.query(
        `SELECT id, ingest_seq, type, payload, occurred_at, received_at, virtual_time, caused_by
           FROM world_events
          WHERE ($1::text IS NULL OR type = $1)
          ORDER BY ingest_seq DESC
          LIMIT $2`,
        [f.type ?? null, f.limit],
      )
    ).rows,
  tasks: async (pool, f) =>
    (
      await pool.query(
        `SELECT t.id, t.type, t.status, t.failure_reason, t.caused_by, t.params, t.attempts,
                t.assignee_citizen_id, btrim(c.first_name || ' ' || c.last_name) AS assignee_name,
                t.chain_id, t.chain_seq, t.depends_on_task_id, t.eta_virtual, t.deadline_virtual,
                t.virtual_created_at, t.created_at, t.updated_at, t.started_at, t.finished_at
           FROM tasks t
           JOIN citizens c ON c.id = t.assignee_citizen_id
          WHERE ($1::text IS NULL OR t.status = $1)
            AND ($2::uuid IS NULL OR t.assignee_citizen_id = $2)
          ORDER BY t.created_at DESC, t.id
          LIMIT $3`,
        [f.status ?? null, f.citizen_id ?? null, f.limit],
      )
    ).rows,
  commands: async (pool, f) =>
    (
      await pool.query(
        `SELECT id, seq, type, status, payload, result, reconciliation, caused_by, task_id,
                issued_at, deadline, not_before, delivered_at, delivery_count, completed_at
           FROM bridge_commands
          WHERE ($1::text IS NULL OR status = $1)
            AND ($2::text IS NULL OR type = $2)
            AND ($3::uuid IS NULL OR task_id = $3)
          ORDER BY seq DESC
          LIMIT $4`,
        [f.status ?? null, f.type ?? null, f.task_id ?? null, f.limit],
      )
    ).rows,
};

const maskers: Record<What, (row: Row) => Row> = {
  events: (r) => ({ ...r, payload: maskEventPayload(String(r.type), r.payload) }),
  tasks: (r) => ({ ...r, params: maskTaskParams(r.params) }),
  commands: (r) => ({
    ...r,
    payload: maskCommandPayload(String(r.type), r.payload),
    result: maskCommandResult(String(r.type), r.result),
    reconciliation: maskCommandResult(String(r.type), r.reconciliation),
  }),
};

function parse<S extends z.ZodType>(schema: S, value: unknown) {
  const parsed = schema.safeParse(value ?? {});
  if (parsed.success) return { ok: true as const, data: parsed.data as z.output<S> };
  return { ok: false as const, message: parsed.error.issues.map((i) => `${i.path.join('.') || '(entrada)'}: ${i.message}`).join('; ') };
}

export const worldListings: AdminExtension = async (scope, { pool }) => {
  for (const what of Object.keys(filters) as What[]) {
    const query = queries[what] as (p: typeof pool, f: unknown) => Promise<Row[]>;
    const listSchema = z.strictObject(filters[what]);
    const revealSchema = z.strictObject({ ...filters[what], ...revealFields });

    scope.get(`/${what}`, async (request, reply) => {
      const q = parse(listSchema, request.query);
      if (!q.ok) return reply.code(400).send({ error: 'invalid_input', message: q.message });
      return { revealed: false, items: (await query(pool, q.data)).map(maskers[what]) };
    });

    scope.post(`/${what}/reveal`, async (request, reply) => {
      const b = parse(revealSchema, request.body);
      if (!b.ok) return reply.code(400).send({ error: 'invalid_input', message: b.message });
      const { operator, note, ...f } = b.data as { operator: string; note: string } & Record<string, unknown>;
      const rows = await query(pool, f);
      await pool.query(
        `INSERT INTO admin_actions (action, operator, caused_by, target_id, note, changed, detail)
         VALUES ('world.reveal', $1, $2, NULL, $3, false, $4)`,
        [operator, `admin:${operator}`, note, JSON.stringify({ what, filters: f, count: rows.length })],
      );
      return { revealed: true, items: rows };
    });
  }
};
