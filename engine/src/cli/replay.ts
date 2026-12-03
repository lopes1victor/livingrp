import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { EVENT_TYPES } from '../bridge/contract.js';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { registerLoggingHandlers } from '../events/ingest.js';
import { EventHandlerRegistry } from '../events/registry.js';
import { registerReplayableHandlers, replayCheck } from '../events/replay-check.js';
import { createLogger } from '../logger.js';
import { runMigrations } from '../migrate.js';

/**
 * npm run replay -- --from <ts> --to <ts> [--keep] [--source <url>]
 *
 * Copia world_events da origem (LW_DATABASE_URL, ou --source) até `--to` para uma BASE
 * DESCARTÁVEL criada no mesmo servidor (lw_replay_<aleatório>), roda replayEvents na janela
 * (from, to] e compara as projeções da réplica com as da origem (e o último snapshot salvo
 * com o cálculo do zero). Imprime o relatório em JSON; sai com 1 se algo divergir.
 * A origem só é LIDA. A base descartável é apagada no fim (--keep mantém, para investigar).
 *
 * `--from`/`--to`: instante ISO 8601 (ex.: 2026-12-01T00:00:00Z), comparado com
 * world_events.received_at (ordem de ingestão).
 */

const cliConfig = configFields.pick({ LW_DATABASE_URL: true, LW_LOG_LEVEL: true });
const isoDate = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function adminQuery(url: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

async function main(): Promise<number> {
  loadDotEnv();
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      source: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const from = isoDate.safeParse(values.from);
  const to = isoDate.safeParse(values.to);
  if (!from.success || !to.success || from.data > to.data) {
    console.error('uso: npm run replay -- --from <ISO 8601> --to <ISO 8601> [--keep] [--source <url>]  (from <= to)');
    return 2;
  }
  const cfg = cliConfig.safeParse({ ...process.env, ...(values.source ? { LW_DATABASE_URL: values.source } : {}) });
  if (!cfg.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(cfg.error)}`);
    return 2;
  }
  const logger = createLogger(cfg.data.LW_LOG_LEVEL);
  const sourceUrl = cfg.data.LW_DATABASE_URL;
  const scratchName = `lw_replay_${randomBytes(4).toString('hex')}`;
  const scratchUrl = withDatabase(sourceUrl, scratchName);

  const source = createPool(sourceUrl, 2);
  await adminQuery(sourceUrl, `CREATE DATABASE ${scratchName}`);
  const scratch = createPool(scratchUrl, 2);
  try {
    await runMigrations(scratch, { logger });
    const registry = new EventHandlerRegistry();
    registerLoggingHandlers(registry, EVENT_TYPES);
    registerReplayableHandlers(registry);
    const report = await replayCheck({ source, scratch, from: from.data, to: to.data, registry, logger });
    console.log(JSON.stringify({ ...report, scratch_database: values.keep ? scratchName : null }, null, 2));
    return report.ok ? 0 : 1;
  } finally {
    await scratch.end();
    await source.end();
    if (!values.keep) await adminQuery(sourceUrl, `DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`);
    else logger.info({ database: scratchName }, 'base descartável mantida (--keep)');
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
