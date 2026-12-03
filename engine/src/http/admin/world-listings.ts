import { z } from 'zod';
import { operatorSchema, type AdminExtension } from '../routes/admin.js';

/**
 * Listagens SÓ DE LEITURA de eventos do mundo, tarefas e comandos da ponte (#10 e #26), plugadas
 * no painel pelo gancho `extensions`: herdam o token admin, o freio por IP e o escopo /v1/admin.
 *
 * Privacidade: por padrão o texto das mensagens e os números de telefone saem MASCARADOS
 * (payload, params, result e reconciliation). `?reveal=1` mostra tudo, exige `operator` e
 * `note` e grava a consulta em admin_actions ('world.reveal') antes de responder.
 *
 * Paginação: só `limit` (1..200, padrão 50), dos mais recentes para trás. Parâmetro
 * desconhecido (ex.: `offset`) → 400. Cursor fica para depois.
 */

const MAX_LIMIT = 200;
const limit = z.coerce.number().int().min(1).max(MAX_LIMIT).default(50);
const uuid = z.uuid();

const revealFields = {
  reveal: z.enum(['0', '1']).optional(),
  operator: operatorSchema.optional(),
  note: z.string().trim().min(1).max(500).optional(),
};

const eventsQuery = z.strictObject({
  type: z.string().trim().min(1).max(100).optional(),
  limit,
  ...revealFields,
});

const tasksQuery = z.strictObject({
  status: z.enum(['pending', 'accepted', 'en_route', 'arrived', 'in_progress', 'completed', 'failed', 'cancelled']).optional(),
  citizen_id: uuid.optional(),
  limit,
  ...revealFields,
});

const commandsQuery = z.strictObject({
  status: z.enum(['pending', 'ok', 'failed', 'rejected']).optional(),
  type: z.string().trim().min(1).max(100).optional(),
  task_id: uuid.optional(),
  limit,
  ...revealFields,
});

// Chaves com texto escrito pelo jogador (ou para ele) e com telefone.
const TEXT_KEYS = new Set(['text', 'message', 'body']);
const isPhoneKey = (key: string) => key === 'number' || key === 'phone' || key.endsWith('_number');

function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length > 2 ? `•••${digits.slice(-2)}` : '•••';
}

/** Copia o JSON trocando texto e telefone por máscara (recursivo; chaves por nome). */
export function maskSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSensitive);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (TEXT_KEYS.has(key) && typeof v === 'string') out[key] = `[oculto: ${[...v].length} caracteres]`;
    else if (isPhoneKey(key) && (typeof v === 'string' || typeof v === 'number')) out[key] = maskPhone(String(v));
    else out[key] = maskSensitive(v);
  }
  return out;
}

const JSON_COLUMNS = ['payload', 'params', 'result', 'reconciliation'] as const;

interface Reveal {
  reveal?: '0' | '1' | undefined;
  operator?: string | undefined;
  note?: string | undefined;
}

export const worldListings: AdminExtension = async (scope, { pool }) => {
  const parse = <S extends z.ZodType>(schema: S, value: unknown) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return { ok: false as const, message: parsed.error.issues.map((i) => `${i.path.join('.') || '(query)'}: ${i.message}`).join('; ') };
    }
    const data = parsed.data as z.output<S> & Reveal;
    if (data.reveal === '1' && (data.operator === undefined || data.note === undefined)) {
      return { ok: false as const, message: 'reveal=1 exige operator e note (a consulta vai para admin_actions)' };
    }
    return { ok: true as const, data };
  };

  /** Mascara (padrão) ou registra a revelação em admin_actions e devolve as linhas como estão. */
  const output = async (what: 'events' | 'tasks' | 'commands', q: Reveal & object, rows: Record<string, unknown>[]) => {
    if (q.reveal !== '1') {
      return {
        revealed: false,
        items: rows.map((row) => {
          const copy = { ...row };
          for (const col of JSON_COLUMNS) if (col in copy) copy[col] = maskSensitive(copy[col]);
          return copy;
        }),
      };
    }
    const { reveal: _reveal, operator, note, ...filters } = q;
    await pool.query(
      `INSERT INTO admin_actions (action, operator, caused_by, target_id, note, changed, detail)
       VALUES ('world.reveal', $1, $2, NULL, $3, false, $4)`,
      [operator, `admin:${operator}`, note, JSON.stringify({ what, filters, count: rows.length })],
    );
    return { revealed: true, items: rows };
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
    return output('events', q.data, rows);
  });

  scope.get('/tasks', async (request, reply) => {
    const q = parse(tasksQuery, request.query);
    if (!q.ok) return reply.code(400).send({ error: 'invalid_input', message: q.message });
    const { rows } = await pool.query(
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
      [q.data.status ?? null, q.data.citizen_id ?? null, q.data.limit],
    );
    return output('tasks', q.data, rows);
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
    return output('commands', q.data, rows);
  });
};
