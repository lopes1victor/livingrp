import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { extractBearer, tokenMatches } from './bridge-auth.js';

export interface AdminRateLimitOptions {
  /** Janela fixa, em ms. */
  windowMs: number;
  /** Requisições por IP por janela (qualquer resultado). */
  maxRequests: number;
  /** Tokens errados por IP por janela; ao passar, o IP fica bloqueado até a janela acabar (mesmo com o token certo). */
  maxAuthFailures: number;
  /** Relógio injetável (testes). */
  now?: () => number;
}

export const DEFAULT_ADMIN_RATE_LIMIT: AdminRateLimitOptions = { windowMs: 60_000, maxRequests: 300, maxAuthFailures: 10 };

interface Window {
  resetAt: number;
  requests: number;
  failures: number;
}

/**
 * Freio simples por IP, em memória (o painel roda numa instância e em 127.0.0.1).
 * Atrás de um proxy, todos chegam com o IP do proxy: configure o proxy para limitar
 * por cliente também (README).
 */
class IpWindows {
  private readonly windows = new Map<string, Window>();
  constructor(private readonly opts: AdminRateLimitOptions) {}

  private get(ip: string): Window {
    const now = (this.opts.now ?? Date.now)();
    let w = this.windows.get(ip);
    if (!w || w.resetAt <= now) {
      if (this.windows.size > 10_000) {
        for (const [key, value] of this.windows) if (value.resetAt <= now) this.windows.delete(key);
      }
      w = { resetAt: now + this.opts.windowMs, requests: 0, failures: 0 };
      this.windows.set(ip, w);
    }
    return w;
  }

  /** Conta a requisição; devolve os segundos de espera se o IP passou de algum limite. */
  hit(ip: string): number | null {
    const w = this.get(ip);
    w.requests += 1;
    if (w.requests > this.opts.maxRequests || w.failures >= this.opts.maxAuthFailures) {
      const now = (this.opts.now ?? Date.now)();
      return Math.max(1, Math.ceil((w.resetAt - now) / 1000));
    }
    return null;
  }

  fail(ip: string): void {
    this.get(ip).failures += 1;
  }
}

/**
 * Registra hooks onRequest que (1) freiam por IP e (2) exigem o token do painel admin
 * (LW_ADMIN_TOKEN) em "Authorization: Bearer <token>", comparado em tempo constante
 * (mesma função da ponte). Deve ser chamado dentro do escopo encapsulado das rotas /v1/admin/*.
 *
 * O token da ponte NÃO serve aqui (config e buildApp recusam os dois iguais), e o token
 * admin não serve nas rotas da ponte: são escopos e segredos separados.
 */
export function requireAdminToken(
  scope: FastifyInstance,
  token: string,
  rateLimit: AdminRateLimitOptions = DEFAULT_ADMIN_RATE_LIMIT,
): void {
  const expected = createHash('sha256').update(token, 'utf8').digest();
  const windows = new IpWindows(rateLimit);

  scope.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const wait = windows.hit(request.ip);
    if (wait !== null) {
      request.log.warn({ url: request.url, ip: request.ip }, 'admin: limite de requisições por IP');
      return reply
        .code(429)
        .header('retry-after', String(wait))
        .header('cache-control', 'no-store')
        .send({ error: 'rate_limited' });
    }
    const received = extractBearer(request.headers.authorization);
    if (received === undefined || !tokenMatches(received, expected)) {
      windows.fail(request.ip);
      request.log.warn({ url: request.url, ip: request.ip }, 'requisição admin sem token válido');
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="livingworld-admin"')
        .header('cache-control', 'no-store')
        .send({ error: 'unauthorized' });
    }
  });
}
