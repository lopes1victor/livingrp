/** Códigos estáveis dos erros do ledger (úteis para mapear em HTTP/logs). */
export type LedgerErrorCode =
  | 'validation'
  | 'account_not_found'
  | 'currency_mismatch'
  | 'insufficient_funds'
  | 'idempotency_conflict'
  | 'money_request_not_found'
  | 'money_request_invalid_account'
  | 'money_result_conflict';

export class LedgerError extends Error {
  override readonly name: string = 'LedgerError';
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export class LedgerValidationError extends LedgerError {
  override readonly name = 'LedgerValidationError';
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('validation', message, details);
  }
}

export class AccountNotFoundError extends LedgerError {
  override readonly name = 'AccountNotFoundError';
  constructor(ref: string) {
    super('account_not_found', `ledger: conta não encontrada: ${ref}`, { ref });
  }
}

export class InsufficientFundsError extends LedgerError {
  override readonly name = 'InsufficientFundsError';
  constructor(accountId: string, availableCents: number, requiredCents: number) {
    super(
      'insufficient_funds',
      `ledger: saldo insuficiente na conta ${accountId} (disponível ${availableCents}, necessário ${requiredCents})`,
      { accountId, availableCents, requiredCents },
    );
  }
}

/** Mesma idempotency_key reenviada com conteúdo diferente do já registrado. */
export class IdempotencyConflictError extends LedgerError {
  override readonly name = 'IdempotencyConflictError';
  constructor(key: string, what: string, existingId: string) {
    super('idempotency_conflict', `ledger: a chave '${key}' já foi usada com outro conteúdo (${what})`, {
      idempotencyKey: key,
      existingId,
    });
  }
}

export class MoneyRequestNotFoundError extends LedgerError {
  override readonly name = 'MoneyRequestNotFoundError';
  constructor(ref: string) {
    super('money_request_not_found', `ledger: pedido de dinheiro não encontrado: ${ref}`, { ref });
  }
}

/** Resultado da ponte diferente do já aplicado (equivale ao 409 do contrato). */
export class MoneyResultConflictError extends LedgerError {
  override readonly name = 'MoneyResultConflictError';
  constructor(requestId: string, currentStatus: string, incoming: string) {
    super(
      'money_result_conflict',
      `ledger: pedido ${requestId} já está '${currentStatus}' e recebeu resultado '${incoming}'`,
      { requestId, currentStatus, incoming },
    );
  }
}
