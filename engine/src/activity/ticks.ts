import type { TickContext, TickRegistry } from '../clock/scheduler.js';
import type { PoolClient } from '../db.js';
import { enqueueOrphanAgrClose } from '../domain/aggression/jobs.js';
import type { ActivityConfig } from './config.js';

/**
 * Handlers de tick das camadas (ADR 0007 §4.1). Rodam DENTRO da transação do tick, então só
 * ENFILEIRAM: um INSERT ... SELECT DISTINCT ON (citizen_id) ... LIMIT ... ON CONFLICT DO NOTHING
 * por handler, com lock_timeout/statement_timeout locais. Nada de LLM, HTTP, ponte ou laço por
 * NPC com I/O. O trabalho roda no worker (worker.ts).
 */

export interface LocalTimeouts {
  lockMs: number;
  statementMs: number;
}

/**
 * Aplica lock_timeout e statement_timeout locais (set_config(..., true)) só durante `fn` e
 * restaura os anteriores no fim, para não vazar para os outros handlers do mesmo tick. Em erro a
 * transação do tick é desfeita, e com ela os set_config locais.
 */
export async function withLocalTimeouts<T>(client: PoolClient, t: LocalTimeouts, fn: () => Promise<T>): Promise<T> {
  const { rows } = await client.query<{ lock: string; stmt: string }>(
    `SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS stmt`,
  );
  const prev = rows[0]!;
  await client.query(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`, [
    `${t.lockMs}ms`,
    `${t.statementMs}ms`,
  ]);
  const result = await fn();
  await client.query(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`, [
    prev.lock,
    prev.stmt,
  ]);
  return result;
}

type Cfg = Pick<
  ActivityConfig,
  'cMax' | 'relevanceBatch' | 'aBatch' | 'bMaxPerSlowTick' | 'bEnabled' | 'tickLockTimeoutMs' | 'tickStatementTimeoutMs'
>;

async function enqueue(ctx: TickContext, cfg: Cfg, sql: string, params: unknown[]): Promise<number> {
  return withLocalTimeouts(ctx.client, { lockMs: cfg.tickLockTimeoutMs, statementMs: cfg.tickStatementTimeoutMs }, async () => {
    const r = await ctx.client.query(sql, params);
    return r.rowCount ?? 0;
  });
}

/**
 * C: um layer_c_step por tick rápido para quem está em C. Em rodízio: quem está há mais tempo sem
 * passo vem primeiro, para que acima do limite (over-cap) não fiquem sempre os mesmos sem passo.
 */
export function enqueueLayerC(ctx: TickContext, cfg: Cfg): Promise<number> {
  return enqueue(
    ctx,
    cfg,
    // citizen_activity tem PK por cidadão: a seleção nunca traz o mesmo cidadão duas vezes.
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     SELECT 'c:' || ca.citizen_id || ':fast:' || $1, ca.citizen_id, 'layer_c_step', $2, $3
       FROM citizen_activity ca
      WHERE ca.layer = 'C'
      ORDER BY (SELECT max(j.created_at) FROM activity_jobs j
                 WHERE j.citizen_id = ca.citizen_id AND j.kind = 'layer_c_step') NULLS FIRST,
               ca.relevance DESC, ca.citizen_id
      LIMIT $4
     ON CONFLICT DO NOTHING`,
    [ctx.tickNo.toString(), ctx.virtualTime, ctx.causedBy, cfg.cMax * 2],
  );
}

/** A: layer_a para quem tem next_a_at vencido (tick médio e, para chegadas no ETA, o rápido). */
export function enqueueLayerA(ctx: TickContext, cfg: Cfg): Promise<number> {
  return enqueue(
    ctx,
    cfg,
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     SELECT DISTINCT ON (ca.citizen_id)
            'a:' || ca.citizen_id || ':' || $1 || ':' || $2, ca.citizen_id, 'layer_a', ca.next_a_at, $4
       FROM citizen_activity ca
      WHERE ca.next_a_at <= $3
      ORDER BY ca.citizen_id, ca.next_a_at
      LIMIT $5
     ON CONFLICT DO NOTHING`,
    [ctx.kind, ctx.tickNo.toString(), ctx.virtualTime, ctx.causedBy, cfg.aBatch],
  );
}

/** Relevância: quem está em B ou C (para poder cair) e quem teve sinal novo. */
export function enqueueRelevance(ctx: TickContext, cfg: Cfg): Promise<number> {
  return enqueue(
    ctx,
    cfg,
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     SELECT DISTINCT ON (ca.citizen_id)
            'r:' || ca.citizen_id || ':medium:' || $1, ca.citizen_id, 'relevance', $2, $3
       FROM citizen_activity ca
      WHERE ca.layer IN ('B', 'C') OR ca.signal_at > coalesce(ca.relevance_at, '-infinity'::timestamptz)
      ORDER BY ca.citizen_id
      LIMIT $4
     ON CONFLICT DO NOTHING`,
    [ctx.tickNo.toString(), ctx.virtualTime, ctx.causedBy, cfg.relevanceBatch],
  );
}

/**
 * B: layer_b_plan por VAGA de plano (chave 'b:<cidadão>:<next_b_at em s epoch>'), os de maior
 * relevância primeiro, até o limite por tick lento. Só quem está em B.
 */
export function enqueueLayerB(ctx: TickContext, cfg: Cfg): Promise<number> {
  return enqueue(
    ctx,
    cfg,
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     SELECT 'b:' || ca.citizen_id || ':' || floor(extract(epoch FROM ca.next_b_at))::bigint,
            ca.citizen_id, 'layer_b_plan', ca.next_b_at, $2
       FROM citizen_activity ca
      WHERE ca.layer = 'B' AND ca.next_b_at <= $1
        AND NOT EXISTS (SELECT 1 FROM activity_jobs j
                         WHERE j.citizen_id = ca.citizen_id AND j.kind = 'layer_b_plan' AND j.status IN ('pending', 'running'))
      ORDER BY ca.relevance DESC, ca.citizen_id
      LIMIT $3
     ON CONFLICT DO NOTHING`,
    [ctx.virtualTime, ctx.causedBy, cfg.bMaxPerSlowTick],
  );
}

export const ACTIVITY_TICK_HANDLERS = {
  c: 'activity.c.enqueue',
  aFast: 'activity.a.enqueue:fast',
  a: 'activity.a.enqueue',
  relevance: 'activity.relevance.enqueue',
  b: 'activity.b.enqueue',
  agrSweep: 'activity.agr.sweep',
} as const;

export function registerActivityTicks(ticks: TickRegistry, cfg: Cfg & { agr?: { enabled: boolean } }): void {
  ticks.register('fast', ACTIVITY_TICK_HANDLERS.c, async (ctx) => {
    await enqueueLayerC(ctx, cfg);
  });
  // Chegada no ETA sem esperar o tick médio (como o routine:arrivals do C4 fazia).
  ticks.register('fast', ACTIVITY_TICK_HANDLERS.aFast, async (ctx) => {
    await enqueueLayerA(ctx, cfg);
  });
  ticks.register('medium', ACTIVITY_TICK_HANDLERS.relevance, async (ctx) => {
    await enqueueRelevance(ctx, cfg);
  });
  ticks.register('medium', ACTIVITY_TICK_HANDLERS.a, async (ctx) => {
    await enqueueLayerA(ctx, cfg);
  });
  // Agressão (ADR 0013): cena aberta sem `agr_close` pendente (reagendamento perdido) ganha um job.
  if (cfg.agr?.enabled) {
    ticks.register('medium', ACTIVITY_TICK_HANDLERS.agrSweep, async (ctx) => {
      await withLocalTimeouts(ctx.client, { lockMs: cfg.tickLockTimeoutMs, statementMs: cfg.tickStatementTimeoutMs }, () => enqueueOrphanAgrClose(ctx.client, ctx));
    });
  }
  if (cfg.bEnabled) {
    ticks.register('slow', ACTIVITY_TICK_HANDLERS.b, async (ctx) => {
      await enqueueLayerB(ctx, cfg);
    });
  }
}
