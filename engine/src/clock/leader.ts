import type { Logger } from 'pino';
import type { Pool, PoolClient } from '../db.js';

/** Chave do advisory lock de sessão que elege o agendador de ticks. */
export const SCHEDULER_LOCK_KEY = 4_100_000_003;

/**
 * Eleição do agendador por `pg_try_advisory_lock` numa conexão dedicada do Postgres.
 *
 * - Advisory locks são por BANCO: dois mundos (bancos diferentes) no mesmo servidor
 *   nunca disputam o mesmo lock — cada mundo tem o seu líder.
 * - O lock vive enquanto a sessão vive: se o processo líder morre ou a conexão cai, o
 *   Postgres solta o lock sozinho e outra instância assume na próxima passada.
 * - Não depende do Redis: relógio e ticks continuam com o Redis fora do ar.
 * - Não é a garantia de exatamente-uma-vez (essa é o CAS em world_ticks); só evita
 *   trabalho concorrente inútil.
 */
export class PgLeaderLock {
  private client: PoolClient | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly logger: Pick<Logger, 'warn'>,
    private readonly key: number = SCHEDULER_LOCK_KEY,
  ) {}

  get isHeld(): boolean {
    return this.client !== undefined;
  }

  /** Confirma a liderança (a conexão ainda vive) ou tenta adquiri-la. */
  async acquireOrRenew(): Promise<boolean> {
    if (this.client) {
      try {
        await this.client.query('SELECT 1');
        return true;
      } catch (err) {
        this.logger.warn({ err }, 'agendador: conexão do lock de líder caiu');
        this.drop(err as Error);
      }
    }
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [this.key]);
      if (rows[0]?.ok) {
        client.on('error', (err) => this.drop(err));
        this.client = client;
        return true;
      }
      client.release();
      return false;
    } catch (err) {
      client.release(err as Error);
      throw err;
    }
  }

  private drop(err: Error): void {
    const client = this.client;
    this.client = undefined;
    // Descarta a conexão (não devolve ao pool uma sessão que poderia segurar o lock).
    client?.release(err);
  }

  async release(): Promise<void> {
    const client = this.client;
    if (!client) return;
    this.client = undefined;
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [this.key]);
    } finally {
      client.release(true);
    }
  }
}
