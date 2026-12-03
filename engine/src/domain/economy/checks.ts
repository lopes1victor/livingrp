import type { PoolClient } from '../../db.js';
import type { EconomyOptions } from './close.js';
import { weekByPeriod } from './weeks.js';

/**
 * Conferência semanal E1–E5 (ADR 0008 §9), num retrato REPEATABLE READ READ ONLY aberto pelo
 * chamador. Só registra: divergência vira economy_checks.ok = false e system_alerts.
 *
 *  E1 emissão com tick: só nas famílias econ:wage:/econ:endow: (o banco já recusa o resto);
 *  E2 cada salário abstrato da semana + o atraso criado para o mesmo período = salário do período
 *     (os pagamentos de atraso, econ:wage:<occ>:<n>:arrears:<semana>, ficam de fora);
 *  E3 nenhuma conta de NPC/domicílio negativa;
 *  E4 cada dívida: Σ pagamentos = Σ das transações econ:debt:<id>:*;
 *  E5 balanço exato das contas de NPC na semana: ΔM = emitido + entrada do jogador (ext:qbox)
 *     − absorvido (sys:world) + outros; "outros" tem de ser 0 (não há outro caminho de dinheiro);
 *     e a emissão líquida per capita (sem o dote, que é único por pessoa) fica dentro da faixa
 *     configurada (senão, alerta).
 */
export interface EconomyCheck {
  ok: boolean;
  detail: {
    e1: string[];
    e2: Array<{ key: string; paid: number; arrears: number; salary: number }>;
    e3: string[];
    e4: Array<{ debt_id: string; payments: number; ledger: number }>;
    e5: { delta: number; issued: number; endowment: number; qbox: number; sunk: number; other: number; individuals: number; net_per_capita: number; in_band: boolean; frozen: number };
  };
}

const NPC_ACCOUNTS = `SELECT a.id FROM accounts a
   WHERE a.owner_kind = 'household'
      OR (a.owner_kind = 'citizen' AND EXISTS (SELECT 1 FROM citizens c WHERE c.id = a.owner_id AND c.kind = 'npc'))`;

export async function computeEconomyCheck(client: Pick<PoolClient, 'query'>, period: string, o: EconomyOptions): Promise<EconomyCheck> {
  const w = weekByPeriod(period);
  const e1 = (
    await client.query<{ idempotency_key: string }>(
      `SELECT DISTINCT x.idempotency_key FROM ledger_transactions x
         JOIN ledger_entries e ON e.transaction_id = x.id JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
        WHERE e.amount_cents < 0 AND x.caused_by LIKE 'tick:%' AND x.virtual_time >= $1 AND x.virtual_time < $2
          AND x.idempotency_key !~ '^econ:(wage|endow):\\S'`,
      [w.start, w.end],
    )
  ).rows.map((r) => r.idempotency_key);

  const e2 = (
    await client.query<{ key: string; paid: string; arrears: string; salary: string }>(
      `SELECT x.idempotency_key AS key, e.amount_cents AS paid,
              coalesce((SELECT amount_cents FROM abstract_wage_arrears r
                         WHERE r.occupation_id = split_part(x.idempotency_key, ':', 3)::uuid
                           AND r.period_no = split_part(x.idempotency_key, ':', 4)::int AND r.period = $3), 0) AS arrears,
              o.salary_cents AS salary
         FROM ledger_transactions x
         JOIN ledger_entries e ON e.transaction_id = x.id AND e.amount_cents > 0
         JOIN occupations o ON o.id = split_part(x.idempotency_key, ':', 3)::uuid
        WHERE x.idempotency_key ~ '^econ:wage:[0-9a-f-]{36}:[0-9]+$' AND x.virtual_time >= $1 AND x.virtual_time < $2`,
      [w.start, w.end, period],
    )
  ).rows
    .map((r) => ({ key: r.key, paid: Number(r.paid), arrears: Number(r.arrears), salary: Number(r.salary) }))
    .filter((r) => r.paid + r.arrears !== r.salary);

  const e3 = (
    await client.query<{ id: string }>(
      `SELECT a.id FROM accounts a JOIN ledger_entries e ON e.account_id = a.id
        WHERE a.id IN (${NPC_ACCOUNTS}) GROUP BY a.id HAVING sum(e.amount_cents) < 0`,
    )
  ).rows.map((r) => r.id);

  const e4 = (
    await client.query<{ debt_id: string; payments: string; ledger: string }>(
      // Uma passada em cada lado (não uma busca por dívida): também pega pagamento no ledger sem linha.
      `WITH pay AS (SELECT debt_id::text AS debt_id, sum(amount_cents) AS s FROM household_debt_payments GROUP BY 1),
            led AS (SELECT split_part(x.idempotency_key, ':', 3) AS debt_id, sum(e.amount_cents) AS s
                      FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id
                      JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                     WHERE x.idempotency_key LIKE 'econ:debt:%' GROUP BY 1)
       SELECT coalesce(pay.debt_id, led.debt_id) AS debt_id, coalesce(pay.s, 0) AS payments, coalesce(led.s, 0) AS ledger
         FROM pay FULL JOIN led ON led.debt_id = pay.debt_id
        WHERE coalesce(pay.s, 0) <> coalesce(led.s, 0)`,
    )
  ).rows
    .map((r) => ({ debt_id: r.debt_id, payments: Number(r.payments), ledger: Number(r.ledger) }))
    .filter((r) => r.payments !== r.ledger);

  const flows = (
    await client.query<{ delta: string; issued: string; qbox: string; sunk: string; endowment: string }>(
      `WITH npc AS (${NPC_ACCOUNTS}),
            tx AS (SELECT x.id FROM ledger_transactions x WHERE x.virtual_time >= $1 AND x.virtual_time < $2)
       SELECT
         coalesce((SELECT sum(e.amount_cents) FROM ledger_entries e WHERE e.transaction_id IN (SELECT id FROM tx) AND e.account_id IN (SELECT id FROM npc)), 0) AS delta,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                    WHERE e.transaction_id IN (SELECT id FROM tx) AND e.amount_cents < 0), 0) AS issued,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'ext:qbox'
                    WHERE e.transaction_id IN (SELECT id FROM tx)), 0) AS qbox,
         coalesce((SELECT sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                    WHERE e.transaction_id IN (SELECT id FROM tx) AND e.amount_cents > 0), 0) AS sunk,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                     JOIN ledger_transactions x ON x.id = e.transaction_id
                    WHERE e.transaction_id IN (SELECT id FROM tx) AND e.amount_cents < 0 AND x.idempotency_key LIKE 'econ:endow:%'), 0) AS endowment`,
      [w.start, w.end],
    )
  ).rows[0]!;
  const individuals = Number(
    (
      await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM (
           SELECT m.citizen_id FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
            WHERE m.citizen_id IS NOT NULL AND e.virtual_time < $1 GROUP BY m.citizen_id HAVING sum(m.delta) = 1) x`,
        [w.end],
      )
    ).rows[0]!.n,
  );
  const frozen = Number(
    (
      await client.query<{ s: string }>(
        `SELECT coalesce(sum(e.amount_cents), 0) AS s FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
           JOIN accounts a ON a.id = e.account_id
          WHERE x.virtual_time < $1 AND (
                (a.owner_kind = 'citizen' AND EXISTS (SELECT 1 FROM citizens c WHERE c.id = a.owner_id AND c.kind = 'npc' AND c.status IN ('dead', 'emigrated')))
             OR (a.owner_kind = 'household' AND EXISTS (SELECT 1 FROM economy_household_weeks k
                   WHERE k.household_id = a.owner_id AND k.period = $2 AND k.status = 'frozen')))`,
        [w.end, period],
      )
    ).rows[0]!.s,
  );
  const issued = Number(flows.issued);
  const sunk = Number(flows.sunk);
  const qbox = Number(flows.qbox);
  const delta = Number(flows.delta);
  const other = delta - (issued + qbox - sunk);
  const endowment = Number(flows.endowment);
  // O dote é único por pessoa (§3.4): entra no balanço exato, mas não na faixa per capita da semana.
  const net = individuals > 0 ? (issued - endowment - sunk) / individuals : 0;
  const inBand = net >= o.netIssueBand[0] && net <= o.netIssueBand[1];
  const e5 = { delta, issued, endowment, qbox, sunk, other, individuals, net_per_capita: Math.round(net), in_band: inBand, frozen };
  const ok = e1.length === 0 && e2.length === 0 && e3.length === 0 && e4.length === 0 && other === 0 && inBand;
  return { ok, detail: { e1, e2, e3, e4, e5 } };
}
