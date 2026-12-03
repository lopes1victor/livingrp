import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, type Pool } from '../src/db.js';
import {
  applyBridgeMoneyResult,
  buildMoneyCommand,
  decideMoneyResult,
  ensureCitizenAccount,
  getBalance,
  getGlobalSum,
  getMoneyRequest,
  IdempotencyConflictError,
  InsufficientFundsError,
  LedgerValidationError,
  linkMoneyRequestCommand,
  MoneyRequestNotFoundError,
  MoneyResultConflictError,
  normalizeBridgeOutcome,
  postTransaction,
  requestChargePlayer,
  requestPayPlayer,
  settlementEntries,
  SYSTEM_ACCOUNTS,
  type Account,
} from '../src/domain/ledger/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
let pool: Pool;
let wide: Pool;

const VT = new Date('2026-12-03T12:00:00Z');
const CITIZENID = 'ABC12345';

beforeAll(async () => {
  db = await createTestDatabase('reconc');
  pool = db.pool;
  await runMigrations(pool);
  wide = createPool(db.url, 20);
});

afterAll(async () => {
  await wide?.end();
  await db?.drop();
});

async function newNpcAccount(): Promise<Account> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name) VALUES ('npc', 'Carlos') RETURNING id`,
  );
  return ensureCitizenAccount(pool, rows[0]!.id);
}

async function fund(accountId: string, cents: number): Promise<void> {
  await postTransaction(pool, {
    idempotency_key: `fund:${randomUUID()}`,
    description: 'patrimônio inicial',
    caused_by: 'seed:teste',
    virtual_time: VT,
    entries: [
      { account_code: SYSTEM_ACCOUNTS.WORLD, amount_cents: -cents },
      { account_id: accountId, amount_cents: cents },
    ],
  });
}

async function balance(ref: { account_id: string } | { account_code: string }) {
  return getBalance(pool, ref);
}

async function countTransactions(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM ledger_transactions');
  return Number(rows[0]!.n);
}

function charge(accountId: string, amount: number, key = `charge-${randomUUID()}`) {
  return requestChargePlayer(pool, {
    idempotency_key: key,
    citizenid: CITIZENID,
    account: { account_id: accountId },
    amount_cents: amount,
    reason: 'Corrida até o aeroporto',
    caused_by: `task:${randomUUID()}`,
    virtual_time: VT,
  });
}

function pay(p: Pool, accountId: string, amount: number, key = `pay-${randomUUID()}`) {
  return requestPayPlayer(p, {
    idempotency_key: key,
    citizenid: CITIZENID,
    account: { account_id: accountId },
    amount_cents: amount,
    reason: 'Reembolso',
    caused_by: 'test:pay',
    virtual_time: VT,
  });
}

describe('regras puras', () => {
  it('monta o comando do contrato', () => {
    expect(
      buildMoneyCommand({
        kind: 'charge_player',
        citizenid: 'X1',
        qbox_account: 'bank',
        amount_cents: 500,
        reason: 'r',
        idempotency_key: 'k',
      }),
    ).toEqual({
      type: 'money.charge_player',
      payload: { citizenid: 'X1', account: 'bank', amount_cents: 500, reason: 'r', idempotency_key: 'k' },
    });
  });

  it('lançamentos de liquidação somam zero com sinais corretos', () => {
    expect(settlementEntries({ kind: 'charge_player', account_id: 'npc', amount_cents: 300 }, 'q')).toEqual([
      { account_id: 'npc', amount_cents: 300 },
      { account_id: 'q', amount_cents: -300 },
    ]);
    expect(settlementEntries({ kind: 'pay_player', account_id: 'npc', amount_cents: 300 }, 'q')).toEqual([
      { account_id: 'npc', amount_cents: -300 },
      { account_id: 'q', amount_cents: 300 },
    ]);
  });

  it('normaliza resultado e decide transição', () => {
    expect(normalizeBridgeOutcome('charge_player', { status: 'ok', data: { charged: true } })).toEqual({ ok: true });
    expect(normalizeBridgeOutcome('charge_player', { status: 'ok', data: { charged: false } }).ok).toBe(false);
    expect(normalizeBridgeOutcome('pay_player', { status: 'rejected', detail: 'offline' })).toEqual({
      ok: false,
      reason: 'rejected: offline',
    });
    const ok = { ok: true } as const;
    const ko = { ok: false, reason: 'x' } as const;
    expect(decideMoneyResult('requested', ok)).toBe('confirm');
    expect(decideMoneyResult('requested', ko)).toBe('fail');
    expect(decideMoneyResult('confirmed', ok)).toBe('duplicate');
    expect(decideMoneyResult('confirmed', ko)).toBe('conflict');
    expect(decideMoneyResult('failed', ko)).toBe('duplicate');
    expect(decideMoneyResult('failed', ok)).toBe('conflict');
  });
});

describe('cobrança ao jogador (charge_player)', () => {
  it('pedido não lança nada; confirmação ok lança ext:qbox → NPC uma única vez', async () => {
    const npc = await newNpcAccount();
    const qboxBefore = (await balance({ account_code: SYSTEM_ACCOUNTS.QBOX })).balance_cents;
    const txBefore = await countTransactions();

    const { request, created, command } = await charge(npc.id, 4_500);
    expect(created).toBe(true);
    expect(request.status).toBe('requested');
    expect(command).toEqual({
      type: 'money.charge_player',
      payload: {
        citizenid: CITIZENID,
        account: 'bank',
        amount_cents: 4_500,
        reason: 'Corrida até o aeroporto',
        idempotency_key: request.idempotency_key,
      },
    });
    expect(await countTransactions()).toBe(txBefore);

    const applied = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      status: 'ok',
      data: { charged: true },
    });
    expect(applied.outcome).toBe('confirmed');
    expect(applied.request).toMatchObject({ status: 'confirmed', ledger_transaction_id: applied.transaction!.id });
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(4_500);
    expect((await balance({ account_code: SYSTEM_ACCOUNTS.QBOX })).balance_cents).toBe(qboxBefore - 4_500);

    const again = await applyBridgeMoneyResult(pool, { request_id: request.id, status: 'ok', data: { charged: true } });
    expect(again.outcome).toBe('duplicate');
    expect(again.transaction?.id).toBe(applied.transaction!.id);
    expect(await countTransactions()).toBe(txBefore + 1);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(4_500);
  });

  it('confirmações duplicadas em paralelo lançam exatamente uma vez', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 1_234);
    const txBefore = await countTransactions();
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        applyBridgeMoneyResult(wide, { idempotency_key: request.idempotency_key, status: 'ok' }),
      ),
    );
    expect(results.filter((r) => r.outcome === 'confirmed')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'duplicate')).toHaveLength(11);
    expect(new Set(results.map((r) => r.transaction?.id)).size).toBe(1);
    expect(await countTransactions()).toBe(txBefore + 1);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(1_234);
  });

  it('falha não lança nada; resultado diferente depois é conflito (409)', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 800);
    const txBefore = await countTransactions();

    const failed = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      status: 'failed',
      detail: 'saldo insuficiente no banco do jogador',
    });
    expect(failed.outcome).toBe('failed');
    expect(failed.request).toMatchObject({ status: 'failed', ledger_transaction_id: null });
    expect(failed.request.failure_reason).toMatch(/saldo insuficiente/);

    const dup = await applyBridgeMoneyResult(pool, { idempotency_key: request.idempotency_key, status: 'failed' });
    expect(dup.outcome).toBe('duplicate');
    await expect(
      applyBridgeMoneyResult(pool, { idempotency_key: request.idempotency_key, status: 'ok' }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);

    expect(await countTransactions()).toBe(txBefore);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(0);
  });

  it('rejected e ok com charged=false também são falha sem lançamento', async () => {
    const npc = await newNpcAccount();
    const r1 = await charge(npc.id, 100);
    const r2 = await charge(npc.id, 100);
    const txBefore = await countTransactions();
    expect(
      (await applyBridgeMoneyResult(pool, { request_id: r1.request.id, status: 'rejected', detail: 'jogador offline' }))
        .outcome,
    ).toBe('failed');
    expect(
      (await applyBridgeMoneyResult(pool, { request_id: r2.request.id, status: 'ok', data: { charged: false } })).request
        .status,
    ).toBe('failed');
    expect(await countTransactions()).toBe(txBefore);
  });

  it('confirmado → falha é conflito e não estorna nada', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 250);
    await applyBridgeMoneyResult(pool, { request_id: request.id, status: 'ok' });
    await expect(applyBridgeMoneyResult(pool, { request_id: request.id, status: 'failed' })).rejects.toMatchObject({
      code: 'money_result_conflict',
    });
    expect((await getMoneyRequest(pool, { request_id: request.id }))?.status).toBe('confirmed');
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(250);
  });

  it('pedido é idempotente por chave; conteúdo diferente é erro', async () => {
    const npc = await newNpcAccount();
    const key = `charge-${randomUUID()}`;
    const first = await requestChargePlayer(pool, {
      idempotency_key: key,
      citizenid: CITIZENID,
      account: { account_id: npc.id },
      amount_cents: 999,
      reason: 'Corrida',
      caused_by: 'task:1',
      virtual_time: VT,
    });
    const again = await requestChargePlayer(pool, {
      idempotency_key: key,
      citizenid: CITIZENID,
      account: { account_id: npc.id },
      amount_cents: 999,
      reason: 'Corrida',
      caused_by: 'task:1',
      virtual_time: VT,
    });
    expect(again).toMatchObject({ created: false, request: { id: first.request.id } });
    await expect(
      requestChargePlayer(pool, {
        idempotency_key: key,
        citizenid: CITIZENID,
        account: { account_id: npc.id },
        amount_cents: 1_000,
        reason: 'Corrida',
        caused_by: 'task:1',
        virtual_time: VT,
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    // O mesmo pedido também não pode ser registrado como pay_player.
    await expect(
      requestPayPlayer(pool, {
        idempotency_key: key,
        citizenid: CITIZENID,
        account: { account_id: npc.id },
        amount_cents: 999,
        reason: 'Corrida',
        caused_by: 'task:1',
        virtual_time: VT,
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('pedido só com conta de cidadão/residência/empresa', async () => {
    await expect(
      requestChargePlayer(pool, {
        idempotency_key: randomUUID(),
        citizenid: CITIZENID,
        account: { account_code: SYSTEM_ACCOUNTS.WORLD },
        amount_cents: 10,
        reason: 'x',
        caused_by: 'test:x',
        virtual_time: VT,
      }),
    ).rejects.toMatchObject({ code: 'money_request_invalid_account' });
    await expect(
      applyBridgeMoneyResult(pool, { idempotency_key: 'nao-existe', status: 'ok' }),
    ).rejects.toBeInstanceOf(MoneyRequestNotFoundError);
  });
});

describe('pagamento ao jogador (pay_player)', () => {
  it('reserva o valor no pedido; ok debita o NPC; falha libera a reserva sem lançar', async () => {
    const npc = await newNpcAccount();
    await fund(npc.id, 1_000);

    const paid = await pay(pool, npc.id, 1_000); // exatamente o saldo
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 1_000, available_cents: 0 });
    await expect(pay(pool, npc.id, 1)).rejects.toBeInstanceOf(InsufficientFundsError);

    const applied = await applyBridgeMoneyResult(pool, { request_id: paid.request.id, status: 'ok', data: { paid: true } });
    expect(applied.outcome).toBe('confirmed');
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 0, available_cents: 0 });

    await fund(npc.id, 500);
    const failing = await pay(pool, npc.id, 500);
    expect((await balance({ account_id: npc.id })).available_cents).toBe(0);
    const txBefore = await countTransactions();
    await applyBridgeMoneyResult(pool, { request_id: failing.request.id, status: 'failed', detail: 'deadline' });
    expect(await countTransactions()).toBe(txBefore);
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 500, available_cents: 500 });
  });

  it('gasto do NPC não pode consumir dinheiro reservado (concorrência real)', async () => {
    const npc = await newNpcAccount();
    const other = await newNpcAccount();
    await fund(npc.id, 1_000);
    // Em paralelo: 10 pedidos de pagamento e 10 transferências de 100 cada → no máx. 10 passam.
    const ops = await Promise.allSettled([
      ...Array.from({ length: 10 }, () => pay(wide, npc.id, 100)),
      ...Array.from({ length: 10 }, () =>
        postTransaction(wide, {
          idempotency_key: randomUUID(),
          description: 'gasto',
          caused_by: 'test:gasto',
          virtual_time: VT,
          entries: [
            { account_id: npc.id, amount_cents: -100 },
            { account_id: other.id, amount_cents: 100 },
          ],
        }),
      ),
    ]);
    const ok = ops.filter((o) => o.status === 'fulfilled').length;
    expect(ok).toBe(10);
    for (const o of ops) if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(InsufficientFundsError);
    const b = await balance({ account_id: npc.id });
    expect(b.available_cents).toBe(0);
    expect(b.balance_cents).toBeGreaterThanOrEqual(0);

    // Todas as reservas confirmadas continuam lançáveis.
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM money_requests WHERE account_id = $1 AND status = 'requested'`,
      [npc.id],
    );
    for (const r of rows) {
      expect((await applyBridgeMoneyResult(pool, { request_id: r.id, status: 'ok' })).outcome).toBe('confirmed');
    }
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 0, available_cents: 0 });
  });
});

describe('ligação com a outbox (B1)', () => {
  async function fakeCommand(payload: object): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('money.charge_player', $1, 'test:cmd') RETURNING id`,
      [payload],
    );
    return rows[0]!.id;
  }

  it('liga pedido ao comando, usa command:<id> como causa e recusa comando alheio', async () => {
    const npc = await newNpcAccount();
    const { request, command } = await charge(npc.id, 700);
    const cmdId = await fakeCommand(command.payload);
    expect((await linkMoneyRequestCommand(pool, request.id, cmdId)).command_id).toBe(cmdId);
    expect((await linkMoneyRequestCommand(pool, request.id, cmdId)).command_id).toBe(cmdId); // idempotente
    const otherCmd = await fakeCommand(command.payload);
    await expect(linkMoneyRequestCommand(pool, request.id, otherCmd)).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(
      applyBridgeMoneyResult(pool, { idempotency_key: request.idempotency_key, command_id: otherCmd, status: 'ok' }),
    ).rejects.toBeInstanceOf(LedgerValidationError);

    const applied = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      command_id: cmdId,
      status: 'ok',
    });
    expect(applied.transaction?.caused_by).toBe(`command:${cmdId}`);
  });

  it('funciona dentro da transação do chamador (atômico com a outbox)', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 321);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyBridgeMoneyResult(client, { request_id: request.id, status: 'ok' });
      await client.query('ROLLBACK'); // ex.: falhou gravar o resultado em bridge_commands
    } finally {
      client.release();
    }
    expect((await getMoneyRequest(pool, { request_id: request.id }))?.status).toBe('requested');
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(0);
  });

  it('dados do pedido são imutáveis e estado final não volta', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 50);
    await expect(pool.query('UPDATE money_requests SET amount_cents = 1 WHERE id = $1', [request.id])).rejects.toThrow(
      /imutáveis/,
    );
    await applyBridgeMoneyResult(pool, { request_id: request.id, status: 'failed' });
    await expect(
      pool.query(`UPDATE money_requests SET status = 'requested', resolved_at = NULL, failure_reason = NULL WHERE id = $1`, [
        request.id,
      ]),
    ).rejects.toThrow(/já finalizado/);
    await expect(pool.query('DELETE FROM money_requests WHERE id = $1', [request.id])).rejects.toThrow(/DELETE/);
  });
});

describe('invariante global', () => {
  it('soma de todas as contas é zero ao final', async () => {
    expect(await getGlobalSum(pool)).toBe(0);
  });
});
