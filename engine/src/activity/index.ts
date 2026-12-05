import type { Logger } from 'pino';
import type { TickRegistry } from '../clock/scheduler.js';
import type { Pool, PoolClient } from '../db.js';
import type { AiBudget } from '../domain/agent/budget/AiBudget.js';
import type { EventHandlerRegistry, StoredEvent } from '../events/registry.js';
import { maybeEncounter, guarded, registerTrigger } from '../domain/aggression/triggers.js';
import { blockLateEscort, cancelStrikeTasks, contractStrikeOf } from '../domain/politics/attack.js';
import { playersNear } from '../domain/aggression/context.js';
import { readPair } from '../domain/relations/repository.js';
import type { ActivityConfig } from './config.js';
import type { AgrRuntime } from './jobs.js';
import type { Planner } from './plan.js';
import { promoteToC, touchSignal, type PromoteResult } from './store.js';
import { registerActivityTicks } from './ticks.js';
import { ActivityWorker, type VirtualNow } from './worker.js';

export * from './config.js';
export * from './jobs.js';
export * from './plan.js';
export * from './relevance.js';
export * from './store.js';
export * from './ticks.js';
export * from './worker.js';

/**
 * Camadas de atividade A/B/C (ADR 0007, F3-07). `registerActivity` liga:
 * - os handlers de tick que só enfileiram (ticks.ts);
 * - a subida imediata para C por evento (`activity.promote`, replay: false);
 * - o worker com lease (worker.ts), que o runtime inicia e para.
 */

export interface ActivityMetrics {
  /** NPC entrou em C acima de LW_ACTIVITY_C_MAX porque todos em C estavam materializados. */
  cOverCap: number;
}

export interface ActivityDeps {
  pool: Pool;
  clock: VirtualNow;
  cfg: ActivityConfig;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  budget?: AiBudget;
  llmPlanner?: Planner;
  /** Ligações da agressão (ADR 0013): motor de tarefas e emissor do `npc.confront` (AGR-03). */
  agr?: AgrRuntime;
}

async function npcByNumber(client: PoolClient, number: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND phone_number = $1`, [number]);
  return rows[0]?.id ?? null;
}

/** NPC da mensagem: pelo UUID (conversa presencial sem número) ou pelo número. */
async function npcOfMessage(client: PoolClient, p: { to_citizen_id?: string | undefined; to_number?: string | undefined }): Promise<string | null> {
  if (p.to_citizen_id) {
    const { rows } = await client.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND id = $1`, [p.to_citizen_id]);
    return rows[0]?.id ?? null;
  }
  return p.to_number ? npcByNumber(client, p.to_number) : null;
}

const at = (e: StoredEvent, fallback: VirtualNow) => e.virtual_time ?? fallback.now();

export class ActivityService {
  readonly worker: ActivityWorker;
  readonly metrics: ActivityMetrics = { cOverCap: 0 };

  constructor(private readonly deps: ActivityDeps) {
    this.worker = new ActivityWorker({
      pool: deps.pool,
      clock: deps.clock,
      cfg: deps.cfg,
      logger: deps.logger,
      ...(deps.budget ? { budget: deps.budget } : {}),
      ...(deps.llmPlanner ? { llmPlanner: deps.llmPlanner } : {}),
      ...(deps.agr ? { agr: deps.agr } : {}),
    });
  }

  private record(r: PromoteResult, citizenId: string, cause: string): void {
    if (r.overCap) {
      this.metrics.cOverCap++;
      this.deps.logger.warn({ citizen_id: citizenId, caused_by: cause, alert: 'activity_c_over_cap' }, 'camadas: C acima do limite (todos materializados)');
    }
  }

  /**
   * Registra ticks e eventos. A promoção por evento trava cidadão → trava de C → linha de camada
   * (ordem das camadas, store.ts), a mesma do gatilho de posição e do motor de tarefas.
   */
  register(ticks: TickRegistry, events: EventHandlerRegistry): void {
    registerActivityTicks(ticks, this.deps.cfg);
    const cfg = this.deps.cfg;
    const promoteByNumber = async (e: StoredEvent, client: PoolClient, toNumber: string) => {
      await promote(e, client, await npcByNumber(client, toNumber));
    };
    const promote = async (e: StoredEvent, client: PoolClient, npc: string | null) => {
      if (!npc) return;
      const cause = `event:${e.id}`;
      this.record(await promoteToC(client, npc, cause, at(e, this.deps.clock), cfg), npc, cause);
    };
    // Todos com replay: false (padrão): camada é estado derivado, recalculável pelo job (§6.2).
    events.on('phone.message.inbound', 'activity.promote', async (e, ctx) => {
      await promote(e, ctx.client, await npcOfMessage(ctx.client, e.payload));
    });
    events.on('phone.call.inbound', 'activity.promote', async (e, ctx) => {
      await promoteByNumber(e, ctx.client, e.payload.to_number);
    });
    events.on('npc.entity.state', 'activity.promote', async (e, ctx) => {
      const p = e.payload;
      const vt = at(e, this.deps.clock);
      if (p.state === 'materialized') {
        const cause = `event:${e.id}`;
        this.record(await promoteToC(ctx.client, p.citizen_id, cause, vt, cfg), p.citizen_id, cause);
        // Gatilho `encounter` da agressão (ADR 0013 §4.2): o NPC chega perto de quem ele odeia.
        if (cfg.agr.enabled) await this.encounter(ctx.client, e.id, p.citizen_id, p.coords, vt);
        await this.contract(ctx.client, p.citizen_id, vt);
      } else if (p.state === 'dematerialized') {
        // Não rebaixa na hora: a relevância (com histerese) decide (§4.2).
        await ctx.client.query(
          `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
           SELECT 'r:' || $1::text || ':event:' || $2::text, $1::uuid, 'relevance', $3, $4
            WHERE EXISTS (SELECT 1 FROM citizen_activity WHERE citizen_id = $1::uuid)
           ON CONFLICT DO NOTHING`,
          [p.citizen_id, e.id, vt, `event:${e.id}`],
        );
        await touchSignal(ctx.client, p.citizen_id, vt);
      } else {
        await touchSignal(ctx.client, p.citizen_id, vt);
        // O executor contratado se aproximando a pé (cada sinal com posição confere a distância).
        if (p.state !== 'left_relevance' && p.state !== 'ped_dead') await this.contract(ctx.client, p.citizen_id, vt);
      }
    });
  }

  /**
   * Gatilho `contract` (ADR 0015 §6.3, DIR-05): o NPC é o executor de uma conspiração `contracted`, com
   * uma perna da tentativa mais recente aberta, e chegou perto do governador. O `registerTrigger`
   * confere a distância (LW_AGR_TRIGGER_RADIUS_M) e enfileira o agr_eval; a cena é a do ADR 0013, sem
   * regra nova. Um gatilho por tentativa (o evento é `dir:<ato>:strike:<n>`). Antes dele (revisão do
   * #136): com a chave do atentado desligada (LW_DIR_ENABLED, LW_DIR_ATTACK_ENABLED, LW_AGR_ENABLED ou a
   * capacidade `confront`), o executor para de andar (B3); com a comitiva viva, desiste da tentativa
   * (B2). Falha nunca derruba o evento.
   */
  private async contract(client: PoolClient, npcId: string, vt: Date): Promise<void> {
    const agr = this.deps.cfg.agr;
    await guarded(client, this.deps.logger, async () => {
      const strike = await contractStrikeOf(client, npcId);
      if (!strike) return;
      const tasks = this.deps.agr?.tasks;
      if (!agr.enabled || !agr.bridgeConfront || !agr.contractEnabled) {
        const cancelled = await cancelStrikeTasks(client, { tasks, actId: strike.actId, causedBy: `dir:${strike.actId}:strike:${strike.n}:disabled` });
        this.deps.logger.info({ act_id: strike.actId, n: strike.n, citizen_id: npcId, cancelled }, 'diretor: atentado desligado; a aproximação parou');
        return;
      }
      if (await blockLateEscort(client, { strike, npcId, tasks, at: vt })) {
        this.deps.logger.info({ act_id: strike.actId, n: strike.n, citizen_id: npcId }, 'diretor: comitiva viva na chegada do executor; tentativa bloqueada');
        return;
      }
      const q = (await client.query<{ q: string | null }>(`SELECT qbox_citizenid AS q FROM citizens WHERE id = $1::uuid`, [strike.targetRef.slice('citizen:'.length)])).rows[0]?.q;
      if (!q) return;
      await registerTrigger(client, agr, {
        npcId,
        targetRef: `player:${q}`,
        kind: 'contract',
        eventId: `dir:${strike.actId}:strike:${strike.n}`,
        p: agr.contractP,
        virtualTime: vt,
        causedBy: `dir:${strike.actId}`,
      });
    });
  }

  /** NPC materializado com raiva furiosa ou rancor amargo de um jogador a até o raio de gatilho. */
  private async encounter(client: PoolClient, eventId: string, npcId: string, coords: { x: number; y: number; z: number }, vt: Date): Promise<void> {
    const agr = this.deps.cfg.agr;
    await guarded(client, this.deps.logger, async () => {
      const players = await playersNear(client, coords, agr.triggerRadiusM, this.deps.cfg.presence.timeoutMs);
      if (players.length === 0) return;
      await maybeEncounter(client, agr, {
        npcId,
        playerCitizenids: players,
        eventId,
        virtualTime: vt,
        causedBy: `event:${eventId}`,
        axes: async (playerId) => {
          const pair = await readPair(client, agr.rel, npcId, playerId, vt);
          return { anger: pair.axes.anger / 1000, grudge: pair.axes.grudge / 1000 };
        },
      });
    });
  }

  start(): void {
    this.worker.start();
  }

  stop(): Promise<void> {
    return this.worker.stop();
  }
}
