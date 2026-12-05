import type { Logger } from 'pino';
import type { PoolClient } from '../db.js';
import { runAgrClose, runAgrEval, type AgrDeps, type AgrTaskPort } from '../domain/aggression/jobs.js';
import type { ConfrontEmitter } from '../domain/aggression/confront.js';
import type { JusticeRules } from '../domain/justice/index.js';
import { getCitizen } from '../domain/citizens/repository.js';
import { minutesOf, type WeeklySchedule } from '../domain/citizens/schemas.js';
import { readPresence, recordUnknownPresence, type PresenceRow } from '../domain/routine/guards.js';
import { routineStep } from '../domain/routine/handler.js';
import { routineTargetAt } from '../domain/routine/plan.js';
import type { ActivityConfig } from './config.js';
import { desiredLayer, readSignals, relevanceScore, type PassCache } from './relevance.js';
import { C_LOCK, COLS, getActivity, guardsFor, lockCitizen, promoteToC, setLayer, touchSignal, type ActivityRow } from './store.js';

/**
 * Execução de um job (ADR 0007 §4.4), DENTRO da transação de trabalho aberta pelo worker, que já
 * travou a linha de citizen_activity (FOR UPDATE). Cada runner calcula pela hora virtual ATUAL
 * (`now`), não pelo `virtual_time` do job (decisão 3): juntar ou pular ticks não muda o resultado.
 */

export interface JobRow {
  id: string;
  dedupe_key: string;
  citizen_id: string;
  kind:
    | 'layer_a'
    | 'layer_b_plan'
    | 'layer_c_step'
    | 'relevance'
    | 'agr_eval'
    | 'agr_close'
    | 'agr_restitution'
    | 'pol_select'
    | 'pol_eval'
    | 'pol_strike'
    | 'dir_contract_pay';
  virtual_time: Date;
  caused_by: string;
  attempts: number;
}

/**
 * Contexto de um runner. Não tem cliente de IA nem orçamento: layer_a, relevance e
 * layer_c_step não podem chamar LLM (o tipo nem oferece; ADR 0007 §4.4).
 */
export interface JobContext {
  client: PoolClient;
  job: JobRow;
  activity: ActivityRow;
  now: Date;
  cfg: ActivityConfig;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /** Cache da passada do worker (posições dos jogadores lidas uma vez por passada). */
  pass?: PassCache;
  /** Ligações da agressão (ADR 0013): motor de tarefas e, com a AGR-03, o emissor do comando. */
  agr?: AgrRuntime;
  /** `agr_close`: cidadãos já travados pelo worker no passo 2 (NPC, alvo e testemunhas). */
  agrLocked?: readonly string[];
}

/** O que o runtime injeta para os jobs `agr_eval` e `agr_close`. */
export interface AgrRuntime {
  tasks: AgrTaskPort;
  emitter?: ConfrontEmitter;
  /** Regras da justiça (percepções e flagrante do fechamento, AGR-04); padrão: as do ADR 0009. */
  justice?: JusticeRules;
}

function agrDeps(ctx: JobContext): AgrDeps | null {
  if (!ctx.agr) {
    // Sem as ligações não há como encerrar tarefa nem concluir a cena: com a agressão ligada, é erro de montagem.
    if (ctx.cfg.agr.enabled || ctx.job.kind === 'agr_close') throw new Error(`job ${ctx.job.kind}: ligações da agressão ausentes (AgrRuntime)`);
    return null;
  }
  return {
    cfg: ctx.cfg.agr,
    tasks: ctx.agr.tasks,
    ...(ctx.agr.emitter ? { emitter: ctx.agr.emitter } : {}),
    ...(ctx.agr.justice ? { justice: ctx.agr.justice } : {}),
    presenceTimeoutMs: ctx.cfg.presence.timeoutMs,
  };
}

/** agr_eval: avalia o gatilho do NPC com a regra pura e abre, sobe ou encerra a cena (ADR 0013 §4). Sem LLM. */
export async function runAgrEvalJob(ctx: JobContext): Promise<void> {
  const deps = agrDeps(ctx);
  if (!deps) return;
  await runAgrEval({ client: ctx.client, citizenId: ctx.job.citizen_id, now: ctx.now, deps, log: ctx.log });
}

/** agr_close: fecha a cena do NPC (resultado, disengage ou duração máxima). Sem LLM. */
export async function runAgrCloseJob(ctx: JobContext): Promise<void> {
  const deps = agrDeps(ctx);
  if (!deps) return;
  await runAgrClose({
    client: ctx.client,
    citizenId: ctx.job.citizen_id,
    now: ctx.now,
    deps,
    log: ctx.log,
    jobId: ctx.job.id,
    ...(ctx.agrLocked ? { locked: ctx.agrLocked } : {}),
  });
}

const DAY_MS = 86_400_000;
/** Sem agenda que diga quando mudar (ou cidadão ocupado): confere de novo em 15 min virtuais. */
const RECHECK_MS = 15 * 60_000;

/** Próximo instante (> at) em que um bloco da agenda começa ou termina; null se a agenda é vazia. */
export function nextScheduleChange(schedule: WeeklySchedule, at: Date): Date | null {
  const t = at.getTime();
  const midnight = t - (t % DAY_MS);
  let best: number | null = null;
  for (let d = 0; d <= 7; d++) {
    const dayStart = midnight + d * DAY_MS;
    const weekday = new Date(dayStart).getUTCDay();
    for (const e of schedule.entries) {
      if (!e.days.includes(weekday)) continue;
      for (const m of [minutesOf(e.start), minutesOf(e.end)]) {
        const instant = dayStart + m * 60_000;
        if (instant > t && (best === null || instant < best)) best = instant;
      }
    }
    if (best !== null && best < dayStart + DAY_MS) break;
  }
  return best === null ? null : new Date(best);
}

/**
 * Presença física perdida (follow-up do #46): o último sinal da ponte diz "materializado", mas não
 * chega `npc.entity.state` há mais que LW_NPC_PRESENCE_TIMEOUT_MIN, o NPC não tem tarefa ativa e
 * nada indica entidade no mundo (guards.ts). Grava evento e alerta uma vez por episódio
 * (recordUnknownPresence). Devolve true se a presença é desconhecida. A rotina (guardas com a mesma
 * configuração) volta a agir sobre o NPC.
 */
export async function reportUnknownPresence(
  ctx: Pick<JobContext, 'client' | 'now' | 'cfg' | 'log'>,
  citizenId: string,
  causedBy: string,
): Promise<boolean> {
  const p: PresenceRow | undefined = (await readPresence(ctx.client, [citizenId], ctx.cfg.presence)).get(citizenId);
  if (!p || p.presence !== 'unknown') return false;
  await recordUnknownPresence(ctx.client, p, { timeoutMs: ctx.cfg.presence.timeoutMs, virtualTime: ctx.now, causedBy, log: ctx.log });
  return true;
}

/** layer_a: um passo da rotina (C4) para o cidadão e o próximo ponto de mudança (§4.4). */
export async function runLayerA(ctx: JobContext): Promise<void> {
  const { client, job, now } = ctx;
  await reportUnknownPresence(ctx, job.citizen_id, `job:${job.id}`);
  const stats = await routineStep(
    client,
    job.citizen_id,
    { virtualTime: now, causedBy: `job:${job.id}`, log: ctx.log },
    { guards: guardsFor(ctx.cfg), standbyHold: ctx.cfg.standbyHold === true },
  );
  const citizen = await getCitizen(client, job.citizen_id);
  let next: Date | null = null;
  if (!citizen || citizen.status !== 'alive') {
    next = null;
  } else if (stats.skippedBusy > 0 || stats.skippedMaterialized > 0) {
    // Ocupado com tarefa ou materializado: a rotina não mexe; confere de novo depois.
    next = new Date(now.getTime() + RECHECK_MS);
  } else if (citizen.logical_position?.kind === 'in_transit') {
    next = new Date(Math.max(Date.parse(citizen.logical_position.eta_virtual), now.getTime() + 1));
  } else if (citizen.schedule) {
    next = nextScheduleChange(citizen.schedule, now);
    // Fora do lugar da agenda depois do passo (partida recusada, posição sem lugar): confere de
    // novo em 15 min virtuais, como o tick médio da rotina fazia no main.
    const target = routineTargetAt(citizen.schedule, now);
    const pos = citizen.logical_position;
    const offTarget = target !== null && (pos?.kind !== 'at_place' || pos.place_id !== target.place_id);
    if (offTarget) {
      const recheck = new Date(now.getTime() + RECHECK_MS);
      if (next === null || recheck < next) next = recheck;
    }
  }
  await client.query(`UPDATE citizen_activity SET next_a_at = $2, updated_at = now() WHERE citizen_id = $1`, [job.citizen_id, next]);
}

/**
 * relevance: recalcula o escore e aplica a histerese (§3.4); troca de camada com causa job:<id>.
 * Lê os sinais SEM trava; só quem vai subir para C trava o cidadão, a trava das promoções e a linha,
 * na mesma ordem da promoção por evento (cidadão → C → linha). Os demais travam só a própria linha: a relevância não
 * serializa todos os NPCs numa trava global. `activity` chega sem trava (worker).
 */
export async function runRelevance(ctx: JobContext): Promise<void> {
  const { client, job, now, cfg } = ctx;
  const signals = await readSignals(client, job.citizen_id, now, cfg, ctx.pass);
  const score = relevanceScore(signals, cfg.weights);
  const wantOf = (a: ActivityRow) =>
    desiredLayer({ layer: a.layer, layerSince: a.layer_since, pinned: a.pinned_layer }, score, signals, now, cfg);
  const cause = `job:${job.id}`;
  if (wantOf(ctx.activity) === 'C') {
    // Subir para C: cidadão → trava das promoções → linha, a mesma ordem da promoção por evento.
    await lockCitizen(client, job.citizen_id);
    await client.query(C_LOCK);
    const activity = await getActivity(client, job.citizen_id, true);
    if (!activity) return;
    const want = wantOf(activity);
    if (want === 'C' && activity.layer !== 'C') {
      await promoteToC(client, job.citizen_id, cause, now, cfg, score);
    } else if (want !== activity.layer && want !== 'C') {
      await setLayer(client, activity, want, score, cause, now);
    }
    await client.query(
      `UPDATE citizen_activity SET relevance = $2, relevance_at = $3, updated_at = now() WHERE citizen_id = $1`,
      [job.citizen_id, score, now],
    );
    return;
  }
  // Caminho comum (fica ou desce): grava o escore e trava a linha num comando só; a camada
  // atual vem do RETURNING, já sob a trava (follow-up do #46: um ida e volta a menos por NPC).
  const { rows } = await client.query<ActivityRow>(
    `UPDATE citizen_activity SET relevance = $2, relevance_at = $3, updated_at = now() WHERE citizen_id = $1
     RETURNING ${COLS}`,
    [job.citizen_id, score, now],
  );
  const activity = rows[0];
  if (!activity) return;
  const want = wantOf(activity);
  if (want === 'C' && activity.layer !== 'C') {
    // Corrida rara: a linha mudou entre a leitura sem trava e a trava. Subir para C pede a trava
    // das promoções ANTES da linha, que já está travada: não sobe aqui; outra relevância já.
    await client.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
       VALUES ($1, $2, 'relevance', $3, $4) ON CONFLICT DO NOTHING`,
      [`r:${job.citizen_id}:retry:${job.id}`, job.citizen_id, now, cause],
    );
  } else if (want !== activity.layer && want !== 'C') {
    await setLayer(client, activity, want, score, cause, now);
  }
}

/**
 * layer_c_step: o que depende de tempo para quem está em C. O avanço de tarefas e de comandos
 * já roda no TaskEngine (tick rápido); aqui só se mantém o sinal vivo enquanto o NPC está
 * materializado ou atendendo jogador, para a relevância não cair no meio da interação. Sem IA.
 */
export async function runLayerC(ctx: JobContext): Promise<void> {
  const { client, job, now } = ctx;
  const physical = await guardsFor(ctx.cfg).materialized(client, [job.citizen_id]);
  const busy = await client.query(
    `SELECT 1 FROM tasks t JOIN citizens r ON r.id = t.requester_citizen_id
      WHERE t.assignee_citizen_id = $1 AND r.kind = 'player'
        AND t.status IN ('pending', 'accepted', 'en_route', 'arrived', 'in_progress') LIMIT 1`,
    [job.citizen_id],
  );
  if (physical.has(job.citizen_id) || (busy.rowCount ?? 0) > 0) await touchSignal(client, job.citizen_id, now);
}
