/**
 * Regras puras (sem banco) da conciliação com o Qbox. Testáveis isoladamente e
 * reutilizáveis pelo B1 (outbox) e pelo C5 (salário/contratação).
 */
import type { LedgerEntry } from './ledger.js';
import type { MoneyRequestKind } from './schemas.js';

export type MoneyRequestStatus = 'requested' | 'confirmed' | 'failed';

export interface MoneyRequest {
  id: string;
  kind: MoneyRequestKind;
  idempotency_key: string;
  citizenid: string;
  qbox_account: 'bank';
  account_id: string;
  amount_cents: number;
  reason: string;
  status: MoneyRequestStatus;
  command_id: string | null;
  ledger_transaction_id: string | null;
  failure_reason: string | null;
  caused_by: string;
  virtual_time: Date;
  created_at: Date;
  resolved_at: Date | null;
}

export type MoneyCommandType = 'money.charge_player' | 'money.pay_player';

export interface MoneyCommand {
  type: MoneyCommandType;
  payload: {
    citizenid: string;
    account: 'bank';
    amount_cents: number;
    reason: string;
    idempotency_key: string;
  };
}

/** Comando do contrato (CONTRACT.md §2) que leva o pedido à ponte. O B1 o enfileira. */
export function buildMoneyCommand(request: Pick<MoneyRequest, 'kind' | 'citizenid' | 'qbox_account' | 'amount_cents' | 'reason' | 'idempotency_key'>): MoneyCommand {
  return {
    type: request.kind === 'charge_player' ? 'money.charge_player' : 'money.pay_player',
    payload: {
      citizenid: request.citizenid,
      account: request.qbox_account,
      amount_cents: request.amount_cents,
      reason: request.reason,
      idempotency_key: request.idempotency_key,
    },
  };
}

/**
 * Lançamentos da liquidação de um pedido confirmado:
 * - charge_player: jogador pagou o NPC → sai de ext:qbox, entra na conta do NPC;
 * - pay_player: NPC pagou o jogador → sai da conta do NPC, entra em ext:qbox.
 */
export function settlementEntries(
  request: Pick<MoneyRequest, 'kind' | 'account_id' | 'amount_cents'>,
  qboxAccountId: string,
): LedgerEntry[] {
  const sign = request.kind === 'charge_player' ? 1 : -1;
  return [
    { account_id: request.account_id, amount_cents: sign * request.amount_cents },
    { account_id: qboxAccountId, amount_cents: -sign * request.amount_cents },
  ];
}

/** Chave de idempotência do lançamento de liquidação (uma por pedido). */
export function settlementIdempotencyKey(requestId: string): string {
  return `money_request:${requestId}`;
}

export type NormalizedOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Normaliza o resultado da ponte. `ok` só conta como efetivado se a ponte não
 * disser explicitamente o contrário em data.charged/data.paid (CONTRACT.md §2).
 */
export function normalizeBridgeOutcome(
  kind: MoneyRequestKind,
  result: { status: 'ok' | 'failed' | 'rejected'; detail?: string | undefined; data?: Record<string, unknown> | undefined },
): NormalizedOutcome {
  if (result.status !== 'ok') {
    return { ok: false, reason: `${result.status}: ${result.detail?.trim() || 'sem detalhe'}` };
  }
  const flag = kind === 'charge_player' ? result.data?.charged : result.data?.paid;
  if (flag === false) {
    return { ok: false, reason: `ok sem efeito: ${kind === 'charge_player' ? 'charged' : 'paid'}=false` };
  }
  return { ok: true };
}

export type MoneyResultDecision = 'confirm' | 'fail' | 'duplicate' | 'conflict';

/**
 * Máquina de estados do pedido:
 *   requested + ok    → confirm (único caminho que lança no ledger)
 *   requested + falha → fail (nada é lançado)
 *   final + mesmo resultado → duplicate (no-op)
 *   final + resultado diferente → conflict (409 no contrato)
 */
export function decideMoneyResult(current: MoneyRequestStatus, outcome: NormalizedOutcome): MoneyResultDecision {
  if (current === 'requested') return outcome.ok ? 'confirm' : 'fail';
  if (current === 'confirmed') return outcome.ok ? 'duplicate' : 'conflict';
  return outcome.ok ? 'conflict' : 'duplicate';
}
