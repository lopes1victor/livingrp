import { ConfigError, loadConfig } from './config.js';
import { createPool } from './db.js';
import { loadDotEnv } from './env.js';
import { buildApp } from './http/app.js';
import { createLogger } from './logger.js';

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger(config.LW_LOG_LEVEL);
  const pool = createPool(config.LW_DATABASE_URL);
  pool.on('error', (err) => logger.error({ err }, 'erro em conexão ociosa do pool'));

  const app = await buildApp({ config, pool, logger });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'encerrando motor');
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.LW_HOST, port: config.LW_PORT });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exit(1);
});
