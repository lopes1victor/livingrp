import type { PoolClient } from '../../db.js';
import { getAccount, parseInput, resolveAccounts, type Account } from './accounts.js';
import { inTransaction, toCents, type Db } from './db.js';
import { IdempotencyConflictError, InsufficientFundsError, LedgerValidationError } from './errors.js';
import {
  postTransactionSchema,
  SETTLEMENT_KEY_PREFIX,
  SYSTEM_ACCOUNTS,
  WORLD_TICK_ISSUE_KEY_RE,
  WORLD_ISSUE_CAUSE_PREFIXES,
  worldMovementSchema,
  type AccountRef,
  type PostTransactionInput,
  type WorldMovementInput,
} from './schemas.js';

export interface LedgerEntry {
  account_id: string;
  amount_cents: number;
}

export interface LedgerTransaction {
  id: string;
  idempotency_key: string;
  description: string;
  caused_by: string;
  virtual_time: Date;
  created_at: Date;
  entries: LedgerEntry[];
}

export interface PostTransactionResult {
  transaction: LedgerTransaction;
  /** false quando a chave já existia com o mesmo conteúdo (nada foi inserido). */
  created: boolean;
}

interface TxRow {
  id: string;
  idempotency_key: string;
  description: string;
  caused_by: string;
  virtual_time: Date;
  created_at: Date;
}

function sortEntries(entries: LedgerEntry[]): LedgerEntry[] {
  return [...entries].sort((a, b) =>
    a.account_id === b.account_id ? a.amount_cents - b.amount_cents : a.account_id < b.account_id ? -1 : 1,
  );
}

async function loadTransaction(db: Db, where: 'id' | 'idempotency_key', value: string): Promise<LedgerTransaction | null> {
  const { rows } = await db.query<TxRow>(
    `SELECT id, idempotency_key, description, caused_by, virtual_time, created_at
       FROM ledger_transactions WHERE ${where === 'id' ? 'id' : 'idempotency_key'} = $1`,
    [value],
  );
  const tx = rows[0];
  if (!tx) return null;
  const entries = await db.query<{ account_id: string; amount_cents: string }>(
    'SELECT account_id, amount_cents FROM ledger_entries WHERE transaction_id = $1',
    [tx.id],
  );
  return {
    ...tx,
    entries: sortEntries(entries.rows.map((e) => ({ account_id: e.account_id, amount_cents: toCents(e.amount_cents) }))),
  };
}

export function getTransaction(db: Db, id: string): Promise<LedgerTransaction | null> {
  return loadTransaction(db, 'id', id);
}

export function getTransactionByKey(db: Db, idempotencyKey: string): Promise<LedgerTransaction | null> {
  return loadTransaction(db, 'idempotency_key', idempotencyKey);
}

/**
 * Diferença entre uma transação registrada e um novo pedido com a mesma chave.
 * "Conteúdo" = lançamentos (conta + valor), caused_by e descrição. virtual_time
 * fica de fora: um reenvio legítimo após falha pode recalcular a hora virtual.
 */
function contentDiff(
  existing: LedgerTransaction,
  next: { description: string; caused_by: string; entries: LedgerEntry[] },
): string | null {
  if (existing.caused_by !== next.caused_by) return 'caused_by';
  if (existing.description !== next.description) return 'description';
  const a = sortEntries(existing.entries);
  const b = sortEntries(next.entries);
  if (a.length !== b.length) return 'entries';
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.account_id !== b[i]!.account_id || a[i]!.amount_cents !== b[i]!.amount_cents) return 'entries';
  }
  return null;
}

/**
 * Trava as contas da transação e valida moeda e saldo ANTES de inserir qualquer linha.
 *
 * - Contas de cidadão/residência/empresa: FOR UPDATE, em ordem de id (sem deadlock
 *   entre lançamentos). Serializa débitos da mesma conta; o trigger adiado da 0004
 *   repete a verificação de saldo no COMMIT (defesa para escritas fora do serviço).
 * - Contas externas/de sistema/governo: FOR SHARE. Não serializa lançamentos entre
 *   si (ext:qbox e sys:world são pontos quentes), mas impede que moeda/titular
 *   mudem enquanto a transação está aberta — a 0001 só congela a conta depois que
 *   ela tem lançamentos confirmados.
 * - A moeda é relida depois do lock: é ela que vale para a regra de moeda única.
 */
async function lockAccountsAndCheck(
  client: PoolClient,
  accounts: Account[],
  entries: LedgerEntry[],
  reserved: ReadonlyMap<string, number>,
): Promise<void> {
  const owned = [...new Set(accounts.filter((a) => a.non_negative).map((a) => a.id))].sort();
  const free = [...new Set(accounts.filter((a) => !a.non_negative).map((a) => a.id))].sort();
  const currencies = new Set<string>();
  if (owned.length > 0) {
    const r = await client.query<{ currency: string }>(
      'SELECT currency FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [owned],
    );
    r.rows.forEach((row) => currencies.add(row.currency));
  }
  if (free.length > 0) {
    const r = await client.query<{ currency: string }>(
      'SELECT currency FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE',
      [free],
    );
    r.rows.forEach((row) => currencies.add(row.currency));
  }
  if (currencies.size > 1) {
    throw new LedgerValidationError('ledger: transação mistura moedas', { currencies: [...currencies] });
  }

  const debits = new Map<string, number>();
  entries.forEach((e, i) => {
    if (e.amount_cents < 0 && accounts[i]!.non_negative) debits.set(e.account_id, -e.amount_cents);
  });
  if (debits.size === 0) return;
  const { rows } = await client.query<{ id: string; available: string }>(
    'SELECT id, lw_account_available_cents(id) AS available FROM unnest($1::uuid[]) AS id',
    [[...debits.keys()]],
  );
  for (const row of rows) {
    // A reserva que está sendo liquidada nesta mesma transação volta a ficar disponível.
    const available = toCents(row.available) + (reserved.get(row.id) ?? 0);
    const required = debits.get(row.id)!;
    if (available < required) throw new InsufficientFundsError(row.id, available, required);
  }
}

/**
 * Lança uma transação de dupla entrada, de forma atômica e idempotente.
 *
 * - Mesma idempotency_key + mesmo conteúdo → devolve a transação existente
 *   (created=false) SEM inserir nada (nem lançamentos num cabeçalho existente).
 * - Mesma chave + conteúdo diferente → IdempotencyConflictError.
 * - Débito que deixaria conta de cidadão/residência/empresa negativa (considerando
 *   reservas de pay_player pendentes) → InsufficientFundsError.
 * - Contas restritas são recusadas: 'ext:qbox' só via applyBridgeMoneyResult /
 *   resolveUncertainMoneyRequest; 'sys:world' só via issueFromWorld / sinkToWorld;
 *   chaves 'money_request:' são reservadas. O banco (0004) impõe o mesmo no COMMIT.
 */
export function postTransaction(db: Db, input: PostTransactionInput): Promise<PostTransactionResult> {
  return postTransactionInternal(db, input, { scope: 'public' });
}

/**
 * Escopo de quem está lançando:
 * - public: qualquer movimento entre contas do mundo (sem contas restritas);
 * - world: emissão/sumidouro em 'sys:world' (issueFromWorld/sinkToWorld);
 * - settlement: liquidação de money_request (único caminho para 'ext:qbox').
 */
export type PostScope = 'public' | 'world' | 'settlement';

/**
 * @internal Uso do próprio módulo. `reserved` devolve ao disponível o valor reservado
 * (pay_player pendente) que está sendo liquidado na mesma transação.
 */
export async function postTransactionInternal(
  db: Db,
  input: PostTransactionInput,
  options: { scope: PostScope; reserved?: ReadonlyMap<string, number> },
): Promise<PostTransactionResult> {
  const tx = parseInput(postTransactionSchema, input);
  const reserved = options.reserved ?? new Map<string, number>();
  const isSettlementKey = tx.idempotency_key.startsWith(SETTLEMENT_KEY_PREFIX);
  if (isSettlementKey !== (options.scope === 'settlement')) {
    throw new LedgerValidationError(
      `ledger: o prefixo '${SETTLEMENT_KEY_PREFIX}' é reservado à liquidação de pedidos de dinheiro`,
    );
  }

  return inTransaction(db, async (client) => {
    const accounts = await resolveAccounts(client, tx.entries);
    for (const account of accounts) {
      if (account.code === SYSTEM_ACCOUNTS.QBOX && options.scope !== 'settlement') {
        throw new LedgerValidationError(
          'ledger: ext:qbox só é movimentada pela confirmação de um pedido de dinheiro (applyBridgeMoneyResult)',
        );
      }
      if (account.code === SYSTEM_ACCOUNTS.WORLD && options.scope !== 'world') {
        throw new LedgerValidationError('ledger: sys:world só é movimentada por issueFromWorld/sinkToWorld');
      }
    }
    const entries: LedgerEntry[] = tx.entries.map((e, i) => ({ account_id: accounts[i]!.id, amount_cents: e.amount_cents }));

    if (new Set(entries.map((e) => e.account_id)).size !== entries.length) {
      // Inclui débito e crédito na mesma conta: seria movimento sem efeito que
      // esconderia o valor real e burlaria a checagem de saldo por lançamento.
      throw new LedgerValidationError('ledger: a mesma conta aparece mais de uma vez na transação (débito e crédito na mesma conta não são permitidos)');
    }
    const currencies = new Set(accounts.map((a) => a.currency));
    if (currencies.size > 1) {
      throw new LedgerValidationError('ledger: transação mistura moedas', { currencies: [...currencies] });
    }

    const content = { description: tx.description, caused_by: tx.caused_by, entries };
    const returnExisting = (existing: LedgerTransaction): PostTransactionResult => {
      const diff = contentDiff(existing, content);
      if (diff) throw new IdempotencyConflictError(tx.idempotency_key, diff, existing.id);
      return { transaction: existing, created: false };
    };

    // Caminho rápido: reenvio de chave já confirmada (sem tomar lock).
    const already = await getTransactionByKey(client, tx.idempotency_key);
    if (already) return returnExisting(already);

    await lockAccountsAndCheck(client, accounts, entries, reserved);

    // Corrida com outra conexão usando a mesma chave: ON CONFLICT espera a outra
    // terminar; se ela confirmou, não inserimos nada e devolvemos a dela.
    const inserted = await client.query<TxRow>(
      `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id, idempotency_key, description, caused_by, virtual_time, created_at`,
      [tx.idempotency_key, tx.description, tx.caused_by, tx.virtual_time],
    );
    const header = inserted.rows[0];
    if (!header) {
      const existing = await getTransactionByKey(client, tx.idempotency_key);
      if (!existing) throw new Error(`ledger: conflito na chave '${tx.idempotency_key}' sem transação visível`);
      return returnExisting(existing);
    }

    await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, amount_cents)
       SELECT $1, account_id, amount_cents FROM unnest($2::uuid[], $3::bigint[]) AS t(account_id, amount_cents)`,
      [header.id, entries.map((e) => e.account_id), entries.map((e) => e.amount_cents)],
    );
    return { transaction: { ...header, entries: sortEntries(entries) }, created: true };
  });
}

/**
 * Emite dinheiro do mundo para uma conta ('sys:world' → conta). Única forma de criar
 * dinheiro de NPC que não vem de jogador; caused_by precisa ter prefixo permitido
 * (seed:, tick:, admin:), conferido também no banco.
 */
export async function issueFromWorld(db: Db, input: WorldMovementInput): Promise<PostTransactionResult> {
  const m = parseInput(worldMovementSchema, input);
  if (!WORLD_ISSUE_CAUSE_PREFIXES.some((p) => m.caused_by.startsWith(p))) {
    throw new LedgerValidationError(
      `ledger: emissão exige caused_by com prefixo ${WORLD_ISSUE_CAUSE_PREFIXES.join(', ')} (recebido '${m.caused_by}')`,
    );
  }
  if (m.caused_by.startsWith('tick:') && !WORLD_TICK_ISSUE_KEY_RE.test(m.idempotency_key)) {
    throw new LedgerValidationError(
      `ledger: emissão com tick: só para as famílias econ:wage:/econ:endow:/gov:cohort_tax:/gov:bond: (chave '${m.idempotency_key}')`,
    );
  }
  return postTransactionInternal(
    db,
    {
      idempotency_key: m.idempotency_key,
      description: m.description,
      caused_by: m.caused_by,
      virtual_time: m.virtual_time,
      entries: [
        { account_code: SYSTEM_ACCOUNTS.WORLD, amount_cents: -m.amount_cents },
        { ...m.account, amount_cents: m.amount_cents },
      ],
    },
    { scope: 'world' },
  );
}

/** Destrói dinheiro de uma conta (conta → 'sys:world'), ex.: consumo abstrato, impostos. */
export async function sinkToWorld(db: Db, input: WorldMovementInput): Promise<PostTransactionResult> {
  const m = parseInput(worldMovementSchema, input);
  return postTransactionInternal(
    db,
    {
      idempotency_key: m.idempotency_key,
      description: m.description,
      caused_by: m.caused_by,
      virtual_time: m.virtual_time,
      entries: [
        { ...m.account, amount_cents: -m.amount_cents },
        { account_code: SYSTEM_ACCOUNTS.WORLD, amount_cents: m.amount_cents },
      ],
    },
    { scope: 'world' },
  );
}

export interface Balance {
  account_id: string;
  /** Saldo derivado: soma de todos os lançamentos da conta. */
  balance_cents: number;
  /** Saldo menos pagamentos a jogador ainda pendentes (reservados). */
  available_cents: number;
}

export async function getBalance(db: Db, ref: AccountRef): Promise<Balance> {
  const account = await getAccount(db, ref);
  const { rows } = await db.query<{ balance: string; available: string }>(
    `SELECT coalesce((SELECT sum(amount_cents) FROM ledger_entries WHERE account_id = $1), 0) AS balance,
            lw_account_available_cents($1) AS available`,
    [account.id],
  );
  return {
    account_id: account.id,
    balance_cents: toCents(rows[0]!.balance),
    available_cents: toCents(rows[0]!.available),
  };
}

export interface StatementLine {
  entry_id: number;
  transaction_id: string;
  idempotency_key: string;
  description: string;
  caused_by: string;
  virtual_time: Date;
  created_at: Date;
  amount_cents: number;
  /** Saldo da conta logo após este lançamento. */
  balance_after_cents: number;
}

/** Extrato da conta, do lançamento mais recente para o mais antigo. */
export async function getStatement(
  db: Db,
  ref: AccountRef,
  options: { limit?: number; before_entry_id?: number } = {},
): Promise<StatementLine[]> {
  const account = await getAccount(db, ref);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
  const { rows } = await db.query<{
    entry_id: string;
    transaction_id: string;
    idempotency_key: string;
    description: string;
    caused_by: string;
    virtual_time: Date;
    created_at: Date;
    amount_cents: string;
    balance_after_cents: string;
  }>(
    `SELECT * FROM (
       SELECT e.id AS entry_id, t.id AS transaction_id, t.idempotency_key, t.description, t.caused_by,
              t.virtual_time, e.created_at, e.amount_cents,
              sum(e.amount_cents) OVER (ORDER BY e.id) AS balance_after_cents
         FROM ledger_entries e
         JOIN ledger_transactions t ON t.id = e.transaction_id
        WHERE e.account_id = $1
     ) s
     WHERE $2::bigint IS NULL OR s.entry_id < $2::bigint
     ORDER BY s.entry_id DESC
     LIMIT $3`,
    [account.id, options.before_entry_id ?? null, limit],
  );
  return rows.map((r) => ({
    ...r,
    entry_id: toCents(r.entry_id),
    amount_cents: toCents(r.amount_cents),
    balance_after_cents: toCents(r.balance_after_cents),
  }));
}

/** Soma de todos os lançamentos do ledger. Invariante: sempre 0. */
export async function getGlobalSum(db: Db): Promise<number> {
  const { rows } = await db.query<{ total: string }>('SELECT coalesce(sum(amount_cents), 0) AS total FROM ledger_entries');
  return toCents(rows[0]!.total);
}
