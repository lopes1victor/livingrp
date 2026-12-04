// A 0010 num banco JÁ USADO (revisão do #26): tarefas antigas abertas sem prazo e sem
// is_movement não podem fazer a migração falhar.
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

let db: TestDatabase;
let dir: string;

beforeAll(async () => {
  db = await createTestDatabase('mig0010');
  dir = await mkdtemp(join(tmpdir(), 'lw-mig-'));
  // Fora a 0010 e as que dependem dela (docs/MIGRATIONS.md, coluna "Depende de"): a 0025 altera
  // agent_decisions, criada pela 0010, e entra junto com ela no segundo passo; a 0031 indexa
  // task_transitions (0010); a 0034 e a 0044 reescrevem o CHECK tasks_movement_types, criado pela 0010.
  await cp(DEFAULT_MIGRATIONS_DIR, dir, {
    recursive: true,
    filter: (src) => !/(0010_agente_tarefas|0025_worker_turno_agente|0031_relacoes_compromissos|0034_justica_operacao_custodia|0044_policia_patrulha)\.sql$/.test(src),
  });
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await db?.drop();
});

describe('migração 0010 sobre banco usado', () => {
  it('aplica com tarefas antigas abertas (PICKUP pending sem prazo/is_movement, DRIVE_TO ativo sem prazo, SMALL_TALK)', async () => {
    await runMigrations(db.pool, { dir });
    const rows = [{ id: await insertNpc(db.pool, { first_name: 'Velho' }) }];
    const npc = rows[0]!.id;
    await db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by) VALUES
         ('PICKUP_PLAYER', false, $1, 'pending', 'test:old'),
         ('DRIVE_TO', true, $1, 'in_progress', 'test:old'),
         ('SMALL_TALK', false, $1, 'pending', 'test:old')`,
      [npc],
    );
    await db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, finished_at)
       VALUES ('PICKUP_PLAYER', false, $1, 'completed', 'test:old', now())`,
      [npc],
    );

    const r = await runMigrations(db.pool);
    expect(r.applied).toEqual(['0010_agente_tarefas.sql', '0025_worker_turno_agente.sql', '0031_relacoes_compromissos.sql', '0034_justica_operacao_custodia.sql', '0044_policia_patrulha.sql']);
    const after = await db.pool.query(
      `SELECT type, status, is_movement, deadline_virtual IS NOT NULL AS has_deadline FROM tasks ORDER BY type, status`,
    );
    expect(after.rows).toEqual([
      { type: 'DRIVE_TO', status: 'in_progress', is_movement: true, has_deadline: true },
      { type: 'PICKUP_PLAYER', status: 'completed', is_movement: true, has_deadline: false },
      { type: 'PICKUP_PLAYER', status: 'pending', is_movement: true, has_deadline: true },
      { type: 'SMALL_TALK', status: 'pending', is_movement: false, has_deadline: false },
    ]);
    const cons = await db.pool.query(
      `SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('tasks_movement_types', 'tasks_active_has_deadline') ORDER BY conname`,
    );
    expect(cons.rows).toEqual([
      { conname: 'tasks_active_has_deadline', convalidated: true },
      { conname: 'tasks_movement_types', convalidated: true },
    ]);
    expect((await runMigrations(db.pool)).applied).toEqual([]);
  });
});
