// Fila dos jobs da justiça (ADR 0009 §5.3, etapa 2). O tick só ENFILEIRA (um INSERT ... SELECT
// por tipo, com dedupe_key); o worker roda um job por transação, na ordem global de travas
// (operations.ts). Fila própria, e não activity_jobs: aquela é por NPC individual e o worker dela
// trava citizen_activity antes do job, o que inverteria a ordem operação → tentativa → cidadão.
import type { Logger } from 'pino';
import type { TickContext, TickRegistry } from '../../clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import {
  arriveCustody,
  drawCustodyEscape,
  expireWarrant,
  releaseCustody,
  resolveAttempt,
  reviewCustody,
  rulesAtTime,
  settleCustody,
  type JusticeOptions,
} from './operations.js';

export const JUSTICE_JOB_KINDS = [
  'capture_resolve',
  'custody_arrive',
  'custody_settle',
  'custody_review',
  'custody_release',
  'custody_escape',
  'warrant_expire',
] as const;
export type JusticeJobKind = (typeof JUSTICE_JOB_KINDS)[number];

export interface JusticeJobRow {
  id: string;
  dedupe_key: string;
  kind: JusticeJobKind;
  ref_id: string;
  virtual_time: Date;
  attempts: number;
}

const MAX_ATTEMPTS = 5;

/**
 * Enfileira o que venceu até `now` (virtual). Idempotente: cada chave entra uma vez.
 * - capture_resolve:<tentativa> (pendente vencida) e capture_resolve:<tentativa>:<s> (suspensa, uma pendente por vez);
 * - custody_arrive:<arrest_key> (chegada abstrata vencida);
 * - custody_settle:<custódia>:<s> (posição fora do lugar da custódia ou chegada vencida, uma pendente por vez);
 * - custody_review:<custódia>:<dia> (triagem vencida; de novo no dia seguinte se faltou cela);
 * - custody_release:<custódia> (pena cumprida, release_mode virtual);
 * - custody_escape:<custódia>:<dia> (sorteio diário, §6.6);
 * - warrant_expire:<mandado>.
 */
export async function enqueueJusticeDue(client: PoolClient, now: Date, causedBy: string, opts: JusticeOptions = {}, limit = 500): Promise<number> {
  // Leis da Leva 1: o prazo da triagem (L1-03) vigente agora.
  const { rules } = await rulesAtTime(client, opts, now);
  const epoch = Math.floor(now.getTime() / 1000).toString();
  const day = now.toISOString().slice(0, 10);
  const pendingSame = (kind: string, ref: string) =>
    `NOT EXISTS (SELECT 1 FROM justice_jobs j WHERE j.kind = '${kind}' AND j.ref_id = ${ref} AND j.status = 'pending')`;
  const statements: [string, unknown[]][] = [
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'capture_resolve:' || a.id, 'capture_resolve', a.id, a.resolve_at_virtual, $2
         FROM capture_attempts a WHERE a.status = 'pending' AND a.mode = 'abstract' AND a.resolve_at_virtual <= $1
        ORDER BY a.resolve_at_virtual LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'capture_resolve:' || a.id || ':' || $4, 'capture_resolve', a.id, $1, $2
         FROM capture_attempts a WHERE a.status = 'suspended' AND ${pendingSame('capture_resolve', 'a.id')}
        ORDER BY a.resolve_at_virtual LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit, epoch],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'custody_arrive:' || r.arrest_key, 'custody_arrive', r.operation_id, r.arrival_at_virtual, $2
         FROM custody_arrests r WHERE r.custody_id IS NULL AND r.arrival_at_virtual <= $1
        ORDER BY r.arrival_at_virtual LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'custody_settle:' || k.id || ':' || $4, 'custody_settle', k.id, $1, $2
         FROM custody k JOIN citizens c ON c.id = k.citizen_id
        WHERE k.status IN ('booking', 'remand', 'serving') AND c.status = 'alive' AND c.logical_position IS NOT NULL
          AND NOT (c.logical_position->>'kind' = 'at_place' AND c.logical_position->>'place_id' = k.facility_place_id::text)
          AND NOT (c.logical_position->>'kind' = 'in_transit' AND c.logical_position->>'to' = k.facility_place_id::text
                   AND (c.logical_position->>'eta_virtual')::timestamptz > $1)
          AND ${pendingSame('custody_settle', 'k.id')}
        LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit, epoch],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'custody_review:' || k.id || ':' || $4, 'custody_review', k.id, $1, $2
         FROM custody k WHERE k.status = 'booking' AND k.status_at_virtual + make_interval(hours => $5) <= $1
        LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit, day, rules.custody.bookingHours],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'custody_release:' || k.id, 'custody_release', k.id, k.sentence_end_virtual, $2
         FROM custody k WHERE k.status = 'serving' AND k.sentence_end_virtual <= $1
        LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'custody_escape:' || k.id || ':' || $4, 'custody_escape', k.id, $1, $2
         FROM custody k JOIN places p ON p.id = k.facility_place_id AND p.kind = 'prison'
        WHERE k.status IN ('remand', 'serving') AND (k.status_at_virtual AT TIME ZONE 'UTC')::date < ($1::timestamptz AT TIME ZONE 'UTC')::date
        LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit, day],
    ],
    [
      `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by)
       SELECT 'warrant_expire:' || w.id, 'warrant_expire', w.id, w.expires_at_virtual, $2
         FROM warrants w WHERE w.status = 'granted' AND w.expires_at_virtual <= $1
        LIMIT $3 ON CONFLICT DO NOTHING`,
      [now, causedBy, limit],
    ],
  ];
  let n = 0;
  for (const [sql, params] of statements) n += (await client.query(sql, params)).rowCount ?? 0;
  return n;
}

/** Roda o corpo de um job na transação do chamador. */
export async function runJusticeJob(client: PoolClient, job: JusticeJobRow, now: Date, opts: JusticeOptions = {}): Promise<unknown> {
  const cause = `justice_job:${job.id}`;
  switch (job.kind) {
    case 'capture_resolve':
      return resolveAttempt(client, job.ref_id, now, cause, opts);
    case 'custody_arrive':
      return arriveCustody(client, `arrest:${job.ref_id}`, now, cause, opts);
    case 'custody_settle':
      return settleCustody(client, job.ref_id, now, cause, opts);
    case 'custody_review':
      return reviewCustody(client, job.ref_id, now, cause, opts);
    case 'custody_release':
      return releaseCustody(client, job.ref_id, 'sentence_served', now, cause, opts);
    case 'custody_escape':
      return drawCustodyEscape(client, job.ref_id, job.dedupe_key.split(':').at(-1)!, now, cause, opts);
    case 'warrant_expire':
      return expireWarrant(client, job.ref_id, now, cause);
  }
}

/** Código curto e sem dados do caso para last_error (§8: logs só com ids e códigos). */
function errorCode(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown };
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'error';
  return code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60) || 'error';
}

export interface JusticeRunReport {
  done: number;
  failed: number;
  dead: number;
}

/**
 * Roda até `limit` jobs pendentes, um por transação (claim com FOR UPDATE SKIP LOCKED). `now` é a
 * hora virtual do mundo (world_clock) se não informada. Erro: a transação do job é desfeita e o
 * job volta à fila com backoff; depois de MAX_ATTEMPTS fica `dead`.
 */
export async function runJusticeJobs(
  pool: Pool,
  args: { now?: Date; limit?: number; logger?: Pick<Logger, 'warn' | 'error'> } & JusticeOptions = {},
): Promise<JusticeRunReport> {
  const report: JusticeRunReport = { done: 0, failed: 0, dead: 0 };
  const limit = args.limit ?? 100;
  for (let i = 0; i < limit; i++) {
    let claimed: JusticeJobRow | undefined;
    try {
      const ran = await withTransaction(pool, async (client) => {
        const { rows } = await client.query<JusticeJobRow>(
          `SELECT id::text, dedupe_key, kind, ref_id, virtual_time, attempts FROM justice_jobs
            WHERE status = 'pending' AND not_before <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        claimed = rows[0];
        if (!claimed) return false;
        const now = args.now ?? (await client.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
        await runJusticeJob(client, claimed, now, args);
        await client.query(`UPDATE justice_jobs SET status = 'done', finished_at = now(), last_error = NULL WHERE id = $1`, [claimed.id]);
        return true;
      });
      if (!ran) break;
      report.done++;
    } catch (err) {
      if (!claimed) throw err;
      const job = claimed;
      const dead = job.attempts + 1 >= MAX_ATTEMPTS;
      const code = errorCode(err);
      await withTransaction(pool, async (client) => {
        const upd = await client.query(
          `UPDATE justice_jobs SET attempts = attempts + 1, last_error = $2,
                  status = CASE WHEN $3 THEN 'dead' ELSE status END,
                  finished_at = CASE WHEN $3 THEN now() ELSE NULL END,
                  not_before = now() + make_interval(secs => 5 * power(2, attempts))
            WHERE id = $1 AND status = 'pending'`,
          [job.id, code, dead],
        );
        // Job morto vira alerta do painel (como nos outros workers), na mesma transação da marcação.
        if (dead && (upd.rowCount ?? 0) > 0) {
          await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('justice.job_dead', 'critical', $1, $2::jsonb)`, [
            `justice_job:${job.id}`,
            JSON.stringify({ job_id: job.id, kind: job.kind, dedupe_key: job.dedupe_key, attempts: job.attempts + 1, code }),
          ]);
        }
      });
      if (dead) report.dead++;
      else report.failed++;
      args.logger?.[dead ? 'error' : 'warn'](
        { job_id: job.id, kind: job.kind, code, caused_by: `justice_job:${job.id}`, alert: dead ? 'justice.job_dead' : undefined },
        dead ? 'ALERTA justiça: job morto após tentativas' : 'justiça: job falhou',
      );
    }
  }
  return report;
}

export const JUSTICE_TICK_HANDLER = 'justice.enqueue';

/** Tick médio: só enfileira (ADR 0007 §4.1). */
export function registerJusticeTicks(ticks: TickRegistry, opts: JusticeOptions = {}): void {
  ticks.register('medium', JUSTICE_TICK_HANDLER, async (ctx: TickContext) => {
    await enqueueJusticeDue(ctx.client, ctx.virtualTime, ctx.causedBy, opts);
  });
}

/** Worker próprio (todas as instâncias; a exclusão é do FOR UPDATE SKIP LOCKED). */
export class JusticeWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly opts: JusticeOptions,
    private readonly logger: Pick<Logger, 'error' | 'warn'>,
    private readonly intervalMs = 2_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = runJusticeJobs(this.pool, { ...this.opts, logger: this.logger })
        .catch((err) => this.logger.error({ code: errorCode(err) }, 'justiça: falha na passada dos jobs'))
        .finally(() => (this.running = undefined));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }
}
