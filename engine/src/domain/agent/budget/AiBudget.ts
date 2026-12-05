// Orçamento de IA (ADR 0004 §10): interface + implementação em memória (testes).
// A versão persistente é `PgAiBudget` (src/domain/ai), injetada pela raiz de composição.

/** intent/reply/summary (ADR 0004), plan (ADR 0007), stt/tts (ADR 0005). */
export type AiPurpose = 'intent' | 'reply' | 'summary' | 'plan' | 'stt' | 'tts';

export interface AiReservationRequest {
  citizenId: string;
  purpose: AiPurpose;
  /** Tokens de entrada estimados (LLM). 0 para voz. */
  estimatedInput: number;
  /** Teto de tokens de saída (LLM). 0 para voz. */
  maxOutput: number;
  inboundEventId?: string;
  /** Modelo/provedor usado (registro em ai_usage). */
  model?: string;
  /** Voz: unidade e quantidade estimada (caracteres no TTS, ms de áudio no STT). */
  unit?: 'tokens' | 'chars' | 'audio_ms';
  units?: number;
  voiceSessionId?: string;
  /** Voz: jogador do escopo diário `voice:player`. */
  playerCitizenid?: string;
  /**
   * Subescopo do plano: 'director' debita também `director:global:<YYYY-MM>` (ADR 0015 §8.1), entre o
   * `plan:global` e o `npc:`. Só vale com purpose 'plan'.
   */
  scope?: 'director';
  /** Instante virtual ISO (clock.stamp quando o #10 entrar): só registra o dia virtual (o período do teto é o dia/mês REAL). */
  virtualAt?: string;
}

export interface AiReservation {
  id: string;
  citizenId: string;
  purpose: AiPurpose;
  reservedTokens: number;
  reservedMicroUsd: number;
  /** Escopos debitados: 'global:<YYYY-MM>' e 'npc:<id>:<YYYY-MM-DD>' (dia real UTC). */
  scopes: string[];
}

/** Subconjunto de `usage` da resposta da API. */
export interface AiUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** Voz: caracteres ou ms de áudio efetivamente cobrados pelo provedor. */
  units_used?: number;
}

export type ReservationStatus = 'reserved' | 'committed' | 'released';

export interface AiBudget {
  /** Reserva atômica nos dois escopos; `null` = orçamento esgotado (nada fica reservado). */
  tryReserve(req: AiReservationRequest): Promise<AiReservation | null>;
  /** Troca o estimado pelo uso real. Idempotente: só age sobre reserva `reserved`. */
  commit(res: AiReservation, usage: AiUsage): Promise<void>;
  /** Timeout/abort sem `usage`: fica `committed` com o estimado (postura conservadora). */
  commitEstimated(res: AiReservation): Promise<void>;
  /** Erro HTTP sem geração: devolve a reserva. Idempotente. */
  release(res: AiReservation): Promise<void>;
}

export interface AiPrices {
  /** USD por milhão de tokens (LW_LLM_PRICE_*_PER_MTOK_USD). Sem tabela de preços no código. */
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
  cacheReadPerMTokUsd: number;
}

export interface InMemoryAiBudgetOptions {
  /** LW_AI_TOKENS_PER_NPC_PER_DAY (0 = sem teto). */
  tokensPerNpcPerDay: number;
  /** LW_AI_MONTHLY_TOKENS (0 = sem teto). */
  monthlyTokens: number;
  /** LW_AI_MONTHLY_BUDGET_USD em micro-USD (0 = sem teto). */
  monthlyMicroUsd: number;
  prices: AiPrices;
  now?: () => Date;
}

interface Counter {
  capTokens: number;
  capMicroUsd: number;
  usedTokens: number;
  usedMicroUsd: number;
}

export interface ReservationRecord {
  reservation: AiReservation;
  status: ReservationStatus;
  tokens: number;
  microUsd: number;
  usage?: AiUsage;
}

/** micro-USD = tokens × (USD por MTok) — 1 USD/MTok equivale a 1 micro-USD por token. */
export function estimateMicroUsd(prices: AiPrices, input: number, output: number, cacheRead = 0): number {
  return Math.ceil(input * prices.inputPerMTokUsd + output * prices.outputPerMTokUsd + cacheRead * prices.cacheReadPerMTokUsd);
}

export class InMemoryAiBudget implements AiBudget {
  readonly counters = new Map<string, Counter>();
  readonly records = new Map<string, ReservationRecord>();
  private seq = 0;
  private readonly now: () => Date;

  constructor(private readonly opts: InMemoryAiBudgetOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async tryReserve(req: AiReservationRequest): Promise<AiReservation | null> {
    const date = this.now().toISOString();
    const scopes = [`global:${date.slice(0, 7)}`, `npc:${req.citizenId}:${date.slice(0, 10)}`];
    const tokens = Math.max(0, Math.ceil(req.estimatedInput)) + Math.max(0, Math.ceil(req.maxOutput));
    const micro = estimateMicroUsd(this.opts.prices, req.estimatedInput, req.maxOutput);

    // Garante as linhas do período (primeiro uso não é "esgotado") e checa tudo antes de debitar.
    const rows = scopes.map((scope) => this.ensure(scope));
    for (const row of rows) {
      if (row.capTokens > 0 && row.usedTokens + tokens > row.capTokens) return null;
      if (row.capMicroUsd > 0 && row.usedMicroUsd + micro > row.capMicroUsd) return null;
    }
    for (const row of rows) {
      row.usedTokens += tokens;
      row.usedMicroUsd += micro;
    }
    const reservation: AiReservation = {
      id: `res-${++this.seq}`,
      citizenId: req.citizenId,
      purpose: req.purpose,
      reservedTokens: tokens,
      reservedMicroUsd: micro,
      scopes,
    };
    this.records.set(reservation.id, { reservation, status: 'reserved', tokens, microUsd: micro });
    return reservation;
  }

  async commit(res: AiReservation, usage: AiUsage): Promise<void> {
    const rec = this.records.get(res.id);
    if (!rec || rec.status !== 'reserved') return;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    // Escrita de cache custa mais que a entrada base (1,25× no TTL de 5 min, 2× no de 1 h):
    // contamos 2× o preço de entrada como teto conservador.
    const tokens = usage.input_tokens + usage.output_tokens + cacheRead + cacheWrite;
    const micro = estimateMicroUsd(this.opts.prices, usage.input_tokens + 2 * cacheWrite, usage.output_tokens, cacheRead);
    this.adjust(res.scopes, tokens - rec.tokens, micro - rec.microUsd);
    Object.assign(rec, { status: 'committed', tokens, microUsd: micro, usage });
  }

  async commitEstimated(res: AiReservation): Promise<void> {
    const rec = this.records.get(res.id);
    if (!rec || rec.status !== 'reserved') return;
    rec.status = 'committed';
  }

  async release(res: AiReservation): Promise<void> {
    const rec = this.records.get(res.id);
    if (!rec || rec.status !== 'reserved') return;
    this.adjust(res.scopes, -rec.tokens, -rec.microUsd);
    rec.status = 'released';
  }

  private ensure(scope: string): Counter {
    let row = this.counters.get(scope);
    if (!row) {
      const isGlobal = scope.startsWith('global:');
      row = {
        capTokens: isGlobal ? this.opts.monthlyTokens : this.opts.tokensPerNpcPerDay,
        capMicroUsd: isGlobal ? this.opts.monthlyMicroUsd : 0,
        usedTokens: 0,
        usedMicroUsd: 0,
      };
      this.counters.set(scope, row);
    }
    return row;
  }

  private adjust(scopes: string[], dTokens: number, dMicro: number): void {
    for (const scope of scopes) {
      const row = this.ensure(scope);
      row.usedTokens += dTokens;
      row.usedMicroUsd += dMicro;
    }
  }
}
