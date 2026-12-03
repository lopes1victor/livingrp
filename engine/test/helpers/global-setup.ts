import { randomBytes } from 'node:crypto';
import { dropRunTemplates } from './db.js';

/**
 * Uma vez por execução do vitest: identifica a execução (os bancos-modelo de
 * createTestDatabaseFrom levam esse id no nome) e, no fim, apaga os modelos dela.
 * O id vai por variável de ambiente, herdada pelos workers.
 */
export default function setup(): () => Promise<void> {
  process.env.LW_TEST_RUN_ID ??= randomBytes(4).toString('hex');
  const runId = process.env.LW_TEST_RUN_ID;
  return async () => {
    await dropRunTemplates(runId);
  };
}
