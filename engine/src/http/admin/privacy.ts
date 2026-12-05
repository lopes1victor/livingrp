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

/**
 * Códigos de `detail` CONHECIDOS (lista fechada, docs/CONTRACT.md §1 e §2 + os que o motor
 * grava). Só eles aparecem em claro; qualquer outro texto, mesmo com cara de código
 * (`fulano_tal:senha_123`), sai mascarado. Código novo da ponte: inclua aqui.
 */
export const KNOWN_DETAIL_CODES: ReadonlySet<string> = new Set([
  // comuns (envelope, ponte)
  'invalid_command', 'invalid_command_id', 'invalid_seq', 'invalid_type', 'invalid_payload', 'invalid_deadline',
  'not_implemented', 'unknown_command_type', 'bridge_internal_error', 'deadline',
  // finalizados pelo motor
  'execution_timeout', 'money_retention', 'handler_error', 'citizen_dead',
  // físicos (npc.*) e npc.entity.state
  'superseded', 'not_materialized', 'invalid_state', 'bridge_restart', 'entity_lost', 'ped_left_vehicle', 'dropped',
  'safety_ttl', 'forced', 'now', 'double_parked', 'recover', 'stuck', 'route_blocked', 'vehicle_disabled',
  'vehicle_destroyed', 'ped_dead', 'player_dropped', 'player_unreachable', 'no_vehicle', 'passenger_aboard',
  'already_gone', 'spawn_error', 'no_hidden_spawn', 'probe_timeout', 'missing_coords', 'coords_out_of_map',
  'destination_coords_out_of_map', 'model_not_allowed', 'plate_conflict', 'plate_check_unavailable',
  'vehicle_type_unknown', 'capacity', 'invalid_citizen_id', 'invalid_task_id', 'invalid_coords', 'invalid_heading',
  'invalid_max_snap_m', 'invalid_vehicle', 'invalid_plate', 'invalid_color', 'invalid_condition',
  'invalid_relevant_citizenid', 'invalid_arrive_radius_m', 'invalid_driving_style', 'invalid_target_citizenid',
  'invalid_passenger_citizenid', 'invalid_protect_citizenid', 'invalid_park', 'invalid_timeout_s', 'invalid_seats', 'invalid_mode',
  // dinheiro
  'invalid_citizenid', 'invalid_account', 'invalid_amount', 'amount_not_multiple_of_100', 'amount_over_limit',
  'invalid_reason', 'invalid_idempotency_key', 'idempotency_key_conflict', 'player_offline', 'insufficient_funds',
  'balance_unavailable', 'qbx_refused', 'unknown_after_restart', 'adapter_error',
  // telefone
  'unknown_from_number', 'invalid_to_number', 'to_number_mismatch', 'text_empty', 'text_too_long', 'text_invalid',
  'npwd_unavailable', 'npwd_error', 'unknown_number', 'invalid_display_name', 'invalid_avatar_url', 'client_timeout',
  // justiça (ADR 0009, etapa 1)
  'no_legal_basis', 'target_is_player', 'target_absent', 'below_request_min', 'case_not_open',
  // justiça (ADR 0009, etapa 2)
  'target_lost', 'recipient_in_custody', 'basis_expired', 'in_custody',
  // escolta do governador (extensão escort do contrato)
  'leader_gone', 'escort_lost', 'leader_not_materialized', 'invalid_leader_citizen_id', 'invalid_follow_citizen_id',
  'invalid_distance_m',
  // polícia física, Leva 1 (extensão patrol: npc.patrol, npc.stop_target)
  'target_not_materialized', 'target_fled', 'lost_sight', 'stopped', 'invalid_waypoints', 'invalid_target',
  'invalid_stop_distance_m', 'invalid_flee_distance_m', 'invalid_lose_sight_s', 'invalid_siren', 'reenter_failed',
  // briga no mundo (capacidade confront: npc.confront, ADR 0013 §7.1)
  'in_vehicle', 'target_not_found', 'too_far', 'aggression_disabled',
]);

/** Sufixos `:<sub>` conhecidos (spawn_error:vehicle, recover:3:skipped) além de dígitos. */
const KNOWN_DETAIL_SUFFIXES: ReadonlySet<string> = new Set(['vehicle', 'plate', 'ped', 'seat', 'skipped']);

/** `detail` só aparece se o código base E cada sufixo forem conhecidos. */
export function isKnownDetail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 100) return false;
  const [base, ...suffixes] = value.split(':');
  if (!base || !KNOWN_DETAIL_CODES.has(base)) return false;
  return suffixes.every((s) => /^[0-9]{1,3}$/.test(s) || KNOWN_DETAIL_SUFFIXES.has(s));
}

/** Campos que aparecem só quando são código conhecido (senão, mascarados como texto). */
const CODE_ONLY = new Set(['detail']);

export const EVENT_FIELDS: Record<EventType, FieldPolicy> = {
  'player.loaded': { show: ['citizenid', 'coords', 'heading'], hide: ['name', 'phone_number'] },
  // reason vem do FiveM (texto livre do cliente): sempre mascarado.
  'player.dropped': { show: ['citizenid'], hide: ['reason'] },
  'player.position': { show: ['citizenid', 'coords', 'heading', 'in_vehicle_net_id'], hide: [] },
  'phone.message.inbound': {
    show: ['from_citizenid', 'to_citizen_id', 'has_embed', 'channel', 'npwd_conversation_id', 'npwd_message_id'],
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
    // detail aparece só se for código conhecido (KNOWN_DETAIL_CODES).
    hide: ['detail'],
  },
  // params pode trazer texto digitado no painel (parte 2: ementa de projeto): sempre mascarado.
  'gov.action': { show: ['citizenid', 'action'], hide: ['params'] },
  'story.signal': { show: ['citizenid', 'story', 'run_id', 'kind', 'prompt_id', 'option', 'seq'], hide: [] },
  // capacidade confront (ADR 0013 §7.1): só ids, códigos, números e posições, como o resto do físico.
  'npc.combat': { show: ['citizen_id', 'task_id', 'scene_id', 'kind', 'by', 'weapon_code', 'coords', 'at'], hide: [] },
  'player.health_state': {
    show: ['citizenid', 'state', 'transition_seq', 'attacker_citizen_id', 'weapon_code', 'coords', 'at', 'fee_source'],
    hide: [],
  },
  'npc.perceived': { show: ['observer_citizen_id', 'subject_citizen_id', 'kind', 'scene_id', 'coords', 'at'], hide: [] },
};

export const COMMAND_FIELDS: Record<CommandType, FieldPolicy> = {
  'npc.materialize': {
    show: ['citizen_id', 'task_id', 'ped_model', 'relevant_citizenid', 'coords', 'heading', 'max_snap_m', 'vehicle', 'crew',
      'board_citizen_id', 'board_seat'],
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
      // DIR-05: perna a pé (sem carro); só um booleano, nada sensível.
      'on_foot',
    ],
    hide: [],
  },
  'npc.wait_for_player': { show: ['citizen_id', 'task_id', 'citizenid', 'timeout_s', 'seats'], hide: [] },
  'npc.dematerialize': { show: ['citizen_id', 'task_id', 'mode', 'timeout_s', 'away_hint'], hide: [] },
  // from_number é número de NPC (§4), público no jogo; o do jogador e o texto não.
  'phone.send_message': { show: ['from_number', 'to_citizenid'], hide: ['to_number', 'text'] },
  'phone.suggest_contact': { show: ['to_citizenid', 'number', 'display_name', 'avatar_url'], hide: [] },
  'npc.say': { show: ['npc_citizen_id', 'to_citizenid', 'tone', 'speaker_name'], hide: ['text'] },
  // reason é texto (ex.: "salário de Fulano"): sempre mascarado.
  'money.charge_player': { show: ['citizenid', 'account', 'amount_cents', 'idempotency_key'], hide: ['reason'] },
  'money.pay_player': { show: ['citizenid', 'account', 'amount_cents', 'idempotency_key'], hide: ['reason'] },
  // O conteúdo do painel (números do governo, contatos) fica no jogo, não no admin.
  'gov.panel': { show: ['citizenid', 'reply_to', 'title'], hide: ['sections', 'options', 'notice', 'data'] },
  'npc.escort_follow': { show: ['citizen_id', 'task_id', 'leader_citizen_id', 'follow_citizen_id', 'distance_m', 'timeout_s', 'protect_citizenid', 'position', 'lights'], hide: [] },
  'npc.patrol': { show: ['citizen_id', 'task_id', 'waypoints', 'driving_style', 'timeout_s'], hide: [] },
  'npc.stop_target': {
    show: ['citizen_id', 'task_id', 'target_citizen_id', 'target_citizenid', 'coords', 'stop_distance_m', 'siren', 'flee_distance_m',
      'lose_sight_s', 'timeout_s'],
    hide: [],
  },
  // As operações levam falas e posições da cena: ficam no jogo.
  'story.scene': { show: ['to_citizenid', 'story', 'run_id', 'step', 'seq', 'cut'], hide: ['ops'] },
  // A fala da cena (bark) fica no jogo (ADR 0013 §8).
  'npc.confront': {
    show: ['citizen_id', 'task_id', 'scene_id', 'target', 'step', 'weapon', 'stop_hp', 'max_distance_m', 'timeout_s'],
    hide: ['bark'],
  },
};

/** Campos de `data` no resultado (e na conciliação) de cada tipo. */
export const RESULT_DATA_FIELDS: Record<CommandType, FieldPolicy> = {
  'npc.materialize': { show: ['ped_net_id', 'vehicle_net_id', 'coords', 'heading', 'snapped_m', 'crew', 'seat'], hide: [] },
  'npc.drive_to': { show: ['coords', 'heading', 'parked', 'distance_m'], hide: [] },
  'npc.wait_for_player': { show: ['entered', 'seat'], hide: [] },
  'npc.dematerialize': { show: ['coords', 'heading', 'hidden', 'vehicle_condition'], hide: [] },
  'phone.send_message': { show: ['delivered', 'online', 'uncertain'], hide: [] },
  'phone.suggest_contact': { show: ['shown'], hide: [] },
  'npc.say': { show: ['shown', 'spoke'], hide: [] },
  'money.charge_player': { show: ['charged', 'uncertain'], hide: [] },
  'money.pay_player': { show: ['paid', 'uncertain'], hide: [] },
  'gov.panel': { show: ['shown'], hide: [] },
  'npc.escort_follow': { show: ['coords', 'heading', 'distance_m'], hide: [] },
  'npc.patrol': { show: ['coords', 'heading', 'laps'], hide: [] },
  'npc.stop_target': { show: ['outcome', 'coords', 'heading', 'distance_m'], hide: [] },
  'story.scene': { show: ['shown', 'skipped'], hide: [] },
  'npc.confront': { show: ['outcome', 'hits_dealt', 'hits_taken', 'first_hit_by', 'npc_health'], hide: [] },
};

/** Envelope do resultado gravado (StoredResult). `detail` aparece só se for código conhecido. */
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
    'unit_id',
    'stop_id',
    'outcome',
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
    else if (CODE_ONLY.has(key) && isKnownDetail(v)) out[key] = v;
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

/**
 * Campos de pessoa de um JOGADOR (dados do Qbox). NPC é personagem do motor: aparece.
 * A posição do jogador também é dele (vem do jogo): mascarada na lista e na ficha.
 */
export const PLAYER_PERSONAL_FIELDS = [
  'first_name',
  'last_name',
  'display_name',
  'phone_number',
  'birth_date',
  'logical_position',
  'position_label',
] as const;

export function maskPlayer<T extends { kind?: string }>(citizen: T): T {
  if (citizen.kind !== 'player') return citizen;
  const out: Record<string, unknown> = { ...citizen };
  for (const key of PLAYER_PERSONAL_FIELDS) {
    if (!(key in out)) continue;
    out[key] =
      key === 'phone_number'
        ? maskPhone(out[key])
        : key === 'display_name'
          ? 'jogador (oculto)'
          : key === 'logical_position'
            ? (out[key] === null ? null : '[oculto]')
            : maskValue(out[key]);
  }
  return out as T;
}

/**
 * Liquidação de pedido ao jogador no extrato: "<kind> <citizenid>: <reason>" (ledger
 * money-requests.ts) vira "<kind> [oculto]". Descrições do sistema passam como estão.
 */
export function maskSettlementDescription(description: string): string {
  const m = /^(\S+) [A-Za-z0-9]{1,32}: /.exec(description);
  return m ? `${m[1]} [oculto]` : description;
}
