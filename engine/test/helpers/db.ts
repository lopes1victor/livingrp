import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPool, type Pool } from '../../src/db.js';

/** URL do Postgres do docker-compose (pode ser sobrescrita por LW_TEST_DATABASE_URL). */
export const BASE_DATABASE_URL =
  process.env.LW_TEST_DATABASE_URL ?? 'postgres://livingworld:livingworld@127.0.0.1:55432/livingworld';

export interface TestDatabase {
  name: string;
  url: string;
  pool: Pool;
  drop: () => Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(BASE_DATABASE_URL, 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Cria um banco vazio e exclusivo para a suíte; drop() o remove (WITH FORCE). */
export async function createTestDatabase(prefix: string): Promise<TestDatabase> {
  const name = `lw_test_${prefix}_${randomBytes(4).toString('hex')}`.toLowerCase();
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`nome de banco inválido: ${name}`);
  await admin((c) => c.query(`CREATE DATABASE ${name}`));
  const url = withDatabase(BASE_DATABASE_URL, name);
  const pool = createPool(url, 5);
  return {
    name,
    url,
    pool,
    drop: async () => {
      await pool.end();
      await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
