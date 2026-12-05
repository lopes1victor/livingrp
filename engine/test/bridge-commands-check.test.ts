// A migração 0043 reescreve o CHECK bridge_commands_known_type DEPOIS da 0040 (escolta) e da 0041
// (patrulha): a lista tem de ser a unida, senão apaga os tipos delas. Todo tipo do contrato tem de caber.
// A última a recriar é a 0060 (AGR-03): a lista da 0049 + `npc.confront`.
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
    for (const t of [...COMMAND_TYPES, 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say', 'story.scene', 'npc.confront']) {
      expect(def, t).toContain(`'${t}'`);
    }
  });

  it('aceita um npc.confront e recusa um tipo desconhecido', async () => {
    const ins = (type: string) =>
      db.pool.query(`INSERT INTO bridge_commands (type, payload, caused_by) VALUES ($1, '{}'::jsonb, 'agr:00000000-0000-4000-8000-000000000001')`, [type]);
    await expect(ins('npc.confront')).resolves.toBeDefined();
    await expect(ins('npc.confronto')).rejects.toThrow(/bridge_commands_known_type/);
  });
});
