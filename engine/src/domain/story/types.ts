import type { Logger } from 'pino';
import type { EnqueueInput } from '../../commands/outbox.js';
import type { CommandType, SceneOp } from '../../bridge/contract.js';
import type { PoolClient } from '../../db.js';
import type { PlannedTask } from '../agent/validate/types.js';
import type { DelegatedPlan } from '../../agent/delegation.js';

/**
 * Motor de cenas da história (roteiro v1 §4 e §10.4). Uma história é uma máquina de estados por
 * personagem, gravada em story_runs (migração 0049): o passo atual, o checkpoint e um rascunho
 * (`data`). Cada passo diz o que a ponte mostra quando se entra nele (operações de story.scene) e,
 * a cada gatilho (posição, tick, escolha), para onde vai. O motor decide; a ponte só executa.
 */

export const STORY_CAPABILITY = 'story';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type RunStatus = 'active' | 'completed' | 'skipped' | 'legacy';

export interface StoryRun {
  id: string;
  story: string;
  citizen_id: string;
  attempt: number;
  status: RunStatus;
  step: string;
  step_seq: number;
  step_entered_virtual: Date;
  step_entered_at: Date;
  checkpoint: string | null;
  data: Record<string, unknown>;
  /** citizenid do Qbox do jogador (para endereçar a cena). */
  qbox_citizenid: string;
}

/** O maior seq de cena que o cliente avisou ter rodado até o fim nesta tentativa (-1: nenhuma). */
export function sceneDoneSeq(run: Pick<StoryRun, 'data'>): number {
  const v = run.data['scene_done_seq'];
  return typeof v === 'number' && Number.isInteger(v) ? v : -1;
}

/** Como se chegou ao passo: começo, avanço normal, retomada depois de reconectar ou pulo do admin. */
export type EnterVia = 'start' | 'advance' | 'resume' | 'skip';

export type Trigger =
  | { kind: 'position'; coords: Vec3; inVehicle: boolean }
  /** Tick rápido: segundos REAIS desde que se entrou no passo. */
  | { kind: 'tick'; elapsedS: number; now: Date }
  | { kind: 'choice'; promptId: string; option: string };

/**
 * Como ficou a cena de entrada do passo atual (story.scene com a chave do passo): ainda na fila da ponte
 * (pending), aceita pelo cliente (shown), perdida (missed: failed, expirada, rejeitada ou shown:false) ou
 * sem cena (none).
 */
export type SceneStatus = 'pending' | 'shown' | 'missed' | 'none';

/** Resultado de um gatilho: o próximo passo, 'complete' (a história termina) ou null (fica). */
export type Next = string | 'complete' | null;

/** O que o passo pode usar do resto do motor. Tudo opcional fica de fora com a flag ou a capacidade desligada. */
export interface StoryServices {
  tasks: {
    insertPlan(
      client: PoolClient,
      input: {
        npc_citizen_id: string;
        requester_citizen_id: string;
        requester_label: string;
        decision_id: string | null;
        caused_by: string;
        transition_caused_by: string;
        plan: PlannedTask[];
      },
    ): Promise<string[]>;
    cancelTasks(client: PoolClient, ids: readonly string[], reason: 'requester_cancel', causedBy: string): Promise<unknown>;
  };
  /** Comitiva do governador (escolta): monta os carros de escolta atrás do motorista. */
  escort?: { afterPlan(client: PoolClient, plan: DelegatedPlan): Promise<void> };
  /** Conversa presencial (capacidade `talk`): o NPC materializado fala com legenda e boca. */
  talk: boolean;
  /** Relatório de transição do P7 (linhas da Helena); sem ele, o básico (caixa e pesquisa). */
  transitionReport?: (client: PoolClient, at: Date) => Promise<string[]>;
  /** Escala do relógio (virtual/real), para prazos das tarefas. */
  timeScale: number;
}

export interface StepEnv {
  client: PoolClient;
  run: StoryRun;
  /** Hora virtual do gatilho. */
  at: Date;
  causedBy: string;
  via: EnterVia;
  /** Rascunho da história (persistido no fim). */
  data: Record<string, unknown>;
  /** Operações da cena deste passo (uma story.scene no fim, se houver). */
  ops: SceneOp[];
  services: StoryServices;
  /** Como ficou a cena de entrada do passo atual (para reenviar só a cena que não chegou). */
  sceneStatus(): Promise<SceneStatus>;
  /** Outros comandos (ex.: npc.say do motorista), na mesma transação. */
  enqueue: <T extends CommandType>(input: EnqueueInput<T>) => void;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}

export interface StepDef {
  id: string;
  /** Checkpoint gravado ao entrar (roteiro §4.2: CP1 fim de P2, CP2 fim de P4, CP3 fim de P6). */
  checkpoint?: string;
  /** Passo onde se retoma depois de reconectar (o do último checkpoint, ou o começo). */
  resume: string;
  /** Passo para onde o admin pula (o próximo checkpoint). */
  skip?: string;
  /** Monta a cena do passo; devolver um passo encadeia direto para ele (ex.: sem motorista). */
  enter(env: StepEnv): Promise<Next | void>;
  react?(env: StepEnv, t: Trigger): Promise<Next>;
}

export interface StoryDef {
  story: string;
  first: string;
  steps: Record<string, StepDef>;
  /**
   * Ao terminar (completa ou pulada): limpa a cena e fecha o que o passo abriu. `trigger`: o que
   * encerrou (skip_all, restart, o gatilho do último passo...).
   */
  finish(env: StepEnv, status: 'completed' | 'skipped', trigger: string): Promise<void>;
  /** Personagem que já existia quando a história entrou (legacy): grava o que a história daria. */
  legacy?(env: StepEnv): Promise<void>;
  /** Reiniciar do admin: antes da tentativa nova, desfaz o que a anterior gravou (flags). */
  reset?(env: StepEnv): Promise<void>;
}
