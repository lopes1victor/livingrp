import { z } from 'zod';
import { inTransaction, type Db } from './db.js';
import { AccountNotFoundError, LedgerValidationError } from './errors.js';
import {
  accountTypeSchema,
  LEDGER_CURRENCY,
  ownerKindSchema,
  type AccountRef,
  type OwnerAccountType,
  type OwnerKind,
  type SystemAccountCode,
} from './schemas.js';

export interface Account {
  id: string;
  owner_kind: string;
  owner_id: string | null;
  type: string;
  code: string | null;
  currency: string;
  /** Contas de cidadão/residência/empresa nunca ficam negativas. */
  non_negative: boolean;
}

const NON_NEGATIVE_OWNERS = new Set(['citizen', 'household', 'business']);

const ACCOUNT_COLUMNS = 'id, owner_kind, owner_id, type, code, currency';

interface AccountRow {
  id: string;
  owner_kind: string;
  owner_id: string | null;
  type: string;
  code: string | null;
  currency: string;
}

function toAccount(row: AccountRow): Account {
  return { ...row, non_negative: NON_NEGATIVE_OWNERS.has(row.owner_kind) };
}

/** Valida com zod e converte o erro em LedgerValidationError (mensagem legível). */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(raiz)'}: ${i.message}`);
    throw new LedgerValidationError(`ledger: entrada inválida — ${issues.join('; ')}`, { issues });
  }
  return parsed.data;
}

function refLabel(ref: AccountRef): string {
  return ref.account_id ?? ref.account_code ?? '?';
}

/** Resolve várias referências (id ou código) de uma vez. Lança se alguma não existir. */
export async function resolveAccounts(db: Db, refs: readonly AccountRef[]): Promise<Account[]> {
  const ids = refs.flatMap((r) => (r.account_id ? [r.account_id] : []));
  const codes = refs.flatMap((r) => (r.account_code ? [r.account_code] : []));
  const { rows } = await db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ANY($1::uuid[]) OR code = ANY($2::text[])`,
    [ids, codes],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byCode = new Map(rows.flatMap((r) => (r.code ? [[r.code, r] as const] : [])));
  return refs.map((ref) => {
    const row = ref.account_id ? byId.get(ref.account_id) : byCode.get(ref.account_code ?? '');
    if (!row) throw new AccountNotFoundError(refLabel(ref));
    return toAccount(row);
  });
}

export async function getAccount(db: Db, ref: AccountRef): Promise<Account> {
  const [account] = await resolveAccounts(db, [ref]);
  return account!;
}

/** Conta de sistema semeada pela 0004 ('ext:qbox' ou 'sys:world'). */
export async function getSystemAccount(db: Db, code: SystemAccountCode): Promise<Account> {
  return getAccount(db, { account_code: code });
}

/**
 * Garante (idempotente, seguro sob concorrência) a conta de um dono. Para cidadão,
 * exige que o cidadão exista. Devolve a conta existente se já houver uma do mesmo tipo.
 */
export async function ensureOwnerAccount(
  db: Db,
  input: { owner_kind: OwnerKind; owner_id: string; type?: OwnerAccountType },
): Promise<Account> {
  const ownerKind = parseInput(ownerKindSchema, input.owner_kind);
  const type = parseInput(accountTypeSchema, input.type ?? 'checking');
  const ownerId = parseInput(z.uuid(), input.owner_id);
  return inTransaction(db, async (client) => {
    if (ownerKind === 'citizen') {
      const found = await client.query('SELECT 1 FROM citizens WHERE id = $1', [ownerId]);
      if (found.rowCount === 0) {
        throw new LedgerValidationError(`ledger: cidadão ${ownerId} não existe`);
      }
    }
    await client.query(
      `INSERT INTO accounts (owner_kind, owner_id, type, currency)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner_kind, owner_id, type) WHERE owner_id IS NOT NULL DO NOTHING`,
      [ownerKind, ownerId, type, LEDGER_CURRENCY],
    );
    const { rows } = await client.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE owner_kind = $1 AND owner_id = $2 AND type = $3`,
      [ownerKind, ownerId, type],
    );
    return toAccount(rows[0]!);
  });
}

/** Atalho: conta corrente do cidadão (NPC), criada se ainda não existir. */
export function ensureCitizenAccount(db: Db, citizenId: string, type: OwnerAccountType = 'checking'): Promise<Account> {
  return ensureOwnerAccount(db, { owner_kind: 'citizen', owner_id: citizenId, type });
}

export async function listOwnerAccounts(db: Db, ownerKind: OwnerKind, ownerId: string): Promise<Account[]> {
  const { rows } = await db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE owner_kind = $1 AND owner_id = $2 ORDER BY type`,
    [ownerKind, ownerId],
  );
  return rows.map(toAccount);
}
