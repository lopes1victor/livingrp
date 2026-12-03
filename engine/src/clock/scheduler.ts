import type { Logger } from 'pino';
import type { CommandType } from '../bridge/contract.js';
import { DeferredCommands, type EnqueueInput } from '../commands/outbox.js';
import { withTransaction, type Pool, type PoolClient } from '../db.js';
import type { EngineMetrics } from '../observability/metrics.js';
import type { VirtualClock } from './clock.js';

export const TICK_KINDS = ['fast', 'medium', 'slow', 'demographic'] as const;
export type TickKind = (typeof TICK_KINDS)[number];

/** Intervalos de cada tipo de tick, em segundos VIRTUAIS. */
export type TickIntervals = Record<TickKind, number>;

export interface TickContext {
  client: PoolClient;
  kind: TickKind;
  /** Número do tick: floor(hora_virtual_ms / intervalo_ms). */
  tickNo: bigint;
  /** Instante virtual que o tick representa (tickNo × intervalo). */
  virtualTime: Date;
  /** Valor para caused_by dos efeitos do tick. */
  causedBy: string;
  /**
   * Enfileira comando para a ponte, gravado no FIM da transação do tick (depois de todos
   * os handlers): o lock de seq não fica retido durante o trabalho do tick.
   */
  enqueueCommand: <T extends CommandType>(input: EnqueueInput<T>) => void;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}

export type TickHandler = (ctx: TickContext) => Promise<void>;

/** Registro de handlers por tipo de tick. Outros lotes (rotina, salário...) plugam aqui. */
export class TickRegistry {
  private readonly handlers = new Map<TickKind, { name: string; fn: TickHandler }[]>();

  register(kind: TickKind, name: string, fn: TickHandler): void {
    const list = this.handlers.get(kind) ?? [];
    if (list.some((h) => h.name === name)) throw new Error(`handler de tick duplicado: ${kind}/${name}`);
    list.push({ name, fn });
    this.handlers.set(kind, list);
  }

  handlersFor(kind: TickKind): readonly { name: string; fn: TickHandler }[] {
    return this.handlers.get(kind) ?? [];
  }
}

export interface TickRun {
  kind: TickKind;
  tickNo: bigint;
  virtualTime: Date;
}

export interface SchedulerOptions {
  pool: Pool;
  clock: VirtualClock;
  registry: TickRegistry;
  intervals: TickIntervals;
  logger: Logger;
  /**
   * Eleição de um único agendador entre instâncias do MESMO mundo (ex.: PgLeaderLock).
   * Sem ela, toda instância roda (o CAS em world_ticks continua garantindo uma vez só).
   */
  lease?: { acquireOrRenew(): Promise<boolean>; release(): Promise<void>; readonly isHeld: boolean };
  /** Máximo de ticks atrasados executados por tipo a cada passada (padrão 100). */
  maxCatchUp?: number;
  /** Intervalo de checkpoint do relógio, em ms reais (padrão 1000). */
  checkpointMs?: number;
  /** Maior espera entre passadas, em ms reais (padrão 1000). */
  maxSleepMs?: number;
  /** Duração e atraso de cada tick (GET /v1/admin/metrics). */
  metrics?: Pick<EngineMetrics, 'recordTick'>;
}

const toMs = (seconds: number) => BigInt(Math.round(seconds * 1000));

/**
 * Agendador de ticks em tempo virtual.
 *
 * Garantia de exatamente-uma-vez por (tipo, número): o tick N só roda numa transação
 * que faz `UPDATE world_ticks SET last_tick_no = N WHERE last_tick_no = N-1`; os
 * handlers rodam na mesma transação. Se a transação falha, nada do tick fica; se
 * outra instância já rodou, o UPDATE não casa e o tick é pulado. Reiniciar o motor
 * continua do último tick registrado — sem duplicar e sem pular (ticks atrasados são
 * recuperados em ordem, até `maxCatchUp` por passada).
 *
 * Não é busy loop: entre passadas dorme até o próximo limite de tick (convertido para
 * tempo real pela escala), limitado a `maxSleepMs`.
 */
export class TickScheduler {
  private readonly maxCatchUp: number;
  private readonly checkpointMs: number;
  private readonly maxSleepMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private loopPromise: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private lastCheckpoint = 0;
  private initialized = false;

  constructor(private readonly opts: SchedulerOptions) {
    for (const kind of TICK_KINDS) {
      if (!(opts.intervals[kind] > 0)) throw new Error(`intervalo de tick inválido: ${kind}`);
    }
    this.maxCatchUp = opts.maxCatchUp ?? 100;
    this.checkpointMs = opts.checkpointMs ?? 1000;
    this.maxSleepMs = opts.maxSleepMs ?? 1000;
  }

  /**
   * Garante as linhas de world_ticks (semeadas pela migração 0002; o INSERT aqui só cobre
   * banco mexido à mão) e aplica o intervalo configurado: mudança de intervalo re-baseia o
   * contador sem pular nem repetir.
   */
  private async ensureRows(): Promise<void> {
    if (this.initialized) return;
    await withTransaction(this.opts.pool, async (client) => {
      for (const kind of TICK_KINDS) {
        const intervalMs = toMs(this.opts.intervals[kind]);
        await client.query(
          `INSERT INTO world_ticks (kind, interval_ms) VALUES ($1, $2) ON CONFLICT (kind) DO NOTHING`,
          [kind, intervalMs.toString()],
        );
        // Intervalo mudou: o próximo tick passa a ser o primeiro limite do novo intervalo
        // depois do último instante já processado.
        await client.query(
          `UPDATE world_ticks
              SET last_tick_no = CASE WHEN last_virtual_time IS NULL THEN NULL
                    ELSE floor((extract(epoch FROM last_virtual_time) * 1000) / $2::numeric)::bigint END,
                  interval_ms = $2
            WHERE kind = $1 AND interval_ms <> $2`,
          [kind, intervalMs.toString()],
        );
      }
    });
    this.initialized = true;
  }

  /** Executa todos os ticks vencidos uma vez. Devolve os ticks efetivamente executados por esta instância. */
  async runDue(): Promise<TickRun[]> {
    await this.ensureRows();
    const ran: TickRun[] = [];
    for (const kind of TICK_KINDS) {
      const intervalMs = toMs(this.opts.intervals[kind]);
      const current = BigInt(this.opts.clock.nowMs()) / intervalMs;
      const { rows } = await this.opts.pool.query<{ last_tick_no: string | null }>(
        'SELECT last_tick_no FROM world_ticks WHERE kind = $1',
        [kind],
      );
      const lastRaw = rows[0]?.last_tick_no ?? null;
      // Primeira execução: começa no tick corrente (não retroage até a época).
      let next = lastRaw === null ? current : BigInt(lastRaw) + 1n;
      let budget = this.maxCatchUp;
      while (next <= current && budget-- > 0) {
        const done = await this.runTick(kind, next, lastRaw === null && next === current ? null : next - 1n, intervalMs);
        if (!done) break; // outra instância avançou; relê na próxima passada
        ran.push(done);
        next += 1n;
      }
    }
    return ran;
  }

  private async runTick(kind: TickKind, tickNo: bigint, expectedPrev: bigint | null, intervalMs: bigint): Promise<TickRun | null> {
    const virtualTime = new Date(Number(tickNo * intervalMs));
    const causedBy = `tick:${kind}:${tickNo}`;
    const log = this.opts.logger.child({ tick: kind, tick_no: tickNo.toString(), caused_by: causedBy });
    // Atraso: quanto tempo REAL depois do limite do tick a execução começou (catch-up incluso).
    const lagMs = Math.max(0, (this.opts.clock.nowMs() - Number(tickNo * intervalMs)) / this.opts.clock.scale);
    const started = performance.now();
    let run: TickRun | null;
    try {
      run = await this.runTickTx(kind, tickNo, expectedPrev, virtualTime, causedBy, log);
    } catch (err) {
      this.opts.metrics?.recordTick(kind, tickNo, performance.now() - started, lagMs, false);
      log.error({ err, lag_ms: Math.round(lagMs) }, 'tick falhou (refeito na próxima passada)');
      throw err;
    }
    if (run) {
      const durationMs = performance.now() - started;
      this.opts.metrics?.recordTick(kind, tickNo, durationMs, lagMs, true);
      const fields = { duration_ms: Math.round(durationMs), lag_ms: Math.round(lagMs) };
      // Atraso maior que o próprio intervalo (em tempo real): o motor não está dando conta.
      if (lagMs > Number(intervalMs) / this.opts.clock.scale) log.warn(fields, 'tick atrasado');
      else log.debug(fields, 'tick executado');
    }
    return run;
  }

  private async runTickTx(
    kind: TickKind,
    tickNo: bigint,
    expectedPrev: bigint | null,
    virtualTime: Date,
    causedBy: string,
    log: Logger,
  ): Promise<TickRun | null> {
    return withTransaction(this.opts.pool, async (client) => {
      const claimed = await client.query(
        `UPDATE world_ticks
            SET last_tick_no = $2, last_virtual_time = $3, last_run_at = now()
          WHERE kind = $1 AND last_tick_no IS NOT DISTINCT FROM $4`,
        [kind, tickNo.toString(), virtualTime, expectedPrev === null ? null : expectedPrev.toString()],
      );
      if (claimed.rowCount !== 1) return null;
      const deferred = new DeferredCommands();
      const ctx: TickContext = {
        client,
        kind,
        tickNo,
        virtualTime,
        causedBy,
        enqueueCommand: (input) => deferred.add(input),
        log,
      };
      for (const handler of this.opts.registry.handlersFor(kind)) {
        await handler.fn(ctx);
      }
      // Ordem de locks única: relógio (checkpoint) ANTES dos comandos (advisory do seq).
      await this.opts.clock.checkpoint(client);
      await deferred.flush(client, log);
      return { kind, tickNo, virtualTime };
    });
  }

  /** Tempo real (ms) até o próximo limite de qualquer tipo de tick. */
  private msUntilNextBoundary(): number {
    const now = BigInt(this.opts.clock.nowMs());
    let min = Number.POSITIVE_INFINITY;
    for (const kind of TICK_KINDS) {
      const intervalMs = toMs(this.opts.intervals[kind]);
      const nextBoundary = (now / intervalMs + 1n) * intervalMs;
      min = Math.min(min, this.opts.clock.realMsUntil(Number(nextBoundary)));
    }
    return min;
  }

  private async pass(): Promise<void> {
    // Checkpoint independe da liderança: toda instância persiste o próprio relógio
    // (GREATEST: nunca recua), então perder a eleição nunca perde tempo virtual.
    if (performance.now() - this.lastCheckpoint >= this.checkpointMs) {
      await this.opts.clock.checkpoint(this.opts.pool);
      this.lastCheckpoint = performance.now();
    }
    let leader = true;
    if (this.opts.lease) {
      try {
        leader = await this.opts.lease.acquireOrRenew();
      } catch (err) {
        // Eleição indisponível: segue sem ela; o CAS em world_ticks evita duplicar.
        this.opts.logger.warn({ err }, 'agendador: eleição indisponível, rodando sem líder');
      }
    }
    if (leader) await this.runDue();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.pass();
      } catch (err) {
        this.opts.logger.error({ err }, 'agendador: falha numa passada (tenta de novo)');
      }
      if (!this.running) break;
      const sleep = Math.max(5, Math.min(this.maxSleepMs, this.msUntilNextBoundary() + 1));
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        this.timer = setTimeout(resolve, sleep);
      });
    }
  }

  /** Para o loop, grava o checkpoint final do relógio e libera o lease. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
    await this.loopPromise;
    try {
      await this.opts.clock.checkpoint(this.opts.pool);
    } finally {
      await this.opts.lease?.release().catch(() => undefined);
    }
  }
}
