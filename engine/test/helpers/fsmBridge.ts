// Stub de ponte que modela a máquina de estados física da lw_bridge
// (resources/[livingworld]/lw_bridge/modules/physical/fsm.lua), até a FakeBridge do #21
// ganhar a FSM. Regras modeladas:
//  - cada comando é decidido NA CHEGADA, pelo estado atual do cidadão;
//  - npc.materialize só em IDLE/SPAWNING; a entidade só fica utilizável (STOPPED) depois
//    do lote (spawn assíncrono): drive_to no mesmo lote do materialize volta rejected;
//  - drive_to/wait_for_player só com a entidade utilizável (senão not_materialized/invalid_state);
//  - comando aceito encerra o ativo anterior com failed/superseded;
//  - dematerialize vale sempre; sem entidade responde ok already_gone.
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { CommandOutbox, WireCommand } from '../../src/commands/outbox.js';
import type { Pool } from '../../src/db.js';
import { ingestEvents } from '../../src/events/ingest.js';
import type { EventHandlerRegistry } from '../../src/events/registry.js';
import type { VirtualClock } from '../../src/clock/clock.js';

type State = 'idle' | 'spawning' | 'stopped' | 'driving' | 'waiting' | 'despawning' | 'failed';
const USABLE: ReadonlySet<State> = new Set(['stopped', 'driving', 'waiting']);

interface Npc {
  state: State;
  task_id?: string;
  active?: { id: string; type: string } | undefined;
}

export interface BridgeResult {
  id: string;
  type: string;
  status: 'ok' | 'failed' | 'rejected';
  detail?: string;
}

export class FsmBridge {
  private after = 0n;
  private readonly npcs = new Map<string, Npc>();
  /** Todos os resultados que a ponte reportou, em ordem. */
  readonly results: BridgeResult[] = [];

  constructor(
    private readonly deps: { pool: Pool; outbox: CommandOutbox; events: EventHandlerRegistry; logger: Logger; clock: VirtualClock },
    /** Cidadãos que esta ponte controla (outros comandos do banco compartilhado são ignorados). */
    private readonly citizens: ReadonlySet<string>,
  ) {}

  stateOf(citizenId: string): State {
    return this.npcs.get(citizenId)?.state ?? 'idle';
  }

  private npc(citizenId: string): Npc {
    let n = this.npcs.get(citizenId);
    if (!n) this.npcs.set(citizenId, (n = { state: 'idle' }));
    return n;
  }

  private async report(cmd: { id: string; type: string }, status: BridgeResult['status'], detail?: string, data: Record<string, unknown> = {}) {
    this.results.push({ id: cmd.id, type: cmd.type, status, ...(detail ? { detail } : {}) });
    await this.deps.outbox.report(cmd.id, { status, ...(detail ? { detail } : {}), data });
  }

  private async entity(citizenId: string, taskId: string, state: string, detail?: string): Promise<void> {
    await ingestEvents({ pool: this.deps.pool, registry: this.deps.events, logger: this.deps.logger, clock: this.deps.clock }, [
      {
        id: randomUUID(),
        type: 'npc.entity.state',
        occurred_at: new Date().toISOString(),
        payload: { citizen_id: citizenId, task_id: taskId, state, coords: { x: 0, y: 0, z: 0 }, heading: 0, ...(detail ? { detail } : {}) },
      },
    ]);
  }

  /** Accept: encerra o ativo anterior com failed/superseded. */
  private async accept(n: Npc, cmd: WireCommand, next: State): Promise<void> {
    const prev = n.active;
    n.active = { id: cmd.id, type: cmd.type };
    n.state = next;
    if (prev) await this.report(prev, 'failed', 'superseded');
  }

  /** Busca um lote de comandos (long-poll) e decide cada um na chegada. Depois do lote, os spawns concluem. */
  async pump(): Promise<number> {
    const batch = await this.deps.outbox.pending(this.after);
    const spawned: { citizen: string; cmd: WireCommand }[] = [];
    for (const cmd of batch) {
      this.after = BigInt(cmd.seq);
      const p = cmd.payload as { citizen_id?: string; task_id?: string };
      if (cmd.type === 'phone.send_message') {
        await this.report(cmd, 'ok', undefined, { delivered: true });
        continue;
      }
      if (!p.citizen_id || !p.task_id || !this.citizens.has(p.citizen_id)) continue;
      const n = this.npc(p.citizen_id);
      n.task_id = p.task_id;
      switch (cmd.type) {
        case 'npc.materialize':
          if (n.state !== 'idle' && n.state !== 'spawning') await this.report(cmd, 'rejected', 'invalid_state');
          else {
            await this.accept(n, cmd, 'spawning');
            spawned.push({ citizen: p.citizen_id, cmd });
          }
          break;
        case 'npc.drive_to':
        case 'npc.wait_for_player':
          if (!USABLE.has(n.state)) await this.report(cmd, 'rejected', n.state === 'idle' ? 'not_materialized' : 'invalid_state');
          else await this.accept(n, cmd, cmd.type === 'npc.drive_to' ? 'driving' : 'waiting');
          break;
        case 'npc.dematerialize':
          if (n.state === 'idle' || n.state === 'spawning') {
            await this.accept(n, cmd, 'idle');
            n.active = undefined;
            await this.report(cmd, 'ok', 'already_gone');
          } else {
            await this.accept(n, cmd, 'despawning');
          }
          break;
      }
    }
    // Spawns assíncronos concluem depois do lote.
    for (const s of spawned) {
      const n = this.npc(s.citizen);
      if (n.state !== 'spawning' || n.active?.id !== s.cmd.id) continue;
      n.state = 'stopped';
      n.active = undefined;
      await this.report(s.cmd, 'ok', undefined, { ped_net_id: 1 });
      await this.entity(s.citizen, (s.cmd.payload as { task_id: string }).task_id, 'materialized');
    }
    return batch.length;
  }

  /** Despawn concluído (entidade escondida e apagada). */
  async despawned(citizenId: string): Promise<void> {
    const n = this.npc(citizenId);
    if (n.state !== 'despawning' || !n.active) return;
    const cmd = n.active;
    n.state = 'idle';
    n.active = undefined;
    await this.report(cmd, 'ok', undefined, {
      coords: { x: 0, y: 0, z: 0 },
      heading: 0,
      hidden: true,
      vehicle_condition: { fuel_pct: 40, engine_health: 350, body_health: 600 },
    });
    await this.entity(citizenId, n.task_id!, 'dematerialized');
  }

  /** Chegou ao destino do drive_to ativo. */
  async arrive(citizenId: string): Promise<void> {
    const n = this.npc(citizenId);
    if (n.state !== 'driving' || !n.active) throw new Error(`arrive com ${n.state}`);
    const cmd = n.active;
    n.state = 'stopped';
    n.active = undefined;
    await this.report(cmd, 'ok', undefined, { coords: { x: 0, y: 0, z: 0 } });
    await this.entity(citizenId, n.task_id!, 'arrived');
  }

  /** O jogador entrou no carro durante o wait_for_player. */
  async board(citizenId: string): Promise<void> {
    const n = this.npc(citizenId);
    if (n.state !== 'waiting' || !n.active) throw new Error(`board com ${n.state}`);
    const cmd = n.active;
    n.state = 'stopped';
    n.active = undefined;
    await this.entity(citizenId, n.task_id!, 'player_entered_vehicle');
    await this.report(cmd, 'ok', undefined, { entered: true });
  }

  async leave(citizenId: string): Promise<void> {
    await this.entity(citizenId, this.npc(citizenId).task_id!, 'player_left_vehicle');
  }

  /** Degrau da escada de recuperação da ponte (progresso, não falha). */
  async stuckRecover(citizenId: string, step: number): Promise<void> {
    await this.entity(citizenId, this.npc(citizenId).task_id!, 'stuck', `recover:${step}`);
  }

  /** Stuck definitivo: entidade terminal (FAILED, só aceita dematerialize) + failed stuck do drive_to. */
  async stuckFinal(citizenId: string): Promise<void> {
    const n = this.npc(citizenId);
    if (n.state !== 'driving' || !n.active) throw new Error(`stuckFinal com ${n.state}`);
    const cmd = n.active;
    n.state = 'failed';
    n.active = undefined;
    await this.entity(citizenId, n.task_id!, 'stuck');
    await this.report(cmd, 'failed', 'stuck');
  }
}
