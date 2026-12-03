import pg from 'pg';

// bigint (int8) e numeric chegam como string por padrão no node-postgres, o que
// preserva precisão para centavos. Mantemos esse comportamento de propósito.

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max, application_name: 'livingworld-engine' });
}

/** deadlock_detected e serialization_failure: a transação inteira pode ser refeita. */
const RETRYABLE_CODES = new Set(['40P01', '40001']);

export function isRetryableTxError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && RETRYABLE_CODES.has((error as { code?: string }).code ?? '');
}

export interface TransactionOptions {
  /** Tentativas extras em 40P01/40001 (padrão 3). 0 desliga. */
  retries?: number;
}

/**
 * Executa fn numa transação; faz ROLLBACK em erro e sempre devolve a conexão ao pool.
 * Em deadlock (40P01) ou falha de serialização (40001) refaz a transação inteira, com
 * pequeno backoff aleatório. Por isso fn deve ser re-executável: efeitos fora do banco
 * só depois que withTransaction retornar.
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
  opts: TransactionOptions = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (attempt < retries && isRetryableTxError(error)) {
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 20 * (attempt + 1)));
        continue;
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
