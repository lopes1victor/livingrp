import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../db.js';
import { ENGINE_VERSION } from '../../version.js';

/** GET /v1/health — público (sem token), usado pela ponte no start. Contrato §3. */
export async function healthRoutes(app: FastifyInstance, opts: { pool: Pool }): Promise<void> {
  app.get('/v1/health', async (request, reply) => {
    try {
      const { rows } = await opts.pool.query<{ virtual_time: Date }>(
        'SELECT virtual_time FROM world_clock WHERE id',
      );
      const virtualTime = rows[0]?.virtual_time;
      if (!virtualTime) {
        return reply.code(503).send({ ok: false, version: ENGINE_VERSION, error: 'world_clock ausente' });
      }
      return { ok: true, version: ENGINE_VERSION, virtual_time: virtualTime.toISOString() };
    } catch (error) {
      request.log.error({ err: error }, 'health: banco indisponível');
      return reply.code(503).send({ ok: false, version: ENGINE_VERSION, error: 'database_unavailable' });
    }
  });
}
