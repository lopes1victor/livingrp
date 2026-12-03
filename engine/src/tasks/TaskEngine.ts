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
import { enqueueCommand, type CommandOutbox, type CommandResultContext, type EnqueueInput } from '../commands/outbox.js';
import type { PoolClient } from '../db.js';
import { notifyText } from '../domain/agent/index.js';
import {
  CitizenInvariantError,
  coordsSchema,
  getCitizen,
  moveCitizenTx,
  positionXyzAt,
  type LogicalPosition,
  type Xyz,
} from '../domain/citizens/index.js';
import { writeMemory } from '../domain/memory/index.js';
import type { NotifyTopic, PlannedTask, ResolvedContact, ResolvedLocation } from '../domain/agent/index.js';
import type { EventHandlerRegistry } from '../events/registry.js';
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

export interface TaskEngineConfig {
  /** LW_TASK_MAX_ATTEMPTS */
  maxAttempts: number;
  /** LW_WAIT_PLAYER_S: espera do jogador no embarque. */
  waitPlayerS: number;
  /** Raio de chegada do npc.drive_to (m). */
  arriveRadiusM: number;
  /** Modelo de ped quando citizens.traits.ped_model não existe. */
  defaultPedModel: string;
}

export const DEFAULT_TASK_ENGINE_CONFIG: TaskEngineConfig = {
  maxAttempts: 3,
  waitPlayerS: 300,
  arriveRadiusM: 15,
  defaultPedModel: 'a_m_y_business_01',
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

/** Unidade de trabalho de um sinal: acumula comandos e grava no fim. */
class Unit {
  readonly commands: EnqueueInput[] = [];
  constructor(
    readonly client: PoolClient,
    readonly vt: Date,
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

  constructor(
    private readonly deps: { clock: VirtualClock; logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'> },
    cfg: Partial<TaskEngineConfig> = {},
  ) {
    this.cfg = { ...DEFAULT_TASK_ENGINE_CONFIG, ...cfg };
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
    opts.ticks.register('fast', 'tasks:start_conditions', async (ctx) => {
      await this.evaluateStartConditions(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
    opts.ticks.register('slow', 'tasks:watchdog', async (ctx) => {
      await this.runWatchdog(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
  }

  async onEntityState(client: PoolClient, eventId: string, p: EventPayload<'npc.entity.state'>): Promise<SignalOutcome | null> {
    const { rows } = await client.query<{ assignee_citizen_id: string }>(
      'SELECT assignee_citizen_id FROM tasks WHERE id = $1',
      [p.task_id],
    );
    if (!rows[0] || rows[0].assignee_citizen_id !== p.citizen_id) {
      await this.recordEvent(client, await this.deps.clock.peek(client), 'task.signal_ignored', `event:${eventId}`, {
        task_id: p.task_id,
        reason: rows[0] ? 'citizen_mismatch' : 'unknown_task',
        signal: p.state,
      });
      return null;
    }
    return this.signal(client, p.task_id, { kind: 'entity', state: p.state, detail: p.detail }, `event:${eventId}`);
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
        await this.releaseQueued(ctx.client, (ctx.command.payload as { citizen_id: string }).citizen_id, `command:${ctx.command.id}`);
        return;
      }
    }
    // Condição do carro no dematerialize ok: o próximo materialize (retry) a repassa à ponte,
    // que aplica min(atual, pedido): o carro não volta com saúde cheia.
    if (ctx.command.type === 'npc.dematerialize' && ctx.result.status === 'ok') {
      // Onde a ponte apagou a entidade = posição lógica final (vence o destino planejado).
      const at = coordsSchema.safeParse(ctx.result.data.coords);
      if (at.success) {
        const citizenId = (ctx.command.payload as { citizen_id: string }).citizen_id;
        await this.recordEndPosition(ctx.client, citizenId, taskId, { xyz: at.data }, await this.deps.clock.peek(ctx.client));
      }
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
    await this.signal(ctx.client, taskId, signal, `command:${ctx.command.id}`);
    if (physicalCmd) {
      await this.releaseQueued(ctx.client, (ctx.command.payload as { citizen_id: string }).citizen_id, `command:${ctx.command.id}`);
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
    for (const t of ordered) {
      if (t.initial_status === 'accepted') await this.signal(client, ids[t.seq]!, { kind: 'start' }, `task:${ids[t.seq]}:accepted`);
    }
    return ordered.map((t) => ids[t.seq]!);
  }

  /** Aplica um sinal a uma tarefa (com cascata para sucessores) e grava os comandos no fim. */
  async signal(client: PoolClient, taskId: string, signal: Signal, causedBy: string): Promise<SignalOutcome> {
    const unit = new Unit(client, await this.deps.clock.peek(client));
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
        ORDER BY s.created_at`,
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
        ORDER BY chain_seq NULLS FIRST, created_at`,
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
    };
    let r = transition(view, signal, { maxAttempts: this.cfg.maxAttempts });
    // Sem posição lógica não há materialização: nunca no ponto do jogador nem em (0,0,0).
    if (!('ignored' in r) && r.effects.some((e) => e.kind === 'materialize')) {
      const npc = await this.npcInfo(u.client, task.assignee_citizen_id, u.vt);
      if (!npc.coords) r = { steps: ['failed'], failure: 'no_logical_position', effects: [{ kind: 'cancel_successors' }] };
    }
    if ('ignored' in r) {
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
    if (task.params.current_cmd !== currentBefore && task.params.current_cmd) patch.current_cmd = task.params.current_cmd;
    if ((task.params.retrying === true) !== view.retrying) patch.retrying = task.params.retrying === true;
    if (Object.keys(patch).length > 0) {
      await u.client.query('UPDATE tasks SET params = params || $2::jsonb WHERE id = $1', [taskId, JSON.stringify(patch)]);
      task.params = { ...task.params, ...patch };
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
      await u.client.query(`UPDATE tasks SET params = params || jsonb_build_object('physical', $2::text) WHERE id = $1`, [
        s.id,
        physical,
      ]);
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
      case 'materialize': {
        // Um comando físico em voo por cidadão (regra da ponte): se ainda há um (ex.: o
        // dematerialize da tarefa anterior), espera o resultado dele (sinal physical_free).
        if (await this.physicalInFlight(u, task.assignee_citizen_id)) return 'queued';
        const npc = await this.npcInfo(u.client, task.assignee_citizen_id, u.vt);
        const at = npc.coords;
        if (!at) throw new Error(`NPC ${task.assignee_citizen_id} sem posição lógica`); // barrado antes, em process()
        // Contrato v0.2: relevant_citizenid = jogador cujo escopo a ponte usa (o solicitante).
        const relevant = await this.qboxId(u.client, task.requester_citizen_id);
        if (!relevant) throw new Error(`tarefa ${task.id}: solicitante sem citizenid (relevant_citizenid)`);
        u.commands.push({
          type: 'npc.materialize',
          payload: {
            citizen_id: task.assignee_citizen_id,
            task_id: task.id,
            ped_model: npc.ped_model ?? this.cfg.defaultPedModel,
            relevant_citizenid: relevant,
            ...(npc.vehicle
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
        return 'materialize_sent';
      }
      case 'drive_to': {
        const target = this.target(params);
        if (!target) throw new Error(`tarefa ${task.id} sem destino`);
        const requester = task.type === 'PICKUP_PLAYER' ? await this.qboxId(u.client, task.requester_citizen_id) : null;
        u.commands.push({
          type: 'npc.drive_to',
          payload: {
            citizen_id: task.assignee_citizen_id,
            task_id: task.id,
            destination: target.coords,
            arrive_radius_m: this.cfg.arriveRadiusM,
            driving_style: e.careful ? 'careful' : 'normal',
            ...(requester ? { target_citizenid: requester } : {}),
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
          payload: { citizen_id: task.assignee_citizen_id, task_id: task.id },
          causedBy: `task:${task.id}`,
          idempotencyKey: key('npc.dematerialize'),
          taskId: task.id,
        });
        task.params.current_cmd = key('npc.dematerialize');
        return 'dematerialize_sent';
      case 'notice': {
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

  /** Libera a materialização enfileirada do cidadão quando não há mais comando físico em voo. */
  private async releaseQueued(client: PoolClient, citizenId: string, causedBy: string): Promise<void> {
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
    await this.signal(client, rows[0].id, { kind: 'physical_free' }, `${causedBy}:free`);
  }

  private async flush(u: Unit): Promise<void> {
    if (u.commands.length === 0) return;
    // Relógio antes dos comandos (world_clock → advisory do seq).
    await this.deps.clock.stamp(u.client, u.vt);
    for (const c of u.commands.splice(0)) await enqueueCommand(u.client, c);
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
   * Posição lógica final do NPC depois da parte física da tarefa, com causa task:<id>. Sem
   * salto: sai do lugar/ponto atual por um deslocamento (in_transit) que termina no destino;
   * se já estava em trajeto (rotina), o trajeto é interrompido no ponto e, sendo lugar,
   * fecha nele. Assim a rotina não "chega" depois ao destino antigo.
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
    const xyz: LogicalPosition = { kind: 'coords', x: target.xyz.x, y: target.xyz.y, z: target.xyz.z };
    await client.query('SAVEPOINT lw_end_position');
    try {
      await (async () => {
        const citizen = await getCitizen(client, citizenId);
        const cur = citizen?.logical_position ?? null;
        const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
        if (cur && same(cur, final)) return;
        if (!cur) {
          await moveCitizenTx(client, { citizenId, to: final, causedBy, expectedFrom: null });
          return;
        }
        if (cur.kind === 'in_transit') {
          if (final.kind === 'at_place' && cur.to === final.place_id) {
            await moveCitizenTx(client, { citizenId, to: final, causedBy, expectedFrom: cur });
            return;
          }
          const r = await moveCitizenTx(client, { citizenId, to: xyz, causedBy, expectedFrom: cur });
          if (final.kind === 'at_place') await moveCitizenTx(client, { citizenId, to: final, causedBy, expectedFrom: r.citizen.logical_position });
          return;
        }
        const from = cur.kind === 'at_place' ? cur.place_id : { x: cur.x, y: cur.y, z: cur.z };
        const to = final.kind === 'at_place' ? final.place_id : target.xyz;
        if (same(from, to)) {
          if (!same(cur, final)) await moveCitizenTx(client, { citizenId, to: final, causedBy, expectedFrom: cur });
          return;
        }
        const vehicle = await client.query<{ id: string }>(
          `SELECT id FROM vehicles WHERE owner_citizen_id = $1 AND state IN ('ok', 'damaged') AND logical_position = $2::jsonb
            ORDER BY created_at LIMIT 1`,
          [citizenId, JSON.stringify(cur)],
        );
        const departed = new Date(vt.getTime() - 60_000).toISOString();
        const transit: LogicalPosition = {
          kind: 'in_transit',
          from,
          to,
          departed_at_virtual: departed,
          eta_virtual: vt.toISOString(),
          ...(vehicle.rows[0] ? { vehicle_id: vehicle.rows[0].id } : {}),
        };
        const r = await moveCitizenTx(client, { citizenId, to: transit, causedBy, expectedFrom: cur });
        await moveCitizenTx(client, { citizenId, to: final, causedBy, expectedFrom: r.citizen.logical_position });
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
