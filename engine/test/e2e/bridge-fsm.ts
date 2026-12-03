/**
 * Máquina de estados física da lw_bridge, portada de
 * resources/[livingworld]/lw_bridge/modules/physical/fsm.lua (main). MESMOS estados, transições
 * e `detail`. Se o fsm.lua mudar, mude aqui (é o que faz a FakeBridge recusar o que a ponte real
 * recusa — ex.: `npc.drive_to` enquanto o `npc.materialize` ainda está criando a entidade).
 */
export const S = {
  IDLE: 'idle',
  SPAWNING: 'spawning',
  STOPPED: 'stopped',
  DRIVING: 'driving',
  PARKING: 'parking',
  WAITING: 'waiting',
  CARRYING: 'carrying',
  DESPAWNING: 'despawning',
  FAILED: 'failed',
} as const;
export type PhysState = (typeof S)[keyof typeof S];

const HAS_ENTITY = new Set<PhysState>([S.STOPPED, S.DRIVING, S.PARKING, S.WAITING, S.CARRYING, S.DESPAWNING, S.FAILED]);
const USABLE = new Set<PhysState>([S.STOPPED, S.DRIVING, S.PARKING, S.WAITING, S.CARRYING]);
const MOVING = new Set<PhysState>([S.DRIVING, S.PARKING, S.CARRYING]);

export const hasEntity = (s: PhysState) => HAS_ENTITY.has(s);
export const isMoving = (s: PhysState) => MOVING.has(s);

export type CommandDecision =
  | { accept: true; next: PhysState; supersede: true; immediateOk?: string }
  | { accept: false; status: 'rejected'; detail: string };

const reject = (detail: string): CommandDecision => ({ accept: false, status: 'rejected', detail });
const accept = (next: PhysState, immediateOk?: string): CommandDecision => ({
  accept: true,
  next,
  supersede: true,
  ...(immediateOk ? { immediateOk } : {}),
});
const notUsable = (s: PhysState) => reject(s === S.IDLE ? 'not_materialized' : 'invalid_state');

/** M.on_command */
export function onCommand(state: PhysState, type: string, opts: { passenger?: boolean } = {}): CommandDecision {
  switch (type) {
    case 'npc.materialize':
      return state === S.IDLE || state === S.SPAWNING ? accept(S.SPAWNING) : reject('invalid_state');
    case 'npc.drive_to':
      if (!USABLE.has(state)) return notUsable(state);
      return accept(opts.passenger ? S.CARRYING : S.DRIVING);
    case 'npc.wait_for_player':
      if (!USABLE.has(state)) return notUsable(state);
      return accept(S.WAITING);
    case 'npc.dematerialize':
      if (state === S.IDLE || state === S.SPAWNING) return accept(S.IDLE, 'already_gone');
      return accept(S.DESPAWNING);
    default:
      return reject(state === S.IDLE ? 'not_materialized' : 'invalid_state');
  }
}

export interface EventOutcome {
  next: PhysState;
  emit?: string;
  detail?: string;
  /** detail do failed para o comando ativo */
  fail?: string;
  broken?: boolean;
  terminal?: boolean;
}

const fatal = (emit: string, failDetail: string) => (state: PhysState, detail?: string): EventOutcome => {
  if (state === S.DESPAWNING) return { next: S.DESPAWNING, emit, ...(detail ? { detail } : {}), broken: true, terminal: true };
  if (state === S.SPAWNING) return { next: S.IDLE, fail: 'spawn_error' };
  if (!HAS_ENTITY.has(state)) return { next: state };
  return { next: S.FAILED, emit, ...(detail ? { detail } : {}), fail: failDetail, broken: true, terminal: true };
};
const driveFailure = (failDetail: string, emitDetail?: string) => (state: PhysState): EventOutcome =>
  MOVING.has(state)
    ? { next: S.FAILED, emit: 'stuck', ...(emitDetail ? { detail: emitDetail } : {}), fail: failDetail, terminal: true }
    : { next: state };

const EVENTS: Record<string, (state: PhysState, detail?: string, ctx?: { broken?: boolean; terminal?: boolean }) => EventOutcome> = {
  spawned: (s) => (s === S.SPAWNING ? { next: S.STOPPED, emit: 'materialized' } : { next: s }),
  spawn_failed: (s) => (s === S.SPAWNING ? { next: S.IDLE } : { next: s }),
  near_destination: (s) => (s === S.DRIVING || s === S.CARRYING ? { next: S.PARKING } : { next: s }),
  arrived: (s, d) => (MOVING.has(s) ? { next: S.STOPPED, emit: 'arrived', ...(d ? { detail: d } : {}) } : { next: s }),
  deleted: (_s, d) => ({ next: S.IDLE, emit: 'dematerialized', ...(d ? { detail: d } : {}) }),
  player_entered: (s) => (s === S.WAITING ? { next: S.STOPPED } : { next: s }),
  wait_timeout: (s) => (s === S.WAITING ? { next: S.STOPPED } : { next: s }),
  ped_dead: fatal('ped_dead', 'ped_dead'),
  vehicle_destroyed: fatal('vehicle_destroyed', 'vehicle_destroyed'),
  stuck: driveFailure('stuck'),
  route_blocked: driveFailure('route_blocked', 'route_blocked'),
  vehicle_disabled: driveFailure('vehicle_disabled', 'vehicle_disabled'),
  player_dropped: (s) => {
    if (USABLE.has(s)) return { next: S.STOPPED, emit: 'player_unreachable', detail: 'dropped', fail: 'player_dropped' };
    if (s === S.SPAWNING) return { next: S.IDLE, fail: 'player_unreachable' };
    if (s === S.FAILED) return { next: S.FAILED, emit: 'player_unreachable', detail: 'dropped', fail: 'player_dropped' };
    return { next: s };
  },
  left_relevance: (s) => (HAS_ENTITY.has(s) ? { next: s, emit: 'left_relevance' } : { next: s }),
  deadline: (s, _d, ctx) => {
    if (USABLE.has(s)) return { next: S.STOPPED, fail: 'deadline' };
    if (s === S.DESPAWNING) return { next: ctx?.terminal || ctx?.broken ? S.FAILED : S.STOPPED, fail: 'deadline' };
    if (s === S.SPAWNING) return { next: S.IDLE, fail: 'deadline' };
    return { next: s, fail: 'deadline' };
  },
};

/** M.on_event */
export function onEvent(state: PhysState, event: string, detail?: string, ctx?: { broken?: boolean; terminal?: boolean }): EventOutcome {
  const f = EVENTS[event];
  return f ? f(state, detail, ctx) : { next: state };
}
