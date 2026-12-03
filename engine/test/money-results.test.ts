import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerMoneyResultHandlers } from '../src/commands/money-results.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import {
  ensureCitizenAccount,
  getMoneyRequest,
  linkMoneyRequestCommand,
  requestChargePlayer,
} from '../src/domain/ledger/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
const VT = new Date('2030-01-01T12:00:00Z');
let db: TestDatabase;
let notifier: PgCommandNotifier;
let outbox: CommandOutbox;
let accountId: string;

beforeAll(async () => {
  db = await createTestDatabase('money_results');
  await runMigrations(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0, execTimeoutsS: { 'money.charge_player': 0.1 } });
  registerMoneyResultHandlers(outbox, { logger, maxAutoRetries: 2 });
  const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name) VALUES ('npc', 'Carlos') RETURNING id`);
  accountId = (await ensureCitizenAccount(db.pool, rows[0]!.id)).id;
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

/** Como o domínio deve fazer: pedido + comando + ligação numa transação (comando por último). */
async function newCharge() {
  return withTransaction(db.pool, async (client) => {
    const { request, command } = await requestChargePlayer(client, {
      idempotency_key: `corrida:${randomUUID()}`,
      citizenid: 'ABC123',
      account: { account_id: accountId },
      amount_cents: 2500 * 100,
      reason: 'Corrida',
      caused_by: `task:${randomUUID()}`,
      virtual_time: VT,
    });
    const cmd = await enqueueCommand(client, { ...command, causedBy: `money_request:${request.id}` });
    await linkMoneyRequestCommand(client, request.id, cmd.id);
    return { requestId: request.id, commandId: cmd.id, key: command.payload.idempotency_key };
  });
}

describe('resultado de money.* → ledger', () => {
  it('ok confirma o pedido e lança a liquidação', async () => {
    const c = await newCharge();
    expect(await outbox.report(c.commandId, { status: 'ok', data: { charged: true } })).toMatchObject({ outcome: 'recorded' });
    const r = await getMoneyRequest(db.pool, { request_id: c.requestId });
    expect(r?.status).toBe('confirmed');
    expect(r?.ledger_transaction_id).not.toBeNull();
  });

  it('rejected/player_offline reenfileira com a MESMA idempotency_key e liga o novo comando', async () => {
    const c = await newCharge();
    await outbox.report(c.commandId, { status: 'rejected', detail: 'player_offline' });
    const r = await getMoneyRequest(db.pool, { request_id: c.requestId });
    expect(r?.status).toBe('requested');
    expect(r?.retry_count).toBe(1);
    expect(r?.command_id).not.toBeNull();
    expect(r?.command_id).not.toBe(c.commandId);
    const { rows } = await db.pool.query('SELECT status, payload, caused_by FROM bridge_commands WHERE id = $1', [r!.command_id]);
    expect(rows[0]).toMatchObject({ status: 'pending', caused_by: `command:${c.commandId}` });
    expect(rows[0].payload.idempotency_key).toBe(c.key);
    // o novo comando confirma normalmente
    await outbox.report(r!.command_id!, { status: 'ok', data: { charged: true } });
    expect((await getMoneyRequest(db.pool, { request_id: c.requestId }))?.status).toBe('confirmed');
  });

  it('para de reenfileirar após o limite', async () => {
    const c = await newCharge();
    let cmd = c.commandId;
    for (let i = 0; i < 3; i++) {
      await outbox.report(cmd, { status: 'rejected', detail: 'player_offline' });
      const r = await getMoneyRequest(db.pool, { request_id: c.requestId });
      if (!r?.command_id) break;
      cmd = r.command_id;
    }
    const r = await getMoneyRequest(db.pool, { request_id: c.requestId });
    expect(r?.retry_count).toBe(3);
    expect(r?.command_id).toBeNull();
    expect(r?.status).toBe('requested');
  });

  it('execution_timeout do motor deixa o pedido uncertain; resultado tardio vira reconciliação sem mudar o pedido', async () => {
    const c = await newCharge();
    await outbox.pending(0n); // entregue
    await new Promise((r) => setTimeout(r, 300));
    expect(await outbox.expireOverdue()).toContain(c.commandId);
    const r = await getMoneyRequest(db.pool, { request_id: c.requestId });
    expect(r?.status).toBe('uncertain');
    expect(await outbox.report(c.commandId, { status: 'ok', data: { charged: true } })).toEqual({
      outcome: 'reconciled',
      status: 'ok',
    });
    expect((await getMoneyRequest(db.pool, { request_id: c.requestId }))?.status).toBe('uncertain');
  });

  it('failed com data.uncertain da ponte deixa o pedido uncertain', async () => {
    const c = await newCharge();
    await outbox.report(c.commandId, { status: 'failed', detail: 'crash', data: { charged: false, uncertain: true } });
    expect((await getMoneyRequest(db.pool, { request_id: c.requestId }))?.status).toBe('uncertain');
  });

  it('comando money.* sem pedido no ledger só registra o resultado', async () => {
    const cmd = await outbox.enqueue({
      type: 'money.pay_player',
      payload: { citizenid: 'X', account: 'bank', amount_cents: 100, reason: 'avulso', idempotency_key: `avulso-${randomUUID()}` },
      causedBy: 'test:avulso',
    });
    expect(await outbox.report(cmd.id, { status: 'ok', data: { paid: true } })).toMatchObject({ outcome: 'recorded' });
  });
});
