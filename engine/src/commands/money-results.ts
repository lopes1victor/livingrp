import type { Logger } from 'pino';
import { MONEY_COMMAND_TYPES, type CommandPayload } from '../bridge/contract.js';
import {
  applyBridgeMoneyResult,
  getMoneyRequest,
  LedgerValidationError,
  linkMoneyRequestCommand,
  MoneyRequestNotFoundError,
  MoneyResultConflictError,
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
  /**
   * Espera (s, tempo REAL) antes de cada reentrega automática, pela ordem: 1ª, 2ª, 3ª...
   * (o último valor se repete). Padrão [5, 30, 120]: dá tempo de a ponte recém-reiniciada
   * enxergar o jogador. Vai em bridge_commands.not_before.
   */
  retryBackoffS?: readonly number[];
}

/**
 * Liga o resultado dos comandos money.* ao ledger (B3), na MESMA transação que grava o
 * resultado na outbox:
 *  - resultado final → applyBridgeMoneyResult (confirma/lança, falha ou marca incerto);
 *    os finais do próprio motor (`execution_timeout`, `money_retention`) chegam como
 *    `failed` + `data.uncertain` e viram pedido `uncertain` (conciliação manual);
 *  - `retryable` (player_offline) → reenfileira um comando NOVO com o MESMO payload
 *    (mesma idempotency_key), entregável só após um backoff (not_before), e o liga ao
 *    pedido com linkMoneyRequestCommand;
 *  - reconciliação (resultado real depois de um final incerto do motor) → o pedido já está
 *    `uncertain` e só sai por conciliação manual (`resolveUncertainMoneyRequest`, admin);
 *    o resultado real fica registrado em bridge_commands.reconciliation e é logado.
 * Comando money.* sem pedido no ledger (enfileirado fora do B3) só é logado.
 */
export function registerMoneyResultHandlers(outbox: CommandOutbox, opts: MoneyResultOptions): void {
  const maxAutoRetries = opts.maxAutoRetries ?? 3;
  const backoff = opts.retryBackoffS?.length ? opts.retryBackoffS : [5, 30, 120];
  for (const type of MONEY_COMMAND_TYPES) {
    outbox.onResult(type, 'ledger', async (ctx) => handle(ctx, opts.logger, maxAutoRetries, backoff));
  }
}

async function handle(
  ctx: CommandResultContext,
  logger: MoneyResultOptions['logger'],
  maxAutoRetries: number,
  backoff: readonly number[],
) {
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
    // Resultado que o ledger recusa (comando de outro pedido, conflito com o já gravado):
    // relança para o runHandlers da outbox gravar o alerta em bridge_commands.handler_error
    // (no banco, indexado); o resultado da ponte continua gravado e o pedido não muda.
    if (err instanceof LedgerValidationError || err instanceof MoneyResultConflictError) {
      logger.error(
        { err, command_id: ctx.command.id, idempotency_key: key, result: ctx.result },
        'ALERTA dinheiro: resultado recusado pelo ledger; conciliar manualmente',
      );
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
  const delayS = backoff[Math.min(applied.request.retry_count, backoff.length) - 1] ?? backoff[backoff.length - 1]!;
  // Mesmo payload (mesma idempotency_key): a ponte não cobra duas vezes. O INSERT fica no
  // fim da transação do resultado (depois de applyBridgeMoneyResult).
  const next = await enqueueCommand(ctx.client, {
    type: ctx.command.type as (typeof MONEY_COMMAND_TYPES)[number],
    payload,
    causedBy: `command:${ctx.command.id}`,
    notBefore: new Date(Date.now() + delayS * 1000),
  });
  await linkMoneyRequestCommand(ctx.client, applied.request.id, next.id);
  logger.info(
    { money_request_id: applied.request.id, command_id: next.id, delay_s: delayS },
    'dinheiro: reenfileirado após player_offline (com espera)',
  );
}
