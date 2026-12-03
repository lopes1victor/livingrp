import type { Logger } from 'pino';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { worldVirtualTime } from '../population/ledger.js';
import { deathConsequencesChanged, type DeathConsequences } from './death.js';
import { reprocessDeathConsequencesTx } from './repository.js';

/**
 * Reprocessamento das mortes anteriores ao #52 (revisão do #52): o óbito passou a fechar ocupações,
 * abrir vagas e sucessões e tirar o morto do domicílio no mesmo COMMIT, mas quem morreu antes ficou
 * com tudo aberto. Este passo roda no boot do motor (runtime.ts), antes do agendador, e conserta.
 *
 * - **Quem:** cidadãos `dead` com alguma consequência pendente (`PENDING_DEATHS_SQL`): ocupação
 *   própria aberta; posto de empregado encerrado por morte sem vaga; ocupação autônoma encerrada
 *   por morte sem sucessão; empregados ainda abertos sem a sucessão `employer`; vínculo de domicílio
 *   aberto. Sem pendência, nada é tocado.
 * - **Como:** um cidadão por transação, com `reprocessDeathConsequencesTx` (trava o cidadão, causa =
 *   a do próprio óbito, hora virtual do mundo). Uma falha num cidadão vai para o log e o passo segue.
 * - **Auditoria:** quando algo mudou, na mesma transação, um evento `citizen.death_reprocessed` em
 *   world_events com o que foi feito (ids e contagens, sem nome) e `caused_by` do passo
 *   (`boot:death_reprocess`, ou o que o chamador passar). Sem mudança, sem evento.
 * - **Idempotente:** rodar de novo não acha pendência e não grava nada; dois motores ao mesmo tempo
 *   se serializam na trava do cidadão, e o segundo não muda nada (chaves únicas de vaga e sucessão).
 */
export const DEATH_REPROCESS_CAUSE = 'boot:death_reprocess';
export const DEATH_REPROCESSED_EVENT = 'citizen.death_reprocessed';

const PENDING_DEATHS_SQL = `
  SELECT c.id FROM citizens c
   WHERE c.status = 'dead' AND c.id > $1::uuid
     AND (
       EXISTS (SELECT 1 FROM occupations o WHERE o.citizen_id = c.id AND o.valid_to IS NULL)
       OR EXISTS (SELECT 1 FROM occupations o
                   WHERE o.citizen_id = c.id AND o.ended_reason = 'death' AND o.employment_type = 'employee'
                     AND NOT EXISTS (SELECT 1 FROM job_vacancies v WHERE v.vacated_occupation_id = o.id))
       OR EXISTS (SELECT 1 FROM occupations o
                   WHERE o.citizen_id = c.id AND o.ended_reason = 'death' AND o.employment_type = 'self_employed'
                     AND NOT EXISTS (SELECT 1 FROM business_successions s WHERE s.occupation_id = o.id))
       OR (EXISTS (SELECT 1 FROM occupations o WHERE o.employer_citizen_id = c.id AND o.valid_to IS NULL)
           AND NOT EXISTS (SELECT 1 FROM business_successions s WHERE s.deceased_citizen_id = c.id AND s.kind = 'employer'))
       OR EXISTS (SELECT 1 FROM household_members m WHERE m.citizen_id = c.id AND m.left_at IS NULL)
     )
   ORDER BY c.id
   LIMIT $2`;

/** Mortos com consequência pendente, em ordem de id, depois de `afterId` (paginação). */
export async function findDeathsPendingConsequences(
  db: Pick<PoolClient, 'query'>,
  opts: { afterId?: string; limit?: number } = {},
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(PENDING_DEATHS_SQL, [opts.afterId ?? '00000000-0000-0000-0000-000000000000', opts.limit ?? 100]);
  return rows.map((r) => r.id);
}

export interface PendingDeathsResult {
  /** Mortos com pendência encontrados. */
  found: number;
  /** Mortos em que algo mudou (um evento de auditoria cada). */
  reprocessed: string[];
  /** Falhas isoladas (o passo segue). */
  failed: Array<{ citizenId: string; error: string }>;
}

function auditPayload(citizenId: string, r: DeathConsequences) {
  return {
    citizen_id: citizenId,
    contracts_ended: r.contractsEnded,
    occupations_ended: r.occupationsEnded,
    vacancies_opened: r.vacanciesOpened,
    successions_opened: r.successionsOpened,
    households_left: r.householdsLeft,
    charges_cancelled: r.chargesCancelled,
    charges_in_flight: r.chargesInFlight,
  };
}

/** Reprocessa um morto e, se algo mudou, grava a auditoria na mesma transação. */
export async function reprocessDeathWithAudit(
  pool: Pool,
  citizenId: string,
  causedBy: string = DEATH_REPROCESS_CAUSE,
): Promise<DeathConsequences> {
  return withTransaction(pool, async (client) => {
    const r = await reprocessDeathConsequencesTx(client, { citizenId });
    if (deathConsequencesChanged(r)) {
      await client.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
         VALUES (gen_random_uuid(), $1, $2, now(), $3, $4)`,
        [DEATH_REPROCESSED_EVENT, JSON.stringify(auditPayload(citizenId, r)), await worldVirtualTime(client), causedBy],
      );
    }
    return r;
  });
}

/** O passo inteiro: todos os mortos com pendência, em lotes. */
export async function reprocessPendingDeaths(
  pool: Pool,
  opts: { logger?: Pick<Logger, 'info' | 'error'>; causedBy?: string; batchSize?: number } = {},
): Promise<PendingDeathsResult> {
  const out: PendingDeathsResult = { found: 0, reprocessed: [], failed: [] };
  let afterId: string | undefined;
  for (;;) {
    const ids = await findDeathsPendingConsequences(pool, { ...(afterId ? { afterId } : {}), limit: opts.batchSize ?? 100 });
    if (ids.length === 0) break;
    out.found += ids.length;
    for (const id of ids) {
      try {
        const r = await reprocessDeathWithAudit(pool, id, opts.causedBy);
        if (deathConsequencesChanged(r)) out.reprocessed.push(id);
      } catch (err) {
        out.failed.push({ citizenId: id, error: err instanceof Error ? err.message : String(err) });
        opts.logger?.error({ err, citizen_id: id, alert: 'death_reprocess_failed' }, 'mortes: falha ao reprocessar as consequências (isolada; segue)');
      }
    }
    afterId = ids[ids.length - 1];
  }
  if (out.found > 0) {
    opts.logger?.info(
      { found: out.found, reprocessed: out.reprocessed.length, failed: out.failed.length },
      'mortes: consequências pendentes de óbitos antigos reprocessadas',
    );
  }
  return out;
}
