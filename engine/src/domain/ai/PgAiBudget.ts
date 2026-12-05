// Orçamento de IA persistente (ADR 0004 §10; voz do ADR 0005 §4; plano do ADR 0007 §4.5).
// - Reserva atômica ANTES da chamada: upsert da linha de cada escopo do período e
//   `UPDATE … WHERE used + est <= cap` em ordem fixa, numa transação. Qualquer escopo sem
//   saldo ⇒ rollback e `null` (o chamador recai nas regras).
// - commit troca o estimado pelo uso real; commitEstimated fica com o estimado; release devolve.
//   Os três só agem sobre reserva `reserved` (idempotentes) e tocam os escopos na mesma ordem.
import type { Pool, PoolClient } from '../../db.js';
import { withTransaction } from '../../db.js';
import type { TickRegistry } from '../../clock/scheduler.js';
import {
  estimateMicroUsd,
  type AiBudget,
  type AiPrices,
  type AiReservation,
  type AiReservationRequest,
  type AiUsage,
} from '../agent/budget/AiBudget.js';

export interface VoicePrices {
  /** LW_TTS_PRICE_PER_KCHAR_USD */
  ttsPerKCharUsd: number;
  /** LW_STT_PRICE_PER_MIN_USD */
  sttPerMinUsd: number;
}

export interface PgAiBudgetOptions {
  /** LW_AI_TOKENS_PER_NPC_PER_DAY (0 = sem teto). */
  tokensPerNpcPerDay: number;
  /** LW_AI_MONTHLY_TOKENS (0 = sem teto). */
  monthlyTokens: number;
  /** LW_AI_MONTHLY_BUDGET_USD em micro-USD (0 = sem teto). */
  monthlyMicroUsd: number;
  /** LW_AI_PLAN_MONTHLY_BUDGET_USD em micro-USD e LW_AI_PLAN_MONTHLY_TOKENS (ADR 0007). */
  planMonthlyMicroUsd: number;
  planMonthlyTokens: number;
  /**
   * LW_AI_DIRECTOR_MONTHLY_BUDGET_USD em micro-USD (ADR 0015 §8.1), já limitado ao teto do plano.
   * Sem ele (ou 0), a reserva do diretor é recusada (falha fechada).
   */
  directorMonthlyMicroUsd?: number;
  /** LW_VOICE_MONTHLY_BUDGET_USD e LW_VOICE_PLAYER_DAILY_USD em micro-USD (ADR 0005). */
  voiceMonthlyMicroUsd: number;
  voicePlayerDailyMicroUsd: number;
  prices: AiPrices;
  voicePrices: VoicePrices;
  /**
   * Relógio que define o PERÍODO dos escopos (dia/mês UTC) e a coluna real_day. É o relógio
   * REAL: custo é real (ADR 0004 §10.2), então o teto por NPC/dia e o mensal não podem virar
   * mais rápido com LW_TIME_SCALE > 1. Injetado nos testes (virada de dia e de mês).
   * A hora virtual entra por parâmetro na reserva (`virtualAt`, até o clock.stamp do #10) e só
   * vai para ai_usage.virtual_day (métrica por dia virtual, documento §15).
   */
  now?: () => Date;
  /** Log da recusa por falta de teto efetivo (uma vez por purpose). */
  logger?: { warn(obj: object, msg: string): void };
}

const VOICE = new Set(['stt', 'tts']);

/**
 * Há teto EFETIVO para este purpose? (Revisão do #27: a trava fica no orçamento, que é o ponto
 * comum a todos os consumidores, e falha fechado.)
 * - LLM (intent/reply/summary/plan): teto global em tokens, ou preços de entrada E saída > 0
 *   com teto global em dinheiro > 0 (com preço 0 o teto em USD nunca dispararia);
 * - plan: além disso, o subteto plan:global efetivo nos mesmos termos;
 * - plan do diretor (scope 'director'): além do plan, preços > 0 e director:global > 0;
 * - voz (tts/stt): preço da unidade > 0 e teto mensal de voz > 0.
 */
export function hasEffectiveCap(o: Omit<PgAiBudgetOptions, 'now' | 'logger'>, purpose: AiReservation['purpose'], scope?: 'director'): boolean {
  const priced = o.prices.inputPerMTokUsd > 0 && o.prices.outputPerMTokUsd > 0;
  // Voz: o preço é conferido JÁ em µUSD (o mesmo valor que entra na conta); um preço tão pequeno
  // que arredonda para 0 µUSD deixaria o teto de voz inerte.
  if (purpose === 'tts') return Math.round(o.voicePrices.ttsPerKCharUsd * 1_000_000) > 0 && o.voiceMonthlyMicroUsd > 0;
  if (purpose === 'stt') return Math.round(o.voicePrices.sttPerMinUsd * 1_000_000) > 0 && o.voiceMonthlyMicroUsd > 0;
  const global = o.monthlyTokens > 0 || (priced && o.monthlyMicroUsd > 0);
  if (purpose !== 'plan') return global;
  const plan = global && (o.planMonthlyTokens > 0 || (priced && o.planMonthlyMicroUsd > 0));
  if (scope !== 'director') return plan;
  return plan && priced && (o.directorMonthlyMicroUsd ?? 0) > 0;
}

class BudgetExhausted extends Error {}

export class PgAiBudget implements AiBudget {
  private readonly now: () => Date;
  private readonly warned = new Set<string>();

  constructor(
    private readonly pool: Pool,
    private readonly opts: PgAiBudgetOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  /** Escopos e tetos da reserva, na ordem fixa global → plan/voice global → director → voice:player → npc. */
  scopesFor(req: AiReservationRequest, at: Date): Array<{ scope: string; capTokens: number; capMicro: number }> {
    const day = at.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const o = this.opts;
    const out = [{ scope: `global:${month}`, capTokens: o.monthlyTokens, capMicro: o.monthlyMicroUsd }];
    if (req.purpose === 'plan') out.push({ scope: `plan:global:${month}`, capTokens: o.planMonthlyTokens, capMicro: o.planMonthlyMicroUsd });
    // ADR 0015 §8.1: o diretor reserva também no subteto próprio, sem mudar o global nem o plano.
    if (req.purpose === 'plan' && req.scope === 'director') {
      out.push({ scope: `director:global:${month}`, capTokens: 0, capMicro: o.directorMonthlyMicroUsd ?? 0 });
    }
    if (VOICE.has(req.purpose)) {
      out.push({ scope: `voice:global:${month}`, capTokens: 0, capMicro: o.voiceMonthlyMicroUsd });
      if (req.playerCitizenid) {
        out.push({ scope: `voice:player:${req.playerCitizenid}:${day}`, capTokens: 0, capMicro: o.voicePlayerDailyMicroUsd });
      }
    }
    out.push({ scope: `npc:${req.citizenId}:${day}`, capTokens: o.tokensPerNpcPerDay, capMicro: 0 });
    return out;
  }

  private estimate(req: AiReservationRequest): { tokens: number; micro: number; unit: string; units: number } {
    const unit = req.unit ?? (req.purpose === 'tts' ? 'chars' : req.purpose === 'stt' ? 'audio_ms' : 'tokens');
    if (unit === 'tokens') {
      const tokens = Math.max(0, Math.ceil(req.estimatedInput)) + Math.max(0, Math.ceil(req.maxOutput));
      return { tokens, micro: estimateMicroUsd(this.opts.prices, req.estimatedInput, req.maxOutput), unit, units: tokens };
    }
    const units = Math.max(0, Math.ceil(req.units ?? 0));
    return { tokens: 0, micro: this.voiceMicro(unit, units), unit, units };
  }

  private voiceMicro(unit: string, units: number): number {
    const p = this.opts.voicePrices;
    // Conta em inteiros (sem erro de ponto flutuante): preço convertido uma vez para micro-USD
    // por 1000 caracteres / por minuto, depois teto da divisão inteira.
    if (unit === 'chars') {
      const microPerKChar = Math.round(p.ttsPerKCharUsd * 1_000_000);
      return Math.ceil((units * microPerKChar) / 1000);
    }
    const microPerMin = Math.round(p.sttPerMinUsd * 1_000_000);
    return Math.ceil((units * microPerMin) / 60_000);
  }

  async tryReserve(req: AiReservationRequest): Promise<AiReservation | null> {
    if (!hasEffectiveCap(this.opts, req.purpose, req.scope)) {
      const key = req.scope ? `${req.purpose}:${req.scope}` : req.purpose;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.opts.logger?.warn({ purpose: req.purpose, ...(req.scope ? { scope: req.scope } : {}) }, 'orçamento de IA sem teto efetivo para este purpose: reserva recusada (falha fechada)');
      }
      return null;
    }
    const at = this.now();
    const scopes = this.scopesFor(req, at);
    const est = this.estimate(req);
    try {
      return await withTransaction(this.pool, async (client) => {
        const planEvent = req.purpose === 'plan' ? uuidOrNull(req.inboundEventId) : null;
        if (planEvent) {
          const open = await this.openPlanReservation(client, planEvent);
          if (open !== undefined) return open; // ADR 0007: retentativa reusa; committed ⇒ null
        }
        for (const s of scopes) {
          // Primeiro uso do período cria a linha com o teto atual do env (BUD-04).
          await client.query(
            `INSERT INTO ai_budget_counters (scope, cap_tokens, cap_micro_usd) VALUES ($1, $2, $3)
             ON CONFLICT (scope) DO NOTHING`,
            [s.scope, s.capTokens, s.capMicro],
          );
        }
        for (const s of scopes) {
          const { rowCount } = await client.query(
            `UPDATE ai_budget_counters
                SET used_tokens = used_tokens + $2, used_micro_usd = used_micro_usd + $3, updated_at = now()
              WHERE scope = $1
                AND (cap_tokens    = 0 OR used_tokens    + $2 <= cap_tokens)
                AND (cap_micro_usd = 0 OR used_micro_usd + $3 <= cap_micro_usd)`,
            [s.scope, est.tokens, est.micro],
          );
          if (rowCount !== 1) throw new BudgetExhausted(s.scope);
        }
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO ai_usage (citizen_id, purpose, model, inbound_event_id, voice_session_id, real_day, virtual_day,
                                 unit, units_reserved, reserved_tokens, est_cost_micro_usd, scopes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
          [
            req.citizenId,
            req.purpose,
            req.model ?? 'desconhecido',
            uuidOrNull(req.inboundEventId),
            uuidOrNull(req.voiceSessionId),
            at.toISOString().slice(0, 10),
            req.virtualAt ? new Date(req.virtualAt).toISOString().slice(0, 10) : null,
            est.unit,
            est.unit === 'tokens' ? 0 : est.units,
            est.tokens,
            est.micro,
            scopes.map((s) => s.scope),
          ],
        );
        return {
          id: rows[0]!.id,
          citizenId: req.citizenId,
          purpose: req.purpose,
          reservedTokens: est.tokens,
          reservedMicroUsd: est.micro,
          scopes: scopes.map((s) => s.scope),
        };
      });
    } catch (err) {
      if (err instanceof BudgetExhausted) return null; // rollback: nada ficou reservado
      // Duas tentativas do mesmo plano ao mesmo tempo: o índice único deixa uma só passar.
      if ((err as { code?: string }).code === '23505') return null;
      throw err;
    }
  }

  private async openPlanReservation(client: PoolClient, eventId: string): Promise<AiReservation | null | undefined> {
    const { rows } = await client.query<UsageRow>(
      `SELECT ${USAGE_COLS} FROM ai_usage WHERE purpose = 'plan' AND inbound_event_id = $1 AND status IN ('reserved', 'committed')`,
      [eventId],
    );
    const r = rows[0];
    if (!r) return undefined;
    if (r.status === 'committed') return null;
    return toReservation(r);
  }

  async commit(res: AiReservation, usage: AiUsage): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const row = await this.lockReserved(client, res.id);
      if (!row) return;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const cacheWrite = usage.cache_creation_input_tokens ?? 0;
      let tokens = 0;
      let micro: number;
      if (row.unit === 'tokens') {
        tokens = usage.input_tokens + usage.output_tokens + cacheRead + cacheWrite;
        // Escrita de cache: 2× o preço de entrada como teto conservador.
        micro = estimateMicroUsd(this.opts.prices, usage.input_tokens + 2 * cacheWrite, usage.output_tokens, cacheRead);
      } else {
        micro = this.voiceMicro(row.unit, usage.units_used ?? Number(row.units_reserved));
      }
      await this.adjust(client, row.scopes, tokens - Number(row.reserved_tokens), micro - Number(row.est_cost_micro_usd));
      await client.query(
        `UPDATE ai_usage SET status = 'committed', resolved_at = now(), cost_micro_usd = $2,
                input_tokens = $3, output_tokens = $4, cache_read_tokens = $5, cache_write_tokens = $6, units_used = $7
          WHERE id = $1`,
        [res.id, micro, usage.input_tokens, usage.output_tokens, cacheRead, cacheWrite, row.unit === 'tokens' ? tokens : (usage.units_used ?? null)],
      );
    });
  }

  async commitEstimated(res: AiReservation): Promise<void> {
    await this.pool.query(
      `UPDATE ai_usage SET status = 'committed', resolved_at = now(), cost_micro_usd = est_cost_micro_usd
        WHERE id = $1 AND status = 'reserved'`,
      [res.id],
    );
  }

  /**
   * Reservas órfãs (o processo morreu entre `tryReserve` e `commit`): as `reserved` mais velhas
   * que `olderThanMs` ficam `committed` pelo estimado — a mesma postura do timeout (ADR 0004
   * §10.2). Os contadores já seguram o estimado, então nada muda neles. A idade é medida pelo
   * now() DO BANCO, o mesmo relógio que gravou `created_at` (sem depender do relógio do app).
   * Chamado no tick lento; usa o índice parcial ai_usage_open_idx. Devolve quantas fechou.
   */
  async expireStale(olderThanMs: number, db: Pool | PoolClient = this.pool): Promise<number> {
    const { rowCount } = await db.query(
      `UPDATE ai_usage SET status = 'committed', resolved_at = now(), cost_micro_usd = est_cost_micro_usd
        WHERE status = 'reserved' AND created_at < now() - ($1::bigint * interval '1 millisecond')`,
      [Math.max(0, Math.floor(olderThanMs))],
    );
    return rowCount ?? 0;
  }

  /** Liga a varredura de órfãs no tick lento (a raiz de composição chama ao montar o motor). */
  registerTicks(ticks: TickRegistry, olderThanMs: number): void {
    ticks.register('slow', 'ai_budget:expire_stale', async (ctx) => {
      const n = await this.expireStale(olderThanMs, ctx.client);
      if (n > 0) ctx.log.info({ expired: n }, 'reservas de IA órfãs fechadas pelo estimado');
    });
  }

  async release(res: AiReservation): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const row = await this.lockReserved(client, res.id);
      if (!row) return;
      await this.adjust(client, row.scopes, -Number(row.reserved_tokens), -Number(row.est_cost_micro_usd));
      await client.query(`UPDATE ai_usage SET status = 'released', resolved_at = now() WHERE id = $1`, [res.id]);
    });
  }

  private async lockReserved(client: PoolClient, id: string): Promise<UsageRow | undefined> {
    const { rows } = await client.query<UsageRow>(`SELECT ${USAGE_COLS} FROM ai_usage WHERE id = $1 AND status = 'reserved' FOR UPDATE`, [id]);
    return rows[0];
  }

  /** Ajusta os escopos na MESMA ordem da reserva (evita deadlock); nunca abaixo de zero. */
  private async adjust(client: PoolClient, scopes: string[], dTokens: number, dMicro: number): Promise<void> {
    for (const scope of scopes) {
      await client.query(
        `UPDATE ai_budget_counters
            SET used_tokens = greatest(0, used_tokens + $2), used_micro_usd = greatest(0, used_micro_usd + $3), updated_at = now()
          WHERE scope = $1`,
        [scope, dTokens, dMicro],
      );
    }
  }
}

interface UsageRow {
  id: string;
  citizen_id: string;
  purpose: AiReservation['purpose'];
  unit: 'tokens' | 'chars' | 'audio_ms';
  units_reserved: string;
  reserved_tokens: string;
  est_cost_micro_usd: string;
  scopes: string[];
  status: 'reserved' | 'committed' | 'released';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** ai_usage guarda ids de evento/sessão como uuid; outro formato (ex.: teste) vira NULL. */
function uuidOrNull(v: string | undefined): string | null {
  return v && UUID.test(v) ? v : null;
}

const USAGE_COLS = 'id, citizen_id, purpose, unit, units_reserved, reserved_tokens, est_cost_micro_usd, scopes, status';

function toReservation(r: UsageRow): AiReservation {
  return {
    id: r.id,
    citizenId: r.citizen_id,
    purpose: r.purpose,
    reservedTokens: Number(r.reserved_tokens),
    reservedMicroUsd: Number(r.est_cost_micro_usd),
    scopes: r.scopes,
  };
}
