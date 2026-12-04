import type { FastifyInstance } from 'fastify';
import type { VirtualClock } from '../../clock/clock.js';
import type { Pool } from '../../db.js';
import { ENGINE_VERSION } from '../../version.js';

/**
 * GET /v1/health — público (sem token), usado pela ponte no start. Contrato §3.
 *
 * Só LÊ o banco (rota pública não pode gerar escrita amplificável): devolve o maior entre
 * a hora do relógio em execução e o último checkpoint em world_clock. O checkpoint é do
 * relógio/agendador (LW_CLOCK_CHECKPOINT_MS); após uma queda, a hora mostrada aqui pode
 * recuar no máximo LW_CLOCK_CHECKPOINT_MS × LW_TIME_SCALE (nunca para trás de tick ou
 * evento gravado). O banco é sempre consultado (health falha se o PG cair).
 */
export async function healthRoutes(app: FastifyInstance, opts: { pool: Pool; clock?: VirtualClock }): Promise<void> {
  app.get('/v1/health', async (request, reply) => {
    try {
      const { rows } = await opts.pool.query<{ virtual_time: Date }>('SELECT virtual_time FROM world_clock WHERE id');
      const persisted = rows[0]?.virtual_time;
      if (!persisted) {
        return reply.code(503).send({ ok: false, version: ENGINE_VERSION, error: 'world_clock ausente' });
      }
      const now = opts.clock?.nowMs();
      const virtualTime = now !== undefined && now > persisted.getTime() ? new Date(now) : persisted;
      return {
        ok: true,
        version: ENGINE_VERSION,
        virtual_time: virtualTime.toISOString(),
        // Segundos virtuais por segundo real: a ponte regula o relógio do jogo (lw_sync_game_clock).
        ...(opts.clock ? { time_scale: opts.clock.scale } : {}),
      };
    } catch (error) {
      request.log.error({ err: error }, 'health: banco indisponível');
      return reply.code(503).send({ ok: false, version: ENGINE_VERSION, error: 'database_unavailable' });
    }
  });
}
