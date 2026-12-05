import type { Logger } from 'pino';
import { withTransaction, type Pool, type PoolClient } from '../db.js';
import type { AiBudget, AiReservation } from '../domain/agent/budget/AiBudget.js';
import type { ActivityConfig } from './config.js';
import { AGR_WORLD_LOCK } from '../domain/aggression/store.js';
import { closeLockIds, runRestitution } from '../domain/aggression/consequences.js';
import { lockCitizens } from '../domain/relations/repository.js';
import { runAgrCloseJob, runAgrEvalJob, runLayerA, runLayerC, runRelevance, type AgrRuntime, type JobContext, type JobRow } from './jobs.js';
import { planDueEventId, RulePlanner, type Planner } from './plan.js';
import { runLayerBPlan, type PlanHooks } from './planJob.js';
import { runDirContractPay, runPolEval, runPolSelect, runPolStrike } from './politicsJob.js';
import type { DirectorDeps } from '../domain/politics/select.js';
import { PassCache } from './relevance.js';
import { getActivity, lockCitizen } from './store.js';

/**
 * Worker das camadas (ADR 0007 §4.3). Roda em TODAS as instâncias, com lease por job:
 * - claim numa transação curta (FOR UPDATE SKIP LOCKED; nunca dois jobs do mesmo tipo do mesmo
 *   cidadão rodando);
 * - trabalho numa transação separada, que trava citizen_activity do cidadão e só fecha o job se
 *   o lease ainda é dele (0 linhas ⇒ rollback de tudo);
 * - falha ⇒ pending com backoff, ou dead após N tentativas (+ world_events activity.job_dead);
 *   o relógio do mundo não para;
 * - reaper: running com lease vencido volta a pending (ou dead), em qualquer instância;
 * - retenção: apaga done/skipped/dead antigos em lotes, fora do tick.
 */

export type JobKind = JobRow['kind'];

const PRIORITY: Record<JobKind, number> = {
  agr_close: 0,
  agr_eval: 0,
  agr_restitution: 0,
  layer_c_step: 0,
  relevance: 1,
  layer_a: 2,
  layer_b_plan: 3,
  pol_select: 3,
  pol_eval: 3,
  pol_strike: 3,
  dir_contract_pay: 3,
};

/**
 * Jobs do diretor político (ADR 0015): rodam pelo próprio runner, sem linha de camada do cidadão
 * técnico. DIR-05: o pagamento do contrato (o mandante) e as tentativas do executor.
 */
const POLITICS_KINDS: readonly JobKind[] = ['pol_select', 'pol_eval', 'pol_strike', 'dir_contract_pay'];

/**
 * Jobs curtos (A, C, relevância) reivindicados por vaga de worker numa passada (follow-up do #46).
 * Com 1 por vaga, cada 4 jobs pagavam um reaper e um claim (idas e voltas ao banco); com 8, o
 * claim sai uma vez para 32 jobs, que rodam com a mesma concorrência (N vagas). O lease (60 s)
 * cobre com folga: um job curto leva milissegundos. O plano da camada B (LLM) continua 1 por vaga.
 */
const SHORT_JOBS_PER_SLOT = 8;

/** Roda `fn` sobre `items` com no máximo `limit` em paralelo, mantendo a ordem dos resultados. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return out;
}

export interface VirtualNow {
  now(): Date;
}

export interface WorkerDeps {
  pool: Pool;
  clock: VirtualNow;
  cfg: ActivityConfig;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /** Orçamento de IA (PgAiBudget) para o plano com LLM; sem ele, plano só por regras. */
  budget?: AiBudget;
  /** Planner com LLM (só usado com LW_ACTIVITY_B_USE_LLM e reserva válida). */
  llmPlanner?: Planner;
  /** Ganchos de teste (falha simulada em pontos do plano). */
  planHooks?: PlanHooks;
  /** Runner substituto por tipo (testes: job que sempre falha, ACT-04). */
  overrideRunners?: Partial<Record<JobKind, (ctx: JobContext) => Promise<void>>>;
  /** Ligações da agressão (motor de tarefas, emissor do comando; ADR 0013). */
  agr?: AgrRuntime;
  /** Diretor político (ADR 0015); sem ele os jobs pol_* não são reivindicados. */
  politics?: DirectorDeps;
}

export class LeaseLost extends Error {
  override readonly name = 'LeaseLost';
}

export interface WorkerStats {
  done: number;
  skipped: number;
  failed: number;
  dead: number;
}

export class ActivityWorker {
  readonly workerId: string;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private loop: Promise<void> | undefined;
  readonly rules = new RulePlanner();
  private politics: DirectorDeps | undefined;

  constructor(
    private readonly deps: WorkerDeps,
    n = 0,
  ) {
    this.workerId = `${deps.cfg.instanceId}:${n}`;
    this.politics = deps.politics;
  }

  /** Liga o diretor depois da montagem (o runtime monta o governo depois das camadas). */
  setPolitics(politics: DirectorDeps | undefined): void {
    this.politics = politics;
  }

  // -------------------------------------------------------------------------
  // Claim e execução
  // -------------------------------------------------------------------------

  async claim(kinds: readonly JobKind[], limit: number): Promise<JobRow[]> {
    const { rows } = await this.deps.pool.query<JobRow>(
      `UPDATE activity_jobs j
          SET status = 'running', attempts = j.attempts + 1,
              locked_by = $1, locked_until = now() + make_interval(secs => $2)
        WHERE j.id IN (
          SELECT p.id FROM activity_jobs p
           WHERE p.status = 'pending' AND p.not_before <= now() AND p.kind = ANY($3::text[])
             AND NOT EXISTS (SELECT 1 FROM activity_jobs r
                              WHERE r.citizen_id = p.citizen_id AND r.kind = p.kind AND r.status = 'running')
           ORDER BY CASE p.kind WHEN 'agr_close' THEN 0 WHEN 'agr_eval' THEN 0 WHEN 'agr_restitution' THEN 0 WHEN 'layer_c_step' THEN 0 WHEN 'relevance' THEN 1 WHEN 'layer_a' THEN 2 ELSE 3 END,
                    CASE p.kind WHEN 'pol_select' THEN 0 ELSE 1 END, p.virtual_time, p.id
           LIMIT $4
           FOR UPDATE SKIP LOCKED)
        RETURNING j.id::text AS id, j.dedupe_key, j.citizen_id, j.kind, j.virtual_time, j.caused_by, j.attempts`,
      [this.workerId, this.deps.cfg.jobLeaseS, kinds, limit],
    );
    return rows.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]);
  }

  /** Fecha o job se o lease ainda é deste worker; senão LeaseLost (rollback do trabalho). */
  async finish(client: Pick<PoolClient, 'query'>, jobId: string, status: 'done' | 'skipped'): Promise<void> {
    const r = await client.query(
      `UPDATE activity_jobs SET status = $3, finished_at = now(), locked_by = NULL, locked_until = NULL
        WHERE id = $1 AND status = 'running' AND locked_by = $2`,
      [jobId, this.workerId, status],
    );
    if ((r.rowCount ?? 0) === 0) throw new LeaseLost(`lease do job ${jobId} perdido`);
  }

  /**
   * Devolve o job a pending para daqui a `seconds` s reais, sem gastar tentativa (a tentativa do
   * executor que ainda não chegou ao dia virtual dela). Mesma conferência de lease do `finish`.
   */
  async defer(client: Pick<PoolClient, 'query'>, jobId: string, seconds: number): Promise<void> {
    const r = await client.query(
      `UPDATE activity_jobs SET status = 'pending', not_before = now() + make_interval(secs => $3), attempts = greatest(attempts - 1, 0),
                                locked_by = NULL, locked_until = NULL
        WHERE id = $1 AND status = 'running' AND locked_by = $2`,
      [jobId, this.workerId, seconds],
    );
    if ((r.rowCount ?? 0) === 0) throw new LeaseLost(`lease do job ${jobId} perdido`);
  }

  /** Renova o lease (heartbeat) de um job longo. */
  async heartbeat(jobId: string): Promise<boolean> {
    const r = await this.deps.pool.query(
      `UPDATE activity_jobs SET locked_until = now() + make_interval(secs => $3)
        WHERE id = $1 AND status = 'running' AND locked_by = $2`,
      [jobId, this.workerId, this.deps.cfg.jobLeaseS],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async execute(job: JobRow, pass?: PassCache): Promise<'done' | 'skipped' | 'failed' | 'dead' | 'lease_lost'> {
    const log = this.deps.logger;
    try {
      if (job.kind === 'layer_b_plan') {
        const r = await runLayerBPlan(this, job, {
          pool: this.deps.pool,
          clock: this.deps.clock,
          cfg: this.deps.cfg,
          log,
          rules: this.rules,
          ...(this.deps.budget ? { budget: this.deps.budget } : {}),
          ...(this.deps.llmPlanner ? { llmPlanner: this.deps.llmPlanner } : {}),
          ...(this.deps.planHooks ? { hooks: this.deps.planHooks } : {}),
        });
        return r;
      }
      if (job.kind === 'agr_restitution') {
        // Indenização (ADR 0013 §6.4): sem linha de camada nem advisory da agressão; só o cidadão
        // (o agressor condenado), e depois o domicílio e as contas (ADR 0008 §5.3).
        return await withTransaction(this.deps.pool, async (client) => {
          await lockCitizen(client, job.citizen_id);
          const paid = await runRestitution(client, { cfg: this.deps.cfg.agr, citizenId: job.citizen_id, now: this.deps.clock.now() });
          if (paid.length > 0) log.info({ job_id: job.id, cases: paid.length, paid: paid.filter((p) => p.amount_cents > 0).length }, 'agressão: indenização');
          await this.finish(client, job.id, 'done');
          return 'done' as const;
        });
      }
      if (POLITICS_KINDS.includes(job.kind)) {
        if (!this.politics) throw new Error(`job ${job.kind}: diretor político não montado`);
        // DIR-05: a agressão (pré-condições do atentado) e o motor de tarefas (DRIVE_TO do executor)
        // vêm do worker quando o diretor não traz os próprios.
        const politics: DirectorDeps = {
          ...this.politics,
          agr: this.politics.agr ?? this.deps.cfg.agr,
          ...(this.politics.tasks ?? this.deps.agr?.tasks ? { tasks: this.politics.tasks ?? this.deps.agr!.tasks } : {}),
        };
        const deps = { pool: this.deps.pool, clock: this.deps.clock, log, politics };
        if (job.kind === 'pol_select') return await runPolSelect(this, job, deps);
        if (job.kind === 'pol_strike') return await runPolStrike(this, job, deps);
        if (job.kind === 'dir_contract_pay') return await runDirContractPay(this, job, deps);
        return await runPolEval(this, job, deps);
      }
      const result = await withTransaction(this.deps.pool, async (client) => {
        // Relevância trava por conta própria (só pega a trava de C se for subir; ver runRelevance):
        // aqui a linha é lida sem trava. Os outros tipos travam a linha do cidadão já. A camada A
        // move o cidadão: trava o cidadão ANTES da linha (ordem cidadão → camada, store.ts).
        // Agressão: a advisory do mundo vem ANTES de qualquer trava de cidadão (ADR 0013 §4.5): a
        // contagem dos limites é feita sob ela, e duas avaliações em paralelo nunca passam do teto.
        if (job.kind === 'agr_eval' || job.kind === 'agr_close') await client.query(AGR_WORLD_LOCK);
        // O fechamento da cena (AGR-04) trava o NPC, o alvo e as testemunhas num passo só, por id.
        let agrLocked: string[] | undefined;
        if (job.kind === 'agr_close') {
          agrLocked = await closeLockIds(client, job.citizen_id);
          await lockCitizens(client, agrLocked);
        } else if (job.kind === 'layer_a' || job.kind === 'agr_eval') await lockCitizen(client, job.citizen_id);
        const activity = await getActivity(client, job.citizen_id, job.kind !== 'relevance');
        if (!activity) {
          await this.finish(client, job.id, 'skipped'); // rebaixado: sem linha, sem trabalho
          return 'skipped' as const;
        }
        const ctx: JobContext = {
          client,
          job,
          activity,
          now: this.deps.clock.now(),
          cfg: this.deps.cfg,
          log,
          ...(pass ? { pass } : {}),
          ...(this.deps.agr ? { agr: this.deps.agr } : {}),
          ...(agrLocked ? { agrLocked } : {}),
        };
        const runner = this.deps.overrideRunners?.[job.kind] ?? RUNNERS[job.kind];
        await runner(ctx);
        await this.finish(client, job.id, 'done');
        return 'done' as const;
      });
      return result;
    } catch (err) {
      if (err instanceof LeaseLost) {
        log.warn({ job_id: job.id, kind: job.kind, citizen_id: job.citizen_id }, 'camadas: lease perdido; trabalho desfeito');
        return 'lease_lost';
      }
      return this.fail(job, err);
    }
  }

  /** Falha: pending com backoff (ou skipped se já há outro pendente), ou dead após N tentativas. */
  async fail(job: Pick<JobRow, 'id' | 'citizen_id' | 'kind' | 'dedupe_key' | 'attempts'>, err: unknown): Promise<'failed' | 'dead'> {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const dead = job.attempts >= this.deps.cfg.jobMaxAttempts;
    const outcome = await withTransaction(this.deps.pool, async (client) => {
      const cur = await client.query(`SELECT 1 FROM activity_jobs WHERE id = $1 AND status = 'running' AND locked_by = $2 FOR UPDATE`, [
        job.id,
        this.workerId,
      ]);
      if ((cur.rowCount ?? 0) === 0) return null; // lease perdido: quem tem o job decide
      return this.markFailed(client, job, message, dead);
    });
    if (outcome === 'dead') await this.afterDead(job);
    this.deps.logger[dead ? 'error' : 'warn'](
      { err, job_id: job.id, kind: job.kind, citizen_id: job.citizen_id, attempts: job.attempts, alert: dead ? 'activity_job_dead' : undefined },
      dead ? 'ALERTA camadas: job morto após tentativas' : 'camadas: job falhou; nova tentativa com backoff',
    );
    return dead ? 'dead' : 'failed';
  }

  private async markFailed(
    client: PoolClient,
    job: Pick<JobRow, 'id' | 'citizen_id' | 'kind' | 'dedupe_key' | 'attempts'>,
    message: string,
    dead: boolean,
  ): Promise<'dead' | 'failed' | 'skipped'> {
    if (dead) {
      await client.query(
        `UPDATE activity_jobs SET status = 'dead', finished_at = now(), locked_by = NULL, locked_until = NULL, last_error = $2
          WHERE id = $1`,
        [job.id, message],
      );
      const vt = this.deps.clock.now();
      await client.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
         VALUES (gen_random_uuid(), 'activity.job_dead', $1, now(), $2, $3)`,
        [JSON.stringify({ job_id: job.id, citizen_id: job.citizen_id, kind: job.kind, attempts: job.attempts }), vt, `job:${job.id}`],
      );
      if (job.kind === 'layer_b_plan') {
        // Plano morto: a vaga seguinte precisa de chave nova (§4.3).
        await client.query(
          `UPDATE citizen_activity SET next_b_at = $2, updated_at = now() WHERE citizen_id = $1`,
          [job.citizen_id, new Date(vt.getTime() + this.deps.cfg.bRetryAfterMs)],
        );
      }
      return 'dead';
    }
    const other = await client.query(
      `SELECT 1 FROM activity_jobs WHERE citizen_id = $1 AND kind = $2 AND status = 'pending' AND id <> $3 LIMIT 1`,
      [job.citizen_id, job.kind, job.id],
    );
    if ((other.rowCount ?? 0) > 0) {
      await client.query(
        `UPDATE activity_jobs SET status = 'skipped', finished_at = now(), locked_by = NULL, locked_until = NULL, last_error = $2
          WHERE id = $1`,
        [job.id, message],
      );
      return 'skipped';
    }
    const backoffS = Math.min(300, 2 ** Math.max(0, job.attempts - 1));
    await client.query(
      `UPDATE activity_jobs SET status = 'pending', locked_by = NULL, locked_until = NULL, last_error = $2,
              not_before = now() + make_interval(secs => $3)
        WHERE id = $1`,
      [job.id, message, backoffS],
    );
    return 'failed';
  }

  /** Plano morto: devolve a reserva de IA aberta da vaga (senão ficaria presa até o expireStale). */
  private async afterDead(job: Pick<JobRow, 'kind' | 'dedupe_key' | 'citizen_id'>): Promise<void> {
    if (job.kind !== 'layer_b_plan' || !this.deps.budget) return;
    const eventId = planDueEventId(job.dedupe_key);
    const { rows } = await this.deps.pool.query<{ id: string; scopes: string[] }>(
      `SELECT id, scopes FROM ai_usage WHERE purpose = 'plan' AND inbound_event_id = $1 AND status = 'reserved'`,
      [eventId],
    );
    for (const r of rows) {
      const res: AiReservation = { id: r.id, citizenId: job.citizen_id, purpose: 'plan', reservedTokens: 0, reservedMicroUsd: 0, scopes: r.scopes };
      try {
        await this.deps.budget.release(res);
      } catch (err) {
        this.deps.logger.error({ err, reservation_id: r.id }, 'camadas: não consegui liberar a reserva do plano morto');
      }
    }
  }

  // -------------------------------------------------------------------------
  // Manutenção
  // -------------------------------------------------------------------------

  /** Running com lease vencido volta a pending (ou dead / skipped). Qualquer instância. */
  async reap(limit = 100): Promise<number> {
    // Caso comum: nenhum lease vencido. Uma leitura pelo índice parcial de running, sem abrir
    // transação (o reaper roda a cada passada).
    const any = await this.deps.pool.query(`SELECT 1 FROM activity_jobs WHERE status = 'running' AND locked_until < now() LIMIT 1`);
    if ((any.rowCount ?? 0) === 0) return 0;
    let n = 0;
    const deadJobs: Pick<JobRow, 'kind' | 'dedupe_key' | 'citizen_id'>[] = [];
    await withTransaction(this.deps.pool, async (client) => {
      const { rows } = await client.query<JobRow>(
        `SELECT id::text AS id, dedupe_key, citizen_id, kind, virtual_time, caused_by, attempts
           FROM activity_jobs WHERE status = 'running' AND locked_until < now()
          ORDER BY locked_until LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      for (const job of rows) {
        const dead = job.attempts >= this.deps.cfg.jobMaxAttempts;
        const r = await this.markFailed(client, job, 'lease vencido (reaper)', dead);
        if (r === 'dead') deadJobs.push(job);
        n++;
      }
    });
    for (const j of deadJobs) await this.afterDead(j);
    if (n > 0) this.deps.logger.warn({ reaped: n }, 'camadas: jobs com lease vencido devolvidos');
    return n;
  }

  /** Retenção em lotes (§6.3). Nunca no tick. */
  async retention(): Promise<number> {
    const cfg = this.deps.cfg;
    const a = await this.deps.pool.query(
      `DELETE FROM activity_jobs WHERE id IN (
         SELECT id FROM activity_jobs WHERE status IN ('done', 'skipped')
            AND finished_at < now() - make_interval(hours => $1) LIMIT 5000)`,
      [cfg.jobRetentionH],
    );
    const b = await this.deps.pool.query(
      `DELETE FROM activity_jobs WHERE id IN (
         SELECT id FROM activity_jobs WHERE status = 'dead' AND finished_at < now() - make_interval(days => $1) LIMIT 5000)`,
      [cfg.deadRetentionD],
    );
    const c = await this.deps.pool.query(
      `DELETE FROM citizen_activity_log WHERE id IN (
         SELECT id FROM citizen_activity_log WHERE changed_at < now() - make_interval(days => $1) LIMIT 5000)`,
      [cfg.logRetentionD],
    );
    return (a.rowCount ?? 0) + (b.rowCount ?? 0) + (c.rowCount ?? 0);
  }

  /**
   * Uma passada: reaper e, para cada grupo de tipos com workers configurados, claim + execução.
   * Devolve quantos jobs executou. Testes chamam direto (ou `drain`).
   */
  async runOnce(): Promise<WorkerStats> {
    const stats: WorkerStats = { done: 0, skipped: 0, failed: 0, dead: 0 };
    await this.reap();
    // Leituras comuns a todos os jobs da passada (posições dos jogadores) saem uma vez só.
    const pass = new PassCache(this.deps.pool);
    const w = this.deps.cfg.workers;
    const groups: { kinds: JobKind[]; n: number; perSlot: number }[] = [
      { kinds: ['agr_close', 'agr_eval', 'agr_restitution'], n: w.C, perSlot: SHORT_JOBS_PER_SLOT },
      { kinds: ['layer_c_step', 'relevance'], n: w.C, perSlot: SHORT_JOBS_PER_SLOT },
      { kinds: ['layer_a'], n: w.A, perSlot: SHORT_JOBS_PER_SLOT },
      { kinds: ['layer_b_plan'], n: this.deps.cfg.bEnabled ? w.B : 0, perSlot: 1 },
      // O contrato em curso roda mesmo com LW_DIR_ENABLED desligado: é a chave de desligar (revisão do
      // #136, B3). O runtime monta o diretor com `enabled=false` nesse caso (revisão delta, R1), e o job
      // aborta com `disabled` e cancela a aproximação em vez de seguir. Antes da avaliação: o pagamento
      // que ela enfileira fica para a passada seguinte, como sempre.
      { kinds: ['pol_strike', 'dir_contract_pay'], n: this.politics ? Math.max(1, this.politics.cfg.workers) : 0, perSlot: 1 },
      { kinds: ['pol_select', 'pol_eval'], n: this.politics?.cfg.enabled ? this.politics.cfg.workers : 0, perSlot: 1 },
    ];
    for (const g of groups) {
      if (g.n <= 0) continue;
      const jobs = await this.claim(g.kinds, g.n * g.perSlot);
      const results = await mapLimited(jobs, g.n, (j) => this.execute(j, pass));
      for (const r of results) {
        if (r === 'done') stats.done++;
        else if (r === 'skipped') stats.skipped++;
        else if (r === 'dead') stats.dead++;
        else if (r === 'failed') stats.failed++;
      }
    }
    return stats;
  }

  /** Roda passadas até não sobrar job pronto (testes). */
  async drain(maxPasses = 100): Promise<WorkerStats> {
    const total: WorkerStats = { done: 0, skipped: 0, failed: 0, dead: 0 };
    for (let i = 0; i < maxPasses; i++) {
      const s = await this.runOnce();
      total.done += s.done;
      total.skipped += s.skipped;
      total.failed += s.failed;
      total.dead += s.dead;
      if (s.done + s.skipped + s.failed + s.dead === 0) break;
    }
    return total;
  }

  start(): void {
    if (this.loop || this.stopped) return;
    let lastRetention = 0;
    const tick = async () => {
      if (this.stopped || this.running) return;
      this.running = true;
      try {
        await this.runOnce();
        if (Date.now() - lastRetention > 60_000) {
          lastRetention = Date.now();
          await this.retention();
        }
      } catch (err) {
        this.deps.logger.error({ err }, 'camadas: falha na passada do worker');
      } finally {
        this.running = false;
      }
    };
    this.loop = Promise.resolve();
    this.timer = setInterval(() => {
      this.loop = tick();
    }, this.deps.cfg.pollMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.loop;
  }
}

const viaOwnRunner = (kind: string) => async () => {
  throw new Error(`${kind} roda pelo próprio runner`);
};

const RUNNERS: Record<JobKind, (ctx: JobContext) => Promise<void>> = {
  layer_a: runLayerA,
  relevance: runRelevance,
  layer_c_step: runLayerC,
  agr_eval: runAgrEvalJob,
  agr_close: runAgrCloseJob,
  agr_restitution: async () => {
    throw new Error('agr_restitution roda pelo ramo próprio do execute');
  },
  layer_b_plan: viaOwnRunner('layer_b_plan'),
  pol_select: viaOwnRunner('pol_select'),
  pol_eval: viaOwnRunner('pol_eval'),
  pol_strike: viaOwnRunner('pol_strike'),
  dir_contract_pay: viaOwnRunner('dir_contract_pay'),
};
