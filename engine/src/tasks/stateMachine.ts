// Máquina de estados das tarefas do agente (ADR 0004 §7.2/§7.3) — FUNÇÃO PURA.
// Recebe a tarefa e um sinal e devolve os passos (sequência de estados) e os efeitos que
// o TaskEngine deve aplicar, ou `ignored`. Nunca lança e nunca "ressuscita" tarefa terminal.
import { classifyNpcStateDetail, type NPC_ENTITY_STATES } from '../bridge/contract.js';

// CONFRONT (ADR 0013, AGR-02): a cena de briga do NPC contra o jogador; não é deslocamento.
export type TaskType = 'PICKUP_PLAYER' | 'DRIVE_TO' | 'NOTIFY_CONTACT' | 'CONFRONT';
export type TaskStatus = 'pending' | 'accepted' | 'en_route' | 'arrived' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
export type EntityState = (typeof NPC_ENTITY_STATES)[number];

export const TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);
export const ACTIVE: ReadonlySet<TaskStatus> = new Set(['accepted', 'en_route', 'arrived', 'in_progress']);

/** Situação física do NPC do ponto de vista da tarefa (gravada em tasks.params.physical). */
// 'queued' = a materialização espera o comando físico em voo do cidadão terminar (ex.: o
// dematerialize da tarefa anterior): a ponte só aceita um comando físico por cidadão.
// 'dematerialize_sent' = pedido enviado; só o resultado ok (ou o estado dematerialized) vira
// 'dematerialized' (sem entidade).
export type PhysicalState = 'none' | 'queued' | 'materialize_sent' | 'materialized' | 'dematerialize_sent' | 'dematerialized';

export interface TaskView {
  type: TaskType;
  status: TaskStatus;
  attempts: number;
  physical: PhysicalState;
  /** Retry físico em curso (dematerialize → materialize → drive_to, encadeado por resultados). */
  retrying?: boolean;
  /** NOTIFY_CONTACT: destinatário jogador (comando) ou NPC (memória, sem ponte). */
  contactKind?: 'player' | 'npc';
  /**
   * DRIVE_TO que termina ao chegar (params.complete_on_arrival): a perna de espera do executor do
   * atentado (DIR-05) conclui no ponto e passa a entidade à perna seguinte, sem aviso nem desembarque.
   */
  completeOnArrival?: boolean;
}

export type FailureReason =
  | 'timeout'
  | 'stuck'
  | 'vehicle_destroyed'
  | 'ped_dead'
  | 'npc_unavailable'
  | 'player_unreachable'
  | 'player_no_show'
  | 'materialize_failed'
  | 'command_deadline'
  | 'command_failed'
  | 'bridge_rejected'
  | 'not_delivered'
  | 'predecessor_failed'
  | 'requester_cancel'
  | 'contract_ended'
  | 'bridge_restart'
  | 'no_logical_position'
  // ADR 0013 §4.5: a cena de briga encerrou o deslocamento do NPC (a camada A recria depois).
  | 'interrupted_by_confront';

export type CommandResultSignal = {
  kind: 'command_result';
  command: 'npc.materialize' | 'npc.drive_to' | 'npc.wait_for_player' | 'npc.dematerialize' | 'phone.send_message';
  status: 'ok' | 'failed' | 'rejected';
  detail: string | null;
  data: Record<string, unknown>;
  /** phone.send_message: o aviso da própria NOTIFY_CONTACT ou uma mensagem de andamento. */
  purpose?: 'notify' | 'notice';
};

export type Signal =
  | { kind: 'activate' }
  | { kind: 'start' }
  /** coords: onde a ponte viu a entidade (ao desmaterializar, origem da volta à viagem abstrata). */
  | { kind: 'entity'; state: EntityState; detail?: unknown; coords?: { x: number; y: number; z: number } }
  /** Tick rápido: a posição lógica (abstrata) do NPC entrou no raio de materialização do jogador. */
  | { kind: 'approach' }
  | CommandResultSignal
  | { kind: 'requester_dropped' }
  | { kind: 'npc_unavailable' }
  | { kind: 'cancel'; reason: 'predecessor_failed' | 'requester_cancel' | 'contract_ended' }
  | { kind: 'deadline' }
  /** A cena de briga assumiu o NPC: encerra o deslocamento em curso (sem desmaterializar). */
  | { kind: 'interrupt'; reason: 'interrupted_by_confront' }
  /** A cena de briga terminou: conclui o CONFRONT e manda o NPC embora fora da visão. */
  | { kind: 'scene_end' }
  /** O comando físico em voo do cidadão terminou: a materialização enfileirada pode sair. */
  | { kind: 'physical_free' };

export type NoticeKind =
  | 'pickup_arrived'
  | 'pickup_waiting'
  | 'destination_arrived'
  | 'no_show'
  | 'stuck_failed'
  | 'delayed'
  // Falha física (bug 15): o jogador nunca fica sem resposta depois de "chego em 5 min".
  | 'failed_no_spawn'
  | 'failed_generic'
  // O passageiro desceu: o NPC avisa que terminou e que está liberado (bug 14).
  | 'ride_done';

export type Effect =
  /** PICKUP fora de cena: parte de onde está em in_transit até o embarque (C4); se já no raio, materializa. */
  | { kind: 'travel' }
  /** Episódio físico encerrado no caminho: volta à viagem abstrata (a partir de coords, se plausível). */
  | { kind: 'resume_travel'; coords?: { x: number; y: number; z: number } }
  /** Depois de perder a entidade: rematerializar só após intervalo mínimo e com histerese no raio. */
  | { kind: 'hold_rematerialize' }
  | { kind: 'materialize' }
  | { kind: 'drive_to'; careful: boolean }
  | { kind: 'wait_for_player' }
  | { kind: 'dematerialize'; mode?: 'when_hidden' | 'now' }
  | { kind: 'notice'; notice: NoticeKind }
  | { kind: 'notify_player' }
  | { kind: 'notify_npc' }
  | { kind: 'set_eta' }
  | { kind: 'attempt' }
  /** Grava a posição lógica final do NPC no destino da tarefa (a rotina não volta ao destino antigo). */
  | { kind: 'end_position' }
  | { kind: 'retry'; on: boolean }
  | { kind: 'physical'; state: PhysicalState }
  /** A ponte recusou o npc.materialize por capacidade (teto global dela): adia como o teto da região (F3-08). */
  | { kind: 'defer_materialize'; reason: 'bridge_capacity' }
  /** O npc.dematerialize de uma tarefa encerrada falhou: libera a vaga com alerta, sem deixar o episódio contando. */
  | { kind: 'dematerialize_failed'; detail: string | null }
  | { kind: 'vehicle_destroyed' }
  | { kind: 'cancel_successors' }
  | { kind: 'fail_other_npc_tasks' }
  | { kind: 'notice_failed' };

export type TransitionResult =
  | { steps: TaskStatus[]; failure?: FailureReason; effects: Effect[] }
  | { ignored: string };

export interface StateMachineConfig {
  /** LW_TASK_MAX_ATTEMPTS (padrão 3). */
  maxAttempts: number;
}

const isMovement = (t: TaskView) => t.type === 'PICKUP_PLAYER' || t.type === 'DRIVE_TO';
const physicallyPresent = (t: TaskView) => t.physical === 'materialize_sent' || t.physical === 'materialized';

/** Motivos de falha de deslocamento que o solicitante precisa saber (SMS), com o texto a usar. */
const FAILURE_NOTICE: Partial<Record<FailureReason, NoticeKind>> = {
  materialize_failed: 'failed_no_spawn',
  timeout: 'failed_generic',
  command_failed: 'failed_generic',
  command_deadline: 'failed_generic',
  bridge_rejected: 'failed_generic',
  bridge_restart: 'failed_generic',
  vehicle_destroyed: 'failed_generic',
};

/** Falha terminal com limpeza: avisa o solicitante, desmaterializa se presente e cancela os sucessores. */
function fail(t: TaskView, reason: FailureReason, extra: Effect[] = []): TransitionResult {
  const effects: Effect[] = [...extra];
  const failNotice = FAILURE_NOTICE[reason];
  if (failNotice && isMovement(t) && !effects.some((e) => e.kind === 'notice')) effects.push({ kind: 'notice', notice: failNotice });
  if (isMovement(t) && physicallyPresent(t)) effects.push({ kind: 'dematerialize' });
  effects.push({ kind: 'cancel_successors' });
  return { steps: ['failed'], failure: reason, effects };
}

function start(t: TaskView): TransitionResult {
  switch (t.type) {
    case 'PICKUP_PLAYER':
      // Fora de cena: viagem abstrata da posição lógica até o embarque (C4); npc.materialize só
      // quando entrar no raio do jogador (sinal 'approach' do tick rápido), e o drive_to depois
      // do materialize ok (encadeamento por resultados).
      if (t.physical !== 'materialized') return { steps: ['en_route'], effects: [{ kind: 'travel' }] };
      return { steps: ['en_route'], effects: [{ kind: 'drive_to', careful: false }, { kind: 'set_eta' }] };
    case 'DRIVE_TO': {
      // Comandos físicos ENCADEADOS pelos resultados (a ponte decide cada comando pela FSM no
      // momento em que chega: drive_to só é aceito com a entidade utilizável). Sem entidade:
      // só materialize; o drive_to sai quando ela existir (onMaterialized). Com entidade
      // (herdada do PICKUP): drive_to direto.
      return physicallyPresent(t) && t.physical === 'materialized'
        ? { steps: ['en_route'], effects: [{ kind: 'drive_to', careful: false }, { kind: 'set_eta' }] }
        : { steps: ['en_route'], effects: [{ kind: 'materialize' }, { kind: 'set_eta' }] };
    }
    case 'CONFRONT':
      return { ignored: 'CONFRONT não tem partida: nasce em andamento' };
    case 'NOTIFY_CONTACT':
      return t.contactKind === 'npc'
        ? { steps: ['in_progress', 'completed'], effects: [{ kind: 'notify_npc' }] }
        : { steps: ['in_progress'], effects: [{ kind: 'notify_player' }] };
  }
}

/** Entidade criada (resultado ok do materialize ou estado materialized): agora sim, drive_to. */
function onMaterialized(t: TaskView): TransitionResult {
  if (t.physical === 'materialize_sent' && isMovement(t) && t.status === 'en_route') {
    return t.retrying
      ? { steps: [], effects: [{ kind: 'physical', state: 'materialized' }, { kind: 'retry', on: false }, { kind: 'drive_to', careful: true }] }
      : { steps: [], effects: [{ kind: 'physical', state: 'materialized' }, { kind: 'drive_to', careful: false }] };
  }
  if (t.physical === 'materialized') return { ignored: 'entidade já materializada' };
  return { steps: [], effects: [{ kind: 'physical', state: 'materialized' }] };
}

/** PICKUP a caminho fora de cena (só ele volta à viagem abstrata). */
const abstractCapable = (t: TaskView) => t.type === 'PICKUP_PLAYER' && t.status === 'en_route';

/**
 * Entidade perdida sem a gente pedir (ponte reiniciada, safety_ttl...): PICKUP a caminho volta à
 * viagem abstrata contando tentativa; no limite, falha com o motivo dado.
 */
function lostEntity(t: TaskView, cfg: StateMachineConfig, reason: FailureReason, coords?: { x: number; y: number; z: number }): TransitionResult {
  if (t.attempts + 1 >= cfg.maxAttempts) return fail({ ...t, physical: 'dematerialized' }, reason, [{ kind: 'attempt' }, { kind: 'physical', state: 'dematerialized' }]);
  return {
    steps: [],
    effects: [
      { kind: 'attempt' },
      { kind: 'physical', state: 'dematerialized' },
      { kind: 'hold_rematerialize' },
      { kind: 'resume_travel', ...(coords ? { coords } : {}) },
    ],
  };
}

/**
 * Entidade apagada: com retry em curso, o próximo passo é materializar de novo. PICKUP a caminho
 * fora de retry volta à viagem abstrata. Deduplicado pelo episódio: só o primeiro sinal de fim
 * (com physical 'dematerialize_sent') fecha o episódio; o engine descarta resultados antigos.
 */
function onDematerialized(t: TaskView, cfg: StateMachineConfig, coords?: { x: number; y: number; z: number }, via: 'event' | 'result' = 'event'): TransitionResult {
  if (t.retrying && t.physical === 'dematerialize_sent' && isMovement(t) && t.status === 'en_route') {
    return { steps: [], effects: [{ kind: 'physical', state: 'dematerialized' }, { kind: 'materialize' }] };
  }
  if (abstractCapable(t) && t.physical === 'dematerialize_sent') {
    return { steps: [], effects: [{ kind: 'physical', state: 'dematerialized' }, { kind: 'resume_travel', ...(coords ? { coords } : {}) }] };
  }
  // Sumiu sem pedirmos (só por evento: ponte reiniciada, safety_ttl): volta ao abstrato com limite.
  if (abstractCapable(t) && t.physical === 'materialized' && via === 'event') return lostEntity(t, cfg, 'bridge_restart', coords);
  // Só marca "sem entidade" a partir de um estado com entidade ou pedido de apagar. Um
  // 'dematerialized' atrasado (do apagar anterior) não pode desfazer a materialização nova.
  if (t.physical === 'dematerialize_sent' || t.physical === 'materialized') {
    return { steps: [], effects: [{ kind: 'physical', state: 'dematerialized' }] };
  }
  return { ignored: `dematerialized com ${t.physical}` };
}

function arrived(t: TaskView): TransitionResult {
  if (!isMovement(t) || t.status !== 'en_route') return { ignored: `arrived em ${t.type}/${t.status}` };
  return t.type === 'PICKUP_PLAYER'
    ? { steps: ['arrived', 'in_progress'], effects: [{ kind: 'notice', notice: 'pickup_arrived' }, { kind: 'wait_for_player' }] }
    : t.completeOnArrival
      ? { steps: ['arrived', 'in_progress', 'completed'], effects: [] }
      : { steps: ['arrived', 'in_progress'], effects: [{ kind: 'notice', notice: 'destination_arrived' }] };
}

function pickupBoarded(t: TaskView): TransitionResult {
  if (t.type !== 'PICKUP_PLAYER' || t.status !== 'in_progress') return { ignored: `embarque em ${t.type}/${t.status}` };
  return { steps: ['completed'], effects: [] };
}

function noShow(t: TaskView): TransitionResult {
  if (t.type !== 'PICKUP_PLAYER' || t.status !== 'in_progress') return { ignored: `no-show em ${t.type}/${t.status}` };
  return fail(t, 'player_no_show', [{ kind: 'notice', notice: 'no_show' }]);
}

/** Detalhes de falha do drive_to que significam "preso" (contrato v0.2): entidade terminal. */
const STUCK_DETAILS: ReadonlySet<string> = new Set(['stuck', 'route_blocked', 'vehicle_disabled']);

/**
 * drive_to falhou por stuck definitivo: a entidade da ponte é terminal (só aceita
 * dematerialize). Retry, se houver tentativa, encadeado pelos resultados:
 * dematerialize ok → materialize → materialized → drive_to careful.
 */
function stuckFailure(t: TaskView, cfg: StateMachineConfig): TransitionResult {
  if (t.attempts + 1 < cfg.maxAttempts) {
    return {
      steps: [],
      effects: [{ kind: 'attempt' }, { kind: 'retry', on: true }, { kind: 'notice', notice: 'delayed' }, { kind: 'dematerialize' }],
    };
  }
  return fail(t, 'stuck', [{ kind: 'attempt' }, { kind: 'notice', notice: 'stuck_failed' }]);
}

function commandFailure(t: TaskView, s: CommandResultSignal, cfg?: StateMachineConfig): TransitionResult {
  if (s.status === 'rejected') return fail(t, 'bridge_rejected');
  if (s.detail === 'deadline') return fail(t, 'command_deadline');
  if (s.detail === 'bridge_restart') {
    // Ponte reiniciada: a entidade não existe mais. PICKUP a caminho volta ao deslocamento
    // abstrato (com limite de tentativas); o resto falha. Uma queda gera DOIS sinais do mesmo
    // episódio (evento dematerialized{bridge_restart} no start e este resultado na reentrega):
    // se o evento já fechou o episódio (physical 'dematerialized'), este é ignorado.
    if (cfg && abstractCapable(t)) {
      if (t.physical === 'dematerialized' || t.physical === 'none') return { ignored: 'bridge_restart: episódio físico já encerrado' };
      return lostEntity(t, cfg, 'bridge_restart');
    }
    return fail(t, 'bridge_restart');
  }
  if (cfg && s.detail && STUCK_DETAILS.has(s.detail)) return stuckFailure(t, cfg);
  return fail(t, 'command_failed');
}

function commandResult(t: TaskView, s: CommandResultSignal, cfg: StateMachineConfig): TransitionResult {
  switch (s.command) {
    case 'npc.materialize':
      if (s.status === 'ok') return onMaterialized(t);
      if (!isMovement(t) || !ACTIVE.has(t.status)) return { ignored: `materialize ${s.status} em ${t.status}` };
      // Teto global da ponte (rede de segurança; quem manda é o teto do motor): não é falha do
      // NPC. Adia (region_density_cap, motivo bridge_capacity) sem gastar tentativa.
      if (s.status === 'rejected' && s.detail === 'capacity') {
        return { steps: [], effects: [{ kind: 'defer_materialize', reason: 'bridge_capacity' }] };
      }
      if (t.attempts + 1 < cfg.maxAttempts) {
        return { steps: [], effects: [{ kind: 'attempt' }, { kind: 'physical', state: 'none' }, { kind: 'materialize' }] };
      }
      // Grava 'none', como o stuck grava 'dematerialized'. Sem isso, a tarefa terminal ficaria
      // em 'materialize_sent' e ocuparia uma vaga da região por 24 h (revisão do #55).
      return fail({ ...t, physical: 'none' }, 'materialize_failed', [{ kind: 'physical', state: 'none' }]);
    case 'npc.drive_to':
      if (t.status !== 'en_route') return { ignored: `resultado de drive_to em ${t.status}` };
      return s.status === 'ok' ? arrived(t) : commandFailure(t, s, cfg);
    case 'npc.wait_for_player':
      if (t.type !== 'PICKUP_PLAYER' || t.status !== 'in_progress') return { ignored: `wait_for_player em ${t.status}` };
      if (s.status === 'ok') return s.data.entered === true ? pickupBoarded(t) : noShow(t);
      // O contrato v0 não fixa como a ponte devolve o timeout: `failed`/`timeout` = no-show.
      if (s.status === 'failed' && s.detail === 'timeout') return noShow(t);
      return commandFailure(t, s);
    case 'npc.dematerialize':
      // Só um ok do comando corrente (o engine descarta os antigos) marca "sem entidade".
      if (s.status !== 'ok') {
        // Tarefa encerrada esperando o apagar: o episódio acaba aqui, com alerta. Sem isso, ela
        // contaria como 'dematerialize_sent' no teto da região por 24 h (revisão do #55).
        if (TERMINAL.has(t.status) && t.physical === 'dematerialize_sent') {
          return { steps: [], effects: [{ kind: 'physical', state: 'none' }, { kind: 'dematerialize_failed', detail: s.detail }] };
        }
        return { ignored: `dematerialize ${s.status}` };
      }
      {
        const c = s.data.coords as { x?: unknown; y?: unknown; z?: unknown } | undefined;
        const coords = c && typeof c.x === 'number' && typeof c.y === 'number' && typeof c.z === 'number' ? { x: c.x, y: c.y, z: c.z } : undefined;
        return onDematerialized(t, cfg, coords, 'result');
      }
    case 'phone.send_message':
      if (s.purpose === 'notify') {
        if (t.type !== 'NOTIFY_CONTACT' || t.status !== 'in_progress') return { ignored: `notify em ${t.status}` };
        return s.status === 'ok' && s.data.delivered === true
          ? { steps: ['completed'], effects: [] }
          : { steps: ['failed'], failure: 'not_delivered', effects: [] };
      }
      // Mensagem de andamento: a tarefa segue; só registra a falha.
      return s.status === 'ok' ? { ignored: 'aviso de andamento entregue' } : { steps: [], effects: [{ kind: 'notice_failed' }] };
  }
}

function entity(t: TaskView, state: EntityState, cfg: StateMachineConfig, detail?: unknown, coords?: { x: number; y: number; z: number }): TransitionResult {
  switch (state) {
    case 'materialized':
      return onMaterialized(t);
    case 'dematerialized':
      return onDematerialized(t, cfg, coords, 'event');
    case 'en_route':
      return t.status === 'accepted' && isMovement(t) ? { steps: ['en_route'], effects: [] } : { ignored: `en_route em ${t.status}` };
    case 'arrived':
      return arrived(t);
    case 'player_entered_vehicle':
      return pickupBoarded(t);
    case 'player_left_vehicle':
      if (t.type === 'PICKUP_PLAYER' && t.status === 'completed' && t.physical === 'materialized') {
        return { steps: [], effects: [{ kind: 'notice', notice: 'ride_done' }, { kind: 'dematerialize' }] };
      }
      if (t.type !== 'DRIVE_TO' || t.status !== 'in_progress') return { ignored: `desembarque em ${t.type}/${t.status}` };
      return { steps: ['completed'], effects: [{ kind: 'end_position' }, { kind: 'notice', notice: 'ride_done' }, { kind: 'dematerialize' }] };
    case 'stuck': {
      // Contrato v0.2: 'recover:N' é progresso da escada de recuperação da PONTE (não mandar
      // comando: reiniciaria a escada). Stuck definitivo acompanha o failed do drive_to, e quem
      // decide é esse resultado (commandFailure → stuckFailure). O evento só registra.
      const d = classifyNpcStateDetail(detail);
      return d.kind === 'recover'
        ? { ignored: `stuck recover:${d.step}${d.skipped ? ':skipped' : ''} (recuperação da ponte)` }
        : { ignored: 'stuck definitivo: decide o failed do comando' };
    }
    case 'vehicle_destroyed':
      if (!isMovement(t)) return { ignored: 'vehicle_destroyed sem deslocamento' };
      return fail(t, 'vehicle_destroyed', [{ kind: 'vehicle_destroyed' }]);
    case 'ped_dead':
      return fail(t, 'ped_dead', [{ kind: 'fail_other_npc_tasks' }]);
    case 'player_unreachable':
      return requesterGone(t);
    case 'left_relevance':
      // Contrato v0.2: a entidade saiu do escopo de todos os jogadores e fica CONGELADA na
      // ponte. PICKUP a caminho: desmaterializa (encadeado: dematerialize ok → volta à viagem
      // abstrata → no raio, materialize → materialized → drive_to), contando tentativa e com
      // histerese; no limite, failed(materialize_failed). Nos outros estados só registra.
      if (!abstractCapable(t) || (t.physical !== 'materialized' && t.physical !== 'materialize_sent')) {
        return { ignored: `left_relevance (entidade congelada) em ${t.type}/${t.status}/${t.physical}` };
      }
      if (t.attempts + 1 >= cfg.maxAttempts) return fail(t, 'materialize_failed', [{ kind: 'attempt' }]);
      return { steps: [], effects: [{ kind: 'attempt' }, { kind: 'dematerialize' }, { kind: 'hold_rematerialize' }] };
  }
}

function requesterGone(t: TaskView): TransitionResult {
  if (!isMovement(t) || !['en_route', 'arrived', 'in_progress'].includes(t.status)) {
    return { ignored: `solicitante inacessível em ${t.type}/${t.status}` };
  }
  return fail(t, 'player_unreachable');
}

export function transition(t: TaskView, s: Signal, cfg: StateMachineConfig): TransitionResult {
  if (TERMINAL.has(t.status)) {
    // Resultado físico atrasado ainda atualiza a situação física (sem transição).
    // Corrida só de busca (M4): o PICKUP concluiu ao embarcar e o passageiro desce sem sucessor; o carro
    // ainda está no mundo e precisa ser liberado (aviso + dematerialize), senão fica parado.
    const pickupRideEnd = s.kind === 'entity' && s.state === 'player_left_vehicle' && t.type === 'PICKUP_PLAYER' &&
      t.status === 'completed' && t.physical === 'materialized';
    if (pickupRideEnd || (s.kind === 'entity' && (s.state === 'dematerialized' || s.state === 'materialized')) ||
        (s.kind === 'command_result' && s.command === 'npc.dematerialize')) {
      const r = s.kind === 'entity' ? entity(t, s.state, cfg, s.detail, s.coords) : commandResult(t, s, cfg);
      return r;
    }
    return { ignored: `tarefa já terminal (${t.status})` };
  }
  switch (s.kind) {
    case 'activate': {
      if (t.status !== 'pending') return { ignored: `ativação em ${t.status}` };
      const st = start({ ...t, status: 'accepted' });
      if ('ignored' in st) return st;
      return { steps: ['accepted', ...st.steps], effects: st.effects };
    }
    case 'start':
      return t.status === 'accepted' ? start(t) : { ignored: `start em ${t.status}` };
    case 'entity':
      return entity(t, s.state, cfg, s.detail, s.coords);
    case 'approach':
      if (!abstractCapable(t)) return { ignored: `approach em ${t.type}/${t.status}` };
      if (t.physical !== 'none' && t.physical !== 'dematerialized') return { ignored: `approach com physical=${t.physical}` };
      // Só o materialize: o drive_to sai no materialize ok (onMaterialized).
      return { steps: [], effects: [{ kind: 'materialize' }] };
    case 'command_result':
      return commandResult(t, s, cfg);
    case 'requester_dropped':
      return requesterGone(t);
    case 'npc_unavailable':
      return fail(t, 'npc_unavailable');
    case 'cancel': {
      const effects: Effect[] = [];
      if (isMovement(t) && physicallyPresent(t)) effects.push({ kind: 'dematerialize' });
      effects.push({ kind: 'cancel_successors' });
      return { steps: ['cancelled'], failure: s.reason, effects };
    }
    case 'deadline':
      return fail(t, 'timeout');
    case 'interrupt':
      // Só o deslocamento em curso. A entidade fica no mundo para a cena (nada de dematerialize).
      return isMovement(t) ? { steps: ['failed'], failure: s.reason, effects: [{ kind: 'cancel_successors' }] } : { ignored: `interrupt em ${t.type}` };
    case 'scene_end':
      return t.type === 'CONFRONT' && t.status === 'in_progress'
        ? { steps: ['completed'], effects: [{ kind: 'dematerialize', mode: 'when_hidden' }] }
        : { ignored: `scene_end em ${t.type}/${t.status}` };
    case 'physical_free':
      return t.physical === 'queued' && isMovement(t) && t.status === 'en_route'
        ? { steps: [], effects: [{ kind: 'materialize' }] }
        : { ignored: `physical_free com ${t.physical}/${t.status}` };
  }
}
