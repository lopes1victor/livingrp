import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '../../db.js';
import { FEED_MAX_LIMIT, listArticles } from '../../domain/press/feed.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

const newsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(FEED_MAX_LIMIT).optional(),
  before: z.string().uuid().optional(),
});

/**
 * Feed da imprensa (ADR 0016 §2.6; capacidade `press_feed`, só registrado com LW_PRESS_FEED_ENABLED e
 * `press_feed` em LW_BRIDGE_CAPABILITIES). Exige o token da ponte.
 *  - GET /v1/bridge/news?limit=&before= → { articles: [...], next: id | null } (mais novas primeiro)
 */
export async function bridgeNewsRoutes(app: FastifyInstance, opts: { token: string; pool: Pool }): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.get('/news', async (request, reply) => {
    const q = newsQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_query' });
    return listArticles(opts.pool, { ...(q.data.limit !== undefined ? { limit: q.data.limit } : {}), ...(q.data.before ? { before: q.data.before } : {}) });
  });
}
