// A migração 0043 reescreve o CHECK bridge_commands_known_type DEPOIS da 0040 (escolta) e da 0041
// (patrulha): a lista tem de ser a unida, senão apaga os tipos delas. Todo tipo do contrato tem de caber.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMMAND_TYPES } from '../src/bridge/contract.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase('checkcmd');
  await runMigrations(db.pool);
});
afterAll(async () => {
  await db?.drop();
});

describe('CHECK bridge_commands_known_type (0043)', () => {
  it('aceita todos os tipos do contrato e os tipos das frentes de escolta e patrulha', async () => {
    const { rows } = await db.pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'bridge_commands_known_type'`,
    );
    const def = rows[0]!.def;
    for (const t of [...COMMAND_TYPES, 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say', 'story.scene']) {
      expect(def, t).toContain(`'${t}'`);
    }
  });
});
