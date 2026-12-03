import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { withTransaction, type Pool, type PoolClient } from '../../src/db.js';
import { moveCitizen, openEvent, worldVirtualTime } from '../../src/domain/population/ledger.js';

/**
 * Cria um npc de teste como o motor exige desde a 0017 (ADR 0006 §4.4): com `sex`, `region` e,
 * se vivo/desaparecido, um evento demográfico 'seed' (+1 na região) na mesma transação. Um
 * INSERT de npc sem evento é recusado no COMMIT por R3.
 *
 * `cols` são colunas de citizens; objetos viram JSON (jsonb). Padrões: sex 'm',
 * region 'los_santos', first_name 'NPC'. Com um PoolClient, roda na transação já aberta.
 */
export async function insertNpc(db: Pool | PoolClient, cols: Record<string, unknown> = {}): Promise<string> {
  const run = async (client: PoolClient) => {
    const values: Record<string, unknown> = { id: randomUUID(), first_name: 'NPC', sex: 'm', region: 'los_santos', ...cols, kind: 'npc' };
    const names = Object.keys(values);
    const params = names.map((n) => {
      const v = values[n];
      return v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v;
    });
    const { rows } = await client.query<{ id: string; status: string; region: string }>(
      `INSERT INTO citizens (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id, status, region`,
      params,
    );
    const r = rows[0]!;
    if (r.status === 'alive' || r.status === 'missing') {
      const ev = await openEvent(client, {
        idempotency_key: `seed:test:${r.id}`,
        type: 'seed',
        caused_by: 'seed:test',
        virtual_time: await worldVirtualTime(client),
      });
      if (ev) await moveCitizen(client, ev, r.id, r.region, 1);
    }
    return r.id;
  };
  return db instanceof pg.Pool ? withTransaction(db, run) : run(db as PoolClient);
}
