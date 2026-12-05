// TaskEngine (ADR 0004 §7): aplica a máquina de estados pura (stateMachine.ts) sobre o banco.
//
// - Todo efeito acontece na transação do sinal (evento, resultado de comando ou tick), com
//   `client` do chamador. Comandos à ponte são gravados no FIM (lock de seq retido o mínimo),
//   com idempotency_key determinística 'task:<id>:<causa>:<tipo>[:variante]' e task_id.
// - Idempotência de sinal: se já existe transição (task_id, caused_by), o sinal é ignorado.
//   Um sinal pode gerar vários passos (step 1..n com o mesmo caused_by).
// - Sinal inválido para o estado atual é ignorado e registrado (world_events
//   task.signal_ignored); nunca lança e nunca ressuscita tarefa terminal.
// - Hora virtual por clock.peek(client) (sem lock); no fim, clock.stamp ANTES dos comandos
//   (ordem de locks única do motor: world_clock → advisory do seq).
import type { Logger } from 'pino';
import { vehicleConditionSchema, type EventPayload } from '../bridge/contract.js';
import type { VirtualClock } from '../clock/clock.js';
import type { TickRegistry } from '../clock/scheduler.js';
import { enqueueCommand, logEnqueued, type CommandOutbox, type CommandResultContext, type EnqueueInput } from '../commands/outbox.js';
import type { PoolClient } from '../db.js';
import { notifyText } from '../domain/agent/index.js';
import {
  advanceTransitTx,
  CitizenInvariantError,
  coordsSchema,
  endpointXyz,
  getCitizen,
  moveCitizenTx,
  type MoveCitizenInput,
  positionXyzAt,
  syncFromPhysicalTx,
  transitProgress,
  type LogicalPosition,
  type Xyz,
} from '../domain/citizens/index.js';
import { writeMemory } from '../domain/memory/index.js';
import { usableCarHere } from '../domain/routine/handler.js';
import { distanceM, DEFAULT_TRAVEL, travelSeconds, type TravelParams } from '../domain/routine/plan.js';
import type { NotifyTopic, PlannedTask, ResolvedContact, ResolvedLocation } from '../domain/agent/index.js';
import type { EventHandlerRegistry } from '../events/registry.js';
import {
  DENSITY_DEFERRED_CODE,
  DensityWatch,
  distanceTo,
  OCCUPYING_PHYSICAL,
  PhysicalDensity,
  type DeferredMarker,
  type PhysicalPriority,
} from './density.js';
import { nearestAnchor, pushAnchor } from './anchor.js';
import { noticeText } from './notices.js';
import {
  TERMINAL,
  transition,
  type CommandResultSignal,
  type Effect,
  type PhysicalState,
  type Signal,
  type TaskStatus,
  type TaskType,
} from './stateMachine.js';

const TERMINAL_SQL = `('completed', 'failed', 'cancelled')`;
/** Raio de chegada do DRIVE_TO a pé (m): quem anda chega perto, não para a uma vaga de distância. */
export const WALK_ARRIVE_RADIUS_M = 3;

export interface TaskEngineConfig {
  /** LW_TASK_MAX_ATTEMPTS */
  maxAttempts: number;
  /** LW_WAIT_PLAYER_S: espera do jogador no embarque. */
  waitPlayerS: number;
  /** Raio de chegada do npc.drive_to (m). */
  arriveRadiusM: number;
  /** Modelo de ped quando citizens.traits.ped_model não existe. */
  defaultPedModel: string;
  /**
   * LW_MATERIALIZE_RADIUS_M: o PICKUP fora de cena só materializa quando a posição lógica
   * (interpolada) do NPC está a esta distância do jogador.
   */
  materializeRadiusM: number;
  /**
   * Faixa da âncora de materialização em relação ao jogador (m): a ponte exige >= lw_npc_min_spawn_m
   * (120) e <= lw_npc_max_spawn_m (350). Com pressa o mínimo é `materializeRushMinDistanceM`.
   */
  materializeMinDistanceM: number;
  materializeMaxDistanceM: number;
  materializeRushMinDistanceM: number;
  /**
   * Antecedência (s virtuais de carro) com que o PICKUP materializa ANTES de entrar no raio: o tick
   * rápido (60 s) deixaria o carro pular o raio e o NPC só apareceria minutos depois. Com pressa, o dobro.
   */
  materializeLeadS: number;
  /** Entidade que ficou no mundo (dematerialize sem ok): espera (s reais) e tentativas do reenvio (bug 14). */
  orphanRetryAfterS: number;
  orphanMaxRetries: number;
  /** O pickup ao vivo segue o jogador: reaponta a viagem abstrata se ele andou mais que isto (m). */
  pickupRetargetM: number;
  /** Depois de perder a entidade (left_relevance, ponte reiniciada): raio × este fator (histerese). */
  rematerializeHysteresis: number;
  /**
   * Intervalo mínimo entre perder a entidade e a próxima materialização: vale em tempo REAL e
   * em tempo virtual (os dois precisam passar), para não virar 2 s com escala 60.
   */
  rematerializeMinIntervalS: number;
  /** Relógio real (ms) para a histerese; injetável nos testes. */
  realNowMs: () => number;
  /**
   * Depois de um `rejected capacity` da ponte (teto global dela), espera ao menos isto (s reais)
   * antes de pedir de novo: o pedido fica adiado (region_density_cap) sem gastar tentativa.
   */
  bridgeCapacityRetryS: number;
  /** Grava a posição interpolada só se andou ≥ isto (m) ou a cada `travelWriteEveryS` virtuais. */
  travelWriteMinM: number;
  travelWriteEveryS: number;
  /** LW_PLAYER_POSITION_TTL_S: player.position mais velho que isto (s reais) não conta. */
  playerPositionTtlS: number;
  /** Folga do salto aceitável vindo da ponte: distância ≤ carro × tempo × fator + margem. */
  jumpSpeedFactor: number;
  jumpMarginM: number;
  /** Velocidades e fator de rota da viagem abstrata (mesmo cálculo da rotina, C4). */
  travel: TravelParams;
}

export const DEFAULT_TASK_ENGINE_CONFIG: TaskEngineConfig = {
  maxAttempts: 3,
  waitPlayerS: 300,
  arriveRadiusM: 15,
  defaultPedModel: 'a_m_y_business_01',
  materializeRadiusM: 300,
  materializeMinDistanceM: 150,
  materializeMaxDistanceM: 330,
  materializeRushMinDistanceM: 130,
  materializeLeadS: 90,
  pickupRetargetM: 100,
  orphanRetryAfterS: 45,
  orphanMaxRetries: 3,
  rematerializeHysteresis: 0.7,
  rematerializeMinIntervalS: 120,
  realNowMs: () => Date.now(),
  bridgeCapacityRetryS: 15,
  travelWriteMinM: 25,
  travelWriteEveryS: 300,
  playerPositionTtlS: 30,
  jumpSpeedFactor: 1.5,
  jumpMarginM: 250,
  travel: DEFAULT_TRAVEL,
};

/** Condição de início gravada em tasks.start_condition (índices do plano já viraram ids). */
export type StoredStartCondition =
  | { type: 'after_task'; task_id: string; state: 'en_route' | 'arrived' | 'completed' }
  | { type: 'eta_below'; task_id: string; minutes: number }
  | { type: 'at_virtual_time'; at: string };

export interface TaskParams {
  requester_citizen_id: string;
  requester_label?: string;
  pickup?: ResolvedLocation;
  destination?: ResolvedLocation;
  contact?: ResolvedContact;
  topic?: NotifyTopic;
  eta_minutes?: number;
  physical?: PhysicalState;
  /**
   * idempotency_key do comando físico CORRENTE da tarefa. Resultado de comando físico que não
   * seja o corrente (ex.: o drive_to substituído pelo retry, que a ponte encerra com
   * failed/superseded) é ignorado.
   */
  current_cmd?: string;
  /** Retry físico em curso (dematerialize → materialize → drive_to). */
  retrying?: boolean;
  /** Condição do carro devolvida pelo último dematerialize ok (o retry não recria o carro inteiro). */
  vehicle_condition?: { fuel_pct?: number; engine_health?: number; body_health?: number };
  /** Último npc.materialize: âncora e hora virtual (base do limite de salto ao desmaterializar). */
  materialize_anchor?: Xyz;
  materialized_at_virtual?: string;
  /** A entidade chegou a existir no mundo (materialize ok / estado materialized) nesta tarefa. */
  ever_materialized?: boolean;
  /** Depois de perder a entidade: não rematerializa antes disto (virtual e real, ms) e exige histerese. */
  rematerialize_not_before?: string;
  rematerialize_not_before_real_ms?: number;
  /** Apressar (urgência alta): materializa mais perto/cedo e dirige no estilo 'rush'. */
  rush?: boolean;
  /** DRIVE_TO com o passageiro a bordo: herdou a entidade materializada desta tarefa (bug 13). */
  inherit_entity_from_task_id?: string;
  /** "Cheguei, cadê você?" já enviado (uma vez por tarefa). */
  waiting_notice_sent?: boolean;
  /** Região física (F3-08) do último npc.materialize, herdada pelos sucessores: conta no teto. */
  physical_region?: string;
  /** Pedido de materializar adiado pelo teto da região (F3-08, código region_density_cap). */
  materialize_deferred?: DeferredMarker;
  /**
   * npc.dematerialize sem ok numa tarefa já encerrada (passenger_aboard, when_hidden com jogador
   * perto): a entidade pode continuar no mundo. A presença da rotina (guards.ts) segue
   * `materialized` até chegar um `dematerialized` (revisão do #61, B1).
   */
  dematerialize_failed?: { detail: string | null; at: string };
  /** DRIVE_TO a pé: o ped sem carro anda (`on_foot` no npc.drive_to, extensão `confront` da ponte). */
  on_foot?: boolean;
  /**
   * DRIVE_TO atrás do solicitante jogador: o npc.drive_to leva `target_citizenid` (a ponte segue a
   * posição viva dele) e o destino sai da posição fresca mais recente na hora do envio.
   */
  follow_requester?: boolean;
  /** DRIVE_TO que conclui ao chegar, sem aviso nem desembarque (a entidade segue na perna seguinte). */
  complete_on_arrival?: boolean;
  /**
   * Tentativa do executor do atentado (ADR 0015 §6.3, DIR-05). O governador é o solicitante só pelo
   * escopo da ponte: nenhum aviso da tarefa (o SMS do efeito `notice`) vai para ele.
   */
  dir_strike?: { act_id: string; n: number; intermediary: string; leg: 'wait' | 'approach' };
}

interface TaskRow {
  id: string;
  type: TaskType;
  status: TaskStatus;
  attempts: number;
  params: TaskParams;
  assignee_citizen_id: string;
  requester_citizen_id: string | null;
  depends_on_task_id: string | null;
  eta_virtual: Date | null;
}

export interface SignalOutcome {
  task_id: string;
  applied: boolean;
  /** Estados por que passou (vazio se só efeitos ou ignorado). */
  steps: TaskStatus[];
  ignored?: string;
}

/**
 * Unidade de trabalho de um sinal: acumula comandos e grava no fim. Com `sink` (dentro de um
 * handler de resultado), entrega os comandos ao outbox, que os grava depois de todos os handlers.
 */
class Unit {
  readonly commands: EnqueueInput[] = [];
  constructor(
    readonly client: PoolClient,
    readonly vt: Date,
    readonly sink?: (c: EnqueueInput) => void,
  ) {}
}

const TASK_COLUMNS = `id, type, status, attempts, params, assignee_citizen_id, requester_citizen_id, depends_on_task_id, eta_virtual`;

export interface InsertPlanInput {
  npc_citizen_id: string;
  requester_citizen_id: string;
  requester_label: string;
  decision_id: string | null;
  /** Causa das tarefas: 'event:<inbound_event_id>'. */
  caused_by: string;
  /** Causa das transições iniciais: 'decision:<id>'. */
  transition_caused_by: string;
  plan: PlannedTask[];
}

export class TaskEngine {
  private readonly cfg: TaskEngineConfig;
  /** Teto de NPCs físicos por região (F3-08). */
  readonly density: PhysicalDensity;
  /** Vigia do teto (tick rápido): ocupação por região e alerta de teto cheio. */
  readonly densityWatch: DensityWatch;
  /**
   * Donos de task_id que não são tarefas (ex.: os carros da escolta do governador, F5-18, que usam
   * o id do membro da comitiva): o npc.entity.state deles não vira task.signal_ignored.
   */
  private readonly signalOwners: Array<(client: PoolClient, taskId: string) => Promise<boolean>> = [];
  /**
   * Prontidão (Task F, domain/government/standby.ts): a busca do governador pelo motorista dele, com o
   * embarque a até o raio devolvido da posição fresca do governador, materializa logo depois do aceite
   * (sem o raio da viagem abstrata), no ponto mais perto da faixa escondida. Cada verificação devolve
   * o raio (m) quando há vínculo, ou null.
   */
  private readonly standbyChecks: Array<(client: PoolClient, task: Pick<TaskRow, 'type' | 'assignee_citizen_id' | 'requester_citizen_id'>) => Promise<number | null>> = [];

  constructor(
    private readonly deps: {
      clock: VirtualClock;
      logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
      /** Teto por região (F3-08). Padrão: LW_PHYS_MAX_PER_REGION = 15, sem extensão de ambientação. */
      density?: PhysicalDensity;
    },
    cfg: Partial<TaskEngineConfig> = {},
  ) {
    this.cfg = { ...DEFAULT_TASK_ENGINE_CONFIG, ...cfg };
    this.density = deps.density ?? new PhysicalDensity();
    this.densityWatch = new DensityWatch(this.density, () => this.cfg.realNowMs());
  }

  // -------------------------------------------------------------------------
  // Ligação com eventos, resultados de comando e ticks
  // -------------------------------------------------------------------------

  register(opts: { events: EventHandlerRegistry; outbox: CommandOutbox; ticks: TickRegistry }): void {
    opts.events.on('npc.entity.state', 'tasks', async (event, ctx) => {
      await this.onEntityState(ctx.client, event.id, event.payload);
    });
    opts.events.on('player.dropped', 'tasks', async (event, ctx) => {
      await this.onPlayerDropped(ctx.client, event.id, event.payload.citizenid);
    });
    for (const type of ['npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize', 'phone.send_message'] as const) {
      opts.outbox.onResult(type, 'tasks', (ctx) => this.onCommandResult(ctx));
    }
    opts.ticks.register('fast', 'tasks:travel', async (ctx) => {
      await this.advanceTravel(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
    opts.ticks.register('fast', 'tasks:start_conditions', async (ctx) => {
      await this.evaluateStartConditions(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
    opts.ticks.register('fast', 'tasks:density_retry', async (ctx) => {
      await this.retryDeferred(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
    opts.ticks.register('fast', 'tasks:orphan_entities', async (ctx) => {
      await this.retryOrphanDematerialize(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
    opts.ticks.register('fast', 'tasks:density_watch', async (ctx) => {
      await this.densityWatch.run(ctx.client, ctx.causedBy);
    });
    opts.ticks.register('slow', 'tasks:watchdog', async (ctx) => {
      await this.runWatchdog(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
  }

  /** Registra um dono de task_id fora de `tasks` (ver signalOwners). */
  registerSignalOwner(owner: (client: PoolClient, taskId: string) => Promise<boolean>): void {
    this.signalOwners.push(owner);
  }

  registerStandby(check: (client: PoolClient, task: Pick<TaskRow, 'type' | 'assignee_citizen_id' | 'requester_citizen_id'>) => Promise<number | null>): void {
    this.standbyChecks.push(check);
  }

  /**
   * Busca de prontidão AGORA: vínculo (motorista do governador em exercício) e o embarque a até o raio
   * da posição fresca do solicitante (a mesma condição do Validator). Embarque longe dele, ou sem
   * posição fresca: fluxo de sempre. `player` já lido evita reler a posição.
   */
  private async isStandby(client: PoolClient, task: TaskRow, player?: Xyz | null): Promise<boolean> {
    if (task.type !== 'PICKUP_PLAYER' || this.standbyChecks.length === 0) return false;
    const target = this.target(task.params);
    if (!target) return false;
    const at = player === undefined ? await this.requesterXyz(client, task) : player;
    if (!at) return false;
    for (const check of this.standbyChecks) {
      const nearM = await check(client, task);
      if (nearM !== null && distanceM(target.coords, at) <= nearM) return true;
    }
    return false;
  }

  /** Prontidão: o ETA nunca passa do prometido no aceite (LEAST com o gravado). */
  private async setEta(u: Unit, task: TaskRow, eta: Date, standby: boolean): Promise<void> {
    await u.client.query(
      standby ? 'UPDATE tasks SET eta_virtual = LEAST(eta_virtual, $2) WHERE id = $1' : 'UPDATE tasks SET eta_virtual = $2 WHERE id = $1',
      [task.id, eta],
    );
  }

  async onEntityState(client: PoolClient, eventId: string, p: EventPayload<'npc.entity.state'>): Promise<SignalOutcome | null> {
    const { rows } = await client.query<{ assignee_citizen_id: string }>(
      'SELECT assignee_citizen_id FROM tasks WHERE id = $1',
      [p.task_id],
    );
    if (!rows[0]) {
      for (const owns of this.signalOwners) if (await owns(client, p.task_id)) return null;
    }
    if (!rows[0] || rows[0].assignee_citizen_id !== p.citizen_id) {
      await this.recordEvent(client, await this.deps.clock.peek(client), 'task.signal_ignored', `event:${eventId}`, {
        task_id: p.task_id,
        reason: rows[0] ? 'citizen_mismatch' : 'unknown_task',
        signal: p.state,
      });
      return null;
    }
    return this.signal(client, p.task_id, { kind: 'entity', state: p.state, detail: p.detail, coords: p.coords }, `event:${eventId}`);
  }

  async onPlayerDropped(client: PoolClient, eventId: string, citizenid: string): Promise<SignalOutcome[]> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT t.id FROM tasks t JOIN citizens c ON c.id = t.requester_citizen_id
        WHERE c.qbox_citizenid = $1 AND t.is_movement AND t.status IN ('en_route', 'arrived', 'in_progress')
        ORDER BY t.created_at`,
      [citizenid],
    );
    const out: SignalOutcome[] = [];
    for (const r of rows) out.push(await this.signal(client, r.id, { kind: 'requester_dropped' }, `event:${eventId}`));
    return out;
  }

  async onCommandResult(ctx: CommandResultContext): Promise<void> {
    if (ctx.reconciliation) {
      ctx.log.warn({ result: ctx.result }, 'tarefas: resultado tardio após final incerto; tarefa não muda');
      return;
    }
    const { rows } = await ctx.client.query<{ task_id: string | null; idempotency_key: string | null }>(
      'SELECT task_id, idempotency_key FROM bridge_commands WHERE id = $1',
      [ctx.command.id],
    );
    const taskId = rows[0]?.task_id;
    if (!taskId) return;
    const physicalCmd = ctx.command.type.startsWith('npc.');
    if (physicalCmd) {
      // Só o resultado do comando físico CORRENTE da tarefa conta; os antigos são ignorados.
      const cur = await ctx.client.query<{ current: string | null }>(`SELECT params->>'current_cmd' AS current FROM tasks WHERE id = $1`, [
        taskId,
      ]);
      if (cur.rows[0]?.current !== rows[0]?.idempotency_key) {
        await this.recordEvent(ctx.client, await this.deps.clock.peek(ctx.client), 'task.signal_ignored', `command:${ctx.command.id}`, {
          task_id: taskId,
          reason: 'stale_command',
          command_type: ctx.command.type,
          status: ctx.result.status,
          detail: ctx.result.detail,
        });
        await this.releaseQueued(
          ctx.client,
          (ctx.command.payload as { citizen_id: string }).citizen_id,
          `command:${ctx.command.id}`,
          (c) => ctx.enqueueCommand(c),
        );
        return;
      }
    }
    // Condição do carro no dematerialize ok: o próximo materialize (retry) a repassa à ponte,
    // que aplica min(atual, pedido): o carro não volta com saúde cheia.
    if (ctx.command.type === 'npc.dematerialize' && ctx.result.status === 'ok') {
      // Onde a ponte apagou a entidade = posição lógica final (vence o destino planejado).
      // Exceção (#30): PICKUP ainda a caminho volta à viagem abstrata, e quem grava a posição
      // é o resume_travel (com o limite de plausibilidade) — sem gravar duas vezes.
      const at = coordsSchema.safeParse(ctx.result.data.coords);
      const back = await ctx.client.query(
        `SELECT 1 FROM tasks WHERE id = $1 AND type = 'PICKUP_PLAYER' AND status = 'en_route'`,
        [taskId],
      );
      if (at.success && !back.rowCount) {
        const citizenId = (ctx.command.payload as { citizen_id: string }).citizen_id;
        const vt = await this.deps.clock.peek(ctx.client);
        // Mesma checagem de salto implausível do #30 (âncora do materialize da tarefa).
        const tr = await ctx.client.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`, [taskId]);
        const point = tr.rows[0]
          ? await this.plausibleBridgePoint(new Unit(ctx.client, vt), tr.rows[0], at.data, `command:${ctx.command.id}`)
          : at.data;
        await this.recordEndPosition(ctx.client, citizenId, taskId, { xyz: point }, vt);
      } else if (!at.success) {
        await this.fallbackIfAborted(ctx.client, taskId, `command:${ctx.command.id}`);
      }
    } else if (ctx.command.type === 'npc.dematerialize') {
      // Dematerialize que não deu ok numa tarefa encerrada: a ponte não diz onde ficou.
      await this.fallbackIfAborted(ctx.client, taskId, `command:${ctx.command.id}`);
    }
    if (ctx.command.type === 'npc.dematerialize' && ctx.result.status === 'ok') {
      const vc = vehicleConditionSchema.safeParse(ctx.result.data.vehicle_condition);
      if (vc.success && Object.keys(vc.data).length > 0) {
        await ctx.client.query(`UPDATE tasks SET params = params || jsonb_build_object('vehicle_condition', $2::jsonb) WHERE id = $1`, [
          taskId,
          JSON.stringify(vc.data),
        ]);
      }
    }
    const signal: CommandResultSignal = {
      kind: 'command_result',
      command: ctx.command.type as CommandResultSignal['command'],
      status: ctx.result.status,
      detail: ctx.result.detail,
      data: ctx.result.data,
      ...(ctx.command.type === 'phone.send_message'
        ? { purpose: rows[0]?.idempotency_key?.endsWith(':notify') ? ('notify' as const) : ('notice' as const) }
        : {}),
    };
    // Comandos vão para o fim da transação do resultado (ctx.enqueueCommand): a trava de `seq`
    // não fica presa enquanto os handlers seguintes (ex.: a escolta) travam as linhas deles.
    const deferred: EnqueueInput[] = [];
    const sink = (c: EnqueueInput) => {
      deferred.push(c);
      ctx.enqueueCommand(c);
    };
    await this.signal(ctx.client, taskId, signal, `command:${ctx.command.id}`, sink);
    if (physicalCmd) {
      await this.releaseQueued(ctx.client, (ctx.command.payload as { citizen_id: string }).citizen_id, `command:${ctx.command.id}`, sink, deferred);
    }
  }

  // -------------------------------------------------------------------------
  // API de domínio
  // -------------------------------------------------------------------------

  /**
   * Grava as tarefas de um plano aceito pelo Validator (sem decidir nada): uma linha por
   * PlannedTask com cadeia, dependência e condição de início; a transição inicial
   * (null → accepted|pending, step 1); e então inicia as `accepted` (primeiro passo físico).
   * Tudo na transação do chamador (o DecisionCommitter).
   */
  async insertPlan(client: PoolClient, input: InsertPlanInput): Promise<string[]> {
    const vt = await this.deps.clock.peek(client);
    const chain = await client.query<{ id: string }>('SELECT gen_random_uuid() AS id');
    const chainId = chain.rows[0]!.id;
    const ids: string[] = [];
    const ordered = [...input.plan].sort((a, b) => a.seq - b.seq);
    for (const t of ordered) {
      let dependsOn: string | null = null;
      let cond: StoredStartCondition | null = null;
      const sc = t.start_condition;
      if (sc?.type === 'after_task') {
        dependsOn = ids[sc.seq] ?? null;
        cond = { type: 'after_task', task_id: dependsOn!, state: sc.state };
      } else if (sc?.type === 'after_existing_task') {
        dependsOn = sc.task_id;
        cond = { type: 'after_task', task_id: sc.task_id, state: sc.state };
      } else if (sc?.type === 'eta_below') {
        dependsOn = ids[sc.seq] ?? null;
        cond = { type: 'eta_below', task_id: dependsOn!, minutes: sc.minutes };
      } else if (sc?.type === 'at_virtual_time') {
        cond = { type: 'at_virtual_time', at: sc.at };
      }
      if (sc && sc.type !== 'at_virtual_time' && !dependsOn) {
        throw new Error(`plano inválido: condição de início sem predecessor (seq ${t.seq})`);
      }
      const params: TaskParams = {
        ...(t.params as unknown as TaskParams),
        requester_label: input.requester_label,
        physical: 'none',
        ...(t.eta_minutes !== undefined ? { eta_minutes: t.eta_minutes } : {}),
      };
      // Passageiro a bordo (bug 13): herda a entidade materializada da tarefa anterior; sem novo
      // materialize (a ponte recusaria com invalid_state). Fonte sem entidade: materializa normal.
      if (params.inherit_entity_from_task_id) {
        // O que vale é o estado físico MAIS RECENTE do NPC (como density.taskOccupants: abertas antes,
        // depois as encerradas por finished_at), não o params de uma tarefa encerrada que ninguém
        // atualiza: o carro vivo pode ter ficado em outra tarefa (ex.: dematerialize_failed).
        const srcTask = await client.query<{ params: TaskParams }>(
          `SELECT params FROM tasks
            WHERE assignee_citizen_id = $1 AND coalesce(params->>'physical', 'none') NOT IN ('none', 'queued')
              AND (status NOT IN ${TERMINAL_SQL} OR finished_at > now() - interval '24 hours')
            ORDER BY (status NOT IN ${TERMINAL_SQL}) DESC, finished_at DESC NULLS FIRST, created_at DESC, chain_seq DESC NULLS LAST, id
            LIMIT 1`,
          [input.npc_citizen_id],
        );
        const sp = srcTask.rows[0]?.params;
        if (sp && (sp.physical === 'materialized' || sp.physical === 'materialize_sent')) {
          params.physical = 'materialized';
          params.ever_materialized = true;
          if (sp.materialize_anchor) params.materialize_anchor = sp.materialize_anchor;
          if (sp.materialized_at_virtual) params.materialized_at_virtual = sp.materialized_at_virtual;
          if (sp.physical_region) params.physical_region = sp.physical_region;
          if (sp.vehicle_condition) params.vehicle_condition = sp.vehicle_condition;
        } else {
          delete params.inherit_entity_from_task_id;
        }
      }
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO tasks (type, is_movement, assignee_citizen_id, requester_citizen_id, params, status, caused_by,
                            virtual_created_at, decision_id, chain_id, chain_seq, depends_on_task_id, start_condition,
                            deadline_virtual)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id`,
        [
          t.type,
          t.is_movement,
          input.npc_citizen_id,
          input.requester_citizen_id,
          JSON.stringify(params),
          t.initial_status,
          input.caused_by,
          vt,
          input.decision_id,
          chainId,
          t.seq,
          dependsOn,
          cond ? JSON.stringify(cond) : null,
          t.deadline_virtual,
        ],
      );
      const id = rows[0]!.id;
      ids[t.seq] = id;
      await client.query(
        `INSERT INTO task_transitions (task_id, step, from_status, to_status, caused_by, virtual_time)
         VALUES ($1, 1, NULL, $2, $3, $4)`,
        [id, t.initial_status, input.transition_caused_by, vt],
      );
    }
    this.deps.logger.info(
      {
        citizen_id: input.npc_citizen_id,
        requester_citizen_id: input.requester_citizen_id,
        decision_id: input.decision_id,
        caused_by: input.caused_by,
        chain_id: chainId,
        task_ids: ordered.map((t) => ids[t.seq]!),
        task_types: ordered.map((t) => t.type),
      },
      'tarefas: plano gravado',
    );
    for (const t of ordered) {
      if (t.initial_status === 'accepted') await this.signal(client, ids[t.seq]!, { kind: 'start' }, `task:${ids[t.seq]}:accepted`);
    }
    return ordered.map((t) => ids[t.seq]!);
  }

  /** Aplica um sinal a uma tarefa (com cascata para sucessores) e grava os comandos no fim. */
  async signal(
    client: PoolClient,
    taskId: string,
    signal: Signal,
    causedBy: string,
    sink?: (c: EnqueueInput) => void,
  ): Promise<SignalOutcome> {
    const unit = new Unit(client, await this.deps.clock.peek(client), sink);
    const out = await this.process(unit, taskId, signal, causedBy);
    await this.flush(unit);
    return out;
  }

  /** CANCEL_TASK validado / contrato encerrado: cancela as tarefas (e cadeias). */
  async cancelTasks(
    client: PoolClient,
    taskIds: readonly string[],
    reason: 'requester_cancel' | 'contract_ended',
    causedBy: string,
  ): Promise<SignalOutcome[]> {
    const unit = new Unit(client, await this.deps.clock.peek(client));
    const out: SignalOutcome[] = [];
    for (const id of taskIds) out.push(await this.process(unit, id, { kind: 'cancel', reason }, causedBy));
    await this.flush(unit);
    return out;
  }

  /** Evento interno citizen.unavailable (morte, sumiço, atividade não interrompível). */
  async citizenUnavailable(client: PoolClient, citizenId: string, causedBy: string): Promise<SignalOutcome[]> {
    const unit = new Unit(client, await this.deps.clock.peek(client));
    const out = await this.failAllOpen(unit, citizenId, null, causedBy);
    await this.flush(unit);
    return out;
  }

  /** Tick rápido: ativa `pending` cuja condição (eta_below, at_virtual_time) foi satisfeita. */
  async evaluateStartConditions(client: PoolClient, now: Date, causedBy: string): Promise<string[]> {
    const { rows } = await client.query<{
      id: string;
      start_condition: StoredStartCondition;
      pred_status: TaskStatus | null;
      pred_eta: Date | null;
    }>(
      `SELECT s.id, s.start_condition, p.status AS pred_status, p.eta_virtual AS pred_eta
         FROM tasks s LEFT JOIN tasks p ON p.id = s.depends_on_task_id
        WHERE s.status = 'pending' AND s.start_condition->>'type' IN ('eta_below', 'at_virtual_time')
        ORDER BY s.assignee_citizen_id, s.created_at`,
    );
    const activated: string[] = [];
    const unit = new Unit(client, await this.deps.clock.peek(client));
    for (const r of rows) {
      const c = r.start_condition;
      let due = false;
      if (c.type === 'at_virtual_time') due = new Date(c.at).getTime() <= now.getTime();
      else if (c.type === 'eta_below') {
        if (r.pred_status === 'arrived' || r.pred_status === 'in_progress' || r.pred_status === 'completed') due = true;
        else if (r.pred_status === 'en_route' && r.pred_eta) due = r.pred_eta.getTime() - now.getTime() <= c.minutes * 60_000;
      }
      if (!due) continue;
      const res = await this.process(unit, r.id, { kind: 'activate' }, causedBy);
      if (res.applied) activated.push(r.id);
    }
    await this.flush(unit);
    return activated;
  }

  /** Tick lento: falha (timeout) toda tarefa aberta com deadline_virtual vencido. */
  async runWatchdog(client: PoolClient, now: Date, causedBy: string): Promise<string[]> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM tasks
        WHERE status NOT IN ('completed', 'failed', 'cancelled') AND deadline_virtual <= $1
        ORDER BY assignee_citizen_id, chain_seq NULLS FIRST, created_at`,
      [now],
    );
    const failed: string[] = [];
    const unit = new Unit(client, await this.deps.clock.peek(client));
    for (const r of rows) {
      const res = await this.process(unit, r.id, { kind: 'deadline' }, causedBy);
      if (res.applied && res.steps.includes('failed')) failed.push(r.id);
    }
    await this.flush(unit);
    if (failed.length > 0) this.deps.logger.warn({ count: failed.length }, 'tarefas: watchdog falhou tarefas vencidas');
    return failed;
  }

  /**
   * Tick rápido (F3-08): pedidos de materializar adiados pelo teto que esperam em 'queued'
   * (deslocamento que não volta pela viagem abstrata, ex.: DRIVE_TO sem entidade herdada) são
   * reavaliados com o sinal physical_free. O PICKUP adiado volta sozinho pela viagem abstrata
   * (sinal 'approach'). Erro numa tarefa é isolado e vira alerta.
   */
  async retryDeferred(client: PoolClient, now: Date, causedBy: string): Promise<string[]> {
    const { rows } = await client.query<{ id: string; assignee_citizen_id: string }>(
      `SELECT id, assignee_citizen_id FROM tasks
        WHERE status = 'en_route' AND params ? 'materialize_deferred' AND params->>'physical' = 'queued'
          AND params->'materialize_deferred'->>'code' = $1
        ORDER BY assignee_citizen_id, created_at, id`,
      [DENSITY_DEFERRED_CODE],
    );
    const sent: string[] = [];
    for (const r of rows) {
      await client.query('SAVEPOINT lw_task_density');
      try {
        const busy = await client.query(
          `SELECT 1 FROM bridge_commands WHERE status = 'pending' AND type LIKE 'npc.%' AND payload->>'citizen_id' = $1 LIMIT 1`,
          [r.assignee_citizen_id],
        );
        if (!busy.rowCount) {
          const out = await this.signal(client, r.id, { kind: 'physical_free' }, `${causedBy}:density`);
          const { rows: ph } = await client.query<{ physical: string | null }>(`SELECT params->>'physical' AS physical FROM tasks WHERE id = $1`, [r.id]);
          if (out.applied && ph[0]?.physical === 'materialize_sent') sent.push(r.id);
        }
        await client.query('RELEASE SAVEPOINT lw_task_density');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT lw_task_density');
        await client.query('RELEASE SAVEPOINT lw_task_density');
        this.deps.logger.error({ err, alert: 'task_density_retry_failed', task_id: r.id, caused_by: causedBy }, 'tarefas: falha ao reavaliar pedido adiado');
      }
    }
    return sent;
  }

  /**
   * Tick rápido (bug 14): tarefa encerrada cujo npc.dematerialize não apagou a entidade
   * (params.dematerialize_failed: passageiro a bordo, prazo, esconderijo impossível) deixaria o NPC
   * parado no mundo para sempre. Depois de `orphanRetryAfterS` (s reais), pede de novo: a primeira
   * vez when_hidden, depois 'now' (o passageiro já desceu). No máximo `orphanMaxRetries` vezes.
   */
  async retryOrphanDematerialize(client: PoolClient, now: Date, causedBy: string): Promise<string[]> {
    const { rows } = await client.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM tasks t
        WHERE t.is_movement AND t.status IN ('completed', 'failed', 'cancelled') AND t.params ? 'dematerialize_failed'
          AND t.finished_at > now() - interval '2 hours'
          AND coalesce((t.params->>'dematerialize_retries')::int, 0) < $1
          AND (t.params->'dematerialize_failed'->>'at')::timestamptz < now() - make_interval(secs => $2)
          AND NOT EXISTS (SELECT 1 FROM tasks n WHERE n.assignee_citizen_id = t.assignee_citizen_id AND n.is_movement
                           AND n.status NOT IN ('completed', 'failed', 'cancelled'))
          AND NOT EXISTS (SELECT 1 FROM tasks n WHERE n.assignee_citizen_id = t.assignee_citizen_id AND n.created_at > t.created_at AND n.is_movement)
        ORDER BY t.assignee_citizen_id, t.created_at`,
      [this.cfg.orphanMaxRetries, this.cfg.orphanRetryAfterS],
    );
    const sent: string[] = [];
    const unit = new Unit(client, now);
    for (const task of rows) {
      await client.query('SAVEPOINT lw_task_orphan');
      try {
        await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [task.assignee_citizen_id]);
        if (await this.physicalInFlight(unit, task.assignee_citizen_id)) {
          await client.query('RELEASE SAVEPOINT lw_task_orphan');
          continue;
        }
        const n = Number((task.params as { dematerialize_retries?: number }).dematerialize_retries ?? 0);
        const key = `task:${task.id}:orphan:${n}:npc.dematerialize`;
        unit.commands.push({
          type: 'npc.dematerialize',
          // Nunca some à vista (B4): sempre when_hidden, com espera maior nas tentativas seguintes.
          payload: { citizen_id: task.assignee_citizen_id, task_id: task.id, ...(n >= 1 ? { timeout_s: 300 } : {}) },
          causedBy: `task:${task.id}`,
          idempotencyKey: key,
          taskId: task.id,
        });
        await client.query(
          `UPDATE tasks SET params = (params - 'dematerialize_failed') || jsonb_build_object('physical', 'dematerialize_sent', 'current_cmd', $2::text, 'dematerialize_retries', $3::int)
            WHERE id = $1`,
          [task.id, key, n + 1],
        );
        this.deps.logger.warn({ task_id: task.id, citizen_id: task.assignee_citizen_id, attempt: n + 1, caused_by: causedBy }, 'tarefas: nova tentativa de apagar a entidade que ficou no mundo');
        sent.push(task.id);
        await client.query('RELEASE SAVEPOINT lw_task_orphan');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT lw_task_orphan');
        await client.query('RELEASE SAVEPOINT lw_task_orphan');
        this.deps.logger.error({ err, alert: 'task_orphan_retry_failed', task_id: task.id, caused_by: causedBy }, 'tarefas: falha ao reenviar o dematerialize');
      }
    }
    await this.flush(unit);
    return sent;
  }

  /**
   * Tick rápido: viagem abstrata dos PICKUP a caminho que ainda não estão materializados.
   * Para cada um (savepoint própria): avança a posição lógica ao longo do trajeto (ou
   * registra a chegada ao ponto de embarque, com o ETA vencido), com causa `task:<id>`; se
   * o ponto atual estiver no raio de materialização do jogador, sinal 'approach'
   * (npc.materialize ancorado no ponto + npc.drive_to). Fora do raio, segue abstrato.
   * Erro numa tarefa é isolado e vira alerta.
   */
  async advanceTravel(client: PoolClient, now: Date, causedBy: string): Promise<string[]> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM tasks
        WHERE type = 'PICKUP_PLAYER' AND status = 'en_route'
          AND coalesce(params->>'physical', 'none') IN ('none', 'dematerialized')
        -- Ordem de travas entre cidadãos = a da rotina (por citizen id): sem ciclo entre transações
        -- que percorrem vários cidadãos.
        ORDER BY assignee_citizen_id, created_at, id`,
    );
    const approached: string[] = [];
    const unit = new Unit(client, now);
    for (const r of rows) {
      const mark = unit.commands.length;
      await client.query('SAVEPOINT lw_task_travel');
      try {
        if (await this.travelStep(unit, r.id, now, causedBy)) approached.push(r.id);
        await client.query('RELEASE SAVEPOINT lw_task_travel');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT lw_task_travel');
        await client.query('RELEASE SAVEPOINT lw_task_travel');
        unit.commands.length = mark;
        this.deps.logger.error({ err, alert: 'task_travel_failed', task_id: r.id, caused_by: causedBy }, 'tarefas: falha na viagem abstrata');
      }
    }
    await this.flush(unit);
    return approached;
  }

  private async travelStep(u: Unit, taskId: string, now: Date, causedBy: string): Promise<boolean> {
    // Ordem de travas do motor (#37): cidadão → tarefa.
    const owner = await u.client.query<{ assignee_citizen_id: string }>('SELECT assignee_citizen_id FROM tasks WHERE id = $1', [taskId]);
    if (!owner.rows[0]) return false;
    await u.client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [owner.rows[0].assignee_citizen_id]);
    const { rows } = await u.client.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1 FOR UPDATE`, [taskId]);
    const task = rows[0];
    const ph = task?.params.physical ?? 'none';
    if (!task || task.status !== 'en_route' || (ph !== 'none' && ph !== 'dematerialized')) return false;
    // Comando físico do cidadão ainda em voo (ex.: o dematerialize de outra tarefa): espera.
    if (await this.physicalInFlight(u, task.assignee_citizen_id)) return false;
    await this.retargetLivePickup(u, task, now);
    const citizen = await this.lockCitizen(u.client, task.assignee_citizen_id);
    let pos = citizen?.logical_position ?? null;
    if (!citizen || pos === null) return false;
    const cause = `task:${task.id}`;
    let arrivedNow = false;
    if (pos.kind === 'in_transit' && citizen.position_caused_by === cause) {
      if (transitProgress(pos, now) >= 1) {
        const arrival: LogicalPosition = typeof pos.to === 'string' ? { kind: 'at_place', place_id: pos.to } : { kind: 'coords', ...pos.to };
        pos = (await this.move(u.client, { citizenId: citizen.id, to: arrival, causedBy: cause, expectedFrom: pos, at: now })).citizen
          .logical_position!;
        arrivedNow = true;
      } else {
        // Grava o ponto só se andou o bastante (ou passou tempo): o raio usa a interpolação pura.
        const anchor = await endpointXyz(u.client, pos.from);
        const here = await positionXyzAt(u.client, pos, now);
        const sinceS = (now.getTime() - Date.parse(pos.departed_at_virtual)) / 1000;
        if (distanceM(anchor, here) >= this.cfg.travelWriteMinM || sinceS >= this.cfg.travelWriteEveryS) {
          pos = (await advanceTransitTx(u.client, { citizenId: citizen.id, at: now, causedBy: cause, expectedFrom: pos })).citizen
            .logical_position!;
        }
      }
    }
    const here = await positionXyzAt(u.client, pos, now);
    if (!(await this.canMaterialize(u.client, task, here, now))) {
      // Fora do raio: o pedido adiado pelo teto (F3-08) deixou de existir; sai da fila.
      if (task.params.materialize_deferred) {
        await u.client.query(`UPDATE tasks SET params = params - 'materialize_deferred' WHERE id = $1`, [task.id]);
        delete task.params.materialize_deferred;
      }
      // Chegou ao embarque e o jogador não está: avisa uma vez por tarefa.
      if (arrivedNow && task.params.waiting_notice_sent !== true) {
        await this.applyEffect(u, task, { kind: 'notice', notice: 'pickup_waiting' }, causedBy, ph);
        await this.patchParams(u, task, { waiting_notice_sent: true });
      }
      return false;
    }
    const res = await this.process(u, task.id, { kind: 'approach' }, causedBy);
    if (!res.applied) return false;
    // Adiado pelo teto da região (F3-08): continua abstrato, não conta como aproximação.
    const after = await u.client.query<{ physical: string | null }>(`SELECT params->>'physical' AS physical FROM tasks WHERE id = $1`, [task.id]);
    return after.rows[0]?.physical === 'materialize_sent' || after.rows[0]?.physical === 'queued';
  }

  /**
   * O embarque "onde você está" segue o jogador (bug 6): se ele andou mais que `pickupRetargetM` desde
   * o ponto gravado no pedido, o ponto do pedido e o trajeto abstrato passam a apontar a posição atual.
   */
  private async retargetLivePickup(u: Unit, task: TaskRow, now: Date): Promise<void> {
    const pk = task.params.pickup;
    if (!pk || pk.kind !== 'live_position') return;
    const player = await this.requesterXyz(u.client, task);
    if (!player || distanceM(pk.coords, player) < this.cfg.pickupRetargetM) return;
    const cause = `task:${task.id}`;
    const citizen = await this.lockCitizen(u.client, task.assignee_citizen_id);
    const pos = citizen?.logical_position;
    await this.patchParams(u, task, { pickup: { ...pk, coords: player, observed_at: now.toISOString() } });
    if (!citizen || !pos || pos.kind !== 'in_transit' || citizen.position_caused_by !== cause) return;
    const here = await positionXyzAt(u.client, pos, now);
    const cur = (await this.move(u.client, { citizenId: citizen.id, to: { kind: 'coords', ...here }, causedBy: cause, expectedFrom: pos, at: now }))
      .citizen.logical_position!;
    const carId = await usableCarHere(u.client, { ...citizen, logical_position: cur });
    const seconds = travelSeconds(here, player, carId !== undefined ? 'car' : 'walk', this.cfg.travel);
    const eta = new Date(now.getTime() + seconds * 1000);
    await this.move(u.client, {
      citizenId: citizen.id,
      to: {
        kind: 'in_transit',
        from: here,
        to: { ...player },
        departed_at_virtual: now.toISOString(),
        eta_virtual: eta.toISOString(),
        ...(carId !== undefined ? { vehicle_id: carId } : {}),
      },
      causedBy: cause,
      expectedFrom: cur,
    });
    // Prontidão com o spawn adiado (revisão do #100): o reaponte não estica o prazo prometido.
    await this.setEta(u, task, eta, await this.isStandby(u.client, task, player));
  }

  /** Trava a linha do cidadão (FOR UPDATE) antes de ler a posição: expectedFrom não conflita. */
  private async lockCitizen(client: PoolClient, citizenId: string) {
    await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [citizenId]);
    return getCitizen(client, citizenId);
  }

  private async patchParams(u: Unit, task: TaskRow, patch: Partial<TaskParams>): Promise<void> {
    await u.client.query('UPDATE tasks SET params = params || $2::jsonb WHERE id = $1', [task.id, JSON.stringify(patch)]);
    task.params = { ...task.params, ...patch };
  }

  /**
   * Pode materializar agora? Ponto do NPC no raio do jogador; depois de um left_relevance, só
   * após `rematerialize_not_before` e com o jogador bem dentro do raio (histerese).
   */
  private async canMaterialize(client: PoolClient, task: TaskRow, npc: Xyz, now: Date): Promise<boolean> {
    const hold = task.params.rematerialize_not_before;
    if (hold && now.getTime() < Date.parse(hold)) return false;
    const holdReal = task.params.rematerialize_not_before_real_ms;
    if (holdReal !== undefined && this.cfg.realNowMs() < holdReal) return false;
    const lead = this.cfg.travel.carSpeedMps * this.cfg.materializeLeadS * (task.params.rush ? 2 : 1);
    const radius = (this.cfg.materializeRadiusM + lead) * (hold ? this.cfg.rematerializeHysteresis : 1);
    const player = await this.requesterXyz(client, task);
    if (player === null) return false;
    // Prontidão (Task F): de qualquer distância, assim que há posição fresca do jogador e o embarque
    // fica perto dele.
    if (await this.isStandby(client, task, player)) return true;
    return distanceM(npc, player) <= radius;
  }

  /**
   * Ponto do jogador solicitante: último player.position recebido há no máximo
   * LW_PLAYER_POSITION_TTL_S (s reais). Sem posição fresca, null: o NPC não materializa (a
   * ponte não teria o jogador no escopo e a tentativa se perderia) e espera abstrato.
   */
  private async requesterXyz(client: PoolClient, task: TaskRow): Promise<Xyz | null> {
    const cid = await this.qboxId(client, task.requester_citizen_id);
    if (cid) {
      const { rows } = await client.query<{ x: number; y: number; z: number }>(
        `SELECT (payload->'coords'->>'x')::float8 AS x, (payload->'coords'->>'y')::float8 AS y, (payload->'coords'->>'z')::float8 AS z
           FROM world_events
          WHERE type = 'player.position' AND payload->>'citizenid' = $1
            AND received_at >= now() - make_interval(secs => $2)
          ORDER BY ingest_seq DESC LIMIT 1`,
        [cid, this.cfg.playerPositionTtlS],
      );
      if (rows[0]) return rows[0];
    }
    return null;
  }

  /**
   * Início (ou retomada) da viagem abstrata do PICKUP: se o NPC já está no raio do jogador,
   * materializa ali; senão parte de onde está (interrompendo um trajeto da rotina, se houver)
   * em in_transit até o ponto de embarque, de carro próprio se ele estiver junto, com ETA =
   * distância × fator de rota ÷ velocidade (mesmo cálculo da rotina) gravado em eta_virtual.
   */
  private async startTravel(u: Unit, task: TaskRow, causedBy: string, physical: PhysicalState): Promise<PhysicalState> {
    const target = this.target(task.params);
    if (!target) throw new Error(`tarefa ${task.id} sem ponto de embarque`);
    const cause = `task:${task.id}`;
    // Trava o cidadão antes de ler: uma rotina concorrente espera em vez de gerar position_conflict.
    const citizen = await this.lockCitizen(u.client, task.assignee_citizen_id);
    if (!citizen) throw new Error(`cidadão ${task.assignee_citizen_id} não encontrado`);
    let pos = citizen.logical_position;
    if (pos === null) throw new Error(`NPC ${citizen.id} sem posição lógica: não há de onde partir`);
    const here = await positionXyzAt(u.client, pos, u.vt);

    if (await this.canMaterialize(u.client, task, here, u.vt)) {
      // Encadeamento por resultados (#35): só o materialize agora; o drive_to sai no materialize ok.
      const ph = await this.applyEffect(u, task, { kind: 'materialize' }, causedBy, physical);
      if (ph === 'materialize_sent' || ph === 'queued') return this.applyEffect(u, task, { kind: 'set_eta' }, causedBy, ph);
      // Adiado pelo teto da região (F3-08): segue abstrato; o tick rápido pede de novo no raio.
      physical = ph;
    }

    // Em outro trajeto (rotina, ou o próprio trajeto antes de materializar): parte do ponto atual.
    if (pos.kind === 'in_transit') {
      const point: LogicalPosition = { kind: 'coords', ...here };
      pos = (await this.move(u.client, { citizenId: citizen.id, to: point, causedBy: cause, expectedFrom: pos, at: u.vt })).citizen
        .logical_position!;
    }
    const current = pos!;
    const targetXyz = target.kind === 'place' ? await endpointXyz(u.client, target.place_id) : target.coords;
    // Já no embarque (esperando o jogador ou a histerese): nada a percorrer.
    if (distanceM(here, targetXyz) < 1) return physical;
    const to = target.kind === 'place' ? target.place_id : { ...target.coords };
    const carId = await usableCarHere(u.client, { ...citizen, logical_position: current });
    const seconds = travelSeconds(here, targetXyz, carId !== undefined ? 'car' : 'walk', this.cfg.travel);
    const eta = new Date(u.vt.getTime() + seconds * 1000);
    // Prontidão (Task F) com o spawn adiado (histerese, teto de densidade): o trajeto abstrato segue,
    // mas a busca continua prometendo o ETA do aceite (materializa na próxima tentativa). Sem posição
    // fresca não há prontidão (isStandby), e o ETA é o da viagem.
    const promised =
      task.params.eta_minutes !== undefined && (await this.isStandby(u.client, task))
        ? new Date(Math.min(eta.getTime(), u.vt.getTime() + Math.round(task.params.eta_minutes * 60_000)))
        : eta;
    await this.move(u.client, {
      citizenId: citizen.id,
      to: {
        kind: 'in_transit',
        from: current.kind === 'at_place' ? current.place_id : here,
        to,
        departed_at_virtual: u.vt.toISOString(),
        eta_virtual: eta.toISOString(),
        ...(carId !== undefined ? { vehicle_id: carId } : {}),
      },
      causedBy: cause,
      expectedFrom: current,
    });
    await u.client.query('UPDATE tasks SET eta_virtual = $2 WHERE id = $1', [task.id, promised]);
    return physical;
  }

  /**
   * Coords que a ponte reportou ao desmaterializar, limitadas pelo que o carro poderia ter
   * andado desde o npc.materialize (velocidade × tempo × fator + margem). Fora disso, alerta
   * 'position_jump' e usa a âncora do materialize (último ponto lógico plausível).
   */
  private async plausibleBridgePoint(u: Unit, task: TaskRow, coords: Xyz, causedBy: string): Promise<Xyz> {
    const anchor = task.params.materialize_anchor;
    const since = task.params.materialized_at_virtual;
    if (!anchor || !since) return coords;
    const elapsedS = Math.max(0, (u.vt.getTime() - Date.parse(since)) / 1000);
    const allowed = this.cfg.travel.carSpeedMps * elapsedS * this.cfg.jumpSpeedFactor + this.cfg.jumpMarginM;
    const jump = distanceM(anchor, coords);
    if (jump <= allowed) return coords;
    this.deps.logger.error(
      { alert: 'position_jump', task_id: task.id, citizen_id: task.assignee_citizen_id, jump_m: Math.round(jump), allowed_m: Math.round(allowed) },
      'tarefas: posição da ponte implausível; mantida a âncora lógica',
    );
    await this.recordEvent(u.client, u.vt, 'task.position_jump', causedBy, {
      task_id: task.id,
      reported: coords,
      kept: anchor,
      jump_m: Math.round(jump),
      allowed_m: Math.round(allowed),
    });
    return anchor;
  }

  // -------------------------------------------------------------------------
  // Núcleo
  // -------------------------------------------------------------------------

  private async process(u: Unit, taskId: string, signal: Signal, causedBy: string): Promise<SignalOutcome> {
    // Ordem de travas do motor: cidadão → tarefa (como o turno do agente e a rotina). Todo
    // sinal — inclusive o de materialização — roda sob a trava do cidadão: a rotina, que
    // confere tarefa ativa e materialização sob essa mesma trava, não corre contra ele.
    const owner = await u.client.query<{ assignee_citizen_id: string }>('SELECT assignee_citizen_id FROM tasks WHERE id = $1', [taskId]);
    if (owner.rows[0]) {
      await u.client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [owner.rows[0].assignee_citizen_id]);
    }
    const { rows } = await u.client.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1 FOR UPDATE`, [taskId]);
    const task = rows[0];
    if (!task) return { task_id: taskId, applied: false, steps: [], ignored: 'unknown_task' };

    // Idempotência de QUALQUER sinal (inclusive os que só geram efeito): (task_id, caused_by).
    const fresh = await u.client.query(
      `INSERT INTO task_signals (task_id, caused_by, outcome) VALUES ($1, $2, 'applied') ON CONFLICT DO NOTHING`,
      [taskId, causedBy],
    );
    if (!fresh.rowCount) return { task_id: taskId, applied: false, steps: [], ignored: 'duplicate' };

    const params: TaskParams = task.params;
    const view = {
      type: task.type,
      status: task.status,
      attempts: task.attempts,
      physical: params.physical ?? 'none',
      retrying: params.retrying === true,
      ...(params.contact ? { contactKind: params.contact.kind } : {}),
      ...(params.complete_on_arrival === true ? { completeOnArrival: true } : {}),
    };
    let r = transition(view, signal, { maxAttempts: this.cfg.maxAttempts });
    // Sem posição lógica não há materialização: nunca no ponto do jogador nem em (0,0,0).
    if (!('ignored' in r) && r.effects.some((e) => e.kind === 'materialize' || e.kind === 'travel')) {
      const npc = await this.npcInfo(u.client, task.assignee_citizen_id, u.vt);
      if (!npc.coords) r = { steps: ['failed'], failure: 'no_logical_position', effects: [{ kind: 'cancel_successors' }] };
    }
    const logFields = { task_id: taskId, task_type: task.type, citizen_id: task.assignee_citizen_id, caused_by: causedBy, signal: signal.kind };
    if ('ignored' in r) {
      this.deps.logger.debug({ ...logFields, status: task.status, reason: r.ignored }, 'tarefas: sinal ignorado');
      await u.client.query(`UPDATE task_signals SET outcome = 'ignored' WHERE task_id = $1 AND caused_by = $2`, [taskId, causedBy]);
      await this.recordEvent(u.client, u.vt, 'task.signal_ignored', causedBy, {
        task_id: taskId,
        status: task.status,
        signal,
        reason: r.ignored,
      });
      return { task_id: taskId, applied: false, steps: [], ignored: r.ignored };
    }

    // 1) Passos (transições), com ativação de sucessores por estado alcançado.
    let from = task.status;
    let step = 0;
    for (const to of r.steps) {
      step++;
      await u.client.query(
        `INSERT INTO task_transitions (task_id, step, from_status, to_status, caused_by, virtual_time)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [taskId, step, from, to, causedBy, u.vt],
      );
      const terminal = TERMINAL.has(to);
      await u.client.query(
        `UPDATE tasks
            SET status = $2,
                failure_reason = CASE WHEN $3::text IS NOT NULL AND $4 THEN $3 ELSE failure_reason END,
                started_at = CASE WHEN started_at IS NULL AND $2 IN ('en_route', 'in_progress') THEN now() ELSE started_at END,
                finished_at = CASE WHEN $4 THEN now() ELSE finished_at END,
                version = version + 1
          WHERE id = $1`,
        [taskId, to, r.failure ?? null, terminal],
      );
      from = to;
    }
    task.status = from;
    if (r.steps.length > 0) {
      const fields = { ...logFields, steps: r.steps, status: from, ...(r.failure ? { failure: r.failure } : {}) };
      if (from === 'failed') this.deps.logger.warn(fields, 'tarefas: tarefa falhou');
      else this.deps.logger.info(fields, 'tarefas: transição');
    }

    // 2) Efeitos. Falhar outras tarefas do NPC fica por último (depois de cancelar sucessores).
    const patch: Partial<TaskParams> = {};
    const currentBefore = task.params.current_cmd;
    let physical: PhysicalState = view.physical;
    const deferred: Effect[] = [];
    for (const e of r.effects) {
      if (e.kind === 'fail_other_npc_tasks') {
        deferred.push(e);
        continue;
      }
      physical = await this.applyEffect(u, task, e, causedBy, physical);
    }
    if (physical !== view.physical) patch.physical = physical;
    if (physical === 'materialized' && !task.params.ever_materialized) patch.ever_materialized = true;
    if (task.params.current_cmd !== currentBefore && task.params.current_cmd) patch.current_cmd = task.params.current_cmd;
    if ((task.params.retrying === true) !== view.retrying) patch.retrying = task.params.retrying === true;
    if (Object.keys(patch).length > 0) {
      await u.client.query('UPDATE tasks SET params = params || $2::jsonb WHERE id = $1', [taskId, JSON.stringify(patch)]);
      task.params = { ...task.params, ...patch };
    }

    // Falha/cancelamento de deslocamento sem entidade no mundo (nenhum dematerialize virá):
    // a posição final sai do fallback agora. Com entidade, espera o resultado do dematerialize.
    const endedAbnormally = r.steps.some((st) => st === 'failed' || st === 'cancelled');
    if (endedAbnormally && (task.type === 'PICKUP_PLAYER' || task.type === 'DRIVE_TO') &&
        physical !== 'materialize_sent' && physical !== 'materialized' && physical !== 'dematerialize_sent') {
      await this.fallbackEndPosition(u, task, causedBy);
    }

    // 3) Sucessores que esperavam algum dos estados alcançados.
    for (const reached of r.steps) {
      if (reached === 'en_route' || reached === 'arrived' || reached === 'completed') {
        await this.activateSuccessors(u, task, reached, physical);
      }
    }
    for (const e of deferred) {
      if (e.kind === 'fail_other_npc_tasks') await this.failAllOpen(u, task.assignee_citizen_id, taskId, `task:${taskId}:ped_dead`);
    }
    return { task_id: taskId, applied: true, steps: r.steps };
  }

  private async activateSuccessors(u: Unit, pred: TaskRow, reached: 'en_route' | 'arrived' | 'completed', physical: PhysicalState) {
    const { rows } = await u.client.query<{ id: string }>(
      `SELECT id FROM tasks
        WHERE depends_on_task_id = $1 AND status = 'pending'
          AND start_condition->>'type' = 'after_task' AND start_condition->>'state' = $2
        ORDER BY chain_seq NULLS LAST, created_at`,
      [pred.id, reached],
    );
    for (const s of rows) {
      // O sucessor herda a situação física (o NPC já está materializado com o jogador).
      // ...e a âncora do materialize (base do limite de salto no fim do episódio).
      await u.client.query(
        `UPDATE tasks SET params = params || jsonb_build_object('physical', $2::text)
                || jsonb_strip_nulls(jsonb_build_object('materialize_anchor', $3::jsonb, 'materialized_at_virtual', $4::text,
                                                        'physical_region', $5::text))
          WHERE id = $1`,
        [
          s.id,
          physical,
          pred.params.materialize_anchor ? JSON.stringify(pred.params.materialize_anchor) : null,
          pred.params.materialized_at_virtual ?? null,
          pred.params.physical_region ?? null,
        ],
      );
      await this.process(u, s.id, { kind: 'activate' }, `task:${pred.id}:${reached}`);
    }
  }

  private async failAllOpen(u: Unit, citizenId: string, exceptTaskId: string | null, causedBy: string) {
    const { rows } = await u.client.query<{ id: string }>(
      `SELECT id FROM tasks
        WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')
          AND ($2::uuid IS NULL OR id <> $2)
        ORDER BY chain_seq NULLS FIRST, created_at`,
      [citizenId, exceptTaskId],
    );
    const out: SignalOutcome[] = [];
    for (const r of rows) out.push(await this.process(u, r.id, { kind: 'npc_unavailable' }, causedBy));
    return out;
  }

  private async applyEffect(u: Unit, task: TaskRow, e: Effect, causedBy: string, physical: PhysicalState): Promise<PhysicalState> {
    const key = (suffix: string) => `task:${task.id}:${causedBy}:${suffix}`;
    const params = task.params;
    switch (e.kind) {
      case 'travel':
        return this.startTravel(u, task, causedBy, physical);
      case 'resume_travel': {
        // Deduplicado na máquina de estados pelo episódio físico (dematerialize_sent / current_cmd).
        if (e.coords) {
          // Onde a ponte o deixou (se plausível): a posição lógica passa a ser essa (o carro vem junto).
          const point = await this.plausibleBridgePoint(u, task, e.coords, causedBy);
          await syncFromPhysicalTx(u.client, { citizenId: task.assignee_citizen_id, coords: point, causedBy: `task:${task.id}` });
        }
        return this.startTravel(u, task, causedBy, physical);
      }
      case 'hold_rematerialize':
        await this.patchParams(u, task, {
          rematerialize_not_before: new Date(u.vt.getTime() + this.cfg.rematerializeMinIntervalS * 1000).toISOString(),
          rematerialize_not_before_real_ms: this.cfg.realNowMs() + this.cfg.rematerializeMinIntervalS * 1000,
        });
        return physical;
      case 'materialize': {
        // Um comando físico em voo por cidadão (regra da ponte): se ainda há um (ex.: o
        // dematerialize da tarefa anterior), espera o resultado dele (sinal physical_free).
        if (await this.physicalInFlight(u, task.assignee_citizen_id)) return 'queued';
        const npc = await this.npcInfo(u.client, task.assignee_citizen_id, u.vt);
        const logicalAt = npc.coords;
        if (!logicalAt) throw new Error(`NPC ${task.assignee_citizen_id} sem posição lógica`); // barrado antes, em process()
        // Âncora fora do raio mínimo de spawn (bug 16): empurra ao longo da reta jogador → NPC.
        const playerAt = await this.requesterXyz(u.client, task);
        const band = {
          minM: params.rush ? this.cfg.materializeRushMinDistanceM : this.cfg.materializeMinDistanceM,
          maxM: this.cfg.materializeMaxDistanceM,
        };
        // Prontidão (Task F): o ponto mais perto possível da faixa (o carro chega em segundos).
        const at = playerAt
          ? (await this.isStandby(u.client, task, playerAt))
            ? nearestAnchor(logicalAt, playerAt, band)
            : pushAnchor(logicalAt, playerAt, band)
          : logicalAt;
        // Contrato v0.2: relevant_citizenid = jogador cujo escopo a ponte usa (o solicitante).
        const relevant = await this.qboxId(u.client, task.requester_citizen_id);
        if (!relevant) throw new Error(`tarefa ${task.id}: solicitante sem citizenid (relevant_citizenid)`);
        // Teto por região (F3-08). Um episódio físico em curso (retry depois de falha ou de
        // stuck, sucessor com a entidade herdada) já ocupa a vaga: não passa pelo teto de novo.
        const continuing = (OCCUPYING_PHYSICAL as readonly string[]).includes(params.physical ?? 'none');
        let region = params.physical_region ?? this.density.regionOf(at);
        if (!continuing) {
          // PICKUP a caminho volta pela viagem abstrata ('approach' no raio); o resto espera em
          // 'queued' e o tick rápido reavalia (retryDeferred).
          const stayDeferred = (): PhysicalState =>
            task.type === 'PICKUP_PLAYER' && task.status === 'en_route' ? (physical === 'queued' ? 'none' : physical) : 'queued';
          // A ponte recusou por capacidade há pouco: espera o intervalo antes de pedir de novo.
          const d = params.materialize_deferred;
          if (d?.reason === 'bridge_capacity' && d.not_before_real_ms !== undefined && this.cfg.realNowMs() < d.not_before_real_ms) {
            await this.patchParams(u, task, { materialize_deferred: { ...d, at: u.vt.toISOString() } });
            return stayDeferred();
          }
          const gate = await this.densityGate(u, task, at, causedBy, logicalAt);
          if (!gate.admitted) return stayDeferred();
          region = gate.region;
        }
        u.commands.push({
          type: 'npc.materialize',
          payload: {
            citizen_id: task.assignee_citizen_id,
            task_id: task.id,
            ped_model: npc.ped_model ?? this.cfg.defaultPedModel,
            relevant_citizenid: relevant,
            // A pé (`on_foot`, DIR-05) nasce sem o carro: a ponte recusa o npc.drive_to a pé com veículo
            // (revisão delta do #136, R2).
            ...(npc.vehicle && params.on_foot !== true
              ? { vehicle: { ...npc.vehicle, ...(params.vehicle_condition ? { condition: params.vehicle_condition } : {}) } }
              : {}),
            coords: at,
            heading: 0,
          },
          causedBy: `task:${task.id}`,
          idempotencyKey: key('npc.materialize'),
          taskId: task.id,
        });
        task.params.current_cmd = key('npc.materialize');
        await this.patchParams(u, task, { materialize_anchor: at, materialized_at_virtual: u.vt.toISOString(), physical_region: region });
        if (task.params.materialize_deferred) {
          const d = task.params.materialize_deferred;
          await u.client.query(`UPDATE tasks SET params = params - 'materialize_deferred' WHERE id = $1`, [task.id]);
          delete task.params.materialize_deferred;
          this.deps.logger.info(
            { task_id: task.id, citizen_id: task.assignee_citizen_id, region, waited_virtual_s: Math.round((u.vt.getTime() - Date.parse(d.since)) / 1000), caused_by: causedBy },
            'tarefas: materialização adiada liberada (vaga na região)',
          );
        }
        return 'materialize_sent';
      }
      case 'drive_to': {
        const target = this.target(params);
        if (!target) throw new Error(`tarefa ${task.id} sem destino`);
        const follow = task.type === 'PICKUP_PLAYER' || params.follow_requester === true;
        const requester = follow ? await this.qboxId(u.client, task.requester_citizen_id) : null;
        // Atrás do solicitante (DIR-05, a aproximação do executor): parte para onde ele está agora; a
        // ponte segue a posição viva dele pelo target_citizenid.
        const dest = params.follow_requester === true ? ((await this.requesterXyz(u.client, task)) ?? target.coords) : target.coords;
        u.commands.push({
          type: 'npc.drive_to',
          payload: {
            citizen_id: task.assignee_citizen_id,
            task_id: task.id,
            destination: dest,
            arrive_radius_m: params.on_foot === true ? WALK_ARRIVE_RADIUS_M : this.cfg.arriveRadiusM,
            driving_style: e.careful ? 'careful' : params.rush ? 'rush' : 'normal',
            ...(requester ? { target_citizenid: requester } : {}),
            ...(params.on_foot === true ? { on_foot: true } : {}),
          },
          causedBy: `task:${task.id}`,
          idempotencyKey: key(`npc.drive_to:${task.attempts}`),
          taskId: task.id,
        });
        task.params.current_cmd = key(`npc.drive_to:${task.attempts}`);
        return physical;
      }
      case 'wait_for_player': {
        const requester = await this.qboxId(u.client, task.requester_citizen_id);
        if (!requester) throw new Error(`tarefa ${task.id}: solicitante sem citizenid`);
        u.commands.push({
          type: 'npc.wait_for_player',
          payload: { citizen_id: task.assignee_citizen_id, task_id: task.id, citizenid: requester, timeout_s: this.cfg.waitPlayerS },
          causedBy: `task:${task.id}`,
          idempotencyKey: key('npc.wait_for_player'),
          taskId: task.id,
        });
        task.params.current_cmd = key('npc.wait_for_player');
        return physical;
      }
      case 'dematerialize':
        if (physical !== 'materialize_sent' && physical !== 'materialized') return physical;
        u.commands.push({
          type: 'npc.dematerialize',
          payload: { citizen_id: task.assignee_citizen_id, task_id: task.id, ...(e.mode ? { mode: e.mode } : {}) },
          causedBy: `task:${task.id}`,
          idempotencyKey: key('npc.dematerialize'),
          taskId: task.id,
        });
        task.params.current_cmd = key('npc.dematerialize');
        return 'dematerialize_sent';
      case 'notice': {
        // O executor do atentado não fala com o alvo (R1 da revisão do #136): o governador é o
        // solicitante só pelo escopo da ponte, e nenhum aviso de chegada, atraso ou falha sai.
        if (params.dir_strike) return physical;
        const npc = await this.npcInfo(u.client, task.assignee_citizen_id, u.vt);
        // Contrato v0.2: phone.send_message exige to_number (número npwd do jogador).
        const to = await this.playerPhone(u.client, task.requester_citizen_id);
        if (!npc.phone_number || !to) return physical;
        const target = this.target(params);
        u.commands.push({
          type: 'phone.send_message',
          payload: {
            from_number: npc.phone_number,
            to_citizenid: to.citizenid,
            to_number: to.phone_number,
            text: noticeText(e.notice, {
              requester_label: params.requester_label ?? 'chefe',
              ...(target?.kind === 'place' ? { place_label: target.label } : {}),
            }),
          },
          causedBy: `task:${task.id}`,
          idempotencyKey: key(`notice:${e.notice}`),
          taskId: task.id,
        });
        return physical;
      }
      case 'notify_player':
      case 'notify_npc': {
        const contact = params.contact;
        if (!contact || !params.topic) throw new Error(`tarefa ${task.id} sem contato/tópico`);
        const npc = await this.npcInfo(u.client, task.assignee_citizen_id, u.vt);
        const eta = await this.predecessorEtaMinutes(u, task);
        const text = notifyText(params.topic, {
          contact_label: contact.label,
          npc_name: npc.first_name,
          requester_label: params.requester_label ?? 'chefe',
          ...(eta !== undefined ? { eta_minutes: eta } : {}),
        });
        if (e.kind === 'notify_player' && contact.kind === 'player') {
          // Contrato v0.2: phone.send_message exige to_number. Sem número de um dos lados, não
          // envia e registra (a tarefa termina pelo watchdog), sem lançar.
          if (!npc.phone_number || !contact.phone_number) {
            await this.recordEvent(u.client, u.vt, 'task.notify_not_sent', causedBy, {
              task_id: task.id,
              reason: npc.phone_number ? 'contact_without_number' : 'npc_without_number',
            });
            return physical;
          }
          u.commands.push({
            type: 'phone.send_message',
            payload: { from_number: npc.phone_number, to_citizenid: contact.citizenid, to_number: contact.phone_number, text },
            causedBy: `task:${task.id}`,
            idempotencyKey: `task:${task.id}:notify`,
            taskId: task.id,
          });
        } else if (contact.kind === 'npc') {
          // NPC destinatário: sem ponte. Memória do destinatário com o TEXTO DO TEMPLATE
          // (nunca o gist), fonte = quem contou.
          await this.insertMemory(u.client, {
            citizen_id: contact.citizen_id,
            content: text,
            source: `told_by:${task.assignee_citizen_id}`,
            importance: 5,
            caused_by: `task:${task.id}:notify`,
            virtual_time: u.vt,
            subject_ref: `citizen:${task.assignee_citizen_id}`,
          });
          await this.recordEvent(u.client, u.vt, 'npc.message_delivered', `task:${task.id}`, {
            task_id: task.id,
            from_citizen_id: task.assignee_citizen_id,
            to_citizen_id: contact.citizen_id,
            topic: params.topic,
          });
        }
        return physical;
      }
      case 'set_eta':
        if (params.eta_minutes !== undefined) {
          await u.client.query('UPDATE tasks SET eta_virtual = $2 WHERE id = $1', [
            task.id,
            new Date(u.vt.getTime() + Math.round(params.eta_minutes * 60_000)),
          ]);
        }
        return physical;
      case 'retry':
        task.params.retrying = e.on;
        return physical;
      case 'attempt':
        await u.client.query('UPDATE tasks SET attempts = attempts + 1 WHERE id = $1', [task.id]);
        task.attempts++;
        return physical;
      case 'physical':
        return e.state;
      case 'defer_materialize':
        return this.deferForBridgeCapacity(u, task, causedBy);
      case 'dematerialize_failed': {
        // Sem confirmação do apagar: a vaga sai da conta (o teto da ponte segura o mundo) e fica
        // um alerta para o operador conferir a entidade.
        const region = params.physical_region ?? null;
        this.deps.logger.warn(
          { alert: 'physical.dematerialize_failed', task_id: task.id, citizen_id: task.assignee_citizen_id, region, detail: e.detail, caused_by: causedBy },
          'tarefas: npc.dematerialize falhou numa tarefa encerrada; vaga liberada',
        );
        await u.client.query(
          `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('physical.dematerialize_failed', 'warning', $1, $2)`,
          [causedBy, JSON.stringify({ task_id: task.id, citizen_id: task.assignee_citizen_id, region, detail: e.detail })],
        );
        await this.patchParams(u, task, { dematerialize_failed: { detail: e.detail, at: new Date().toISOString() } });
        return physical;
      }
      case 'end_position': {
        const target = this.target(params);
        if (target) {
          await this.recordEndPosition(
            u.client,
            task.assignee_citizen_id,
            task.id,
            target.kind === 'place' ? { place_id: target.place_id, xyz: target.coords } : { xyz: target.coords },
            u.vt,
          );
        }
        return physical;
      }
      case 'vehicle_destroyed':
        await u.client.query(
          `UPDATE vehicles SET state = 'destroyed', updated_at = now()
            WHERE owner_citizen_id = $1 AND state <> 'destroyed'`,
          [task.assignee_citizen_id],
        );
        return physical;
      case 'cancel_successors': {
        const { rows } = await u.client.query<{ id: string }>(
          `SELECT id FROM tasks WHERE depends_on_task_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')
            ORDER BY chain_seq NULLS LAST, created_at`,
          [task.id],
        );
        for (const s of rows) {
          await this.process(u, s.id, { kind: 'cancel', reason: 'predecessor_failed' }, `task:${task.id}:${task.status}`);
        }
        return physical;
      }
      case 'notice_failed':
        await this.recordEvent(u.client, u.vt, 'task.notice_failed', causedBy, { task_id: task.id });
        return physical;
      case 'fail_other_npc_tasks':
        return physical;
    }
  }

  /**
   * Teto de NPCs físicos por região (F3-08). Prioridade do pedido: tarefa com jogador (o
   * solicitante é jogador), `slice_protagonist`, distância ao jogador solicitante. Sem vaga, o
   * pedido fica adiado (params.materialize_deferred, código region_density_cap) em vez de falhar:
   * o primeiro adiamento grava task.materialize_deferred e cada reavaliação renova o marcador
   * (que segura a vez na fila por prioridade).
   */
  private async requestPriority(u: Unit, task: TaskRow, at: Xyz): Promise<PhysicalPriority> {
    const { rows } = await u.client.query<{ player_task: boolean; slice: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM citizens WHERE id = $2 AND kind = 'player') AS player_task,
              EXISTS (SELECT 1 FROM citizens WHERE id = $1 AND demotion_locked_reason = 'slice_protagonist') AS slice`,
      [task.assignee_citizen_id, task.requester_citizen_id],
    );
    const player = await this.requesterXyz(u.client, task);
    return {
      playerTask: rows[0]?.player_task === true,
      // Prontidão (revisão do #100): a busca do governador passa à frente no teto de densidade, como
      // o protagonista do recorte (a promessa é de 1–2 minutos reais).
      sliceProtagonist: rows[0]?.slice === true || (await this.isStandby(u.client, task, player)),
      distanceM: distanceTo(at, player),
      citizenId: task.assignee_citizen_id,
    };
  }

  /**
   * `rejected capacity` da ponte: o teto global dela bateu antes do teto do motor (convars
   * desalinhados; ver CONTRACT.md). Não é falha do NPC: a vaga da região sai da conta, o pedido
   * fica adiado (region_density_cap, motivo bridge_capacity) sem gastar tentativa, e só volta a
   * pedir depois de `bridgeCapacityRetryS` reais (pela viagem abstrata ou pelo retryDeferred).
   */
  private async deferForBridgeCapacity(u: Unit, task: TaskRow, causedBy: string): Promise<PhysicalState> {
    const params = task.params;
    const at = params.materialize_anchor ?? (await this.npcInfo(u.client, task.assignee_citizen_id, u.vt)).coords;
    const region = params.physical_region ?? (at ? this.density.regionOf(at) : 'unknown');
    const priority = at
      ? await this.requestPriority(u, task, at)
      : { playerTask: true, sliceProtagonist: false, distanceM: null, citizenId: task.assignee_citizen_id };
    const prev = params.materialize_deferred;
    const marker: DeferredMarker = {
      code: DENSITY_DEFERRED_CODE,
      reason: 'bridge_capacity',
      region,
      since: prev?.since ?? u.vt.toISOString(),
      at: u.vt.toISOString(),
      player_task: priority.playerTask,
      slice_protagonist: priority.sliceProtagonist,
      distance_m: priority.distanceM,
      not_before_real_ms: this.cfg.realNowMs() + this.cfg.bridgeCapacityRetryS * 1000,
      logged: true,
    };
    await this.patchParams(u, task, { materialize_deferred: marker });
    if (prev?.reason !== 'bridge_capacity') {
      this.deps.logger.warn(
        { alert: 'physical.bridge_capacity', task_id: task.id, citizen_id: task.assignee_citizen_id, region, caused_by: causedBy },
        'tarefas: ponte recusou materialize por capacidade; pedido adiado (alinhe lw_npc_max_physical ao teto do motor)',
      );
      await this.recordEvent(u.client, u.vt, 'task.materialize_deferred', causedBy, {
        task_id: task.id,
        citizen_id: task.assignee_citizen_id,
        code: DENSITY_DEFERRED_CODE,
        reason: 'bridge_capacity',
        region,
      });
    }
    return task.type === 'PICKUP_PLAYER' && task.status === 'en_route' ? 'none' : 'queued';
  }

  private async densityGate(u: Unit, task: TaskRow, at: Xyz, causedBy: string, priorityAt: Xyz = at): Promise<{ admitted: boolean; region: string }> {
    const priority = await this.requestPriority(u, task, priorityAt);
    const res = await this.density.admit(u.client, { taskId: task.id, citizenId: task.assignee_citizen_id, at, priority, vt: u.vt }, causedBy);
    if (res.admitted) return res;
    const prev = task.params.materialize_deferred;
    if (res.reason === 'busy') {
      // Região em avaliação por outra transação: só garante a reavaliação no próximo tick.
      this.deps.logger.debug({ task_id: task.id, region: res.region, caused_by: causedBy }, 'tarefas: teto da região em avaliação; tenta no próximo tick');
      if (!prev) {
        await this.patchParams(u, task, {
          materialize_deferred: {
            code: DENSITY_DEFERRED_CODE,
            region: res.region,
            since: u.vt.toISOString(),
            at: u.vt.toISOString(),
            player_task: priority.playerTask,
            slice_protagonist: priority.sliceProtagonist,
            distance_m: priority.distanceM,
          },
        });
      }
      return res;
    }
    const marker: DeferredMarker = {
      code: DENSITY_DEFERRED_CODE,
      reason: 'region_cap',
      region: res.region,
      since: prev?.since ?? u.vt.toISOString(),
      at: u.vt.toISOString(),
      player_task: priority.playerTask,
      slice_protagonist: priority.sliceProtagonist,
      distance_m: priority.distanceM,
      logged: true,
    };
    await this.patchParams(u, task, { materialize_deferred: marker });
    if (!prev || !prev.logged || prev.reason === 'bridge_capacity') {
      this.deps.logger.info(
        {
          task_id: task.id,
          citizen_id: task.assignee_citizen_id,
          region: res.region,
          code: res.code,
          occupants: res.occupants,
          ahead: res.ahead,
          max_per_region: this.density.cfg.maxPerRegion,
          caused_by: causedBy,
        },
        'tarefas: materialização adiada (teto da região)',
      );
      await this.recordEvent(u.client, u.vt, 'task.materialize_deferred', causedBy, {
        task_id: task.id,
        citizen_id: task.assignee_citizen_id,
        code: res.code,
        region: res.region,
        occupants: res.occupants,
        ahead: res.ahead,
        max_per_region: this.density.cfg.maxPerRegion,
        ...(res.releaseCandidate ? { release_candidate: res.releaseCandidate } : {}),
      });
    }
    return res;
  }

  /** Há comando físico (npc.*) pendente para o cidadão, gravado ou ainda nesta unidade? */
  private async physicalInFlight(u: Unit, citizenId: string): Promise<boolean> {
    if (u.commands.some((c) => c.type.startsWith('npc.') && (c.payload as { citizen_id?: string }).citizen_id === citizenId)) {
      return true;
    }
    const { rowCount } = await u.client.query(
      `SELECT 1 FROM bridge_commands
        WHERE status = 'pending' AND type LIKE 'npc.%' AND payload->>'citizen_id' = $1 LIMIT 1`,
      [citizenId],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Libera a materialização enfileirada do cidadão quando não há mais comando físico em voo.
   * `deferred`: comandos já decididos nesta transação mas ainda não gravados (handler de
   * resultado): contam como pendentes.
   */
  private async releaseQueued(
    client: PoolClient,
    citizenId: string,
    causedBy: string,
    sink?: (c: EnqueueInput) => void,
    deferred: readonly EnqueueInput[] = [],
  ): Promise<void> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM tasks
        WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')
          AND params->>'physical' = 'queued'
        ORDER BY created_at LIMIT 1`,
      [citizenId],
    );
    if (!rows[0]) return;
    const busy = await client.query(
      `SELECT 1 FROM bridge_commands WHERE status = 'pending' AND type LIKE 'npc.%' AND payload->>'citizen_id' = $1 LIMIT 1`,
      [citizenId],
    );
    if (busy.rowCount) return;
    if (deferred.some((c) => c.type.startsWith('npc.') && (c.payload as { citizen_id?: unknown }).citizen_id === citizenId)) return;
    await this.signal(client, rows[0].id, { kind: 'physical_free' }, `${causedBy}:free`, sink);
  }

  private async flush(u: Unit): Promise<void> {
    if (u.commands.length === 0) return;
    // Relógio antes dos comandos (world_clock → advisory do seq).
    await this.deps.clock.stamp(u.client, u.vt);
    if (u.sink) {
      for (const c of u.commands.splice(0)) u.sink(c);
      return;
    }
    for (const c of u.commands.splice(0)) logEnqueued(this.deps.logger, c, await enqueueCommand(u.client, c));
  }

  // -------------------------------------------------------------------------
  // Leituras auxiliares
  // -------------------------------------------------------------------------

  private target(p: TaskParams): ResolvedLocation | undefined {
    return p.pickup ?? p.destination;
  }

  private async predecessorEtaMinutes(u: Unit, task: TaskRow): Promise<number | undefined> {
    if (!task.depends_on_task_id) return undefined;
    const { rows } = await u.client.query<{ eta_virtual: Date | null; status: TaskStatus }>(
      'SELECT eta_virtual, status FROM tasks WHERE id = $1',
      [task.depends_on_task_id],
    );
    const p = rows[0];
    if (!p?.eta_virtual || TERMINAL.has(p.status)) return undefined;
    return Math.max(1, Math.round((p.eta_virtual.getTime() - u.vt.getTime()) / 60_000));
  }

  /** citizenid e número npwd do jogador (contrato v0.2: phone.send_message exige to_number). */
  private async playerPhone(client: PoolClient, citizenId: string | null): Promise<{ citizenid: string; phone_number: string } | null> {
    if (!citizenId) return null;
    const { rows } = await client.query<{ qbox_citizenid: string | null; phone_number: string | null }>(
      'SELECT qbox_citizenid, phone_number FROM citizens WHERE id = $1',
      [citizenId],
    );
    const r = rows[0];
    return r?.qbox_citizenid && r.phone_number ? { citizenid: r.qbox_citizenid, phone_number: r.phone_number } : null;
  }

  private async qboxId(client: PoolClient, citizenId: string | null): Promise<string | null> {
    if (!citizenId) return null;
    const { rows } = await client.query<{ qbox_citizenid: string | null }>('SELECT qbox_citizenid FROM citizens WHERE id = $1', [
      citizenId,
    ]);
    return rows[0]?.qbox_citizenid ?? null;
  }

  /**
   * Dados do NPC para comandos. `coords` = ponto lógico no instante virtual `at`: lugar,
   * coords ou, em deslocamento (ex.: trajeto da rotina, C4), o ponto interpolado do trajeto.
   */
  private async npcInfo(client: PoolClient, citizenId: string, at: Date) {
    const { rows } = await client.query<{
      first_name: string;
      phone_number: string | null;
      ped_model: string | null;
      x: number | null;
      y: number | null;
      z: number | null;
    }>(
      `SELECT c.first_name, c.phone_number, c.traits->>'ped_model' AS ped_model,
              coalesce(p.x, CASE WHEN c.logical_position->>'kind' = 'coords' THEN (c.logical_position->>'x')::float8 END) AS x,
              coalesce(p.y, CASE WHEN c.logical_position->>'kind' = 'coords' THEN (c.logical_position->>'y')::float8 END) AS y,
              coalesce(p.z, CASE WHEN c.logical_position->>'kind' = 'coords' THEN (c.logical_position->>'z')::float8 END) AS z
         FROM citizens c
         LEFT JOIN places p ON c.logical_position->>'kind' = 'at_place' AND p.id = (c.logical_position->>'place_id')::uuid
        WHERE c.id = $1`,
      [citizenId],
    );
    const v = await client.query<{ model: string; plate: string; color: string | null }>(
      `SELECT model, plate, color FROM vehicles WHERE owner_citizen_id = $1 AND state IN ('ok', 'damaged')
        ORDER BY created_at LIMIT 1`,
      [citizenId],
    );
    const r = rows[0];
    if (!r) throw new Error(`cidadão ${citizenId} não encontrado`);
    const veh = v.rows[0];
    let coords: Xyz | null = r.x !== null && r.y !== null && r.z !== null ? { x: r.x, y: r.y, z: r.z } : null;
    if (coords === null) {
      const pos = (await getCitizen(client, citizenId))?.logical_position;
      if (pos?.kind === 'in_transit') coords = await positionXyzAt(client, pos, at);
    }
    return {
      first_name: r.first_name,
      phone_number: r.phone_number,
      ped_model: r.ped_model,
      coords,
      // Contrato v0.2: color é {primary, secondary} (índices do GTA); a cor textual do motor não vai.
      vehicle: veh ? { model: veh.model, plate: veh.plate } : null,
    };
  }

  /**
   * Memória no formato da 0011 (kind/subject_ref). Idempotência = o índice memories_idem
   * (citizen_id, caused_by, kind, predicate, subject_ref): a mesma chave não duplica; uma
   * segunda memória do mesmo efeito precisa de caused_by, kind ou sujeito distintos.
   */
  /**
   * Posição lógica final do NPC depois da parte física da tarefa, com causa task:<id>, sem salto
   * e com DURAÇÃO REAL no histórico (revisão do #37):
   * - a viagem física começou no npc.materialize (materialized_at_virtual) ou, sem ele, na
   *   transição da tarefa para en_route; termina agora (vt);
   * - se o NPC estava num trajeto (rotina, ou a viagem abstrata da tarefa), sai dele pelo ponto
   *   interpolado no instante da partida física (é onde foi materializado) — nunca direto para o
   *   destino;
   * - dali, um in_transit com a partida real até o destino, fechado no destino (lugar ou coords).
   * Assim a rotina não "chega" depois ao destino antigo e o histórico tem velocidade plausível.
   */
  private async recordEndPosition(
    client: PoolClient,
    citizenId: string,
    taskId: string,
    target: { place_id?: string; xyz: Xyz },
    vt: Date,
  ): Promise<void> {
    const causedBy = `task:${taskId}`;
    const final: LogicalPosition = target.place_id
      ? { kind: 'at_place', place_id: target.place_id }
      : { kind: 'coords', x: target.xyz.x, y: target.xyz.y, z: target.xyz.z };
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    await client.query('SAVEPOINT lw_end_position');
    try {
      await (async () => {
        const citizen = await getCitizen(client, citizenId);
        let cur = citizen?.logical_position ?? null;
        if (cur && same(cur, final)) return;
        if (!cur) {
          await this.move(client, { citizenId, to: final, causedBy, expectedFrom: null, at: vt });
          return;
        }
        const departedMs = Math.min(await this.physicalStartMs(client, taskId, vt), vt.getTime() - 1000);
        if (cur.kind === 'in_transit') {
          if (final.kind === 'at_place' && cur.to === final.place_id && transitProgress(cur, vt) >= 1) {
            await this.move(client, { citizenId, to: final, causedBy, expectedFrom: cur, at: vt });
            return;
          }
          // Sai do trajeto pelo ponto interpolado na partida física (nunca antes da partida dele).
          const exitAt = new Date(Math.max(departedMs, Date.parse(cur.departed_at_virtual)));
          const point = await positionXyzAt(client, cur, exitAt);
          cur = (await this.move(client, { citizenId, to: { kind: 'coords', ...point }, causedBy, expectedFrom: cur, at: exitAt }))
            .citizen.logical_position!;
          if (same(cur, final)) return;
        }
        if (cur.kind === 'in_transit') return; // inalcançável: acabou de sair do trajeto
        const from = cur.kind === 'at_place' ? cur.place_id : { x: cur.x, y: cur.y, z: cur.z };
        const to = final.kind === 'at_place' ? final.place_id : target.xyz;
        if (same(from, to)) {
          if (!same(cur, final)) await this.move(client, { citizenId, to: final, causedBy, expectedFrom: cur, at: vt });
          return;
        }
        const vehicle = await client.query<{ id: string }>(
          `SELECT id FROM vehicles WHERE owner_citizen_id = $1 AND state IN ('ok', 'damaged') AND logical_position = $2::jsonb
            ORDER BY created_at LIMIT 1`,
          [citizenId, JSON.stringify(cur)],
        );
        const transit: LogicalPosition = {
          kind: 'in_transit',
          from,
          to,
          departed_at_virtual: new Date(departedMs).toISOString(),
          eta_virtual: vt.toISOString(),
          ...(vehicle.rows[0] ? { vehicle_id: vehicle.rows[0].id } : {}),
        };
        const r = await this.move(client, { citizenId, to: transit, causedBy, expectedFrom: cur, at: vt });
        await this.move(client, { citizenId, to: final, causedBy, expectedFrom: r.citizen.logical_position, at: vt });
      })();
      await client.query('RELEASE SAVEPOINT lw_end_position');
    } catch (err) {
      if (!(err instanceof CitizenInvariantError)) throw err;
      await client.query('ROLLBACK TO SAVEPOINT lw_end_position');
      await client.query('RELEASE SAVEPOINT lw_end_position');
      // Ex.: cidadão morto (ped_dead). A tarefa segue; registrado para conciliação.
      this.deps.logger.warn({ err, citizen_id: citizenId, task_id: taskId }, 'tarefas: posição final não gravada');
    }
  }

  /** Fallback de posição final para tarefa de deslocamento que FALHOU ou foi CANCELADA. */
  private async fallbackIfAborted(client: PoolClient, taskId: string, causedBy: string): Promise<void> {
    const { rows } = await client.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`, [taskId]);
    const task = rows[0];
    if (!task || (task.status !== 'failed' && task.status !== 'cancelled')) return;
    if (task.type !== 'PICKUP_PLAYER' && task.type !== 'DRIVE_TO') return;
    await this.fallbackEndPosition(new Unit(client, await this.deps.clock.peek(client)), task, causedBy);
  }

  /**
   * Posição final quando a ponte não reportou coords (revisão do #37), em ordem de fonte:
   * 1) coords do último npc.entity.state da própria tarefa (com o limite de plausibilidade);
   * 2) a âncora do npc.materialize;
   * 3) se ainda está no trajeto abstrato da própria tarefa, o ponto interpolado agora;
   * 4) senão, alerta end_position_unknown (a posição lógica fica como está).
   */
  private async fallbackEndPosition(u: Unit, task: TaskRow, causedBy: string): Promise<void> {
    const last = await u.client.query<{ x: number; y: number; z: number }>(
      `SELECT (payload->'coords'->>'x')::float8 AS x, (payload->'coords'->>'y')::float8 AS y,
              (payload->'coords'->>'z')::float8 AS z
         FROM world_events
        WHERE type = 'npc.entity.state' AND payload->>'task_id' = $1 AND payload ? 'coords'
        ORDER BY ingest_seq DESC LIMIT 1`,
      [task.id],
    );
    const seen = last.rows[0];
    if (seen) {
      const point = await this.plausibleBridgePoint(u, task, seen, causedBy);
      await this.recordEndPosition(u.client, task.assignee_citizen_id, task.id, { xyz: point }, u.vt);
      return;
    }
    // Âncora só se a entidade existiu (materialize_failed: nunca saiu de onde estava).
    if (task.params.materialize_anchor && task.params.ever_materialized) {
      await this.recordEndPosition(u.client, task.assignee_citizen_id, task.id, { xyz: task.params.materialize_anchor }, u.vt);
      return;
    }
    const citizen = await getCitizen(u.client, task.assignee_citizen_id);
    const pos = citizen?.logical_position;
    if (pos?.kind === 'in_transit' && citizen!.position_caused_by === `task:${task.id}`) {
      const point = await positionXyzAt(u.client, pos, u.vt);
      await this.move(u.client, {
        citizenId: citizen!.id,
        to: { kind: 'coords', ...point },
        causedBy: `task:${task.id}`,
        expectedFrom: pos,
        at: u.vt,
      });
      return;
    }
    // Sem episódio físico nem viagem abstrata própria: o NPC nunca saiu de onde estava.
    if (!task.params.ever_materialized) return;
    this.deps.logger.error({ alert: 'end_position_unknown', task_id: task.id, citizen_id: task.assignee_citizen_id }, 'tarefas: posição final desconhecida');
    await this.recordEvent(u.client, u.vt, 'task.end_position_unknown', causedBy, { task_id: task.id, citizen_id: task.assignee_citizen_id });
  }

  /**
   * moveCitizenTx. NÃO grava o relógio (ordem de locks: o relógio é o último lock da transação,
   * avançado no COMMIT pelos triggers adiados da 0006). O domínio de cidadão valida `at` contra
   * o relógio persistido com folga que cobre o atraso do checkpoint.
   */
  private async move(client: PoolClient, input: MoveCitizenInput) {
    return moveCitizenTx(client, input);
  }

  /** Início da parte física da tarefa (ms virtuais): materialize; senão, a entrada em en_route; senão, agora. */
  private async physicalStartMs(client: PoolClient, taskId: string, vt: Date): Promise<number> {
    const { rows } = await client.query<{ materialized: string | null; en_route: Date | null }>(
      `SELECT t.params->>'materialized_at_virtual' AS materialized,
              (SELECT tt.virtual_time FROM task_transitions tt
                WHERE tt.task_id = t.id AND tt.to_status = 'en_route' ORDER BY tt.id DESC LIMIT 1) AS en_route
         FROM tasks t WHERE t.id = $1`,
      [taskId],
    );
    const r = rows[0];
    if (r?.materialized) return Date.parse(r.materialized);
    if (r?.en_route) return r.en_route.getTime();
    return vt.getTime();
  }


  /** Memória pelo repositório do C1 (writeMemory: ON CONFLICT com alvo explícito memories_idem). */
  private async insertMemory(
    client: PoolClient,
    m: { citizen_id: string; content: string; source: string; importance: number; caused_by: string; virtual_time: Date; subject_ref: string },
  ): Promise<void> {
    await writeMemory(client, {
      citizen_id: m.citizen_id,
      kind: 'episodic',
      content: m.content,
      source: m.source,
      importance: m.importance,
      subject_ref: m.subject_ref,
      caused_by: m.caused_by,
      virtual_time: m.virtual_time.toISOString(),
    });
  }

  private async recordEvent(client: PoolClient, vt: Date, type: string, causedBy: string, payload: object): Promise<void> {
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
       VALUES (gen_random_uuid(), $1, $2, now(), $3, $4)`,
      [type, JSON.stringify(payload), vt, causedBy],
    );
  }
}
