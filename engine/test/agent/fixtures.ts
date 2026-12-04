import type { AgentContext } from '../../src/domain/agent/context.js';
import type { Intent } from '../../src/domain/agent/intent.js';
import {
  DEFAULT_VALIDATOR_CONFIG,
  type NpcSnapshot,
  type RequesterSnapshot,
  type ResolvedContact,
  type ResolvedIntent,
  type ResolvedLocation,
  type ValidatorConfig,
} from '../../src/domain/agent/validate/types.js';

export const NOW = '2026-12-03T14:00:00.000Z';
export const CARLOS = '00000000-0000-4000-8000-00000000c001';
export const PLAYER = '00000000-0000-4000-8000-00000000a001';
export const OTHER_PLAYER = '00000000-0000-4000-8000-00000000a002';

export function makeContext(text: string, over: Partial<AgentContext> = {}): AgentContext {
  return {
    npc: { citizen_id: CARLOS, display_name: 'Carlos', persona: { summary: 'Motorista calmo e pontual.' } },
    now_virtual: NOW,
    self_state: { activity: 'aguardando', logical_place_label: 'Garagem', on_shift: true, vehicle_ok: true },
    active_tasks: [],
    requester: { known_as: 'Chefe', relationship: 'empregador' },
    memories: [],
    recent_dialogue: [],
    message: { text, received_at: NOW },
    ...over,
  };
}

// Coordenadas de teste (não são do jogo): ~1,2 km entre a garagem e a prefeitura.
export const CITY_HALL: ResolvedLocation = {
  kind: 'place',
  place_id: '00000000-0000-4000-8000-0000000000p1',
  code: 'city_hall',
  label: 'Prefeitura',
  coords: { x: 1000, y: 0, z: 0 },
  heading: 0,
};
export const REQUESTER_HOME: ResolvedLocation = {
  kind: 'place',
  place_id: '00000000-0000-4000-8000-0000000000p2',
  code: 'home:player',
  label: 'casa do Chefe',
  coords: { x: 3000, y: 0, z: 0 },
  heading: 0,
};
export const FAR_AWAY: ResolvedLocation = {
  kind: 'place',
  place_id: '00000000-0000-4000-8000-0000000000p3',
  code: 'far',
  label: 'Lugar Distante',
  coords: { x: 90_000, y: 0, z: 0 },
  heading: 0,
};
export const WIFE: ResolvedContact = { kind: 'player', citizenid: 'QB0002', phone_number: '555-0142', label: 'Dona Ana' };

export function makeSnap(over: Partial<NpcSnapshot> = {}): NpcSnapshot {
  return {
    citizen_id: CARLOS,
    display_name: 'Carlos',
    status: 'alive',
    activity: { name: 'aguardando', interruptible: true },
    on_shift: true,
    shift_ends_at: '2026-12-03T20:00:00.000Z',
    logical_position: { x: 0, y: 0, z: 0 },
    logical_place_label: 'Garagem',
    vehicle: { vehicle_id: 'veh-1', state: 'ok' },
    tasks: [],
    employer_citizen_id: PLAYER,
    reservation_wage_cents_per_day: 20_000,
    ...over,
  };
}

export function makeReq(over: Partial<RequesterSnapshot> = {}): RequesterSnapshot {
  return {
    citizen_id: PLAYER,
    label: 'chefe',
    known_contact: true,
    has_active_contract: true,
    online: true,
    turns_last_minute: 1,
    ...over,
  };
}

// Sem o sobreaviso do patrão (bug 2): os testes antigos exercitam o R03/hora extra; os do bug 2 ligam ON_CALL_CFG.
export const CFG: ValidatorConfig = { ...DEFAULT_VALIDATOR_CONFIG, employerOnCall: false };
export const ON_CALL_CFG: ValidatorConfig = { ...DEFAULT_VALIDATOR_CONFIG, employerOnCall: true };

/** Atalho: intenção com defaults do schema aplicados. */
export function intent(i: Record<string, unknown>): Intent {
  return { urgency: 'normal', when: { type: 'now' }, ...i } as Intent;
}

export function resolved(i: Record<string, unknown>, extra: Omit<ResolvedIntent, 'intent'> = {}): ResolvedIntent {
  return { intent: intent(i), ...extra };
}
