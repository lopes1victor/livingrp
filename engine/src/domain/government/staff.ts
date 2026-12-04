import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { npcPhoneSchema } from '../citizens/phone.js';
import { traitsSchema, weeklyScheduleSchema, type Traits, type WeeklySchedule } from '../citizens/schemas.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../population/ledger.js';
import { SEED_IDS } from '../../seed/carlos.js';

/**
 * Equipe pessoal do governador (BACKLOG, Fase 5, Onda 1; F5-18 etapa 2): o chefe da segurança, que
 * atende o telefone e monta a comitiva, dois seguranças, que dirigem os carros de escolta, e o
 * motorista, que é o Carlos do slice (o fluxo de corrida dele não muda: o chefe só delega).
 *
 * Idempotente como o seed do Carlos: UUIDs fixos e ON CONFLICT DO NOTHING; rodar de novo não
 * duplica nem sobrescreve o que o mundo mudou. A regra da escolta (gov_escort_rules) ganha linha
 * nova só quando os valores da configuração mudam (a linha de maior id vale).
 */

export const STAFF_CAUSE = 'seed:gov:staff';
export const GOVERNOR_OFFICE = 'state.governor';

export const STAFF_IDS = {
  chief: '10000000-0000-4000-8000-000000000010',
  guard1: '10000000-0000-4000-8000-000000000011',
  guard2: '10000000-0000-4000-8000-000000000012',
  guard1Vehicle: '40000000-0000-4000-8000-000000000011',
  guard2Vehicle: '40000000-0000-4000-8000-000000000012',
  chiefOccupation: '50000000-0000-4000-8000-000000000010',
  guard1Occupation: '50000000-0000-4000-8000-000000000011',
  guard2Occupation: '50000000-0000-4000-8000-000000000012',
} as const;

/** Número npwd do chefe da segurança (faixa dos NPCs, CONTRACT §4). */
export const CHIEF_PHONE = '5550100010';
/**
 * Segurança de terno e SUV preta: modelos que a ponte precisa permitir (lw_npc_ped_models /
 * lw_npc_vehicle_models). O modelo do ped vai fixo no comando (traits é estrito e não guarda modelo).
 */
export const GUARD_PED_MODEL = 's_m_m_highsec_01';
export const GUARD_VEHICLE_MODEL = 'baller';

const REGION = 'los_santos';
const CITY_HALL = SEED_IDS.places.cityHall;
const WEEKDAYS = [1, 2, 3, 4, 5];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

/** De plantão no palácio (a prefeitura do slice); o chefe atende a qualquer hora. */
const STAFF_SCHEDULE: WeeklySchedule = {
  version: 1,
  entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: CITY_HALL, note: 'plantão da segurança do governador' }],
};
const GUARD_SCHEDULE: WeeklySchedule = {
  version: 1,
  entries: [
    { days: WEEKDAYS, start: '07:00', end: '19:00', activity: 'work', place_id: CITY_HALL, note: 'plantão da escolta' },
    { days: ALL_DAYS, start: '19:00', end: '24:00', activity: 'home', place_id: CITY_HALL },
  ],
};

interface StaffSeed {
  id: string;
  first_name: string;
  last_name: string;
  birth_date: string;
  sex: 'f' | 'm';
  traits: Traits;
  schedule: WeeklySchedule;
  phone_number: string | null;
  occupation_id: string;
  title: string;
  role: 'chefe_seguranca' | 'seguranca';
  slot: number;
  vehicle?: { id: string; plate: string };
}

export const STAFF_SEED: StaffSeed[] = [
  {
    id: STAFF_IDS.chief,
    first_name: 'Roberto',
    last_name: 'Siqueira',
    birth_date: '1974-03-09',
    sex: 'm',
    traits: {
      personality: { openness: 35, conscientiousness: 90, extraversion: 40, agreeableness: 55, neuroticism: 25 },
      tags: ['ex-policial', 'discreto', 'chefe da segurança do governador'],
      values: ['lealdade', 'disciplina', 'sigilo'],
      dislikes: ['improviso', 'atraso', 'exposição desnecessária'],
      speech_style: 'formal e curto, chama o governador de "governador", confirma tudo em uma frase',
    },
    schedule: STAFF_SCHEDULE,
    phone_number: CHIEF_PHONE,
    occupation_id: STAFF_IDS.chiefOccupation,
    title: 'Chefe da segurança do governador',
    role: 'chefe_seguranca',
    slot: 1,
  },
  {
    id: STAFF_IDS.guard1,
    first_name: 'Diego',
    last_name: 'Moura',
    birth_date: '1990-11-02',
    sex: 'm',
    traits: { tags: ['segurança', 'motorista de escolta'], values: ['lealdade'] },
    schedule: GUARD_SCHEDULE,
    phone_number: null,
    occupation_id: STAFF_IDS.guard1Occupation,
    title: 'Segurança do governador',
    role: 'seguranca',
    slot: 1,
    vehicle: { id: STAFF_IDS.guard1Vehicle, plate: 'SEG 0001' },
  },
  {
    id: STAFF_IDS.guard2,
    first_name: 'Paulo',
    last_name: 'Antunes',
    birth_date: '1987-05-23',
    sex: 'm',
    traits: { tags: ['segurança', 'motorista de escolta'], values: ['disciplina'] },
    schedule: GUARD_SCHEDULE,
    phone_number: null,
    occupation_id: STAFF_IDS.guard2Occupation,
    title: 'Segurança do governador',
    role: 'seguranca',
    slot: 2,
    vehicle: { id: STAFF_IDS.guard2Vehicle, plate: 'SEG 0002' },
  },
];

export interface EscortRulesInput {
  thresholdACents: number;
  thresholdBCents: number;
  followDistanceM: number;
}

export interface StaffSeedReport {
  inserted: { citizens: number; vehicles: number; occupations: number; staff: number };
  rules_id: number;
  rules_inserted: boolean;
}

function validateStaffSeed(r: EscortRulesInput): void {
  for (const s of STAFF_SEED) {
    traitsSchema.parse(s.traits);
    weeklyScheduleSchema.parse(s.schedule);
    if (s.phone_number !== null) npcPhoneSchema.parse(s.phone_number);
  }
  if (r.thresholdBCents < r.thresholdACents) {
    throw new Error('escolta: LW_GOV_ESCORT_THRESHOLD_B_CENTS precisa ser ≥ LW_GOV_ESCORT_THRESHOLD_A_CENTS');
  }
}

/** Linha da regra da escolta igual à configuração (nova linha só se mudou). */
async function ensureEscortRules(client: PoolClient, r: EscortRulesInput): Promise<{ id: number; inserted: boolean }> {
  const cur = await client.query<{ id: string; a: string; b: string; d: number }>(
    `SELECT id, threshold_a_cents AS a, threshold_b_cents AS b, follow_distance_m AS d
       FROM gov_escort_rules ORDER BY id DESC LIMIT 1`,
  );
  const row = cur.rows[0];
  if (row && Number(row.a) === r.thresholdACents && Number(row.b) === r.thresholdBCents && row.d === r.followDistanceM) {
    return { id: Number(row.id), inserted: false };
  }
  const ins = await client.query<{ id: string }>(
    `INSERT INTO gov_escort_rules (threshold_a_cents, threshold_b_cents, follow_distance_m, caused_by)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [r.thresholdACents, r.thresholdBCents, r.followDistanceM, STAFF_CAUSE],
  );
  return { id: Number(ins.rows[0]!.id), inserted: true };
}

/**
 * Semeia a equipe do governador. Exige o seed do Carlos (motorista e prefeitura) e o do governo
 * (o cargo `state.governor` em `offices`).
 */
export async function seedGovernorStaff(pool: Pool, rules: EscortRulesInput): Promise<StaffSeedReport> {
  validateStaffSeed(rules);
  return withTransaction(pool, async (client) => {
    const report: StaffSeedReport = { inserted: { citizens: 0, vehicles: 0, occupations: 0, staff: 0 }, rules_id: 0, rules_inserted: false };
    const vt = await worldVirtualTime(client);
    const atCityHall = JSON.stringify({ kind: 'at_place', place_id: CITY_HALL });

    for (const s of STAFF_SEED) {
      const c = await client.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, status, traits, schedule, region,
                               logical_position, position_caused_by, position_updated_at, phone_number, sex, demotion_locked_reason)
         VALUES ($1, 'npc', $2, $3, $4, 'alive', $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, clock_timestamp(), $10, $11, 'gov_staff')
         ON CONFLICT (id) DO NOTHING`,
        [s.id, s.first_name, s.last_name, s.birth_date, JSON.stringify(s.traits), JSON.stringify(s.schedule), REGION, atCityHall,
          STAFF_CAUSE, s.phone_number, s.sex],
      );
      const inserted = c.rowCount ?? 0;
      report.inserted.citizens += inserted;
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      if (inserted > 0) {
        const ev = await openEvent(client, { idempotency_key: `seed:gov_staff:${s.id}`, type: 'seed', caused_by: STAFF_CAUSE, virtual_time: vt });
        if (ev) await moveIndividual(client, ev, s.id, REGION, 1);
      }
      if (s.vehicle) {
        const v = await client.query(
          `INSERT INTO vehicles (id, owner_citizen_id, model, plate, color, state, logical_position, position_caused_by, position_updated_at)
           VALUES ($1, $2, $3, $4, 'preto', 'ok', $5::jsonb, $6, clock_timestamp())
           ON CONFLICT (id) DO NOTHING`,
          [s.vehicle.id, s.id, GUARD_VEHICLE_MODEL, s.vehicle.plate, atCityHall, STAFF_CAUSE],
        );
        report.inserted.vehicles += v.rowCount ?? 0;
      }
      // Cargo do estado (Onda 1): o pagamento pelo tesouro entra com a folha da equipe; até lá, 0.
      const o = await client.query(
        `INSERT INTO occupations (id, citizen_id, title, employment_type, available_for_hire, salary_cents, pay_period, schedule, valid_from, caused_by)
         VALUES ($1, $2, $3, 'employee', false, 0, 'weekly', $4::jsonb, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [s.occupation_id, s.id, s.title, JSON.stringify(s.schedule), vt, STAFF_CAUSE],
      );
      report.inserted.occupations += o.rowCount ?? 0;
      const st = await client.query(
        `INSERT INTO gov_staff (citizen_id, principal_office, role, slot, valid_from, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (citizen_id) DO NOTHING`,
        [s.id, GOVERNOR_OFFICE, s.role, s.slot, vt, STAFF_CAUSE],
      );
      report.inserted.staff += st.rowCount ?? 0;
    }
    // O motorista é o Carlos do slice: a linha só o liga ao cargo; a corrida dele segue igual.
    const d = await client.query(
      `INSERT INTO gov_staff (citizen_id, principal_office, role, slot, valid_from, caused_by)
       SELECT $1, $2, 'motorista', 1, $3, $4 WHERE EXISTS (SELECT 1 FROM citizens WHERE id = $1)
       ON CONFLICT (citizen_id) DO NOTHING`,
      [SEED_IDS.citizens.carlos, GOVERNOR_OFFICE, vt, STAFF_CAUSE],
    );
    report.inserted.staff += d.rowCount ?? 0;
    const r = await ensureEscortRules(client, rules);
    report.rules_id = r.id;
    report.rules_inserted = r.inserted;
    return report;
  });
}
