import type { Logger } from 'pino';
import type { Pool, PoolClient } from '../db.js';

export const COMMANDS_CHANNEL = 'lw_bridge_commands';

interface Waiter {
  after: bigint;
  resolve: () => void;
}

export interface CommandWaiter {
  /** Espera até chegar comando com seq > after, o timeout vencer ou o sinal abortar. */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  cancel(): void;
}

/**
 * Escuta o canal NOTIFY `lw_bridge_commands` (disparado por trigger em todo INSERT em
 * bridge_commands, entregue só no COMMIT) numa conexão dedicada e acorda os long-polls.
 *
 * Sem busy loop: quem espera fica parado numa Promise até um NOTIFY, timeout ou abort.
 * Se a conexão LISTEN cair, todos os waiters são acordados (relêem o banco) e a
 * conexão é refeita com backoff; durante a queda, os long-polls degradam para timeout
 * normal — nunca perdem comando, porque a fonte de verdade é sempre o SELECT.
 */
export class PgCommandNotifier {
  private client: PoolClient | undefined;
  private readonly waiters = new Set<Waiter>();
  private closed = false;
  private starting: Promise<void> | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private retryDelay = 250;

  constructor(
    private readonly pool: Pool,
    private readonly logger: Logger,
  ) {}

  start(): Promise<void> {
    this.starting ??= this.connect();
    return this.starting;
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    try {
      const client = await this.pool.connect();
      client.on('notification', (msg) => {
        if (msg.channel !== COMMANDS_CHANNEL) return;
        let seq: bigint | undefined;
        try {
          seq = msg.payload ? BigInt(msg.payload) : undefined;
        } catch {
          seq = undefined;
        }
        this.notify(seq);
      });
      client.on('error', (err) => this.handleDrop(client, err));
      await client.query(`LISTEN ${COMMANDS_CHANNEL}`);
      if (this.closed) {
        client.release();
        return;
      }
      this.client = client;
      this.retryDelay = 250;
      // Pode ter chegado comando enquanto não escutávamos.
      this.notify(undefined);
    } catch (err) {
      this.logger.warn({ err }, 'notifier: falha ao escutar comandos; tentando de novo');
      this.scheduleReconnect();
    }
  }

  private handleDrop(client: PoolClient, err: Error): void {
    if (this.client !== client) return;
    this.logger.warn({ err }, 'notifier: conexão LISTEN caiu');
    this.client = undefined;
    client.release(err);
    this.notify(undefined);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.starting = this.connect();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 5_000);
  }

  /** seq indefinido = acordar todos. */
  notify(seq: bigint | undefined): void {
    for (const w of this.waiters) {
      if (seq === undefined || seq > w.after) {
        this.waiters.delete(w);
        w.resolve();
      }
    }
  }

  /**
   * Registra o interesse ANTES de consultar o banco (evita perder um NOTIFY que chegue
   * entre o SELECT vazio e o início da espera).
   */
  waiter(after: bigint): CommandWaiter {
    let resolveFn: () => void = () => undefined;
    const fired = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    const entry: Waiter = { after, resolve: resolveFn };
    if (this.closed) resolveFn();
    else this.waiters.add(entry);
    const cancel = () => {
      this.waiters.delete(entry);
      entry.resolve();
    };
    return {
      cancel,
      wait: async (timeoutMs, signal) => {
        if (signal?.aborted) return cancel();
        let timer: NodeJS.Timeout | undefined;
        const onAbort = () => cancel();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          await Promise.race([fired, new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, timeoutMs))))]);
        } finally {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.waiters.delete(entry);
        }
      },
    };
  }

  /** true depois de close(): long-polls devem responder vazio na hora, sem consultar. */
  get isClosed(): boolean {
    return this.closed;
  }

  get waiting(): number {
    return this.waiters.size;
  }

  /** Acorda todos os long-polls (respondem vazio) e solta a conexão LISTEN. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.notify(undefined);
    await this.starting?.catch(() => undefined);
    const client = this.client;
    this.client = undefined;
    if (client) {
      await client.query(`UNLISTEN ${COMMANDS_CHANNEL}`).catch(() => undefined);
      client.release();
    }
  }
}
