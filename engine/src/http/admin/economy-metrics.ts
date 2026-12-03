import type { Pool } from '../../db.js';
import { weekByPeriod, weekOf } from '../../domain/economy/weeks.js';

/**
 * Seção `economy` do GET /v1/admin/metrics (ADR 0008 §9, F4-01): o retrato da última semana que
 * a economia fechou e das conferências. Só números agregados: nenhum nome, id de pessoa ou texto
 * de transação. Com a economia desligada (LW_ECON_ENABLED=false, sem semana fechada), devolve
 * `last_week: null` e zeros, sem erro.
 *
 * Também traz um resumo do tesouro do estado (ADR 0011), se o governo fechou semanas.
 *
 * Custo: as contagens de despejo e as conferências ficam nas últimas `ECONOMY_METRICS_WINDOW_WEEKS`
 * semanas (não o histórico inteiro), e o saldo do tesouro só é somado se o governo fechou semana.
 */
export const ECONOMY_METRICS_WINDOW_WEEKS = 8;
const WEEK_MS = 7 * 86_400_000;

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

export async function collectEconomyMetrics(pool: Pool) {
  const q = async <T extends object>(sql: string, params: unknown[] = []) => (await pool.query<T & Record<string, unknown>>(sql, params)).rows;
  const last = (await q<{ p: string | null }>(`SELECT max(period) AS p FROM economy_household_weeks WHERE status = 'closed'`))[0]?.p ?? null;
  const treasury = await treasurySummary(q);
  // Economia desligada (nenhuma semana fechada): nada mais a consultar.
  if (!last) {
    return {
      last_week: null,
      window_weeks: ECONOMY_METRICS_WINDOW_WEEKS,
      households_in_debt: 0,
      debts_open: [],
      evictions_total: 0,
      evictions_deferred_weeks: 0,
      checks: [],
      alerts_open: {},
      treasury,
    };
  }
  // Janela: as últimas N semanas até a última fechada (o rótulo ISO ordena como texto).
  const from = weekOf(new Date(weekByPeriod(last).start.getTime() - (ECONOMY_METRICS_WINDOW_WEEKS - 1) * WEEK_MS)).period;

  const [checks, alerts, debts, evictions] = await Promise.all([
    q<{ period: string; ok: boolean; net: string | null; in_band: boolean | null; individuals: string | null }>(
      `SELECT period, ok, detail->'e5'->>'net_per_capita' AS net, (detail->'e5'->>'in_band')::boolean AS in_band,
              detail->'e5'->>'individuals' AS individuals
         FROM economy_checks WHERE period >= $1 ORDER BY period DESC LIMIT 4`,
      [from],
    ),
    q<{ kind: string; n: string }>(
      `SELECT kind, count(*) AS n FROM system_alerts WHERE kind LIKE 'economy.%' AND acknowledged_at IS NULL GROUP BY 1 ORDER BY 1`,
    ),
    q<{ category: string; households: string; open_cents: string }>(
      `SELECT d.category, count(DISTINCT d.household_id) AS households,
              sum(d.amount_cents - coalesce((SELECT sum(p.amount_cents) FROM household_debt_payments p WHERE p.debt_id = d.id), 0)) AS open_cents
         FROM household_debts d WHERE d.status = 'open' GROUP BY 1 ORDER BY 1`,
    ),
    q<{ done: string; deferred: string }>(
      `SELECT count(*) FILTER (WHERE summary->>'eviction' = 'done') AS done,
              count(*) FILTER (WHERE summary->>'eviction' = 'deferred') AS deferred
         FROM economy_household_weeks WHERE period >= $1 AND period <= $2`,
      [from, last],
    ),
  ]);
  const inDebt = (await q<{ n: string }>(`SELECT count(DISTINCT household_id) AS n FROM household_debts WHERE status = 'open'`))[0]?.n;

  // Retrato da última semana fechada (bloco para escopo das consultas).
  let lastWeek = null;
  {
    const [units, flows, cohort] = await Promise.all([
      q<{ status: string; n: string; members: string; min_units: string; min_cents: string; other: string; wages: string; transfers: string }>(
        `SELECT status, count(*) AS n, sum(coalesce((summary->>'members')::int, 0)) AS members,
                count(*) FILTER (WHERE coalesce((summary->'income'->>'min_income')::bigint, 0) > 0) AS min_units,
                sum(coalesce((summary->'income'->>'min_income')::bigint, 0)) AS min_cents,
                sum(coalesce((summary->'paid'->>'other')::bigint, 0)) AS other,
                sum(coalesce((summary->'income'->>'wages')::bigint, 0)) AS wages,
                sum(coalesce((summary->'income'->>'transfers')::bigint, 0)) AS transfers
           FROM economy_household_weeks WHERE period = $1 GROUP BY 1 ORDER BY 1`,
        [last],
      ),
      // Fluxos com o mundo na semana, pelos marcadores (o mesmo que foi lançado no ledger).
      q<{ k: string; cents: string }>(
        `SELECT f.k, sum(f.v) AS cents FROM economy_household_weeks k,
                LATERAL (VALUES
                  ('wage', coalesce((k.summary->'income'->>'wages')::bigint, 0) + coalesce((k.summary->'income'->>'arrears_paid')::bigint, 0)),
                  ('min_income', coalesce((k.summary->'income'->>'min_income')::bigint, 0)),
                  ('endowment', coalesce((k.summary->'income'->>'endowment')::bigint, 0)),
                  ('debt_payment', coalesce((k.summary->>'debts_paid')::bigint, 0)),
                  ('expense_food', coalesce((k.summary->'paid'->>'food')::bigint, 0)),
                  ('expense_rent', coalesce((k.summary->'paid'->>'rent')::bigint, 0)),
                  ('expense_transport', coalesce((k.summary->'paid'->>'transport')::bigint, 0)),
                  ('expense_fuel', coalesce((k.summary->'paid'->>'fuel')::bigint, 0)),
                  ('expense_other', coalesce((k.summary->'paid'->>'other')::bigint, 0)),
                  ('debt_new', coalesce((k.summary->>'debts_new')::bigint, 0))) AS f(k, v)
          WHERE k.period = $1 GROUP BY 1 ORDER BY 1`,
        [last],
      ),
      q<{ region_code: string; category: string; cents: string }>(
        `SELECT region_code, category, amount_cents AS cents FROM cohort_consumption WHERE period = $1 ORDER BY 1, 2`,
        [last],
      ),
    ]);
    // Saldo das unidades que fecharam a semana (domicílio, ou a conta pessoal no "domicílio de um").
    const balances = (
      await q<{ s: string }>(
        `SELECT coalesce(sum(e.amount_cents), 0) AS s
           FROM economy_household_weeks k
           JOIN accounts a ON a.owner_id = k.household_id AND a.type = 'checking'
                          AND (a.owner_kind = 'household' OR (a.owner_kind = 'citizen' AND NOT EXISTS (SELECT 1 FROM households h WHERE h.id = k.household_id)))
           LEFT JOIN ledger_entries e ON e.account_id = a.id
          WHERE k.period = $1 AND k.status = 'closed'
          GROUP BY k.household_id`,
        [last],
      )
    )
      .map((r) => num(r.s))
      .sort((a, b) => a - b);
    const closed = units.find((u) => u.status === 'closed');
    const total = balances.reduce((a, x) => a + x, 0);
    lastWeek = {
      period: last,
      units_closed: num(closed?.n),
      units_frozen: num(units.find((u) => u.status === 'frozen')?.n),
      members: num(closed?.members),
      min_income: { units: num(closed?.min_units), cents: num(closed?.min_cents) },
      income_cents: { wages: num(closed?.wages), transfers: num(closed?.transfers) },
      discretionary_cents: num(closed?.other),
      world_flows_cents: Object.fromEntries(flows.map((f) => [f.k, num(f.cents)])),
      household_balance_cents: {
        p10: pct(balances, 10),
        p50: pct(balances, 50),
        p90: pct(balances, 90),
        mean: balances.length > 0 ? Math.round(total / balances.length) : 0,
      },
      cohort_demand_cents: cohort.map((c) => ({ region: c.region_code, category: c.category, cents: num(c.cents) })),
    };
  }

  return {
    last_week: lastWeek,
    window_weeks: ECONOMY_METRICS_WINDOW_WEEKS,
    households_in_debt: num(inDebt),
    debts_open: debts.map((d) => ({ category: d.category, households: num(d.households), open_cents: num(d.open_cents) })),
    evictions_total: num(evictions[0]?.done),
    evictions_deferred_weeks: num(evictions[0]?.deferred),
    checks: checks.map((c) => ({
      period: c.period,
      ok: c.ok,
      net_per_capita_cents: c.net === null ? null : num(c.net),
      in_band: c.in_band,
      individuals: c.individuals === null ? null : num(c.individuals),
    })),
    alerts_open: Object.fromEntries(alerts.map((a) => [a.kind, num(a.n)])),
    treasury,
  };
}

type Query = <T extends object>(sql: string, params?: unknown[]) => Promise<Array<T & Record<string, unknown>>>;

/** Tesouro (ADR 0011): só com semana do governo fechada; o saldo soma as contas do governo pelo índice da conta. */
async function treasurySummary(q: Query) {
  const week = (await q<{ week: string | null }>(`SELECT max(week) AS week FROM gov_treasury_weeks`))[0]?.week ?? null;
  if (!week) return null;
  const t = (
    await q<{ balance: string | null; e6_ok: boolean | null }>(
      `SELECT (SELECT sum(e.amount_cents) FROM accounts a JOIN ledger_entries e ON e.account_id = a.id
                WHERE a.owner_kind = 'government') AS balance,
              (SELECT c.ok FROM gov_treasury_checks c ORDER BY c.week DESC, c.seq DESC LIMIT 1) AS e6_ok`,
    )
  )[0];
  return { last_week: week, balance_cents: num(t?.balance), e6_ok: t?.e6_ok ?? null };
}
