import type { Logger } from 'pino';
import type { TickContext, TickRegistry } from '../../clock/scheduler.js';
import type { Pool, PoolClient } from '../../db.js';
import { demotionsTickHandler } from './demotion.js';
import { promotionsTickHandler } from './promotion.js';
import { FLOWS_HANDLER_NAME, flowsTickHandler, type FlowOptions } from './flows.js';
import { MIGRATION_HANDLER_NAME, migrationTickHandler, type MigrationFlowOptions } from './migration-flows.js';

/**
 * Reconciliação demográfica (ADR 0006 §5, F3-05):
 *   R1 por região: Σ delta(r) = Σ size das células de r + #individuais contados em r
 *   R2 por célula: size(c) = Σ delta(c)
 *   R3 por cidadão e região: Σ delta(x, r) = 1 se individual contado em r, senão 0
 * R2 e R3 já são conferidas no COMMIT de cada evento; o job confere TUDO, numa transação
 * REPEATABLE READ READ ONLY, e só registra: divergência vira `ok = false` + system_alerts.
 * Nunca corrige (correção é evento 'adjustment' com admin: e motivo).
 *
 * O tick `demographic` só enfileira (INSERT … ON CONFLICT pela causa do tick); o worker roda o
 * job fora da transação do tick. Erro do job vira status 'error' + alerta; o tick já terminou.
 */

export interface ReconciliationDetail {
  regions: Record<string, { total: number; cells: number; individuals: number; ok: boolean }>;
  r2: Array<{ cohort_id: string; size: number; moves: number }>;
  r3: Array<{ citizen_id: string; region: string; expected: number; actual: number }>;
  adjustments: Array<{ id: string; caused_by: string; reason: string | null; total: number }>;
}

export interface ReconciliationResult {
  ok: boolean;
  detail: ReconciliationDetail;
}

/** Calcula R1–R3 sobre um retrato consistente (o chamador abre a transação). */
export async function computeReconciliation(client: Pick<PoolClient, 'query'>): Promise<ReconciliationResult> {
  const regions = await client.query<{ code: string; total: string; cells: string; individuals: string }>(
    `SELECT r.code,
            coalesce((SELECT sum(delta) FROM demographic_moves m WHERE m.region_code = r.code), 0) AS total,
            coalesce((SELECT sum(size) FROM population_cohorts c WHERE c.region_code = r.code), 0) AS cells,
            (SELECT count(*) FROM citizens x
              WHERE x.kind = 'npc' AND x.population_tier = 'individual' AND x.status IN ('alive', 'missing') AND x.region = r.code) AS individuals
       FROM regions r ORDER BY r.code`,
  );
  const r2 = await client.query<{ cohort_id: string; size: number; moves: string }>(
    `SELECT c.id AS cohort_id, c.size, coalesce(sum(m.delta), 0) AS moves
       FROM population_cohorts c LEFT JOIN demographic_moves m ON m.cohort_id = c.id
      GROUP BY c.id, c.size HAVING c.size <> coalesce(sum(m.delta), 0)
      ORDER BY c.id`,
  );
  const r3 = await client.query<{ citizen_id: string; region: string; expected: number; actual: string }>(
    `WITH m AS (
       SELECT citizen_id, region_code, sum(delta) AS s FROM demographic_moves WHERE citizen_id IS NOT NULL GROUP BY 1, 2
     ), e AS (
       SELECT id AS citizen_id, region AS region_code, 1 AS s FROM citizens
        WHERE kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing')
     )
     SELECT citizen_id, region_code AS region, coalesce(e.s, 0) AS expected, coalesce(m.s, 0) AS actual
       FROM m FULL JOIN e USING (citizen_id, region_code)
      WHERE coalesce(m.s, 0) <> coalesce(e.s, 0)
      ORDER BY 1, 2`,
  );
  const adj = await client.query<{ id: string; caused_by: string; reason: string | null; total: string }>(
    `SELECT e.id, e.caused_by, e.reason, coalesce(sum(m.delta), 0) AS total
       FROM demographic_events e LEFT JOIN demographic_moves m ON m.event_id = e.id
      WHERE e.type = 'adjustment' GROUP BY e.id ORDER BY e.created_at, e.id`,
  );
  const detail: ReconciliationDetail = {
    regions: Object.fromEntries(
      regions.rows.map((r) => {
        const total = Number(r.total);
        const cells = Number(r.cells);
        const individuals = Number(r.individuals);
        return [r.code, { total, cells, individuals, ok: total === cells + individuals }];
      }),
    ),
    r2: r2.rows.map((r) => ({ cohort_id: r.cohort_id, size: r.size, moves: Number(r.moves) })),
    r3: r3.rows.map((r) => ({ citizen_id: r.citizen_id, region: r.region, expected: r.expected, actual: Number(r.actual) })),
    adjustments: adj.rows.map((a) => ({ id: a.id, caused_by: a.caused_by, reason: a.reason, total: Number(a.total) })),
  };
  const ok = Object.values(detail.regions).every((r) => r.ok) && detail.r2.length === 0 && detail.r3.length === 0;
  return { ok, detail };
}

/** Enfileira uma reconciliação (idempotente pela causa). Devolve true se criou. */
export async function requestReconciliation(client: Pick<PoolClient, 'query'>, requestedBy: string, virtualTime: Date): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO population_reconciliations (requested_by, virtual_time) VALUES ($1, $2) ON CONFLICT (requested_by) DO NOTHING`,
    [requestedBy, virtualTime],
  );
  return (r.rowCount ?? 0) > 0;
}

async function raiseAlert(pool: Pool, kind: string, severity: 'warning' | 'critical', causedBy: string, detail: object): Promise<void> {
  await pool.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ($1, $2, $3, $4::jsonb)`, [
    kind,
    severity,
    causedBy,
    JSON.stringify(detail),
  ]);
}

/** Roda as reconciliações pendentes (uma a uma). Nunca lança. */
export async function runPendingReconciliations(pool: Pool, logger?: Pick<Logger, 'error' | 'warn' | 'info'>): Promise<number> {
  const { rows } = await pool.query<{ id: string; requested_by: string }>(
    `SELECT id, requested_by FROM population_reconciliations WHERE status = 'pending' ORDER BY id`,
  );
  let done = 0;
  for (const job of rows) {
    try {
      const client = await pool.connect();
      let result: ReconciliationResult;
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        result = await computeReconciliation(client);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      const upd = await pool.query(
        `UPDATE population_reconciliations SET status = 'done', ok = $2, detail = $3::jsonb, finished_at = now()
          WHERE id = $1 AND status = 'pending'`,
        [job.id, result.ok, JSON.stringify(result.detail)],
      );
      if ((upd.rowCount ?? 0) > 0 && !result.ok) {
        await raiseAlert(pool, 'population.reconciliation_failed', 'critical', job.requested_by, { reconciliation_id: job.id, ...result.detail });
        logger?.error({ alert: 'population.reconciliation_failed', reconciliation_id: job.id }, 'população: reconciliação divergente');
      }
      done++;
    } catch (err) {
      logger?.error({ err, alert: 'population.reconciliation_error', reconciliation_id: job.id }, 'população: erro no job de reconciliação');
      await pool
        .query(
          `UPDATE population_reconciliations SET status = 'error', detail = $2::jsonb, finished_at = now() WHERE id = $1 AND status = 'pending'`,
          [job.id, JSON.stringify({ error: String((err as Error).message ?? err) })],
        )
        .catch(() => undefined);
      await raiseAlert(pool, 'population.reconciliation_error', 'critical', job.requested_by, {
        reconciliation_id: job.id,
        error: String((err as Error).message ?? err),
      }).catch(() => undefined);
    }
  }
  return done;
}

export const RECONCILE_HANDLER_NAME = 'population.reconcile';

/**
 * Handler do tick `demographic`: só enfileira a reconciliação (SQL curto, na transação do tick).
 * Erro vira alerta no log e é isolado por savepoint — nunca derruba o tick.
 */
export async function reconcileTickHandler(ctx: TickContext): Promise<void> {
  await ctx.client.query('SAVEPOINT lw_population_reconcile');
  try {
    await requestReconciliation(ctx.client, ctx.causedBy, ctx.virtualTime);
    await ctx.client.query('RELEASE SAVEPOINT lw_population_reconcile');
  } catch (err) {
    await ctx.client.query('ROLLBACK TO SAVEPOINT lw_population_reconcile');
    await ctx.client.query('RELEASE SAVEPOINT lw_population_reconcile');
    ctx.log.error({ err, alert: 'population.reconcile_enqueue_failed', caused_by: ctx.causedBy }, 'população: falha ao enfileirar reconciliação; tick segue');
  }
}

/**
 * Handlers do tick demographic, na ordem do ADR §9: fluxos (F3-03: nascimentos, óbitos,
 * envelhecimento), migração (F3-04; só quando `migration` vem), promoções, rebaixamentos e, por
 * último, a reconciliação enfileirada (vê o estado já com os efeitos do tick). `flows: false` não
 * registra os fluxos.
 */
export function registerPopulation(
  registry: TickRegistry,
  opts: { flows?: FlowOptions | false; migration?: MigrationFlowOptions | false } = {},
): void {
  if (opts.flows !== false) registry.register('demographic', FLOWS_HANDLER_NAME, flowsTickHandler(opts.flows));
  if (opts.migration) registry.register('demographic', MIGRATION_HANDLER_NAME, migrationTickHandler(opts.migration));
  registry.register('demographic', 'population.promotions', promotionsTickHandler());
  registry.register('demographic', 'population.demotions', demotionsTickHandler());
  registry.register('demographic', RECONCILE_HANDLER_NAME, reconcileTickHandler);
}

/** Worker que roda as reconciliações pendentes fora da transação do tick. */
export class ReconciliationWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly logger: Pick<Logger, 'error' | 'warn' | 'info'>,
    private readonly intervalMs = 5_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = runPendingReconciliations(this.pool, this.logger).finally(() => (this.running = undefined));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }
}
