import type { Logger } from 'pino';
import type { Pool, PoolClient } from '../../db.js';
import { AREAS, type GovOptions } from './options.js';
import { stateJurisdictionId } from './seed.js';
import { cohortTaxOf, fiscalParamsFor, spendOf } from './treasury.js';

/**
 * E6, conferência do tesouro (ADR 0011 §6.4): exata, por semana de atribuição (a semana vem na
 * chave: `gov:<família>:<semana>:…`). Só registra: divergência vira gov_treasury_checks.ok = false
 * e system_alerts.
 *
 *  - famílias fechadas: TODA linha da conta do tesouro tem chave de uma das quatro famílias, com
 *    semana válida (`admin:`, seed ou transferência manual quebram a E6);
 *  - `gov:cohort_tax:` de cada região em W = min(parte, teto) de cada parte, recalculado de
 *    gov_cohort_tax_bases com o fiscal_params vigente em W, e o lançamento existe se e só se o
 *    valor > 0;
 *  - `gov:spend:` de cada área em W = floor100(gasto semanal × fatia / 10000) da linha vigente em
 *    W, exatamente um por área com valor > 0, e nenhum outro;
 *  - `gov:tax:income:` / `gov:tax:consumption:`: a retenção no fechamento do domicílio ainda não
 *    existe nesta versão (parte seguinte do ADR 0011); qualquer linha dessas famílias é divergência
 *    até o verificador da fonte (econ:wage:/econ:expense:) entrar com ela.
 */

const FAMILY_RE = /^gov:(cohort_tax|spend|tax:income|tax:consumption):(\d{4}-W\d{2}):\S/;

export interface TreasuryCheck {
  ok: boolean;
  detail: {
    week: string;
    bad_family: string[];
    cohort_tax: Array<{ region: string; expected: number; stored: number; ledger: number; reason: string }>;
    spend: Array<{ key: string; expected: number; ledger: number }>;
    tax_unsupported: string[];
    balance_week: number;
  };
}

async function treasuryAccount(client: Pick<PoolClient, 'query'>): Promise<string | null> {
  const owner = await stateJurisdictionId(client);
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM accounts WHERE owner_kind = 'government' AND owner_id = $1 AND type = 'checking'`,
    [owner],
  );
  return rows[0]?.id ?? null;
}

/** Calcula a E6 da semana `week` num retrato aberto pelo chamador (REPEATABLE READ READ ONLY). */
export async function computeTreasuryCheck(client: Pick<PoolClient, 'query'>, week: string, o: GovOptions): Promise<TreasuryCheck> {
  const detail: TreasuryCheck['detail'] = { week, bad_family: [], cohort_tax: [], spend: [], tax_unsupported: [], balance_week: 0 };
  const account = await treasuryAccount(client);
  if (!account) return { ok: true, detail };
  const lines = (
    await client.query<{ key: string; amount: string }>(
      `SELECT x.idempotency_key AS key, sum(e.amount_cents) AS amount
         FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
        WHERE e.account_id = $1 GROUP BY x.idempotency_key ORDER BY x.idempotency_key`,
      [account],
    )
  ).rows.map((r) => ({ key: r.key, amount: Number(r.amount) }));

  const ofWeek = new Map<string, number>();
  for (const l of lines) {
    const m = FAMILY_RE.exec(l.key);
    if (!m) {
      detail.bad_family.push(l.key);
      continue;
    }
    if (m[2] !== week) continue;
    ofWeek.set(l.key, l.amount);
    detail.balance_week += l.amount;
    if (m[1] === 'tax:income' || m[1] === 'tax:consumption') detail.tax_unsupported.push(l.key);
  }

  const fiscal = await fiscalParamsFor(client, week);
  // Receita das coortes: cada base gravada, recalculada, contra o lançamento.
  const bases = (
    await client.query<{
      region_code: string;
      consumption_cents: string;
      income_cents: string;
      consumption_tax_bps: number;
      income_tax_bps: number;
      cap_consumption_cents: string;
      cap_income_cents: string;
      amount_cents: string;
      people: number;
      workers: number;
    }>('SELECT * FROM gov_cohort_tax_bases WHERE week = $1 ORDER BY region_code', [week])
  ).rows;
  const seen = new Set<string>();
  for (const b of bases) {
    const key = `gov:cohort_tax:${week}:${b.region_code}`;
    seen.add(key);
    const stored = Number(b.amount_cents);
    const ledger = ofWeek.get(key) ?? 0;
    let reason = '';
    if (!fiscal) reason = 'no_fiscal_params';
    else {
      const t = cohortTaxOf(
        { consumption: Number(b.consumption_cents), income: Number(b.income_cents), people: b.people, workers: b.workers },
        fiscal,
        { consumptionPerCapita: o.capConsumptionPerCapita, wagePerWorker: o.capWagePerWorker },
      );
      if (b.consumption_tax_bps !== fiscal.consumption_tax_bps || b.income_tax_bps !== fiscal.income_tax_bps) reason = 'rates';
      else if (Number(b.cap_consumption_cents) !== t.cap_consumption_cents || Number(b.cap_income_cents) !== t.cap_income_cents) reason = 'cap';
      else if (stored !== t.amount_cents) reason = 'amount';
      else if (ledger !== stored) reason = 'ledger';
      if (reason) detail.cohort_tax.push({ region: b.region_code, expected: t.amount_cents, stored, ledger, reason });
      continue;
    }
    detail.cohort_tax.push({ region: b.region_code, expected: 0, stored, ledger, reason });
  }
  for (const [key, amount] of ofWeek) {
    if (key.startsWith('gov:cohort_tax:') && !seen.has(key)) {
      detail.cohort_tax.push({ region: key.split(':')[3] ?? '?', expected: 0, stored: 0, ledger: amount, reason: 'no_base' });
    }
  }

  // Gasto: exatamente um por área com valor > 0, com o valor da linha vigente em W.
  const expected = fiscal ? spendOf(fiscal) : null;
  const spendKeys = new Set<string>();
  for (const a of AREAS) {
    const key = `gov:spend:${week}:${a}`;
    spendKeys.add(key);
    const exp = expected ? expected[a] : 0;
    const led = -(ofWeek.get(key) ?? 0);
    if (led !== exp) detail.spend.push({ key, expected: exp, ledger: led });
  }
  for (const [key, amount] of ofWeek) {
    if (key.startsWith('gov:spend:') && !spendKeys.has(key)) detail.spend.push({ key, expected: 0, ledger: -amount });
  }

  const ok = detail.bad_family.length === 0 && detail.cohort_tax.length === 0 && detail.spend.length === 0 && detail.tax_unsupported.length === 0;
  return { ok, detail };
}

/**
 * Semanas prontas para a E6: o gov_treasury fechou W e todas as unidades da economia fecharam W
 * (a conferência E1–E5 de W existe, ADR 0008 §9), e ainda sem E6, ou com lançamento atribuído a W
 * gravado depois da última E6 (um lançamento atrasado reabre a E6 da semana dele).
 */
export async function treasuryWeeksToCheck(client: Pick<PoolClient, 'query'>): Promise<string[]> {
  const { rows } = await client.query<{ week: string }>(
    `SELECT t.week FROM gov_treasury_weeks t
      WHERE EXISTS (SELECT 1 FROM economy_checks c WHERE c.period = t.week)
        AND (NOT EXISTS (SELECT 1 FROM gov_treasury_checks k WHERE k.week = t.week)
             OR EXISTS (SELECT 1 FROM ledger_transactions x
                         WHERE x.idempotency_key ~ ('^gov:[a-z_:]+:' || t.week || ':')
                           AND x.created_at > (SELECT max(k.created_at) FROM gov_treasury_checks k WHERE k.week = t.week)))
      ORDER BY t.week`,
  );
  return rows.map((r) => r.week);
}

/** Roda e grava a E6 das semanas prontas. Devolve quantas conferências gravou. */
export async function runTreasuryChecks(pool: Pool, o: GovOptions, logger?: Pick<Logger, 'error'>): Promise<number> {
  const weeks = await treasuryWeeksToCheck(pool);
  let done = 0;
  for (const week of weeks) {
    const client = await pool.connect();
    let result: TreasuryCheck;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      result = await computeTreasuryCheck(client, week, o);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      logger?.error({ err, alert: 'gov.treasury_check_error', week }, 'governo: erro na conferência E6');
      throw err;
    } finally {
      client.release();
    }
    await pool.query(
      `INSERT INTO gov_treasury_checks (week, seq, ok, detail)
       SELECT $1, coalesce(max(seq), 0) + 1, $2, $3::jsonb FROM gov_treasury_checks WHERE week = $1`,
      [week, result.ok, JSON.stringify(result.detail)],
    );
    done++;
    if (!result.ok) {
      await pool
        .query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.treasury_check_failed', 'warning', $1, $2::jsonb)`, [
          `tick:gov:${week}`,
          JSON.stringify(result.detail),
        ])
        .catch(() => undefined);
    }
  }
  return done;
}
