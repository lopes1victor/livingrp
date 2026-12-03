import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { VirtualClock } from '../clock/clock.js';
import { PgCommandNotifier } from '../commands/notifier.js';
import { CommandOutbox } from '../commands/outbox.js';
import type { Config } from '../config.js';
import type { Pool, PoolClient } from '../db.js';
import { EventHandlerRegistry } from '../events/registry.js';
import { bridgeCommandsRoutes } from './routes/bridge-commands.js';
import { bridgeEventsRoutes } from './routes/bridge-events.js';
import { bridgeNpcNumbersRoutes } from './routes/bridge-npc-numbers.js';
import { bridgeRoutes } from './routes/bridge.js';
import { healthRoutes } from './routes/health.js';

export interface AppDeps {
  config: Pick<Config, 'LW_BRIDGE_TOKEN'>;
  pool: Pool;
  logger: Logger;
  /** Relógio virtual (health e carimbo dos eventos). Sem ele, health lê world_clock. */
  clock?: VirtualClock;
  /** Handlers de domínio dos eventos da ponte. Padrão: registro vazio. */
  eventRegistry?: EventHandlerRegistry;
  /** Outbox de comandos. Padrão: criado aqui, com LISTEN próprio fechado junto com o app. */
  outbox?: CommandOutbox;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    bodyLimit: 1024 * 1024,
  });

  let outbox = deps.outbox;
  if (!outbox) {
    const notifier = new PgCommandNotifier(deps.pool, deps.logger);
    outbox = new CommandOutbox({ pool: deps.pool, notifier, logger: deps.logger });
    app.addHook('onReady', () => notifier.start());
    // preClose: acorda long-polls pendentes antes de o servidor esperar as conexões.
    app.addHook('preClose', () => notifier.close());
  }
  const clock = deps.clock;
  const token = deps.config.LW_BRIDGE_TOKEN;

  await app.register(healthRoutes, { pool: deps.pool, ...(clock ? { clock } : {}) });
  await app.register(bridgeRoutes, { prefix: '/v1/bridge', token });
  await app.register(bridgeNpcNumbersRoutes, { prefix: '/v1/bridge', token, pool: deps.pool });
  await app.register(bridgeEventsRoutes, {
    prefix: '/v1/bridge',
    token,
    pool: deps.pool,
    registry: deps.eventRegistry ?? new EventHandlerRegistry(),
    ...(clock ? { stamp: (client: PoolClient) => clock.stamp(client) } : {}),
  });
  await app.register(bridgeCommandsRoutes, { prefix: '/v1/bridge', token, outbox });

  return app;
}
