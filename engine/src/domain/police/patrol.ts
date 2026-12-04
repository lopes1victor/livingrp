import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { CommandPayload, StopOutcome } from '../../bridge/contract.js';
import { STOP_OUTCOMES } from '../../bridge/contract.js';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { CommandOutbox, CommandResultContext, EnqueueInput } from '../../commands/outbox.js';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import type { AmbientOccupant, PhysicalAmbient, PhysicalDensity, Queryable } from '../../tasks/density.js';
import { traitsSchema, weeklyScheduleSchema, type Traits, type WeeklySchedule } from '../citizens/schemas.js';
import { securityBudget, type SecurityBudget } from '../government/security-budget.js';
import { JUSTICE_PLACE_IDS } from '../justice/facilities.js';
import { moveCitizen, openEvent, worldVirtualTime } from '../population/ledger.js';
import { stableUuid } from '../population/random.js';
import { publicRoleOf } from '../relations/SocialActRules.js';
import { LATEST_PLAYER_POSITIONS_SQL } from '../routine/guards.js';
import { officerFreeSql, officerReassignedSql } from './availability.js';

/**
 * Polícia física, Leva 1: viaturas NPC que patrulham perto do jogador e abordam um alvo.
 *
 * Quem é policial: cidadão NPC individualizado e vivo com ocupação vigente de título policial
 * (publicRoleOf = 'police', a mesma regra da justiça etapa 2), fora de custódia, fora de operação
 * policial aberta, sem tarefa de deslocamento ativa e com uma viatura (modelo PATROL_VEHICLE_MODEL)
 * em condição de rodar. Escolha determinística: ordem do id do cidadão.
 *
 * Quantas viaturas: `patrolCars` (inteira): floor(verba de segurança da semana / custo de
 * referência por viatura), entre o mínimo e o máximo da regra vigente (police_patrol_rules, linha
 * de maior id). É o número por jogador online, limitado pelos policiais livres.
 *
 * Ciclo da unidade (tick rápido `police:patrol`; o id da unidade vai como task_id dos comandos):
 *  planned → materialize_sent → materialized → patrol_sent ⇄ patrol_ended (o patrol termina no
 *  prazo e o tick manda outro; o jogador se afastou e o tick troca a rota) → stop_sent → stop_ended
 *  → patrol_sent ... e, quando o jogador sai, a verba cai ou a unidade quebra: dismiss_sent → gone
 *  (ou lost, se a ponte não conseguiu apagar).
 * A tarefa do policial (tasks, is_movement) marca o corpo ocupado: PATROL enquanto patrulha,
 * STOP_TARGET durante a abordagem. Sem `params.physical` (o teto de densidade não as conta; ver PR).
 *
 * Abordagem (`orderStop`, por enquanto só admin/teste): escolhe a unidade viva mais perto do alvo,
 * grava police_stops (ordered), troca a tarefa para STOP_TARGET e o tick manda npc.stop_target. O
 * desfecho volta como evento `police.stop.ended` (stopped, target_fled, lost_sight, failed ou
 * cancelled) e pelos ganchos `onStopEnded`, na mesma transação: é onde a Leva 2 se pendura.
 */

/** Capacidade da ponte (LW_BRIDGE_CAPABILITIES) que traz npc.patrol e npc.stop_target. */
export const PATROL_CAPABILITY = 'patrol';
/**
 * Policial da viatura: csb_cop (LSPD). O s_m_y_cop_01 e os demais s_*_cop/sheriff/ranger estão na lista do
 * qbx_entitiesblacklist (qbx_smallresources), que apaga o ped logo depois de criado: o npc.materialize da
 * patrulha falhava quase sempre (teste ao vivo de 04/12). Precisa estar em lw_npc_ped_models da ponte.
 */
export const PATROL_PED_MODEL = 'csb_cop';
export const PATROL_VEHICLE_MODEL = 'police';
export const PATROL_CAUSE = 'seed:police:patrol';
/** Prazo de cada npc.patrol (s): ao fim, a ponte responde ok e o tick manda outra volta. */
export const PATROL_TIMEOUT_S = 1800;
export const STOP_TIMEOUT_S = 300;
export const DISMISS_TIMEOUT_S = 120;
/** Depois de uma unidade encerrar, o mesmo lugar (jogador, slot) espera isto (s reais). */
export const SLOT_COOLDOWN_S = 60;
/** O jogador se afastou mais que isto × raio do centro da rota: rota nova. */
export const REROUTE_FACTOR = 1.5;
/** `rejected capacity` da ponte: a viatura volta a `planned` e espera isto (s reais) antes de pedir de novo. */
export const PATROL_CAPACITY_RETRY_S = 30;

const LIVE = ['planned', 'materialize_sent', 'materialized', 'patrol_sent', 'patrol_ended', 'stop_sent', 'stop_ended', 'dismiss_sent'] as const;
const FINAL = ['gone', 'lost'] as const;
/** Estados em que a viatura ocupa (ou vai ocupar) vaga no teto físico da região. */
const OCCUPYING = ['materialize_sent', 'materialized', 'patrol_sent', 'patrol_ended', 'stop_sent', 'stop_ended', 'dismiss_sent'] as const;
/** Estados em que um `dematerialized` da ponte (fora de um npc.dematerialize do motor) encerra a unidade. */
const VANISH_CHECK = ['materialized', 'patrol_sent', 'patrol_ended', 'stop_sent', 'stop_ended'] as const;
type UnitStatus = (typeof LIVE)[number] | (typeof FINAL)[number];
/** Estados em que a unidade está no mundo e pode receber outra ordem. */
const READY = new Set<UnitStatus>(['materialized', 'patrol_sent', 'patrol_ended', 'stop_ended']);
const ACTIVE_MOVEMENT = ['accepted', 'en_route', 'arrived', 'in_progress'];
/**
 * Falhas da patrulha/abordagem que tiram a viatura do serviço: corpo ou carro fora de condição, ou a
 * ponte sem a entidade (reiniciou, recusou por estado). Sem isso, o tick mandaria outra volta para sempre.
 */
const FATAL_DETAILS = new Set([
  'ped_dead', 'vehicle_destroyed', 'entity_lost', 'ped_left_vehicle', 'cannot_reenter', 'reenter_failed',
  'not_materialized', 'bridge_restart', 'invalid_state', 'no_vehicle',
]);
/** Falhas em que nada ficou no mundo: a unidade encerra direto (`gone`), sem npc.dematerialize. */
const ENTITY_GONE = new Set(['not_materialized', 'bridge_restart']);
/** Recusas de materialize por configuração do servidor: não se resolvem sozinhas (alerta e espera longa). */
export const SPAWN_CONFIG_FAILURES = ['model_not_allowed', 'vehicle_type_unknown', 'plate_conflict'] as const;
/** Espera (s reais) do lugar (jogador, slot) depois de uma recusa de configuração. */
export const SPAWN_FAILED_COOLDOWN_S = 900;

type Xyz = { x: number; y: number; z: number };
type Db = Pick<PoolClient, 'query'>;

// ---------------------------------------------------------------------------
// Regra
// ---------------------------------------------------------------------------

export interface PatrolRuleInput {
  centsPerCar: number;
  minCars: number;
  maxCars: number;
  radiusM: number;
}

export interface PatrolRule extends PatrolRuleInput {
  id: number;
}

/**
 * Viaturas por jogador online: floor(verba semanal de segurança / custo por viatura), limitado a
 * [mínimo, máximo]. Verba ausente ou negativa conta como 0 (fica o mínimo).
 */
export function patrolCars(rule: Pick<PatrolRuleInput, 'centsPerCar' | 'minCars' | 'maxCars'>, weeklySecurityCents: number): number {
  const budget = Number.isFinite(weeklySecurityCents) && weeklySecurityCents > 0 ? weeklySecurityCents : 0;
  const raw = Math.floor(budget / rule.centsPerCar);
  return Math.min(rule.maxCars, Math.max(rule.minCars, raw));
}

/**
 * Rota da viatura `slot`: 4 pontos num círculo de raio `radiusM` em volta do jogador, girados por
 * slot (45° cada) para duas viaturas não andarem juntas. A ponte encosta cada ponto na rua.
 */
export function patrolRoute(center: Xyz, radiusM: number, slot: number): Xyz[] {
  const base = ((slot - 1) * Math.PI) / 4;
  return [0, 1, 2, 3].map((k) => {
    const a = base + (k * Math.PI) / 2;
    return { x: round1(center.x + radiusM * Math.cos(a)), y: round1(center.y + radiusM * Math.sin(a)), z: round1(center.z) };
  });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function dist2d(a: Xyz, b: Xyz): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isXyz(c: unknown): c is Xyz {
  const o = c as Partial<Xyz> | null;
  return !!o && Number.isFinite(o.x) && Number.isFinite(o.y) && Number.isFinite(o.z);
}

export async function currentPatrolRule(client: Db): Promise<PatrolRule | null> {
  const { rows } = await client.query<{ id: string; c: string; mi: number; ma: number; r: number }>(
    `SELECT id, cents_per_car AS c, min_cars AS mi, max_cars AS ma, patrol_radius_m AS r FROM police_patrol_rules ORDER BY id DESC LIMIT 1`,
  );
  const r = rows[0];
  return r ? { id: Number(r.id), centsPerCar: Number(r.c), minCars: r.mi, maxCars: r.ma, radiusM: r.r } : null;
}

/** Linha da regra igual à configuração (nova linha só se algum valor mudou). */
export async function ensurePatrolRules(client: Db, r: PatrolRuleInput, causedBy = PATROL_CAUSE): Promise<{ id: number; inserted: boolean }> {
  if (r.maxCars < r.minCars) throw new Error('patrulha: LW_POLICE_PATROL_MAX_CARS precisa ser ≥ LW_POLICE_PATROL_MIN_CARS');
  const cur = await currentPatrolRule(client);
  if (cur && cur.centsPerCar === r.centsPerCar && cur.minCars === r.minCars && cur.maxCars === r.maxCars && cur.radiusM === r.radiusM) {
    return { id: cur.id, inserted: false };
  }
  const ins = await client.query<{ id: string }>(
    `INSERT INTO police_patrol_rules (cents_per_car, min_cars, max_cars, patrol_radius_m, caused_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [r.centsPerCar, r.minCars, r.maxCars, r.radiusM, causedBy],
  );
  return { id: Number(ins.rows[0]!.id), inserted: true };
}

/**
 * Verba de segurança da semana virtual de `at`: a mesma base da escolta do governador
 * (`securityBudget`, a conta do fechamento do tesouro: a lei vigente em W, ou a da semana inicial
 * antes dela; 0 sem lei nenhuma ou na semana inicial já fechada sem receita). Nada é lançado no ledger.
 */
export async function weeklySecurityBudget(client: Db, at: Date): Promise<SecurityBudget> {
  return securityBudget(client, at);
}

/** Policiais livres para uma viatura, em ordem de id (determinística). */
export async function availablePatrolOfficers(client: Db, max: number): Promise<Array<{ citizen_id: string; vehicle_id: string }>> {
  if (max <= 0) return [];
  const { rows } = await client.query<{ id: string; titles: string[]; vehicle_id: string | null }>(
    `SELECT c.id, array_agg(o.title) AS titles,
            (SELECT v.id FROM vehicles v
              WHERE v.owner_citizen_id = c.id AND v.model = $1 AND v.state IN ('ok', 'damaged')
                AND NOT EXISTS (SELECT 1 FROM police_patrol_units u WHERE u.vehicle_id = v.id AND u.status NOT IN ('gone', 'lost'))
              ORDER BY v.created_at, v.id LIMIT 1) AS vehicle_id
       FROM citizens c JOIN occupations o ON o.citizen_id = c.id AND o.valid_to IS NULL
      WHERE c.kind = 'npc' AND c.status = 'alive' AND c.population_tier = 'individual'
        AND ${officerFreeSql('c.id')}
        AND NOT EXISTS (SELECT 1 FROM police_operation_members m WHERE m.citizen_id = c.id AND m.left_at_virtual IS NULL)
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.assignee_citizen_id = c.id AND t.is_movement AND t.status = ANY($2::text[]))
      GROUP BY c.id ORDER BY c.id`,
    [PATROL_VEHICLE_MODEL, ACTIVE_MOVEMENT],
  );
  return rows
    .filter((r) => r.vehicle_id !== null && publicRoleOf(r.titles) === 'police')
    .slice(0, max)
    .map((r) => ({ citizen_id: r.id, vehicle_id: r.vehicle_id! }));
}

// ---------------------------------------------------------------------------
// Seed: 4 PMs com viatura na delegacia de Mission Row
// ---------------------------------------------------------------------------

export const POLICE_IDS = {
  officers: [
    '10000000-0000-4000-8000-000000000101',
    '10000000-0000-4000-8000-000000000102',
    '10000000-0000-4000-8000-000000000103',
    '10000000-0000-4000-8000-000000000104',
  ],
  vehicles: [
    '40000000-0000-4000-8000-000000000101',
    '40000000-0000-4000-8000-000000000102',
    '40000000-0000-4000-8000-000000000103',
    '40000000-0000-4000-8000-000000000104',
  ],
  occupations: [
    '50000000-0000-4000-8000-000000000101',
    '50000000-0000-4000-8000-000000000102',
    '50000000-0000-4000-8000-000000000103',
    '50000000-0000-4000-8000-000000000104',
  ],
} as const;

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const POLICE_SCHEDULE: WeeklySchedule = {
  version: 1,
  entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: JUSTICE_PLACE_IDS.missionRow, note: 'plantão da patrulha' }],
};

interface OfficerSeed {
  first_name: string;
  last_name: string;
  birth_date: string;
  sex: 'f' | 'm';
  traits: Traits;
}

const OFFICERS: OfficerSeed[] = [
  { first_name: 'Márcio', last_name: 'Teixeira', birth_date: '1985-02-14', sex: 'm', traits: { tags: ['policial militar', 'patrulha'], values: ['ordem'] } },
  { first_name: 'Juliana', last_name: 'Prado', birth_date: '1992-08-30', sex: 'f', traits: { tags: ['policial militar', 'patrulha'], values: ['disciplina'] } },
  { first_name: 'Anderson', last_name: 'Lima', birth_date: '1988-06-03', sex: 'm', traits: { tags: ['policial militar', 'patrulha'], values: ['ordem'] } },
  { first_name: 'Renata', last_name: 'Barros', birth_date: '1990-12-19', sex: 'f', traits: { tags: ['policial militar', 'patrulha'], values: ['lealdade'] } },
];

export const POLICE_TITLE = 'Policial militar';

export interface PoliceSeedReport {
  inserted: { citizens: number; vehicles: number; occupations: number };
  rules_id: number;
  rules_inserted: boolean;
}

/**
 * Semeia 4 policiais (título "Policial militar") com viatura `police` na delegacia de Mission Row e
 * garante a regra da patrulha. Idempotente (UUIDs fixos, ON CONFLICT DO NOTHING). Exige as
 * instalações da justiça (seedJusticeFacilities, que o seed sempre roda antes).
 */
export async function seedPolicePatrol(pool: Pool, rules: PatrolRuleInput): Promise<PoliceSeedReport> {
  weeklyScheduleSchema.parse(POLICE_SCHEDULE);
  for (const o of OFFICERS) traitsSchema.parse(o.traits);
  return withTransaction(pool, async (client) => {
    const report: PoliceSeedReport = { inserted: { citizens: 0, vehicles: 0, occupations: 0 }, rules_id: 0, rules_inserted: false };
    const vt = await worldVirtualTime(client);
    const atStation = JSON.stringify({ kind: 'at_place', place_id: JUSTICE_PLACE_IDS.missionRow });
    for (const [i, o] of OFFICERS.entries()) {
      const id = POLICE_IDS.officers[i]!;
      const c = await client.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, status, traits, schedule, region,
                               logical_position, position_caused_by, position_updated_at, phone_number, sex, demotion_locked_reason)
         VALUES ($1, 'npc', $2, $3, $4, 'alive', $5::jsonb, $6::jsonb, 'los_santos', $7::jsonb, $8, clock_timestamp(), NULL, $9, 'police_patrol')
         ON CONFLICT (id) DO NOTHING`,
        [id, o.first_name, o.last_name, o.birth_date, JSON.stringify(o.traits), JSON.stringify(POLICE_SCHEDULE), atStation, PATROL_CAUSE, o.sex],
      );
      const inserted = c.rowCount ?? 0;
      report.inserted.citizens += inserted;
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      if (inserted > 0) {
        const ev = await openEvent(client, { idempotency_key: `seed:police_patrol:${id}`, type: 'seed', caused_by: PATROL_CAUSE, virtual_time: vt });
        if (ev) await moveCitizen(client, ev, id, 'los_santos', 1);
      }
      const v = await client.query(
        `INSERT INTO vehicles (id, owner_citizen_id, model, plate, color, state, logical_position, position_caused_by, position_updated_at)
         VALUES ($1, $2, $3, $4, 'branco', 'ok', $5::jsonb, $6, clock_timestamp())
         ON CONFLICT (id) DO NOTHING`,
        [POLICE_IDS.vehicles[i], id, PATROL_VEHICLE_MODEL, `LSPD ${String(i + 1).padStart(3, '0')}`, atStation, PATROL_CAUSE],
      );
      report.inserted.vehicles += v.rowCount ?? 0;
      const oc = await client.query(
        `INSERT INTO occupations (id, citizen_id, title, employment_type, available_for_hire, salary_cents, pay_period, schedule, valid_from, caused_by)
         VALUES ($1, $2, $3, 'employee', false, 0, 'weekly', $4::jsonb, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [POLICE_IDS.occupations[i], id, POLICE_TITLE, JSON.stringify(POLICE_SCHEDULE), vt, PATROL_CAUSE],
      );
      report.inserted.occupations += oc.rowCount ?? 0;
    }
    const r = await ensurePatrolRules(client, rules);
    report.rules_id = r.id;
    report.rules_inserted = r.inserted;
    return report;
  });
}

// ---------------------------------------------------------------------------
// Abordagem: a ordem
// ---------------------------------------------------------------------------

export type StopTarget = { citizen_id: string } | { citizenid: string } | { coords: Xyz };

export interface OrderStopInput {
  /** Chave da ordem (idempotente): admin:<request_id>, test:..., e na Leva 2 a decisão. */
  requestKey: string;
  target: StopTarget;
  /** Só viaturas que patrulham perto deste jogador. */
  playerCitizenid?: string;
  causedBy: string;
  at: Date;
}

export type OrderStopResult =
  | { stop_id: string; unit_id: string; officer_citizen_id: string; target_kind: 'citizen' | 'player' | 'position'; created: boolean }
  | { refused: 'no_patrol_unit' | 'target_not_found' };

export interface StopEnded {
  stop_id: string;
  unit_id: string;
  officer_citizen_id: string;
  target_kind: 'citizen' | 'player' | 'position';
  target_citizen_id: string | null;
  outcome: StopOutcome | 'failed' | 'cancelled';
  detail: string | null;
  coords: Xyz | null;
  caused_by: string;
  virtual_time: Date;
}

export type StopEndedHook = (client: PoolClient, ended: StopEnded) => Promise<void>;

interface UnitRow {
  id: string;
  officer_citizen_id: string;
  vehicle_id: string;
  player_citizenid: string;
  slot: number;
  rules_id: string;
  status: UnitStatus;
  task_id: string | null;
  route_center: Xyz | null;
  cmd_key: string | null;
  step: number;
  end_reason: string | null;
  last_detail: string | null;
  /** Em `planned` depois de um `rejected capacity`, ainda dentro da espera. */
  waiting: boolean;
}

const UNIT_COLS = `id, officer_citizen_id, vehicle_id, player_citizenid, slot, rules_id, status, task_id, route_center, cmd_key, step, end_reason,
  last_detail, (status = 'planned' AND last_detail = 'bridge_capacity' AND updated_at > now() - make_interval(secs => ${PATROL_CAPACITY_RETRY_S})) AS waiting`;

interface StopRow {
  id: string;
  unit_id: string;
  officer_citizen_id: string;
  task_id: string | null;
  target_kind: 'citizen' | 'player' | 'position';
  target_citizen_id: string | null;
  target_citizenid: string | null;
  target_coords: Xyz | null;
  state: string;
  caused_by: string;
}

const STOP_COLS = `id, unit_id, officer_citizen_id, task_id, target_kind, target_citizen_id, target_citizenid, target_coords, state, caused_by`;

async function latestPlayerPosition(client: Db, citizenid: string): Promise<Xyz | null> {
  const { rows } = await client.query<{ c: Xyz }>(
    `SELECT payload->'coords' AS c FROM world_events WHERE type = 'player.position' AND payload->>'citizenid' = $1
      ORDER BY received_at DESC, id LIMIT 1`,
    [citizenid],
  );
  return isXyz(rows[0]?.c) ? rows[0]!.c : null;
}

async function latestEntityPosition(client: Db, citizenId: string, taskId?: string): Promise<Xyz | null> {
  const { rows } = await client.query<{ c: Xyz }>(
    `SELECT payload->'coords' AS c FROM world_events
      WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 AND ($2::text IS NULL OR payload->>'task_id' = $2)
      ORDER BY ingest_seq DESC LIMIT 1`,
    [citizenId, taskId ?? null],
  );
  return isXyz(rows[0]?.c) ? rows[0]!.c : null;
}

/**
 * Ordem de abordagem: a viatura viva (pronta, sem abordagem aberta) mais perto do alvo; empate ou
 * posição desconhecida → ordem do id da unidade. Idempotente pela `requestKey`.
 */
export async function orderStop(client: PoolClient, input: OrderStopInput): Promise<OrderStopResult> {
  // Uma ordem por vez decide qual viatura vai (sem duas abordagens disputando a mesma unidade); a
  // idempotência é lida sob a trava (duas requisições com o mesmo request_id não colidem no UNIQUE).
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('police:patrol:stop'))`);
  const again = await client.query<StopRow>(`SELECT ${STOP_COLS} FROM police_stops WHERE request_key = $1`, [input.requestKey]);
  if (again.rows[0]) {
    const s = again.rows[0];
    return { stop_id: s.id, unit_id: s.unit_id, officer_citizen_id: s.officer_citizen_id, target_kind: s.target_kind, created: false };
  }
  // Alvo: cidadão jogador vira alvo 'player' (a ponte acha o ped pelo citizenid do Qbox).
  let kind: 'citizen' | 'player' | 'position';
  let targetCitizenId: string | null = null;
  let targetCitizenid: string | null = null;
  let targetCoords: Xyz | null = null;
  let where: Xyz | null = null;
  if ('coords' in input.target) {
    kind = 'position';
    targetCoords = input.target.coords;
    where = targetCoords;
  } else if ('citizenid' in input.target) {
    kind = 'player';
    targetCitizenid = input.target.citizenid;
    where = await latestPlayerPosition(client, targetCitizenid);
  } else {
    const c = (
      await client.query<{ kind: string; q: string | null; status: string }>('SELECT kind, qbox_citizenid AS q, status FROM citizens WHERE id = $1', [
        input.target.citizen_id,
      ])
    ).rows[0];
    if (!c || c.status !== 'alive') return { refused: 'target_not_found' };
    if (c.kind === 'player') {
      if (!c.q) return { refused: 'target_not_found' };
      kind = 'player';
      targetCitizenid = c.q;
      where = await latestPlayerPosition(client, c.q);
    } else {
      kind = 'citizen';
      targetCitizenId = input.target.citizen_id;
      where = await latestEntityPosition(client, targetCitizenId);
    }
  }

  const units = (
    await client.query<UnitRow>(
      `SELECT ${UNIT_COLS} FROM police_patrol_units u
        WHERE u.status = ANY($1::text[]) AND u.end_reason IS NULL AND ($2::text IS NULL OR u.player_citizenid = $2)
          AND ($3::uuid IS NULL OR u.officer_citizen_id <> $3)
          AND NOT EXISTS (SELECT 1 FROM police_stops s WHERE s.unit_id = u.id AND s.state IN ('ordered', 'sent'))
        ORDER BY u.id FOR UPDATE`,
      [[...READY], input.playerCitizenid ?? null, targetCitizenId],
    )
  ).rows;
  if (units.length === 0) return { refused: 'no_patrol_unit' };
  let best = units[0]!;
  if (where) {
    let bestD = Infinity;
    for (const u of units) {
      const pos = (await latestEntityPosition(client, u.officer_citizen_id, u.id)) ?? u.route_center;
      const d = pos ? dist2d(pos, where) : Infinity;
      if (d < bestD) {
        bestD = d;
        best = u;
      }
    }
  }
  const id = stableUuid(`police_stop:${input.requestKey}`);
  const cause = `police_stop:${id}`;
  if (best.task_id) await closeTask(client, best.task_id, 'completed', null, cause, input.at);
  const taskId = await openTask(client, 'STOP_TARGET', best, { unit_id: best.id, stop_id: id }, cause, input.at);
  await client.query(
    `INSERT INTO police_stops (id, unit_id, officer_citizen_id, task_id, target_kind, target_citizen_id, target_citizenid, target_coords,
                               state, caused_by, request_key, created_virtual)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'ordered', $9, $10, $11)`,
    [id, best.id, best.officer_citizen_id, taskId, kind, targetCitizenId, targetCitizenid, targetCoords ? JSON.stringify(targetCoords) : null,
      input.causedBy, input.requestKey, input.at],
  );
  await client.query(`UPDATE police_patrol_units SET task_id = $2, updated_at = now() WHERE id = $1`, [best.id, taskId]);
  await transition(client, best.id, id, null, 'ordered', kind, input.causedBy, input.at);
  return { stop_id: id, unit_id: best.id, officer_citizen_id: best.officer_citizen_id, target_kind: kind, created: true };
}

// ---------------------------------------------------------------------------
// Tarefas do policial
// ---------------------------------------------------------------------------

async function openTask(client: Db, type: 'PATROL' | 'STOP_TARGET', unit: Pick<UnitRow, 'id' | 'officer_citizen_id'>, params: object, cause: string, vt: Date): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO tasks (type, is_movement, assignee_citizen_id, requester_citizen_id, params, status, caused_by, virtual_created_at, started_at, chain_id)
     VALUES ($1, true, $2, NULL, $3::jsonb, 'in_progress', $4, $5, now(), $6) RETURNING id`,
    [type, unit.officer_citizen_id, JSON.stringify({ unit_id: unit.id, ...params }), cause, vt, unit.id],
  );
  const id = rows[0]!.id;
  await client.query(
    `INSERT INTO task_transitions (task_id, step, from_status, to_status, caused_by, virtual_time) VALUES ($1, 1, NULL, 'in_progress', $2, $3)`,
    [id, cause, vt],
  );
  return id;
}

async function closeTask(client: Db, taskId: string, status: 'completed' | 'failed' | 'cancelled', reason: string | null, cause: string, vt: Date): Promise<void> {
  const r = await client.query(
    `UPDATE tasks SET status = $2, failure_reason = $3, finished_at = now(), updated_at = now()
      WHERE id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')`,
    [taskId, status, reason],
  );
  if ((r.rowCount ?? 0) === 0) return;
  await client.query(
    `INSERT INTO task_transitions (task_id, step, from_status, to_status, caused_by, virtual_time) VALUES ($1, 2, 'in_progress', $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [taskId, status, cause, vt],
  );
}

async function transition(client: Db, unitId: string, stopId: string | null, from: string | null, to: string, detail: string | null, causedBy: string, vt: Date): Promise<void> {
  await client.query(
    `INSERT INTO police_patrol_transitions (unit_id, stop_id, from_state, to_state, detail, caused_by, virtual_time) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [unitId, stopId, from, to, detail, causedBy, vt],
  );
}

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

export interface PolicePatrolDeps {
  clock: { peek(client: Db): Promise<Date> };
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /** Idade máxima (s reais) do player.position para o jogador contar como online. */
  playerFreshS: number;
  /**
   * Teto físico por região (F3-08). Com ele, a viatura só materializa com vaga; sem vaga fica em
   * `planned` (`region_density_cap`) e o tick tenta de novo.
   */
  density?: Pick<PhysicalDensity, 'admit'>;
}

export class PolicePatrol {
  private readonly stopHooks: StopEndedHook[] = [];

  constructor(private readonly deps: PolicePatrolDeps) {}

  /** Gancho da Leva 2: chamado na transação do resultado quando uma abordagem termina. */
  onStopEnded(hook: StopEndedHook): void {
    this.stopHooks.push(hook);
  }

  register(opts: {
    ticks: TickRegistry;
    outbox: Pick<CommandOutbox, 'onResult'>;
    tasks: { registerSignalOwner(owner: (client: PoolClient, taskId: string) => Promise<boolean>): void };
  }): void {
    opts.ticks.register('fast', 'police:patrol', async (ctx) => {
      await this.advanceAll(ctx.client, ctx.virtualTime, ctx.causedBy, (c) => ctx.enqueueCommand(c));
    });
    for (const type of ['npc.materialize', 'npc.patrol', 'npc.stop_target', 'npc.dematerialize'] as const) {
      opts.outbox.onResult(type, 'police.patrol', (ctx) => this.onResult(ctx));
    }
    opts.tasks.registerSignalOwner(async (client, taskId) => {
      const r = await client.query('SELECT 1 FROM police_patrol_units WHERE id = $1', [taskId]);
      return (r.rowCount ?? 0) > 0;
    });
  }

  /** Uma passada do tick: frota por jogador online, comandos pendentes e dispensas. */
  async advanceAll(client: PoolClient, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<void> {
    const rule = await currentPatrolRule(client);
    if (!rule) return;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('police:patrol:stop'))`);
    const players = new Map<string, Xyz>();
    const pos = await client.query<{ cid: string; x: number; y: number; z: number | null }>(
      `SELECT cid, x, y, z FROM (${LATEST_PLAYER_POSITIONS_SQL}) pp WHERE pp.received_at >= now() - make_interval(secs => $1) ORDER BY cid`,
      [this.deps.playerFreshS],
    );
    for (const p of pos.rows) {
      if (/^[A-Za-z0-9]{1,32}$/.test(p.cid) && Number.isFinite(p.x) && Number.isFinite(p.y)) players.set(p.cid, { x: p.x, y: p.y, z: p.z ?? 0 });
    }
    const budget = await weeklySecurityBudget(client, vt);
    const wanted = patrolCars(rule, budget.weekly_cents);

    const units = (await client.query<UnitRow>(`SELECT ${UNIT_COLS} FROM police_patrol_units WHERE status <> ALL($1::text[]) ORDER BY player_citizenid, slot FOR UPDATE`, [FINAL])).rows;
    const openStops = new Map(
      (await client.query<StopRow>(`SELECT ${STOP_COLS} FROM police_stops WHERE state IN ('ordered', 'sent') FOR UPDATE`)).rows.map((s) => [s.unit_id, s]),
    );
    const ids = units.map((u) => u.id);
    // A ponte apagou a entidade por conta própria (reinício, TTL): o dono do sinal engole esse
    // npc.entity.state, então o tick o lê aqui e encerra a unidade sem mandar mais nada.
    const vanished = new Map(
      (
        await client.query<{ id: string; detail: string | null }>(
          `SELECT u.id, d.detail FROM police_patrol_units u
             CROSS JOIN LATERAL (SELECT w.payload->>'detail' AS detail FROM world_events w
                                  WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = u.officer_citizen_id::text
                                    AND w.payload->>'task_id' = u.id::text AND w.payload->>'state' = 'dematerialized'
                                  ORDER BY w.ingest_seq DESC LIMIT 1) d
            WHERE u.id = ANY($1::uuid[]) AND u.status = ANY($2::text[])`,
          [ids, [...VANISH_CHECK]],
        )
      ).rows.map((r) => [r.id, r.detail ?? 'dematerialized']),
    );
    // O PM entrou em custódia ou numa operação da justiça: a viatura sai de serviço.
    const reassigned = new Set(
      (
        await client.query<{ id: string }>(`SELECT u.id FROM police_patrol_units u WHERE u.id = ANY($1::uuid[]) AND ${officerReassignedSql('u.officer_citizen_id')}`, [
          ids,
        ])
      ).rows.map((r) => r.id),
    );

    for (const u of units) {
      const player = players.get(u.player_citizenid);
      const stop = openStops.get(u.id);
      const gone = vanished.get(u.id);
      if (gone) {
        if (stop) await this.endStop(client, u, stop, stop.state === 'ordered' ? 'cancelled' : 'failed', gone, null, null, causedBy, vt);
        await this.finish(client, u, 'gone', gone, 'failed', causedBy, vt);
        continue;
      }
      const leave = !player ? 'player_offline' : u.slot > wanted ? 'over_budget' : reassigned.has(u.id) ? 'officer_reassigned' : u.end_reason;
      if (leave) {
        await this.dismiss(client, u, stop, leave, enqueue, causedBy, vt);
        continue;
      }
      await this.advance(client, u, rule, player!, stop, enqueue, causedBy, vt);
    }

    // Vagas: slots 1..wanted de cada jogador online sem unidade viva (e fora do resfriamento).
    for (const [cid, at] of players) {
      for (let slot = 1; slot <= wanted; slot++) {
        if (units.some((u) => u.player_citizenid === cid && u.slot === slot)) continue;
        const cooling = await client.query(
          `SELECT 1 FROM police_patrol_units WHERE player_citizenid = $1 AND slot = $2 AND status IN ('gone', 'lost')
              AND updated_at >= now() - make_interval(secs => CASE WHEN last_detail = ANY($4::text[]) THEN $5::int ELSE $3::int END) LIMIT 1`,
          [cid, slot, SLOT_COOLDOWN_S, [...SPAWN_CONFIG_FAILURES], SPAWN_FAILED_COOLDOWN_S],
        );
        if ((cooling.rowCount ?? 0) > 0) continue;
        const [officer] = await availablePatrolOfficers(client, 1);
        if (!officer) {
          this.deps.logger.debug({ player: cid, slot }, 'patrulha: sem policial livre para a vaga');
          break;
        }
        await this.createUnit(client, cid, slot, rule, budget, officer, at, enqueue, causedBy, vt);
      }
    }
  }

  private async createUnit(
    client: PoolClient,
    cid: string,
    slot: number,
    rule: PatrolRule,
    budget: { week: string; weekly_cents: number },
    officer: { citizen_id: string; vehicle_id: string },
    at: Xyz,
    enqueue: (c: EnqueueInput) => void,
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    const id = randomUUID();
    const cause = `police_patrol:${id}`;
    const unit: UnitRow = {
      id,
      officer_citizen_id: officer.citizen_id,
      vehicle_id: officer.vehicle_id,
      player_citizenid: cid,
      slot,
      rules_id: String(rule.id),
      status: 'planned',
      task_id: null,
      route_center: at,
      cmd_key: null,
      step: 0,
      end_reason: null,
      last_detail: null,
      waiting: false,
    };
    await client.query(
      `INSERT INTO police_patrol_units (id, officer_citizen_id, vehicle_id, player_citizenid, slot, rules_id, week, budget_cents, status,
                                        route_center, caused_by, created_virtual)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'planned', $9::jsonb, $10, $11)`,
      [id, officer.citizen_id, officer.vehicle_id, cid, slot, rule.id, budget.week, budget.weekly_cents, JSON.stringify(at), causedBy, vt],
    );
    await transition(client, id, null, null, 'planned', `slot:${slot}`, causedBy, vt);
    unit.task_id = await openTask(client, 'PATROL', unit, {}, cause, vt);
    await client.query(`UPDATE police_patrol_units SET task_id = $2 WHERE id = $1`, [id, unit.task_id]);
    this.deps.logger.info({ unit_id: id, officer: officer.citizen_id, slot, caused_by: causedBy }, 'patrulha: viatura planejada');
    await this.materialize(client, unit, rule, at, enqueue, causedBy, vt);
  }

  /**
   * Materializa a viatura escondida perto do 1º ponto da rota (a ponte escolhe o ponto fora da
   * vista do jogador), passando pelo teto da região: sem vaga, fica em `planned`.
   */
  private async materialize(client: PoolClient, u: UnitRow, rule: PatrolRule, player: Xyz, enqueue: (c: EnqueueInput) => void, causedBy: string, vt: Date): Promise<void> {
    const anchor = patrolRoute(u.route_center ?? player, rule.radiusM, u.slot)[0]!;
    if (this.deps.density) {
      const gate = await this.deps.density.admit(
        client,
        {
          taskId: u.id,
          citizenId: u.officer_citizen_id,
          at: anchor,
          // Ambientação: abaixo de tudo. Distância desconhecida (= a pior) para o pedido nunca
          // passar à frente de uma viatura já na rua, que informa distância finita (PatrolOccupants);
          // senão uma tira a outra do teto e as duas se revezam sem fim.
          priority: { playerTask: false, sliceProtagonist: false, distanceM: null, citizenId: u.officer_citizen_id },
          vt,
        },
        causedBy,
      );
      if (!gate.admitted) {
        if (u.last_detail !== 'region_density_cap') {
          await this.setStatus(client, u, 'planned', 'region_density_cap', causedBy, vt);
          u.last_detail = 'region_density_cap';
        }
        return;
      }
    }
    const v = (await client.query<{ model: string; plate: string }>('SELECT model, plate FROM vehicles WHERE id = $1', [u.vehicle_id])).rows[0];
    if (!v) {
      await this.finish(client, u, 'gone', 'vehicle_missing', 'cancelled', causedBy, vt);
      return;
    }
    const payload: CommandPayload<'npc.materialize'> = {
      citizen_id: u.officer_citizen_id,
      task_id: u.id,
      ped_model: PATROL_PED_MODEL,
      relevant_citizenid: u.player_citizenid,
      coords: anchor,
      heading: 0,
      vehicle: { model: v.model, plate: v.plate },
    };
    await this.send(client, u, 'materialize_sent', { type: 'npc.materialize', payload, causedBy: `police_patrol:${u.id}` }, enqueue, causedBy, vt);
    this.deps.logger.info({ unit_id: u.id, officer: u.officer_citizen_id, slot: u.slot, caused_by: causedBy }, 'patrulha: viatura saindo');
  }

  private async advance(
    client: PoolClient,
    u: UnitRow,
    rule: PatrolRule,
    player: Xyz,
    stop: StopRow | undefined,
    enqueue: (c: EnqueueInput) => void,
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    const cause = `police_patrol:${u.id}`;
    if (u.status === 'planned') {
      // Esperando vaga no teto da região ou o fim da espera de um `rejected capacity`.
      if (!u.waiting) await this.materialize(client, u, rule, player, enqueue, causedBy, vt);
      return;
    }
    if (stop && stop.state === 'ordered' && READY.has(u.status)) {
      const payload: CommandPayload<'npc.stop_target'> = {
        citizen_id: u.officer_citizen_id,
        task_id: u.id,
        ...(stop.target_kind === 'citizen' ? { target_citizen_id: stop.target_citizen_id! } : {}),
        ...(stop.target_kind === 'player' ? { target_citizenid: stop.target_citizenid! } : {}),
        ...(stop.target_kind === 'position' ? { coords: stop.target_coords! } : {}),
        siren: true,
        timeout_s: STOP_TIMEOUT_S,
      };
      await client.query(`UPDATE police_stops SET state = 'sent', updated_at = now() WHERE id = $1`, [stop.id]);
      await transition(client, u.id, stop.id, 'ordered', 'sent', null, causedBy, vt);
      await this.send(client, u, 'stop_sent', { type: 'npc.stop_target', payload, causedBy: `police_stop:${stop.id}` }, enqueue, causedBy, vt);
      return;
    }
    const center = u.route_center;
    const moved = !center || dist2d(center, player) > REROUTE_FACTOR * rule.radiusM;
    if (u.status === 'materialized' || u.status === 'patrol_ended' || u.status === 'stop_ended' || (u.status === 'patrol_sent' && moved)) {
      if (u.status === 'stop_ended' || !u.task_id) {
        u.task_id = await openTask(client, 'PATROL', u, {}, cause, vt);
        await client.query(`UPDATE police_patrol_units SET task_id = $2 WHERE id = $1`, [u.id, u.task_id]);
      }
      const routeCenter = u.status === 'patrol_sent' || u.status === 'patrol_ended' || u.status === 'stop_ended' || !center ? player : center;
      const payload: CommandPayload<'npc.patrol'> = {
        citizen_id: u.officer_citizen_id,
        task_id: u.id,
        waypoints: patrolRoute(routeCenter, rule.radiusM, u.slot),
        driving_style: 'careful',
        timeout_s: PATROL_TIMEOUT_S,
      };
      await client.query(`UPDATE police_patrol_units SET route_center = $2::jsonb WHERE id = $1`, [u.id, JSON.stringify(routeCenter)]);
      u.route_center = routeCenter;
      await this.send(client, u, 'patrol_sent', { type: 'npc.patrol', payload, causedBy: cause }, enqueue, causedBy, vt);
    }
  }

  /** Tira a unidade do serviço: some fora da vista (ou já encerra, se nada foi ao mundo). */
  private async dismiss(client: PoolClient, u: UnitRow, stop: StopRow | undefined, reason: string, enqueue: (c: EnqueueInput) => void, causedBy: string, vt: Date): Promise<void> {
    if (u.status === 'dismiss_sent' || u.status === 'materialize_sent' || u.status === 'stop_sent') return; // espera o resultado
    if (stop && stop.state === 'ordered') await this.endStop(client, u, stop, 'cancelled', `unit_${reason}`, null, null, causedBy, vt);
    if (u.status === 'planned') {
      await this.finish(client, u, 'gone', reason, 'cancelled', causedBy, vt);
      return;
    }
    if (!u.end_reason) await client.query(`UPDATE police_patrol_units SET end_reason = $2 WHERE id = $1`, [u.id, reason]);
    u.end_reason = reason;
    const payload: CommandPayload<'npc.dematerialize'> = {
      citizen_id: u.officer_citizen_id,
      task_id: u.id,
      mode: 'when_hidden',
      timeout_s: DISMISS_TIMEOUT_S,
    };
    await this.send(client, u, 'dismiss_sent', { type: 'npc.dematerialize', payload, causedBy: `police_patrol:${u.id}` }, enqueue, causedBy, vt);
  }

  /** Resultado de um comando da viatura (casado pela chave corrente da unidade). */
  async onResult(ctx: CommandResultContext): Promise<void> {
    const key = (await ctx.client.query<{ k: string | null }>('SELECT idempotency_key AS k FROM bridge_commands WHERE id = $1', [ctx.command.id])).rows[0]?.k;
    if (!key?.startsWith('police:')) return;
    const u = (await ctx.client.query<UnitRow>(`SELECT ${UNIT_COLS} FROM police_patrol_units WHERE cmd_key = $1 FOR UPDATE`, [key])).rows[0];
    if (!u) return; // comando antigo (a unidade já mandou outro): nada muda
    const vt = await this.deps.clock.peek(ctx.client);
    const cause = `command:${ctx.command.id}`;
    const { status, detail, data } = ctx.result;
    if (ctx.reconciliation) {
      if (ctx.command.type === 'npc.materialize' && status === 'ok' && (u.status === 'gone' || u.status === 'lost')) {
        await this.reconcileSpawn(ctx.client, u, cause, vt);
      }
      return;
    }
    switch (ctx.command.type) {
      case 'npc.materialize':
        if (u.status !== 'materialize_sent') return;
        if (status === 'ok') await this.setStatus(ctx.client, u, 'materialized', detail, cause, vt);
        // Ponte cheia (lw_npc_max_physical): a viatura espera PATROL_CAPACITY_RETRY_S e pede de novo.
        else if (status === 'rejected' && detail === 'capacity') await this.setStatus(ctx.client, u, 'planned', 'bridge_capacity', cause, vt);
        else {
          await this.finish(ctx.client, u, 'gone', detail ?? status, 'failed', cause, vt);
          if ((SPAWN_CONFIG_FAILURES as readonly string[]).includes(detail ?? '')) {
            // Configuração do servidor (modelo fora da lista, carro fora da tabela do qbx): o lugar
            // espera SPAWN_FAILED_COOLDOWN_S antes de tentar de novo, e o admin fica sabendo.
            await ctx.client.query(
              `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('police.patrol_spawn_failed', 'warning', $1, $2::jsonb)`,
              [cause, JSON.stringify({ unit_id: u.id, detail, ped_model: PATROL_PED_MODEL, vehicle_model: PATROL_VEHICLE_MODEL })],
            );
          }
        }
        return;
      case 'npc.patrol':
        if (u.status !== 'patrol_sent' || detail === 'superseded') return;
        if (status !== 'ok' && ENTITY_GONE.has(detail ?? '')) {
          await this.finish(ctx.client, u, 'gone', detail, 'failed', cause, vt);
          return;
        }
        if (status !== 'ok' && FATAL_DETAILS.has(detail ?? '')) {
          await ctx.client.query(`UPDATE police_patrol_units SET end_reason = $2 WHERE id = $1`, [u.id, detail]);
        }
        await this.setStatus(ctx.client, u, 'patrol_ended', detail ?? status, cause, vt);
        return;
      case 'npc.stop_target': {
        if (u.status !== 'stop_sent' || detail === 'superseded') return;
        const stop = (await ctx.client.query<StopRow>(`SELECT ${STOP_COLS} FROM police_stops WHERE unit_id = $1 AND state = 'sent' FOR UPDATE`, [u.id])).rows[0];
        const outcome = status === 'ok' && (STOP_OUTCOMES as readonly string[]).includes(String(data.outcome)) ? (data.outcome as StopOutcome) : 'failed';
        if (status !== 'ok' && FATAL_DETAILS.has(detail ?? '')) {
          await ctx.client.query(`UPDATE police_patrol_units SET end_reason = $2 WHERE id = $1`, [u.id, detail]);
        }
        await this.setStatus(ctx.client, u, 'stop_ended', outcome === 'failed' ? (detail ?? status) : outcome, cause, vt);
        if (stop) await this.endStop(ctx.client, u, stop, outcome, outcome === 'failed' ? (detail ?? status) : null, data, isXyz(data.coords) ? data.coords : null, cause, vt);
        if (status !== 'ok' && ENTITY_GONE.has(detail ?? '')) await this.finish(ctx.client, u, 'gone', detail, 'failed', cause, vt);
        return;
      }
      case 'npc.dematerialize':
        if (u.status !== 'dismiss_sent') return;
        // `bridge_restart`/`not_materialized`: a ponte reiniciou no meio e já apagou tudo; nada ficou no mundo.
        if (status === 'ok' || ENTITY_GONE.has(detail ?? '')) {
          await this.finish(ctx.client, u, 'gone', detail, 'completed', cause, vt);
        } else {
          // A ponte não apagou (prazo, jogador a bordo): o TTL de segurança dela limpa depois.
          await this.finish(ctx.client, u, 'lost', detail ?? status, 'completed', cause, vt);
          await ctx.client.query(
            `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('police.patrol_lost', 'warning', $1, $2::jsonb)`,
            [cause, JSON.stringify({ unit_id: u.id, detail: detail ?? status })],
          );
        }
        return;
      default:
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Ajudantes
  // -------------------------------------------------------------------------

  private async endStop(
    client: PoolClient,
    u: UnitRow,
    stop: StopRow,
    outcome: StopEnded['outcome'],
    detail: string | null,
    data: Record<string, unknown> | null,
    coords: Xyz | null,
    cause: string,
    vt: Date,
  ): Promise<void> {
    const state = outcome;
    await client.query(
      `UPDATE police_stops SET state = $2, detail = $3, result = $4::jsonb, ended_virtual = $5, updated_at = now() WHERE id = $1`,
      [stop.id, state, detail, data ? JSON.stringify(data) : null, vt],
    );
    await transition(client, u.id, stop.id, stop.state, state, detail, cause, vt);
    if (stop.task_id) {
      const taskStatus = outcome === 'failed' ? 'failed' : outcome === 'cancelled' ? 'cancelled' : 'completed';
      await client.query(`UPDATE tasks SET params = params || $2::jsonb WHERE id = $1`, [stop.task_id, JSON.stringify({ outcome })]);
      await closeTask(client, stop.task_id, taskStatus, outcome === 'failed' ? detail : null, cause, vt);
    }
    const ended: StopEnded = {
      stop_id: stop.id,
      unit_id: u.id,
      officer_citizen_id: u.officer_citizen_id,
      target_kind: stop.target_kind,
      target_citizen_id: stop.target_citizen_id,
      outcome,
      detail,
      coords,
      caused_by: stop.caused_by,
      virtual_time: vt,
    };
    // Evento do mundo (sem o citizenid do jogador: o painel não o mostra; quem precisa lê police_stops).
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'police.stop.ended', $2::jsonb, now(), $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [
        stableUuid(`police:stop_ended:${stop.id}`),
        JSON.stringify({
          stop_id: stop.id,
          unit_id: u.id,
          officer_citizen_id: u.officer_citizen_id,
          target_kind: stop.target_kind,
          target_citizen_id: stop.target_citizen_id,
          outcome,
          detail,
          ...(coords ? { coords } : {}),
          ordered_by: stop.caused_by,
        }),
        vt,
        `police_stop:${stop.id}`,
      ],
    );
    this.deps.logger.info({ stop_id: stop.id, unit_id: u.id, outcome, detail }, 'patrulha: abordagem encerrada');
    for (const hook of this.stopHooks) await hook(client, ended);
  }

  /**
   * Reconciliação tardia: a unidade já tinha encerrado (final incerto do materialize) e a ponte diz
   * que a viatura existe. Se o policial, o carro e a vaga ainda estão livres, a unidade volta a
   * `materialized` com `end_reason = reconciled`, e o próximo tick manda o `npc.dematerialize`
   * `when_hidden` (o motor tira a viatura, sem esperar o TTL da ponte). Se outra unidade já os
   * ocupa, fica o alerta `police.patrol_orphan` e o TTL da ponte limpa.
   */
  private async reconcileSpawn(client: PoolClient, u: UnitRow, cause: string, vt: Date): Promise<void> {
    const busy = await client.query(
      `SELECT 1 FROM police_patrol_units
        WHERE id <> $1 AND status <> ALL($2::text[])
          AND (officer_citizen_id = $3 OR vehicle_id = $4 OR (player_citizenid = $5 AND slot = $6)) LIMIT 1`,
      [u.id, FINAL, u.officer_citizen_id, u.vehicle_id, u.player_citizenid, u.slot],
    );
    if ((busy.rowCount ?? 0) > 0) {
      await client.query(
        `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('police.patrol_orphan', 'warning', $1, $2::jsonb)`,
        [cause, JSON.stringify({ unit_id: u.id, officer_citizen_id: u.officer_citizen_id })],
      );
      return;
    }
    const from = u.status;
    await client.query(
      `UPDATE police_patrol_units SET status = 'materialized', end_reason = 'reconciled', last_detail = 'reconciled', ended_virtual = NULL,
                                      updated_at = now() WHERE id = $1`,
      [u.id],
    );
    u.status = 'materialized';
    u.end_reason = 'reconciled';
    await transition(client, u.id, null, from, 'materialized', 'reconciled', cause, vt);
    this.deps.logger.warn({ unit_id: u.id, officer: u.officer_citizen_id }, 'patrulha: viatura reconciliada; dispensando');
  }

  /** Encerra a unidade (gone/lost) e a tarefa corrente do policial. */
  private async finish(client: PoolClient, u: UnitRow, to: 'gone' | 'lost', detail: string | null, taskStatus: 'completed' | 'failed' | 'cancelled', cause: string, vt: Date): Promise<void> {
    const from = u.status;
    await client.query(
      `UPDATE police_patrol_units SET status = $2, last_detail = coalesce($3, last_detail), end_reason = coalesce(end_reason, $3, $2),
                                      ended_virtual = $4, updated_at = now() WHERE id = $1`,
      [u.id, to, detail, vt],
    );
    u.status = to;
    if (u.task_id) await closeTask(client, u.task_id, taskStatus, taskStatus === 'failed' ? detail : null, cause, vt);
    await transition(client, u.id, null, from, to, detail, cause, vt);
    this.deps.logger.info({ unit_id: u.id, status: to, detail }, 'patrulha: viatura fora de serviço');
  }

  private async setStatus(client: PoolClient, u: UnitRow, to: UnitStatus, detail: string | null, cause: string, vt: Date, cmd?: { key: string; step: number }): Promise<void> {
    const from = u.status;
    await client.query(
      `UPDATE police_patrol_units SET status = $2, cmd_key = coalesce($3, cmd_key), step = coalesce($4, step),
                                      last_detail = coalesce($5, last_detail), updated_at = now() WHERE id = $1`,
      [u.id, to, cmd?.key ?? null, cmd?.step ?? null, detail],
    );
    u.status = to;
    if (cmd) {
      u.cmd_key = cmd.key;
      u.step = cmd.step;
    }
    await transition(client, u.id, null, from, to, detail, cause, vt);
  }

  /** Enfileira o comando (chave police:<unidade>:<passo>:<tipo>) e grava o novo estado. */
  private async send(
    client: PoolClient,
    u: UnitRow,
    to: UnitStatus,
    cmd: Omit<EnqueueInput, 'idempotencyKey'>,
    enqueue: (c: EnqueueInput) => void,
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    const step = u.step + 1;
    const key = `police:${u.id}:${step}:${cmd.type}`;
    enqueue({ ...cmd, idempotencyKey: key } as EnqueueInput);
    await this.setStatus(client, u, to, null, causedBy, vt, { key, step });
  }
}

/**
 * Viaturas da patrulha no teto físico da região (F3-08): cada uma ocupa vaga do materialize ao
 * fim do dematerialize, na última posição física (`npc.entity.state`) ou, antes dela, no centro da
 * rota. Prioridade de ambientação (abaixo de tarefa de jogador), com a distância da viatura ao
 * centro da rota (sempre finita: o pedido de uma viatura nova vem sem distância, a pior, e nunca
 * tira uma viatura viva do teto). Quando o teto precisa de vaga
 * para algo mais importante, `release` marca a viatura (`end_reason = density_released`) e o
 * próximo tick a dispensa fora da vista; a marca é idempotente.
 */
export class PatrolOccupants implements PhysicalAmbient {
  constructor(private readonly regionOf: (p: Xyz) => string) {}

  async occupants(client: Queryable, region: string | null): Promise<AmbientOccupant[]> {
    const { rows } = await client.query<{ citizen_id: string; center: Xyz | null; pos: Xyz | null }>(
      `SELECT u.officer_citizen_id AS citizen_id, u.route_center AS center,
              (SELECT w.payload->'coords' FROM world_events w
                WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = u.officer_citizen_id::text AND w.payload->>'task_id' = u.id::text
                ORDER BY w.ingest_seq DESC LIMIT 1) AS pos
         FROM police_patrol_units u WHERE u.status = ANY($1::text[]) ORDER BY u.officer_citizen_id`,
      [OCCUPYING],
    );
    const out: AmbientOccupant[] = [];
    for (const r of rows) {
      const at = isXyz(r.pos) ? r.pos : isXyz(r.center) ? r.center : null;
      if (!at) continue;
      const reg = this.regionOf(at);
      if (region !== null && reg !== region) continue;
      const distanceM = isXyz(r.center) ? Math.round(dist2d(at, r.center)) : 0;
      out.push({ citizen_id: r.citizen_id, region: reg, priority: { playerTask: false, sliceProtagonist: false, distanceM, citizenId: r.citizen_id } });
    }
    return out;
  }

  async release(client: PoolClient, citizenId: string): Promise<void> {
    await client.query(
      `UPDATE police_patrol_units SET end_reason = 'density_released', updated_at = now()
        WHERE officer_citizen_id = $1 AND status = ANY($2::text[]) AND end_reason IS NULL`,
      [citizenId, OCCUPYING],
    );
  }
}

/** Portão do boot: com a patrulha ligada e a ponte sem a capacidade `patrol`, um alerta por boot. */
export async function ensurePatrolSupport(client: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(PATROL_CAPABILITY)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('police.patrol_unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: PATROL_CAPABILITY })],
  );
  return false;
}
