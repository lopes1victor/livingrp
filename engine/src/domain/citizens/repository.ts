import type { Logger } from 'pino';
import type { z } from 'zod';
import type { Pool, PoolClient } from '../../db.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../population/ledger.js';
import { withTransaction } from '../../db.js';
import { applyDeathConsequencesTx, type DeathConsequences } from './death.js';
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
  | 'invalid_transit_origin'
  | 'invalid_transit_end'
  | 'invalid_transit_exit'
  | 'invalid_at'
  | 'teleport_forbidden'
  | 'vehicle_not_owned'
  | 'vehicle_in_use'
  | 'vehicle_not_here';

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
  status_caused_by: string | null;
  status_changed_at: Date | null;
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
  status_caused_by: string | null;
  status_changed_at: Date | null;
  phone_number: string | null;
}

const CITIZEN_COLUMNS = `id, kind, first_name, last_name, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, status,
  region, traits, schedule, logical_position, position_caused_by, position_updated_at,
  status_caused_by, status_changed_at, phone_number`;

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
    status_caused_by: row.status_caused_by,
    status_changed_at: row.status_changed_at,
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
        AND population_tier = 'individual' -- rebaixado sai da agenda da ponte (ADR 0006 §8)
      ORDER BY phone_number`,
  );
  return rows.map((r) => ({ number: r.number, citizen_id: r.citizen_id, display_name: displayName(r) }));
}

// ---------------------------------------------------------------------------
// Mudança de posição (invariantes)
// ---------------------------------------------------------------------------

/**
 * Prefixos de causa exigidos num salto direto (sem deslocamento). O prefixo sozinho não
 * dá privilégio: o salto só vale com a autorização explícita `directJump` (ver
 * MoveCitizenInput), que fica registrada em log.
 */
export const PRIVILEGED_CAUSE_PREFIXES = ['admin:', 'seed:'] as const;

/** Distância máxima (m) entre coords e um lugar para "entrar" nele a partir de coords. */
export const ARRIVAL_RADIUS_M = 150;

/**
 * Tolerância para sair de um trajeto por coords: o ponto tem de estar a até essa distância do
 * ponto interpolado do trajeto no instante do movimento (sem isso, in_transit → coords seria
 * um salto para qualquer lugar). A posição que a camada física reporta usa syncFromPhysicalTx.
 */
export const TRANSIT_EXIT_TOLERANCE_M = ARRIVAL_RADIUS_M;

/**
 * Folga do `at` além do relógio PERSISTIDO (world_clock). O relógio em memória (VirtualClock)
 * fica à frente do persistido por até um intervalo de checkpoint × escala, e mover não grava o
 * relógio (ele é o último lock da transação, avançado no COMMIT pelos triggers da 0006). Folga =
 * 2 × LW_CLOCK_CHECKPOINT_MS × time_scale (de world_clock) + MOVE_AT_MARGIN_MS. Um `at` além
 * disso escolheria o ponto do trajeto no futuro (salto).
 *
 * Escala alta alarga a folga: com LW_TIME_SCALE = 600 e checkpoint de 1 s, ela chega a
 * 2 × 600 s + 10 s ≈ 20 min virtuais, e um chamador desonesto poderia escolher um ponto até ~20 min
 * à frente no trajeto. É o custo de não travar o relógio no meio da transação (ordem de locks).
 * Em escala alta, reduza LW_CLOCK_CHECKPOINT_MS para estreitar a folga.
 */
export const MOVE_AT_MARGIN_MS = 10_000;
let checkpointMsForMoves = 1_000;

/** O runtime informa LW_CLOCK_CHECKPOINT_MS (padrão 1000) para a folga do `at`. */
export function configureMoveClock(opts: { checkpointMs: number }): void {
  if (!(opts.checkpointMs > 0)) throw new Error('checkpointMs deve ser positivo');
  checkpointMsForMoves = opts.checkpointMs;
}

/**
 * Janela da posição de referência de coords → coords (s virtuais): o salto é medido contra a
 * última posição registrada antes de (agora − janela), com teto ARRIVAL_RADIUS_M.
 */
export const COORDS_REFERENCE_WINDOW_S = 60;

export function isPrivilegedCause(causedBy: string): boolean {
  return PRIVILEGED_CAUSE_PREFIXES.some((p) => causedBy.startsWith(p));
}

export interface MoveCitizenInput {
  citizenId: string;
  to: LogicalPosition;
  causedBy: string;
  /**
   * Posição que o chamador acredita ser a atual (controle otimista). Se informada e
   * diferente da gravada, a mudança é recusada com 'position_conflict'. null = "sem posição".
   * O motor de tarefas (C3) e a rotina (C4) devem SEMPRE informar: sem ele, duas mudanças
   * concorrentes que passam nas regras terminam com a última gravando por cima.
   */
  expectedFrom?: LogicalPosition | null;
  /**
   * Instante VIRTUAL do movimento. Usado para validar a saída de um trajeto por coords (o ponto
   * tem de estar perto do interpolado nesse instante). Informe sempre ao interromper um
   * trajeto; sem ele vale o relógio persistido (world_clock), que pode estar atrasado.
   */
  at?: Date;
  /**
   * Autorização explícita para salto direto (sair de um lugar sem in_transit, encerrar um
   * trajeto fora do destino, entrar num lugar longe dele). Quem pode usar: o seed, a CLI e o
   * painel admin (D3) e correções operacionais feitas por pessoas. NUNCA código que age a
   * partir de intenção do agente ou de evento da ponte (C2/C3/C4/B4). Exige causa
   * `admin:`/`seed:`; cada uso gera um log `warn` com quem autorizou, e a causa fica em
   * citizen_position_log.
   */
  directJump?: { authorizedBy: string; logger: Pick<Logger, 'warn'> };
}

export interface MoveCitizenResult {
  changed: boolean;
  citizen: Citizen;
  /** Veículo que se moveu junto (partida ou chegada de um trajeto com vehicle_id). */
  vehicleMoved: string | null;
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

function xyzOf(pos: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
  return { x: pos.x, y: pos.y, z: pos.z };
}

function distance(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/**
 * Regras de transição (sem causa privilegiada):
 * - sem posição → qualquer posição;
 * - at_place → in_transit partindo desse lugar (não há salto direto para outro lugar/coords);
 * - in_transit → at_place só no destino declarado (`to`), ou coords (chegada/interrupção
 *   reportada pela camada física); nunca outro deslocamento por cima;
 * - coords → in_transit partindo dessas coords, outras coords (a camada física acompanha o
 *   ped materializado) ou at_place a até ARRIVAL_RADIUS_M do lugar.
 */
/**
 * Regras que dependem do instante do movimento (todos os chamadores; salto autorizado fica de
 * fora; posição física da ponte usa syncFromPhysicalTx):
 * - `at` limitado a [partida do trajeto atual, relógio persistido + folga do checkpoint] → senão invalid_at;
 * - in_transit → coords só a até TRANSIT_EXIT_TOLERANCE_M do ponto interpolado em `at`;
 * - in_transit → at_place(destino) só com o ETA cumprido em `at`;
 * - coords → coords só até ARRIVAL_RADIUS_M da posição de referência (a última antes de
 *   agora − COORDS_REFERENCE_WINDOW_S virtuais); acima disso, deslocamento (in_transit).
 */
async function checkTimedTransition(
  client: PoolClient,
  citizenId: string,
  current: LogicalPosition | null,
  target: LogicalPosition,
  requestedAt: Date | undefined,
): Promise<void> {
  if (current === null) return;
  const clockRow = (
    await client.query<{ virtual_time: Date; time_scale: string }>('SELECT virtual_time, time_scale FROM world_clock WHERE id')
  ).rows[0];
  const clockNow = clockRow?.virtual_time ?? new Date();
  const scale = Number(clockRow?.time_scale ?? 1);
  if (current.kind === 'coords' && target.kind === 'coords') {
    // Medido contra uma posição de REFERÊNCIA estável: a última posição registrada antes de
    // (agora − COORDS_REFERENCE_WINDOW_S virtuais), convertida para hora real pela escala; sem
    // registro tão antigo, a primeira posição do histórico. Teto ARRIVAL_RADIUS_M: parado há
    // muito tempo não salta, e passos curtos encadeados somam dentro da janela.
    const windowRealS = COORDS_REFERENCE_WINDOW_S / (scale > 0 ? scale : 1);
    const ref = (
      await client.query<{ to_position: unknown }>(
        `(SELECT to_position, 0 AS pri, changed_at FROM citizen_position_log
            WHERE citizen_id = $1 AND changed_at <= clock_timestamp() - make_interval(secs => $2)
            ORDER BY changed_at DESC, id DESC LIMIT 1)
         UNION ALL
         (SELECT to_position, 1 AS pri, changed_at FROM citizen_position_log
            WHERE citizen_id = $1 ORDER BY changed_at, id LIMIT 1)
         ORDER BY pri LIMIT 1`,
        [citizenId, windowRealS],
      )
    ).rows[0]?.to_position;
    const refPos = ref ? logicalPositionSchema.safeParse(ref) : undefined;
    const refXyz = refPos?.success ? await positionXyzAt(client, refPos.data, clockNow) : { x: current.x, y: current.y, z: current.z };
    const d = distance(refXyz, target);
    if (d > ARRIVAL_RADIUS_M) {
      throw new CitizenInvariantError(
        'teleport_forbidden',
        `${Math.round(d)} m da posição de referência (últimos ${COORDS_REFERENCE_WINDOW_S} s virtuais) entre coords; use um deslocamento (in_transit)`,
      );
    }
  }
  const transitEnd = current.kind === 'in_transit' && (target.kind === 'coords' || target.kind === 'at_place');
  if (requestedAt === undefined && !transitEnd) return;
  const at = requestedAt ?? clockNow;
  const toleranceMs = 2 * checkpointMsForMoves * scale + MOVE_AT_MARGIN_MS;
  if (at.getTime() > clockNow.getTime() + toleranceMs) {
    throw new CitizenInvariantError('invalid_at', `instante ${at.toISOString()} além do relógio do mundo (${clockNow.toISOString()})`);
  }
  if (current.kind !== 'in_transit') return;
  if (at.getTime() < Date.parse(current.departed_at_virtual)) {
    throw new CitizenInvariantError('invalid_at', `instante ${at.toISOString()} anterior à partida do trajeto`);
  }
  if (target.kind === 'coords') {
    const expected = await positionXyzAt(client, current, at);
    const off = distance(expected, target);
    if (off > TRANSIT_EXIT_TOLERANCE_M) {
      throw new CitizenInvariantError(
        'invalid_transit_exit',
        `saída do trajeto a ${Math.round(off)} m do ponto do trajeto em ${at.toISOString()} (máx. ${TRANSIT_EXIT_TOLERANCE_M} m)`,
      );
    }
  } else if (target.kind === 'at_place' && transitProgress(current, at) < 1) {
    throw new CitizenInvariantError('invalid_transit_end', `chegada antes do ETA (${current.eta_virtual}); o trajeto ainda não terminou`);
  }
}

function checkTransition(
  current: LogicalPosition | null,
  to: LogicalPosition,
  places: Map<string, Place>,
  privileged: boolean,
): void {
  if (current === null) return;
  if (to.kind === 'in_transit') {
    if (current.kind === 'in_transit') {
      throw new CitizenInvariantError(
        'invalid_transit_origin',
        'cidadão já está em deslocamento; conclua ou interrompa (at_place/coords) antes de iniciar outro',
      );
    }
    const origin = current.kind === 'at_place' ? current.place_id : xyzOf(current);
    if (!deepEqual(origin, to.from)) {
      throw new CitizenInvariantError('invalid_transit_origin', 'origem do deslocamento difere da posição atual do cidadão');
    }
    return;
  }
  if (privileged) return;

  if (current.kind === 'at_place') {
    throw new CitizenInvariantError(
      'teleport_forbidden',
      `sair de um lugar exige deslocamento (in_transit); salto direto só com causa ${PRIVILEGED_CAUSE_PREFIXES.join('/')}`,
    );
  }
  if (current.kind === 'in_transit') {
    if (to.kind === 'at_place' && to.place_id !== current.to) {
      throw new CitizenInvariantError('invalid_transit_end', 'deslocamento só termina num lugar se for o destino declarado');
    }
    return;
  }
  // current.kind === 'coords'
  if (to.kind === 'at_place') {
    const place = places.get(to.place_id)!;
    if (distance(current, place) > ARRIVAL_RADIUS_M) {
      throw new CitizenInvariantError(
        'teleport_forbidden',
        `posição atual está a mais de ${ARRIVAL_RADIUS_M} m de '${place.code}'; use um deslocamento`,
      );
    }
  }
}

/** Grava a posição de uma linha passando a causa pela variável de transação lida pelo trigger. */
async function writePosition(
  client: PoolClient,
  table: 'citizens' | 'vehicles',
  id: string,
  pos: LogicalPosition,
  causedBy: string,
): Promise<void> {
  await client.query(`SELECT lw_set_cause('position_cause', $1)`, [causedBy]);
  await client.query(`UPDATE ${table} SET logical_position = $2::jsonb WHERE id = $1`, [id, JSON.stringify(pos)]);
}

interface VehicleLockRow {
  id: string;
  owner_citizen_id: string | null;
  state: string;
  logical_position: unknown;
}

/** Valida e trava o veículo usado na partida de um deslocamento. */
async function checkDepartureVehicle(
  client: PoolClient,
  citizen: Citizen,
  vehicleId: string,
): Promise<void> {
  const { rows } = await client.query<VehicleLockRow>(
    'SELECT id, owner_citizen_id, state, logical_position FROM vehicles WHERE id = $1 FOR UPDATE',
    [vehicleId],
  );
  const v = rows[0];
  if (!v) throw new CitizenInvariantError('unknown_vehicle', `veículo ${vehicleId} não existe`);
  // Por ora só o dono dirige o próprio veículo (motorista autorizado fica para quando houver o modelo).
  if (v.owner_citizen_id !== citizen.id) {
    throw new CitizenInvariantError('vehicle_not_owned', `veículo ${vehicleId} não pertence ao cidadão ${citizen.id}`);
  }
  if (v.state !== 'ok' && v.state !== 'damaged') {
    throw new CitizenInvariantError('vehicle_unavailable', `veículo ${vehicleId} indisponível (${v.state})`);
  }
  const vpos = isEmptyObject(v.logical_position)
    ? null
    : parseStored('vehicle.logical_position', v.id, logicalPositionSchema, v.logical_position);
  if (vpos?.kind === 'in_transit') {
    throw new CitizenInvariantError('vehicle_in_use', `veículo ${vehicleId} já está em outro deslocamento`);
  }
  const inUse = await client.query(
    `SELECT 1 FROM citizens
      WHERE id <> $1 AND logical_position ->> 'kind' = 'in_transit' AND logical_position ->> 'vehicle_id' = $2
      LIMIT 1`,
    [citizen.id, vehicleId],
  );
  if ((inUse.rowCount ?? 0) > 0) {
    throw new CitizenInvariantError('vehicle_in_use', `veículo ${vehicleId} já está em deslocamento com outro cidadão`);
  }
  // O veículo precisa estar onde o cidadão está (posição desconhecida não bloqueia).
  if (vpos !== null && !deepEqual(vpos, citizen.logical_position)) {
    throw new CitizenInvariantError('vehicle_not_here', `veículo ${vehicleId} não está onde o cidadão está`);
  }
}

/**
 * Muda a posição lógica de um cidadão numa transação, com a linha travada (FOR UPDATE):
 * - o cidadão existe e está vivo; a posição nova é válida (zod); lugares existem;
 * - transições respeitam o deslocamento (ver checkTransition): sem teletransporte lógico,
 *   trajeto termina só no destino declarado (salvo salto direto autorizado, ver directJump);
 * - veículo do trajeto: travado (FOR UPDATE), do próprio cidadão, utilizável, não está em
 *   outro deslocamento e está onde o cidadão está; ele acompanha o cidadão na partida e na
 *   chegada (mesma causa, com histórico em vehicle_position_log);
 * - toda mudança grava caused_by (trigger exige a causa da própria mudança) e histórico.
 * Mover para a posição atual não tem efeito (changed = false) e não gera histórico.
 * Ordem de travas: cidadão → veículo (evita deadlock entre chamadas concorrentes).
 *
 * `opts.inTransaction` roda na MESMA transação, depois da mudança (inclusive quando nada muda),
 * para quem precisa gravar junto algo que não pode existir sem ela (ex.: auditoria do painel
 * admin). Se lançar, nada é gravado.
 */
export async function moveCitizen(
  pool: Pool,
  input: MoveCitizenInput,
  opts: { inTransaction?: (client: PoolClient, result: MoveCitizenResult) => Promise<void> } = {},
): Promise<MoveCitizenResult> {
  const to = logicalPositionSchema.safeParse(input.to);
  if (!to.success) throw new CitizenInvariantError('invalid_input', `posição inválida: ${to.error.message}`);
  const causedBy = causedBySchema.safeParse(input.causedBy);
  if (!causedBy.success) throw new CitizenInvariantError('invalid_input', causedBy.error.issues[0]?.message ?? 'caused_by inválido');
  const target = to.data;
  const cause = causedBy.data;
  const jump = input.directJump;
  if (jump !== undefined) {
    if (!isPrivilegedCause(cause)) {
      throw new CitizenInvariantError(
        'invalid_input',
        `salto direto exige causa ${PRIVILEGED_CAUSE_PREFIXES.join('/')} (recebido '${cause}')`,
      );
    }
    if (jump.authorizedBy.trim() === '') throw new CitizenInvariantError('invalid_input', 'directJump.authorizedBy vazio');
  }

  const result = await withTransaction(pool, async (client) => {
    const r = await moveCitizenCore(client, input, target, cause, jump !== undefined);
    if (opts.inTransaction) {
      await opts.inTransaction(client, { changed: r.changed, citizen: r.citizen, vehicleMoved: r.vehicleMoved });
    }
    return r;
  });

  // Só depois de gravado (COMMIT): o log não registra salto que não aconteceu.
  if (jump !== undefined && result.changed) {
    jump.logger.warn(
      {
        citizen_id: input.citizenId,
        from: result.from,
        to: target,
        caused_by: cause,
        authorized_by: jump.authorizedBy,
      },
      'salto direto de posição (sem deslocamento) autorizado',
    );
  }
  return { changed: result.changed, citizen: result.citizen, vehicleMoved: result.vehicleMoved };
}

/**
 * Mesmo que moveCitizen, dentro de uma transação já aberta pelo chamador (ex.: o tick da
 * rotina, que roda tudo na transação do tick). As mesmas regras e travas valem. Salto
 * direto (`directJump`) não é aceito aqui: ele exige o log de auditoria depois do COMMIT,
 * que só moveCitizen garante.
 */
export async function moveCitizenTx(client: PoolClient, input: MoveCitizenInput): Promise<MoveCitizenResult> {
  if (input.directJump !== undefined) {
    throw new CitizenInvariantError('invalid_input', 'salto direto só via moveCitizen (auditoria depois do COMMIT)');
  }
  const to = logicalPositionSchema.safeParse(input.to);
  if (!to.success) throw new CitizenInvariantError('invalid_input', `posição inválida: ${to.error.message}`);
  const causedBy = causedBySchema.safeParse(input.causedBy);
  if (!causedBy.success) throw new CitizenInvariantError('invalid_input', causedBy.error.issues[0]?.message ?? 'caused_by inválido');
  const r = await moveCitizenCore(client, input, to.data, causedBy.data, false);
  return { changed: r.changed, citizen: r.citizen, vehicleMoved: r.vehicleMoved };
}

async function moveCitizenCore(
  client: PoolClient,
  input: MoveCitizenInput,
  target: LogicalPosition,
  cause: string,
  directJump: boolean,
): Promise<MoveCitizenResult & { from: LogicalPosition | null }> {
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
  const current = citizen.logical_position;
  if (deepEqual(current, target)) return { changed: false, citizen, vehicleMoved: null, from: current };

  const placeIds = [...new Set(referencedPlaceIds(target))];
  const places = new Map<string, Place>();
  if (placeIds.length > 0) {
    const found = await client.query<Place>(
      'SELECT id, code, name, kind, region, x, y, z, heading, source FROM places WHERE id = ANY($1::uuid[])',
      [placeIds],
    );
    for (const p of found.rows) places.set(p.id, p);
    const missing = placeIds.filter((id) => !places.has(id));
    if (missing.length > 0) throw new CitizenInvariantError('unknown_place', `lugar inexistente: ${missing.join(', ')}`);
  }

  checkTransition(current, target, places, directJump);
  if (!directJump) await checkTimedTransition(client, citizen.id, current, target, input.at);

  let vehicleMoved: string | null = null;
  if (target.kind === 'in_transit' && target.vehicle_id !== undefined) {
    await checkDepartureVehicle(client, citizen, target.vehicle_id);
    vehicleMoved = target.vehicle_id;
  } else if (current?.kind === 'in_transit' && current.vehicle_id !== undefined) {
    vehicleMoved = await lockFollowingVehicle(client, current);
  }

  // Na chegada/interrupção, o trigger citizens_vehicle_follow move o veículo junto.
  await writePosition(client, 'citizens', citizen.id, target, cause);
  if (target.kind === 'in_transit' && vehicleMoved !== null) {
    await writePosition(client, 'vehicles', vehicleMoved, target, cause);
  }

  const updated = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1`, [citizen.id]);
  return { changed: true, citizen: toCitizen(updated.rows[0]!), vehicleMoved, from: current };
}

/**
 * Trava o veículo do trajeto atual, se ele ainda viaja com o cidadão (mesma posição), e o
 * devolve; o trigger citizens_vehicle_follow o leva para onde o cidadão ficar.
 */
async function lockFollowingVehicle(
  client: PoolClient,
  current: Extract<LogicalPosition, { kind: 'in_transit' }>,
): Promise<string | null> {
  const { rows } = await client.query<{ logical_position: unknown }>(
    'SELECT logical_position FROM vehicles WHERE id = $1 FOR UPDATE',
    [current.vehicle_id],
  );
  const pos = rows[0]?.logical_position;
  return pos !== undefined && deepEqual(pos, current) ? (current.vehicle_id ?? null) : null;
}

export interface MarkCitizenDeadInput {
  citizenId: string;
  causedBy: string;
  /**
   * Onde o corpo ficou. Obrigatório se o cidadão estava em deslocamento (morto não fica
   * in_transit): coords, ou o destino declarado do trajeto. Fora de trânsito, se omitido,
   * a posição não muda.
   */
  finalPosition?: LogicalPosition;
  expectedFrom?: LogicalPosition | null;
  /**
   * Hora virtual do evento 'death' no livro demográfico. Padrão: a hora persistida do mundo.
   * O tick `demographic` passa `ctx.virtualTime` (correto também na recuperação de ticks atrasados).
   */
  virtualTime?: Date;
}

/**
 * Registra a morte de um cidadão com causa (status_caused_by + citizen_status_log). Se ele
 * estava em deslocamento com veículo, o veículo fica onde ele ficou (trigger
 * citizens_vehicle_follow), com a mesma causa.
 *
 * Nota para C6 (ponte → morte do ped): morte e chegada podem disputar o mesmo cidadão. Quem
 * reporta a morte deve passar `expectedFrom` com a posição que viu; se vier
 * 'position_conflict' (a chegada gravou antes), relê o cidadão e repete com a posição nova
 * (fora de trânsito, sem finalPosition). Sem isso, uma das duas é perdida.
 */
export async function markCitizenDead(pool: Pool, input: MarkCitizenDeadInput): Promise<MoveCitizenResult> {
  return withTransaction(pool, (client) => markCitizenDeadTx(client, input));
}

/**
 * Igual a markCitizenDead, na transação do chamador (ex.: tick `demographic`, F3-03). Trava a
 * linha do cidadão (ordem de locks: tick → cidadão → veículo → relógio).
 */
export async function markCitizenDeadTx(client: PoolClient, input: MarkCitizenDeadInput): Promise<MoveCitizenResult> {
  const causedBy = causedBySchema.safeParse(input.causedBy);
  if (!causedBy.success) throw new CitizenInvariantError('invalid_input', causedBy.error.issues[0]?.message ?? 'caused_by inválido');
  let final: LogicalPosition | undefined;
  if (input.finalPosition !== undefined) {
    const parsed = logicalPositionSchema.safeParse(input.finalPosition);
    if (!parsed.success) throw new CitizenInvariantError('invalid_input', `posição inválida: ${parsed.error.message}`);
    if (parsed.data.kind === 'in_transit') {
      throw new CitizenInvariantError('invalid_input', 'morto não fica em deslocamento: informe coords ou lugar');
    }
    final = parsed.data;
  }

  {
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
    const current = citizen.logical_position;
    let vehicleMoved: string | null = null;
    if (current?.kind === 'in_transit') {
      if (final === undefined) {
        throw new CitizenInvariantError('invalid_input', 'cidadão em deslocamento: informe finalPosition (onde ele ficou)');
      }
      if (final.kind === 'at_place' && final.place_id !== current.to) {
        throw new CitizenInvariantError('invalid_transit_end', 'em trânsito, o corpo fica em coords ou no destino declarado');
      }
      if (current.vehicle_id !== undefined) vehicleMoved = await lockFollowingVehicle(client, current);
    } else if (final !== undefined && !deepEqual(final, current)) {
      throw new CitizenInvariantError('invalid_input', 'fora de deslocamento, a morte não muda a posição (use moveCitizen)');
    }

    await client.query(`SELECT lw_set_cause('status_cause', $1)`, [causedBy.data]);
    // Livro demográfico (ADR 0006): a morte de um individualizado é um evento 'death' com −1
    // na região dele, na mesma transação (R3 conferida no COMMIT).
    await recordIndividualDeath(client, citizen.id, causedBy.data, input.virtualTime);
    // Consequências (revisão do #45 e F3-03 parte 1): ocupações encerradas por 'death', cobranças
    // não entregues canceladas, vagas, sucessão de negócio e saída do domicílio, no mesmo COMMIT.
    await applyDeathConsequencesTx(client, {
      citizenId: citizen.id,
      causedBy: causedBy.data,
      virtualTime: input.virtualTime ?? (await worldVirtualTime(client)),
    });
    if (final !== undefined && !deepEqual(final, current)) {
      await client.query(`SELECT lw_set_cause('position_cause', $1)`, [causedBy.data]);
      await client.query(`UPDATE citizens SET status = 'dead', logical_position = $2::jsonb WHERE id = $1`, [
        citizen.id,
        JSON.stringify(final),
      ]);
    } else {
      await client.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [citizen.id]);
    }
    const updated = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1`, [citizen.id]);
    return { changed: true, citizen: toCitizen(updated.rows[0]!), vehicleMoved };
  }
}

/**
 * Reprocessa as consequências da morte de quem JÁ está morto (ex.: óbitos anteriores à 0024, ou
 * depois de corrigir um dado). Idempotente: só fecha o que ainda está aberto e as vagas e
 * sucessões têm chave única. Causa padrão: a do próprio óbito (status_caused_by).
 */
export async function reprocessDeathConsequences(
  pool: Pool,
  input: { citizenId: string; causedBy?: string },
): Promise<DeathConsequences> {
  return withTransaction(pool, (client) => reprocessDeathConsequencesTx(client, input));
}

/**
 * Hora virtual do óbito: a do último evento demográfico 'death' do cidadão (a mesma que o backfill
 * da 0030 usa). Null se não houver (morto fora do livro demográfico: jogador, não contado).
 */
export async function lastDeathVirtualTime(db: Pick<PoolClient, 'query'>, citizenId: string): Promise<Date | null> {
  const { rows } = await db.query<{ virtual_time: Date }>(
    `SELECT e.virtual_time FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
      WHERE e.type = 'death' AND m.citizen_id = $1
      ORDER BY e.virtual_time DESC LIMIT 1`,
    [citizenId],
  );
  return rows[0]?.virtual_time ?? null;
}

/**
 * Igual a reprocessDeathConsequences, na transação do chamador (trava o cidadão). A hora das
 * consequências é a do óbito (último evento 'death'); só sem esse evento cai na hora do mundo. Com a
 * hora do boot, a ocupação de um morto antigo ficaria vigente até o reinício e a folha semanal (#58)
 * pagaria essas semanas, e o resultado dependeria de quando o motor reiniciou.
 */
export async function reprocessDeathConsequencesTx(
  client: PoolClient,
  input: { citizenId: string; causedBy?: string },
): Promise<DeathConsequences> {
  {
    const { rows } = await client.query<{ status: string; status_caused_by: string | null }>(
      'SELECT status, status_caused_by FROM citizens WHERE id = $1 FOR UPDATE',
      [input.citizenId],
    );
    const c = rows[0];
    if (!c) throw new CitizenInvariantError('not_found', `cidadão ${input.citizenId} não existe`);
    if (c.status !== 'dead') throw new CitizenInvariantError('invalid_input', `cidadão ${input.citizenId} não está morto (${c.status})`);
    const causedBy = causedBySchema.safeParse(input.causedBy ?? c.status_caused_by ?? '');
    if (!causedBy.success) throw new CitizenInvariantError('invalid_input', 'caused_by inválido para o reprocessamento');
    const virtualTime = (await lastDeathVirtualTime(client, input.citizenId)) ?? (await worldVirtualTime(client));
    return applyDeathConsequencesTx(client, { citizenId: input.citizenId, causedBy: causedBy.data, virtualTime });
  }
}

/** Evento 'death' (−1 na região) para npc individual contado; nada para os demais. */
async function recordIndividualDeath(client: PoolClient, citizenId: string, causedBy: string, virtualTime?: Date): Promise<void> {
  const { rows } = await client.query<{ region: string | null; counted: boolean }>(
    `SELECT region, (kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing')) AS counted
       FROM citizens WHERE id = $1`,
    [citizenId],
  );
  const r = rows[0];
  if (!r?.counted || !r.region) return;
  // Uma chave por episódio: quem voltou (immigration/adjustment) pode morrer de novo.
  // O chamador já travou a linha do cidadão, então a contagem não corre.
  const prev = await client.query<{ n: number }>(
    `SELECT count(DISTINCT e.id)::int AS n FROM demographic_events e JOIN demographic_moves m ON m.event_id = e.id
      WHERE e.type = 'death' AND m.citizen_id = $1`,
    [citizenId],
  );
  const ev = await openEvent(client, {
    idempotency_key: `death:${citizenId}:${prev.rows[0]!.n + 1}`,
    type: 'death',
    caused_by: causedBy,
    virtual_time: virtualTime ?? (await worldVirtualTime(client)),
  });
  if (!ev) throw new Error(`morte: evento death de ${citizenId} já existe`);
  await moveIndividual(client, ev, citizenId, r.region, -1);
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

export async function getVehiclePositionHistory(db: Db, vehicleId: string): Promise<PositionLogEntry[]> {
  const { rows } = await db.query<PositionLogEntry>(
    `SELECT id, from_position, to_position, caused_by, changed_at
       FROM vehicle_position_log WHERE vehicle_id = $1 ORDER BY id`,
    [vehicleId],
  );
  return rows;
}

export interface StatusLogEntry {
  id: string;
  from_status: string;
  to_status: string;
  caused_by: string;
  changed_at: Date;
}

export async function getStatusHistory(db: Db, citizenId: string): Promise<StatusLogEntry[]> {
  const { rows } = await db.query<StatusLogEntry>(
    `SELECT id, from_status, to_status, caused_by, changed_at
       FROM citizen_status_log WHERE citizen_id = $1 ORDER BY id`,
    [citizenId],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Ponto lógico atual (inclusive no meio de um trajeto)
// ---------------------------------------------------------------------------

export interface Xyz {
  x: number;
  y: number;
  z: number;
}

/** Coordenadas de uma ponta de deslocamento (UUID de lugar ou {x,y,z}). */
export async function endpointXyz(db: Db, endpoint: string | Xyz): Promise<Xyz> {
  if (typeof endpoint !== 'string') return { x: endpoint.x, y: endpoint.y, z: endpoint.z };
  const { rows } = await db.query<Xyz>('SELECT x, y, z FROM places WHERE id = $1', [endpoint]);
  if (!rows[0]) throw new CitizenInvariantError('unknown_place', `lugar inexistente: ${endpoint}`);
  return { x: rows[0].x, y: rows[0].y, z: rows[0].z };
}

/** Fração percorrida de um trajeto no instante virtual `at` (0..1). */
export function transitProgress(pos: Extract<LogicalPosition, { kind: 'in_transit' }>, at: Date): number {
  const start = Date.parse(pos.departed_at_virtual);
  const end = Date.parse(pos.eta_virtual);
  return Math.min(1, Math.max(0, (at.getTime() - start) / (end - start)));
}

/**
 * Ponto (x,y,z) onde o cidadão está logicamente no instante virtual `at`: o lugar, as coords
 * ou, em deslocamento, o ponto interpolado em linha reta entre origem e destino (no destino
 * se o ETA já passou).
 */
export async function positionXyzAt(db: Db, pos: LogicalPosition, at: Date): Promise<Xyz> {
  if (pos.kind === 'coords') return { x: pos.x, y: pos.y, z: pos.z };
  if (pos.kind === 'at_place') return endpointXyz(db, pos.place_id);
  const a = await endpointXyz(db, pos.from);
  const b = await endpointXyz(db, pos.to);
  const f = transitProgress(pos, at);
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
}

export interface AdvanceTransitInput {
  citizenId: string;
  at: Date;
  causedBy: string;
  expectedFrom: LogicalPosition;
}

/**
 * Avança um deslocamento em curso até o ponto interpolado em `at`: o trajeto continua o
 * mesmo (destino, ETA e veículo), só a origem passa a ser o ponto atual e a partida passa a
 * ser `at`. Fica no histórico (citizen_position_log) com a causa dada; o veículo que viaja
 * junto acompanha pelo trigger citizens_vehicle_follow. Não chega ao destino: com o ETA
 * vencido, use moveCitizenTx para a chegada. Sem efeito se `at` não passa da partida.
 */
export async function advanceTransitTx(client: PoolClient, input: AdvanceTransitInput): Promise<MoveCitizenResult> {
  const causedBy = causedBySchema.safeParse(input.causedBy);
  if (!causedBy.success) throw new CitizenInvariantError('invalid_input', causedBy.error.issues[0]?.message ?? 'caused_by inválido');
  const { rows } = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1 FOR UPDATE`, [
    input.citizenId,
  ]);
  const row = rows[0];
  if (!row) throw new CitizenInvariantError('not_found', `cidadão ${input.citizenId} não existe`);
  const citizen = toCitizen(row);
  if (citizen.status !== 'alive') throw new CitizenInvariantError('not_alive', `cidadão ${citizen.id} não está vivo`);
  if (!deepEqual(input.expectedFrom, citizen.logical_position)) {
    throw new CitizenInvariantError('position_conflict', 'posição atual difere da esperada (expectedFrom)');
  }
  const pos = citizen.logical_position;
  if (pos?.kind !== 'in_transit') throw new CitizenInvariantError('invalid_input', 'cidadão não está em deslocamento');
  if (input.at.getTime() <= Date.parse(pos.departed_at_virtual)) return { changed: false, citizen, vehicleMoved: null };
  if (transitProgress(pos, input.at) >= 1) {
    throw new CitizenInvariantError('invalid_input', 'ETA vencido: registre a chegada em vez de avançar');
  }
  const point = await positionXyzAt(client, pos, input.at);
  const next = logicalPositionSchema.parse({ ...pos, from: point, departed_at_virtual: input.at.toISOString() });
  await writePosition(client, 'citizens', citizen.id, next, causedBy.data);
  const updated = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1`, [citizen.id]);
  return { changed: true, citizen: toCitizen(updated.rows[0]!), vehicleMoved: pos.vehicle_id ?? null };
}

export interface SyncFromPhysicalInput {
  citizenId: string;
  coords: Xyz;
  causedBy: string;
}

/**
 * Posição reportada pela camada física (ponte) ao desmaterializar: enquanto o NPC esteve
 * materializado, quem o moveu foi o GTA, e a posição lógica fica para trás. Grava `coords`
 * como posição lógica (sem as regras de deslocamento de moveCitizen, que valem para o
 * movimento abstrato) e leva junto o veículo próprio que estava no mesmo lugar lógico (ele
 * foi materializado com o NPC). Uso restrito ao TaskEngine, com causa do evento/resultado
 * da ponte. Sem efeito se já estiver nessas coords.
 */
export async function syncFromPhysicalTx(client: PoolClient, input: SyncFromPhysicalInput): Promise<MoveCitizenResult> {
  const causedBy = causedBySchema.safeParse(input.causedBy);
  if (!causedBy.success) throw new CitizenInvariantError('invalid_input', causedBy.error.issues[0]?.message ?? 'caused_by inválido');
  const target = logicalPositionSchema.parse({ kind: 'coords', x: input.coords.x, y: input.coords.y, z: input.coords.z });
  const { rows } = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1 FOR UPDATE`, [
    input.citizenId,
  ]);
  const row = rows[0];
  if (!row) throw new CitizenInvariantError('not_found', `cidadão ${input.citizenId} não existe`);
  const citizen = toCitizen(row);
  if (citizen.status !== 'alive') throw new CitizenInvariantError('not_alive', `cidadão ${citizen.id} não está vivo`);
  const old = citizen.logical_position;
  if (deepEqual(old, target)) return { changed: false, citizen, vehicleMoved: null };
  // Veículo que viajava com o NPC (mesma posição lógica, ex.: estacionado junto): trava antes
  // de mover o cidadão (ordem cidadão → veículo) e move depois.
  const cars = await client.query<{ id: string }>(
    `SELECT id FROM vehicles WHERE owner_citizen_id = $1 AND logical_position = $2::jsonb ORDER BY id FOR UPDATE`,
    [citizen.id, JSON.stringify(old ?? {})],
  );
  await writePosition(client, 'citizens', citizen.id, target, causedBy.data);
  let vehicleMoved: string | null = null;
  for (const car of cars.rows) {
    // Se ele estava em in_transit com o carro, o trigger citizens_vehicle_follow já levou o carro.
    const cur = await client.query<{ logical_position: unknown }>('SELECT logical_position FROM vehicles WHERE id = $1', [car.id]);
    if (!deepEqual(cur.rows[0]?.logical_position, target)) await writePosition(client, 'vehicles', car.id, target, causedBy.data);
    vehicleMoved ??= car.id;
  }
  const updated = await client.query<CitizenRow>(`SELECT ${CITIZEN_COLUMNS} FROM citizens WHERE id = $1`, [citizen.id]);
  return { changed: true, citizen: toCitizen(updated.rows[0]!), vehicleMoved };
}
