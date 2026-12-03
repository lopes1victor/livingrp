import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, type Pool } from '../src/db.js';
import {
  applyBridgeMoneyResult,
  buildMoneyCommand,
  cancelMoneyRequest,
  classifyMoneyResult,
  decideMoneyResult,
  ensureCitizenAccount,
  getBalance,
  getGlobalSum,
  getMoneyRequest,
  IdempotencyConflictError,
  InsufficientFundsError,
  issueFromWorld,
  LedgerValidationError,
  linkMoneyRequestCommand,
  MoneyRequestNotFoundError,
  MoneyResultConflictError,
  postTransaction,
  requestChargePlayer,
  requestPayPlayer,
  resolveUncertainMoneyRequest,
  sameBridgeResult,
  settlementEntries,
  SYSTEM_ACCOUNTS,
  type Account,
} from '../src/domain/ledger/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

let db: TestDatabase;
let pool: Pool;
let wide: Pool;

const VT = new Date('2026-12-03T12:00:00Z');
const CITIZENID = 'ABC12345';
const UNCERTAIN = { status: 'failed', detail: 'adapter_error', data: { charged: false, uncertain: true } } as const;

beforeAll(async () => {
  db = await createTestDatabase('reconc');
  pool = db.pool;
  await runMigrations(pool);
  wide = createPool(db.url, 10); // concorrência real com até 10 conexões; mais só pesa no Postgres compartilhado
});

afterAll(async () => {
  await wide?.end();
  await db?.drop();
});

async function newNpcAccount(): Promise<Account> {
  return ensureCitizenAccount(pool, await insertNpc(pool, { first_name: 'Carlos' }));
}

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

function balance(ref: { account_id: string } | { account_code: string }) {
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

async function fakeCommand(payload: object): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('money.charge_player', $1, 'test:cmd') RETURNING id`,
    [payload],
  );
  return rows[0]!.id;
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

  it('classifica como a outbox (ok/failed/uncertain/retryable/rejected)', () => {
    expect(classifyMoneyResult('charge_player', { status: 'ok', data: { charged: true } })).toBe('ok');
    expect(classifyMoneyResult('charge_player', { status: 'ok', data: { charged: false } })).toBe('failed');
    expect(classifyMoneyResult('pay_player', { status: 'failed', data: { paid: false } })).toBe('failed');
    expect(classifyMoneyResult('pay_player', { status: 'failed', data: { paid: false, uncertain: true } })).toBe('uncertain');
    expect(classifyMoneyResult('pay_player', { status: 'rejected', detail: 'player_offline' })).toBe('retryable');
    expect(classifyMoneyResult('pay_player', { status: 'rejected', detail: 'invalid_payload' })).toBe('rejected');
  });

  it('decide transição; 409 compara status+data e ignora detail', () => {
    const requested = { status: 'requested', bridge_status: null, bridge_data: null } as const;
    expect(decideMoneyResult(requested, { status: 'ok' }, 'ok')).toBe('confirm');
    expect(decideMoneyResult(requested, { status: 'failed' }, 'failed')).toBe('fail');
    expect(decideMoneyResult(requested, UNCERTAIN, 'uncertain')).toBe('mark_uncertain');
    expect(decideMoneyResult(requested, { status: 'rejected', detail: 'player_offline' }, 'retryable')).toBe('retry');

    const confirmed = { status: 'confirmed', bridge_status: 'ok', bridge_data: { charged: true } } as const;
    expect(decideMoneyResult(confirmed, { status: 'ok', detail: 'outro', data: { charged: true } }, 'ok')).toBe(
      'duplicate',
    );
    expect(decideMoneyResult(confirmed, { status: 'ok', data: { charged: true, x: 1 } }, 'ok')).toBe('conflict');
    const failed = { status: 'failed', bridge_status: 'failed', bridge_data: {} } as const;
    expect(decideMoneyResult(failed, { status: 'rejected' }, 'rejected')).toBe('conflict');
    expect(sameBridgeResult({ bridge_status: 'ok', bridge_data: { a: 1, b: 2 } }, { status: 'ok', data: { b: 2, a: 1 } })).toBe(
      true,
    );
  });
});

describe('validação do comando (CONTRACT.md)', () => {
  it('amount_cents múltiplo de 100 e idempotency_key [A-Za-z0-9-_:.]{1,128}', async () => {
    const npc = await newNpcAccount();
    await expect(charge(npc.id, 150)).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(charge(npc.id, 100, 'tem espaço')).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(charge(npc.id, 100, 'barra/proibida')).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(charge(npc.id, 100, 'k'.repeat(129))).rejects.toBeInstanceOf(LedgerValidationError);
    expect((await charge(npc.id, 100, `${'k'.repeat(100)}-_:.Z9`)).created).toBe(true);
    // O banco também recusa (defesa para escrita direta).
    await expect(
      pool.query(
        `INSERT INTO money_requests (kind, idempotency_key, citizenid, account_id, amount_cents, reason, caused_by, virtual_time)
         VALUES ('charge_player', 'ok-key', 'X', $1, 150, 'r', 'test:x', now())`,
        [npc.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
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
    expect(command.type).toBe('money.charge_player');
    expect(command.payload).toMatchObject({ amount_cents: 4_500, idempotency_key: request.idempotency_key });
    expect(await countTransactions()).toBe(txBefore);

    const applied = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      status: 'ok',
      data: { charged: true },
    });
    expect(applied).toMatchObject({ outcome: 'confirmed', resultClass: 'ok' });
    expect(applied.request).toMatchObject({ status: 'confirmed', ledger_transaction_id: applied.transaction!.id });
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(4_500);
    expect((await balance({ account_code: SYSTEM_ACCOUNTS.QBOX })).balance_cents).toBe(qboxBefore - 4_500);

    const again = await applyBridgeMoneyResult(pool, {
      request_id: request.id,
      status: 'ok',
      detail: 'reenvio',
      data: { charged: true },
    });
    expect(again.outcome).toBe('duplicate');
    expect(again.transaction?.id).toBe(applied.transaction!.id);
    await expect(
      applyBridgeMoneyResult(pool, { request_id: request.id, status: 'ok', data: { charged: true, extra: 1 } }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);
    expect(await countTransactions()).toBe(txBefore + 1);
  });

  it('confirmações duplicadas em paralelo lançam exatamente uma vez', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 1_200);
    const txBefore = await countTransactions();
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        applyBridgeMoneyResult(wide, { idempotency_key: request.idempotency_key, status: 'ok', data: { charged: true } }),
      ),
    );
    expect(results.filter((r) => r.outcome === 'confirmed')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'duplicate')).toHaveLength(11);
    expect(await countTransactions()).toBe(txBefore + 1);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(1_200);
  });

  it('falha não lança nada; status ou data diferente depois é conflito (409)', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 800);
    const txBefore = await countTransactions();

    const failed = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      status: 'failed',
      detail: 'insufficient_funds',
      data: { charged: false },
    });
    expect(failed.outcome).toBe('failed');
    expect(failed.request).toMatchObject({ status: 'failed', ledger_transaction_id: null, bridge_status: 'failed' });
    expect(failed.request.failure_reason).toMatch(/insufficient_funds/);

    const dup = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      status: 'failed',
      data: { charged: false },
    });
    expect(dup.outcome).toBe('duplicate');
    await expect(
      applyBridgeMoneyResult(pool, { idempotency_key: request.idempotency_key, status: 'rejected', data: { charged: false } }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);
    await expect(
      applyBridgeMoneyResult(pool, { idempotency_key: request.idempotency_key, status: 'ok' }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);
    expect(await countTransactions()).toBe(txBefore);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(0);
  });

  it('rejected (exceto player_offline) e ok com charged=false são falha sem lançamento', async () => {
    const npc = await newNpcAccount();
    const r1 = await charge(npc.id, 100);
    const r2 = await charge(npc.id, 100);
    const txBefore = await countTransactions();
    expect(
      (await applyBridgeMoneyResult(pool, { request_id: r1.request.id, status: 'rejected', detail: 'invalid_payload' }))
        .outcome,
    ).toBe('failed');
    expect(
      (await applyBridgeMoneyResult(pool, { request_id: r2.request.id, status: 'ok', data: { charged: false } })).request
        .status,
    ).toBe('failed');
    expect(await countTransactions()).toBe(txBefore);
  });

  it('player_offline é retryable: continua requested com a mesma chave e aceita novo comando', async () => {
    const npc = await newNpcAccount();
    const { request, command } = await charge(npc.id, 300);
    const cmd1 = await fakeCommand(command.payload);
    await linkMoneyRequestCommand(pool, request.id, cmd1);

    const r = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      command_id: cmd1,
      status: 'rejected',
      detail: 'player_offline',
    });
    expect(r).toMatchObject({ outcome: 'retryable', resultClass: 'retryable' });
    expect(r.request).toMatchObject({ status: 'requested', command_id: null, retry_count: 1 });

    const cmd2 = await fakeCommand(command.payload);
    expect((await linkMoneyRequestCommand(pool, request.id, cmd2)).command_id).toBe(cmd2);
    const ok = await applyBridgeMoneyResult(pool, {
      idempotency_key: request.idempotency_key,
      command_id: cmd2,
      status: 'ok',
      data: { charged: true },
    });
    expect(ok.outcome).toBe('confirmed');
    expect(ok.transaction?.caused_by).toBe(`command:${cmd2}`);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(300);
  });

  it('failed+uncertain: não final, registra o flag, nada lançado; conciliação manual confirma', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 2_000);
    const txBefore = await countTransactions();

    const u = await applyBridgeMoneyResult(pool, { request_id: request.id, ...UNCERTAIN });
    expect(u).toMatchObject({ outcome: 'uncertain', resultClass: 'uncertain', transaction: null });
    expect(u.request).toMatchObject({ status: 'uncertain', bridge_status: 'failed', resolved_at: null });
    expect(u.request.bridge_data).toEqual(UNCERTAIN.data);
    expect(u.request.uncertain_at).toBeInstanceOf(Date);
    expect(await countTransactions()).toBe(txBefore);

    // Reenvio do mesmo resultado = duplicate; qualquer outro resultado da ponte = 409.
    expect((await applyBridgeMoneyResult(pool, { request_id: request.id, ...UNCERTAIN })).outcome).toBe('duplicate');
    await expect(
      applyBridgeMoneyResult(pool, { request_id: request.id, status: 'ok', data: { charged: true } }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);

    // Conciliação manual exige admin:.
    await expect(
      resolveUncertainMoneyRequest(pool, {
        request_id: request.id,
        resolution: 'confirmed',
        caused_by: 'task:auto',
        note: 'x',
        virtual_time: VT,
      }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    const resolved = await resolveUncertainMoneyRequest(pool, {
      request_id: request.id,
      resolution: 'confirmed',
      caused_by: 'admin:sistemas',
      note: 'conferido no Renewed-Banking: debitado',
      virtual_time: VT,
    });
    expect(resolved.changed).toBe(true);
    expect(resolved.request).toMatchObject({ status: 'confirmed', resolution_caused_by: 'admin:sistemas' });
    expect(resolved.transaction?.caused_by).toBe('admin:sistemas');
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(2_000);

    const again = await resolveUncertainMoneyRequest(pool, {
      request_id: request.id,
      resolution: 'confirmed',
      caused_by: 'admin:sistemas',
      note: 'repetido',
      virtual_time: VT,
    });
    expect(again.changed).toBe(false);
    await expect(
      resolveUncertainMoneyRequest(pool, {
        request_id: request.id,
        resolution: 'failed',
        caused_by: 'admin:sistemas',
        note: 'mudei de ideia',
        virtual_time: VT,
      }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);
    expect(await countTransactions()).toBe(txBefore + 1);
  });

  it('pedido é idempotente por chave; conteúdo diferente é erro', async () => {
    const npc = await newNpcAccount();
    const key = `charge-${randomUUID()}`;
    const input = {
      idempotency_key: key,
      citizenid: CITIZENID,
      account: { account_id: npc.id },
      amount_cents: 900,
      reason: 'Corrida',
      caused_by: 'task:1',
      virtual_time: VT,
    };
    const first = await requestChargePlayer(pool, input);
    expect(await requestChargePlayer(pool, input)).toMatchObject({ created: false, request: { id: first.request.id } });
    await expect(requestChargePlayer(pool, { ...input, amount_cents: 1_000 })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    await expect(requestPayPlayer(pool, input)).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('pedido só com conta de cidadão/residência/empresa; pedido inexistente', async () => {
    await expect(
      requestChargePlayer(pool, {
        idempotency_key: randomUUID(),
        citizenid: CITIZENID,
        account: { account_code: SYSTEM_ACCOUNTS.WORLD },
        amount_cents: 100,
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
  it('reserva o valor; ok debita o NPC; falha libera a reserva sem lançar', async () => {
    const npc = await newNpcAccount();
    await fund(npc.id, 1_000);

    const paid = await pay(pool, npc.id, 1_000); // exatamente o saldo
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 1_000, available_cents: 0 });
    await expect(pay(pool, npc.id, 100)).rejects.toBeInstanceOf(InsufficientFundsError);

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

  it('uncertain mantém a reserva (NPC não gasta); conciliação manual failed libera', async () => {
    const npc = await newNpcAccount();
    const other = await newNpcAccount();
    await fund(npc.id, 1_000);
    const { request } = await pay(pool, npc.id, 1_000);
    await applyBridgeMoneyResult(pool, {
      request_id: request.id,
      status: 'failed',
      detail: 'adapter_error',
      data: { paid: false, uncertain: true },
    });
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 1_000, available_cents: 0 });
    await expect(
      postTransaction(pool, {
        idempotency_key: randomUUID(),
        description: 'gasto',
        caused_by: 'test:gasto',
        virtual_time: VT,
        entries: [
          { account_id: npc.id, amount_cents: -1_000 },
          { account_id: other.id, amount_cents: 1_000 },
        ],
      }),
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    const resolved = await resolveUncertainMoneyRequest(pool, {
      request_id: request.id,
      resolution: 'failed',
      caused_by: 'admin:sistemas',
      note: 'conferido: jogador não recebeu',
      virtual_time: VT,
    });
    expect(resolved.request).toMatchObject({ status: 'failed', resolution_caused_by: 'admin:sistemas' });
    expect(resolved.request.failure_reason).toMatch(/^manual:/);
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 1_000, available_cents: 1_000 });
  });

  it('uncertain de pay_player resolvido como confirmed debita usando a reserva', async () => {
    const npc = await newNpcAccount();
    await fund(npc.id, 700);
    const { request } = await pay(pool, npc.id, 700);
    await applyBridgeMoneyResult(pool, { request_id: request.id, status: 'failed', data: { paid: false, uncertain: true } });
    await resolveUncertainMoneyRequest(pool, {
      request_id: request.id,
      resolution: 'confirmed',
      caused_by: 'admin:sistemas',
      note: 'conferido: jogador recebeu',
      virtual_time: VT,
    });
    expect(await balance({ account_id: npc.id })).toMatchObject({ balance_cents: 0, available_cents: 0 });
  });

  it('cancelamento só de pedido sem comando ligado; libera a reserva', async () => {
    const npc = await newNpcAccount();
    await fund(npc.id, 600);
    const { request, command } = await pay(pool, npc.id, 600);
    const cmd = await fakeCommand(command.payload);
    await linkMoneyRequestCommand(pool, request.id, cmd);
    await expect(
      cancelMoneyRequest(pool, { request_id: request.id, caused_by: 'task:x', note: 'desisti' }),
    ).rejects.toBeInstanceOf(LedgerValidationError);

    const loose = await pay(pool, (await newNpcAccountFunded(300)).id, 300);
    const cancelled = await cancelMoneyRequest(pool, { request_id: loose.request.id, caused_by: 'task:x', note: 'desisti' });
    expect(cancelled).toMatchObject({ status: 'failed', resolution_caused_by: 'task:x' });
    expect((await balance({ account_id: loose.request.account_id })).available_cents).toBe(300);
    await expect(
      applyBridgeMoneyResult(pool, { request_id: loose.request.id, status: 'ok' }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);
  });

  it('gasto do NPC não pode consumir dinheiro reservado (concorrência real)', async () => {
    const npc = await newNpcAccount();
    const other = await newNpcAccount();
    await fund(npc.id, 1_000);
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
    expect(ops.filter((o) => o.status === 'fulfilled')).toHaveLength(10);
    for (const o of ops) if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(InsufficientFundsError);
    expect((await balance({ account_id: npc.id })).available_cents).toBe(0);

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

async function newNpcAccountFunded(cents: number): Promise<Account> {
  const acc = await newNpcAccount();
  await fund(acc.id, cents);
  return acc;
}

describe('ligação com a outbox (B1) e garantias do banco', () => {
  it('liga pedido ao comando, usa command:<id> como causa e recusa comando alheio', async () => {
    const npc = await newNpcAccount();
    const { request, command } = await charge(npc.id, 700);
    const cmdId = await fakeCommand(command.payload);
    expect((await linkMoneyRequestCommand(pool, request.id, cmdId)).command_id).toBe(cmdId);
    expect((await linkMoneyRequestCommand(pool, request.id, cmdId)).command_id).toBe(cmdId);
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
    const { request } = await charge(npc.id, 300);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyBridgeMoneyResult(client, { request_id: request.id, status: 'ok' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect((await getMoneyRequest(pool, { request_id: request.id }))?.status).toBe('requested');
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(0);
  });

  it('dados imutáveis; final não volta; uncertain só sai por admin:', async () => {
    const npc = await newNpcAccount();
    const { request } = await charge(npc.id, 100);
    await expect(pool.query('UPDATE money_requests SET amount_cents = 200 WHERE id = $1', [request.id])).rejects.toThrow(
      /imutáveis/,
    );
    await applyBridgeMoneyResult(pool, { request_id: request.id, status: 'failed' });
    await expect(
      pool.query(`UPDATE money_requests SET status = 'requested', resolved_at = NULL, failure_reason = NULL WHERE id = $1`, [
        request.id,
      ]),
    ).rejects.toThrow(/já finalizado/);
    await expect(pool.query('DELETE FROM money_requests WHERE id = $1', [request.id])).rejects.toThrow(/DELETE/);

    const { request: u } = await charge(npc.id, 100);
    await applyBridgeMoneyResult(pool, { request_id: u.id, ...UNCERTAIN });
    await expect(
      pool.query(`UPDATE money_requests SET status = 'failed', failure_reason = 'x', resolved_at = now() WHERE id = $1`, [
        u.id,
      ]),
    ).rejects.toThrow(/conciliação manual/);
  });

  it('soma de todas as contas é zero ao final', async () => {
    expect(await getGlobalSum(pool)).toBe(0);
  });
});

describe('endurecimento: nascimento do pedido e liquidação exata (SQL direto)', () => {
  it('INSERT só aceita pedido requested, sem resultado nem comando', async () => {
    const npc = await newNpcAccount();
    const insert = (extraCols: string, extraVals: string) =>
      pool.query(
        `INSERT INTO money_requests (kind, idempotency_key, citizenid, account_id, amount_cents, reason, caused_by, virtual_time${extraCols})
         VALUES ('charge_player', $1, 'X', $2, 100, 'r', 'test:x', now()${extraVals})`,
        [randomUUID(), npc.id],
      );
    await expect(insert(', status, resolved_at, failure_reason', `, 'failed', now(), 'x'`)).rejects.toThrow(/nascer em requested/);
    await expect(insert(', status, uncertain_at, bridge_status, bridge_data', `, 'uncertain', now(), 'failed', '{}'`)).rejects.toThrow(
      /nascer em requested/,
    );
    const cmd = await fakeCommand({});
    await expect(insert(', command_id', `, '${cmd}'`)).rejects.toThrow(/nascer em requested/);
    await expect(insert('', '')).resolves.toBeDefined();
  });

  async function rawSettle(requestId: string, entries: [string, number][]): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
         VALUES ($1, 'raw', 'admin:raw', now()) RETURNING id`,
        [`money_request:${requestId}`],
      );
      for (const [account, amount] of entries) {
        await client.query('INSERT INTO ledger_entries (transaction_id, account_id, amount_cents) VALUES ($1, $2, $3)', [
          rows[0]!.id,
          account,
          amount,
        ]);
      }
      await client.query(
        `UPDATE money_requests SET status = 'confirmed', ledger_transaction_id = $2, resolved_at = now() WHERE id = $1`,
        [requestId, rows[0]!.id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  it('confirmação por SQL só passa com os lançamentos exatos do pedido', async () => {
    const npc = await newNpcAccount();
    const other = await newNpcAccountFunded(10_000);
    const qbox = (await balance({ account_code: SYSTEM_ACCOUNTS.QBOX })).account_id;
    const { request } = await charge(npc.id, 500);

    await expect(rawSettle(request.id, [[npc.id, 1_000], [qbox, -1_000]])).rejects.toThrow(/liquidação exata/); // valor
    await expect(rawSettle(request.id, [[npc.id, -500], [qbox, 500]])).rejects.toThrow(/saldo insuficiente|exata/); // sinal
    await expect(rawSettle(request.id, [[other.id, 500], [qbox, -500]])).rejects.toThrow(/liquidação exata/); // conta
    await expect(rawSettle(request.id, [[npc.id, 500], [other.id, -500]])).rejects.toThrow(/liquidação exata/); // sem ext:qbox
    await expect(
      rawSettle(request.id, [
        [npc.id, 500],
        [qbox, -600],
        [other.id, 100],
      ]),
    ).rejects.toThrow(/liquidação exata/); // lançamento extra
    expect((await getMoneyRequest(pool, { request_id: request.id }))?.status).toBe('requested');

    await rawSettle(request.id, [[npc.id, 500], [qbox, -500]]); // exata: aceita
    expect((await getMoneyRequest(pool, { request_id: request.id }))?.status).toBe('confirmed');
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(500);
  });
});

describe('endurecimento: histórico de comandos', () => {
  it('resultado de comando desligado não altera o pedido: idêntico → duplicate, diferente → 409', async () => {
    const npc = await newNpcAccount();
    const { request, command } = await charge(npc.id, 400);
    const cmd1 = await fakeCommand(command.payload);
    await linkMoneyRequestCommand(pool, request.id, cmd1);
    const offline = { status: 'rejected', detail: 'player_offline', data: {} } as const;
    expect((await applyBridgeMoneyResult(pool, { request_id: request.id, command_id: cmd1, ...offline })).outcome).toBe(
      'retryable',
    );

    // Relatório repetido do comando antigo (sem comando novo ainda): idempotente, sem novo retry.
    const dup = await applyBridgeMoneyResult(pool, { request_id: request.id, command_id: cmd1, ...offline, detail: 'player_offline' });
    expect(dup).toMatchObject({ outcome: 'duplicate', resultClass: 'retryable' });
    expect(dup.request).toMatchObject({ status: 'requested', retry_count: 1, command_id: null });

    // Comando antigo não pode ser religado; o novo sim.
    await expect(linkMoneyRequestCommand(pool, request.id, cmd1)).rejects.toThrow(/desligado/);
    const cmd2 = await fakeCommand(command.payload);
    await linkMoneyRequestCommand(pool, request.id, cmd2);

    // Comando antigo dizendo ok: conflito, e o pedido não muda.
    await expect(
      applyBridgeMoneyResult(pool, { request_id: request.id, command_id: cmd1, status: 'ok', data: { charged: true } }),
    ).rejects.toBeInstanceOf(MoneyResultConflictError);
    expect(await getMoneyRequest(pool, { request_id: request.id })).toMatchObject({
      status: 'requested',
      command_id: cmd2,
      retry_count: 1,
    });

    const ok = await applyBridgeMoneyResult(pool, {
      request_id: request.id,
      command_id: cmd2,
      status: 'ok',
      data: { charged: true },
    });
    expect(ok.outcome).toBe('confirmed');
    // Depois de confirmado, o relatório atrasado do comando antigo continua idempotente.
    expect((await applyBridgeMoneyResult(pool, { request_id: request.id, command_id: cmd1, ...offline })).outcome).toBe(
      'duplicate',
    );
    expect((await getMoneyRequest(pool, { request_id: request.id }))?.status).toBe('confirmed');

    const { rows } = await pool.query(
      `SELECT command_id, result_class, unlinked_at IS NOT NULL AS unlinked
         FROM money_request_commands WHERE request_id = $1 ORDER BY linked_at`,
      [request.id],
    );
    expect(rows).toEqual([
      { command_id: cmd1, result_class: 'retryable', unlinked: true },
      { command_id: cmd2, result_class: 'ok', unlinked: false },
    ]);
    expect((await balance({ account_id: npc.id })).balance_cents).toBe(400);
  });

  it('comando de outro pedido é recusado; histórico é imutável', async () => {
    const npc = await newNpcAccount();
    const a = await charge(npc.id, 100);
    const b = await charge(npc.id, 100);
    const cmd = await fakeCommand(a.command.payload);
    await linkMoneyRequestCommand(pool, a.request.id, cmd);
    await expect(linkMoneyRequestCommand(pool, b.request.id, cmd)).rejects.toBeInstanceOf(LedgerValidationError);
    await expect(
      applyBridgeMoneyResult(pool, { request_id: b.request.id, command_id: cmd, status: 'ok' }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    await applyBridgeMoneyResult(pool, { request_id: a.request.id, command_id: cmd, status: 'failed', data: { charged: false } });
    await expect(
      pool.query(`UPDATE money_request_commands SET result_status = 'ok' WHERE command_id = $1`, [cmd]),
    ).rejects.toThrow(/imutável/);
    await expect(pool.query('DELETE FROM money_request_commands WHERE command_id = $1', [cmd])).rejects.toThrow(/DELETE/);
  });
});
