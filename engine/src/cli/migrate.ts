import { z } from 'zod';
import { configSchema } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { runMigrations } from '../migrate.js';

// A migração só precisa do banco; não exige token nem Redis configurados.
const migrateConfig = configSchema.pick({ LW_DATABASE_URL: true, LW_LOG_LEVEL: true });

async function main(): Promise<void> {
  loadDotEnv();
  const parsed = migrateConfig.safeParse(process.env);
  if (!parsed.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  const logger = createLogger(parsed.data.LW_LOG_LEVEL);
  const pool = createPool(parsed.data.LW_DATABASE_URL, 1);
  try {
    const result = await runMigrations(pool, { logger });
    logger.info({ applied: result.applied.length, skipped: result.skipped.length }, 'migrações concluídas');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
