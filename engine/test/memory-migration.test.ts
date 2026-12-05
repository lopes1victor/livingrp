// 0011 sobre um banco JÁ USADO, com memórias legadas ruins (revisão do #24): fonte fora do
// vocabulário, conteúdo > 500 caracteres, causa fora do formato e duplicatas na chave de
// idempotência. A migração não pode cair, nada é apagado e o contexto continua limpo.
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../src/db.js';
import { ContextAssembler } from '../src/domain/agent/perception/ContextAssembler.js';
import { NoDialogueReader, PgMemoryRetriever, PgSelfStateReader } from '../src/domain/memory/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const CARLOS = SEED_IDS.citizens.carlos;
const NOW = '2026-12-03T14:00:00.000Z';
/** Migrações que usam colunas da 0011 (memories.subject_ref): aplicadas depois dela. */
const DEPENDS_ON_0011 = ['0028_', '0031_', '0036_', '0053_', '0056_', '0058_', '0062_']; // 0031, 0036 e 0053 usam as tabelas da 0028; 0056 usa bills, da 0036; 0058 usa political_acts, da 0056; 0062 recria CHECKs de conspiracy_events, da 0058

let db: TestDatabase;
let pool: Pool;
let before: string;

beforeAll(async () => {
  db = await createTestDatabase('memmig');
  pool = db.pool;
  // Aplica tudo MENOS a 0011, como um banco que já rodava antes deste PR. As migrações que
  // dependem da 0011 (colunas de memories) também ficam para depois dela.
  before = await mkdtemp(join(tmpdir(), 'lw-mig-'));
  for (const f of await readdir(MIGRATIONS)) {
    if (f.endsWith('.sql') && !f.startsWith('0011_') && !DEPENDS_ON_0011.some((p) => f.startsWith(p))) await copyFile(join(MIGRATIONS, f), join(before, f));
  }
  await runMigrations(pool, { dir: before });
  await seedCarlos(pool);
  const ins = (content: string, source: string, causedBy: string | null, created: string) =>
    pool.query(
      `INSERT INTO memories (citizen_id, content, source, caused_by, virtual_time, importance, created_at)
       VALUES ($1, $2, $3, $4, $5, 6, $6)`,
      [CARLOS, content, source, causedBy, NOW, created],
    );
  await ins('fonte inválida', 'achismo', 'event:a', '2026-01-01T00:00:00Z');
  await ins('LONGA ' + 'x'.repeat(600), 'witnessed', 'event:longa', '2026-01-01T00:00:01Z');
  await ins('causa fora do formato 1', 'witnessed', 'sem formato', '2026-01-01T00:00:02Z');
  await ins('causa fora do formato 2', 'achismo', 'sem formato', '2026-01-01T00:00:03Z'); // duplicata ruim
  await ins('duplicata 1', 'witnessed', 'event:dup', '2026-01-01T00:00:04Z');
  await ins('duplicata 2 ' + 'y'.repeat(600), 'achismo', 'event:dup', '2026-01-01T00:00:05Z'); // duplicata ruim
  await ins('duplicata 3', 'witnessed', 'event:dup', '2026-01-01T00:00:06Z');
});

afterAll(async () => {
  await db?.drop();
  if (before) await rm(before, { recursive: true, force: true });
});

describe('0011 com memórias legadas ruins', () => {
  it('aplica sem erro, desfaz duplicatas por sufixo e não apaga nada', async () => {
    const res = await runMigrations(pool);
    expect(res.applied).toEqual(['0011_memoria.sql', '0028_relacoes_carma.sql', '0031_relacoes_compromissos.sql', '0036_governo_leis.sql', '0053_interesses_politicos.sql', '0056_diretor_politico.sql', '0058_diretor_conspiracao.sql', '0062_diretor_atentado.sql']);
    const { rows } = await pool.query<{ content: string; caused_by: string | null }>(
      `SELECT content, caused_by FROM memories WHERE citizen_id = $1 ORDER BY created_at`,
      [CARLOS],
    );
    expect(rows).toHaveLength(7);
    expect(rows.map((r) => r.caused_by)).toEqual([
      'event:a',
      'event:longa',
      'sem formato',
      'sem formato#legado-2',
      'event:dup',
      'event:dup#legado-2',
      'event:dup#legado-3',
    ]);
  });

  it('linhas legadas fora da regra não contaminam o contexto (fonte filtrada, conteúdo truncado)', async () => {
    const ctx = await new ContextAssembler(
      new PgMemoryRetriever(pool, CARLOS),
      new PgSelfStateReader(pool, CARLOS, () => ({ activity: 'x', on_shift: true })),
      new NoDialogueReader(CARLOS),
      { maxTokens: 1_000_000, maxMessageChars: 500, candidateLimit: 200, dialogueLimit: 10 },
    ).assemble({ requester_citizen_id: SEED_IDS.citizens.marta, message: { text: 'oi', received_at: NOW }, now_virtual: NOW });
    const texts = ctx.memories.map((m) => m.text);
    expect(texts.join('\n')).not.toContain('fonte inválida');
    expect(texts.join('\n')).not.toContain('duplicata 2');
    const longa = texts.find((t) => t.includes('LONGA'))!;
    expect(longa.length).toBeLessThanOrEqual(500 + '[vi, 03/12] '.length);
  });
});
