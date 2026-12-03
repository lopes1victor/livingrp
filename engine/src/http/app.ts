import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Pool } from '../db.js';
import { bridgeNpcNumbersRoutes } from './routes/bridge-npc-numbers.js';
import { bridgeRoutes } from './routes/bridge.js';
import { healthRoutes } from './routes/health.js';

export interface AppDeps {
  config: Pick<Config, 'LW_BRIDGE_TOKEN'>;
  pool: Pool;
  logger: Logger;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    bodyLimit: 1024 * 1024,
  });

  await app.register(healthRoutes, { pool: deps.pool });
  await app.register(bridgeRoutes, { prefix: '/v1/bridge', token: deps.config.LW_BRIDGE_TOKEN });
  await app.register(bridgeNpcNumbersRoutes, { prefix: '/v1/bridge', token: deps.config.LW_BRIDGE_TOKEN, pool: deps.pool });

  return app;
}
