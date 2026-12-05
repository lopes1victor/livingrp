import type { PoolClient } from '../../db.js';
import type { EconomyOptions } from './close.js';
import { minIncomeFor } from './prices.js';
import { weekByPeriod } from './weeks.js';

/**
 * Conferência semanal E1–E5 (ADR 0008 §9), num retrato REPEATABLE READ READ ONLY aberto pelo
 * chamador. Só registra: divergência vira economy_checks.ok = false e system_alerts.
 *
 *  E1 emissão com tick: só nas famílias econ:wage:/econ:endow:, gov:cohort_tax: e gov:bond: (ADR 0011 §6.4, 0047;
 *     o banco já recusa o resto);
 *  E2 para TODO período abstrato que terminou na semana (de NPC contado no fim do período):
 *     pago (econ:wage:<occ>:<n>) + atraso criado na semana = salário do período; e nenhum
 *     pagamento sem período devido (os pagamentos de atraso, econ:wage:<occ>:<n>:arrears:<semana>,
 *     ficam de fora); e a renda mínima (econ:wage:floor:<unidade>:<semana>, F4-01): cada pagamento
 *     da semana = o min_income gravado no marcador fechado da unidade em W, e nenhum acima do teto
 *     (maior piso das regiões + a maior comida por membro além do primeiro);
 *  E3 nenhuma conta de NPC/domicílio negativa;
 *  E4 cada dívida: Σ pagamentos = Σ das transações econ:debt:<id>:*;
 *  E5 balanço exato das contas de NPC na semana, separando o congelado: ΔM_ativo = emitido +
 *     entrada do jogador (ext:qbox) − absorvido (sys:world) − impostos pagos ao governo
 *     (gov:tax:income:/gov:tax:consumption:, ADR 0011 §6.4) − Δcongelado + outros; "outros" tem de
 *     ser 0 (não há outro caminho de dinheiro); e a emissão líquida que ficou ativa, per capita
 *     (sem o dote, que é único por pessoa, e sem o que entrou em conta congelada), fica dentro da
 *     faixa configurada (senão, alerta).
 */
export interface EconomyCheck {
  ok: boolean;
  detail: {
    e1: string[];
    e2: Array<{ key: string; paid: number; arrears: number; salary: number }>;
    e3: string[];
    e4: Array<{ debt_id: string; payments: number; ledger: number }>;
    e5: {
      delta: number;
      active_delta: number;
      issued: number;
      endowment: number;
      qbox: number;
      sunk: number;
      taxes: number;
      other: number;
      individuals: number;
      net_per_capita: number;
      in_band: boolean;
      frozen: number;
      frozen_delta: number;
    };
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
          AND x.idempotency_key !~ '^econ:(wage|endow):\\S' AND x.idempotency_key !~ '^gov:(cohort_tax|bond):\\S'`,
      [w.start, w.end],
    )
  ).rows.map((r) => r.idempotency_key);

  // E2 a partir das ocupações: os períodos abstratos que TERMINARAM em W (fim ≤ valid_to), de NPC
  // contado no fim do período e cuja unidade fechou W, contra o pago (econ:wage:<occ>:<n> da
  // semana) e o atraso criado na semana. Um período devido sem pagamento nem atraso aparece
  // (salary > 0, paid = arrears = 0), assim como um pagamento sem período devido. A unidade que
  // ainda não fechou W não é conferida aqui: as conferências só rodam depois de a passada fechar
  // todas as unidades (worker.ts).
  const e2 = (
    await client.query<{ key: string; paid: string; arrears: string; salary: string }>(
      `WITH occ AS (
         SELECT o.id, o.citizen_id, o.salary_cents, o.valid_from, o.valid_to,
                (CASE o.pay_period WHEN 'hourly' THEN 3600000 WHEN 'daily' THEN 86400000
                                   WHEN 'monthly' THEN 2592000000 ELSE 604800000 END)::bigint AS len
           FROM occupations o JOIN citizens c ON c.id = o.citizen_id AND c.kind = 'npc'
          WHERE o.employment_type = 'employee' AND o.employer_citizen_id IS NULL AND o.employer_business_id IS NULL
            AND o.salary_cents > 0 AND o.valid_from < $2 AND (o.valid_to IS NULL OR o.valid_to > $1)
       ), per AS (
         SELECT occ.id, occ.citizen_id, occ.salary_cents, occ.valid_to, n,
                occ.valid_from + ((n + 1) * occ.len) * interval '1 millisecond' AS pend
           FROM occ, generate_series(
                  greatest(0, floor(extract(epoch FROM ($1::timestamptz - occ.valid_from)) * 1000 / occ.len)::int - 1),
                  greatest(0, ceil(extract(epoch FROM ($2::timestamptz - occ.valid_from)) * 1000 / occ.len)::int)) AS n
       ), expected AS (
         SELECT 'econ:wage:' || per.id || ':' || per.n AS key, per.salary_cents AS salary
           FROM per
          WHERE per.pend >= $1 AND per.pend < $2 AND (per.valid_to IS NULL OR per.pend <= per.valid_to)
            AND (SELECT coalesce(sum(m.delta), 0) FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
                  WHERE m.citizen_id = per.citizen_id AND e.virtual_time < per.pend) = 1
            -- só pessoas de unidade que fechou (ou congelou) W: a semana parcial de entrada não é
            -- fechada (§5.2), e os períodos dela não são devidos
            AND EXISTS (SELECT 1 FROM economy_household_weeks k
                         WHERE k.period = $3 AND (k.household_id = per.citizen_id
                            OR k.household_id IN (SELECT hm.household_id FROM household_members hm WHERE hm.citizen_id = per.citizen_id)))
       ), paid AS (
         SELECT x.idempotency_key AS key, sum(e.amount_cents) AS s
           FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id AND e.amount_cents > 0
          WHERE x.idempotency_key ~ '^econ:wage:[0-9a-f-]{36}:[0-9]+$' AND x.virtual_time >= $1 AND x.virtual_time < $2
          GROUP BY 1
       ), arr AS (
         SELECT 'econ:wage:' || occupation_id || ':' || period_no AS key, amount_cents AS s FROM abstract_wage_arrears WHERE period = $3
       )
       SELECT coalesce(expected.key, paid.key, arr.key) AS key, coalesce(paid.s, 0) AS paid,
              coalesce(arr.s, 0) AS arrears, coalesce(expected.salary, 0) AS salary
         FROM expected
         FULL JOIN paid ON paid.key = expected.key
         FULL JOIN arr ON arr.key = coalesce(expected.key, paid.key)
        WHERE coalesce(paid.s, 0) + coalesce(arr.s, 0) <> coalesce(expected.salary, 0)`,
      [w.start, w.end, period],
    )
  ).rows
    .map((r) => ({ key: r.key, paid: Number(r.paid), arrears: Number(r.arrears), salary: Number(r.salary) }))
    .filter((r) => r.paid + r.arrears !== r.salary);

  // E2, renda mínima: pago na semana × marcador da unidade, limitado pelo teto (maior piso das
  // regiões + a maior comida por pessoa para cada membro além do de referência).
  const maxFloor = Math.max(0, ...[...new Set([...Object.keys(o.prices.rent), ...Object.keys(o.prices.minIncome)])].map((r) => minIncomeFor(r, o.prices)));
  const maxFood = Math.max(...Object.values(o.prices.food));
  const floorRows = (
    await client.query<{ key: string; paid: string; expected: string }>(
      `WITH paid AS (
         SELECT x.idempotency_key AS key, sum(e.amount_cents) AS s
           FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id AND e.amount_cents > 0
          WHERE x.idempotency_key LIKE 'econ:wage:floor:%' AND x.virtual_time >= $1 AND x.virtual_time < $2
          GROUP BY 1
       ), expected AS (
         SELECT 'econ:wage:floor:' || k.household_id || ':' || k.period AS key,
                least((k.summary->'income'->>'min_income')::bigint, $4 + greatest(0, (k.summary->>'members')::int - 1) * $5) AS s
           FROM economy_household_weeks k
          WHERE k.period = $3 AND k.status = 'closed' AND coalesce((k.summary->'income'->>'min_income')::bigint, 0) > 0
       )
       SELECT coalesce(expected.key, paid.key) AS key, coalesce(paid.s, 0) AS paid, coalesce(expected.s, 0) AS expected
         FROM expected FULL JOIN paid ON paid.key = expected.key`,
      [w.start, w.end, period, maxFloor, maxFood],
    )
  ).rows
    .map((r) => ({ key: r.key, paid: Number(r.paid), arrears: 0, salary: Number(r.expected) }))
    .filter((r) => r.paid !== r.salary);
  e2.push(...floorRows);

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
    await client.query<{ delta: string; issued: string; qbox: string; sunk: string; endowment: string; taxes: string }>(
      // ADR 0011 §6.4: a receita das coortes (gov:cohort_tax:) e o gasto do estado (gov:spend:; no estado
      // quebrado, gov:pay:/gov:interest:/gov:bond:/gov:opening:, migração 0047) não
      // tocam conta de NPC e ficam fora do emitido e do absorvido (wtx). Os impostos que as contas de
      // NPC pagam ao tesouro (gov:tax:) são um termo próprio; como o emitido e o absorvido, somam
      // também as contas congeladas, e essa parte cancela com o Δcongelado.
      `WITH npc AS (${NPC_ACCOUNTS}),
            tx AS (SELECT x.id FROM ledger_transactions x WHERE x.virtual_time >= $1 AND x.virtual_time < $2),
            wtx AS (SELECT x.id FROM ledger_transactions x WHERE x.virtual_time >= $1 AND x.virtual_time < $2
                       AND x.idempotency_key !~ '^gov:(cohort_tax|spend|pay|interest|bond|opening):'),
            gtx AS (SELECT x.id FROM ledger_transactions x WHERE x.virtual_time >= $1 AND x.virtual_time < $2
                       AND x.idempotency_key ~ '^gov:tax:(income|consumption):')
       SELECT
         coalesce((SELECT sum(e.amount_cents) FROM ledger_entries e WHERE e.transaction_id IN (SELECT id FROM tx) AND e.account_id IN (SELECT id FROM npc)), 0) AS delta,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                    WHERE e.transaction_id IN (SELECT id FROM wtx) AND e.amount_cents < 0), 0) AS issued,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'ext:qbox'
                    WHERE e.transaction_id IN (SELECT id FROM tx)), 0) AS qbox,
         coalesce((SELECT sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                    WHERE e.transaction_id IN (SELECT id FROM wtx) AND e.amount_cents > 0), 0) AS sunk,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
                     JOIN ledger_transactions x ON x.id = e.transaction_id
                    WHERE e.transaction_id IN (SELECT id FROM tx) AND e.amount_cents < 0 AND x.idempotency_key LIKE 'econ:endow:%'), 0) AS endowment,
         coalesce((SELECT -sum(e.amount_cents) FROM ledger_entries e
                    WHERE e.transaction_id IN (SELECT id FROM gtx) AND e.account_id IN (SELECT id FROM npc)), 0) AS taxes`,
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
  // Congelado no fim de W, pelo HISTÓRICO: contas pessoais de NPC que saiu do mundo (última saída
  // no livro demográfico por morte ou emigração, não contado no fim de W) e contas de domicílio
  // cujo último marcador até W é 'frozen' (rebaixado, extinto ou vazio). Desse conjunto saem o
  // saldo congelado (estoque) e o movimento dele na semana (o que entrou em conta congelada, como o
  // salário do período encerrado antes da morte, não circula).
  const frozenRow = (
    await client.query<{ stock: string; flow: string }>(
      `WITH frz AS (
         SELECT a.id FROM accounts a
          WHERE (a.owner_kind = 'citizen' AND EXISTS (SELECT 1 FROM citizens c WHERE c.id = a.owner_id AND c.kind = 'npc')
                 AND (SELECT coalesce(sum(m.delta), 0) FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
                       WHERE m.citizen_id = a.owner_id AND e.virtual_time < $1) = 0
                 AND (SELECT e.type FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
                       WHERE m.citizen_id = a.owner_id AND m.delta = -1 AND e.virtual_time < $1
                       ORDER BY e.virtual_time DESC, e.id DESC LIMIT 1) IN ('death', 'emigration'))
             OR (a.owner_kind = 'household'
                 AND (SELECT k.status FROM economy_household_weeks k WHERE k.household_id = a.owner_id AND k.period <= $3
                       ORDER BY k.seq DESC LIMIT 1) = 'frozen')
       )
       SELECT coalesce(sum(e.amount_cents) FILTER (WHERE x.virtual_time < $1), 0) AS stock,
              coalesce(sum(e.amount_cents) FILTER (WHERE x.virtual_time >= $2 AND x.virtual_time < $1), 0) AS flow
         FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
        WHERE e.account_id IN (SELECT id FROM frz)`,
      [w.end, w.start, period],
    )
  ).rows[0]!;
  const frozen = Number(frozenRow.stock);
  const frozenDelta = Number(frozenRow.flow);
  const issued = Number(flows.issued);
  const sunk = Number(flows.sunk);
  const qbox = Number(flows.qbox);
  const delta = Number(flows.delta);
  // ΔM_ativo = emitido + qbox − absorvido − Δcongelado (§9): o movimento das contas ativas mais o
  // das congeladas tem de fechar exatamente com os fluxos do mundo e do jogador. O Δcongelado cancela
  // dos dois lados (other = delta − issued − qbox + sunk): o balanço exato não depende da partição;
  // o congelado só pesa na faixa per capita, abaixo.
  // Com o governo (ADR 0011 §6.4): − impostos pagos ao tesouro (gov:tax:).
  const taxes = Number(flows.taxes);
  const activeDelta = delta - frozenDelta;
  const other = activeDelta - (issued + qbox - sunk - taxes - frozenDelta);
  const endowment = Number(flows.endowment);
  // A faixa per capita mede a emissão líquida que ficou ATIVA: sem o dote (único por pessoa,
  // §3.4) e sem o que entrou em conta congelada.
  const net = individuals > 0 ? (issued - endowment - sunk - taxes - frozenDelta) / individuals : 0;
  const inBand = net >= o.netIssueBand[0] && net <= o.netIssueBand[1];
  const e5 = {
    delta,
    active_delta: activeDelta,
    issued,
    endowment,
    qbox,
    sunk,
    taxes,
    other,
    individuals,
    net_per_capita: Math.round(net),
    in_band: inBand,
    frozen,
    frozen_delta: frozenDelta,
  };
  const ok = e1.length === 0 && e2.length === 0 && e3.length === 0 && e4.length === 0 && other === 0 && inBand;
  return { ok, detail: { e1, e2, e3, e4, e5 } };
}
