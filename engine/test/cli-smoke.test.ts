import { execFile, fork } from 'node:child_process';
import pg from 'pg';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// Arquivo pesado: roda na fase "mundo" do vitest.config.ts (prazo de 180 s, hook de 300 s).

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
    // LW_GOV_ENABLED fixo em false: o .env/ambiente de quem roda não liga o governo por baixo.
    env: { ...process.env, LW_DATABASE_URL: db.url, LW_LOG_LEVEL: 'info', LW_GOV_ENABLED: 'false' },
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
    // Sem LW_GOV_ENABLED nem --gov, o governo não é semeado (ADR 0011 §10, emenda): sem Paleto Bay.
    expect(await count(`SELECT count(*) AS n FROM regions WHERE code = 'paleto_bay'`)).toBe(0);
    expect(await count('SELECT count(*) AS n FROM mandates')).toBe(0);
  }, 120_000);

  it('seed -- --gov semeia o governo e Paleto Bay (com individualizados), e repetir não muda nada', async () => {
    const first = await cli('src/seed/cli.ts', ['--gov']);
    expect(first.stdout).toContain('governo do estado semeado');
    expect(await count(`SELECT count(*) AS n FROM regions WHERE code = 'paleto_bay'`)).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM mandates WHERE status = 'active'`)).toBe(24);
    // O gerador passou por Paleto Bay depois do seed do governo (há residências lá).
    const pbIndividuals = await count(
      `SELECT count(*) AS n FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND region = 'paleto_bay'`,
    );
    expect(pbIndividuals).toBeGreaterThan(4);
    const snap = async () => [
      await count('SELECT count(*) AS n FROM citizens'),
      await count('SELECT count(*) AS n FROM mandates'),
      await count('SELECT count(*) AS n FROM places'),
      await count('SELECT count(*) AS n FROM demographic_events'),
    ];
    const before = await snap();
    await cli('src/seed/cli.ts', ['--gov']);
    expect(await snap()).toEqual(before);
    await expect(cli('src/seed/cli.ts', ['--outro'])).rejects.toThrow(/argumento desconhecido/);
  }, 180_000);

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

  it('replay interrompido no meio de uma cópia grande não deixa base temporária', async () => {
    // Origem grande o bastante para a cópia (lotes de 1000) levar vários segundos.
    await db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at)
       SELECT gen_random_uuid(), 'player.position',
              jsonb_build_object('citizenid', 'QBXBIG', 'coords', jsonb_build_object('x', g, 'y', 0, 'z', 0), 'heading', 0),
              now()
         FROM generate_series(1, 150000) g`,
    );
    const before = new Set(
      (await db.pool.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE 'lw_replay_%'`)).rows.map((r) => r.datname),
    );
    // fork com IPC: o teste pede o SIGINT por mensagem (no Windows não há como mandar SIGINT a
    // outro processo); a CLI trata pelo MESMO handler do sinal de verdade.
    const child = fork('src/cli/replay.ts', ['--from-seq', '0', '--to-seq', '1000000'], {
      cwd: ENGINE_DIR,
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, LW_DATABASE_URL: db.url, LW_LOG_LEVEL: 'warn' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    child.stdout?.on('data', (d) => (output += String(d)));
    child.stderr?.on('data', (d) => (output += String(d)));
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    try {
      // Espera a base temporária aparecer e a cópia começar.
      let scratch: string | undefined;
      await expect
        .poll(
          async () => {
            const { rows } = await db.pool.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE 'lw_replay_%'`);
            scratch = rows.map((r) => r.datname).find((n) => !before.has(n));
            if (!scratch) return 0;
            const url = new URL(db.url);
            url.pathname = `/${scratch}`;
            const c = new pg.Client({ connectionString: url.toString() });
            try {
              await c.connect();
              const r = await c.query<{ n: string }>('SELECT count(*) AS n FROM world_events').catch(() => ({ rows: [{ n: '0' }] }));
              return Number(r.rows[0]!.n);
            } catch {
              return 0;
            } finally {
              await c.end().catch(() => undefined);
            }
          },
          { timeout: 60_000, interval: 200 },
        )
        .toBeGreaterThan(0);
      child.send('interrupt');
      expect(await exited, output).toBe(130);
      const left = await db.pool.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [scratch]);
      expect(left.rowCount).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }, 180_000);
});
