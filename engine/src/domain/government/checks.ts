import type { Logger } from 'pino';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { freezeFor } from './freeze.js';
import { AREAS } from './options.js';
import { stateJurisdictionId } from './seed.js';
import { applyBps } from './math.js';
import { cohortTaxOf, fiscalParamsFor, initialTreasuryWeek, spendFor } from './treasury.js';

/**
 * E6, conferência do tesouro (ADR 0011 §6.4): exata, por semana de atribuição (a semana vem na
 * chave: `gov:<família>:<semana>:…`). Só registra: divergência vira gov_treasury_checks.ok = false
 * e system_alerts.
 *
 *  - famílias fechadas: TODA linha da conta do tesouro tem chave de uma das quatro famílias, com
 *    semana válida (`admin:`, seed ou transferência manual quebram a E6);
 *  - `gov:cohort_tax:` de cada região em W = min(parte, teto) de cada parte, recalculado de
 *    gov_cohort_tax_bases com o fiscal_params vigente em W e com as constantes de teto GRAVADAS
 *    na semana (mudar a config depois não quebra a E6 de semanas antigas), e o lançamento existe
 *    se e só se o valor > 0;
 *  - `gov:spend:` de cada área em W = floor100(gasto semanal × fatia / 10000) da linha vigente em
 *    W (zero só na semana inicial do tesouro sem receita gravada), menos o contingenciamento
 *    vigente em W (gov_budget_freezes), exatamente um por área com valor > 0, e nenhum outro (em
 *    modo crise, as contas a pagar de competência W, com o mesmo desconto);
 *  - `gov:tax:income:` / `gov:tax:consumption:`: a retenção no fechamento do domicílio ainda não
 *    existe nesta versão (parte seguinte do ADR 0011); qualquer linha dessas famílias é divergência
 *    até o verificador da fonte (econ:wage:/econ:expense:) entrar com ela.
 *
 * Estado quebrado (LW_GOV_FISCAL_CRISIS): numa semana fechada em modo crise (gov_crisis_weeks),
 * nenhum `gov:spend:`; as contas a pagar de competência W somam, por área, o gasto da linha vigente;
 * cada `gov:pay:<W>:<id>` paga exatamente a conta <id>, marcada paga em W (e toda conta paga em W
 * tem o seu); `gov:interest:<W>:<título>` = taxa × principal de cada título anterior a W;
 * `gov:bond:<W>:<série>` = principal de cada título emitido em W; `gov:opening:` só na primeira
 * semana da crise, com o valor do marcador. Fora do modo crise, essas famílias são divergência.
 */

const FAMILY_RE = /^gov:(cohort_tax|spend|pay|interest|bond|opening|tax:income|tax:consumption):(\d{4}-W\d{2}):\S/;
const CRISIS_FAMILIES = ['pay', 'interest', 'bond', 'opening'];

export interface TreasuryCheck {
  ok: boolean;
  detail: {
    week: string;
    bad_family: string[];
    cohort_tax: Array<{ region: string; expected: number; stored: number; ledger: number; reason: string }>;
    spend: Array<{ key: string; expected: number; ledger: number }>;
    /** Só no modo crise (ou família da crise fora dele): item, esperado e encontrado. */
    crisis: Array<{ item: string; expected: number; actual: number }>;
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
export async function computeTreasuryCheck(client: Pick<PoolClient, 'query'>, week: string): Promise<TreasuryCheck> {
  const detail: TreasuryCheck['detail'] = { week, bad_family: [], cohort_tax: [], spend: [], crisis: [], tax_unsupported: [], balance_week: 0 };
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
      cap_consumption_per_capita_cents: string;
      cap_wage_per_worker_cents: string;
    }>('SELECT * FROM gov_cohort_tax_bases WHERE week = $1 ORDER BY region_code', [week])
  ).rows;
  const seen = new Set<string>();
  let revenue = 0;
  for (const b of bases) {
    revenue += Number(b.amount_cents);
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
        { consumptionPerCapita: Number(b.cap_consumption_per_capita_cents), wagePerWorker: Number(b.cap_wage_per_worker_cents) },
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

  // Gasto: exatamente um por área com valor > 0, com o valor da linha vigente em W (zero só na
  // semana inicial sem receita).
  const expected = fiscal ? spendFor(fiscal, revenue, week === (await initialTreasuryWeek(client)), await freezeFor(client, week)) : null;
  const crisisWeek = (await client.query('SELECT 1 FROM gov_crisis_weeks WHERE week = $1', [week])).rows.length > 0;
  const spendKeys = new Set<string>();
  for (const a of AREAS) {
    const key = `gov:spend:${week}:${a}`;
    spendKeys.add(key);
    const exp = expected && !crisisWeek ? expected[a] : 0;
    const led = -(ofWeek.get(key) ?? 0);
    if (led !== exp) detail.spend.push({ key, expected: exp, ledger: led });
  }
  for (const [key, amount] of ofWeek) {
    if (key.startsWith('gov:spend:') && !spendKeys.has(key)) detail.spend.push({ key, expected: 0, ledger: -amount });
  }

  if (crisisWeek) await checkCrisisWeek(client, week, ofWeek, expected, detail.crisis);
  else {
    for (const [key, amount] of ofWeek) {
      if (CRISIS_FAMILIES.includes(key.split(':')[1]!)) detail.crisis.push({ item: key, expected: 0, actual: amount });
    }
  }

  const ok =
    detail.bad_family.length === 0 &&
    detail.cohort_tax.length === 0 &&
    detail.spend.length === 0 &&
    detail.crisis.length === 0 &&
    detail.tax_unsupported.length === 0;
  return { ok, detail };
}

/** E6 da semana em modo crise: contas a pagar, pagamentos, juros, títulos e o caixa inicial. */
async function checkCrisisWeek(
  client: Pick<PoolClient, 'query'>,
  week: string,
  ofWeek: Map<string, number>,
  expected: Record<(typeof AREAS)[number], number> | null,
  out: TreasuryCheck['detail']['crisis'],
): Promise<void> {
  const seen = new Set<string>();
  const want = (item: string, exp: number) => {
    seen.add(item);
    const actual = ofWeek.get(item) ?? 0;
    if (actual !== exp) out.push({ item, expected: exp, actual });
  };
  // Custeio de W: as contas a pagar de competência W somam o gasto de cada área.
  const comp = new Map(
    (
      await client.query<{ area: string; s: string }>('SELECT area, sum(amount_cents) AS s FROM gov_payables WHERE week = $1 GROUP BY area', [week])
    ).rows.map((r) => [r.area, Number(r.s)]),
  );
  for (const a of AREAS) {
    const exp = expected ? expected[a] : 0;
    const got = comp.get(a) ?? 0;
    if (got !== exp) out.push({ item: `payables:${week}:${a}`, expected: exp, actual: got });
  }
  // Pagamentos: cada conta paga em W tem o seu lançamento, com o valor da conta.
  const paid = (
    await client.query<{ id: string; amount_cents: string }>('SELECT id, amount_cents FROM gov_payables WHERE paid_week = $1 ORDER BY id', [week])
  ).rows;
  for (const p of paid) want(`gov:pay:${week}:${p.id}`, -Number(p.amount_cents));
  // Juros: cada título anterior a W, taxa gravada × principal.
  const bonds = (
    await client.query<{ id: string; series: string; principal_cents: string; rate_bps_week: number; issued_week: string }>(
      'SELECT id, series, principal_cents, rate_bps_week, issued_week FROM gov_bonds WHERE issued_week <= $1 ORDER BY id',
      [week],
    )
  ).rows;
  for (const b of bonds) {
    if (b.issued_week < week) {
      const amount = applyBps(Number(b.principal_cents), b.rate_bps_week);
      if (amount > 0) want(`gov:interest:${week}:${b.id}`, -amount);
    } else want(`gov:bond:${week}:${b.series}`, Number(b.principal_cents));
  }
  // Caixa inicial: só na primeira semana da crise, com o valor do marcador.
  const marker = (await client.query<{ first_week: string; opening_cents: string }>('SELECT first_week, opening_cents FROM gov_fiscal_crisis')).rows[0];
  if (marker && marker.first_week === week && Number(marker.opening_cents) > 0) want(`gov:opening:${week}:cash`, -Number(marker.opening_cents));
  for (const [key, amount] of ofWeek) {
    if (CRISIS_FAMILIES.includes(key.split(':')[1]!) && !seen.has(key)) out.push({ item: key, expected: 0, actual: amount });
  }
}

/**
 * Semanas prontas para a E6: o gov_treasury fechou W e todas as unidades da economia fecharam W
 * (a conferência E1–E5 de W existe, ADR 0008 §9), e ainda sem E6, ou com lançamento atribuído a W
 * gravado depois da última E6 (um lançamento atrasado reabre a E6 da semana dele).
 */
export async function treasuryWeeksToCheck(client: Pick<PoolClient, 'query'>): Promise<string[]> {
  const account = await treasuryAccount(client);
  // Só as linhas da conta do tesouro (índice ledger_entries_account_idx), agrupadas pela semana de
  // atribuição da chave, uma vez por chamada: o custo não cresce com o resto do ledger.
  const { rows } = await client.query<{ week: string }>(
    `WITH late AS (
       SELECT substring(x.idempotency_key FROM '^gov:(?:cohort_tax|spend|pay|interest|bond|opening|tax:income|tax:consumption):([0-9]{4}-W[0-9]{2}):') AS week,
              max(x.created_at) AS at
         FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
        WHERE e.account_id = $1
        GROUP BY 1
     ),
     last AS (SELECT week, max(created_at) AS at FROM gov_treasury_checks GROUP BY week)
     SELECT t.week FROM gov_treasury_weeks t
       LEFT JOIN last l ON l.week = t.week
       LEFT JOIN late x ON x.week = t.week
      WHERE EXISTS (SELECT 1 FROM economy_checks c WHERE c.period = t.week)
        AND (l.week IS NULL OR x.at > l.at)
      ORDER BY t.week`,
    [account],
  );
  return rows.map((r) => r.week);
}

/** Roda e grava a E6 das semanas prontas. Devolve quantas conferências gravou. */
export async function runTreasuryChecks(pool: Pool, logger?: Pick<Logger, 'error'>): Promise<number> {
  const weeks = await treasuryWeeksToCheck(pool);
  let done = 0;
  for (const week of weeks) {
    const client = await pool.connect();
    let result: TreasuryCheck;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      result = await computeTreasuryCheck(client, week);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      logger?.error({ err, alert: 'gov.treasury_check_error', week }, 'governo: erro na conferência E6');
      throw err;
    } finally {
      client.release();
    }
    // Numeração segura com mais de uma instância: trava por semana, e o seq sai sob a trava.
    await withTransaction(pool, async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('gov:treasury_check:' || $1))`, [week]);
      await c.query(
        `INSERT INTO gov_treasury_checks (week, seq, ok, detail)
         SELECT $1, coalesce(max(seq), 0) + 1, $2, $3::jsonb FROM gov_treasury_checks WHERE week = $1`,
        [week, result.ok, JSON.stringify(result.detail)],
      );
    });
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
