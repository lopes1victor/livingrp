import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { describeZodError, eventBatchSchema } from '../../bridge/contract.js';
import type { VirtualClock } from '../../clock/clock.js';
import type { Pool } from '../../db.js';
import { ingestEvents } from '../../events/ingest.js';
import type { EventHandlerRegistry } from '../../events/registry.js';
import type { EngineMetrics } from '../../observability/metrics.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

export interface BridgeEventsOptions {
  token: string;
  pool: Pool;
  registry: EventHandlerRegistry;
  clock?: Pick<VirtualClock, 'peek' | 'stamp'>;
  metrics?: Pick<EngineMetrics, 'recordIngest'>;
}

/** POST /v1/bridge/events — contrato §1. Registrar com prefix '/v1/bridge'. */
export async function bridgeEventsRoutes(app: FastifyInstance, opts: BridgeEventsOptions): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.post('/events', async (request, reply) => {
    const body = eventBatchSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid_body', detail: describeZodError(body.error) });
    }
    try {
      return await ingestEvents(
        {
          pool: opts.pool,
          registry: opts.registry,
          logger: request.log as Logger,
          ...(opts.clock ? { clock: opts.clock } : {}),
          ...(opts.metrics ? { metrics: opts.metrics } : {}),
        },
        body.data.events,
      );
    } catch (err) {
      // Eventos anteriores do lote já foram gravados; no reenvio voltam como duplicates.
      request.log.error({ err }, 'falha ao ingerir eventos; a ponte deve reenviar');
      return reply.code(503).send({ error: 'retry' });
    }
  });
}
