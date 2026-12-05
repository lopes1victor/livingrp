import type { Logger } from 'pino';
import { z } from 'zod';
import type { TickContext } from '../../clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { currentCellOf } from './cells.js';
import { populationConfig } from './config.js';
import { birthDate, FIRST_F, FIRST_M, JOBS, LAST, regionState, WEEKLY_WAGE, type Cell } from './generator.js';
import { AGE_BANDS, INCOME_BANDS, moveCell, moveCitizen, openEvent, SEXES, WORK_STATUSES, worldVirtualTime } from './ledger.js';
import { prng, stableUuid, weightedPick } from './random.js';

/**
 * Promoção por importância (ADR 0006 §7, F3-06).
 *
 * Eventos do mundo chamam `requestPromotion` (na transação do próprio gatilho) com o tipo de
 * gatilho, a região e o filtro de célula do papel; os pontos vêm da tabela do §7.1. O worker
 * (`processPendingPromotions`) avalia cada subject_key com pedido novo em `processPromotion`:
 *
 *  0. `pg_advisory_xact_lock(hashtext('lw:promote:' || subject_key))` e releitura dos pedidos
 *     depois do lock (PRO-08: um pedido atrasado não gera um segundo cidadão).
 *  1. Episódio: entre os pedidos open/deferred da janela, em ordem (virtual_time, id), o primeiro
 *     em que a soma chega ao limiar. Sem cruzar: fica 'open' (avaliado).
 *  2. Se o subject_key já tem cidadão individual vivo: os pedidos viram 'promoted' com ele (nada
 *     novo). Se ele está agregado: re-promoção do MESMO cidadão (§7.3).
 *  3. Pedido do episódio com ≥ 100 pontos é obrigatório; senão respeita meta × (1 + margem) e a
 *     cota diária da região, ou vira 'deferred' (o tick `demographic` reabre).
 *  4. Evento 'promotion' com chave `promote:<subject_key>:<id do pedido que cruzou>` (ON CONFLICT:
 *     outro worker já fez este episódio → devolve o mesmo cidadão), célula −1, cidadão +1.
 *  5. Falta de célula: nada criado, pedidos 'failed' (no_cohort_member) e alerta 'warning'.
 *
 * O promovido novo nasce sem casa e sem posição conhecida (o §7.2 não dá casa): a rotina e o
 * agente toleram npc sem domicílio.
 */

export const TRIGGER_KINDS = ['hire', 'family', 'office', 'witness', 'offender', 'role', 'story'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** Pontos por gatilho (§7.1). */
export const PROMOTION_POINTS: Record<TriggerKind, number> = {
  hire: 100,
  family: 100,
  office: 100,
  witness: 60,
  offender: 80,
  role: 20,
  story: 50,
};

export interface PromotionConfig {
  /** Semente do mundo (LW_POP_SEED): o id, o nome e o resto do sorteio do promovido saem dela. */
  seed: string;
  threshold: number;
  mandatoryPoints: number;
  windowDays: number;
  ratio: number;
  margin: number;
  perDay: number;
}

/** Padrões vindos de LW_POP_* (./config.ts), lidos na hora da chamada. */
export function promotionDefaults(): PromotionConfig {
  const c = populationConfig();
  return {
    seed: c.seed,
    threshold: c.threshold,
    mandatoryPoints: c.mandatoryPoints,
    windowDays: c.windowDays,
    ratio: c.ratio,
    margin: c.margin,
    perDay: c.promotionsPerDay,
  };
}

const cellFilterSchema = z.strictObject({
  age_bands: z.array(z.enum(AGE_BANDS)).min(1).optional(),
  sexes: z.array(z.enum(SEXES)).min(1).optional(),
  income_bands: z.array(z.enum(INCOME_BANDS)).min(1).optional(),
  work_statuses: z.array(z.enum(WORK_STATUSES)).min(1).optional(),
});
export type CellFilter = z.infer<typeof cellFilterSchema>;

const requestSchema = z.object({
  subject_key: z.string().regex(/^[a-z][a-z0-9_]*:\S{1,140}$/, 'subject_key: <tipo>:<id>, sem espaços'),
  trigger_kind: z.enum(TRIGGER_KINDS),
  region: z.string().regex(/^[a-z0-9_]+$/),
  cell_filter: cellFilterSchema.default({}),
  caused_by: z.string().regex(/^[a-z][a-z0-9_]*:\S/, 'caused_by: <origem>:<id>'),
  virtual_time: z.date(),
  idempotency_key: z.string().min(1).max(300).optional(),
});
export type PromotionRequestInput = z.input<typeof requestSchema>;

export class PromotionInputError extends Error {
  override readonly name = 'PromotionInputError';
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Registra um pedido de promoção (idempotente pela chave). Chave padrão:
 * `req:<caused_by>:<subject_key>`; para 'role', uma por dia virtual (`req:role:<subject_key>:<dia>`),
 * porque só conta interação em dia virtual distinto.
 */
export async function requestPromotion(db: Pick<PoolClient, 'query'>, input: PromotionRequestInput): Promise<{ id: string; created: boolean }> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new PromotionInputError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const r = parsed.data;
  const key =
    r.idempotency_key ??
    (r.trigger_kind === 'role' ? `req:role:${r.subject_key}:${day(r.virtual_time)}` : `req:${r.caused_by}:${r.subject_key}`);
  const ins = await db.query<{ id: string }>(
    `INSERT INTO promotion_requests (subject_key, trigger_kind, points, region_code, cell_filter, caused_by, idempotency_key, virtual_time)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [r.subject_key, r.trigger_kind, PROMOTION_POINTS[r.trigger_kind], r.region, JSON.stringify(r.cell_filter), r.caused_by, key, r.virtual_time],
  );
  if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
  const { rows } = await db.query<{ id: string }>('SELECT id FROM promotion_requests WHERE idempotency_key = $1', [key]);
  return { id: rows[0]!.id, created: false };
}

export type PromotionOutcome =
  | { outcome: 'nothing' | 'below_threshold' | 'deferred'; subject_key: string; detail?: string }
  | { outcome: 'promoted' | 'repromoted' | 'already_promoted' | 'already_individual'; subject_key: string; citizen_id: string; event_id?: string }
  | { outcome: 'failed'; subject_key: string; reason: string };

class PromotionFailure extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}

interface ReqRow {
  id: string;
  /** Chave estável do pedido (`req:<caused_by>:<subject_key>`...), ao contrário do id. */
  idempotency_key: string;
  points: number;
  region_code: string;
  cell_filter: CellFilter;
  caused_by: string;
}

async function lockSubject(client: Pick<PoolClient, 'query'>, subjectKey: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('lw:promote:' || $1))`, [subjectKey]);
}

async function pickFilteredCell(client: PoolClient, region: string, f: CellFilter, rnd: () => number): Promise<Cell | null> {
  const { rows } = await client.query<Cell>(
    `SELECT id, age_band, sex, income_band, work_status, size FROM population_cohorts
      WHERE region_code = $1 AND size > 0
        AND ($2::text[] IS NULL OR age_band = ANY($2))
        AND ($3::text[] IS NULL OR sex = ANY($3))
        AND ($4::text[] IS NULL OR income_band = ANY($4))
        AND ($5::text[] IS NULL OR work_status = ANY($5))
      ORDER BY age_band, sex, income_band, work_status
        FOR UPDATE`,
    [region, f.age_bands ?? null, f.sexes ?? null, f.income_bands ?? null, f.work_statuses ?? null],
  );
  if (rows.length === 0) return null;
  return weightedPick(rnd, rows, (c) => c.size);
}

async function markPromoted(client: Pick<PoolClient, 'query'>, ids: string[], citizenId: string): Promise<void> {
  await client.query(
    `UPDATE promotion_requests SET status = 'promoted', evaluated = true, citizen_id = $2
      WHERE id = ANY($1::uuid[]) AND status IN ('open', 'deferred')`,
    [ids, citizenId],
  );
}

/** Avalia um subject_key e promove se for o caso. Nunca deixa cidadão órfão; idempotente. */
export async function processPromotion(
  pool: Pool,
  subjectKey: string,
  cfgIn: Partial<PromotionConfig> = {},
): Promise<PromotionOutcome> {
  const cfg = { ...promotionDefaults(), ...cfgIn };
  try {
    return await withTransaction(pool, (client) => promoteTx(client, subjectKey, cfg));
  } catch (err) {
    if (!(err instanceof PromotionFailure)) throw err;
    await withTransaction(pool, async (client) => {
      await lockSubject(client, subjectKey);
      await client.query(
        `UPDATE promotion_requests SET status = 'failed', evaluated = true, failure_reason = $2
          WHERE subject_key = $1 AND status IN ('open', 'deferred')`,
        [subjectKey, err.reason],
      );
      await client.query(
        `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('population.promotion_failed', 'warning', 'population:promotion', $1::jsonb)`,
        [JSON.stringify({ subject_key: subjectKey, reason: err.reason, message: err.message })],
      );
    });
    return { outcome: 'failed', subject_key: subjectKey, reason: err.reason };
  }
}

/**
 * Promove na transação do CHAMADOR (ADR 0011 §3.5: o eleito do seed é promovido no mesmo COMMIT do
 * mandato). Mesmas regras de processPromotion; a falta de pessoa na coorte lança (o chamador
 * reverte tudo) em vez de marcar os pedidos como 'failed'.
 */
export async function promoteInTx(client: PoolClient, subjectKey: string, cfgIn: Partial<PromotionConfig> = {}): Promise<PromotionOutcome> {
  const cfg = { ...promotionDefaults(), ...cfgIn };
  try {
    return await promoteTx(client, subjectKey, cfg);
  } catch (err) {
    if (err instanceof PromotionFailure) throw new Error(`promoção de ${subjectKey} falhou: ${err.reason} (${err.message})`);
    throw err;
  }
}

async function promoteTx(client: PoolClient, subjectKey: string, cfg: PromotionConfig): Promise<PromotionOutcome> {
  await lockSubject(client, subjectKey);
  const vt = await worldVirtualTime(client);
  await client.query(
    `UPDATE promotion_requests SET status = 'expired', evaluated = true
      WHERE subject_key = $1 AND status IN ('open', 'deferred') AND virtual_time < $2::timestamptz - make_interval(days => $3)`,
    [subjectKey, vt, cfg.windowDays],
  );
  const { rows: reqs } = await client.query<ReqRow>(
    `SELECT id, idempotency_key, points, region_code, cell_filter, caused_by FROM promotion_requests
      WHERE subject_key = $1 AND status IN ('open', 'deferred')
      ORDER BY virtual_time, id FOR UPDATE`,
    [subjectKey],
  );
  if (reqs.length === 0) return { outcome: 'nothing', subject_key: subjectKey };
  const ids = reqs.map((r) => r.id);

  let sum = 0;
  let crossIdx = -1;
  for (let i = 0; i < reqs.length; i++) {
    sum += reqs[i]!.points;
    if (sum >= cfg.threshold) {
      crossIdx = i;
      break;
    }
  }
  if (crossIdx < 0) {
    await client.query(`UPDATE promotion_requests SET evaluated = true WHERE id = ANY($1::uuid[])`, [ids]);
    return { outcome: 'below_threshold', subject_key: subjectKey, detail: `${sum} < ${cfg.threshold}` };
  }
  const crossing = reqs[crossIdx]!;
  const mandatory = reqs.slice(0, crossIdx + 1).some((r) => r.points >= cfg.mandatoryPoints);

  // Quem este subject_key já promoveu (episódio anterior).
  const prior = (
    await client.query<{ id: string; population_tier: string; status: string; region: string; aggregated_in_cohort: string | null }>(
      `SELECT c.id, c.population_tier, c.status, c.region, c.aggregated_in_cohort
         FROM promotion_requests r JOIN citizens c ON c.id = r.citizen_id
        WHERE r.subject_key = $1 AND r.status = 'promoted'
        ORDER BY r.updated_at DESC, r.id LIMIT 1`,
      [subjectKey],
    )
  ).rows[0];
  if (prior) {
    await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [prior.id]);
    const fresh = (
      await client.query<{ population_tier: string; status: string; region: string; aggregated_in_cohort: string | null }>(
        'SELECT population_tier, status, region, aggregated_in_cohort FROM citizens WHERE id = $1',
        [prior.id],
      )
    ).rows[0]!;
    Object.assign(prior, fresh);
    const counted = prior.status === 'alive' || prior.status === 'missing';
    if (!counted) throw new PromotionFailure('subject_not_alive', `cidadão ${prior.id} de ${subjectKey} está ${prior.status}`);
    if (prior.population_tier === 'individual') {
      await markPromoted(client, ids, prior.id);
      return { outcome: 'already_individual', subject_key: subjectKey, citizen_id: prior.id };
    }
  }
  const region = prior?.region ?? crossing.region_code;

  if (!mandatory) {
    // Meta e cota são da REGIÃO: serializa as avaliações não obrigatórias dela (várias instâncias do
    // worker não estouram a cota). Ordem dos locks: subject_key → região.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('lw:promote:region:' || $1))`, [region]);
    const st = await regionState(client, region);
    const overTarget = st.individuals >= cfg.ratio * st.total * (1 + cfg.margin);
    const dayStart = new Date(`${day(vt)}T00:00:00.000Z`);
    const used = await client.query<{ n: number }>(
      `SELECT count(DISTINCT e.id)::int AS n FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
        WHERE e.idempotency_key LIKE 'promote:%' AND m.citizen_id IS NOT NULL AND m.delta = 1 AND m.region_code = $1
          AND e.virtual_time >= $2 AND e.virtual_time < $2::timestamptz + interval '1 day'`,
      [region, dayStart],
    );
    if (overTarget || used.rows[0]!.n >= cfg.perDay) {
      await client.query(`UPDATE promotion_requests SET status = 'deferred', evaluated = true WHERE id = ANY($1::uuid[])`, [ids]);
      return { outcome: 'deferred', subject_key: subjectKey, detail: overTarget ? 'acima da meta' : 'cota diária' };
    }
  }

  const key = `promote:${subjectKey}:${crossing.id}`;
  const ev = await openEvent(client, { idempotency_key: key, type: 'promotion', caused_by: crossing.caused_by, virtual_time: vt });
  if (!ev) {
    const done = await client.query<{ citizen_id: string }>(
      `SELECT m.citizen_id FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
        WHERE e.idempotency_key = $1 AND m.citizen_id IS NOT NULL AND m.delta = 1 LIMIT 1`,
      [key],
    );
    const cid = done.rows[0]!.citizen_id;
    await markPromoted(client, ids, cid);
    return { outcome: 'already_promoted', subject_key: subjectKey, citizen_id: cid };
  }

  if (prior) {
    // §7.3: o mesmo cidadão; sai da célula atual dele (ou da célula em que foi agregado).
    const cur = await currentCellOf(client, prior.id, vt);
    const cand = await client.query<{ id: string; size: number; age_band: string; sex: string; income_band: string; work_status: string }>(
      `SELECT id, size, age_band, sex, income_band, work_status FROM population_cohorts
        WHERE ((region_code, age_band, sex, income_band, work_status) = ($1, $2, $3, $4, $5) OR id = $6)
          AND region_code = $1 AND size > 0
        ORDER BY region_code, age_band, sex, income_band, work_status
        FOR UPDATE`,
      [cur.region_code, cur.age_band, cur.sex, cur.income_band, cur.work_status, prior.aggregated_in_cohort],
    );
    // Travadas na ordem única do domínio (ver flows.ts); a preferência (célula atual) é escolhida aqui.
    const isCurrent = (c: { age_band: string; sex: string; income_band: string; work_status: string }) =>
      c.age_band === cur.age_band && c.sex === cur.sex && c.income_band === cur.income_band && c.work_status === cur.work_status;
    const cell = cand.rows.find(isCurrent) ?? cand.rows[0];
    if (!cell) throw new PromotionFailure('no_cohort_member', `sem pessoa na célula de ${prior.id} em ${region}`);
    await moveCell(client, ev, cell.id, -1);
    await moveCitizen(client, ev, prior.id, region, 1);
    await client.query(`UPDATE citizens SET population_tier = 'individual', aggregated_in_cohort = NULL WHERE id = $1`, [prior.id]);
    await markPromoted(client, ids, prior.id);
    return { outcome: 'repromoted', subject_key: subjectKey, citizen_id: prior.id, event_id: ev };
  }

  // Tudo do promovido novo sai da semente e da chave estável do pedido que cruzou (o id do pedido é
  // aleatório por banco): dois bancos com a mesma LW_POP_SEED promovem a mesma pessoa, com o mesmo
  // id e, portanto, o mesmo temperamento (ADR 0010 §3). Chave por pedido: a mesma pessoa promovida de
  // novo depois de morrer vem de outro pedido, e cargos diferentes têm subject_key diferente.
  const basis = `promote|${cfg.seed}|${subjectKey}|${crossing.idempotency_key}`;
  const rnd = prng(basis);
  const cell = await pickFilteredCell(client, region, crossing.cell_filter, rnd);
  if (!cell) throw new PromotionFailure('no_cohort_member', `sem pessoa na coorte para ${subjectKey} em ${region}`);
  const names = cell.sex === 'f' ? FIRST_F : FIRST_M;
  const first = names[Math.floor(rnd() * names.length)]!;
  const last = LAST[Math.floor(rnd() * LAST.length)]!;
  const born = birthDate(cell.age_band, vt, rnd);
  // ON CONFLICT: um id estável já usado (banco antigo, ou um caso que a chave não previu) não derruba
  // a promoção; o promovido nasce com id aleatório, como antes.
  const c =
    (
      await client.query<{ id: string }>(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier, traits)
         VALUES ($6, 'npc', $1, $2, $3, $4, $5, 'individual', '{}'::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [first, last, born, cell.sex, region, stableUuid(`${basis}|citizen`)],
      )
    ).rows[0] ??
    (
      await client.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name, last_name, birth_date, sex, region, population_tier, traits)
         VALUES ('npc', $1, $2, $3, $4, $5, 'individual', '{}'::jsonb) RETURNING id`,
        [first, last, born, cell.sex, region],
      )
    ).rows[0]!;
  const citizenId = c.id;
  if (cell.work_status === 'employed') {
    const jobs = JOBS[cell.income_band];
    await client.query(
      `INSERT INTO occupations (citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
       VALUES ($1, $2, $3, 'weekly', $4, $5, 'employee')`,
      [citizenId, jobs[Math.floor(rnd() * jobs.length)], WEEKLY_WAGE[cell.income_band], vt, crossing.caused_by],
    );
  }
  await moveCell(client, ev, cell.id, -1);
  await moveCitizen(client, ev, citizenId, region, 1);
  await markPromoted(client, ids, citizenId);
  return { outcome: 'promoted', subject_key: subjectKey, citizen_id: citizenId, event_id: ev };
}

/** Avalia os subject_keys com pedido novo (status open, não avaliado). Nunca lança. */
export async function processPendingPromotions(
  pool: Pool,
  logger?: Pick<Logger, 'error' | 'info'>,
  cfg: Partial<PromotionConfig> = {},
  limit = 100,
): Promise<PromotionOutcome[]> {
  const { rows } = await pool.query<{ subject_key: string }>(
    `SELECT subject_key FROM promotion_requests WHERE status = 'open' AND NOT evaluated
      GROUP BY subject_key ORDER BY min(created_at), subject_key LIMIT $1`,
    [limit],
  );
  const out: PromotionOutcome[] = [];
  for (const { subject_key } of rows) {
    try {
      out.push(await processPromotion(pool, subject_key, cfg));
    } catch (err) {
      logger?.error({ err, alert: 'population.promotion_error', subject_key }, 'população: erro ao promover');
      await pool
        .query(
          `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('population.promotion_error', 'critical', 'population:promotion', $1::jsonb)`,
          [JSON.stringify({ subject_key, error: String((err as Error).message ?? err) })],
        )
        .catch(() => undefined);
    }
  }
  return out;
}

/**
 * Handler do tick `demographic` (§9): reabre os 'deferred' para nova avaliação e expira os pedidos
 * fora da janela. SQL curto, isolado por savepoint: nunca derruba o tick.
 */
export function promotionsTickHandler(cfgIn: Partial<PromotionConfig> = {}) {
  return async (ctx: TickContext): Promise<void> => {
    const cfg = { ...promotionDefaults(), ...cfgIn };
    await ctx.client.query('SAVEPOINT lw_population_promotions');
    try {
      await ctx.client.query(
        `UPDATE promotion_requests SET status = 'expired', evaluated = true
          WHERE status IN ('open', 'deferred') AND virtual_time < $1::timestamptz - make_interval(days => $2)`,
        [ctx.virtualTime, cfg.windowDays],
      );
      await ctx.client.query(`UPDATE promotion_requests SET status = 'open', evaluated = false WHERE status = 'deferred'`);
      await ctx.client.query('RELEASE SAVEPOINT lw_population_promotions');
    } catch (err) {
      await ctx.client.query('ROLLBACK TO SAVEPOINT lw_population_promotions');
      await ctx.client.query('RELEASE SAVEPOINT lw_population_promotions');
      ctx.log.error({ err, alert: 'population.promotions_tick_failed', caused_by: ctx.causedBy }, 'população: falha no tick de promoções; tick segue');
    }
  };
}

/** Worker que avalia pedidos de promoção fora do tick. */
export class PromotionWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly logger: Pick<Logger, 'error' | 'info'>,
    private readonly intervalMs = 2_000,
    private readonly cfg: Partial<PromotionConfig> = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = processPendingPromotions(this.pool, this.logger, this.cfg).finally(() => (this.running = undefined));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }
}
