import type { Logger } from 'pino';
import { withTransaction, type Pool } from '../../db.js';
import { runTreasuryChecks } from './checks.js';
import type { GovOptions } from './options.js';
import { closeTreasuryWeek } from './treasury.js';

export interface TreasuryPassReport {
  closed: string[];
  checks: number;
  failed: number;
}

/** Passada: fecha as semanas devidas (até maxWeeksPerRun) e roda a E6 das semanas prontas. */
export async function runTreasuryPass(
  pool: Pool,
  o: GovOptions,
  opts: { now?: Date; logger?: Pick<Logger, 'error' | 'warn' | 'info'> } = {},
): Promise<TreasuryPassReport> {
  const now = opts.now ?? (await pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
  const report: TreasuryPassReport = { closed: [], checks: 0, failed: 0 };
  for (let i = 0; i < o.maxWeeksPerRun; i++) {
    try {
      const s = await withTransaction(pool, (client) => closeTreasuryWeek(client, now, o));
      if (!s) break;
      report.closed.push(s.week);
    } catch (err) {
      report.failed++;
      opts.logger?.error({ err, alert: 'gov.treasury_failed' }, 'governo: falha ao fechar semana do tesouro');
      await pool
        .query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.treasury_failed', 'critical', 'tick:gov:pass', $1::jsonb)`, [
          JSON.stringify({ error: String((err as Error).message ?? err) }),
        ])
        .catch(() => undefined);
      break;
    }
  }
  report.checks = await runTreasuryChecks(pool, o, opts.logger);
  return report;
}

/** Worker do tesouro (fora de qualquer transação de tick), como o EconomyWorker. */
export class GovTreasuryWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly options: GovOptions,
    private readonly logger: Pick<Logger, 'error' | 'warn' | 'info'>,
    private readonly intervalMs = 10_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = runTreasuryPass(this.pool, this.options, { logger: this.logger })
        .catch((err) => this.logger.error({ err }, 'governo: falha na passada do tesouro'))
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

