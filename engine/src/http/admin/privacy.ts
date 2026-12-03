import type { CommandType, EventType } from '../../bridge/contract.js';

/**
 * Privacidade do painel admin: o que aparece SEM máscara é decidido por LISTA DE CAMPOS
 * PERMITIDOS (allowlist), por tipo de evento e de comando. Campo fora da lista — inclusive um
 * campo novo que a ponte passe a mandar amanhã (ex.: transcrição de voz) e qualquer campo de um
 * tipo desconhecido — sai mascarado. Para mostrar um campo novo, inclua-o aqui de propósito.
 *
 * Cada tipo declara `show` (sem máscara) e `hide` (mascarado). O teste
 * test/admin-privacy.test.ts percorre os schemas do contrato e exige que todo campo de todo
 * tipo esteja em exatamente uma das duas listas: um campo novo no contrato quebra o teste até
 * alguém decidir.
 *
 * Revelar tudo é ação explícita do operador (POST .../reveal, com nota no corpo) e vai para
 * admin_actions.
 */

export interface FieldPolicy {
  show: readonly string[];
  hide: readonly string[];
}

/** Código de máquina (snake_case, com sufixos `:x`): não carrega texto de pessoa. */
const CODE = /^[a-z0-9_]{1,64}(:[a-z0-9_.-]{1,64}){0,3}$/;

/** Campos que só aparecem se forem código de máquina (senão, mascarados como texto). */
const CODE_ONLY = new Set(['detail', 'reason']);

export const EVENT_FIELDS: Record<EventType, FieldPolicy> = {
  'player.loaded': { show: ['citizenid', 'coords', 'heading'], hide: ['name', 'phone_number'] },
  // reason vem do FiveM (texto livre do cliente): só código passa.
  'player.dropped': { show: ['citizenid'], hide: ['reason'] },
  'player.position': { show: ['citizenid', 'coords', 'heading', 'in_vehicle_net_id'], hide: [] },
  'phone.message.inbound': {
    show: ['from_citizenid', 'has_embed', 'npwd_conversation_id', 'npwd_message_id'],
    hide: ['from_number', 'to_number', 'text'],
  },
  'phone.call.inbound': { show: ['from_citizenid', 'outcome'], hide: ['from_number', 'to_number'] },
  'npc.entity.state': {
    show: [
      'citizen_id',
      'task_id',
      'command_id',
      'state',
      'coords',
      'heading',
      'state_seq',
      'speed_mps',
      'distance_remaining_m',
      'citizenid',
      'seat',
      'jump',
    ],
    // detail é código da ponte (stuck:..., recover:...): aparece só se for código.
    hide: ['detail'],
  },
};

export const COMMAND_FIELDS: Record<CommandType, FieldPolicy> = {
  'npc.materialize': {
    show: ['citizen_id', 'task_id', 'ped_model', 'relevant_citizenid', 'coords', 'heading', 'max_snap_m', 'vehicle'],
    hide: [],
  },
  'npc.drive_to': {
    show: [
      'citizen_id',
      'task_id',
      'destination',
      'arrive_radius_m',
      'driving_style',
      'target_citizenid',
      'passenger_citizenid',
      'park',
      'timeout_s',
    ],
    hide: [],
  },
  'npc.wait_for_player': { show: ['citizen_id', 'task_id', 'citizenid', 'timeout_s', 'seats'], hide: [] },
  'npc.dematerialize': { show: ['citizen_id', 'task_id', 'mode', 'timeout_s', 'away_hint'], hide: [] },
  // from_number é número de NPC (§4), público no jogo; o do jogador e o texto não.
  'phone.send_message': { show: ['from_number', 'to_citizenid'], hide: ['to_number', 'text'] },
  'phone.suggest_contact': { show: ['to_citizenid', 'number', 'display_name', 'avatar_url'], hide: [] },
  // reason é texto do motor (ex.: "salário"), mas pode citar pessoa: só código passa.
  'money.charge_player': { show: ['citizenid', 'account', 'amount_cents', 'idempotency_key'], hide: ['reason'] },
  'money.pay_player': { show: ['citizenid', 'account', 'amount_cents', 'idempotency_key'], hide: ['reason'] },
};

/** Campos de `data` no resultado (e na conciliação) de cada tipo. */
export const RESULT_DATA_FIELDS: Record<CommandType, FieldPolicy> = {
  'npc.materialize': { show: ['ped_net_id', 'vehicle_net_id', 'coords', 'heading', 'snapped_m'], hide: [] },
  'npc.drive_to': { show: ['coords', 'heading', 'parked', 'distance_m'], hide: [] },
  'npc.wait_for_player': { show: ['entered', 'seat'], hide: [] },
  'npc.dematerialize': { show: ['coords', 'heading', 'hidden', 'vehicle_condition'], hide: [] },
  'phone.send_message': { show: ['delivered', 'online', 'uncertain'], hide: [] },
  'phone.suggest_contact': { show: ['shown'], hide: [] },
  'money.charge_player': { show: ['charged', 'uncertain'], hide: [] },
  'money.pay_player': { show: ['paid', 'uncertain'], hide: [] },
};

/** Envelope do resultado gravado (StoredResult). `detail` é texto livre da ponte: só código passa. */
export const RESULT_ENVELOPE_FIELDS: FieldPolicy = { show: ['status', 'reported_at', 'source'], hide: ['detail'] };

/** Parâmetros de tarefa (TaskParams em src/tasks/TaskEngine.ts). */
export const TASK_PARAM_FIELDS: FieldPolicy = {
  show: [
    'requester_citizen_id',
    'pickup',
    'destination',
    'topic',
    'eta_minutes',
    'physical',
    'current_cmd',
    'retrying',
    'vehicle_condition',
  ],
  // requester_label é o nome do personagem; contact traz o telefone.
  hide: ['requester_label', 'contact'],
};

export function maskValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return `[oculto: ${[...value].length} caracteres]`;
  if (typeof value === 'number' || typeof value === 'boolean') return '[oculto]';
  return '[oculto]';
}

function maskPhone(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const digits = String(value).replace(/\D/g, '');
  return digits.length > 2 ? `•••${digits.slice(-2)}` : '•••';
}

const isPhoneKey = (key: string) => key === 'number' || key === 'phone' || key.endsWith('_number');

/** Aplica a política a um objeto: show passa, CODE_ONLY passa se for código, o resto é mascarado. */
export function applyPolicy(value: unknown, policy: FieldPolicy | undefined): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value === null ? null : maskValue(value);
  const show = new Set(policy?.show ?? []);
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (show.has(key)) out[key] = v;
    else if (CODE_ONLY.has(key) && typeof v === 'string' && CODE.test(v)) out[key] = v;
    else if (isPhoneKey(key)) out[key] = maskPhone(v);
    else out[key] = maskValue(v);
  }
  return out;
}

const eventPolicy = (type: string) => (EVENT_FIELDS as Record<string, FieldPolicy>)[type];
const commandPolicy = (type: string) => (COMMAND_FIELDS as Record<string, FieldPolicy>)[type];
const resultDataPolicy = (type: string) => (RESULT_DATA_FIELDS as Record<string, FieldPolicy>)[type];

export function maskEventPayload(type: string, payload: unknown): unknown {
  return applyPolicy(payload, eventPolicy(type));
}

export function maskCommandPayload(type: string, payload: unknown): unknown {
  return applyPolicy(payload, commandPolicy(type));
}

/** Resultado/conciliação gravados: envelope + data, cada um com sua lista. */
export function maskCommandResult(type: string, result: unknown): unknown {
  if (result === null || result === undefined) return result;
  if (typeof result !== 'object' || Array.isArray(result)) return maskValue(result);
  const { data, ...envelope } = result as Record<string, unknown>;
  const masked = applyPolicy(envelope, RESULT_ENVELOPE_FIELDS) as Record<string, unknown>;
  if (data !== undefined) masked.data = applyPolicy(data, resultDataPolicy(type));
  return masked;
}

export function maskTaskParams(params: unknown): unknown {
  return applyPolicy(params, TASK_PARAM_FIELDS);
}

/** Campos de pessoa de um JOGADOR (dados do Qbox). NPC é personagem do motor: aparece. */
export const PLAYER_PERSONAL_FIELDS = ['first_name', 'last_name', 'display_name', 'phone_number', 'birth_date'] as const;

export function maskPlayer<T extends { kind?: string }>(citizen: T): T {
  if (citizen.kind !== 'player') return citizen;
  const out: Record<string, unknown> = { ...citizen };
  for (const key of PLAYER_PERSONAL_FIELDS) {
    if (!(key in out)) continue;
    out[key] = key === 'phone_number' ? maskPhone(out[key]) : key === 'display_name' ? 'jogador (oculto)' : maskValue(out[key]);
  }
  return out as T;
}
