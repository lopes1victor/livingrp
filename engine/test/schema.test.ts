import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
let pool: Pool;

beforeAll(async () => {
  db = await createTestDatabase('schema');
  pool = db.pool;
  await runMigrations(pool);
});

afterAll(async () => {
  await db?.drop();
});

async function newNpc(name = 'Carlos'): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, last_name) VALUES ('npc', $1, 'Teste') RETURNING id`,
    [name],
  );
  return rows[0]!.id;
}

async function newAccount(code?: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO accounts (owner_kind, type, code) VALUES ('system', 'clearing', $1) RETURNING id`,
    [code ?? null],
  );
  return rows[0]!.id;
}

interface Entry {
  account: string;
  amount: number;
}

async function postTransaction(key: string, entries: Entry[]): Promise<string> {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
       VALUES ($1, 'teste', 'test:schema', now()) RETURNING id`,
      [key],
    );
    const txId = rows[0]!.id;
    for (const e of entries) {
      await client.query(
        'INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, $3)',
        [txId, e.account, e.amount],
      );
    }
    return txId;
  });
}

describe('ledger de dupla entrada', () => {
  let a: string;
  let b: string;
  let c: string;

  beforeAll(async () => {
    // 'ext:qbox' agora é semeada pela 0004 (e o prefixo 'ext:' é reservado a contas externas).
    a = await newAccount('test:compensacao');
    b = await newAccount();
    c = await newAccount();
  });

  it('aceita transação balanceada (soma zero)', async () => {
    const txId = await postTransaction(`ok-${randomUUID()}`, [
      { account: a, amount: -1500 },
      { account: b, amount: 1000 },
      { account: c, amount: 500 },
    ]);
    const { rows } = await pool.query('SELECT sum(amount_cents)::bigint AS s FROM ledger_entries WHERE transaction_id = $1', [txId]);
    expect(rows[0].s).toBe('0');
  });

  it('rejeita transação desbalanceada no COMMIT e não deixa rastro', async () => {
    const key = `desbalanceada-${randomUUID()}`;
    await expect(
      postTransaction(key, [
        { account: a, amount: -1000 },
        { account: b, amount: 999 },
      ]),
    ).rejects.toThrow(/desbalanceada/);
    const { rowCount } = await pool.query('SELECT 1 FROM ledger_transactions WHERE idempotency_key = $1', [key]);
    expect(rowCount).toBe(0);
  });

  it('rejeita transação com menos de 2 lançamentos', async () => {
    await expect(postTransaction(`vazia-${randomUUID()}`, [])).rejects.toThrow(/pelo menos 2/);
    await expect(postTransaction(`uma-${randomUUID()}`, [{ account: a, amount: 100 }])).rejects.toThrow(/pelo menos 2/);
  });

  it('rejeita lançamento acrescentado depois que a transação foi fechada', async () => {
    const txId = await postTransaction(`fechada-${randomUUID()}`, [
      { account: a, amount: -200 },
      { account: b, amount: 200 },
    ]);
    await expect(
      pool.query('INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, 50)', [txId, c]),
    ).rejects.toThrow(/já está fechada/);
  });

  it('rejeita par BALANCEADO acrescentado a transação já commitada (retry não duplica dinheiro)', async () => {
    const key = `retry-${randomUUID()}`;
    const txId = await postTransaction(key, [
      { account: a, amount: -100 },
      { account: b, amount: 100 },
    ]);
    // Simula um retry que reaproveita o cabeçalho existente pela idempotency_key.
    await expect(
      withTransaction(pool, async (client) => {
        const inserted = await client.query(
          `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
           VALUES ($1, 'retry', 'test:schema', now())
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [key],
        );
        expect(inserted.rowCount).toBe(0);
        const existing = await client.query<{ id: string }>(
          'SELECT id FROM ledger_transactions WHERE idempotency_key = $1',
          [key],
        );
        const id = existing.rows[0]!.id;
        expect(id).toBe(txId);
        await client.query(
          'INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, -999999), ($1, $3, 999999)',
          [id, c, b],
        );
      }),
    ).rejects.toThrow(/já está fechada/);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM ledger_entries WHERE transaction_id = $1', [txId]);
    expect(rows[0].n).toBe(2);
  });

  it('rejeita par balanceado em transação fechada mesmo com SQL direto', async () => {
    const txId = await postTransaction(`direto-${randomUUID()}`, [
      { account: a, amount: -100 },
      { account: b, amount: 100 },
    ]);
    await expect(
      withTransaction(pool, (client) =>
        client.query(
          'INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, -999999), ($1, $3, 999999)',
          [txId, c, b],
        ),
      ),
    ).rejects.toThrow(/já está fechada/);
  });

  it('created_xact não pode ser forjado no INSERT do cabeçalho', async () => {
    const txId = await withTransaction(pool, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time, created_xact)
         VALUES ($1, 'forjado', 'test:schema', now(), '1') RETURNING id`,
        [`forjado-${randomUUID()}`],
      );
      const id = rows[0]!.id;
      // Se created_xact fosse aceito como '1', os lançamentos abaixo seriam recusados.
      await client.query(
        'INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, -10), ($1, $3, 10)',
        [id, a, b],
      );
      return id;
    });
    const { rows } = await pool.query(`SELECT created_xact::text <> '1' AS ok FROM ledger_transactions WHERE id = $1`, [txId]);
    expect(rows[0].ok).toBe(true);
  });

  it('moeda e titular de conta com lançamentos não mudam; conta sem lançamentos pode mudar', async () => {
    await expect(pool.query(`UPDATE accounts SET currency = 'BRL' WHERE id = $1`, [a])).rejects.toThrow(
      /moeda e titular não podem mudar/,
    );
    await expect(pool.query(`UPDATE accounts SET owner_kind = 'external' WHERE id = $1`, [a])).rejects.toThrow(
      /moeda e titular não podem mudar/,
    );
    const unused = await newAccount();
    await expect(pool.query(`UPDATE accounts SET currency = 'BRL' WHERE id = $1`, [unused])).resolves.toBeDefined();
  });

  it('rejeita lançamento de valor zero', async () => {
    await expect(
      postTransaction(`zero-${randomUUID()}`, [
        { account: a, amount: 0 },
        { account: b, amount: 0 },
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejeita idempotency_key duplicada', async () => {
    const key = `dup-${randomUUID()}`;
    await postTransaction(key, [
      { account: a, amount: -700 },
      { account: b, amount: 700 },
    ]);
    await expect(
      postTransaction(key, [
        { account: a, amount: -700 },
        { account: b, amount: 700 },
      ]),
    ).rejects.toMatchObject({ code: '23505' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM ledger_transactions WHERE idempotency_key = $1', [key]);
    expect(rows[0].n).toBe(1);
  });

  it('é só de acréscimo: UPDATE/DELETE em lançamentos e transações são bloqueados', async () => {
    const txId = await postTransaction(`imutavel-${randomUUID()}`, [
      { account: a, amount: -300 },
      { account: b, amount: 300 },
    ]);
    await expect(pool.query('UPDATE ledger_entries SET amount_cents = 1 WHERE transaction_id = $1', [txId])).rejects.toThrow(
      /só aceita inserções/,
    );
    await expect(pool.query('DELETE FROM ledger_entries WHERE transaction_id = $1', [txId])).rejects.toThrow(
      /só aceita inserções/,
    );
    await expect(pool.query(`UPDATE ledger_transactions SET description = 'x' WHERE id = $1`, [txId])).rejects.toThrow(
      /só aceita inserções/,
    );
    // CASCADE: desde a 0004, money_requests referencia ledger_transactions.
    await expect(pool.query('TRUNCATE ledger_entries, ledger_transactions CASCADE')).rejects.toThrow(
      /só aceita inserções/,
    );
  });

  it('código de conta é único', async () => {
    await expect(newAccount('test:compensacao')).rejects.toMatchObject({ code: '23505' });
  });
});

describe('tarefas', () => {
  // Migração 0010 (ADR 0004 §7.1): 'pending' = aguardando (não ocupa o cidadão); ativos são
  // accepted/en_route/arrived/in_progress. Tarefas do agente abertas exigem deadline_virtual.
  async function newTask(citizenId: string, opts: { movement: boolean; status?: string }): Promise<string> {
    const finished = ['completed', 'failed', 'cancelled'].includes(opts.status ?? 'pending');
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, finished_at, deadline_virtual)
       VALUES ($1, $2, $3, $4, 'test:schema', $5, now() + interval '1 hour') RETURNING id`,
      [opts.movement ? 'DRIVE_TO' : 'SMALL_TALK', opts.movement, citizenId, opts.status ?? 'pending', finished ? new Date() : null],
    );
    return rows[0]!.id;
  }

  it('rejeita segunda tarefa de deslocamento ativa para o mesmo cidadão', async () => {
    const carlos = await newNpc();
    await newTask(carlos, { movement: true, status: 'accepted' });
    await expect(newTask(carlos, { movement: true, status: 'accepted' })).rejects.toMatchObject({
      code: '23505',
      constraint: 'tasks_one_active_movement_per_citizen',
    });
    await expect(newTask(carlos, { movement: true, status: 'in_progress' })).rejects.toMatchObject({ code: '23505' });
  });

  it('pending não é ativo: dois deslocamentos pending do mesmo cidadão coexistem com um ativo', async () => {
    const npc = await newNpc('Pendente');
    await newTask(npc, { movement: true, status: 'in_progress' });
    await expect(newTask(npc, { movement: true })).resolves.toBeTypeOf('string');
    await expect(newTask(npc, { movement: true })).resolves.toBeTypeOf('string');
  });

  it('CON-07: ativar o DRIVE_TO pending sem completar o PICKUP viola; completar e ativar na mesma transação passa', async () => {
    const npc = await newNpc('Encadeado');
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
       VALUES ('PICKUP_PLAYER', true, $1, 'in_progress', 'test:schema', now() + interval '1 hour') RETURNING id`,
      [npc],
    );
    const pickup = rows[0]!.id;
    const drive = await newTask(npc, { movement: true });
    await expect(pool.query(`UPDATE tasks SET status = 'accepted' WHERE id = $1`, [drive])).rejects.toMatchObject({
      code: '23505',
      constraint: 'tasks_one_active_movement_per_citizen',
    });
    await withTransaction(pool, async (c) => {
      await c.query(`UPDATE tasks SET status = 'completed', finished_at = now() WHERE id = $1`, [pickup]);
      await c.query(`UPDATE tasks SET status = 'accepted' WHERE id = $1`, [drive]);
    });
    const idx = await pool.query(
      `SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'tasks' AND indexdef ILIKE '%is_movement%'`,
    );
    expect(idx.rows[0].n).toBe(1);
  });

  it('permite novo deslocamento depois que o anterior terminou, e tarefas não-deslocamento em paralelo', async () => {
    const npc = await newNpc('Rita');
    const first = await newTask(npc, { movement: true, status: 'in_progress' });
    await newTask(npc, { movement: false });
    await newTask(npc, { movement: false });
    await pool.query(`UPDATE tasks SET status = 'completed', finished_at = now() WHERE id = $1`, [first]);
    await expect(newTask(npc, { movement: true, status: 'accepted' })).resolves.toBeTypeOf('string');
    // Outro cidadão não é afetado.
    const other = await newNpc('Outro');
    await expect(newTask(other, { movement: true, status: 'accepted' })).resolves.toBeTypeOf('string');
  });

  it('status inválido é rejeitado pelo CHECK; os estados novos do agente são aceitos', async () => {
    const npc = await newNpc('Status');
    await expect(newTask(npc, { movement: false, status: 'inventado' })).rejects.toMatchObject({ code: '23514' });
    for (const st of ['accepted', 'en_route', 'arrived']) {
      await expect(newTask(npc, { movement: false, status: st })).resolves.toBeTypeOf('string');
    }
  });

  it('tarefa do agente aberta exige deadline_virtual; deslocamento do agente exige is_movement', async () => {
    const npc = await newNpc('Prazo');
    await expect(
      pool.query(`INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by) VALUES ('NOTIFY_CONTACT', false, $1, 'test:x')`, [npc]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'tasks_active_has_deadline' });
    await expect(
      pool.query(
        `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, deadline_virtual)
         VALUES ('DRIVE_TO', false, $1, 'test:x', now())`,
        [npc],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'tasks_movement_types' });
  });

  it('tarefa exige caused_by', async () => {
    const npc = await newNpc('Causa');
    await expect(
      pool.query(`INSERT INTO tasks (type, assignee_citizen_id, caused_by) VALUES ('SMALL_TALK', $1, '')`, [npc]),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('cidadãos', () => {
  it('jogador exige qbox_citizenid e NPC não pode ter', async () => {
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name) VALUES ('player', 'Sem Id')`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('npc', 'Npc', 'ABC123')`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', 'ABC123')`),
    ).resolves.toBeDefined();
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Clone', 'ABC123')`),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('phone_number é único quando presente e opcional', async () => {
    await pool.query(`INSERT INTO citizens (kind, first_name, phone_number) VALUES ('npc', 'A', '5550100100')`);
    await pool.query(`INSERT INTO citizens (kind, first_name) VALUES ('npc', 'B'), ('npc', 'C')`);
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name, phone_number) VALUES ('npc', 'D', '5550100100')`),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('cidadão mora em no máximo uma residência ao mesmo tempo', async () => {
    const npc = await newNpc('Morador');
    const h = await pool.query<{ id: string }>(`INSERT INTO households (address) VALUES ('Casa 1'), ('Casa 2') RETURNING id`);
    const [h1, h2] = h.rows.map((r) => r.id);
    await pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [h1, npc]);
    await expect(
      pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [h2, npc]),
    ).rejects.toMatchObject({ code: '23505' });
  });
});

describe('eventos e comandos', () => {
  it('world_events é idempotente pelo id', async () => {
    const id = randomUUID();
    const insert = () =>
      pool.query(
        `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'player.loaded', '{}', now())
         ON CONFLICT (id) DO NOTHING`,
        [id],
      );
    expect((await insert()).rowCount).toBe(1);
    expect((await insert()).rowCount).toBe(0);
  });

  it('bridge_commands numera por seq crescente e valida status/resultado', async () => {
    const r = await pool.query<{ seq: string }>(
      `INSERT INTO bridge_commands (type, payload, caused_by) VALUES
         ('npc.drive_to', '{}', 'task:t1'), ('npc.dematerialize', '{}', 'task:t1') RETURNING seq`,
    );
    const [s1, s2] = r.rows.map((row) => BigInt(row.seq));
    expect(s2! > s1!).toBe(true);
    await expect(
      pool.query(`INSERT INTO bridge_commands (type, status, caused_by) VALUES ('x', 'ok', 'task:t1')`),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('bridge_commands: resultado final não pode ser reescrito e o conteúdo é imutável', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('npc.drive_to', '{"a":1}', 'task:t2') RETURNING id`,
    );
    const id = rows[0]!.id;
    await expect(
      pool.query(`UPDATE bridge_commands SET payload = '{"a":2}' WHERE id = $1`, [id]),
    ).rejects.toThrow(/imutável/);
    await pool.query(
      `UPDATE bridge_commands SET status = 'ok', result = '{"status":"ok"}', completed_at = now() WHERE id = $1`,
      [id],
    );
    await expect(
      pool.query(
        `UPDATE bridge_commands SET status = 'failed', result = '{"status":"failed"}' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/já finalizado/);
    await expect(
      pool.query(`UPDATE bridge_commands SET result = '{"status":"ok","x":1}' WHERE id = $1`, [id]),
    ).rejects.toThrow(/já finalizado/);
    // Reaplicar exatamente o mesmo resultado é inofensivo (idempotente).
    await expect(pool.query(`UPDATE bridge_commands SET status = 'ok' WHERE id = $1`, [id])).resolves.toBeDefined();
  });
});
