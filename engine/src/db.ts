import pg from 'pg';

// bigint (int8) e numeric chegam como string por padrão no node-postgres, o que
// preserva precisão para centavos. Mantemos esse comportamento de propósito.

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max, application_name: 'livingworld-engine' });
}

/** Executa fn numa transação; faz ROLLBACK em erro e sempre devolve a conexão ao pool. */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
