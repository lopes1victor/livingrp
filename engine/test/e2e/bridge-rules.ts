/**
 * Regras de validação da lw_bridge (Lua) reproduzidas para a FakeBridge, com os MESMOS `detail`
 * que a ponte real devolve. Fonte (main):
 *  - envelope:  resources/[livingworld]/lw_bridge/modules/validate.lua (M.command)
 *  - dinheiro:  modules/validate.lua (M.money_payload) + modules/money.lua
 *  - telefonia: modules/phone/{number,text,service}.lua (validate_send / validate_suggest)
 *  - físico:    modules/physical/payload.lua + modules/physical/geo.lua
 * Se a ponte mudar uma regra, mude aqui também (o teste E2E prova o motor contra estas regras).
 */
import type { WireCommand } from './fake-bridge.js';

export type Check = { ok: true } | { ok: false; detail: string };
const ok: Check = { ok: true };
const no = (detail: string): Check => ({ ok: false, detail });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const shortString = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** validate.citizenid: alfanumérico, 1..32. */
export const citizenidOk = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9]{1,32}$/.test(v);

/** Envelope de comando (validate.command). */
export function checkEnvelope(cmd: unknown): Check {
  if (!isObj(cmd)) return no('comando não é objeto');
  if (typeof cmd.id !== 'string' || !UUID.test(cmd.id)) return no('id inválido');
  if (!Number.isInteger(cmd.seq) || (cmd.seq as number) < 0) return no('seq inválido');
  if (!shortString(cmd.type, 64) || !/^[A-Za-z0-9_]+\.[A-Za-z0-9_.]+$/.test(cmd.type as string)) return no('type inválido');
  if (cmd.payload !== undefined && !isObj(cmd.payload)) return no('payload não é objeto');
  if (cmd.deadline != null && (typeof cmd.deadline !== 'string' || Number.isNaN(Date.parse(cmd.deadline)))) {
    return no('deadline inválido');
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Dinheiro (validate.money_payload)
// ---------------------------------------------------------------------------
export function checkMoney(p: Record<string, unknown>, maxCents = 1_000_000_000): Check {
  if (!citizenidOk(p.citizenid)) return no('citizenid inválido');
  if (p.account !== 'bank') return no('account não suportada (apenas "bank")');
  const c = p.amount_cents;
  if (typeof c !== 'number' || !Number.isInteger(c) || c <= 0) return no('amount_cents inválido');
  if (c % 100 !== 0) return no('amount_cents deve ser múltiplo de 100');
  if (c > maxCents) return no('amount_cents acima do limite de segurança');
  if (!shortString(p.reason, 200)) return no('reason inválido (1..200 caracteres)');
  if (typeof p.idempotency_key !== 'string' || !/^[A-Za-z0-9\-_:.]{1,128}$/.test(p.idempotency_key)) {
    return no('idempotency_key inválida');
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Telefonia (Number.normalize, Text.check, PhoneService.validate_send/validate_suggest)
// ---------------------------------------------------------------------------
const NPC_NUMBER = /^5550\d{6}$/;

/** Number.normalize: tira espaço, hífen, ponto e parênteses; 3..15 dígitos. */
export function normalizeNumber(v: unknown): string | null {
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0 || v >= 1e15) return null;
    v = String(v);
  }
  if (typeof v !== 'string' || v.length === 0 || v.length > 32) return null;
  const s = v.replace(/[\s\-.()]/g, '');
  if (!/^\d+$/.test(s) || s.length < 3 || s.length > 15) return null;
  return s;
}

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Text.check: devolve o código de erro da ponte, ou null. */
export function checkText(v: unknown, max: number, opts: { singleLine?: boolean } = {}): string | null {
  if (typeof v !== 'string') return 'text_invalid';
  if (CONTROL.test(v)) return 'text_invalid';
  if (opts.singleLine && /[\n\t]/.test(v)) return 'text_invalid';
  if (v.trim() === '') return 'text_empty';
  if ([...v].length > max) return 'text_too_long';
  return null;
}

const AVATAR = /^https:\/\/[A-Za-z0-9\-.]+[/A-Za-z0-9\-._~%:@!$&'()*+,;=?#]*$/;

export function checkSend(p: Record<string, unknown>, npcNumbers: (n: string) => boolean): Check {
  const from = normalizeNumber(p.from_number);
  if (!from || !npcNumbers(from)) return no('unknown_from_number');
  if (!citizenidOk(p.to_citizenid)) return no('invalid_citizenid');
  const to = normalizeNumber(p.to_number);
  if (!to || NPC_NUMBER.test(to)) return no('invalid_to_number');
  const t = checkText(p.text, 500);
  return t ? no(t) : ok;
}

export function checkSuggest(p: Record<string, unknown>, npcNumbers: (n: string) => boolean): Check {
  if (!citizenidOk(p.to_citizenid)) return no('invalid_citizenid');
  const n = normalizeNumber(p.number);
  if (!n || !npcNumbers(n)) return no('unknown_number');
  if (checkText(p.display_name, 64, { singleLine: true })) return no('invalid_display_name');
  const a = p.avatar_url;
  if (a !== undefined && a !== null && a !== '') {
    if (typeof a !== 'string' || a.length > 512 || !AVATAR.test(a)) return no('invalid_avatar_url');
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Físico (modules/physical/payload.lua + geo.lua)
// ---------------------------------------------------------------------------
const BOUNDS = { minX: -4500, maxX: 4600, minY: -4500, maxY: 8500, minZ: -150, maxZ: 1500 };
export const DEFAULT_PED_MODELS = [
  'a_m_m_business_01', 'a_m_y_business_01', 'a_m_y_business_02', 'a_m_m_bevhills_01', 'a_m_y_downtown_01',
  'a_m_m_eastsa_01', 'a_m_m_genfat_01', 'a_f_y_business_01', 'a_f_m_business_02', 's_m_m_gentransport',
];
export const DEFAULT_VEHICLE_MODELS = [
  'asea', 'premier', 'stanier', 'primo', 'intruder', 'emperor', 'washington', 'glendale', 'ingot', 'taxi',
];

function coordsErr(v: unknown): string | null {
  if (!isObj(v)) return 'coords ausente';
  if (!finite(v.x) || !finite(v.y) || !finite(v.z)) return 'coords inválido';
  const b = BOUNDS;
  if (v.x < b.minX || v.x > b.maxX || v.y < b.minY || v.y > b.maxY || v.z < b.minZ || v.z > b.maxZ) {
    return 'coords fora do mapa';
  }
  return null;
}

const num = (v: unknown, lo: number, hi: number) => finite(v) && v >= lo && v <= hi;

function base(p: Record<string, unknown>): string | null {
  if (typeof p.citizen_id !== 'string' || !UUID.test(p.citizen_id)) return 'citizen_id inválido';
  if (typeof p.task_id !== 'string' || !/^[A-Za-z0-9\-_:.]{1,64}$/.test(p.task_id)) return 'task_id inválido';
  return null;
}

export interface PhysicalRules {
  pedModels: readonly string[];
  vehicleModels: readonly string[];
  maxSnapM: number;
}

export function checkPhysical(type: string, p: Record<string, unknown>, r: PhysicalRules): Check {
  const b = base(p);
  if (b) return no(b);
  if (type === 'npc.materialize') {
    if (typeof p.ped_model !== 'string' || !r.pedModels.includes(p.ped_model.toLowerCase())) return no('ped_model não permitido');
    const c = coordsErr(p.coords);
    if (c) return no(c);
    if (p.heading !== undefined && !finite(p.heading)) return no('heading inválido');
    if (!citizenidOk(p.relevant_citizenid)) return no('relevant_citizenid inválido');
    if (p.max_snap_m !== undefined && !num(p.max_snap_m, 1, r.maxSnapM)) return no('max_snap_m inválido');
    if (p.vehicle !== undefined) {
      const v = p.vehicle;
      if (!isObj(v)) return no('vehicle inválido');
      if (typeof v.model !== 'string' || !r.vehicleModels.includes(v.model.toLowerCase())) return no('vehicle.model não permitido');
      const plate = typeof v.plate === 'string' ? v.plate.toUpperCase() : '';
      if (!/^[A-Z0-9 ]{1,8}$/.test(plate) || !/[A-Z0-9]/.test(plate)) return no('vehicle.plate inválida');
    }
    return ok;
  }
  if (type === 'npc.drive_to') {
    const c = coordsErr(p.destination);
    if (c) return no(`destination: ${c}`);
    if (p.arrive_radius_m !== undefined && !num(p.arrive_radius_m, 1, 200)) return no('arrive_radius_m inválido');
    if (p.driving_style !== undefined && p.driving_style !== 'normal' && p.driving_style !== 'careful') return no('driving_style inválido');
    if (p.target_citizenid !== undefined && !citizenidOk(p.target_citizenid)) return no('target_citizenid inválido');
    if (p.passenger_citizenid !== undefined && !citizenidOk(p.passenger_citizenid)) return no('passenger_citizenid inválido');
    if (p.park !== undefined && typeof p.park !== 'boolean') return no('park inválido');
    if (p.timeout_s !== undefined && !num(p.timeout_s, 5, 3600)) return no('timeout_s inválido');
    return ok;
  }
  if (type === 'npc.wait_for_player') {
    if (!citizenidOk(p.citizenid)) return no('citizenid inválido');
    if (!num(p.timeout_s, 1, 600)) return no('timeout_s inválido (1..600)');
    if (p.seats !== undefined) {
      const s = p.seats;
      if (!Array.isArray(s) || s.length < 1 || s.length > 7 || !s.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) {
        return no('seats inválido');
      }
    }
    return ok;
  }
  if (type === 'npc.dematerialize') {
    if (p.mode !== undefined && p.mode !== 'when_hidden' && p.mode !== 'now') return no('mode inválido');
    if (p.timeout_s !== undefined && !num(p.timeout_s, 1, 3600)) return no('timeout_s inválido');
    if (p.away_hint !== undefined) {
      const c = coordsErr(p.away_hint);
      if (c) return no(`away_hint: ${c}`);
    }
    return ok;
  }
  return ok;
}

export interface BridgeRulesOptions {
  /** Números de NPC conhecidos (diretório da ponte). Padrão: qualquer ^5550\d{6}$. */
  npcNumbers?: (n: string) => boolean;
  physical?: Partial<PhysicalRules>;
  maxMoneyCents?: number;
}

/** Valida o payload de um comando como a ponte real; `ok` = segue para o roteiro. */
export function checkCommand(cmd: WireCommand, o: BridgeRulesOptions = {}): Check {
  const env = checkEnvelope(cmd);
  if (!env.ok) return env;
  const p = cmd.payload ?? {};
  const npcNumbers = o.npcNumbers ?? ((n: string) => NPC_NUMBER.test(n));
  switch (cmd.type) {
    case 'money.charge_player':
    case 'money.pay_player':
      return checkMoney(p, o.maxMoneyCents);
    case 'phone.send_message':
      return checkSend(p, npcNumbers);
    case 'phone.suggest_contact':
      return checkSuggest(p, npcNumbers);
    case 'npc.materialize':
    case 'npc.drive_to':
    case 'npc.wait_for_player':
    case 'npc.dematerialize':
      return checkPhysical(cmd.type, p, {
        pedModels: o.physical?.pedModels ?? DEFAULT_PED_MODELS,
        vehicleModels: o.physical?.vehicleModels ?? DEFAULT_VEHICLE_MODELS,
        maxSnapM: o.physical?.maxSnapM ?? 250,
      });
    default:
      return ok;
  }
}
