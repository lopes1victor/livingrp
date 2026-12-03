import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import type { Pool } from './db.js';

/** Diretório engine/migrations (mesma profundidade a partir de src/ e de dist/). */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

// Chave fixa do advisory lock: impede dois processos migrando ao mesmo tempo.
const MIGRATION_LOCK_KEY = 4_100_000_001;

export interface MigrationFile {
  version: number;
  name: string;
  filename: string;
  sql: string;
  checksum: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const migrations: MigrationFile[] = [];
  const seen = new Set<number>();
  for (const filename of entries) {
    const match = FILE_PATTERN.exec(filename);
    if (!match) {
      throw new Error(`Nome de migração inválido: ${filename} (esperado NNNN_nome.sql)`);
    }
    const version = Number(match[1]);
    if (seen.has(version)) {
      throw new Error(`Versão de migração duplicada: ${version}`);
    }
    seen.add(version);
    const sql = await readFile(join(dir, filename), 'utf8');
    migrations.push({
      version,
      name: match[2] ?? '',
      filename,
      sql,
      // Normaliza CRLF -> LF: o checksum não pode depender do core.autocrlf do clone.
      checksum: createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex'),
    });
  }
  return migrations;
}

/**
 * Aplica, em ordem, as migrações ainda não registradas em schema_migrations.
 * Cada migração roda numa transação própria junto com seu registro; rodar de novo
 * não tem efeito. Migração já aplicada cujo arquivo mudou é erro (checksum).
 */
export async function runMigrations(
  pool: Pool,
  options: { dir?: string; logger?: Pick<Logger, 'info'> } = {},
): Promise<MigrationResult> {
  const migrations = await loadMigrations(options.dir);
  const client = await pool.connect();
  const result: MigrationResult = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));

    for (const migration of migrations) {
      const existing = applied.get(migration.version);
      if (existing !== undefined) {
        if (existing !== migration.checksum) {
          throw new Error(
            `Migração ${migration.filename} já aplicada foi alterada (checksum diferente). Crie uma nova migração.`,
          );
        }
        result.skipped.push(migration.filename);
        continue;
      }
      try {
        await client.query('BEGIN');
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
          migration.version,
          migration.name,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Falha ao aplicar ${migration.filename}: ${(error as Error).message}`, { cause: error });
      }
      result.applied.push(migration.filename);
      options.logger?.info({ migration: migration.filename }, 'migração aplicada');
    }
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}
