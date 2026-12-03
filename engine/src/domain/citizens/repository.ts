import type { z } from 'zod';
import type { Pool, PoolClient } from '../../db.js';
import { withTransaction } from '../../db.js';
import {
  causedBySchema,
  logicalPositionSchema,
  referencedPlaceIds,
  traitsSchema,
  weeklyScheduleSchema,
  type LogicalPosition,
  type Traits,
  type WeeklySchedule,
} from './schemas.js';

/** Conexão avulsa do pool ou cliente dentro de uma transação. */
export type Db = Pool | PoolClient;

export type CitizenInvariantCode =
  | 'invalid_input'
  | 'not_found'
  | 'not_alive'
  | 'unknown_place'
  | 'unknown_vehicle'
  | 'vehicle_unavailable'
  | 'position_conflict'
  | 'invalid_transit_origin';

/** Violação de regra do domínio de cidadão (não é erro de infraestrutura). */
export class CitizenInvariantError extends Error {
  override readonly name = 'CitizenInvariantError';
  constructor(
    readonly code: CitizenInvariantCode,
    message: string,
  ) {
    super(message);
  }
}

/** Dado persistido que não passa no schema (indica escrita fora do serviço). */
export class CitizenDataError extends Error {
  override readonly name = 'CitizenDataError';
}

export interface Citizen {
  id: string;
  kind: 'npc' | 'player';
  first_name: string;
  last_name: string;
  display_name: string;
  birth_date: string | null;
  status: 'alive' | 'dead' | 'missing' | 'emigrated';
  region: string | null;
  traits: Traits;
  schedule: WeeklySchedule | null;
  logical_position: LogicalPosition | null;
  position_caused_by: string | null;
  position_updated_at: Date | null;
  phone_number: string | null;
}

interface CitizenRow {
  id: string;
  kind: Citizen['kind'];
  first_name: string;
  last_name: string;
  birth_date: string | null;
  status: Citizen['status'];
  region: string | null;
  traits: unknown;
  schedule: unknown;
  logical_position: unknown;
  position_caused_by: string | null;
  position_updated_at: Date | null;
  phone_number: string | null;
}

const CITIZEN_COLUMNS = `id, kind, first_name, last_name, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, status,
  region, traits, schedule, logical_position, position_caused_by, position_updated_at, phone_number`;

function isEmptyObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).length === 0;
}

function parseStored<T>(what: string, id: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CitizenDataError(`${what} inválido no cidadão ${id}: ${parsed.error.message}`);
  return parsed.data;
}

export function displayName(c: { first_name: string; last_name: string }): string {
  return `${c.first_name} ${c.last_name}`.trim();
}

function toCitizen(row: CitizenRow): Citizen {
  return {
    id: row.id,
    kind: row.kind,
    first_name: row.first_name,
    last_name: row.last_name,
    display_name: displayName(row),
    birth_date: row.birth_date,
    status: row.status,
    region: row.region,
    traits: parseStored('traits', row.id, traitsSchema, row.traits),
    schedule: isEmptyObject(row.schedule) ? null : parseStored('schedule', row.id, weeklyScheduleSchema, row.schedule),
    logical_position: isEmptyObject(row.logical_position)
      ? null
      : parseStored('logical_position', row.id, logicalPositionSchema, row.logical_position),
    position_caused_by: row.position_caused_by,
    position_updated_at: row.position_updated_at,
    phone_number: row.phone_number,
  };
}

export async function getCitizen(db: Db, id: string): Promise<Citizen | null> {
  const { rows } = await db.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1`, [id]);
  return rows[0] ? toCitizen(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Lugares, residência, ocupação, veículos (leitura)
// ---------------------------------------------------------------------------

export interface Place {
  id: string;
  code: string;
  name: string;
  kind: string;
  region: string | null;
  x: number;
  y: number;
  z: number;
  heading: number;
  source: string;
}

export async function getPlaceByCode(db: Db, code: string): Promise<Place | null> {
  const { rows } = await db.query<Place>(
    'SELECT id, code, name, kind, region, x, y, z, heading, source FROM places WHERE code = $1',
    [code],
  );
  return rows[0] ?? null;
}

export interface HouseholdMember {
  citizen_id: string;
  display_name: string;
  role: string;
}

export interface CurrentHousehold {
  household_id: string;
  address: string;
  place_id: string | null;
  role: string;
  members: HouseholdMember[];
}

/** Residência atual do cidadão (no máximo uma, garantido por índice único) e seus moradores. */
export async function getCurrentHousehold(db: Db, citizenId: string): Promise<CurrentHousehold | null> {
  const { rows } = await db.query<{ household_id: string; address: string; place_id: string | null; role: string }>(
    `SELECT h.id AS household_id, h.address, h.place_id, m.role
       FROM household_members m JOIN households h ON h.id = m.household_id
      WHERE m.citizen_id = $1 AND m.left_at IS NULL`,
    [citizenId],
  );
  const home = rows[0];
  if (!home) return null;
  const members = await db.query<{ citizen_id: string; first_name: string; last_name: string; role: string }>(
    `SELECT c.id AS citizen_id, c.first_name, c.last_name, m.role
       FROM household_members m JOIN citizens c ON c.id = m.citizen_id
      WHERE m.household_id = $1 AND m.left_at IS NULL
      ORDER BY m.joined_at, c.id`,
    [home.household_id],
  );
  return {
    ...home,
    members: members.rows.map((r) => ({ citizen_id: r.citizen_id, display_name: displayName(r), role: r.role })),
  };
}

export interface Occupation {
  id: string;
  title: string;
  employment_type: 'employee' | 'self_employed';
  available_for_hire: boolean;
  employer_citizen_id: string | null;
  salary_cents: bigint;
  pay_period: string;
  schedule: WeeklySchedule | null;
  valid_from: Date;
  valid_to: Date | null;
}

/** Ocupações vigentes no instante (real) dado. */
export async function getCurrentOccupations(db: Db, citizenId: string, at: Date = new Date()): Promise<Occupation[]> {
  const { rows } = await db.query<Omit<Occupation, 'salary_cents' | 'schedule'> & { salary_cents: string; schedule: unknown }>(
    `SELECT id, title, employment_type, available_for_hire, employer_citizen_id, salary_cents, pay_period,
            schedule, valid_from, valid_to
       FROM occupations
      WHERE citizen_id = $1 AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2)
      ORDER BY valid_from, id`,
    [citizenId, at],
  );
  return rows.map((r) => ({
    ...r,
    // bigint chega como string do pg; centavos nunca passam por float.
    salary_cents: BigInt(r.salary_cents),
    schedule: isEmptyObject(r.schedule) ? null : parseStored('occupation.schedule', r.id, weeklyScheduleSchema, r.schedule),
  }));
}

export interface Vehicle {
  id: string;
  owner_citizen_id: string | null;
  model: string;
  plate: string;
  color: string | null;
  state: 'ok' | 'damaged' | 'destroyed' | 'impounded' | 'stolen';
  logical_position: LogicalPosition | null;
  position_caused_by: string | null;
}

export async function getVehiclesOf(db: Db, citizenId: string): Promise<Vehicle[]> {
  const { rows } = await db.query<Omit<Vehicle, 'logical_position'> & { logical_position: unknown }>(
    `SELECT id, owner_citizen_id, model, plate, color, state, logical_position, position_caused_by
       FROM vehicles WHERE owner_citizen_id = $1 ORDER BY created_at, id`,
    [citizenId],
  );
  return rows.map((r) => ({
    ...r,
    logical_position: isEmptyObject(r.logical_position)
      ? null
      : parseStored('vehicle.logical_position', r.id, logicalPositionSchema, r.logical_position),
  }));
}

// ---------------------------------------------------------------------------
// Números de NPC (GET /v1/bridge/npc-numbers)
// ---------------------------------------------------------------------------

export interface NpcNumber {
  number: string;
  citizen_id: string;
  display_name: string;
}

/** NPCs vivos com número npwd atribuído, ordenados pelo número. */
export async function listNpcNumbers(db: Db): Promise<NpcNumber[]> {
  const { rows } = await db.query<{ number: string; citizen_id: string; first_name: string; last_name: string }>(
    `SELECT phone_number AS number, id AS citizen_id, first_name, last_name
       FROM citizens
      WHERE kind = 'npc' AND status = 'alive' AND phone_number IS NOT NULL
      ORDER BY phone_number`,
  );
  return rows.map((r) => ({ number: r.number, citizen_id: r.citizen_id, display_name: displayName(r) }));
}

// ---------------------------------------------------------------------------
// Mudança de posição (invariantes)
// ---------------------------------------------------------------------------

export interface MoveCitizenInput {
  citizenId: string;
  to: LogicalPosition;
  causedBy: string;
  /**
   * Posição que o chamador acredita ser a atual (controle otimista). Se informada e
   * diferente da gravada, a mudança é recusada com 'position_conflict'. null = "sem posição".
   */
  expectedFrom?: LogicalPosition | null;
}

export interface MoveCitizenResult {
  changed: boolean;
  citizen: Citizen;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Um deslocamento precisa partir de onde o cidadão realmente está. */
function checkTransitOrigin(current: LogicalPosition | null, to: LogicalPosition): void {
  if (to.kind !== 'in_transit' || current === null) return;
  if (current.kind === 'in_transit') {
    throw new CitizenInvariantError(
      'invalid_transit_origin',
      'cidadão já está em deslocamento; conclua ou interrompa (at_place/coords) antes de iniciar outro',
    );
  }
  const origin = current.kind === 'at_place' ? current.place_id : { x: current.x, y: current.y, z: current.z };
  if (!deepEqual(origin, to.from)) {
    throw new CitizenInvariantError('invalid_transit_origin', 'origem do deslocamento difere da posição atual do cidadão');
  }
}

/**
 * Muda a posição lógica de um cidadão numa transação, com a linha travada (FOR UPDATE):
 * - o cidadão existe e está vivo;
 * - a posição nova é válida (zod) e os lugares/veículo referenciados existem;
 * - deslocamento parte da posição atual e não se sobrepõe a outro deslocamento;
 * - toda mudança grava caused_by; o histórico (citizen_position_log) é escrito por trigger.
 * Mover para a posição atual não tem efeito (changed = false) e não gera histórico.
 */
export async function moveCitizen(pool: Pool, input: MoveCitizenInput): Promise<MoveCitizenResult> {
  const to = logicalPositionSchema.safeParse(input.to);
  if (!to.success) throw new CitizenInvariantError('invalid_input', `posição inválida: ${to.error.message}`);
  const causedBy = causedBySchema.safeParse(input.causedBy);
  if (!causedBy.success) throw new CitizenInvariantError('invalid_input', causedBy.error.issues[0]?.message ?? 'caused_by inválido');

  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1 FOR UPDATE`, [
      input.citizenId,
    ]);
    const row = rows[0];
    if (!row) throw new CitizenInvariantError('not_found', `cidadão ${input.citizenId} não existe`);
    const citizen = toCitizen(row);
    if (citizen.status !== 'alive') {
      throw new CitizenInvariantError('not_alive', `cidadão ${citizen.id} não está vivo (${citizen.status})`);
    }
    if (input.expectedFrom !== undefined && !deepEqual(input.expectedFrom, citizen.logical_position)) {
      throw new CitizenInvariantError('position_conflict', 'posição atual difere da esperada (expectedFrom)');
    }
    if (deepEqual(citizen.logical_position, to.data)) return { changed: false, citizen };

    checkTransitOrigin(citizen.logical_position, to.data);

    const placeIds = [...new Set(referencedPlaceIds(to.data))];
    if (placeIds.length > 0) {
      const found = await client.query<{ id: string }>('SELECT id FROM places WHERE id = ANY($1::uuid[])', [placeIds]);
      const missing = placeIds.filter((id) => !found.rows.some((r) => r.id === id));
      if (missing.length > 0) throw new CitizenInvariantError('unknown_place', `lugar inexistente: ${missing.join(', ')}`);
    }

    if (to.data.kind === 'in_transit' && to.data.vehicle_id !== undefined) {
      const v = await client.query<{ state: string }>('SELECT state FROM vehicles WHERE id = $1', [to.data.vehicle_id]);
      const state = v.rows[0]?.state;
      if (state === undefined) throw new CitizenInvariantError('unknown_vehicle', `veículo ${to.data.vehicle_id} não existe`);
      if (state !== 'ok' && state !== 'damaged') {
        throw new CitizenInvariantError('vehicle_unavailable', `veículo ${to.data.vehicle_id} indisponível (${state})`);
      }
    }

    const updated = await client.query<CitizenRow>(
      `UPDATE citizens
          SET logical_position = $2::jsonb, position_caused_by = $3, position_updated_at = clock_timestamp()
        WHERE id = $1
        RETURNING ${CITIZEN_COLUMNS}`,
      [citizen.id, JSON.stringify(to.data), causedBy.data],
    );
    return { changed: true, citizen: toCitizen(updated.rows[0]!) };
  });
}

export interface PositionLogEntry {
  id: string;
  from_position: unknown;
  to_position: unknown;
  caused_by: string;
  changed_at: Date;
}

export async function getPositionHistory(db: Db, citizenId: string): Promise<PositionLogEntry[]> {
  const { rows } = await db.query<PositionLogEntry>(
    `SELECT id, from_position, to_position, caused_by, changed_at
       FROM citizen_position_log WHERE citizen_id = $1 ORDER BY id`,
    [citizenId],
  );
  return rows;
}
