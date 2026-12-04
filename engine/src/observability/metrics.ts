/**
 * Métricas em memória do processo (F1-14/D2), para o que não está no banco: duração e atraso
 * dos ticks e contadores da ingestão. O resto das métricas sai do banco na hora da consulta
 * (GET /v1/admin/metrics), que é a fonte de verdade e vale com várias instâncias.
 *
 * Só esta instância: os ticks são do líder (PgLeaderLock); um seguidor mostra `ticks` vazio.
 * Sem dependência externa (nada de Prometheus por ora).
 */

import type { ImmersionSurface } from '../domain/agent/reply/ImmersionGuard.js';
import type { ReplyFallback } from '../domain/agent/reply/compose.js';
import type { ReplyViolation } from '../domain/agent/reply/ReplyGuard.js';

export interface TickStats {
  runs: number;
  failures: number;
  last_tick_no: string | null;
  last_duration_ms: number | null;
  max_duration_ms: number;
  avg_duration_ms: number;
  /** Atraso (ms reais) entre o limite do tick e o início da execução. */
  last_lag_ms: number | null;
  max_lag_ms: number;
  last_run_at: string | null;
}

export interface IngestStats {
  accepted: number;
  duplicates: number;
  rejected: number;
  batches: number;
}

export class EngineMetrics {
  readonly startedAt = new Date();
  private readonly ticks = new Map<string, TickStats & { totalMs: number }>();
  private readonly ingest: IngestStats = { accepted: 0, duplicates: 0, rejected: 0, batches: 0 };
  private readonly now: () => Date;
  private readonly immersion = new Map<string, number>();
  private readonly replyGuard = new Map<string, number>();
  private readonly replyCompose = new Map<string, number>();

  constructor(opts: { now?: () => Date } = {}) {
    this.now = opts.now ?? (() => new Date());
  }

  recordTick(kind: string, tickNo: bigint, durationMs: number, lagMs: number, ok: boolean): void {
    let s = this.ticks.get(kind);
    if (!s) {
      s = {
        runs: 0,
        failures: 0,
        last_tick_no: null,
        last_duration_ms: null,
        max_duration_ms: 0,
        avg_duration_ms: 0,
        last_lag_ms: null,
        max_lag_ms: 0,
        last_run_at: null,
        totalMs: 0,
      };
      this.ticks.set(kind, s);
    }
    if (!ok) {
      s.failures += 1;
      return;
    }
    const d = Math.max(0, durationMs);
    const lag = Math.max(0, lagMs);
    s.runs += 1;
    s.totalMs += d;
    s.last_tick_no = tickNo.toString();
    s.last_duration_ms = round(d);
    s.max_duration_ms = round(Math.max(s.max_duration_ms, d));
    s.avg_duration_ms = round(s.totalMs / s.runs);
    s.last_lag_ms = round(lag);
    s.max_lag_ms = round(Math.max(s.max_lag_ms, lag));
    s.last_run_at = this.now().toISOString();
  }

  /** immersion_guard_rejections_total{surface}: só a contagem, nunca o texto (ADR 0013 §3.3). */
  recordImmersionRejection(surface: ImmersionSurface): void {
    this.immersion.set(surface, (this.immersion.get(surface) ?? 0) + 1);
  }

  /**
   * LlmReplyComposer (ADR 0004 §6): reply_compose_total{llm | template:<motivo>} e
   * reply_guard_rejections_total{violação}. Só contagens, nunca o texto.
   */
  recordReplyCompose(r: { source: 'llm' | 'template'; fallback?: ReplyFallback; violations: ReplyViolation[] }): void {
    const key = r.source === 'llm' ? 'llm' : `template:${r.fallback ?? 'none'}`;
    this.replyCompose.set(key, (this.replyCompose.get(key) ?? 0) + 1);
    for (const v of r.violations) this.replyGuard.set(v, (this.replyGuard.get(v) ?? 0) + 1);
  }

  recordIngest(accepted: number, duplicates: number, rejected: number): void {
    this.ingest.accepted += accepted;
    this.ingest.duplicates += duplicates;
    this.ingest.rejected += rejected;
    this.ingest.batches += 1;
  }

  snapshot(): { started_at: string; uptime_s: number; ticks: Record<string, TickStats>; ingest: IngestStats; immersion_guard_rejections_total: Record<string, number>;
    reply_compose_total: Record<string, number>;
    reply_guard_rejections_total: Record<string, number>;
  } {
    const ticks: Record<string, TickStats> = {};
    for (const [kind, { totalMs: _t, ...s }] of this.ticks) ticks[kind] = { ...s };
    return {
      started_at: this.startedAt.toISOString(),
      uptime_s: Math.round((this.now().getTime() - this.startedAt.getTime()) / 1000),
      ticks,
      ingest: { ...this.ingest },
      immersion_guard_rejections_total: Object.fromEntries(this.immersion),
      reply_compose_total: Object.fromEntries(this.replyCompose),
      reply_guard_rejections_total: Object.fromEntries(this.replyGuard),
    };
  }
}

const round = (n: number) => Math.round(n * 10) / 10;
