import pg from 'pg';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';

/**
 * Onde o ledger roda: um Pool (o serviço abre e fecha a própria transação) ou um
 * PoolClient com transação JÁ ABERTA pelo chamador (BEGIN feito), para compor a
 * operação de forma atômica com outras escritas (ex.: B1 gravando o resultado do
 * comando na outbox e chamando applyBridgeMoneyResult na mesma transação).
 *
 * As garantias de concorrência assumem READ COMMITTED (padrão do Postgres e de
 * withTransaction). Em REPEATABLE READ/SERIALIZABLE os locks continuam corretos,
 * mas conflitos viram erro de serialização (40001) que o chamador deve repetir.
 */
export type Db = Pool | PoolClient;

export async function inTransaction<T>(db: Db, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (db instanceof pg.Pool) return withTransaction(db, fn);
  return fn(db);
}

/** Converte bigint/numeric vindo do pg (string) em number inteiro seguro. */
export function toCents(value: string | number | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`ledger: valor em centavos fora do intervalo seguro: ${String(value)}`);
  }
  return n;
}
