import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

/**
 * Fumaça das CLIs, rodadas DE VERDADE como processo filho (como o `npm run migrate`/`seed`
 * e o tools/dev-up.ps1 fazem). Pega o que teste de unidade não pega: erro na carga do módulo
 * (ex.: zod 4 recusando `.pick()` num schema com refinamento, que quebrou o migrate no #20).
 */

const run = promisify(execFile);
const ENGINE_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));
const MIGRATIONS = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url))).filter((f) => /^\d{4}_.+\.sql$/.test(f));

let db: TestDatabase;

/** Roda `tsx <script>` com só o banco descartável no ambiente (o env vence o .env local). */
async function cli(script: string, args: string[] = []): Promise<{ stdout: string; stderr: string }> {
  return run(process.execPath, [TSX, script, ...args], {
    cwd: ENGINE_DIR,
    env: { ...process.env, LW_DATABASE_URL: db.url, LW_LOG_LEVEL: 'info' },
    timeout: 60_000,
  });
}

async function count(sql: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: string }>(sql);
  return Number(rows[0]!.n);
}

beforeAll(async () => {
  db = await createTestDatabase('cli');
});

afterAll(async () => {
  await db?.drop();
});

describe('CLIs como processo filho', () => {
  it('migrate aplica tudo num banco vazio e é reexecutável', async () => {
    const first = await cli('src/cli/migrate.ts');
    expect(first.stdout).toContain('migrações concluídas');
    expect(await count('SELECT count(*) AS n FROM schema_migrations')).toBe(MIGRATIONS.length);

    await cli('src/cli/migrate.ts');
    expect(await count('SELECT count(*) AS n FROM schema_migrations')).toBe(MIGRATIONS.length);
  }, 120_000);

  it('seed roda duas vezes sem erro e sem duplicar', async () => {
    const first = await cli('src/seed/cli.ts');
    expect(first.stdout).toContain('seed do Carlos concluído');
    const citizens = await count('SELECT count(*) AS n FROM citizens');
    const places = await count('SELECT count(*) AS n FROM places');
    expect(citizens).toBeGreaterThan(0);

    await cli('src/seed/cli.ts');
    expect(await count('SELECT count(*) AS n FROM citizens')).toBe(citizens);
    expect(await count('SELECT count(*) AS n FROM places')).toBe(places);
  }, 120_000);

  it('replay cria e apaga a base descartável e confere as projeções', async () => {
    await db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at)
       VALUES (gen_random_uuid(), 'player.loaded', $1, now())`,
      [JSON.stringify({ citizenid: 'QBXSMOKE', name: 'X', phone_number: null })],
    );
    const { stdout } = await cli('src/cli/replay.ts', ['--from', '2020-01-01T00:00:00Z', '--to', '2100-01-01T00:00:00Z']);
    // Os logs (pino) também saem no stdout; o relatório é o último bloco JSON indentado.
    const report = JSON.parse(stdout.slice(stdout.search(/^\{$/m)));
    expect(report).toMatchObject({ ok: true, events_copied: 1, scratch_database: null });
    expect(await count("SELECT count(*) AS n FROM pg_database WHERE datname LIKE 'lw_replay_%'")).toBe(0);
  }, 120_000);

  it('replay --cleanup apaga lw_replay_* antigos (sem comentário de criação) e poupa os recentes', async () => {
    const old = 'lw_replay_0bad0000';
    const fresh = 'lw_replay_0f0f0f0f';
    await db.pool.query(`DROP DATABASE IF EXISTS ${old} WITH (FORCE)`);
    await db.pool.query(`DROP DATABASE IF EXISTS ${fresh} WITH (FORCE)`);
    await db.pool.query(`CREATE DATABASE ${old}`);
    await db.pool.query(`CREATE DATABASE ${fresh}`);
    await db.pool.query(`COMMENT ON DATABASE ${fresh} IS 'lw_replay criado em ${new Date().toISOString()}'`);
    try {
      const { stdout } = await cli('src/cli/replay.ts', ['--cleanup']);
      const report = JSON.parse(stdout.slice(stdout.search(/^\{$/m)));
      expect(report.dropped).toContain(old);
      expect(report.dropped).not.toContain(fresh);
      const left = await db.pool.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname IN ($1, $2)`, [old, fresh]);
      expect(left.rows.map((r) => r.datname)).toEqual([fresh]);
    } finally {
      await db.pool.query(`DROP DATABASE IF EXISTS ${old} WITH (FORCE)`);
      await db.pool.query(`DROP DATABASE IF EXISTS ${fresh} WITH (FORCE)`);
    }
  }, 120_000);
});
