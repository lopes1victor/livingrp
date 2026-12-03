import type { PoolClient } from '../../db.js';
import { endEmploymentOnDeath, type DeathEmploymentResult } from '../employment/death.js';

/**
 * Consequências da morte de um cidadão, parte 1 (F3-03; docs/BACKLOG.md "Pendências registradas").
 * Roda na MESMA transação do óbito (markCitizenDeadTx), com a linha do cidadão já travada.
 * Ordem de locks: cidadão → ocupações dele → ocupações de quem ele empregava → cobranças e
 * comandos → vínculos de domicílio.
 *
 *  - Emprego: contratos e ocupações encerrados ('death'), cobranças não entregues canceladas,
 *    vagas abertas (job_vacancies) e sucessão de negócio (business_successions). Ver
 *    ../employment/death.ts.
 *  - Domicílio: o vínculo atual ganha left_at, left_reason = 'death' e left_caused_by. A
 *    composição familiar (getCurrentHousehold) e a regra de nascimento do tick demographic só
 *    olham vínculos com left_at nulo, então o morto sai das duas no mesmo COMMIT.
 *
 * Idempotente: só mexe no que ainda está aberto e usa chaves únicas; reprocessar não duplica.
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
        SET left_at = greatest(now(), joined_at), left_reason = 'death', left_caused_by = $2
      WHERE citizen_id = $1 AND left_at IS NULL
      RETURNING household_id`,
    [input.citizenId, input.causedBy],
  );
  return { ...employment, householdsLeft: left.rows.map((r) => r.household_id) };
}
