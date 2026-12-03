import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Compara o token recebido com o esperado em tempo constante. Os dois lados são
 * reduzidos a SHA-256 (32 bytes) antes do timingSafeEqual, então nem o tamanho
 * do token esperado vaza por tempo de resposta.
 */
export function tokenMatches(received: string, expectedDigest: Buffer): boolean {
  return timingSafeEqual(digest(received), expectedDigest);
}

/** Extrai o token de "Authorization: Bearer <token>" (esquema sem diferenciar maiúsculas). */
export function extractBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
  return match?.[1];
}

/**
 * Registra um hook onRequest que exige o token da ponte. Deve ser chamado dentro do
 * escopo (plugin encapsulado) que contém as rotas /v1/bridge/*.
 */
export function requireBridgeToken(scope: FastifyInstance, token: string): void {
  const expected = digest(token);
  scope.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const received = extractBearer(request.headers.authorization);
    if (received === undefined || !tokenMatches(received, expected)) {
      request.log.warn({ url: request.url }, 'requisição da ponte sem token válido');
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="livingworld-bridge"')
        .send({ error: 'unauthorized' });
    }
  });
}
