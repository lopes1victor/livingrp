import type { Logger } from 'pino';
import { MONEY_COMMAND_TYPES, type CommandPayload } from '../bridge/contract.js';
import {
  applyBridgeMoneyResult,
  getMoneyRequest,
  linkMoneyRequestCommand,
  MoneyRequestNotFoundError,
} from '../domain/ledger/index.js';
import { enqueueCommand, type CommandOutbox, type CommandResultContext } from './outbox.js';

export interface MoneyResultOptions {
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /**
   * Máximo de reentregas automáticas de um pedido após `rejected`/`player_offline`
   * (padrão 3). Passou disso, o pedido fica `requested` sem comando ligado e o domínio
   * (C5) decide quando tentar de novo.
   */
  maxAutoRetries?: number;
}

/**
 * Liga o resultado dos comandos money.* ao ledger (B3), na MESMA transação que grava o
 * resultado na outbox:
 *  - resultado final → applyBridgeMoneyResult (confirma/lança, falha ou marca incerto);
 *    os finais do próprio motor (`execution_timeout`, `money_retention`) chegam como
 *    `failed` + `data.uncertain` e viram pedido `uncertain` (conciliação manual);
 *  - `retryable` (player_offline) → reenfileira um comando NOVO com o MESMO payload
 *    (mesma idempotency_key) e o liga ao pedido com linkMoneyRequestCommand;
 *  - reconciliação (resultado real depois de um final incerto do motor) → o pedido já está
 *    `uncertain` e só sai por conciliação manual (`resolveUncertainMoneyRequest`, admin);
 *    o resultado real fica registrado em bridge_commands.reconciliation e é logado.
 * Comando money.* sem pedido no ledger (enfileirado fora do B3) só é logado.
 */
export function registerMoneyResultHandlers(outbox: CommandOutbox, opts: MoneyResultOptions): void {
  const maxAutoRetries = opts.maxAutoRetries ?? 3;
  for (const type of MONEY_COMMAND_TYPES) {
    outbox.onResult(type, 'ledger', async (ctx) => handle(ctx, opts.logger, maxAutoRetries));
  }
}

async function handle(ctx: CommandResultContext, logger: MoneyResultOptions['logger'], maxAutoRetries: number) {
  const payload = ctx.command.payload as CommandPayload<'money.charge_player'>;
  const key = payload.idempotency_key;
  if (ctx.reconciliation) {
    const request = await getMoneyRequest(ctx.client, { idempotency_key: key });
    logger.warn(
      { command_id: ctx.command.id, money_request_id: request?.id, request_status: request?.status, result: ctx.result },
      'dinheiro: resultado real chegou após final incerto; resolver com resolveUncertainMoneyRequest',
    );
    return;
  }
  let applied;
  try {
    applied = await applyBridgeMoneyResult(ctx.client, {
      idempotency_key: key,
      command_id: ctx.command.id,
      status: ctx.result.status,
      ...(ctx.result.detail ? { detail: ctx.result.detail } : {}),
      data: ctx.result.data,
    });
  } catch (err) {
    if (err instanceof MoneyRequestNotFoundError) {
      logger.warn({ command_id: ctx.command.id, idempotency_key: key }, 'dinheiro: comando sem pedido no ledger');
      return;
    }
    throw err;
  }
  if (applied.outcome !== 'retryable') return;
  if (applied.request.retry_count > maxAutoRetries) {
    logger.warn(
      { money_request_id: applied.request.id, retry_count: applied.request.retry_count },
      'dinheiro: limite de reentregas automáticas; pedido fica requested sem comando',
    );
    return;
  }
  // Mesmo payload (mesma idempotency_key): a ponte não cobra duas vezes. O INSERT fica no
  // fim da transação do resultado (depois de applyBridgeMoneyResult).
  const next = await enqueueCommand(ctx.client, {
    type: ctx.command.type as (typeof MONEY_COMMAND_TYPES)[number],
    payload,
    causedBy: `command:${ctx.command.id}`,
  });
  await linkMoneyRequestCommand(ctx.client, applied.request.id, next.id);
  logger.info({ money_request_id: applied.request.id, command_id: next.id }, 'dinheiro: reenfileirado após player_offline');
}
