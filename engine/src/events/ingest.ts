import type { Logger } from 'pino';
import {
  describeZodError,
  eventEnvelopeSchema,
  eventPayloadSchemas,
  isEventType,
  type EventPayload,
  type EventType,
} from '../bridge/contract.js';
import { DeferredCommands } from '../commands/outbox.js';
import type { VirtualClock } from '../clock/clock.js';
import { withTransaction, type Pool, type PoolClient } from '../db.js';
import { correlationFromPayload } from '../observability/log-fields.js';
import type { EngineMetrics } from '../observability/metrics.js';
import type { EventHandlerRegistry, StoredEvent } from './registry.js';

export interface IngestResult {
  accepted: string[];
  duplicates: string[];
  rejected: { id: string | null; reason: string }[];
}

export interface IngestDeps {
  pool: Pool;
  registry: EventHandlerRegistry;
  logger: Logger;
  /** Hora virtual para carimbar world_events.virtual_time (sem relógio: NULL). */
  /**
   * Relógio virtual. Ordem dentro da transação do evento: hora com `peek` (sem lock) no
   * início → INSERT (duplicado encerra aqui, sem tocar no relógio) → handlers → `stamp`
   * (trava world_clock só agora) → comandos (advisory do seq). Sem relógio: virtual_time NULL.
   */
  clock?: Pick<VirtualClock, 'peek' | 'stamp'>;
  /** Contadores em memória da ingestão (GET /v1/admin/metrics). */
  metrics?: Pick<EngineMetrics, 'recordIngest'>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REJECTION_CLASSES = new Set(['invalid_envelope', 'unknown_type', 'invalid_payload']);

/** Classe do motivo de recusa ('invalid_envelope' | 'unknown_type' | 'invalid_payload'), sem o detalhe. */
function rejectionClass(reason: string): string {
  const cls = reason.split(':', 1)[0] ?? '';
  return REJECTION_CLASSES.has(cls) ? cls : 'invalid';
}

// Eventos frequentes e sem efeito de negócio: log de aceite em debug (o resto em info).
const NOISY_EVENTS = new Set<string>(['player.position']);

type Validated = { ok: true; event: Omit<StoredEvent, 'ingest_seq' | 'virtual_time'> } | { ok: false; id: string | null; reason: string };

/** Valida envelope + payload do tipo. Erro de validação é definitivo (rejected). */
export function validateEvent(raw: unknown): Validated {
  const rawId =
    typeof raw === 'object' && raw !== null && typeof (raw as { id?: unknown }).id === 'string'
      ? (raw as { id: string }).id
      : null;
  const envelope = eventEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { ok: false, id: rawId, reason: `invalid_envelope: ${describeZodError(envelope.error)}` };
  const { id, type, occurred_at, payload } = envelope.data;
  if (!isEventType(type)) return { ok: false, id, reason: `unknown_type: ${type}` };
  const parsed = eventPayloadSchemas[type].safeParse(payload);
  if (!parsed.success) return { ok: false, id, reason: `invalid_payload: ${describeZodError(parsed.error)}` };
  return { ok: true, event: { id, type, occurred_at, payload: parsed.data as StoredEvent['payload'] } };
}

type Accepted = Omit<StoredEvent, 'ingest_seq' | 'virtual_time'>;

/**
 * Conversa sem número (presencial): com to_citizen_id, o número que o motor tem para esse NPC vira o
 * to_number gravado (o UUID manda; a ponte pode não ter o NPC no diretório, ou ter um número velho).
 * Filas por NPC, janelas da conversa e relevância seguem pelo número, como no SMS. NPC sem número
 * (ou UUID desconhecido): o to_number da ponte SAI do payload, para um número velho não cair na fila
 * de outro NPC; o agente resolve pelo UUID (raia do UUID) ou ignora.
 */
export async function completeInboundNpc(client: PoolClient, event: Accepted): Promise<Accepted> {
  if (event.type !== 'phone.message.inbound') return event;
  const p = event.payload as EventPayload<'phone.message.inbound'>;
  if (!p.to_citizen_id) return event;
  const { rows } = await client.query<{ phone_number: string | null }>(
    `SELECT phone_number FROM citizens WHERE id = $1 AND kind = 'npc'`,
    [p.to_citizen_id],
  );
  const phone = rows[0]?.phone_number;
  if (phone === p.to_number || (!phone && p.to_number === undefined)) return event;
  if (phone) return { ...event, payload: { ...p, to_number: phone } as StoredEvent['payload'] };
  const { to_number: _stale, ...rest } = p;
  return { ...event, payload: rest as StoredEvent['payload'] };
}

/**
 * Ingestão idempotente de eventos da ponte (contrato §1).
 *
 * Cada evento roda na sua própria transação: INSERT ... ON CONFLICT (id) DO NOTHING e,
 * só se a linha for nova, os handlers de domínio na MESMA transação. Logo:
 *   - evento gravado ⇔ efeitos de domínio aplicados (sem estado "gravado mas não processado");
 *   - reenvio do mesmo id não grava nem reprocessa nada → `duplicates`;
 *   - payload inválido → `rejected` (definitivo, nada gravado).
 * Erro inesperado (banco fora, bug num handler) reverte só aquele evento e é propagado:
 * a rota responde 503 e a ponte reenvia o lote — o que já foi aceito volta como duplicate.
 */
export async function ingestEvents(deps: IngestDeps, rawEvents: readonly unknown[]): Promise<IngestResult> {
  const result: IngestResult = { accepted: [], duplicates: [], rejected: [] };
  for (const raw of rawEvents) {
    const v = validateEvent(raw);
    if (!v.ok) {
      result.rejected.push({ id: v.id, reason: v.reason });
      // id e tipo vêm da ponte e são recusados justamente por não seguirem o contrato: podem ter
      // texto livre. No log só vai o id se for UUID e a CLASSE do motivo (nunca o valor recusado).
      deps.logger.warn(
        { event_id: v.id !== null && UUID_RE.test(v.id) ? v.id : null, reason: rejectionClass(v.reason) },
        'evento recusado (payload fora do contrato)',
      );
      continue;
    }
    let event = v.event;
    const log = deps.logger.child({
      event_id: event.id,
      event_type: event.type,
      caused_by: `event:${event.id}`,
      ...correlationFromPayload(event.payload),
    });
    let afterCommit: (() => void)[] = [];
    const inserted = await withTransaction(deps.pool, async (client) => {
      afterCommit = []; // withTransaction pode refazer a transação (40P01/40001)
      event = await completeInboundNpc(client, v.event);
      const virtualTime = deps.clock ? await deps.clock.peek(client) : null;
      const { rows } = await client.query<{ ingest_seq: string }>(
        `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING
         RETURNING ingest_seq`,
        [event.id, event.type, JSON.stringify(event.payload), event.occurred_at, virtualTime],
      );
      const seq = rows[0]?.ingest_seq;
      if (seq === undefined) return false;
      const stored: StoredEvent = { ...event, ingest_seq: BigInt(seq), virtual_time: virtualTime };
      const deferred = new DeferredCommands();
      await deps.registry.dispatch(stored, {
        client,
        causedBy: `event:${event.id}`,
        replay: false,
        enqueueCommand: (input) => deferred.add(input),
        afterCommit: (fn) => afterCommit.push(fn),
        log,
      });
      // Relógio ANTES dos comandos (ordem de locks única: world_clock → advisory do seq).
      if (deps.clock && virtualTime) await deps.clock.stamp(client, virtualTime);
      const commands = await deferred.flush(client, log);
      const fields = { ingest_seq: seq, commands: commands.length };
      if (NOISY_EVENTS.has(event.type)) log.debug(fields, 'evento aceito');
      else log.info(fields, 'evento aceito');
      return true;
    });
    if (inserted) {
      result.accepted.push(event.id);
      for (const fn of afterCommit) {
        try {
          fn();
        } catch (err) {
          log.error({ err }, 'afterCommit do evento falhou');
        }
      }
    } else {
      result.duplicates.push(event.id);
      log.debug('evento duplicado (já gravado)');
    }
  }
  deps.metrics?.recordIngest(result.accepted.length, result.duplicates.length, result.rejected.length);
  return result;
}

/** Handlers padrão (por ora só registram em log); os lotes de domínio plugam os seus. */
export function registerLoggingHandlers(registry: EventHandlerRegistry, types: readonly EventType[]): void {
  for (const type of types) {
    registry.on(type, 'log', async (event, ctx) => {
      ctx.log.debug({ ingest_seq: event.ingest_seq.toString() }, 'evento recebido');
    });
  }
}
