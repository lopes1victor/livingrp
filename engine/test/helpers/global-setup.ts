import { randomBytes } from 'node:crypto';
import { cleanupStaleTestDatabases, dropRunTemplates } from './db.js';

/** Bancos de teste mais velhos que isto, e sem conexão, são considerados órfãos. */
const STALE_MIN = 30;

/**
 * Uma vez por execução do vitest:
 *  - no início, apaga bancos de teste ÓRFÃOS de execuções interrompidas (taskkill, terminal
 *    fechado, timeout do CI): `lw_test_*` (modelos e clones) com mais de 30 min e nenhuma
 *    conexão, pela hora gravada no COMMENT ON DATABASE (mesmo esquema do `replay --cleanup`);
 *  - identifica a execução (os modelos de createTestDatabaseFrom levam esse id no nome);
 *  - no fim, apaga os modelos desta execução.
 * O id vai por variável de ambiente, herdada pelos workers.
 */
export default async function setup(): Promise<() => Promise<void>> {
  process.env.LW_TEST_RUN_ID ??= randomBytes(4).toString('hex');
  const runId = process.env.LW_TEST_RUN_ID;
  const dropped = await cleanupStaleTestDatabases(STALE_MIN, runId);
  if (dropped.length > 0) console.log(`[testes] bancos órfãos apagados (> ${STALE_MIN} min, sem conexão): ${dropped.join(', ')}`);
  return async () => {
    await dropRunTemplates(runId);
  };
}
