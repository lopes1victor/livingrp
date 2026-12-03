import { performance } from 'node:perf_hooks';
import type { Pool, PoolClient } from '../db.js';

/** Fonte de tempo real monotônica, em ms. Injetável nos testes. */
export type MonotonicNow = () => number;

export interface ClockOptions {
  /** Segundos virtuais por segundo real (LW_TIME_SCALE). */
  scale: number;
  /** Relógio real monotônico (padrão: performance.now). */
  realNow?: MonotonicNow;
}

/**
 * Relógio virtual do mundo.
 *
 * virtual(t) = âncora_virtual + (t − âncora_real) × escala, com t vindo de um relógio
 * monotônico (performance.now): mudar a hora do Windows não faz o mundo pular.
 *
 * Persistência (world_clock, linha única): `checkpoint()` grava a hora virtual atual
 * com GREATEST (nunca recua). Na retomada (`resume`) o relógio parte do maior valor
 * entre o checkpoint, o último tick registrado e o maior virtual_time carimbado num
 * evento — assim nunca volta para trás de algo já gravado, mesmo após queda sem
 * checkpoint final. Além disso, todo carimbo de hora virtual (stamp) e o trigger da
 * migração 0006 avançam world_clock na transação de quem grava, então a retomada fica
 * >= qualquer hora virtual gravada. O tempo em que o motor ficou desligado NÃO é contado (o mundo
 * pausa junto com o motor): sem salto ao religar.
 */
export class VirtualClock {
  private anchorVirtualMs: number;
  private anchorReal: number;
  private lastReturnedMs: number;
  private readonly realNow: MonotonicNow;
  private scaleValue: number;

  private constructor(virtualMs: number, opts: ClockOptions) {
    this.realNow = opts.realNow ?? (() => performance.now());
    this.scaleValue = opts.scale;
    this.anchorVirtualMs = virtualMs;
    this.anchorReal = this.realNow();
    this.lastReturnedMs = virtualMs;
  }

  /** Lê a hora virtual persistida e devolve um relógio que continua dali. */
  static async resume(pool: Pool, opts: ClockOptions): Promise<VirtualClock> {
    if (!(opts.scale > 0) || !Number.isFinite(opts.scale)) {
      throw new Error('escala do relógio deve ser positiva');
    }
    const { rows } = await pool.query<{ resume_at: Date }>(
      `UPDATE world_clock
          SET virtual_time = GREATEST(
                virtual_time,
                (SELECT max(last_virtual_time) FROM world_ticks),
                (SELECT max(virtual_time) FROM world_events)),
              time_scale = $1,
              updated_at = now()
        WHERE id
        RETURNING virtual_time AS resume_at`,
      [opts.scale],
    );
    const resumeAt = rows[0]?.resume_at;
    if (!resumeAt) throw new Error('world_clock ausente (rode as migrações)');
    return new VirtualClock(resumeAt.getTime(), opts);
  }

  get scale(): number {
    return this.scaleValue;
  }

  /** Hora virtual atual em ms desde a época (monotônica não decrescente). */
  nowMs(): number {
    const computed = this.anchorVirtualMs + (this.realNow() - this.anchorReal) * this.scaleValue;
    // Arredonda para ms (precisão do timestamptz é µs, mas Date é ms).
    const ms = Math.floor(computed);
    if (ms > this.lastReturnedMs) this.lastReturnedMs = ms;
    return this.lastReturnedMs;
  }

  now(): Date {
    return new Date(this.nowMs());
  }

  /** Muda a escala daqui para frente, sem salto. */
  setScale(scale: number): void {
    if (!(scale > 0) || !Number.isFinite(scale)) throw new Error('escala do relógio deve ser positiva');
    this.anchorVirtualMs = this.nowMs();
    this.anchorReal = this.realNow();
    this.scaleValue = scale;
  }

  /** Quanto tempo real (ms) falta para a hora virtual chegar a `virtualMs`. */
  realMsUntil(virtualMs: number): number {
    return Math.max(0, (virtualMs - this.nowMs()) / this.scaleValue);
  }

  /**
   * Carimbo de hora virtual para gravar NA transação `client`. TODO módulo que grava hora
   * virtual (eventos, ledger, pedidos de dinheiro, memórias, tarefas...) deve obtê-la
   * daqui, dentro da própria transação: o carimbo avança world_clock (monotônico, só
   * quando está à frente) junto com o dado, então a retomada após uma queda nunca fica
   * antes de algo já gravado. Se o relógio persistido estiver à frente deste (outra
   * instância), este relógio salta para ele e o carimbo nunca é menor que o persistido.
   * O banco repete a regra por trigger (migração 0006) como rede de segurança.
   */
  async stamp(client: PoolClient): Promise<Date> {
    const now = new Date(this.nowMs());
    const advanced = await client.query(
      `UPDATE world_clock SET virtual_time = $1, updated_at = now() WHERE id AND virtual_time < $1`,
      [now],
    );
    if (advanced.rowCount === 1) return now;
    const { rows } = await client.query<{ virtual_time: Date }>('SELECT virtual_time FROM world_clock WHERE id');
    const persisted = rows[0]?.virtual_time;
    if (persisted && persisted.getTime() > now.getTime()) {
      this.advanceTo(persisted.getTime());
      return persisted;
    }
    return now;
  }

  /** Salta para frente (nunca para trás) até virtualMs. */
  private advanceTo(virtualMs: number): void {
    if (virtualMs <= this.nowMs()) return;
    this.anchorVirtualMs = virtualMs;
    this.anchorReal = this.realNow();
    this.lastReturnedMs = virtualMs;
  }

  /**
   * Persiste a hora virtual atual (nunca recua) e devolve o valor persistido (o maior
   * entre o deste relógio e o já gravado). Aceita um client para rodar numa transação.
   */
  async checkpoint(db: Pool | PoolClient): Promise<Date> {
    const now = this.now();
    const { rows } = await db.query<{ virtual_time: Date }>(
      `UPDATE world_clock
          SET virtual_time = GREATEST(virtual_time, $1::timestamptz), updated_at = now()
        WHERE id
        RETURNING virtual_time`,
      [now],
    );
    return rows[0]?.virtual_time ?? now;
  }
}
