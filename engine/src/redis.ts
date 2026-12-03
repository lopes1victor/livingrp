import { Redis } from 'ioredis';

/**
 * Redis no motor: só filas/cache reconstruíveis, fora do caminho crítico. A fonte de
 * verdade é o Postgres e nada essencial (relógio, ticks, eventos, comandos, eleição do
 * agendador) depende do Redis: o motor sobe e segue funcionando com ele fora do ar.
 * Quem usar o Redis deve prefixar as chaves com a identidade do mundo (vários mundos
 * podem compartilhar o mesmo servidor Redis).
 */
export function createRedis(url: string): Redis {
  return new Redis(url, {
    lazyConnect: true,
    // Falha rápido em vez de enfileirar comandos indefinidamente com o Redis fora.
    maxRetriesPerRequest: 2,
    enableOfflineQueue: true,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });
}

export type { Redis };
