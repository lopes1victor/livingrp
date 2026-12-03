import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { BASE_DATABASE_URL, cleanupStaleTestDatabases, createTestDatabaseFrom } from './helpers/db.js';

/**
 * Limpeza de bancos de teste órfãos (execução interrompida): test/helpers/global-setup.ts chama
 * cleanupStaleTestDatabases(30) no início. Revisão do #47 (B1).
 */

const created: string[] = [];

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const u = new URL(BASE_DATABASE_URL);
  u.pathname = '/postgres';
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Cria um banco de teste "como se" tivesse nascido há `ageMin` minutos (ou sem comentário). */
async function fakeDb(kind: string, ageMin: number | null): Promise<string> {
  const name = `lw_test_${kind}_${randomBytes(4).toString('hex')}`;
  await admin(async (c) => {
    await c.query(`CREATE DATABASE ${name}`);
    if (ageMin !== null) {
      const at = new Date(Date.now() - ageMin * 60_000).toISOString();
      await c.query(`COMMENT ON DATABASE ${name} IS 'lw_test criado em ${at}'`);
    }
  });
  created.push(name);
  return name;
}

const exists = (name: string) =>
  admin(async (c) => ((await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount ?? 0) > 0);

afterAll(async () => {
  await admin(async (c) => {
    for (const name of created) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
});

describe('bancos de teste órfãos', () => {
  it('apaga modelos e clones com mais de 30 min e sem conexão; poupa os recentes, os em uso e o modelo da execução atual', async () => {
    const runId = `zz${randomBytes(3).toString('hex')}`;
    const oldClone = await fakeDb('zzold', 120);
    const oldTemplate = await fakeDb(`tpl_zz_${randomBytes(3).toString('hex')}`, 120);
    const ownTemplate = `lw_test_tpl_zzown_${runId}`;
    await admin(async (c) => {
      await c.query(`CREATE DATABASE ${ownTemplate}`);
      await c.query(`COMMENT ON DATABASE ${ownTemplate} IS 'lw_test criado em ${new Date(Date.now() - 120 * 60_000).toISOString()}'`);
    });
    created.push(ownTemplate);
    const recent = await fakeDb('zznew', 5);
    const busy = await fakeDb('zzbusy', 120);
    const u = new URL(BASE_DATABASE_URL);
    u.pathname = `/${busy}`;
    const holder = new pg.Client({ connectionString: u.toString() });
    await holder.connect();
    try {
      const dropped = await cleanupStaleTestDatabases(30, runId);
      expect(dropped).toEqual(expect.arrayContaining([oldClone, oldTemplate]));
      expect(dropped).not.toContain(recent);
      expect(dropped).not.toContain(busy);
      expect(dropped).not.toContain(ownTemplate);
      expect(await exists(oldClone)).toBe(false);
      expect(await exists(oldTemplate)).toBe(false);
      expect(await exists(recent)).toBe(true);
      expect(await exists(busy)).toBe(true);
      expect(await exists(ownTemplate)).toBe(true);
    } finally {
      await holder.end();
    }
  });

  it('todo banco criado pelo helper leva a hora de criação no comentário', async () => {
    const db = await createTestDatabaseFrom('zzstamp', { key: `zzstamp_${randomBytes(3).toString('hex')}` });
    try {
      const comments = await admin(async (c) => {
        const { rows } = await c.query<{ datname: string; comment: string | null }>(
          `SELECT datname, shobj_description(oid, 'pg_database') AS comment FROM pg_database
            WHERE datname = $1 OR datname LIKE 'lw\\_test\\_tpl\\_zzstamp\\_%'`,
          [db.name],
        );
        return rows;
      });
      expect(comments.length).toBeGreaterThanOrEqual(2); // o clone e o modelo
      for (const r of comments) expect(r.comment).toMatch(/^lw_test criado em \d{4}-\d{2}-\d{2}T/);
    } finally {
      await db.drop();
      await admin(async (c) => {
        const { rows } = await c.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'lw\\_test\\_tpl\\_zzstamp\\_%'");
        for (const r of rows) await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
      });
    }
  });
});
