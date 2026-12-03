import type { FastifyInstance } from 'fastify';
import type { VirtualClock } from '../../clock/clock.js';
import type { Pool } from '../../db.js';
import { ENGINE_VERSION } from '../../version.js';

/**
 * GET /v1/health — público (sem token), usado pela ponte no start. Contrato §3.
 *
 * Com relógio em execução, faz um checkpoint e devolve o valor PERSISTIDO: a hora que
 * alguém viu no health já está gravada, então após uma queda o relógio retoma dali ou
 * depois — nunca mostra a hora andando para trás. Sem relógio, devolve world_clock.
 * O banco é sempre consultado (health falha se o PG cair).
 */
export async function healthRoutes(app: FastifyInstance, opts: { pool: Pool; clock?: VirtualClock }): Promise<void> {
  app.get('/v1/health', async (request, reply) => {
    try {
      let virtualTime: Date | undefined;
      if (opts.clock) {
        virtualTime = await opts.clock.checkpoint(opts.pool);
      } else {
        const { rows } = await opts.pool.query<{ virtual_time: Date }>('SELECT virtual_time FROM world_clock WHERE id');
        virtualTime = rows[0]?.virtual_time;
      }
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
