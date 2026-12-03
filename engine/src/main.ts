import { ConfigError, loadConfig } from './config.js';
import { loadDotEnv } from './env.js';
import { createLogger } from './logger.js';
import { startEngine } from './runtime.js';

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger(config.LW_LOG_LEVEL);
  const engine = await startEngine(config, logger);
  if (!config.LW_ADMIN_TOKEN) logger.info('painel admin desligado (defina LW_ADMIN_TOKEN para ligar /admin)');

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'encerrando motor');
    await engine.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exit(1);
});
