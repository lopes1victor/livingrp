import type { Logger } from 'pino';
import type { TickContext, TickRegistry } from '../../clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { worldVirtualTime } from '../population/ledger.js';
import { deathConsequencesChanged, type DeathConsequences } from './death.js';
import { reprocessDeathConsequencesTx } from './repository.js';

/**
 * Reprocessamento das mortes anteriores ao #52 (revisão do #52): o óbito passou a fechar ocupações,
 * abrir vagas e sucessões e tirar o morto do domicílio no mesmo COMMIT, mas quem morreu antes ficou
 * com tudo aberto. Este passo roda no boot do motor (runtime.ts), antes do agendador, e conserta.
 * Teto por boot (`maxPerBoot`, padrão 200): o excedente fica para o tick lento
 * (`registerDeathReprocessTick`, até 20 por tick), para um boot com muitos mortos antigos não
 * segurar o HTTP fora do ar.
 *
 * - **Quem:** cidadãos `dead` com alguma consequência pendente (`PENDING_DEATHS_SQL`): ocupação
 *   própria aberta; posto de empregado encerrado por morte sem vaga; ocupação autônoma encerrada
 *   por morte sem sucessão; empregados ainda abertos sem a sucessão `employer`; vínculo de domicílio
 *   aberto. Sem pendência, nada é tocado.
 * - **Como:** um cidadão por transação, com `reprocessDeathConsequencesTx` (trava o cidadão, causa =
 *   a do próprio óbito, hora virtual do óbito: a do último evento 'death', ou a do mundo sem ele).
 *   Uma falha num cidadão vai para o log e o passo segue.
 * - **Auditoria:** quando algo mudou, na mesma transação, um evento `citizen.death_reprocessed` em
 *   world_events com o que foi feito (ids e contagens, sem nome) e `caused_by` do passo
 *   (`boot:death_reprocess`, ou o que o chamador passar). Sem mudança, sem evento.
 * - **Idempotente:** rodar de novo não acha pendência e não grava nada. Com duas instâncias (ou com
 *   outra instância líder rodando a folha e os fluxos ao mesmo tempo), a correção se mantém: a trava
 *   do cidadão vem primeiro (mesma ordem da folha, NPC → contrato), vaga e sucessão têm chave única,
 *   e quem chega em segundo espera o FOR UPDATE, não muda nada e não grava auditoria.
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
  /** Parou no teto por boot: o resto fica para o tick lento. */
  capped?: boolean;
}

/** Teto de mortos tentados por boot (o excedente vai para o tick lento). */
export const DEATH_REPROCESS_MAX_PER_BOOT = 200;
/** Mortos tentados por tick lento. */
export const DEATH_REPROCESS_PER_SLOW_TICK = 20;
export const DEATH_REPROCESS_TICK_HANDLER = 'citizens.death_reprocess';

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

/** Reprocessa um morto na transação do chamador e, se algo mudou, grava a auditoria nela. */
export async function reprocessDeathWithAuditTx(
  client: PoolClient,
  citizenId: string,
  causedBy: string = DEATH_REPROCESS_CAUSE,
  auditVirtualTime?: Date,
): Promise<DeathConsequences> {
  const r = await reprocessDeathConsequencesTx(client, { citizenId });
  if (deathConsequencesChanged(r)) {
    // A auditoria leva a hora de quando o conserto rodou; as consequências, a do óbito.
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
       VALUES (gen_random_uuid(), $1, $2, now(), $3, $4)`,
      [DEATH_REPROCESSED_EVENT, JSON.stringify(auditPayload(citizenId, r)), auditVirtualTime ?? (await worldVirtualTime(client)), causedBy],
    );
  }
  return r;
}

/** Reprocessa um morto numa transação própria, com a auditoria. */
export async function reprocessDeathWithAudit(
  pool: Pool,
  citizenId: string,
  causedBy: string = DEATH_REPROCESS_CAUSE,
): Promise<DeathConsequences> {
  return withTransaction(pool, (client) => reprocessDeathWithAuditTx(client, citizenId, causedBy));
}

/** O passo inteiro: todos os mortos com pendência, em lotes. */
export async function reprocessPendingDeaths(
  pool: Pool,
  opts: { logger?: Pick<Logger, 'info' | 'error'>; causedBy?: string; batchSize?: number; maxPerBoot?: number } = {},
): Promise<PendingDeathsResult> {
  const started = performance.now();
  const out: PendingDeathsResult = { found: 0, reprocessed: [], failed: [] };
  const max = opts.maxPerBoot ?? DEATH_REPROCESS_MAX_PER_BOOT;
  let afterId: string | undefined;
  for (;;) {
    const left = max - out.found;
    if (left <= 0) {
      // Teto: só confere se sobrou alguém (o tick lento continua de onde der).
      out.capped = (await findDeathsPendingConsequences(pool, { ...(afterId ? { afterId } : {}), limit: 1 })).length > 0;
      break;
    }
    const ids = await findDeathsPendingConsequences(pool, { ...(afterId ? { afterId } : {}), limit: Math.min(opts.batchSize ?? 100, left) });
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
      {
        found: out.found,
        reprocessed: out.reprocessed.length,
        failed: out.failed.length,
        duration_ms: Math.round(performance.now() - started),
        ...(out.capped ? { capped: true, rest_on: 'tick:slow' } : {}),
      },
      out.capped
        ? 'mortes: teto do boot atingido; o resto das consequências pendentes segue no tick lento'
        : 'mortes: consequências pendentes de óbitos antigos reprocessadas',
    );
  }
  return out;
}

/**
 * Tick lento: até `perTick` mortos com pendência por tick (o excedente do teto do boot, ou um
 * óbito antigo que apareceu depois, ex.: restauração de backup). Cada morto num SAVEPOINT: uma falha
 * vai para o log e não derruba o tick. Auditoria com a causa do tick.
 */
export function registerDeathReprocessTick(registry: TickRegistry, opts: { perTick?: number } = {}): void {
  registry.register('slow', DEATH_REPROCESS_TICK_HANDLER, async (ctx) => {
    await reprocessDeathsInTick(ctx, opts.perTick ?? DEATH_REPROCESS_PER_SLOW_TICK);
  });
}

export async function reprocessDeathsInTick(ctx: TickContext, perTick: number = DEATH_REPROCESS_PER_SLOW_TICK): Promise<number> {
  const ids = await findDeathsPendingConsequences(ctx.client, { limit: perTick });
  let changed = 0;
  for (const id of ids) {
    await ctx.client.query('SAVEPOINT lw_death_reprocess');
    try {
      const r = await reprocessDeathWithAuditTx(ctx.client, id, ctx.causedBy, ctx.virtualTime);
      await ctx.client.query('RELEASE SAVEPOINT lw_death_reprocess');
      if (deathConsequencesChanged(r)) changed++;
    } catch (err) {
      await ctx.client.query('ROLLBACK TO SAVEPOINT lw_death_reprocess');
      await ctx.client.query('RELEASE SAVEPOINT lw_death_reprocess');
      ctx.log.error({ err, citizen_id: id, alert: 'death_reprocess_failed', caused_by: ctx.causedBy }, 'mortes: falha ao reprocessar no tick (isolada; segue)');
    }
  }
  if (changed > 0) ctx.log.info({ reprocessed: changed, caused_by: ctx.causedBy }, 'mortes: consequências pendentes reprocessadas no tick lento');
  return changed;
}
