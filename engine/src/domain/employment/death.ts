import type { PoolClient } from '../../db.js';

/**
 * Efeitos da morte de um NPC sobre o emprego (F3-03, revisão do #45). Roda na MESMA transação do
 * óbito (markCitizenDeadTx), com a linha do cidadão já travada (ordem: cidadão → ocupação →
 * cobrança/comando).
 *
 *  1. Todo contrato aberto do NPC é encerrado com `ended_reason = 'death'`, sem cobrança de
 *     rescisão nem do período parcial. A folha só cobra contrato aberto, então nada novo é cobrado.
 *  2. A ocupação autônoma deixa de oferecer o NPC (`available_for_hire = false`).
 *  3. Cobranças de salário ainda abertas (`requested`) que NÃO chegaram à ponte são canceladas:
 *     os comandos money.charge_player ainda pendentes e nunca entregues (delivered_at nulo) são
 *     finalizados pelo motor como `failed`/`citizen_dead`, sem handlers; o pedido é desligado
 *     do comando e cancelado no ledger (`cancelled: morte do NPC`); o período fica `failed`.
 *     O comando travado aqui (FOR UPDATE) não é mais entregue: o long-poll só entrega `pending`.
 *  4. Cobrança que já foi entregue à ponte (ou já tem resultado `uncertain`) segue o fluxo normal
 *     de resultado e conciliação: a ponte pode já ter cobrado o jogador.
 *
 * Herança, vaga de emprego e saída do domicílio ficam para depois (docs/BACKLOG.md).
 */
export interface DeathEmploymentResult {
  contractsEnded: string[];
  chargesCancelled: number;
  chargesInFlight: number;
}

export async function endEmploymentOnDeath(
  client: PoolClient,
  input: { citizenId: string; causedBy: string; virtualTime: Date },
): Promise<DeathEmploymentResult> {
  const out: DeathEmploymentResult = { contractsEnded: [], chargesCancelled: 0, chargesInFlight: 0 };
  const open = await client.query<{ id: string; valid_from: Date }>(
    `SELECT id, valid_from FROM occupations
      WHERE citizen_id = $1 AND job_offer_id IS NOT NULL AND valid_to IS NULL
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
    out.contractsEnded.push(o.id);
  }
  await client.query(
    `UPDATE occupations SET available_for_hire = false
      WHERE citizen_id = $1 AND employment_type = 'self_employed' AND valid_to IS NULL AND available_for_hire`,
    [input.citizenId],
  );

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
