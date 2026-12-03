import type { PoolClient } from '../../db.js';

/**
 * Efeitos da morte de um NPC sobre o emprego (F3-03, revisão do #45). Roda na MESMA transação do
 * óbito (markCitizenDeadTx), com a linha do cidadão já travada (ordem: cidadão → ocupação →
 * cobrança/comando; exceção: as ocupações de quem o morto empregava, abaixo).
 *
 *  1. Toda ocupação aberta do NPC (contrato com jogador, emprego comum e ocupação autônoma) é
 *     encerrada com `ended_reason = 'death'`, sem cobrança de rescisão nem do período parcial. A
 *     folha só cobra contrato aberto, então nada novo é cobrado.
 *  2. A ocupação autônoma deixa de oferecer o NPC (`available_for_hire = false`).
 *  2a. Vaga (0024): cada posto de EMPREGADO encerrado pela morte vira uma linha em job_vacancies
 *     ('open', chave `vacancy:death:<occupation_id>`), com cargo, salário, agenda, empregador e
 *     região; nunca o nome de quem ocupava. Não é preenchida automaticamente.
 *  2b. Sucessão (0024): ocupação autônoma encerrada → business_successions 'self_employment';
 *     se o morto empregava outros cidadãos (ocupações vigentes com employer_citizen_id = ele),
 *     uma sucessão 'employer' com essas ocupações, que seguem abertas até a herança (ADR 0008).
 *  3. Cobranças de salário ainda abertas (`requested`) que NÃO chegaram à ponte são canceladas:
 *     os comandos money.charge_player ainda pendentes e nunca entregues (delivered_at nulo) são
 *     finalizados pelo motor como `failed`/`citizen_dead`, sem handlers; o pedido é desligado
 *     do comando e cancelado no ledger (`cancelled: morte do NPC`); o período fica `failed`.
 *     O comando travado aqui (FOR UPDATE) não é mais entregue: o long-poll só entrega `pending`.
 *  4. Cobrança que já foi entregue à ponte (ou já tem resultado `uncertain`) segue o fluxo normal
 *     de resultado e conciliação: a ponte pode já ter cobrado o jogador.
 *
 * Tudo é idempotente (só mexe no que ainda está aberto; vagas e sucessões por chave única), então
 * pode ser reprocessado (reprocessDeathConsequences). Herança fica para o ADR 0008 (docs/BACKLOG.md).
 */
export interface DeathEmploymentResult {
  contractsEnded: string[];
  /** Ocupações sem contrato (emprego comum, autônoma) encerradas pela morte. */
  occupationsEnded: string[];
  vacanciesOpened: string[];
  successionsOpened: string[];
  chargesCancelled: number;
  chargesInFlight: number;
}

export async function endEmploymentOnDeath(
  client: PoolClient,
  input: { citizenId: string; causedBy: string; virtualTime: Date },
): Promise<DeathEmploymentResult> {
  const out: DeathEmploymentResult = {
    contractsEnded: [],
    occupationsEnded: [],
    vacanciesOpened: [],
    successionsOpened: [],
    chargesCancelled: 0,
    chargesInFlight: 0,
  };
  await client.query(
    `UPDATE occupations SET available_for_hire = false
      WHERE citizen_id = $1 AND employment_type = 'self_employed' AND valid_to IS NULL AND available_for_hire`,
    [input.citizenId],
  );
  // Ordem de locks: cidadão (já travado pelo óbito) → ocupações dele, em ordem de id.
  const open = await client.query<{ id: string; valid_from: Date; job_offer_id: string | null }>(
    `SELECT id, valid_from, job_offer_id FROM occupations
      WHERE citizen_id = $1 AND valid_to IS NULL
      ORDER BY id FOR UPDATE`,
    [input.citizenId],
  );
  for (const o of open.rows) {
    const end = new Date(Math.max(input.virtualTime.getTime(), o.valid_from.getTime() + 1));
    await client.query(`UPDATE occupations SET valid_to = $2, ended_reason = 'death', ended_caused_by = $3 WHERE id = $1`, [
      o.id,
      end,
      input.causedBy,
    ]);
    (o.job_offer_id ? out.contractsEnded : out.occupationsEnded).push(o.id);
  }

  // Vagas: postos de empregado encerrados pela morte deste cidadão (inclusive num processamento anterior).
  const vac = await client.query<{ id: string }>(
    `INSERT INTO job_vacancies (idempotency_key, vacated_occupation_id, previous_citizen_id, title, salary_cents, pay_period,
                                schedule, employer_citizen_id, employer_business_id, region, reason, caused_by, virtual_time)
     SELECT 'vacancy:death:' || o.id, o.id, o.citizen_id, o.title, o.salary_cents, o.pay_period, o.schedule,
            o.employer_citizen_id, o.employer_business_id, c.region, 'death', $2, o.valid_to
       FROM occupations o JOIN citizens c ON c.id = o.citizen_id
      WHERE o.citizen_id = $1 AND o.employment_type = 'employee' AND o.ended_reason = 'death'
      ORDER BY o.id
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [input.citizenId, input.causedBy],
  );
  out.vacanciesOpened.push(...vac.rows.map((r) => r.id));

  // Sucessão do negócio próprio (ocupação autônoma encerrada pela morte).
  const self = await client.query<{ id: string }>(
    `INSERT INTO business_successions (idempotency_key, deceased_citizen_id, kind, occupation_id, caused_by, virtual_time)
     SELECT 'succession:death:' || o.citizen_id || ':self_employment:' || o.id, o.citizen_id, 'self_employment', o.id, $2, o.valid_to
       FROM occupations o
      WHERE o.citizen_id = $1 AND o.employment_type = 'self_employed' AND o.ended_reason = 'death'
      ORDER BY o.id
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [input.citizenId, input.causedBy],
  );
  out.successionsOpened.push(...self.rows.map((r) => r.id));

  // Sucessão de empregador: quem trabalhava para o morto continua com a ocupação aberta até a herança.
  // EXCEÇÃO à ordem "cidadão primeiro" (revisão do #52): trava as ocupações de OUTROS cidadãos
  // (os empregados) sem travar esses cidadãos antes. Sem ciclo hoje: nenhum caminho trava a
  // ocupação de um empregado e depois o cidadão empregador (a folha trava o NPC contratado e depois
  // o contrato dele). Quem criar esse caminho precisa travar o empregador antes. Ver ../citizens/death.ts.
  const staff = await client.query<{ id: string }>(
    `SELECT id FROM occupations WHERE employer_citizen_id = $1 AND valid_to IS NULL ORDER BY id FOR UPDATE`,
    [input.citizenId],
  );
  if (staff.rows.length > 0) {
    const emp = await client.query<{ id: string }>(
      `INSERT INTO business_successions (idempotency_key, deceased_citizen_id, kind, employee_occupation_ids, caused_by, virtual_time)
       VALUES ('succession:death:' || $1::text || ':employer', $1::uuid, 'employer', $2::uuid[], $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [input.citizenId, staff.rows.map((r) => r.id), input.causedBy, input.virtualTime],
    );
    out.successionsOpened.push(...emp.rows.map((r) => r.id));
  }

  const periods = await client.query<{ occupation_id: string; period_no: number; money_request_id: string; command_id: string | null }>(
    `SELECT p.occupation_id, p.period_no, p.money_request_id, mr.command_id
       FROM contract_pay_periods p
       JOIN occupations o ON o.id = p.occupation_id
       JOIN money_requests mr ON mr.id = p.money_request_id
      WHERE o.citizen_id = $1 AND p.status = 'requested' AND mr.status = 'requested'
      ORDER BY p.occupation_id, p.period_no
        FOR UPDATE OF p, mr`,
    [input.citizenId],
  );
  for (const p of periods.rows) {
    // Todos os envios do período (salary:<ocupação>:<n>:a<k>) e o comando ligado, travados.
    const cmds = await client.query<{ id: string; status: string; delivered: boolean }>(
      `SELECT id, status, delivered_at IS NOT NULL AS delivered FROM bridge_commands
        WHERE idempotency_key LIKE $1 OR id = $2
        ORDER BY seq FOR UPDATE`,
      [`salary:${p.occupation_id}:${p.period_no}:a%`, p.command_id],
    );
    if (cmds.rows.some((c) => c.delivered || c.status !== 'pending')) {
      out.chargesInFlight++;
      continue;
    }
    for (const c of cmds.rows) {
      await client.query(
        `UPDATE bridge_commands SET status = 'failed', result = $2::jsonb, completed_at = now() WHERE id = $1 AND status = 'pending'`,
        [
          c.id,
          JSON.stringify({ status: 'failed', detail: 'citizen_dead', data: {}, reported_at: new Date().toISOString(), source: 'engine' }),
        ],
      );
    }
    await client.query(
      `UPDATE money_requests SET command_id = NULL WHERE id = $1 AND command_id IS NOT NULL`,
      [p.money_request_id],
    );
    await client.query(
      `UPDATE money_requests SET status = 'failed', failure_reason = 'cancelled: morte do NPC', resolved_at = now(), resolution_caused_by = $2
        WHERE id = $1 AND status = 'requested'`,
      [p.money_request_id, input.causedBy],
    );
    // Cancelamento não é falta do contratante: sem aviso de "não caiu" (warned_virtual preenchido).
    await client.query(
      `UPDATE contract_pay_periods SET status = 'failed', warned_virtual = coalesce(warned_virtual, $3)
        WHERE occupation_id = $1 AND period_no = $2`,
      [p.occupation_id, p.period_no, input.virtualTime],
    );
    out.chargesCancelled++;
  }
  return out;
}
