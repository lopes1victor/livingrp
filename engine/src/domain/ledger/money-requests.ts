import { getAccount, getSystemAccount, parseInput } from './accounts.js';
import { inTransaction, toCents, type Db } from './db.js';
import {
  IdempotencyConflictError,
  InsufficientFundsError,
  LedgerError,
  LedgerValidationError,
  MoneyRequestNotFoundError,
  MoneyResultConflictError,
} from './errors.js';
import { getTransaction, postTransactionWithReservations, type LedgerTransaction } from './ledger.js';
import {
  buildMoneyCommand,
  decideMoneyResult,
  normalizeBridgeOutcome,
  settlementEntries,
  settlementIdempotencyKey,
  type MoneyCommand,
  type MoneyRequest,
} from './reconciliation.js';
import {
  bridgeMoneyResultSchema,
  moneyRequestInputSchema,
  SYSTEM_ACCOUNTS,
  type BridgeMoneyResultInput,
  type MoneyRequestInput,
} from './schemas.js';

const REQUEST_COLUMNS = `id, kind, idempotency_key, citizenid, qbox_account, account_id, amount_cents, reason, status,
  command_id, ledger_transaction_id, failure_reason, caused_by, virtual_time, created_at, resolved_at`;

type MoneyRequestRow = Omit<MoneyRequest, 'amount_cents'> & { amount_cents: string };

function toRequest(row: MoneyRequestRow): MoneyRequest {
  return { ...row, amount_cents: toCents(row.amount_cents) };
}

export async function getMoneyRequest(
  db: Db,
  ref: { request_id: string } | { idempotency_key: string },
): Promise<MoneyRequest | null> {
  const byId = 'request_id' in ref;
  const { rows } = await db.query<MoneyRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM money_requests WHERE ${byId ? 'id' : 'idempotency_key'} = $1`,
    [byId ? ref.request_id : ref.idempotency_key],
  );
  return rows[0] ? toRequest(rows[0]) : null;
}

export interface MoneyRequestResult {
  request: MoneyRequest;
  /** false quando a chave já existia com o mesmo conteúdo. */
  created: boolean;
  /** Comando a enfileirar na outbox (B1) — tipo e payload do CONTRACT.md. */
  command: MoneyCommand;
}

/**
 * Registra um pedido de cobrança (charge_player) ou pagamento (pay_player) ao
 * jogador, em estado 'requested'. NÃO lança nada no ledger: o lançamento só
 * acontece quando a ponte confirmar (applyBridgeMoneyResult).
 *
 * pay_player reserva o valor na conta do NPC (saldo disponível cai na hora), para
 * que a confirmação — o jogador já recebeu no Qbox — sempre possa ser lançada.
 *
 * Idempotente por idempotency_key (mesma chave + mesmo conteúdo → pedido existente).
 */
export async function requestPlayerMoney(db: Db, input: MoneyRequestInput): Promise<MoneyRequestResult> {
  const req = parseInput(moneyRequestInputSchema, input);

  return inTransaction(db, async (client) => {
    const account = await getAccount(client, req.account);
    if (!account.non_negative) {
      throw new LedgerError(
        'money_request_invalid_account',
        `ledger: pedidos ao jogador só usam contas de cidadão/residência/empresa (conta ${account.id} é ${account.owner_kind})`,
        { accountId: account.id },
      );
    }

    const check = (existing: MoneyRequest): MoneyRequestResult => {
      const fields: [string, unknown, unknown][] = [
        ['kind', existing.kind, req.kind],
        ['citizenid', existing.citizenid, req.citizenid],
        ['account', existing.account_id, account.id],
        ['amount_cents', existing.amount_cents, req.amount_cents],
        ['reason', existing.reason, req.reason],
        ['caused_by', existing.caused_by, req.caused_by],
      ];
      const diff = fields.find(([, a, b]) => a !== b);
      if (diff) throw new IdempotencyConflictError(req.idempotency_key, diff[0], existing.id);
      return { request: existing, created: false, command: buildMoneyCommand(existing) };
    };

    const already = await getMoneyRequest(client, { idempotency_key: req.idempotency_key });
    if (already) return check(already);

    if (req.kind === 'pay_player') {
      await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [account.id]);
      const { rows } = await client.query<{ available: string }>('SELECT lw_account_available_cents($1) AS available', [
        account.id,
      ]);
      const available = toCents(rows[0]!.available);
      if (available < req.amount_cents) throw new InsufficientFundsError(account.id, available, req.amount_cents);
    }

    const inserted = await client.query<MoneyRequestRow>(
      `INSERT INTO money_requests (kind, idempotency_key, citizenid, account_id, amount_cents, reason, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${REQUEST_COLUMNS}`,
      [req.kind, req.idempotency_key, req.citizenid, account.id, req.amount_cents, req.reason, req.caused_by, req.virtual_time],
    );
    const row = inserted.rows[0];
    if (!row) {
      const existing = await getMoneyRequest(client, { idempotency_key: req.idempotency_key });
      if (!existing) throw new Error(`ledger: conflito na chave '${req.idempotency_key}' sem pedido visível`);
      return check(existing);
    }
    const request = toRequest(row);
    return { request, created: true, command: buildMoneyCommand(request) };
  });
}

export function requestChargePlayer(db: Db, input: Omit<MoneyRequestInput, 'kind'>): Promise<MoneyRequestResult> {
  return requestPlayerMoney(db, { ...input, kind: 'charge_player' });
}

export function requestPayPlayer(db: Db, input: Omit<MoneyRequestInput, 'kind'>): Promise<MoneyRequestResult> {
  return requestPlayerMoney(db, { ...input, kind: 'pay_player' });
}

/**
 * Liga o pedido ao comando da outbox que o levou à ponte (idempotente). Chamar na
 * mesma transação em que o B1 enfileira o comando.
 */
export async function linkMoneyRequestCommand(db: Db, requestId: string, commandId: string): Promise<MoneyRequest> {
  const { rows } = await db.query<MoneyRequestRow>(
    `UPDATE money_requests SET command_id = $2
      WHERE id = $1 AND (command_id IS NULL OR command_id = $2)
      RETURNING ${REQUEST_COLUMNS}`,
    [requestId, commandId],
  );
  if (rows[0]) return toRequest(rows[0]);
  const existing = await getMoneyRequest(db, { request_id: requestId });
  if (!existing) throw new MoneyRequestNotFoundError(requestId);
  throw new LedgerValidationError(`ledger: pedido ${requestId} já está ligado ao comando ${existing.command_id}`);
}

export interface ApplyMoneyResult {
  request: MoneyRequest;
  /** confirmed/failed: este resultado mudou o pedido; duplicate: já estava assim. */
  outcome: 'confirmed' | 'failed' | 'duplicate';
  /** Lançamento de liquidação (presente quando o pedido está confirmado). */
  transaction: LedgerTransaction | null;
}

/**
 * Aplica o resultado de money.charge_player / money.pay_player vindo da ponte.
 *
 * É o ÚNICO caminho que lança entre 'ext:qbox' e a conta do NPC:
 * - ok (requested)      → lança a liquidação e marca 'confirmed';
 * - failed/rejected     → marca 'failed', nada é lançado (e libera a reserva);
 * - mesmo resultado de novo (inclusive concorrente) → 'duplicate', nada muda;
 * - resultado diferente para pedido já finalizado   → MoneyResultConflictError (409).
 *
 * O pedido é travado (FOR UPDATE) durante a decisão, e a liquidação tem chave de
 * idempotência própria (money_request:<id>), então confirmações duplicadas nunca
 * duplicam dinheiro.
 */
export async function applyBridgeMoneyResult(db: Db, input: BridgeMoneyResultInput): Promise<ApplyMoneyResult> {
  const result = parseInput(bridgeMoneyResultSchema, input);

  return inTransaction(db, async (client) => {
    const byId = result.request_id !== undefined;
    const ref = byId ? result.request_id! : result.idempotency_key!;
    const { rows } = await client.query<MoneyRequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM money_requests WHERE ${byId ? 'id' : 'idempotency_key'} = $1 FOR UPDATE`,
      [ref],
    );
    if (!rows[0]) throw new MoneyRequestNotFoundError(ref);
    const request = toRequest(rows[0]);

    if (result.command_id && request.command_id && result.command_id !== request.command_id) {
      throw new LedgerValidationError(
        `ledger: resultado do comando ${result.command_id} não pertence ao pedido ${request.id} (comando ${request.command_id})`,
      );
    }
    const commandId = request.command_id ?? result.command_id ?? null;

    const outcome = normalizeBridgeOutcome(request.kind, result);
    const decision = decideMoneyResult(request.status, outcome);

    const loadSettlement = (): Promise<LedgerTransaction | null> =>
      request.ledger_transaction_id ? getTransaction(client, request.ledger_transaction_id) : Promise.resolve(null);

    switch (decision) {
      case 'conflict':
        throw new MoneyResultConflictError(request.id, request.status, outcome.ok ? 'ok' : 'falha');
      case 'duplicate':
        return { request, outcome: 'duplicate', transaction: await loadSettlement() };
      case 'fail': {
        const reason = outcome.ok ? 'desconhecido' : outcome.reason;
        const updated = await client.query<MoneyRequestRow>(
          `UPDATE money_requests SET status = 'failed', failure_reason = $2, resolved_at = now(), command_id = $3
            WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
          [request.id, reason, commandId],
        );
        return { request: toRequest(updated.rows[0]!), outcome: 'failed', transaction: null };
      }
      case 'confirm': {
        const qbox = await getSystemAccount(client, SYSTEM_ACCOUNTS.QBOX);
        const reserved =
          request.kind === 'pay_player' ? new Map([[request.account_id, request.amount_cents]]) : new Map<string, number>();
        const posted = await postTransactionWithReservations(
          client,
          {
            idempotency_key: settlementIdempotencyKey(request.id),
            description: `${request.kind} ${request.citizenid}: ${request.reason}`,
            caused_by: commandId ? `command:${commandId}` : `money_request:${request.id}`,
            virtual_time: result.virtual_time ?? request.virtual_time,
            entries: settlementEntries(request, qbox.id),
          },
          reserved,
        );
        const updated = await client.query<MoneyRequestRow>(
          `UPDATE money_requests
              SET status = 'confirmed', ledger_transaction_id = $2, resolved_at = now(), command_id = $3
            WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
          [request.id, posted.transaction.id, commandId],
        );
        return { request: toRequest(updated.rows[0]!), outcome: 'confirmed', transaction: posted.transaction };
      }
    }
  });
}
