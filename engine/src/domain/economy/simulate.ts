import type { Pool } from '../../db.js';
import type { GovOptions } from '../government/options.js';
import { runTreasuryPass } from '../government/worker.js';
import type { EconomyOptions } from './close.js';
import { nextWeek, weekOf, type Week } from './weeks.js';
import { runEconomyPass } from './worker.js';

/**
 * Simulação da economia em semanas virtuais (calibração F4-01). Parte do mundo já semeado (seed
 * padrão, `seedWorld`) e da hora virtual atual do relógio; para cada semana, avança a hora até o
 * fim dela, roda a passada da economia (e a do tesouro, com o governo) e tira um retrato dos
 * domicílios que fecharam a semana. Só lê para o retrato; tudo que grava é a passada normal.
 *
 * O retrato usa números, nunca nomes: unidades, fração com dívida aberta, distribuição do saldo
 * por domicílio (p10/p50/p90, Gini, parte dos 10% mais ricos), renda mínima paga, conferências
 * E1–E5 (e E6 com o governo) e alertas abertos da economia e do governo.
 */
export interface SimWeek {
  period: string;
  units: number;
  /** Unidades com alguma dívida aberta ao fim da semana. */
  in_debt: number;
  in_debt_share: number;
  debts_open_cents: number;
  evictions: number;
  /** Unidades que receberam renda mínima na semana e o total pago. */
  min_income_units: number;
  min_income_cents: number;
  discretionary_cents: number;
  balance: { p10: number; p50: number; p90: number; mean: number; gini: number; top10_share: number };
  check: { ok: boolean | null; net_per_capita: number | null; in_band: boolean | null };
  treasury_check: { ok: boolean | null } | null;
  alerts: string[];
}

export interface SimReport {
  start_week: string;
  weeks: SimWeek[];
  ok: boolean;
}

/** Percentil por posição (vetor ordenado). */
function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

/** Gini de valores não negativos (0 = todos iguais), em milésimos inteiros para ficar determinístico. */
export function giniMilli(values: number[]): number {
  const v = values.map((x) => Math.max(0, x)).sort((a, b) => a - b);
  const n = v.length;
  const total = v.reduce((a, x) => a + x, 0);
  if (n === 0 || total === 0) return 0;
  let acc = 0;
  for (let i = 0; i < n; i++) acc += (2 * (i + 1) - n - 1) * v[i]!;
  return Math.round((acc / (n * total)) * 1000);
}

export async function weekSnapshot(pool: Pool, w: Week, gov: boolean): Promise<SimWeek> {
  const units = (
    await pool.query<{ id: string; summary: { income?: { min_income?: number }; paid?: Record<string, number>; eviction?: string } }>(
      `SELECT household_id AS id, summary FROM economy_household_weeks WHERE period = $1 AND status = 'closed' ORDER BY household_id`,
      [w.period],
    )
  ).rows;
  const ids = units.map((u) => u.id);
  const balances = (
    await pool.query<{ id: string; s: string }>(
      `SELECT a.owner_id AS id, coalesce(sum(e.amount_cents) FILTER (WHERE x.virtual_time < $2), 0) AS s
         FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id LEFT JOIN ledger_transactions x ON x.id = e.transaction_id
        WHERE a.owner_id = ANY($1::uuid[]) AND a.owner_kind IN ('household', 'citizen') AND a.type = 'checking'
          AND (a.owner_kind = 'household' OR NOT EXISTS (SELECT 1 FROM households h WHERE h.id = a.owner_id))
        GROUP BY a.owner_id`,
      [ids, w.end],
    )
  ).rows;
  const byId = new Map(balances.map((b) => [b.id, Number(b.s)]));
  const values = ids.map((id) => byId.get(id) ?? 0).sort((a, b) => a - b);
  const total = values.reduce((a, x) => a + x, 0);
  const top = values.slice(Math.floor(values.length * 0.9)).reduce((a, x) => a + x, 0);
  const debt = (
    await pool.query<{ n: string; s: string }>(
      `SELECT count(DISTINCT d.household_id) AS n,
              coalesce(sum(d.amount_cents - coalesce((SELECT sum(p.amount_cents) FROM household_debt_payments p WHERE p.debt_id = d.id), 0)), 0) AS s
         FROM household_debts d WHERE d.status = 'open' AND d.household_id = ANY($1::uuid[]) AND d.period <= $2`,
      [ids, w.period],
    )
  ).rows[0]!;
  const check = (
    await pool.query<{ ok: boolean; detail: { e5?: { net_per_capita?: number; in_band?: boolean } } }>('SELECT ok, detail FROM economy_checks WHERE period = $1', [
      w.period,
    ])
  ).rows[0];
  let treasury: SimWeek['treasury_check'] = null;
  if (gov) {
    const t = (
      await pool.query<{ ok: boolean }>('SELECT ok FROM gov_treasury_checks WHERE week = $1 ORDER BY seq DESC LIMIT 1', [w.period])
    ).rows[0];
    treasury = { ok: t ? t.ok : null };
  }
  const alerts = (
    await pool.query<{ kind: string }>(
      `SELECT kind FROM system_alerts WHERE (kind LIKE 'economy.%' OR kind LIKE 'gov.%') ORDER BY id`,
    )
  ).rows.map((r) => r.kind);
  const minIncome = units.map((u) => Number(u.summary.income?.min_income ?? 0));
  const inDebt = Number(debt.n);
  return {
    period: w.period,
    units: units.length,
    in_debt: inDebt,
    in_debt_share: units.length > 0 ? Math.round((inDebt / units.length) * 1000) / 1000 : 0,
    debts_open_cents: Number(debt.s),
    evictions: units.filter((u) => u.summary.eviction === 'done').length,
    min_income_units: minIncome.filter((x) => x > 0).length,
    min_income_cents: minIncome.reduce((a, x) => a + x, 0),
    discretionary_cents: units.reduce((a, u) => a + Number(u.summary.paid?.other ?? 0), 0),
    balance: {
      p10: pct(values, 10),
      p50: pct(values, 50),
      p90: pct(values, 90),
      mean: values.length > 0 ? Math.round(total / values.length) : 0,
      gini: giniMilli(values) / 1000,
      top10_share: total > 0 ? Math.round((top / total) * 1000) / 1000 : 0,
    },
    check: { ok: check ? check.ok : null, net_per_capita: check?.detail.e5?.net_per_capita ?? null, in_band: check?.detail.e5?.in_band ?? null },
    treasury_check: treasury,
    alerts,
  };
}

/**
 * Roda `weeks` semanas virtuais a partir da primeira semana inteira depois da hora virtual atual.
 * O relógio (world_clock) é avançado até o fim de cada semana, como o motor faria.
 */
export async function simulateEconomy(pool: Pool, o: EconomyOptions, opts: { weeks: number; gov?: GovOptions | null }): Promise<SimReport> {
  const t0 = (await pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
  let w = nextWeek(weekOf(t0));
  const start = w.period;
  const weeks: SimWeek[] = [];
  for (let i = 0; i < opts.weeks; i++, w = nextWeek(w)) {
    const now = w.end;
    await pool.query('UPDATE world_clock SET virtual_time = greatest(virtual_time, $1) WHERE id', [now]);
    const r = await runEconomyPass(pool, o, { now });
    if (r.failed > 0) throw new Error(`simulação: ${r.failed} unidade(s) falharam ao fechar ${w.period}`);
    if (opts.gov) {
      const t = await runTreasuryPass(pool, opts.gov, { now });
      if (t.failed > 0) throw new Error(`simulação: o tesouro falhou em ${w.period}`);
    }
    weeks.push(await weekSnapshot(pool, w, !!opts.gov));
  }
  const ok = weeks.every(
    (x) => x.check.ok === true && x.alerts.length === 0 && x.in_debt_share < 0.5 && (x.treasury_check === null || x.treasury_check.ok === true),
  );
  return { start_week: start, weeks, ok };
}
