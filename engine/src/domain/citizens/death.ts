import type { PoolClient } from '../../db.js';
import { endEmploymentOnDeath, type DeathEmploymentResult } from '../employment/death.js';

/**
 * Consequências da morte de um cidadão, parte 1 (F3-03; docs/BACKLOG.md "Pendências registradas").
 * Roda na MESMA transação do óbito (markCitizenDeadTx), com a linha do cidadão já travada.
 *
 * Ordem de locks: cidadão → ocupações dele → ocupações de quem ele empregava → cobranças e
 * comandos → vínculos de domicílio.
 *
 * EXCEÇÃO ao "cidadão primeiro" (revisão do #52): o óbito de um EMPREGADOR trava as ocupações de
 * outros cidadãos (`employer_citizen_id` = morto) sem travar esses cidadãos antes. Não há ciclo
 * hoje porque nenhum caminho trava a ocupação de um empregado e depois o cidadão empregador: a
 * folha (lockNpcForEmployment) trava o NPC contratado e depois o contrato dele; o óbito do
 * próprio empregado trava o empregado e depois a ocupação. Quem criar um caminho "ocupação do
 * empregado → cidadão empregador" precisa travar o empregador antes, ou este óbito fecha ciclo.
 *
 *  - Emprego: contratos e ocupações encerrados ('death'), cobranças não entregues canceladas,
 *    vagas abertas (job_vacancies) e sucessão de negócio (business_successions). Ver
 *    ../employment/death.ts.
 *  - Domicílio: o vínculo atual ganha left_at (hora real, como joined_at), left_virtual_at (hora
 *    virtual do óbito, 0030: o mesmo relógio da vaga e da sucessão), left_reason = 'death' e
 *    left_caused_by. A composição familiar (getCurrentHousehold) e a regra de nascimento do tick
 *    demographic só olham vínculos com left_at nulo, então o morto sai das duas no mesmo COMMIT.
 *
 * Idempotente: só mexe no que ainda está aberto e usa chaves únicas; reprocessar não duplica.
 * Óbitos anteriores ao #52 são reprocessados no boot (reprocessPendingDeaths, ./deathReprocess.ts).
 * Herança (contas, saldo, veículo) fica para o ADR 0008 (#48).
 */
export interface DeathConsequences extends DeathEmploymentResult {
  householdsLeft: string[];
}

export async function applyDeathConsequencesTx(
  client: PoolClient,
  input: { citizenId: string; causedBy: string; virtualTime: Date },
): Promise<DeathConsequences> {
  const employment = await endEmploymentOnDeath(client, input);
  const left = await client.query<{ household_id: string }>(
    `UPDATE household_members
        SET left_at = greatest(now(), joined_at), left_virtual_at = $3, left_reason = 'death', left_caused_by = $2
      WHERE citizen_id = $1 AND left_at IS NULL
      RETURNING household_id`,
    [input.citizenId, input.causedBy, input.virtualTime],
  );
  return { ...employment, householdsLeft: left.rows.map((r) => r.household_id) };
}

/** Houve alguma mudança? (para auditoria do reprocessamento) */
export function deathConsequencesChanged(r: DeathConsequences): boolean {
  return (
    r.contractsEnded.length + r.occupationsEnded.length + r.vacanciesOpened.length + r.successionsOpened.length + r.householdsLeft.length +
      r.chargesCancelled >
    0
  );
}
