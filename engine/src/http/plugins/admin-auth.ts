import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { extractBearer, tokenMatches } from './bridge-auth.js';

export interface AdminRateLimitOptions {
  /** Janela fixa, em ms. */
  windowMs: number;
  /** Requisições COM O TOKEN VÁLIDO por IP por janela. Token errado não conta aqui. */
  maxRequests: number;
  /**
   * Tokens errados (ou ausentes) por IP por janela; passado o limite, o IP recebe 429 até a
   * janela acabar, mas só para tokens errados ou ausentes. Quem manda o token certo nunca é
   * trancado por isso (nem por quantas tentativas erradas houver).
   */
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

  private wait(w: Window): number {
    const now = (this.opts.now ?? Date.now)();
    return Math.max(1, Math.ceil((w.resetAt - now) / 1000));
  }

  /** Conta uma requisição com token válido; devolve a espera se o IP passou do limite. */
  hit(ip: string): number | null {
    const w = this.get(ip);
    w.requests += 1;
    return w.requests > this.opts.maxRequests ? this.wait(w) : null;
  }

  /** Conta um token errado; devolve os segundos de espera se o IP já chegou ao limite de falhas. */
  fail(ip: string): number | null {
    const w = this.get(ip);
    w.failures += 1;
    return w.failures > this.opts.maxAuthFailures ? this.wait(w) : null;
  }
}

/**
 * Registra hooks onRequest que (1) exigem o token do painel admin
 * (LW_ADMIN_TOKEN) em "Authorization: Bearer <token>", comparado em tempo constante
 * (mesma função da ponte), e (2) freiam por IP (falhas para quem erra, requisições para quem acerta). Deve ser chamado dentro do escopo encapsulado das rotas /v1/admin/*.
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
    const limited = (wait: number, why: string) => {
      request.log.warn({ url: request.url, ip: request.ip }, why);
      return reply
        .code(429)
        .header('retry-after', String(wait))
        .header('cache-control', 'no-store')
        .send({ error: 'rate_limited' });
    };
    // O token é conferido PRIMEIRO. Sem token válido a requisição conta só como falha (e é
    // bloqueada depois de maxAuthFailures); o limite geral vale só para quem tem o token. Assim
    // nenhuma quantidade de tentativas erradas no mesmo IP tranca o operador.
    const received = extractBearer(request.headers.authorization);
    if (received === undefined || !tokenMatches(received, expected)) {
      const blocked = windows.fail(request.ip);
      if (blocked !== null) return limited(blocked, 'admin: IP bloqueado por tokens errados');
      request.log.warn({ url: request.url, ip: request.ip }, 'requisição admin sem token válido');
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="livingworld-admin"')
        .header('cache-control', 'no-store')
        .send({ error: 'unauthorized' });
    }
    const wait = windows.hit(request.ip);
    if (wait !== null) return limited(wait, 'admin: limite de requisições por IP');
  });
}
