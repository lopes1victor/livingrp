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
async function cli(script: string): Promise<{ stdout: string; stderr: string }> {
  return run(process.execPath, [TSX, script], {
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
});
