// Jobs da camada A da agressão (ADR 0013 §4.1, §4.5, §10): `agr_eval` monta o snapshot, chama a
// regra pura, grava a avaliação e, se for o caso, abre/sobe/encerra a cena e cria a tarefa
// CONFRONT; `agr_close` fecha a cena. Nenhum dos dois chama LLM (o contexto nem tem cliente de IA).
// Ordem de travas: advisory `agr:world` (externa, tomada pelo worker) → cidadão NPC → linha de
// camada → cena/tarefa/par. A contagem dos limites acontece sob a advisory.
import type { Logger } from 'pino';
import type { PoolClient } from '../../db.js';
import type { Signal } from '../../tasks/stateMachine.js';
import type { InsertPlanInput } from '../../tasks/TaskEngine.js';
import { ESCORT_ACTIVE } from '../government/escort.js';
import { abandonStrike } from '../politics/attack.js';
import { markContractScene } from '../politics/conspiracy.js';
import { writeMemory } from '../memory/index.js';
import { stableUuid } from '../population/random.js';
import { currentTemperament, readPair, writeEntry } from '../relations/repository.js';
import { ZERO } from '../relations/math.js';
import { DEFAULT_JUSTICE_RULES, type JusticeRules } from '../justice/index.js';
import { AGR_CAPABILITY, type AggressionConfig } from './config.js';
import { AGR_CONSEQUENCES, applySceneConsequences, closeLockIds, sceneEpisode, sceneWitnesses } from './consequences.js';
import { barkFor, createConfrontTask, physicalInheritance, setConfrontStep, type ConfrontEmitter } from './confront.js';
import { nearness, protectedState, resolveTarget, worldContext, type TargetInfo } from './context.js';
import { decide, stepName, type AggressionInputs } from './rules.js';
import {
  contactLimit,
  ensureAgrRulesVersion,
  insertEvaluation,
  lethalThisWeek,
  openSceneOf,
  otherActiveScene,
  recordAgrEvent,
  startCooldown,
  unconsumedTriggers,
  type SceneRow,
  type TriggerRow,
} from './store.js';

/** O que os jobs precisam do motor de tarefas (a AGR-02 só encerra o deslocamento e conclui a cena). */
export interface AgrTaskPort {
  signal(client: PoolClient, taskId: string, signal: Signal, causedBy: string): Promise<unknown>;
  /** A aproximação do executor do atentado (ADR 0015 §6.3, DIR-05): um DRIVE_TO a pé. */
  insertPlan?(client: PoolClient, input: InsertPlanInput): Promise<string[]>;
}

/** Dependências injetadas pelo runtime (no `main`, a ponte e o motor de tarefas já existem). */
export interface AgrDeps {
  cfg: AggressionConfig;
  tasks: AgrTaskPort;
  /** Implementada pela AGR-03. Sem ela, nenhuma cena nasce (`bridge_unsupported`). */
  emitter?: ConfrontEmitter;
  /** Timeout de presença das camadas (testemunhas e polícia pelo último sinal recente). */
  presenceTimeoutMs: number;
  /** Regras da justiça (percepção, flagrante) para as consequências do fechamento (AGR-04). */
  justice?: JusticeRules;
}

export interface AgrJobContext {
  client: PoolClient;
  citizenId: string;
  /** Hora virtual atual (o worker calcula pela hora atual, não pelo `virtual_time` do job). */
  now: Date;
  deps: AgrDeps;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /**
   * Cidadãos já travados pelo worker no passo 2 do `agr_close` (NPC, alvo e testemunhas, closeLockIds).
   * Obrigatório no `agr_close`: sem ele o job falha (travar aqui inverteria a ordem do §10).
   */
  locked?: readonly string[];
  /** Id do job em execução: torna única a chave do reagendamento do `agr_close`. */
  jobId?: string;
}

/** Causa dos efeitos da cena (`caused_by`): `agr:<scene_id>`. */
const sceneCause = (id: string) => `agr:${id}`;

/**
 * Alerta `agr.bridge_unsupported` uma vez por situação (sem a capacidade `confront` na ponte, ou sem
 * emissor) (§7.1, AGR-T17).
 */
async function alertBridgeUnsupported(ctx: AgrJobContext): Promise<void> {
  const { client, deps, now } = ctx;
  const capability = deps.cfg.bridgeConfront;
  const emitter = deps.emitter !== undefined;
  const seen = await client.query(
    `SELECT 1 FROM world_events WHERE type = 'agr.bridge_unsupported' AND payload ->> 'capability' = $1 AND (payload ->> 'confront')::boolean = $2 AND (payload ->> 'emitter')::boolean = $3 LIMIT 1`,
    [AGR_CAPABILITY, capability, emitter],
  );
  if ((seen.rowCount ?? 0) > 0) return;
  await recordAgrEvent(client, 'agr.bridge_unsupported', { capability: AGR_CAPABILITY, confront: capability, emitter }, now, `job:agr_eval`);
  ctx.log.warn({ alert: 'agr.bridge_unsupported', capability: AGR_CAPABILITY, confront: capability, emitter }, 'agressão: ponte sem a capacidade confront; nenhuma cena é criada');
}

function inputsJson(i: AggressionInputs, t: TriggerRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...i, trigger_kind: t.kind, trigger_p: t.p_milli / 1000, ...(t.caused_by.startsWith('dir:') ? { contract: true } : {}), ...extra };
}

/**
 * Job `agr_eval`. Devolve o que foi decidido (para teste e log), sem efeito além do banco. Numa
 * tentativa do atentado (gatilho `contract` sem cena aberta) que não abre cena, o executor desiste e as
 * pernas da tentativa são canceladas (revisão delta do #136, R3).
 */
export async function runAgrEval(ctx: AgrJobContext): Promise<{ action: string } | null> {
  const { client, citizenId: npcId, now, deps } = ctx;
  const first = deps.cfg.enabled ? (await unconsumedTriggers(client, npcId))[0] : undefined;
  const attempt = first?.kind === 'contract' && !(await openSceneOf(client, npcId)) ? first.event_id : null;
  const r = await evaluate(ctx);
  if (attempt && r && r.action !== 'start') {
    const cancelled = await abandonStrike(client, { npcId, eventId: attempt, reason: r.action.replace(/^blocked:/, ''), tasks: deps.tasks, at: now });
    if (cancelled > 0) ctx.log.info({ event_id: attempt, action: r.action, cancelled }, 'agressão: cena encomendada não abriu; o executor desiste da tentativa');
  }
  return r;
}

async function evaluate(ctx: AgrJobContext): Promise<{ action: string } | null> {
  const { client, citizenId: npcId, now, deps, log } = ctx;
  const cfg = deps.cfg;
  if (!cfg.enabled) return null;
  const triggers = await unconsumedTriggers(client, npcId);
  const chosen = triggers[0];
  if (!chosen) return null;
  const maxSeq = triggers.reduce((m, t) => Math.max(m, t.seq), 0);
  const version = await ensureAgrRulesVersion(client, cfg);
  const scene = await openSceneOf(client, npcId);
  const targetRef = scene?.target_ref ?? chosen.target_ref;
  const sceneId = scene?.id ?? stableUuid(`agr:scene:${chosen.event_id}`);
  // Cena encomendada pelo diretor político (gatilho `contract`, causa `dir:<ato>`; ADR 0015 §6.3): o P
  // do contrato é o piso da provocação em toda avaliação dela, e o freio sorteia com LW_DIR_CONTRACT_LETHAL_P.
  const contract = scene ? scene.caused_by.startsWith('dir:') : chosen.kind === 'contract';
  const provocation = contract ? Math.max(chosen.p_milli / 1000, cfg.contractP) : chosen.p_milli / 1000;
  const empty: AggressionInputs = { anger: 0, grudge: 0, affection: 0, provocation, temper: 0, warmth: 0, witnesses: 0, police: 0, authority: 0, custody: 0 };

  const record = (o: {
    action: 'none' | 'start' | 'rise' | 'hold' | 'disengage' | 'blocked';
    inputs: Record<string, unknown>;
    netMilli?: number | null;
    allowedStep?: number;
    rollMilli?: number | null;
    decidedStep?: number;
    blockedReason?: string | null;
    sceneId?: string | null;
  }) =>
    insertEvaluation(client, {
      key: `agr_eval:${npcId}:${chosen.event_id}`,
      npcId,
      targetRef,
      sceneId: o.sceneId === undefined ? (scene?.id ?? null) : o.sceneId,
      trigger: chosen.kind,
      triggerSeq: maxSeq,
      inputs: o.inputs,
      netMilli: o.netMilli ?? null,
      allowedStep: o.allowedStep ?? 0,
      rollMilli: o.rollMilli ?? null,
      decidedStep: o.decidedStep ?? 0,
      action: o.action,
      blockedReason: o.blockedReason ?? null,
      virtualTime: now,
      causedBy: chosen.caused_by,
      rulesVersion: version,
    });
  const blocked = async (reason: string, extra: Record<string, unknown> = {}) => {
    await record({ action: 'blocked', blockedReason: reason, inputs: inputsJson(empty, chosen, extra) });
    return { action: `blocked:${reason}` };
  };

  const target = await resolveTarget(client, targetRef);
  if (!target) return blocked('unknown_target');
  if (scene?.status === 'closing') return blocked('scene_closing');

  const prot = await protectedState(client, cfg, npcId, target);
  if (prot.reason) return blocked('protected_state', { protected: prot.reason });
  // Cena encomendada ainda fechada (revisão do #136): com a chave do atentado desligada (B3) ou a
  // comitiva do governador viva (B2, ADR 0015 §6.3: "a cena nem abre"), não abre. Gatilho registrado
  // antes da comitiva chegar também para aqui.
  if (contract && !scene) {
    if (!cfg.contractEnabled || !cfg.bridgeConfront) return blocked('contract_disabled');
    const escort = await client.query(
      `SELECT 1 FROM motorcades WHERE requester_citizen_id = $1 AND state = ANY($2::text[]) LIMIT 1`,
      [target.citizenId, [...ESCORT_ACTIVE]],
    );
    if ((escort.rowCount ?? 0) > 0) return blocked('protected_state', { protected: 'escorted' });
  }

  const near = await nearness(client, npcId, target, cfg.triggerRadiusM);
  if (!near.near || !near.npc) {
    if (scene) {
      await closeRequest(ctx, scene, 'target_left');
      await record({ action: 'disengage', inputs: inputsJson(empty, chosen, { reason: 'target_left' }), decidedStep: 0 });
      return { action: 'disengage' };
    }
    return blocked('not_near', { materialized: near.materialized });
  }

  // Snapshot (§4.3): relação esfriada até a hora do job, temperamento, contexto pela proximidade.
  const pair = await readPair(client, cfg.rel, npcId, target.citizenId, now);
  const temp = await currentTemperament(client, npcId, cfg.rel.rules.temperamentVersion);
  const world = await worldContext(client, cfg, npcId, near.npc, target, deps.presenceTimeoutMs);
  const inputs: AggressionInputs = {
    anger: pair.axes.anger / 1000,
    grudge: pair.axes.grudge / 1000,
    affection: pair.axes.affection / 1000,
    provocation,
    temper: temp.temper,
    warmth: temp.warmth,
    witnesses: world.witnesses,
    police: world.police,
    authority: world.authority,
    custody: world.custody,
  };
  const realNow = cfg.realNowMs();
  const d = decide({
    inputs,
    scene: scene
      ? { step: scene.step, dwellS: Math.max(0, (realNow - scene.step_since_real.getTime()) / 1000), rolls: scene.rolls, unrestrainedDrawn: 'unrestrained' in scene.rolls }
      : null,
    sceneId,
    worldSeed: cfg.worldSeed,
    params: {
      maxStep: cfg.maxStep,
      lethalP: cfg.lethalP,
      firearmP: cfg.firearmP,
      unrestrainedP: contract ? cfg.contractLethalP : cfg.lethalP,
      stepDwellS: cfg.stepDwellS,
      hysteresis: cfg.hysteresis,
    },
  });
  const common = { inputs: inputsJson(inputs, chosen), netMilli: d.netMilli, allowedStep: d.allowedStep, rollMilli: d.roll?.milli ?? null };
  const blockedBy = async (reason: string) => {
    await record({ ...common, action: 'blocked', blockedReason: reason, decidedStep: scene?.step ?? 0 });
    return { action: `blocked:${reason}` };
  };

  switch (d.action) {
    case 'none':
      await record({ ...common, action: 'none', decidedStep: 0 });
      return { action: 'none' };

    case 'start': {
      if (await otherActiveScene(client, npcId)) return blockedBy('scene_active');
      const cd = await startCooldown(client, cfg, npcId, targetRef, now);
      if (cd) return blockedBy(cd);
      if (!cfg.bridgeConfront || !deps.emitter) {
        await alertBridgeUnsupported(ctx);
        return blockedBy('bridge_unsupported');
      }
      await startScene(ctx, { sceneId, target, trigger: chosen, version, interruptible: prot.interruptible.map((t) => t.id) });
      await record({ ...common, action: 'start', decidedStep: 1, sceneId });
      log.info({ scene_id: sceneId, step: 1 }, 'agressão: cena aberta');
      return { action: 'start' };
    }

    case 'rise': {
      const next = d.decidedStep;
      if (next === 2) {
        const lim = await contactLimit(client, cfg, targetRef, now, scene!.id);
        if (lim) return blockedBy(lim);
      }
      let unrestrained = scene!.unrestrained;
      const newRolls: Record<string, number> = { [String(next)]: d.roll!.milli };
      if (d.unrestrainedRoll) {
        newRolls.unrestrained = d.unrestrainedRoll.milli;
        // Teto semanal da escala letal: o ramo sem freio só vale dentro dele.
        unrestrained = d.unrestrainedRoll.passed && (await lethalThisWeek(client, now, scene!.id)) < cfg.lethalMaxPerWeek;
      }
      await riseScene(ctx, scene!, next, newRolls, unrestrained, target);
      await record({ ...common, action: 'rise', decidedStep: next });
      log.info({ scene_id: scene!.id, step: next }, 'agressão: cena subiu de degrau');
      return { action: 'rise' };
    }

    case 'hold':
      // Sorteio novo que falhou: grava na cena (as avaliações seguintes reusam, §4.4).
      if (scene && d.roll && !d.roll.reused) {
        await client.query(`UPDATE aggression_scenes SET rolls = rolls || $2::jsonb WHERE id = $1`, [scene.id, JSON.stringify({ [String(d.roll.step)]: d.roll.milli })]);
      }
      await record({ ...common, action: 'hold', decidedStep: scene?.step ?? 0 });
      return { action: 'hold' };

    case 'disengage':
      await closeRequest(ctx, scene!, 'disengage');
      await record({ ...common, action: 'disengage', decidedStep: 0 });
      log.info({ scene_id: scene!.id }, 'agressão: cena encerrada (disengage)');
      return { action: 'disengage' };
  }
}

/** Abre a cena em D1: linha, CONFRONT (encerrando o deslocamento da rotina), job de fechamento e comando. */
async function startScene(
  ctx: AgrJobContext,
  s: { sceneId: string; target: TargetInfo; trigger: TriggerRow; version: number; interruptible: string[] },
): Promise<void> {
  const { client, citizenId: npcId, now, deps } = ctx;
  const cfg = deps.cfg;
  const realNow = new Date(cfg.realNowMs());
  const ins = await client.query(
    `INSERT INTO aggression_scenes (id, npc_citizen_id, target_ref, status, step, max_step, started_virtual, started_real, step_since_real, caused_by, rules_version)
     VALUES ($1, $2, $3, 'active', 1, 1, $4, $5, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
    [s.sceneId, npcId, s.target.ref, now, realNow, s.trigger.caused_by, s.version],
  );
  if ((ins.rowCount ?? 0) === 0) {
    // Cena já existe com esse id: só vale se for deste NPC (reprocesso); de outro NPC é colisão e nada se reusa.
    const own = await client.query(`SELECT 1 FROM aggression_scenes WHERE id = $1 AND npc_citizen_id = $2`, [s.sceneId, npcId]);
    if ((own.rowCount ?? 0) === 0) throw new Error(`agr: scene_id ${s.sceneId} já pertence a outra cena`);
  }
  // A tarefa de deslocamento da rotina (a pé, sem o jogador) termina `failed` com
  // `interrupted_by_confront`, na mesma transação, na ordem de travas de sempre (cidadão → tarefas).
  const inherit = await physicalInheritance(client, npcId);
  for (const taskId of s.interruptible) await deps.tasks.signal(client, taskId, { kind: 'interrupt', reason: 'interrupted_by_confront' }, sceneCause(s.sceneId));
  const taskId = await createConfrontTask(client, {
    sceneId: s.sceneId,
    npcId,
    requesterCitizenId: s.target.citizenId,
    targetRef: s.target.ref,
    step: 1,
    at: now,
    ...(inherit ? { inherit } : {}),
  });
  await client.query(`UPDATE aggression_scenes SET task_id = $2 WHERE id = $1`, [s.sceneId, taskId]);
  // O fechamento por tempo: o job `agr_close` da cena, depois de LW_AGR_SCENE_MAX_S reais.
  await client.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by, not_before)
     VALUES ($1, $2, 'agr_close', $3, $4, now() + make_interval(secs => $5::float8)) ON CONFLICT DO NOTHING`,
    [`agr_close:${s.sceneId}`, npcId, now, sceneCause(s.sceneId), cfg.sceneMaxS],
  );
  await emitConfront(ctx, s.sceneId, taskId, 1, false, s.target);
  await recordAgrEvent(client, 'agr.scene_started', { scene_id: s.sceneId, task_id: taskId, step: 1 }, now, sceneCause(s.sceneId));
  // Atentado (ADR 0015 §6.3): a cena aberta pelo gatilho `contract` executa a conspiração (passo 5
  // do §10: a conspiração por id, depois do NPC já travado pelo worker).
  if (s.trigger.kind === 'contract') await markContractScene(client, { sceneId: s.sceneId, npcId, causedBy: s.trigger.caused_by, at: now });
}

async function riseScene(ctx: AgrJobContext, scene: SceneRow, next: number, newRolls: Record<string, number>, unrestrained: boolean, target: TargetInfo): Promise<void> {
  const { client, now, deps } = ctx;
  const realNow = new Date(deps.cfg.realNowMs());
  await client.query(
    `UPDATE aggression_scenes
        SET step = $2, max_step = greatest(max_step, $2), rolls = rolls || $3::jsonb, unrestrained = $4,
            step_since_real = $5, contact_real = CASE WHEN $2 >= 2 THEN coalesce(contact_real, $5) ELSE contact_real END
      WHERE id = $1`,
    [scene.id, next, JSON.stringify(newRolls), unrestrained, realNow],
  );
  if (scene.task_id) await setConfrontStep(client, scene.task_id, next);
  await emitConfront(ctx, scene.id, scene.task_id!, next, unrestrained, target);
  await recordAgrEvent(client, 'agr.scene_step', { scene_id: scene.id, step: next }, now, sceneCause(scene.id));
}

/** Pede o fechamento: a cena vira `closing` e o job `agr_close` pendente passa a rodar já. */
async function closeRequest(ctx: AgrJobContext, scene: SceneRow, outcome: string): Promise<void> {
  const { client, citizenId: npcId } = ctx;
  await client.query(`UPDATE aggression_scenes SET status = 'closing', outcome = coalesce(outcome, $2) WHERE id = $1 AND status = 'active'`, [scene.id, outcome]);
  await client.query(`UPDATE activity_jobs SET not_before = now() WHERE citizen_id = $1 AND kind = 'agr_close' AND status = 'pending'`, [npcId]);
}

async function emitConfront(ctx: AgrJobContext, sceneId: string, taskId: string, step: number, unrestrained: boolean, target: TargetInfo): Promise<void> {
  const { client, citizenId: npcId, deps } = ctx;
  const cfg = deps.cfg;
  if (!deps.emitter || !target.qboxCitizenid) return;
  await deps.emitter.confront(
    client,
    {
      sceneId,
      taskId,
      npcId,
      targetCitizenid: target.qboxCitizenid,
      step: stepName(step),
      weapon: 'none',
      bark: barkFor(sceneId, step),
      // Em D3: freio em HP absoluto (130 por padrão); 0 no ramo sem freio. Só vale em `brawl`.
      stopHp: step === 3 ? (unrestrained ? 0 : cfg.fallHp + cfg.brawlStopMarginHp) : 0,
      maxDistanceM: cfg.triggerRadiusM * 2,
      timeoutS: cfg.sceneMaxS,
    },
    `agr:${sceneId}:step:${step}`,
  );
}

/**
 * Resultado da cena (o `npc.confront` devolvido pela ponte; a AGR-03 chama). Grava o desfecho,
 * e pede o fechamento (o job `agr_close` pendente passa a rodar já). O gatilho `scene_step` do golpe
 * do jogador é `registerSceneStep` (triggers.ts). Roda numa transação do evento, FORA da avaliação:
 * só a cena é travada.
 */
export async function recordSceneResult(
  client: PoolClient,
  r: {
    sceneId: string;
    outcome: 'done' | 'target_down' | 'target_floor' | 'target_left' | 'npc_hurt';
    hitsDealt: number;
    hitsTaken: number;
    firstHitBy: 'npc' | 'target' | null;
    /** Hora REAL da chegada do resultado, pelo relógio injetado (`cfg.realNowMs`). */
    realAt: Date;
  },
): Promise<{ closing: boolean }> {
  const upd = await client.query<{ npc_citizen_id: string; target_ref: string }>(
    `UPDATE aggression_scenes
        SET status = 'closing', outcome = $2, hits_dealt = $3, hits_taken = $4, first_hit_by = $5, result_real = $6
      WHERE id = $1 AND status = 'active' RETURNING npc_citizen_id, target_ref`,
    [r.sceneId, r.outcome, r.hitsDealt, r.hitsTaken, r.firstHitBy, r.realAt],
  );
  const row = upd.rows[0];
  if (!row) return { closing: false };
  await client.query(`UPDATE activity_jobs SET not_before = now() WHERE citizen_id = $1 AND kind = 'agr_close' AND status = 'pending'`, [row.npc_citizen_id]);
  return { closing: true };
}

/** Fechamentos que terminaram `dead` ou `skipped` numa cena aberta antes de a varredura desistir dela. */
export const AGR_CLOSE_MAX_FAILED = 3;

// Cena aberta sem `agr_close` pendente nem em execução, com quantos fechamentos dela morreram ou foram pulados.
const ORPHAN_SCENES = `
  SELECT s.id, s.npc_citizen_id,
         (SELECT count(*)::int FROM activity_jobs f
           WHERE f.kind = 'agr_close' AND f.caused_by = 'agr:' || s.id AND f.status IN ('dead', 'skipped')) AS failed
    FROM aggression_scenes s
   WHERE s.status IN ('active', 'closing')
     AND NOT EXISTS (SELECT 1 FROM activity_jobs j
                      WHERE j.citizen_id = s.npc_citizen_id AND j.kind = 'agr_close' AND j.status IN ('pending', 'running'))`;

/**
 * Varredura de cenas órfãs (tick médio): cena `active` ou `closing` sem `agr_close` pendente nem em
 * execução ganha um job de fechamento novo, que roda já (o próprio job decide se espera). Cobre um
 * reagendamento perdido; a chave leva o tick, então um tick repetido não duplica.
 *
 * Um fechamento que morre (`dead`) ou é pulado (`skipped`) volta pela varredura só até
 * `AGR_CLOSE_MAX_FAILED` vezes por cena (R11 da revisão da AGR-04). Depois disso a cena fica como está e
 * o alerta `agr.scene_stuck` sai uma vez (enquanto não for reconhecido), para alguém olhar o erro.
 */
export async function enqueueOrphanAgrClose(client: PoolClient, tick: { tickNo: bigint; virtualTime: Date; causedBy: string }): Promise<number> {
  const r = await client.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     SELECT 'agr_close:' || o.id || ':sweep:' || $1::text, o.npc_citizen_id, 'agr_close', $2, 'agr:' || o.id
       FROM (${ORPHAN_SCENES}) o
      WHERE o.failed < $3
     ON CONFLICT DO NOTHING`,
    [tick.tickNo.toString(), tick.virtualTime, AGR_CLOSE_MAX_FAILED],
  );
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail)
     SELECT 'agr.scene_stuck', 'warning', 'agr:' || o.id, jsonb_build_object('scene_id', o.id, 'failed', o.failed)
       FROM (${ORPHAN_SCENES}) o
      WHERE o.failed >= $1
        AND NOT EXISTS (SELECT 1 FROM system_alerts a
                         WHERE a.kind = 'agr.scene_stuck' AND a.caused_by = 'agr:' || o.id AND a.acknowledged_at IS NULL)`,
    [AGR_CLOSE_MAX_FAILED],
  );
  return r.rowCount ?? 0;
}

const MEMORY_TEXT: Record<number, (name: string) => string> = {
  1: (n) => `Ameacei ${n} na rua e deixei por isso mesmo.`,
  2: (n) => `Perdi a cabeça e empurrei ${n}.`,
  3: (n) => `Saí no braço com ${n}.`,
};
const MEMORY_IMPORTANCE: Record<number, number> = { 1: 4, 2: 6, 3: 7 };

/**
 * Job `agr_close`: fecha a cena (por resultado, `disengage` ou duração máxima). AGR-04 (§5.1): sem
 * queda, espera 10 s reais depois do resultado; com queda atribuída à cena, espera o fim do episódio
 * (teto `LW_AGR_EPISODE_MAX_S` reais); depois grava as consequências (incidente, percepções, hospital,
 * par e carma).
 */
export async function runAgrClose(ctx: AgrJobContext): Promise<{ closed: boolean } | null> {
  const { client, citizenId: npcId, now, deps, log } = ctx;
  const cfg = deps.cfg;
  const scene = await openSceneOf(client, npcId);
  if (!scene) return null;
  const realNow = cfg.realNowMs();
  // Rodou antes da hora (o relógio real do job é o do banco): reagenda para o que falta. A chave leva
  // o id do job atual: dois reagendamentos da mesma cena no mesmo segundo não colidem (um job roda
  // uma vez só, e o INSERT some junto se a transação desfizer).
  const reschedule = async (ms: number) => {
    await client.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by, not_before)
       VALUES ($1, $2, 'agr_close', $3, $4, now() + make_interval(secs => $5::float8)) ON CONFLICT DO NOTHING`,
      [`agr_close:${scene.id}:after:${ctx.jobId ?? `r${realNow}`}`, npcId, now, sceneCause(scene.id), Math.max(0, ms) / 1000],
    );
    return { closed: false };
  };
  if (scene.status === 'active') {
    const remainingMs = scene.started_real.getTime() + cfg.sceneMaxS * 1000 - realNow;
    if (remainingMs > 0) return reschedule(remainingMs);
    await client.query(`UPDATE aggression_scenes SET status = 'closing', outcome = coalesce(outcome, 'timeout') WHERE id = $1`, [scene.id]);
    scene.outcome ??= 'timeout';
  }
  // Queda atribuída: espera o fim do episódio (ou o teto). Sem queda: 10 s sem `last_stand` do alvo.
  const episode = await sceneEpisode(client, scene.id);
  if (episode && !episode.ended_at) {
    const capMs = episode.started_at.getTime() + cfg.episodeMaxS * 1000 - realNow;
    if (capMs > 0) return reschedule(capMs);
  } else if (!episode && scene.result_real) {
    const quietMs = scene.result_real.getTime() + AGR_CONSEQUENCES.quietS * 1000 - realNow;
    if (quietMs > 0) return reschedule(quietMs);
  }
  // Passo 2 (§10): o NPC, o alvo e as testemunhas, por id, num passo só. Testemunha nova que não
  // estava no passo do worker: reagenda já (a próxima rodada trava todas juntas).
  // Sem o conjunto travado pelo worker, travar aqui inverteria a ordem do §10 (cena → cidadãos).
  if (!ctx.locked) throw new Error('agr_close: cidadãos não travados pelo worker (closeLockIds antes da cena)');
  const ids = await closeLockIds(client, npcId);
  const locked = new Set(ctx.locked);
  if (ids.some((id) => !locked.has(id))) return reschedule(0);
  const outcome = scene.outcome ?? 'done';
  await client.query(`UPDATE aggression_scenes SET status = 'closed', outcome = $2, closed_virtual = $3 WHERE id = $1`, [scene.id, outcome, now]);
  const cause = sceneCause(scene.id);
  // Conclui o CONFRONT e manda o NPC embora fora da visão (`npc.dematerialize when_hidden`).
  if (scene.task_id) await deps.tasks.signal(client, scene.task_id, { kind: 'scene_end' }, `${cause}:close`);
  const target = await resolveTarget(client, scene.target_ref);
  let consequences: Awaited<ReturnType<typeof applySceneConsequences>> | null = null;
  if (target) {
    // `aggression_done` (§5.4): o agressor desabafa, e a raiva dele cai pela metade. O rancor não muda.
    // A versão é a das regras de RELAÇÕES (FK de relationship_entries), não a da agressão.
    await writeEntry(client, cfg.rel, {
      subject: npcId,
      object: target.citizenId,
      kind: 'aggression_done',
      source: 'task',
      idempotencyKey: `${cause}:done:${npcId}:${target.citizenId}`,
      causedBy: cause,
      at: now,
      delta: (cur) => ({ ...ZERO, anger: -Math.round(cur.anger * 0.5) }),
    });
    consequences = await applySceneConsequences(client, {
      cfg,
      justice: deps.justice ?? DEFAULT_JUSTICE_RULES,
      scene,
      target,
      episode: episode && (episode.ended_at || episode.started_at.getTime() + cfg.episodeMaxS * 1000 <= realNow) ? episode : null,
      witnesses: await sceneWitnesses(client, scene.id, [npcId, target.citizenId]),
      now,
    });
    const text = MEMORY_TEXT[Math.min(scene.max_step, 3)]!;
    await writeMemory(client, {
      citizen_id: npcId,
      kind: 'episodic',
      content: text(target.firstName),
      source: `witnessed:${cause}`,
      importance: MEMORY_IMPORTANCE[Math.min(scene.max_step, 3)]!,
      subject_ref: `citizen:${target.citizenId}`,
      predicate: 'aggression_scene',
      caused_by: cause,
      virtual_time: now.toISOString(),
    });
  }
  const summary = {
    crime: consequences?.crime ?? null,
    incident_id: consequences?.incidentId ?? null,
    witnesses: consequences?.witnesses ?? 0,
    hospital: consequences?.hospital ?? 'none',
  };
  await recordAgrEvent(client, 'agr.scene_closed', { scene_id: scene.id, outcome, max_step: scene.max_step, ...summary }, now, cause);
  log.info({ scene_id: scene.id, outcome, max_step: scene.max_step, crime: summary.crime, witnesses: summary.witnesses, hospital: summary.hospital }, 'agressão: cena fechada');
  return { closed: true };
}
