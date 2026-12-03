import type { Logger } from 'pino';
import type { EventPayload, EventType } from '../bridge/contract.js';
import type { CommandType } from '../bridge/contract.js';
import type { EnqueueInput } from '../commands/outbox.js';
import type { PoolClient } from '../db.js';

/** Evento já validado e gravado em world_events. */
export interface StoredEvent<T extends EventType = EventType> {
  id: string;
  type: T;
  occurred_at: string;
  payload: EventPayload<T>;
  ingest_seq: bigint;
  virtual_time: Date | null;
}

export interface EventHandlerContext {
  /** Conexão da transação do evento: tudo que o handler gravar é atômico com o evento. */
  client: PoolClient;
  /** Valor para caused_by dos efeitos: `event:<id>`. */
  causedBy: string;
  /** true quando chamado por replayEvents (reconstrução), não por ingestão ao vivo. */
  replay: boolean;
  /**
   * Enfileira um comando para a ponte, gravado no FIM da transação do evento (depois de
   * todos os handlers), para segurar o lock de seq o mínimo possível. Proibido no replay.
   */
  enqueueCommand: <T extends CommandType>(input: EnqueueInput<T>) => void;
  /**
   * Agenda uma função para DEPOIS do COMMIT do evento (ex.: acordar um worker que lê o que esta
   * transação gravou). Não roda se a transação reverter. Proibido no replay.
   */
  afterCommit: (fn: () => void) => void;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}

export type EventHandler<T extends EventType = EventType> = (
  event: StoredEvent<T>,
  ctx: EventHandlerContext,
) => Promise<void>;

export interface HandlerOptions {
  /**
   * Se o handler roda no replay. Padrão false: handlers com efeito externo (enfileirar
   * comando físico, cobrar dinheiro) NUNCA devem rodar de novo numa reconstrução.
   * Marque true só para handlers que apenas recalculam estado derivado e são idempotentes.
   */
  replay?: boolean;
}

interface Registered {
  name: string;
  fn: EventHandler<never>;
  replay: boolean;
}

/**
 * Registro de handlers de domínio por tipo de evento. Os handlers são chamados em
 * ordem de registro, dentro da transação que grava o evento (ver ingest.ts).
 */
export class EventHandlerRegistry {
  private readonly handlers = new Map<EventType, Registered[]>();

  on<T extends EventType>(type: T, name: string, fn: EventHandler<T>, opts: HandlerOptions = {}): void {
    const list = this.handlers.get(type) ?? [];
    if (list.some((h) => h.name === name)) throw new Error(`handler de evento duplicado: ${type}/${name}`);
    list.push({ name, fn: fn as EventHandler<never>, replay: opts.replay ?? false });
    this.handlers.set(type, list);
  }

  handlersFor(type: EventType, mode: 'live' | 'replay' = 'live'): readonly Registered[] {
    const list = this.handlers.get(type) ?? [];
    return mode === 'replay' ? list.filter((h) => h.replay) : list;
  }

  async dispatch(event: StoredEvent, ctx: EventHandlerContext): Promise<void> {
    for (const handler of this.handlersFor(event.type, ctx.replay ? 'replay' : 'live')) {
      await (handler.fn as EventHandler)(event, ctx);
    }
  }
}
