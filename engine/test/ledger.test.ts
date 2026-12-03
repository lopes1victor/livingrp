import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, type Pool } from '../src/db.js';
import {
  AccountNotFoundError,
  ensureCitizenAccount,
  getBalance,
  getGlobalSum,
  getStatement,
  getSystemAccount,
  IdempotencyConflictError,
  InsufficientFundsError,
  issueFromWorld,
  sinkToWorld,
  LedgerValidationError,
  listOwnerAccounts,
  postTransaction,
  SYSTEM_ACCOUNTS,
  type Account,
} from '../src/domain/ledger/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
let pool: Pool;
/** Pool maior, para concorrência real (várias conexões em paralelo). */
let wide: Pool;

const VT = new Date('2026-12-03T12:00:00Z');

beforeAll(async () => {
  db = await createTestDatabase('ledger');
  pool = db.pool;
  await runMigrations(pool);
  wide = createPool(db.url, 20);
});

afterAll(async () => {
  await wide?.end();
  await db?.drop();
});

async function newNpcAccount(name = 'Npc'): Promise<Account> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, last_name) VALUES ('npc', $1, 'Teste') RETURNING id`,
    [name],
  );
  return ensureCitizenAccount(pool, rows[0]!.id);
}

/** Emite dinheiro do mundo para a conta (única fonte fora do Qbox). */
async function fund(accountId: string, cents: number): Promise<void> {
  await issueFromWorld(pool, {
    idempotency_key: `fund:${randomUUID()}`,
    description: 'patrimônio inicial',
    caused_by: 'seed:teste',
    virtual_time: VT,
    account: { account_id: accountId },
    amount_cents: cents,
  });
}

function transfer(p: Pool, key: string, from: string, to: string, cents: number) {
  return postTransaction(p, {
    idempotency_key: key,
    description: 'transferência',
    caused_by: 'test:transfer',
    virtual_time: VT,
    entries: [
      { account_id: from, amount_cents: -cents },
      { account_id: to, amount_cents: cents },
    ],
  });
}

async function countEntries(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM ledger_entries');
  return Number(rows[0]!.n);
}

describe('contas', () => {
  it('contas de sistema ext:qbox e sys:world existem após as migrações', async () => {
    const qbox = await getSystemAccount(pool, SYSTEM_ACCOUNTS.QBOX);
    const world = await getSystemAccount(pool, SYSTEM_ACCOUNTS.WORLD);
    expect(qbox).toMatchObject({ owner_kind: 'external', type: 'clearing', currency: 'USD', non_negative: false });
    expect(world).toMatchObject({ owner_kind: 'system', type: 'equity', currency: 'USD', non_negative: false });
  });

  it('prefixos ext:/sys: são reservados a contas externas/de sistema', async () => {
    await expect(
      pool.query(`INSERT INTO accounts (owner_kind, type, code) VALUES ('system', 'clearing', 'ext:outro')`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(`INSERT INTO accounts (owner_kind, type, code) VALUES ('external', 'clearing', 'sys:outro')`),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('criação de conta de cidadão é idempotente, inclusive em paralelo', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name) VALUES ('npc', 'Carlos') RETURNING id`,
    );
    const citizenId = rows[0]!.id;
    const results = await Promise.all(Array.from({ length: 10 }, () => ensureCitizenAccount(wide, citizenId)));
    expect(new Set(results.map((a) => a.id)).size).toBe(1);
    expect(results[0]).toMatchObject({ owner_kind: 'citizen', owner_id: citizenId, type: 'checking', non_negative: true });
    const savings = await ensureCitizenAccount(pool, citizenId, 'savings');
    expect(savings.id).not.toBe(results[0]!.id);
    expect((await listOwnerAccounts(pool, 'citizen', citizenId)).map((a) => a.type)).toEqual(['checking', 'savings']);
  });

  it('não cria conta para cidadão inexistente', async () => {
    await expect(ensureCitizenAccount(pool, randomUUID())).rejects.toBeInstanceOf(LedgerValidationError);
  });
});

describe('postTransaction', () => {
  it('lança, deriva saldo e gera extrato com saldo corrente', async () => {
    const a = await newNpcAccount('A');
    const b = await newNpcAccount('B');
    await fund(a.id, 10_000);
    const { transaction, created } = await transfer(pool, `t-${randomUUID()}`, a.id, b.id, 2_500);
    expect(created).toBe(true);
    expect(transaction.entries).toHaveLength(2);
    expect(await getBalance(pool, { account_id: a.id })).toMatchObject({ balance_cents: 7_500, available_cents: 7_500 });
    expect((await getBalance(pool, { account_id: b.id })).balance_cents).toBe(2_500);

    const statement = await getStatement(pool, { account_id: a.id });
    expect(statement.map((l) => [l.amount_cents, l.balance_after_cents])).toEqual([
      [-2_500, 7_500],
      [10_000, 10_000],
    ]);
    expect(statement[0]!.caused_by).toBe('test:transfer');
  });

  it('reenvio com mesma chave e mesmo conteúdo devolve a existente SEM inserir nada', async () => {
    const a = await newNpcAccount();
    const b = await newNpcAccount();
    await fund(a.id, 5_000);
    const key = `idem-${randomUUID()}`;
    const first = await transfer(pool, key, a.id, b.id, 1_000);
    const entriesBefore = await countEntries();

    // Reenvio idêntico e reenvio com hora virtual recalculada (retry após falha).
    const second = await transfer(pool, key, a.id, b.id, 1_000);
    const third = await postTransaction(pool, {
      idempotency_key: key,
      description: 'transferência',
      caused_by: 'test:transfer',
      virtual_time: new Date(VT.getTime() + 60_000),
      entries: [
        { account_id: b.id, amount_cents: 1_000 },
        { account_id: a.id, amount_cents: -1_000 },
      ],
    });
    expect(second).toMatchObject({ created: false, transaction: { id: first.transaction.id } });
    expect(third).toMatchObject({ created: false, transaction: { id: first.transaction.id } });
    expect(await countEntries()).toBe(entriesBefore);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM ledger_entries WHERE transaction_id = $1', [
      first.transaction.id,
    ]);
    expect(rows[0].n).toBe(2);
    expect((await getBalance(pool, { account_id: a.id })).balance_cents).toBe(4_000);
  });

  it('mesma chave com conteúdo diferente → erro explícito e nada é gravado', async () => {
    const a = await newNpcAccount();
    const b = await newNpcAccount();
    const c = await newNpcAccount();
    await fund(a.id, 5_000);
    const key = `conf-${randomUUID()}`;
    await transfer(pool, key, a.id, b.id, 1_000);
    const before = await countEntries();

    await expect(transfer(pool, key, a.id, b.id, 999)).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(transfer(pool, key, a.id, c.id, 1_000)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(
      postTransaction(pool, {
        idempotency_key: key,
        description: 'transferência',
        caused_by: 'test:outra-causa',
        virtual_time: VT,
        entries: [
          { account_id: a.id, amount_cents: -1_000 },
          { account_id: b.id, amount_cents: 1_000 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict', details: { idempotencyKey: key } });
    expect(await countEntries()).toBe(before);
  });

  it('valida entrada: desbalanceada, conta repetida, conta inexistente, caused_by', async () => {
    const a = await newNpcAccount();
    const base = { description: 'x', caused_by: 'test:v', virtual_time: VT };
    await expect(
      postTransaction(pool, {
        ...base,
        idempotency_key: randomUUID(),
        entries: [
          { account_code: SYSTEM_ACCOUNTS.WORLD, amount_cents: -10 },
          { account_id: a.id, amount_cents: 9 },
        ],
      }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(
      postTransaction(pool, {
        ...base,
        idempotency_key: randomUUID(),
        entries: [
          { account_id: a.id, amount_cents: -10 },
          { account_id: a.id, amount_cents: 10 },
        ],
      }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(
      postTransaction(pool, {
        ...base,
        idempotency_key: randomUUID(),
        entries: [
          { account_code: 'sys:inexistente', amount_cents: -10 },
          { account_id: a.id, amount_cents: 10 },
        ],
      }),
    ).rejects.toBeInstanceOf(AccountNotFoundError);
    await expect(
      postTransaction(pool, {
        ...base,
        caused_by: 'sem formato',
        idempotency_key: randomUUID(),
        entries: [
          { account_code: SYSTEM_ACCOUNTS.WORLD, amount_cents: -10 },
          { account_id: a.id, amount_cents: 10 },
        ],
      }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
  });

  it('recusa débito que deixaria conta de cidadão negativa; sistema pode ficar negativo', async () => {
    const a = await newNpcAccount();
    const b = await newNpcAccount();
    await fund(a.id, 1_000);
    const before = await countEntries();
    await expect(transfer(pool, randomUUID(), a.id, b.id, 1_001)).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(await countEntries()).toBe(before);
    await transfer(pool, randomUUID(), a.id, b.id, 1_000); // zera exatamente
    expect((await getBalance(pool, { account_id: a.id })).balance_cents).toBe(0);
    expect((await getBalance(pool, { account_code: SYSTEM_ACCOUNTS.WORLD })).balance_cents).toBeLessThan(0);
  });
});

describe('garantias no banco (escrita fora do serviço)', () => {
  async function rawDebit(client: import('pg').PoolClient, from: string, to: string, cents: number): Promise<void> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
       VALUES ($1, 'raw', 'test:raw', now()) RETURNING id`,
      [randomUUID()],
    );
    await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, $3), ($1, $4, $5)`,
      [rows[0]!.id, from, -cents, to, cents],
    );
  }

  it('trigger adiado recusa saldo negativo de cidadão no COMMIT', async () => {
    const a = await newNpcAccount();
    const b = await newNpcAccount();
    await fund(a.id, 500);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await rawDebit(client, a.id, b.id, 501);
      await expect(client.query('COMMIT')).rejects.toThrow(/saldo insuficiente/);
    } finally {
      client.release();
    }
    expect((await getBalance(pool, { account_id: a.id })).balance_cents).toBe(500);
  });

  it('dois débitos SQL concorrentes do saldo inteiro: só um confirma', async () => {
    const a = await newNpcAccount();
    const b = await newNpcAccount();
    await fund(a.id, 700);
    const c1 = await wide.connect();
    const c2 = await wide.connect();
    try {
      await c1.query('BEGIN');
      await c2.query('BEGIN');
      await rawDebit(c1, a.id, b.id, 700);
      await rawDebit(c2, a.id, b.id, 700);
      const results = await Promise.allSettled([c1.query('COMMIT'), c2.query('COMMIT')]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    } finally {
      await c1.query('ROLLBACK').catch(() => undefined);
      await c2.query('ROLLBACK').catch(() => undefined);
      c1.release();
      c2.release();
    }
    expect((await getBalance(pool, { account_id: a.id })).balance_cents).toBe(0);
    expect((await getBalance(pool, { account_id: b.id })).balance_cents).toBe(700);
  });
});

describe('concorrência real', () => {
  it('N transferências concorrentes: nenhum saldo negativo, soma preservada, soma global zero', async () => {
    const accounts = await Promise.all([1, 2, 3, 4].map((i) => newNpcAccount(`C${i}`)));
    const initial = 3_000;
    for (const acc of accounts) await fund(acc.id, initial);
    const entriesBefore = await countEntries();

    // Pseudoaleatório determinístico: valores grandes o bastante para gerar recusas.
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    const ops = Array.from({ length: 120 }, (_, i) => {
      const from = rand(4);
      const to = (from + 1 + rand(3)) % 4;
      return { key: `conc-${i}-${randomUUID()}`, from: accounts[from]!.id, to: accounts[to]!.id, cents: 200 + rand(1_800) };
    });
    const results = await Promise.allSettled(ops.map((op) => transfer(wide, op.key, op.from, op.to, op.cents)));

    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    for (const r of rejected) expect(r.reason).toBeInstanceOf(InsufficientFundsError);
    const ok = results.length - rejected.length;
    expect(ok).toBeGreaterThan(0);
    expect(rejected.length).toBeGreaterThan(0); // o teste realmente exercitou a recusa

    const balances = await Promise.all(accounts.map((a) => getBalance(pool, { account_id: a.id })));
    for (const b of balances) expect(b.balance_cents).toBeGreaterThanOrEqual(0);
    expect(balances.reduce((s, b) => s + b.balance_cents, 0)).toBe(initial * accounts.length);
    expect(await countEntries()).toBe(entriesBefore + ok * 2);
    expect(await getGlobalSum(pool)).toBe(0);
  });

  it('mesma chave enviada em paralelo cria exatamente uma transação', async () => {
    const a = await newNpcAccount();
    const b = await newNpcAccount();
    await fund(a.id, 10_000);
    const key = `par-${randomUUID()}`;
    const results = await Promise.all(Array.from({ length: 15 }, () => transfer(wide, key, a.id, b.id, 300)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.transaction.id)).size).toBe(1);
    expect((await getBalance(pool, { account_id: a.id })).balance_cents).toBe(9_700);
    expect(await getGlobalSum(pool)).toBe(0);
  });
});

describe('lock de moeda/titular', () => {
  it('moeda da conta não muda enquanto um lançamento nela está aberto; depois fica congelada', async () => {
    const npc = await newNpcAccount('Moeda');
    const c1 = await wide.connect();
    const c2 = await wide.connect();
    try {
      await c1.query('BEGIN');
      await issueFromWorld(c1, {
        idempotency_key: `moeda-${randomUUID()}`,
        description: 'emissão',
        caused_by: 'admin:teste-moeda',
        virtual_time: VT,
        account: { account_id: npc.id },
        amount_cents: 100,
      });
      // Conta ainda sem lançamentos confirmados: sem o lock, a troca passaria.
      await c2.query(`SET statement_timeout = '300ms'`);
      await expect(c2.query(`UPDATE accounts SET currency = 'BRL' WHERE id = $1`, [npc.id])).rejects.toMatchObject({
        code: '57014',
      });
      await expect(
        c2.query(`UPDATE accounts SET currency = 'BRL' WHERE code = $1`, [SYSTEM_ACCOUNTS.WORLD]),
      ).rejects.toMatchObject({ code: '57014' });
      await c1.query('COMMIT');
      await expect(c2.query(`UPDATE accounts SET currency = 'BRL' WHERE id = $1`, [npc.id])).rejects.toThrow(
        /moeda e titular não podem mudar/,
      );
    } finally {
      await c1.query('ROLLBACK').catch(() => undefined);
      await c2.query('RESET statement_timeout').catch(() => undefined);
      c1.release();
      c2.release();
    }
  });
});

describe('contas restritas', () => {
  const base = { description: 'x', virtual_time: VT };

  it('postTransaction público recusa ext:qbox, sys:world e chave money_request:', async () => {
    const npc = await newNpcAccount();
    await fund(npc.id, 1_000);
    const before = await countEntries();
    await expect(
      postTransaction(pool, {
        ...base,
        caused_by: 'test:ataque',
        idempotency_key: randomUUID(),
        entries: [
          { account_code: SYSTEM_ACCOUNTS.QBOX, amount_cents: -999_999 },
          { account_id: npc.id, amount_cents: 999_999 },
        ],
      }),
    ).rejects.toThrow(/ext:qbox/);
    await expect(
      postTransaction(pool, {
        ...base,
        caused_by: 'seed:x',
        idempotency_key: randomUUID(),
        entries: [
          { account_code: SYSTEM_ACCOUNTS.WORLD, amount_cents: -100 },
          { account_id: npc.id, amount_cents: 100 },
        ],
      }),
    ).rejects.toThrow(/sys:world/);
    const other = await newNpcAccount();
    await expect(
      postTransaction(pool, {
        ...base,
        caused_by: 'test:x',
        idempotency_key: `money_request:${randomUUID()}`,
        entries: [
          { account_id: npc.id, amount_cents: -100 },
          { account_id: other.id, amount_cents: 100 },
        ],
      }),
    ).rejects.toThrow(/reservado/);
    expect(await countEntries()).toBe(before);
  });

  it('emissão só com caused_by seed:/tick:/admin:; sumidouro com qualquer causa', async () => {
    const npc = await newNpcAccount();
    await expect(
      issueFromWorld(pool, { ...base, caused_by: 'task:1', idempotency_key: randomUUID(), account: { account_id: npc.id }, amount_cents: 100 }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await issueFromWorld(pool, { ...base, caused_by: 'tick:salario', idempotency_key: randomUUID(), account: { account_id: npc.id }, amount_cents: 500 });
    await sinkToWorld(pool, { ...base, caused_by: 'task:compra', idempotency_key: randomUUID(), account: { account_id: npc.id }, amount_cents: 200 });
    expect((await getBalance(pool, { account_id: npc.id })).balance_cents).toBe(300);
    await expect(
      sinkToWorld(pool, { ...base, caused_by: 'task:compra', idempotency_key: randomUUID(), account: { account_id: npc.id }, amount_cents: 301 }),
    ).rejects.toBeInstanceOf(InsufficientFundsError);
  });

  it('no banco: SQL direto contra ext:qbox, emissão com causa proibida e chave money_request: são recusados', async () => {
    const npc = await newNpcAccount();
    const qbox = await getSystemAccount(pool, SYSTEM_ACCOUNTS.QBOX);
    const world = await getSystemAccount(pool, SYSTEM_ACCOUNTS.WORLD);
    const other = await newNpcAccount();
    await fund(npc.id, 1_000);
    async function raw(key: string, causedBy: string, from: string, to: string): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
           VALUES ($1, 'raw', $2, now()) RETURNING id`,
          [key, causedBy],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, -100), ($1, $3, 100)`,
          [rows[0]!.id, from, to],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    await expect(raw(randomUUID(), 'test:raw', qbox.id, npc.id)).rejects.toThrow(/ext:qbox/);
    await expect(raw(randomUUID(), 'task:raw', world.id, npc.id)).rejects.toThrow(/sys:world/);
    await expect(raw(`money_request:${randomUUID()}`, 'test:raw', npc.id, other.id)).rejects.toThrow(/reservada/);
    await raw(randomUUID(), 'seed:raw', world.id, npc.id); // emissão permitida também por SQL
    await raw(randomUUID(), 'test:raw', npc.id, world.id); // sumidouro livre
    expect((await getBalance(pool, { account_id: npc.id })).balance_cents).toBe(1_000);
    expect(await getGlobalSum(pool)).toBe(0);
  });
});
