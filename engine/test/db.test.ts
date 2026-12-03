import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction } from '../src/db.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase('db');
  await db.pool.query('CREATE TABLE t (v int)');
});

afterAll(async () => {
  await db?.drop();
});

const pgError = (code: string) => Object.assign(new Error(`erro ${code}`), { code });

describe('withTransaction', () => {
  it('refaz a transação inteira em deadlock (40P01) e falha de serialização (40001)', async () => {
    let attempts = 0;
    await withTransaction(db.pool, async (client) => {
      attempts++;
      await client.query('INSERT INTO t VALUES ($1)', [attempts]);
      if (attempts === 1) throw pgError('40P01');
      if (attempts === 2) throw pgError('40001');
    });
    expect(attempts).toBe(3);
    const { rows } = await db.pool.query('SELECT v FROM t');
    expect(rows).toEqual([{ v: 3 }]); // tentativas anteriores revertidas
  });

  it('não refaz outros erros e desiste após o limite', async () => {
    let attempts = 0;
    await expect(
      withTransaction(db.pool, async () => {
        attempts++;
        throw pgError('23505');
      }),
    ).rejects.toThrow('23505');
    expect(attempts).toBe(1);
    attempts = 0;
    await expect(
      withTransaction(
        db.pool,
        async () => {
          attempts++;
          throw pgError('40P01');
        },
        { retries: 2 },
      ),
    ).rejects.toThrow('40P01');
    expect(attempts).toBe(3);
  });

  it('deadlock real entre duas transações: uma é refeita e as duas terminam', async () => {
    await db.pool.query('CREATE TABLE d (id int PRIMARY KEY, v int); INSERT INTO d VALUES (1, 0), (2, 0)');
    const run = (first: number, second: number) =>
      withTransaction(db.pool, async (client) => {
        await client.query('UPDATE d SET v = v + 1 WHERE id = $1', [first]);
        await new Promise((r) => setTimeout(r, 150));
        await client.query('UPDATE d SET v = v + 1 WHERE id = $1', [second]);
      });
    await Promise.all([run(1, 2), run(2, 1)]);
    const { rows } = await db.pool.query('SELECT v FROM d ORDER BY id');
    expect(rows).toEqual([{ v: 2 }, { v: 2 }]);
  });
});
