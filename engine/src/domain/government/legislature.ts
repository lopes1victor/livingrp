import type { Logger } from 'pino';
import { withTransaction, type Pool } from '../../db.js';
import type { RelConfig } from '../relations/config.js';
import { duePossessions, takeOffice } from './appointments.js';
import { closeBillSession, settlePassedBill } from './bills.js';
import { ensureNpcInterests } from './interests.js';
import type { GovOptions } from './options.js';

export interface LegislaturePassReport {
  sessions: Array<{ number: number; status: 'passed' | 'rejected' }>;
  settled: Array<{ bill_id: string; status: 'enacted' | 'vetoed' }>;
  possessions: string[];
  failed: number;
}

type Log = Pick<Logger, 'error' | 'warn' | 'info'>;

/**
 * Passada do legislativo (ADR 0011 §4.2, §4.4; Emenda 2): fecha as sessões vencidas, resolve as
 * sanções pendentes (governador NPC, sanção tácita) e dá posse às nomeações que não esperam mais
 * nenhuma sessão. Cada item numa transação própria; uma falha vira system_alert e não trava os
 * outros. Idempotente: cada passo confere o status sob lock antes de mudar. No fim, os interesses de
 * quem mudou de cargo por outro caminho (nomeação imediata, exoneração) são revistos (emenda 3).
 */
export async function runLegislaturePass(pool: Pool, relCfg: RelConfig, o: GovOptions, opts: { now?: Date; logger?: Log } = {}): Promise<LegislaturePassReport> {
  const now = opts.now ?? (await pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
  const report: LegislaturePassReport = { sessions: [], settled: [], possessions: [], failed: 0 };
  const fail = async (err: unknown, what: string) => {
    report.failed++;
    opts.logger?.error({ err, alert: 'gov.legislature_failed' }, `governo: falha no legislativo (${what})`);
    await pool
      .query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.legislature_failed', 'critical', 'tick:gov:legislature', $1::jsonb)`, [
        JSON.stringify({ what, error: String((err as Error).message ?? err) }),
      ])
      .catch(() => undefined);
  };

  const due = await pool.query<{ id: string }>(`SELECT id FROM bills WHERE status = 'voting' AND voting_deadline_virtual <= $1 ORDER BY number`, [now]);
  for (const b of due.rows) {
    try {
      const s = await withTransaction(pool, (c) => closeBillSession(c, relCfg, o, b.id, now));
      if (s) report.sessions.push({ number: s.number, status: s.status });
    } catch (err) {
      await fail(err, `sessão ${b.id}`);
    }
  }
  const passed = await pool.query<{ id: string }>(`SELECT id FROM bills WHERE status = 'passed' ORDER BY number`);
  for (const b of passed.rows) {
    try {
      const s = await withTransaction(pool, (c) => settlePassedBill(c, o, b.id, now));
      if (s) report.settled.push({ bill_id: b.id, status: s });
    } catch (err) {
      await fail(err, `sanção ${b.id}`);
    }
  }
  for (const p of await duePossessions(pool)) {
    try {
      if (await withTransaction(pool, (c) => takeOffice(c, p.mandate_id, p.at, o.worldSeed))) report.possessions.push(p.mandate_id);
    } catch (err) {
      await fail(err, `posse ${p.mandate_id}`);
    }
  }
  try {
    await withTransaction(pool, (c) => ensureNpcInterests(c, o.worldSeed));
  } catch (err) {
    await fail(err, 'interesses');
  }
  return report;
}

/** Worker do legislativo (fora de qualquer transação de tick), como o do tesouro. */
export class GovLegislatureWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly relCfg: RelConfig,
    private readonly options: GovOptions,
    private readonly logger: Log,
    private readonly intervalMs = 5_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = runLegislaturePass(this.pool, this.relCfg, this.options, { logger: this.logger })
        .catch((err) => this.logger.error({ err }, 'governo: falha na passada do legislativo'))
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
