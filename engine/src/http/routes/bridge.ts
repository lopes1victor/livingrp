import type { FastifyInstance } from 'fastify';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

/**
 * Rotas /v1/bridge/* — todas exigem o token da ponte (hook registrado neste escopo).
 * Por ora só o stub /ping; eventos e comandos entram no lote B1.
 */
export async function bridgeRoutes(app: FastifyInstance, opts: { token: string }): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.get('/ping', async () => ({ ok: true, pong: true }));

  // 404 próprio do escopo: assim o hook de token também roda para rotas inexistentes
  // e um cliente sem token recebe 401, sem descobrir quais rotas existem.
  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ error: 'not_found' }));
}
