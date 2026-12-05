// A briga no mundo pela ponte (ADR 0013 §7, AGR-03): o emissor real do `npc.confront` (capacidade
// `confront` em LW_BRIDGE_CAPABILITIES), o resultado do comando ligado à cena e o `player.health_state`
// ligado ao episódio de queda. Tudo só com LW_AGR_ENABLED (o runtime nem registra sem ela).
import type { Logger } from 'pino';
import {
  CONFRONT_STEPS,
  commandPayloadSchemas,
  commandResultDataSchemas,
  type CommandPayload,
  type ConfrontOutcome,
  type EventPayload,
} from '../../bridge/contract.js';
import { enqueueCommand, type CommandOutbox, type CommandResultContext } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import type { EventHandlerRegistry, StoredEvent } from '../../events/registry.js';
import type { AggressionConfig } from './config.js';
import type { ConfrontCommand, ConfrontEmitter } from './confront.js';
import { recordHealthState } from './consequences.js';
import { recordSceneResult } from './jobs.js';
import { stepName } from './rules.js';
import { guarded, registerSceneStep } from './triggers.js';

/** Payload do `npc.confront` a partir do comando da regra (§7.1). */
export function confrontPayload(cmd: ConfrontCommand): CommandPayload<'npc.confront'> {
  if (!(CONFRONT_STEPS as readonly string[]).includes(cmd.step)) {
    // D4 e D5 (arma) são de fatias posteriores: a regra não chega lá sem arma (allowedStep).
    throw new Error(`npc.confront: degrau ${cmd.step} fora da capacidade confront`);
  }
  return {
    citizen_id: cmd.npcId,
    task_id: cmd.taskId,
    scene_id: cmd.sceneId,
    target: { citizenid: cmd.targetCitizenid },
    step: cmd.step as (typeof CONFRONT_STEPS)[number],
    weapon: cmd.weapon,
    ...(cmd.bark ? { bark: { text: cmd.bark.text, speech: cmd.bark.speech } } : {}),
    stop_hp: cmd.stopHp,
    max_distance_m: cmd.maxDistanceM,
    timeout_s: cmd.timeoutS,
  };
}

/**
 * Emissor real: um `npc.confront` por degrau, idempotente pela chave `agr:<cena>:step:<n>`, na
 * transação do job. Sem `task_id` no comando: a tarefa CONFRONT não reage ao resultado (quem reage
 * é `onConfrontResult`), e o motor de tarefas segue só com os tipos dele.
 */
export function bridgeConfrontEmitter(): ConfrontEmitter {
  return {
    async confront(client: PoolClient, cmd: ConfrontCommand, idempotencyKey: string): Promise<void> {
      await enqueueCommand(client, { type: 'npc.confront', payload: confrontPayload(cmd), causedBy: `agr:${cmd.sceneId}`, idempotencyKey });
    },
  };
}

/** Desfecho da cena quando a ponte não executou o degrau (`failed`/`rejected`). */
export function failureOutcome(detail: string | null): ConfrontOutcome | 'bridge_failed' {
  if (detail === 'ped_dead') return 'npc_hurt';
  if (detail === 'too_far' || detail === 'target_not_found') return 'target_left';
  return 'bridge_failed';
}

interface SceneLock {
  id: string;
  npc_citizen_id: string;
  target_ref: string;
  status: string;
  step: number;
  hits_dealt: number;
  hits_taken: number;
  first_hit_by: 'npc' | 'target' | null;
}

export interface ConfrontBridgeDeps {
  cfg: AggressionConfig;
  /** Hora virtual atual (o gatilho `scene_step` grava nela). */
  virtualNow: (client: PoolClient) => Promise<Date>;
}

/**
 * Resultado do `npc.confront` (na transação do resultado; só a cena é travada, como o
 * `recordSceneResult`). Degrau antigo, cena fora de `active` e `superseded` (o degrau seguinte já
 * saiu) não mudam nada. Os golpes somam entre degraus; o `first_hit_by` é o primeiro visto.
 *  - `ok` terminal (desfecho diferente de `done`, ou o `brawl`): `recordSceneResult` com os totais.
 *  - `ok` `done` antes do `brawl`: soma os golpes e grava o gatilho `scene_step` (P = 30 se o jogador
 *    bateu no NPC), que a avaliação seguinte usa para subir, segurar ou encerrar.
 *  - `failed`/`rejected`: a cena fecha (`ped_dead` → `npc_hurt`; `too_far` e `target_not_found` →
 *    `target_left`; o resto → `bridge_failed`).
 */
export async function onConfrontResult(ctx: CommandResultContext, deps: ConfrontBridgeDeps): Promise<void> {
  if (ctx.reconciliation) return; // a cena já fechou pelo final do motor (teto de execução)
  const parsed = commandPayloadSchemas['npc.confront'].safeParse(ctx.command.payload);
  if (!parsed.success) return;
  const { scene_id: sceneId, step } = parsed.data;
  const { status, detail, data } = ctx.result;
  if (status === 'failed' && detail === 'superseded') return;
  const { client } = ctx;
  const scene = (
    await client.query<SceneLock>(
      `SELECT id, npc_citizen_id, target_ref, status, step, hits_dealt, hits_taken, first_hit_by FROM aggression_scenes WHERE id = $1 FOR UPDATE`,
      [sceneId],
    )
  ).rows[0];
  if (!scene || scene.status !== 'active' || stepName(scene.step) !== step) return;
  const realAt = new Date(deps.cfg.realNowMs());

  if (status !== 'ok') {
    const outcome = failureOutcome(detail);
    if (outcome !== 'bridge_failed') {
      await recordSceneResult(client, { sceneId, outcome, hitsDealt: scene.hits_dealt, hitsTaken: scene.hits_taken, firstHitBy: scene.first_hit_by, realAt });
    } else {
      await client.query(`UPDATE aggression_scenes SET status = 'closing', outcome = 'bridge_failed', result_real = $2 WHERE id = $1 AND status = 'active'`, [sceneId, realAt]);
      await client.query(`UPDATE activity_jobs SET not_before = now() WHERE citizen_id = $1 AND kind = 'agr_close' AND status = 'pending'`, [scene.npc_citizen_id]);
    }
    ctx.log.info({ scene_id: sceneId, outcome, detail }, 'agressão: degrau não executado pela ponte; cena em fechamento');
    return;
  }

  const d = commandResultDataSchemas['npc.confront'].safeParse(data ?? {});
  if (!d.success) {
    // O efeito já aconteceu no jogo; sem os números não há como julgar: fecha sem contato.
    await recordSceneResult(client, { sceneId, outcome: 'done', hitsDealt: scene.hits_dealt, hitsTaken: scene.hits_taken, firstHitBy: scene.first_hit_by, realAt });
    ctx.log.warn({ scene_id: sceneId }, 'agressão: resultado do npc.confront sem os dados do contrato; cena em fechamento');
    return;
  }
  const r = d.data;
  const hitsDealt = scene.hits_dealt + r.hits_dealt;
  const hitsTaken = scene.hits_taken + r.hits_taken;
  const firstHitBy = scene.first_hit_by ?? r.first_hit_by ?? null;
  if (r.outcome !== 'done' || step === 'brawl') {
    await recordSceneResult(client, { sceneId, outcome: r.outcome, hitsDealt, hitsTaken, firstHitBy, realAt });
    return;
  }
  await client.query(`UPDATE aggression_scenes SET hits_dealt = $2, hits_taken = $3, first_hit_by = $4 WHERE id = $1`, [sceneId, hitsDealt, hitsTaken, firstHitBy]);
  // O golpe do jogador no NPC neste degrau entra pelo gatilho (§4.2: P = 30 com `hits_taken` > 0).
  await registerSceneStep(client, deps.cfg, {
    npcId: scene.npc_citizen_id,
    targetRef: scene.target_ref,
    sceneId,
    resultEventId: `cmd:${ctx.command.id}`,
    hitsTaken: r.hits_taken,
    virtualTime: await deps.virtualNow(client),
  });
}

/** Entrada do `recordHealthState` a partir do evento da ponte. */
export function healthStateInput(event: StoredEvent<'player.health_state'>, realAt: Date, virtualAt: Date) {
  const p: EventPayload<'player.health_state'> = event.payload;
  return {
    citizenid: p.citizenid,
    state: p.state,
    seq: p.transition_seq,
    attackerCitizenId: p.attacker_citizen_id ?? null,
    coords: p.coords,
    at: virtualAt,
    realAt,
    ...(p.fee_source ? { feeSource: p.fee_source } : {}),
    causedBy: `event:${event.id}`,
  };
}

/**
 * Liga a capacidade `confront` no motor: o resultado do `npc.confront` e o `player.health_state`.
 * O `npc.combat` e o `npc.perceived` só ficam em `world_events` (o fechamento lê as testemunhas de lá).
 * Só ao vivo (sem replay): os efeitos são da agressão, não estado recalculável.
 */
export function registerConfrontBridge(
  opts: { outbox: Pick<CommandOutbox, 'onResult'>; events: EventHandlerRegistry; logger: Pick<Logger, 'warn'> },
  deps: ConfrontBridgeDeps,
): void {
  opts.outbox.onResult('npc.confront', 'agr.confront', (ctx) => onConfrontResult(ctx, deps));
  opts.events.on('player.health_state', 'agr.health', async (event, ctx) => {
    if (!deps.cfg.enabled) return; // o recordHealthState não confere o portão (ADR 0013 §12.2)
    const realAt = new Date(deps.cfg.realNowMs());
    const vt = event.virtual_time ?? (await deps.virtualNow(ctx.client));
    await guarded(ctx.client, opts.logger, () => recordHealthState(ctx.client, healthStateInput(event, realAt, vt)));
  });
}
