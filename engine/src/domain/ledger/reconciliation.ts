/**
 * Regras puras (sem banco) da conciliação com o Qbox. Testáveis isoladamente e
 * reutilizáveis pelo B1 (outbox) e pelo C5 (salário/contratação).
 */
import type { LedgerEntry } from './ledger.js';
import { SETTLEMENT_KEY_PREFIX, type MoneyRequestKind } from './schemas.js';

/**
 * requested → (ok) confirmed | (failed/rejected) failed | (uncertain) uncertain
 *           | (retryable) requested, com o comando desligado para reenfileirar.
 * uncertain → confirmed | failed  só por conciliação manual (admin:...).
 */
export type MoneyRequestStatus = 'requested' | 'uncertain' | 'confirmed' | 'failed';

export type BridgeStatus = 'ok' | 'failed' | 'rejected';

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
  retry_count: number;
  bridge_status: BridgeStatus | null;
  bridge_data: Record<string, unknown> | null;
  ledger_transaction_id: string | null;
  failure_reason: string | null;
  uncertain_at: Date | null;
  resolution_caused_by: string | null;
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
export function buildMoneyCommand(
  request: Pick<MoneyRequest, 'kind' | 'citizenid' | 'qbox_account' | 'amount_cents' | 'reason' | 'idempotency_key'>,
): MoneyCommand {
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

/** Chave de idempotência do lançamento de liquidação (uma por pedido; reservada). */
export function settlementIdempotencyKey(requestId: string): string {
  return `${SETTLEMENT_KEY_PREFIX}${requestId}`;
}

/**
 * Mesmas classes de `classifyResult` da outbox (B1, PR #10), com um endurecimento:
 * `ok` cujo data diz explicitamente charged/paid=false conta como `failed`.
 */
export type MoneyResultClass = 'ok' | 'failed' | 'uncertain' | 'retryable' | 'rejected';

export interface BridgeResult {
  status: BridgeStatus;
  detail?: string | undefined;
  data?: Record<string, unknown> | undefined;
}

export function classifyMoneyResult(kind: MoneyRequestKind, result: BridgeResult): MoneyResultClass {
  if (result.status === 'ok') {
    const flag = kind === 'charge_player' ? result.data?.charged : result.data?.paid;
    return flag === false ? 'failed' : 'ok';
  }
  if (result.status === 'failed') return result.data?.uncertain === true ? 'uncertain' : 'failed';
  return result.detail === 'player_offline' ? 'retryable' : 'rejected';
}

/** Texto curto gravado em failure_reason. */
export function describeBridgeResult(result: BridgeResult): string {
  return `${result.status}: ${result.detail?.trim() || 'sem detalhe'}`;
}

/** JSON canônico (chaves ordenadas) para comparar `data` sem depender da ordem. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** CONTRACT.md §2: "mesmo resultado" compara só status e data (detail fica de fora). */
export function sameBridgeResult(
  stored: { bridge_status: BridgeStatus | null; bridge_data: Record<string, unknown> | null },
  incoming: BridgeResult,
): boolean {
  return (
    stored.bridge_status === incoming.status &&
    canonicalJson(stored.bridge_data ?? {}) === canonicalJson(incoming.data ?? {})
  );
}

export type MoneyResultDecision = 'confirm' | 'fail' | 'mark_uncertain' | 'retry' | 'duplicate' | 'conflict';

/**
 * Decisão sobre um resultado da ponte:
 *   requested + ok              → confirm (lança a liquidação)
 *   requested + failed/rejected → fail (nada lançado; a chave fica consumida no motor)
 *   requested + uncertain       → mark_uncertain (mantém reserva; conciliação manual)
 *   requested + retryable       → retry (rejected player_offline: reenfileirar com a MESMA chave)
 *   uncertain/confirmed/failed + mesmo status+data já gravado → duplicate
 *   uncertain/confirmed/failed + outro resultado              → conflict (409)
 */
export function decideMoneyResult(
  current: Pick<MoneyRequest, 'status' | 'bridge_status' | 'bridge_data'>,
  incoming: BridgeResult,
  cls: MoneyResultClass,
): MoneyResultDecision {
  if (current.status === 'requested') {
    switch (cls) {
      case 'ok':
        return 'confirm';
      case 'uncertain':
        return 'mark_uncertain';
      case 'retryable':
        return 'retry';
      default:
        return 'fail';
    }
  }
  if (current.bridge_status !== null && sameBridgeResult(current, incoming)) return 'duplicate';
  return 'conflict';
}
