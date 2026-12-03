import type { PoolClient } from '../../db.js';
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
import { getTransaction, postTransactionInternal, type LedgerTransaction } from './ledger.js';
import {
  buildMoneyCommand,
  classifyMoneyResult,
  decideMoneyResult,
  describeBridgeResult,
  settlementEntries,
  settlementIdempotencyKey,
  type MoneyCommand,
  type MoneyRequest,
  type MoneyResultClass,
} from './reconciliation.js';
import {
  bridgeMoneyResultSchema,
  cancelMoneyRequestSchema,
  manualResolutionSchema,
  moneyRequestInputSchema,
  SYSTEM_ACCOUNTS,
  type BridgeMoneyResultInput,
  type CancelMoneyRequestInput,
  type ManualResolutionInput,
  type MoneyRequestInput,
} from './schemas.js';

const REQUEST_COLUMNS = `id, kind, idempotency_key, citizenid, qbox_account, account_id, amount_cents, reason, status,
  command_id, retry_count, bridge_status, bridge_data, ledger_transaction_id, failure_reason, uncertain_at,
  resolution_caused_by, caused_by, virtual_time, created_at, resolved_at`;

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

async function lockRequest(client: PoolClient, ref: { request_id: string } | { idempotency_key: string }) {
  const byId = 'request_id' in ref;
  const value = byId ? ref.request_id : ref.idempotency_key;
  const { rows } = await client.query<MoneyRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM money_requests WHERE ${byId ? 'id' : 'idempotency_key'} = $1 FOR UPDATE`,
    [value],
  );
  if (!rows[0]) throw new MoneyRequestNotFoundError(value);
  return toRequest(rows[0]);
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
 * Validação do CONTRACT.md: amount_cents múltiplo de 100; idempotency_key com 1 a
 * 128 caracteres em [A-Za-z0-9-_:.]; reason com 1 a 200 caracteres.
 *
 * Idempotente por idempotency_key (mesma chave + mesmo conteúdo → pedido existente).
 * Um pedido 'failed' é final: nova tentativa exige NOVA idempotency_key (o retry com a
 * mesma chave só existe para 'retryable', dentro do próprio pedido).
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
 * Liga o pedido ao comando da outbox que o leva à ponte (idempotente). Chamar na
 * mesma transação em que o B1 enfileira o comando. Após um 'retryable' o comando
 * anterior é desligado e um novo pode ser ligado (mesma idempotency_key).
 */
export async function linkMoneyRequestCommand(db: Db, requestId: string, commandId: string): Promise<MoneyRequest> {
  const { rows } = await db.query<MoneyRequestRow>(
    `UPDATE money_requests SET command_id = $2
      WHERE id = $1 AND status = 'requested' AND (command_id IS NULL OR command_id = $2)
      RETURNING ${REQUEST_COLUMNS}`,
    [requestId, commandId],
  );
  if (rows[0]) return toRequest(rows[0]);
  const existing = await getMoneyRequest(db, { request_id: requestId });
  if (!existing) throw new MoneyRequestNotFoundError(requestId);
  if (existing.command_id === commandId) return existing;
  throw new LedgerValidationError(
    `ledger: pedido ${requestId} (${existing.status}) não pode ser ligado ao comando ${commandId}` +
      (existing.command_id ? ` (já ligado a ${existing.command_id})` : ''),
  );
}

export type ApplyMoneyOutcome = 'confirmed' | 'failed' | 'uncertain' | 'retryable' | 'duplicate';

export interface ApplyMoneyResult {
  request: MoneyRequest;
  /**
   * confirmed/failed/uncertain: este resultado mudou o estado do pedido;
   * retryable: pedido continua 'requested' com o comando desligado — reenfileire um
   *   novo comando com o MESMO payload (mesma idempotency_key) e ligue-o;
   * duplicate: mesmo status+data já aplicado, nada mudou.
   */
  outcome: ApplyMoneyOutcome;
  resultClass: MoneyResultClass;
  /** Lançamento de liquidação (presente quando o pedido está confirmado). */
  transaction: LedgerTransaction | null;
}

async function settle(
  client: PoolClient,
  request: MoneyRequest,
  causedBy: string,
  virtualTime: Date,
): Promise<LedgerTransaction> {
  const qbox = await getSystemAccount(client, SYSTEM_ACCOUNTS.QBOX);
  const reserved =
    request.kind === 'pay_player' ? new Map([[request.account_id, request.amount_cents]]) : new Map<string, number>();
  const posted = await postTransactionInternal(
    client,
    {
      idempotency_key: settlementIdempotencyKey(request.id),
      description: `${request.kind} ${request.citizenid}: ${request.reason}`,
      caused_by: causedBy,
      virtual_time: virtualTime,
      entries: settlementEntries(request, qbox.id),
    },
    { scope: 'settlement', reserved },
  );
  return posted.transaction;
}

/**
 * Aplica o resultado de money.charge_player / money.pay_player vindo da ponte
 * (no B1: handler `onResult` dos tipos money.*, na transação que grava o resultado).
 *
 * Junto com resolveUncertainMoneyRequest, é o ÚNICO caminho que lança em 'ext:qbox':
 * - ok                      → lança a liquidação e marca 'confirmed';
 * - failed / rejected       → 'failed', nada lançado, reserva liberada (chave consumida);
 * - failed + data.uncertain → 'uncertain': NÃO final, reserva mantida, conciliação manual;
 * - rejected player_offline → 'retryable': continua 'requested', comando desligado;
 * - mesmo status+data já gravado → 'duplicate'; outro resultado → MoneyResultConflictError (409).
 */
export async function applyBridgeMoneyResult(db: Db, input: BridgeMoneyResultInput): Promise<ApplyMoneyResult> {
  const result = parseInput(bridgeMoneyResultSchema, input);
  const data = result.data ?? {};

  return inTransaction(db, async (client) => {
    const request = await lockRequest(
      client,
      result.request_id !== undefined ? { request_id: result.request_id } : { idempotency_key: result.idempotency_key! },
    );

    if (result.command_id && request.command_id && result.command_id !== request.command_id) {
      throw new LedgerValidationError(
        `ledger: resultado do comando ${result.command_id} não pertence ao pedido ${request.id} (comando ${request.command_id})`,
      );
    }
    const commandId = request.command_id ?? result.command_id ?? null;
    const cls = classifyMoneyResult(request.kind, result);
    const decision = decideMoneyResult(request, result, cls);
    const loadSettlement = (r: MoneyRequest): Promise<LedgerTransaction | null> =>
      r.ledger_transaction_id ? getTransaction(client, r.ledger_transaction_id) : Promise.resolve(null);

    switch (decision) {
      case 'conflict':
        throw new MoneyResultConflictError(request.id, request.status, `${result.status} ${JSON.stringify(data)}`);
      case 'duplicate':
        return { request, outcome: 'duplicate', resultClass: cls, transaction: await loadSettlement(request) };
      case 'retry': {
        const updated = await client.query<MoneyRequestRow>(
          `UPDATE money_requests SET command_id = NULL, retry_count = retry_count + 1
            WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
          [request.id],
        );
        return { request: toRequest(updated.rows[0]!), outcome: 'retryable', resultClass: cls, transaction: null };
      }
      case 'mark_uncertain': {
        const updated = await client.query<MoneyRequestRow>(
          `UPDATE money_requests
              SET status = 'uncertain', uncertain_at = now(), bridge_status = $2, bridge_data = $3, command_id = $4
            WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
          [request.id, result.status, JSON.stringify(data), commandId],
        );
        return { request: toRequest(updated.rows[0]!), outcome: 'uncertain', resultClass: cls, transaction: null };
      }
      case 'fail': {
        const updated = await client.query<MoneyRequestRow>(
          `UPDATE money_requests
              SET status = 'failed', failure_reason = $2, resolved_at = now(), command_id = $3,
                  bridge_status = $4, bridge_data = $5
            WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
          [request.id, describeBridgeResult(result), commandId, result.status, JSON.stringify(data)],
        );
        return { request: toRequest(updated.rows[0]!), outcome: 'failed', resultClass: cls, transaction: null };
      }
      case 'confirm': {
        const transaction = await settle(
          client,
          request,
          commandId ? `command:${commandId}` : `money_request:${request.id}`,
          result.virtual_time ?? request.virtual_time,
        );
        const updated = await client.query<MoneyRequestRow>(
          `UPDATE money_requests
              SET status = 'confirmed', ledger_transaction_id = $2, resolved_at = now(), command_id = $3,
                  bridge_status = $4, bridge_data = $5
            WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
          [request.id, transaction.id, commandId, result.status, JSON.stringify(data)],
        );
        return { request: toRequest(updated.rows[0]!), outcome: 'confirmed', resultClass: cls, transaction };
      }
    }
  });
}

/**
 * Conciliação manual de um pedido 'uncertain' (alguém conferiu o banco do Qbox).
 * - confirmed: lança a liquidação com caused_by 'admin:...' (o dinheiro se moveu);
 * - failed: encerra sem lançar e libera a reserva (o dinheiro não se moveu).
 * Auditável: resolution_caused_by e failure_reason/nota ficam no pedido, e o
 * lançamento carrega a causa. Idempotente para a mesma resolução.
 */
export async function resolveUncertainMoneyRequest(
  db: Db,
  input: ManualResolutionInput,
): Promise<{ request: MoneyRequest; transaction: LedgerTransaction | null; changed: boolean }> {
  const r = parseInput(manualResolutionSchema, input);
  return inTransaction(db, async (client) => {
    const request = await lockRequest(client, { request_id: r.request_id });
    if (request.status === r.resolution && request.uncertain_at !== null && request.resolution_caused_by !== null) {
      const transaction = request.ledger_transaction_id ? await getTransaction(client, request.ledger_transaction_id) : null;
      return { request, transaction, changed: false };
    }
    if (request.status !== 'uncertain') {
      throw new MoneyResultConflictError(request.id, request.status, `conciliação manual ${r.resolution}`);
    }
    if (r.resolution === 'failed') {
      const updated = await client.query<MoneyRequestRow>(
        `UPDATE money_requests
            SET status = 'failed', failure_reason = $2, resolved_at = now(), resolution_caused_by = $3
          WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
        [request.id, `manual: ${r.note}`, r.caused_by],
      );
      return { request: toRequest(updated.rows[0]!), transaction: null, changed: true };
    }
    const transaction = await settle(client, request, r.caused_by, r.virtual_time);
    const updated = await client.query<MoneyRequestRow>(
      `UPDATE money_requests
          SET status = 'confirmed', ledger_transaction_id = $2, resolved_at = now(), resolution_caused_by = $3
        WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
      [request.id, transaction.id, r.caused_by],
    );
    return { request: toRequest(updated.rows[0]!), transaction, changed: true };
  });
}

/**
 * Cancela um pedido que comprovadamente NÃO chegou à ponte: estado 'requested' e
 * sem comando ligado (nunca enfileirado, ou desligado após 'retryable' e não
 * reenfileirado). Libera a reserva sem lançar nada. Pedido com comando na outbox
 * não é cancelável aqui — a outbox o finaliza (resultado da ponte ou retenção →
 * 'uncertain'), porque a ponte pode tê-lo aplicado.
 */
export async function cancelMoneyRequest(db: Db, input: CancelMoneyRequestInput): Promise<MoneyRequest> {
  const c = parseInput(cancelMoneyRequestSchema, input);
  return inTransaction(db, async (client) => {
    const request = await lockRequest(client, { request_id: c.request_id });
    if (request.status !== 'requested' || request.command_id !== null) {
      throw new LedgerValidationError(
        `ledger: pedido ${request.id} não pode ser cancelado (${request.status}${request.command_id ? `, comando ${request.command_id}` : ''})`,
      );
    }
    const updated = await client.query<MoneyRequestRow>(
      `UPDATE money_requests
          SET status = 'failed', failure_reason = $2, resolved_at = now(), resolution_caused_by = $3
        WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
      [request.id, `cancelled: ${c.note}`, c.caused_by],
    );
    return toRequest(updated.rows[0]!);
  });
}
