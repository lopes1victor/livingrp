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
      await admin(async (c) => {
        // pool.end() resolve quando os clientes ociosos PEDEM para sair, não quando a conexão
        // fecha. Um DROP ... WITH (FORCE) nesse intervalo derruba o backend e o cliente recebe
        // FATAL 57P01 sem listener de erro (Unhandled Error na suíte). Espera as conexões deste
        // banco sumirem (de qualquer pool que o teste já tenha encerrado) antes de forçar.
        await waitNoConnections(c, name);
        await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      });
    },
  };
}

/** Espera as conexões de um banco sumirem (de pools já encerrados) antes de um DROP/TEMPLATE. */
async function waitNoConnections(c: pg.Client, name: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const { rows } = await c.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [name],
    );
    if (rows[0]!.n === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

export interface TemplateSpec {
  /** Nome curto do modelo ([a-z0-9_]); o mesmo key = o mesmo conteúdo dentro da execução. */
  key: string;
  /** Monta o modelo depois das migrações (seeds, relógio...). Roda uma vez por execução. */
  build?: (pool: Pool) => Promise<void>;
}

/**
 * Banco de teste clonado de um MODELO (CREATE DATABASE ... TEMPLATE): migrações + `build` rodam
 * uma vez por execução do vitest e cada teste ganha uma cópia em dezenas de ms, em vez de
 * migrar e semear de novo (o grosso da carga dos testes de mundo inteiro no Postgres
 * compartilhado). O modelo é criado sob advisory lock (vários workers podem pedir o mesmo) e
 * apagado no fim da execução (test/helpers/global-setup.ts). runMigrations no clone é no-op.
 */
export async function createTestDatabaseFrom(prefix: string, spec: TemplateSpec): Promise<TestDatabase> {
  const runId = process.env.LW_TEST_RUN_ID ?? 'local';
  const template = `lw_test_tpl_${spec.key}_${runId}`.toLowerCase();
  if (!/^[a-z0-9_]+$/.test(template)) throw new Error(`nome de modelo inválido: ${template}`);
  const name = `lw_test_${prefix}_${randomBytes(4).toString('hex')}`.toLowerCase();
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`nome de banco inválido: ${name}`);
  await admin(async (c) => {
    await c.query('SELECT pg_advisory_lock(hashtext($1))', [template]);
    try {
      const { rowCount } = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [template]);
      if (!rowCount) {
        await c.query(`CREATE DATABASE ${template}`);
        const pool = createPool(withDatabase(BASE_DATABASE_URL, template), 2);
        try {
          const { runMigrations } = await import('../../src/migrate.js');
          await runMigrations(pool);
          await spec.build?.(pool);
        } catch (err) {
          await pool.end();
          await waitNoConnections(c, template);
          await c.query(`DROP DATABASE IF EXISTS ${template}`);
          throw err;
        }
        await pool.end();
        await waitNoConnections(c, template);
      }
      await c.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    } finally {
      await c.query('SELECT pg_advisory_unlock(hashtext($1))', [template]);
    }
  });
  const url = withDatabase(BASE_DATABASE_URL, name);
  const pool = createPool(url, 5);
  return {
    name,
    url,
    pool,
    drop: async () => {
      await pool.end();
      await admin(async (c) => {
        await waitNoConnections(c, name);
        await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      });
    },
  };
}

/** Apaga os modelos de uma execução (global-setup, no fim). */
export async function dropRunTemplates(runId: string): Promise<void> {
  await admin(async (c) => {
    const { rows } = await c.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE 'lw_test_tpl_%' AND datname LIKE $1",
      [`%\\_${runId}`],
    );
    for (const r of rows) await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
  });
}

