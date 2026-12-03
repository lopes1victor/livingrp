import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { extractBearer, tokenMatches } from './bridge-auth.js';

/**
 * Registra um hook onRequest que exige o token do painel admin (LW_ADMIN_TOKEN), em
 * "Authorization: Bearer <token>", comparado em tempo constante (mesma função da ponte).
 * Deve ser chamado dentro do escopo encapsulado das rotas /v1/admin/*.
 *
 * O token da ponte NÃO serve aqui (a config recusa os dois iguais), e o token admin não
 * serve nas rotas da ponte: são escopos e segredos separados.
 */
export function requireAdminToken(scope: FastifyInstance, token: string): void {
  const expected = createHash('sha256').update(token, 'utf8').digest();
  scope.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const received = extractBearer(request.headers.authorization);
    if (received === undefined || !tokenMatches(received, expected)) {
      request.log.warn({ url: request.url }, 'requisição admin sem token válido');
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="livingworld-admin"')
        .header('cache-control', 'no-store')
        .send({ error: 'unauthorized' });
    }
  });
}
