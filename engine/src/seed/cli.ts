import { z } from 'zod';
import { configSchema } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { seedCarlos } from './carlos.js';
import { seedSlicePlaces } from './slice-places.js';

// `npm run seed` — popula o Carlos e a família Ramos. Idempotente; exige `npm run migrate` antes.
const seedConfig = configSchema.pick({ LW_DATABASE_URL: true, LW_LOG_LEVEL: true });

async function main(): Promise<void> {
  loadDotEnv();
  const parsed = seedConfig.safeParse(process.env);
  if (!parsed.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  const logger = createLogger(parsed.data.LW_LOG_LEVEL);
  const pool = createPool(parsed.data.LW_DATABASE_URL, 1);
  try {
    const report = await seedCarlos(pool);
    logger.info(report, 'seed do Carlos concluído');
    logger.info(await seedSlicePlaces(pool), 'lugares do slice e apelidos semeados');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
