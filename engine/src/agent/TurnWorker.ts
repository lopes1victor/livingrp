// Worker de turno do agente (ADR 0004 §4.1 e §4.5; pendência do C3, PER-04).
//
// Fila: os phone.message.inbound de world_events ainda sem decisão nem marcador terminal
// (PENDING_INBOUND_SQL), dentro da janela LW_AGENT_INBOUND_MAX_AGE_S. Nada vive só em memória:
// a fila se reconstrói de world_events a cada varredura, então reiniciar o motor (ou cair no
// meio de um turno) não perde mensagem. A ingestão só acorda o worker depois do COMMIT do
// evento (ctx.afterCommit); a varredura periódica cobre outras instâncias e acordar perdido.
//
// Ordem por cidadão: os eventos são agrupados por número do NPC (to_number, 1:1 com o NPC; a ingestão
// o completa nas conversas presenciais por to_citizen_id, e o NPC sem número fica na raia do UUID) na
// ordem de ingest_seq; cada grupo roda em série e para no primeiro que não andar (erro
// transitório ou deferred), para nenhuma mensagem posterior passar à frente. Entre instâncias,
// o AgentService confere de novo dentro do lock do NPC (mensagem anterior pendente ⇒ deferred).
// Grupos de NPCs diferentes rodam em paralelo até LW_AGENT_WORKER_CONCURRENCY.
//
// Respostas: decisões com replied_at NULL (o motor caiu entre a decisão e a resposta) são
// recompostas a partir da decisão gravada, sem reparsear, antes dos turnos novos.
import type { Logger } from 'pino';
import { withTransaction, type Pool } from '../db.js';
import type { EventHandlerRegistry } from '../events/registry.js';
import { INBOUND_LOCK_CLASS, PENDING_INBOUND_SQL, type AgentService } from './DecisionCommitter.js';

/** Classe do advisory lock da varredura de mensagens velhas (uma instância por vez). */
const STALE_SWEEP_LOCK_CLASS = 4102;

export interface TurnWorkerOptions {
  /** LW_AGENT_WORKER_POLL_MS: varredura periódica da fila. */
  pollMs: number;
  /** LW_AGENT_WORKER_CONCURRENCY: NPCs atendidos em paralelo. */
  concurrency: number;
  /** Máximo de eventos/respostas lidos por varredura. */
  batch?: number;
  /** Primeira espera de um NPC depois de erro transitório ou deferred (dobra até maxBackoffMs). */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Intervalo da varredura de mensagens velhas demais (padrão 60 s). */
  sweepMs?: number;
}

export interface TurnWorkerDeps {
  pool: Pool;
  agent: AgentService;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}

interface Backoff {
  until: number;
  delay: number;
}

export class AgentTurnWorker {
  private readonly lanes = new Map<string, Promise<void>>();
  /** Eventos com turno em andamento nesta instância (a varredura de velhas não os marca). */
  private readonly inFlight = new Set<string>();
  private readonly backoff = new Map<string, Backoff>();
  private pumping: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  /** Esperas de backoff pendentes (setTimeout → kick); canceladas no stop() e no fim do drain(). */
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private readonly batch: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(
    private readonly deps: TurnWorkerDeps,
    private readonly opts: TurnWorkerOptions,
  ) {
    this.batch = opts.batch ?? 200;
    this.backoffMs = opts.backoffMs ?? 250;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  }

  /** A ingestão do phone.message.inbound só acorda o worker, depois do COMMIT do evento. */
  register(events: EventHandlerRegistry): void {
    events.on('phone.message.inbound', 'agent', async (_event, ctx) => {
      ctx.afterCommit(() => this.kick());
    });
  }

  /** Marca as mensagens velhas demais, acorda e liga a varredura periódica. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.sweepStale();
    this.kick();
    this.timer = setInterval(() => this.kick(), this.opts.pollMs);
    this.timer.unref();
    // Também periódica: sem ela, mensagens que envelhecem com o motor no ar só sairiam da fila
    // ao serem tocadas pelo turno (e a consulta da fila carregaria o histórico).
    this.sweepTimer = setInterval(() => {
      this.sweepStale().catch((err: unknown) => this.deps.logger.warn({ err }, 'agente: varredura de mensagens velhas falhou'));
    }, this.opts.sweepMs ?? 60_000);
    this.sweepTimer.unref();
  }

  /** Para de pegar trabalho novo e espera os turnos em andamento terminarem. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    this.clearRetryTimers();
    await this.idle();
    // Um turno que terminou durante a espera pode ter agendado outra.
    this.clearRetryTimers();
  }

  /** Agenda um kick depois de `ms` (backoff), guardando o timer para poder cancelá-lo. */
  private retryLater(ms: number): void {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.retryTimers.delete(t);
      this.kick();
    }, ms);
    t.unref();
    this.retryTimers.add(t);
  }

  private clearRetryTimers(): void {
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
  }

  /** Pede uma varredura (coalescida: no máximo uma rodando e uma na fila). */
  kick(): void {
    if (this.stopped) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = this.pumpLoop().finally(() => {
      this.pumping = null;
    });
  }

  /**
   * Testes e ferramentas: processa até a fila esvaziar (sem esperar a varredura periódica),
   * ignorando as esperas de backoff. Falha se ainda houver pendência depois do prazo.
   */
  async drain(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this.backoff.clear();
      this.kick();
      await this.idle();
      const pending = await this.pendingCounts();
      if (pending.inbound === 0 && pending.replies === 0) {
        // Fila vazia: as esperas de backoff agendadas durante o drain não têm mais o que fazer.
        // Sem cancelá-las, uma delas acordaria o worker mais tarde e varreria a fila no meio de
        // outro trabalho (nos testes, decidindo o evento de outro teste com este parser).
        this.clearRetryTimers();
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`agente: fila não esvaziou (${pending.inbound} mensagens, ${pending.replies} respostas)`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** Mensagens e respostas pendentes (fila reconstruída de world_events/agent_decisions). */
  async pendingCounts(): Promise<{ inbound: number; replies: number }> {
    const { rows } = await this.deps.pool.query<{ inbound: number; replies: number }>(
      `SELECT (SELECT count(*)::int FROM world_events e
                WHERE e.type = 'phone.message.inbound' AND e.received_at >= now() - make_interval(secs => $1)
                  AND ${PENDING_INBOUND_SQL}) AS inbound,
              (SELECT count(*)::int FROM agent_decisions WHERE replied_at IS NULL AND reply_target IS NOT NULL) AS replies`,
      [this.deps.agent.inboundMaxAgeS],
    );
    return rows[0]!;
  }

  private async idle(): Promise<void> {
    while (this.pumping || this.lanes.size > 0) {
      await Promise.allSettled([this.pumping, ...this.lanes.values()]);
    }
  }

  private async pumpLoop(): Promise<void> {
    do {
      this.again = false;
      try {
        await this.pump();
      } catch (err) {
        this.deps.logger.warn({ err }, 'agente: varredura da fila de turnos falhou; tentando na próxima');
      }
    } while (this.again && !this.stopped);
  }

  private async pump(): Promise<void> {
    // 1) Respostas que ficaram para trás (reinício entre a decisão e a resposta). Cada uma roda na
    //    raia do NPC (número de origem da resposta = número do NPC): nunca ao mesmo tempo que o
    //    turno dele (que pode estar compondo essa mesma resposta pelo LLM) e sem segurar esta
    //    varredura enquanto o LLM responde. Respostas com composição reivindicada e válida ficam de
    //    fora (outra raia ou instância está compondo).
    const replies = await this.deps.pool.query<{ id: string; lane: string }>(
      `SELECT id, COALESCE(NULLIF(reply_target->>'from_number', ''), citizen_id::text) AS lane FROM agent_decisions
        WHERE replied_at IS NULL AND reply_target IS NOT NULL
          AND NOT (reply_target ? 'composing_at'
                   AND (reply_target->>'composing_at')::timestamptz >= now() - make_interval(secs => $2))
        ORDER BY created_at, id LIMIT $1`,
      [this.batch, this.deps.agent.composeClaimS],
    );
    const replyLanes = new Map<string, string[]>();
    for (const r of replies.rows) {
      const list = replyLanes.get(r.lane) ?? [];
      list.push(r.id);
      replyLanes.set(r.lane, list);
    }
    for (const [lane, ids] of replyLanes) {
      if (this.stopped) return;
      if (this.lanes.has(lane)) continue; // o turno do NPC está rodando; ao terminar, nova varredura
      if (this.lanes.size >= this.opts.concurrency) break;
      const run = this.runReplies(ids).finally(() => {
        this.lanes.delete(lane);
        this.kick();
      });
      this.lanes.set(lane, run);
    }

    // 2) Mensagens sem turno, agrupadas por NPC na ordem de ingestão.
    const { rows } = await this.deps.pool.query<{ id: string; lane: string }>(
      `SELECT e.id, COALESCE(e.payload->>'to_number', e.payload->>'to_citizen_id') AS lane
         FROM world_events e
        WHERE e.type = 'phone.message.inbound' AND e.received_at >= now() - make_interval(secs => $1)
          AND ${PENDING_INBOUND_SQL}
        ORDER BY e.ingest_seq
        LIMIT $2`,
      [this.deps.agent.inboundMaxAgeS, this.batch],
    );
    const byLane = new Map<string, string[]>();
    for (const r of rows) {
      const list = byLane.get(r.lane) ?? [];
      list.push(r.id);
      byLane.set(r.lane, list);
    }
    const now = Date.now();
    for (const [lane, ids] of byLane) {
      if (this.stopped) return;
      if (this.lanes.has(lane)) continue; // em andamento; ao terminar, nova varredura
      const b = this.backoff.get(lane);
      if (b && b.until > now) continue;
      if (this.lanes.size >= this.opts.concurrency) break; // um grupo que terminar acorda de novo
      const run = this.runLane(lane, ids).finally(() => {
        this.lanes.delete(lane);
        this.kick();
      });
      this.lanes.set(lane, run);
    }
  }

  /** Respostas pendentes de um NPC, em ordem; erro deixa para a próxima varredura. */
  private async runReplies(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (this.stopped) return;
      try {
        await this.deps.agent.deliverReply(id);
      } catch (err) {
        this.deps.logger.warn({ err, decision_id: id, caused_by: `decision:${id}` }, 'agente: resposta pendente falhou; tentando depois');
        this.retryLater(this.backoffMs);
        return;
      }
    }
  }

  /** Um NPC: em série, na ordem; para no primeiro que não andar (a ordem nunca se inverte). */
  private async runLane(lane: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      if (this.stopped) return;
      try {
        this.inFlight.add(id);
        const r = await this.deps.agent.processInbound(id).finally(() => this.inFlight.delete(id));
        if (r.status === 'deferred') {
          this.delay(lane);
          return;
        }
      } catch (err) {
        this.deps.logger.warn({ err, event_id: id, caused_by: `event:${id}` }, 'agente: turno com erro transitório; tentando depois');
        this.delay(lane);
        return;
      }
    }
    this.backoff.delete(lane);
  }

  private delay(lane: string): void {
    const prev = this.backoff.get(lane);
    const delay = prev ? Math.min(prev.delay * 2, this.maxBackoffMs) : this.backoffMs;
    this.backoff.set(lane, { until: Date.now() + delay, delay });
    // Sem isto, o NPC só seria tentado de novo na próxima varredura periódica.
    this.retryLater(delay);
  }

  /**
   * Mensagem que ficou sem turno além da janela não é mais respondida (resposta fora de hora
   * confunde o jogador): marcador agent.inbound_ignored com reason inbound_stale, o que a tira
   * da fila. Uma instância por vez (advisory lock), num só comando.
   */
  async sweepStale(): Promise<number> {
    return withTransaction(this.deps.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, 0)', [STALE_SWEEP_LOCK_CLASS]);
      // 1) Candidatos, menos os com turno em andamento nesta instância.
      const cand = await client.query<{ id: string }>(
        `SELECT e.id FROM world_events e
          WHERE e.type = 'phone.message.inbound' AND e.received_at < now() - make_interval(secs => $1)
            AND NOT (e.id = ANY($2::uuid[]))
            AND ${PENDING_INBOUND_SQL}
          LIMIT $3`,
        [this.deps.agent.inboundMaxAgeS, [...this.inFlight], this.batch],
      );
      if (cand.rows.length === 0) return 0;
      // 2) Lock do evento (o mesmo do turno), sem esperar: evento cujo turno está numa transação
      //    (roteamento, decisão ou falha) fica para a próxima varredura.
      const locked = await client.query<{ id: string }>(
        `SELECT id FROM unnest($2::uuid[]) AS id WHERE pg_try_advisory_xact_lock($1, hashtext(id::text))`,
        [INBOUND_LOCK_CLASS, cand.rows.map((r) => r.id)],
      );
      if (locked.rows.length === 0) return 0;
      // 3) Já com os locks, outro comando (snapshot novo) confere de novo se segue pendente.
      const { rowCount } = await client.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, caused_by)
         SELECT gen_random_uuid(), 'agent.inbound_ignored', jsonb_build_object('reason', 'inbound_stale'), now(), 'event:' || e.id::text
           FROM world_events e
          WHERE e.id = ANY($1::uuid[]) AND e.type = 'phone.message.inbound'
            AND ${PENDING_INBOUND_SQL}`,
        [locked.rows.map((r) => r.id)],
      );
      if (rowCount) this.deps.logger.warn({ count: rowCount }, 'agente: mensagens velhas demais marcadas sem resposta');
      return rowCount ?? 0;
    });
  }
}
