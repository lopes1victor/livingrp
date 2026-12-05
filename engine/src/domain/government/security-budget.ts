import type { PoolClient } from '../../db.js';
import { weekOf } from '../economy/weeks.js';
import { freezeFor, NO_FREEZE } from './freeze.js';
import { fiscalParamsFor, initialTreasuryWeek, spendFor, spendOf } from './treasury.js';

/**
 * Verba de segurança da semana: a base única dos serviços pagos pela área segurança (a escolta do
 * governador, F5-18, e as viaturas da patrulha física da polícia). Nenhum deles lança no ledger: o
 * dinheiro da área já sai do tesouro no fechamento (`gov:spend:<W>:security`); a verba só decide
 * QUANTO do serviço sai (nota no ADR 0011 §6.4). Contingenciar a segurança (budget.freeze) tira
 * verba daqui também: menos viaturas na rua na semana em que o congelamento vale.
 */
export interface SecurityBudget {
  week: string;
  /** Gasto semanal da segurança que vale para a decisão (o mesmo que o tesouro gasta em W). */
  weekly_cents: number;
  /** W é a semana inicial do tesouro (a da 1ª linha de fiscal_params). */
  initial_week: boolean;
  /** Receita das coortes de W (gov:cohort_tax:W:), só quando W é a inicial e já fechou; senão null. */
  revenue_cents: number | null;
  /** Parte da verba da lei congelada pelo contingenciamento vigente em W (só quando há). */
  frozen_cents?: number;
}

/**
 * Verba de segurança da semana virtual de `at`, a mesma conta do fechamento do tesouro
 * (`spendFor`): o gasto da lei vigente em W, que só é zero na semana inicial sem receita, menos o
 * contingenciamento vigente em W. A receita de W só existe quando W fecha; enquanto a semana
 * inicial está aberta, vale a lei (o mundo novo não fica sem o serviço na primeira semana fiscal).
 * Antes da semana inicial (o seed grava a 1ª lei para a semana SEGUINTE), vale a lei da semana
 * inicial: o serviço já existe e o tesouro ainda não fecha nada (o fechamento não muda). Sem lei
 * nenhuma → 0.
 */
export async function securityBudget(client: Pick<PoolClient, 'query'>, at: Date): Promise<SecurityBudget> {
  const week = weekOf(at).period;
  const fiscal = await fiscalParamsFor(client, week);
  const initialWeek = await initialTreasuryWeek(client);
  if (!fiscal) {
    // Semana anterior à inicial do tesouro: a lei vigente na semana inicial (a 1ª lei do mundo).
    const first = initialWeek && week < initialWeek ? await fiscalParamsFor(client, initialWeek) : null;
    return { week, weekly_cents: first ? spendOf(first).security : 0, initial_week: false, revenue_cents: null };
  }
  const freeze = await freezeFor(client, week);
  const initial = week === initialWeek;
  const closed = initial && ((await client.query('SELECT 1 FROM gov_treasury_weeks WHERE week = $1', [week])).rowCount ?? 0) > 0;
  if (!closed) {
    const law = spendFor(fiscal, 1, false, NO_FREEZE).security;
    const net = spendFor(fiscal, 1, false, freeze).security;
    return { week, weekly_cents: net, initial_week: initial, revenue_cents: null, ...(law > net ? { frozen_cents: law - net } : {}) };
  }
  const revenue = Number(
    (
      await client.query<{ s: string }>(
        `SELECT coalesce(sum(e.amount_cents), 0) AS s
           FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id
          WHERE x.idempotency_key LIKE $1 AND e.amount_cents > 0`,
        [`gov:cohort_tax:${week}:%`],
      )
    ).rows[0]!.s,
  );
  const law = spendFor(fiscal, revenue, true).security;
  const net = spendFor(fiscal, revenue, true, freeze).security;
  return { week, weekly_cents: net, initial_week: true, revenue_cents: revenue, ...(law > net ? { frozen_cents: law - net } : {}) };
}
