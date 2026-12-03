import type { Logger } from 'pino';
import type { EventType } from '../bridge/contract.js';
import { withTransaction, type Pool, type PoolClient } from '../db.js';
import type { EventHandlerRegistry, StoredEvent } from './registry.js';

interface EventRow {
  id: string;
  type: EventType;
  payload: StoredEvent['payload'];
  occurred_at: Date;
  ingest_seq: string;
  virtual_time: Date | null;
}

function toStored(row: EventRow): StoredEvent {
  return {
    id: row.id,
    type: row.type,
    payload: row.payload,
    occurred_at: row.occurred_at.toISOString(),
    ingest_seq: BigInt(row.ingest_seq),
    virtual_time: row.virtual_time,
  };
}

/** Lê world_events em ordem de ingestão, em páginas, a partir de afterSeq (exclusivo). */
export async function* readEvents(
  db: Pool | PoolClient,
  opts: { afterSeq?: bigint; untilSeq?: bigint; batchSize?: number } = {},
): AsyncGenerator<StoredEvent> {
  let cursor = opts.afterSeq ?? 0n;
  const batch = opts.batchSize ?? 500;
  for (;;) {
    const { rows } = await db.query<EventRow>(
      `SELECT id, type, payload, occurred_at, ingest_seq, virtual_time
         FROM world_events
        WHERE ingest_seq > $1 AND ($2::bigint IS NULL OR ingest_seq <= $2)
        ORDER BY ingest_seq
        LIMIT $3`,
      [cursor.toString(), opts.untilSeq?.toString() ?? null, batch],
    );
    for (const row of rows) yield toStored(row);
    if (rows.length < batch) return;
    cursor = BigInt(rows[rows.length - 1]!.ingest_seq);
  }
}

export interface ReplayOptions {
  afterSeq?: bigint;
  untilSeq?: bigint;
  batchSize?: number;
  logger: Logger;
}

/**
 * Re-aplica world_events em ordem de ingestão aos handlers marcados `replay: true`
 * (ver EventHandlerRegistry.on). Uso: reconstruir estado derivado depois de apagá-lo
 * (ou de mudar a regra que o calcula). Handlers com efeito externo não são chamados.
 *
 * Tudo roda numa única transação: ou o estado inteiro é reconstruído, ou nada muda.
 * Devolve o último ingest_seq aplicado (0n se não havia eventos).
 */
export async function replayEvents(pool: Pool, registry: EventHandlerRegistry, opts: ReplayOptions): Promise<bigint> {
  return withTransaction(pool, async (client) => {
    let last = opts.afterSeq ?? 0n;
    // Lê pela própria conexão da transação: visão consistente dos eventos durante o replay.
    const pageOpts = {
      afterSeq: opts.afterSeq ?? 0n,
      batchSize: opts.batchSize ?? 500,
      ...(opts.untilSeq === undefined ? {} : { untilSeq: opts.untilSeq }),
    };
    for await (const event of readEvents(client, pageOpts)) {
      await registry.dispatch(event, {
        client,
        causedBy: `event:${event.id}`,
        replay: true,
        enqueueCommand: () => {
          throw new Error('enqueueCommand não é permitido no replay (efeito externo)');
        },
        afterCommit: () => {
          throw new Error('afterCommit não é permitido no replay (efeito externo)');
        },
        log: opts.logger.child({ event_id: event.id, replay: true }),
      });
      last = event.ingest_seq;
    }
    return last;
  });
}
