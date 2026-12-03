import type { Logger } from 'pino';
import { withTransaction, type Pool, type PoolClient } from '../db.js';
import type { AiBudget, AiReservation } from '../domain/agent/budget/AiBudget.js';
import type { ActivityConfig } from './config.js';
import type { JobRow } from './jobs.js';
import { PLAN_DUE_EVENT_TYPE, planDueEventId, validatePlan, type Planner, type PlanProposal } from './plan.js';
import { getActivity, lockCitizen } from './store.js';
import type { LeaseLost as LeaseLostT } from './worker.js';

/**
 * Job layer_b_plan (ADR 0007 §4.5), em três passos; o planner fica FORA de qualquer transação:
 *  T1  grava agent.plan_due (id uuidv5 da vaga; idempotente). Decisão já existe ⇒ done. Com LLM:
 *      reserva orçamento purpose 'plan' (escopos global → plan:global → npc), reusando a reserva
 *      aberta do mesmo evento (PgAiBudget).
 *  P   planner: LLM só com reserva válida; senão regras. Heartbeat do lease enquanto espera.
 *  T2  trava o cidadão e depois a linha (ordem cidadão → camada, store.ts); Validator modo plan;
 *      agent_decisions (channel 'plan', sem solicitante;
 *      UNIQUE do inbound_event_id ⇒ outra tentativa venceu: libera a reserva); agenda next_b_at;
 *      fecha o job com a checagem do lease. Depois de T2, fecha a reserva com o uso real.
 * Sem resposta ao jogador: nenhum phone.send_message. As intenções aceitas ficam registradas na
 * decisão; aplicar os efeitos (procurar emprego, pedir demissão) é do worker de turno (BACKLOG).
 */

export interface PlanHooks {
  /** Chamado depois do planner e antes de T2 (teste ACT-33: "cai antes da T2"). */
  beforeCommit?: (job: JobRow) => void | Promise<void>;
  /** Chamado na T2 entre a trava do cidadão e a da linha de camada (teste de ordem de travas). */
  betweenT2Locks?: (job: JobRow) => void | Promise<void>;
}

export interface PlanDeps {
  pool: Pool;
  clock: { now(): Date };
  cfg: ActivityConfig;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  rules: Planner;
  budget?: AiBudget;
  llmPlanner?: Planner;
  hooks?: PlanHooks;
}

interface WorkerLike {
  readonly workerId: string;
  finish(client: Pick<PoolClient, 'query'>, jobId: string, status: 'done' | 'skipped'): Promise<void>;
  heartbeat(jobId: string): Promise<boolean>;
  fail(job: JobRow, err: unknown): Promise<'failed' | 'dead'>;
}

const DAY_MS = 86_400_000;
const EST_INPUT = 2000;
const MAX_OUTPUT = 400;

export async function runLayerBPlan(
  worker: WorkerLike,
  job: JobRow,
  deps: PlanDeps,
): Promise<'done' | 'skipped' | 'failed' | 'dead' | 'lease_lost'> {
  const eventId = planDueEventId(job.dedupe_key);
  const due = job.virtual_time;
  let reservation: AiReservation | null = null;

  // --- T1 -------------------------------------------------------------------
  const t1 = await withTransaction(deps.pool, async (client) => {
    const activity = await getActivity(client, job.citizen_id);
    if (!activity) {
      await worker.finish(client, job.id, 'skipped');
      return { stop: 'skipped' as const };
    }
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
       VALUES ($1, $2, $3, now(), $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [
        eventId,
        PLAN_DUE_EVENT_TYPE,
        JSON.stringify({ citizen_id: job.citizen_id, due_virtual_time: due.toISOString(), channel: 'plan' }),
        due,
        job.caused_by,
      ],
    );
    const decided = await client.query('SELECT 1 FROM agent_decisions WHERE inbound_event_id = $1', [eventId]);
    if ((decided.rowCount ?? 0) > 0) {
      await worker.finish(client, job.id, 'done'); // outra tentativa já decidiu esta vaga
      return { stop: 'done' as const };
    }
    const emp = await client.query(
      `SELECT 1 FROM occupations WHERE citizen_id = $1 AND (valid_to IS NULL OR valid_to > $2) LIMIT 1`,
      [job.citizen_id, deps.clock.now()],
    );
    return { stop: null, employed: (emp.rowCount ?? 0) > 0 };
  });
  if (t1.stop) return t1.stop;

  // Reserva de orçamento (só com LLM ligado e um planner LLM disponível).
  let fallback: PlanProposal['fallback_reason'];
  if (deps.cfg.bUseLlm && deps.llmPlanner && deps.budget) {
    reservation = await deps.budget.tryReserve({
      citizenId: job.citizen_id,
      purpose: 'plan',
      estimatedInput: EST_INPUT,
      maxOutput: MAX_OUTPUT,
      inboundEventId: eventId,
      model: 'plan',
      virtualAt: due.toISOString(),
    });
    if (!reservation) fallback = 'budget_exhausted';
  } else if (deps.cfg.bUseLlm) {
    fallback = 'disabled';
  }

  // --- Planner (fora de transação), com heartbeat do lease -----------------
  const now = deps.clock.now();
  const planCtx = { citizenId: job.citizen_id, now, employed: t1.employed };
  const hb = setInterval(() => void worker.heartbeat(job.id).catch(() => undefined), deps.cfg.jobHeartbeatS * 1000);
  hb.unref();
  let proposal: PlanProposal;
  try {
    proposal = reservation && deps.llmPlanner ? await deps.llmPlanner.plan(planCtx) : await deps.rules.plan(planCtx);
    if (!reservation && fallback) proposal = { ...proposal, fallback_reason: fallback };
    await deps.hooks?.beforeCommit?.(job);
  } catch (err) {
    clearInterval(hb);
    // A reserva fica aberta de propósito: a retentativa da MESMA vaga a reusa (ou o job morto a libera).
    return worker.fail(job, err);
  }
  clearInterval(hb);

  // --- T2 -------------------------------------------------------------------
  const decision = validatePlan(proposal.intents);
  let conflict = false;
  try {
    await withTransaction(deps.pool, async (client) => {
      // Cidadão primeiro: o gatilho de posição trava o cidadão e depois a linha de camada.
      await lockCitizen(client, job.citizen_id);
      await deps.hooks?.betweenT2Locks?.(job);
      const activity = await getActivity(client, job.citizen_id, true);
      if (!activity) {
        await worker.finish(client, job.id, 'skipped');
        conflict = true;
        return;
      }
      const ins = await client.query(
        `INSERT INTO agent_decisions (inbound_event_id, citizen_id, requester_citizen_id, parser, fallback_reason, intents,
                                      outcome, reasons, virtual_time, channel)
         VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, 'plan')
         ON CONFLICT (inbound_event_id) DO NOTHING`,
        [
          eventId,
          job.citizen_id,
          proposal.parser,
          proposal.fallback_reason ?? null,
          JSON.stringify(decision.outcome === 'decline' ? proposal.intents : decision.intents),
          decision.outcome,
          decision.reasons,
          now,
        ],
      );
      if ((ins.rowCount ?? 0) === 0) conflict = true; // outra tentativa venceu
      const isNoop = decision.outcome === 'reply_only';
      const next = new Date(now.getTime() + (isNoop ? DAY_MS : deps.cfg.bIntervalMs));
      await client.query(`UPDATE citizen_activity SET next_b_at = $2, updated_at = now() WHERE citizen_id = $1`, [
        job.citizen_id,
        next,
      ]);
      await worker.finish(client, job.id, 'done');
    });
  } catch (err) {
    if ((err as LeaseLostT | undefined)?.name === 'LeaseLost') return 'lease_lost';
    return worker.fail(job, err);
  }

  // Reserva: decisão gravada ⇒ commit com o uso real; conflito ⇒ devolve.
  if (reservation && deps.budget) {
    if (conflict) await deps.budget.release(reservation);
    else if (proposal.usage) await deps.budget.commit(reservation, proposal.usage);
    else await deps.budget.commitEstimated(reservation);
  }
  deps.log.info(
    {
      job_id: job.id,
      citizen_id: job.citizen_id,
      event_id: eventId,
      caused_by: job.caused_by,
      outcome: decision.outcome,
      reasons: decision.reasons,
      parser: proposal.parser,
    },
    'camadas: plano da camada B',
  );
  return 'done';
}
