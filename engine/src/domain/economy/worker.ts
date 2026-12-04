import type { Logger } from 'pino';
import { withTransaction, type Pool } from '../../db.js';
import { computeEconomyCheck } from './checks.js';
import { closeNextWeek, dueWeek, MEMBER_SINCE_SQL, memberIdsOf, type EconomyOptions, type EconomyUnit } from './close.js';
import { closeCohortWeek } from './cohorts.js';
import { nextWeek, weekByPeriod, weekOf } from './weeks.js';

/**
 * Passada da economia (ADR 0008 §5). Fecha, por unidade (domicílio ou "domicílio de um"), as
 * semanas devidas EM ORDEM, uma transação por semana, até `maxWeeksPerRun` por passada; depois
 * as coortes por região; e por fim as conferências E1–E5 das semanas que todo mundo já fechou.
 *
 * A passada roda num worker próprio (todas as instâncias; a ordem é garantida no banco por
 * economy_household_weeks e pelas travas de linha), ligado só com LW_ECON_ENABLED. Levar para
 * `activity_jobs` (#46) é follow-up NÃO bloqueante (decisão do F4-01, BACKLOG e
 * docs/economia-calibracao.md §3): aquela fila é por cidadão, com lista fechada de tipos no CHECK, e
 * só existe com LW_ACTIVITY_ENABLED; a economia precisa de um job por domicílio, o que pede mudar o
 * esquema da 0022 e o despacho do worker de camadas. Medido: passada ociosa ~0,8 s com 68 unidades.
 */
export interface EconomyPassReport {
  closed: number;
  frozen: number;
  cohorts: number;
  checks: number;
  failed: number;
  pending: boolean;
}

/** Unidades que a passada visita (exportada para os testes). */
export async function economyUnits(pool: Pool): Promise<EconomyUnit[]> {
  // Domicílios com vínculo aberto, e os que têm membro que saiu (óbito ou migração interna, com a
  // saída em hora virtual, 0030) a partir do início da próxima semana deles: a semana da saída ainda
  // é deles (salário do período anterior à morte; congelar e extinguir quando o último membro morre).
  // Mesma filiação de close.ts (MEMBER_SINCE_SQL).
  // nx.start: início da semana seguinte à última fechada do domicílio (rótulo ISO 'IYYY-"W"IW').
  // Sem semana fechada, só conta quem tem entrada no livro demográfico (movimento +1): é dela que sai
  // a primeira semana (dueWeek). O domicílio só de mortos sem nenhum movimento (morreram antes da
  // 0017, backfill da 0024) não tem semana a fechar e fica de fora, em vez de voltar a cada passada.
  const since = MEMBER_SINCE_SQL.replaceAll('$2::timestamptz', 'nx.start');
  const hh = await pool.query<{ id: string }>(
    `SELECT DISTINCT m.household_id AS id
       FROM household_members m JOIN citizens c ON c.id = m.citizen_id
       LEFT JOIN LATERAL (
         SELECT (to_date(k.period, 'IYYY-"W"IW')::timestamp AT TIME ZONE 'UTC') + interval '7 days' AS start
           FROM economy_household_weeks k WHERE k.household_id = m.household_id ORDER BY k.seq DESC LIMIT 1
       ) nx ON true
      WHERE c.kind = 'npc' AND ${since}
        AND (nx.start IS NOT NULL OR EXISTS (SELECT 1 FROM demographic_moves dm WHERE dm.citizen_id = m.citizen_id AND dm.delta = 1))
      ORDER BY 1`,
  );
  const solo = await pool.query<{ id: string }>(
    `SELECT c.id FROM citizens c
      WHERE c.kind = 'npc'
        AND ((c.population_tier = 'individual' AND c.status IN ('alive', 'missing'))
          -- quem morreu ou emigrou sozinho ainda tem a semana da saída a fechar (salário dos
          -- períodos encerrados antes dela), até o marcador congelado
          OR (EXISTS (SELECT 1 FROM economy_household_weeks k WHERE k.household_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM economy_household_weeks k WHERE k.household_id = c.id AND k.status = 'frozen')))
        AND NOT EXISTS (SELECT 1 FROM household_members m WHERE m.citizen_id = c.id AND m.left_at IS NULL)
      ORDER BY c.id`,
  );
  return [...hh.rows.map((r) => ({ key: r.id, kind: 'household' as const })), ...solo.rows.map((r) => ({ key: r.id, kind: 'solo' as const }))];
}

async function raise(pool: Pool, kind: string, causedBy: string, detail: object): Promise<void> {
  await pool
    .query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ($1, 'warning', $2, $3::jsonb)`, [kind, causedBy, JSON.stringify(detail)])
    .catch(() => undefined);
}

export async function runEconomyPass(
  pool: Pool,
  o: EconomyOptions,
  opts: { now?: Date; logger?: Pick<Logger, 'error' | 'warn' | 'info'>; units?: EconomyUnit[] } = {},
): Promise<EconomyPassReport> {
  const now = opts.now ?? (await pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
  const report: EconomyPassReport = { closed: 0, frozen: 0, cohorts: 0, checks: 0, failed: 0, pending: false };
  for (const unit of opts.units ?? (await economyUnits(pool))) {
    for (let i = 0; i < o.maxWeeksPerRun; i++) {
      try {
        // Pré-checagem sem trava (revisão do #58): só abre a transação, e trava os membros, se
        // há semana devida. O closeNextWeek reconfere tudo sob as travas.
        const ids = await memberIdsOf(pool, unit);
        if (ids.length === 0 || !(await dueWeek(pool, unit, ids, now))) break;
        const r = await withTransaction(pool, (client) => closeNextWeek(client, unit, now, o));
        if (!r) break;
        if (r.summary.frozen) report.frozen++;
        else report.closed++;
        if (i === o.maxWeeksPerRun - 1) report.pending = true;
      } catch (err) {
        report.failed++;
        opts.logger?.error({ err, alert: 'economy.close_failed', household_id: unit.key }, 'economia: falha ao fechar semana; segue');
        await raise(pool, 'economy.close_failed', 'tick:econ:pass', { household_id: unit.key, error: String((err as Error).message ?? err) });
        break;
      }
    }
  }
  const regions = (await pool.query<{ code: string }>('SELECT code FROM regions ORDER BY code')).rows;
  for (const r of regions) {
    for (let i = 0; i < o.maxWeeksPerRun; i++) {
      const w = await withTransaction(pool, (client) => closeCohortWeek(client, r.code, now, o));
      if (!w) break;
      report.cohorts++;
    }
  }
  if (!report.pending && report.failed === 0) report.checks = await runEconomyChecks(pool, o, now, opts.logger);
  return report;
}

/** Conferências das semanas já encerradas e ainda sem economy_checks (§9). */
export async function runEconomyChecks(pool: Pool, o: EconomyOptions, now: Date, logger?: Pick<Logger, 'error'>): Promise<number> {
  const first = (await pool.query<{ p: string | null }>('SELECT min(period) AS p FROM economy_household_weeks')).rows[0]?.p ?? null;
  if (!first) return 0;
  let done = 0;
  const lastDone = weekOf(now);
  for (let w = weekByPeriod(first); w.end.getTime() <= lastDone.start.getTime(); w = nextWeek(w)) {
    const exists = await pool.query('SELECT 1 FROM economy_checks WHERE period = $1', [w.period]);
    if ((exists.rowCount ?? 0) > 0) continue;
    const client = await pool.connect();
    let result;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      result = await computeEconomyCheck(client, w.period, o);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      logger?.error({ err, alert: 'economy.check_error', period: w.period }, 'economia: erro na conferência');
      throw err;
    } finally {
      client.release();
    }
    const ins = await pool.query(`INSERT INTO economy_checks (period, ok, detail) VALUES ($1, $2, $3::jsonb) ON CONFLICT DO NOTHING`, [
      w.period,
      result.ok,
      JSON.stringify(result.detail),
    ]);
    if ((ins.rowCount ?? 0) > 0) {
      done++;
      if (!result.ok) {
        const kind = result.detail.e5.in_band ? 'economy.check_failed' : 'economy.balance_out_of_band';
        await raise(pool, kind, `tick:econ:${w.period}`, { period: w.period, ...result.detail });
      }
    }
  }
  return done;
}

/** Worker que roda a passada da economia periodicamente (fora de qualquer transação de tick). */
export class EconomyWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly options: EconomyOptions,
    private readonly logger: Pick<Logger, 'error' | 'warn' | 'info'>,
    private readonly intervalMs = 10_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = runEconomyPass(this.pool, this.options, { logger: this.logger })
        .catch((err) => this.logger.error({ err }, 'economia: falha na passada'))
        .finally(() => (this.running = undefined));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }
}
