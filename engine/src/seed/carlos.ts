import { withTransaction, type Pool, type PoolClient } from '../db.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../domain/population/ledger.js';
import { npcPhoneSchema } from '../domain/citizens/phone.js';
import {
  causedBySchema,
  logicalPositionSchema,
  traitsSchema,
  weeklyScheduleSchema,
  type LogicalPosition,
  type Traits,
  type WeeklySchedule,
} from '../domain/citizens/schemas.js';

/**
 * Seed do Carlos (motorista do vertical slice) e da família Ramos.
 *
 * Idempotente: todas as linhas têm UUID fixo e são inseridas com ON CONFLICT DO NOTHING,
 * então rodar de novo não duplica nada nem sobrescreve o estado que o mundo já mudou
 * (posição, emprego, veículo). Só os lugares (dados de referência) são atualizados se
 * as coordenadas/nomes daqui mudarem.
 */

export const SEED_CAUSE = 'seed:carlos';

/** UUIDs fixos (v4 válidos) — chaves naturais do seed. */
/** Trava de rebaixamento da família do slice (ADR 0006 §8). */
export const SLICE_PROTAGONIST = 'slice_protagonist';

export const SEED_IDS = {
  places: {
    ramosHome: '30000000-0000-4000-8000-000000000001',
    cityHall: '30000000-0000-4000-8000-000000000002',
    taxiStand: '30000000-0000-4000-8000-000000000003',
  },
  citizens: {
    carlos: '10000000-0000-4000-8000-000000000001',
    marta: '10000000-0000-4000-8000-000000000002',
    lucas: '10000000-0000-4000-8000-000000000003',
  },
  household: '20000000-0000-4000-8000-000000000001',
  carlosVehicle: '40000000-0000-4000-8000-000000000001',
  carlosOccupation: '50000000-0000-4000-8000-000000000001',
} as const;

/**
 * Números npwd (formato ^5550\d{6}$, ver src/domain/citizens/phone.ts). Para trocar os
 * números, mude só aqui — mas lembre que o seed não sobrescreve cidadão já existente.
 */
export const SEED_PHONES = {
  carlos: '5550100001',
  marta: '5550100002',
} as const;

const REGION = 'los_santos';

interface PlaceSeed {
  id: string;
  code: string;
  name: string;
  kind: string;
  x: number;
  y: number;
  z: number;
  heading: number;
  source: string;
}

/** Coordenadas do mapa do GTA V; a origem de cada uma fica gravada em places.source. */
export const SEED_PLACES: PlaceSeed[] = [
  {
    id: SEED_IDS.places.ramosHome,
    code: 'home:ramos_family',
    name: 'Casa da família Ramos (Forum Drive, Strawberry)',
    kind: 'residence',
    x: -14.11,
    y: -1441.93,
    z: 31.1,
    heading: 0,
    source:
      'aproximação: porta da casa de Forum Drive (casa da tia do Franklin), coordenada de uso comum na comunidade FiveM; validar in-game',
  },
  {
    id: SEED_IDS.places.cityHall,
    code: 'city_hall',
    name: 'Prefeitura (City Services)',
    kind: 'government',
    x: -265.0,
    y: -963.6,
    z: 31.2,
    heading: 0,
    source: 'resources/[qbx]/qbx_cityhall/config/shared.lua: cityhalls[1].coords',
  },
  {
    id: SEED_IDS.places.taxiStand,
    code: 'workplace:downtown_cab_co',
    name: 'Ponto de espera de motoristas (Downtown Cab Co.)',
    kind: 'workplace',
    x: 909.5,
    y: -177.35,
    z: 74.22,
    heading: 238.5,
    source: 'resources/[qbx]/qbx_taxijob/config/client.lua: locations.main.coords',
  },
];

const HOME = SEED_IDS.places.ramosHome;
const STAND = SEED_IDS.places.taxiStand;
const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [0, 6];

/** Expediente do Carlos (também é a agenda da ocupação). */
const CARLOS_WORK_BLOCKS: WeeklySchedule['entries'] = [
  { days: WEEKDAYS, start: '07:30', end: '12:00', activity: 'work', place_id: STAND, note: 'aguardando clientes no ponto' },
  { days: WEEKDAYS, start: '13:00', end: '17:30', activity: 'work', place_id: STAND, note: 'aguardando clientes no ponto' },
];

export const CARLOS_SCHEDULE: WeeklySchedule = {
  version: 1,
  entries: [
    { days: WEEKDAYS, start: '00:00', end: '06:00', activity: 'sleep', place_id: HOME },
    { days: WEEKDAYS, start: '06:00', end: '06:45', activity: 'wake_up', place_id: HOME, note: 'café com a família' },
    { days: WEEKDAYS, start: '06:45', end: '07:30', activity: 'commute', place_id: null, note: 'casa → ponto' },
    ...CARLOS_WORK_BLOCKS.slice(0, 1),
    { days: WEEKDAYS, start: '12:00', end: '13:00', activity: 'lunch', place_id: null, note: 'almoço perto do ponto' },
    ...CARLOS_WORK_BLOCKS.slice(1),
    { days: WEEKDAYS, start: '17:30', end: '18:15', activity: 'commute', place_id: null, note: 'ponto → casa' },
    { days: WEEKDAYS, start: '18:15', end: '22:30', activity: 'home', place_id: HOME },
    { days: WEEKDAYS, start: '22:30', end: '24:00', activity: 'sleep', place_id: HOME },
    { days: WEEKEND, start: '00:00', end: '08:00', activity: 'sleep', place_id: HOME },
    { days: WEEKEND, start: '08:00', end: '09:00', activity: 'wake_up', place_id: HOME },
    { days: WEEKEND, start: '09:00', end: '23:00', activity: 'leisure', place_id: HOME, note: 'folga com a família' },
    { days: WEEKEND, start: '23:00', end: '24:00', activity: 'sleep', place_id: HOME },
  ],
};

export const CARLOS_TRAITS: Traits = {
  personality: { openness: 45, conscientiousness: 82, extraversion: 55, agreeableness: 72, neuroticism: 30 },
  tags: ['pontual', 'cauteloso ao volante', 'pai de família', 'conhece bem Los Santos'],
  values: ['família', 'honestidade', 'trabalho'],
  likes: ['futebol', 'rádio AM', 'café forte'],
  dislikes: ['atrasos', 'direção agressiva', 'calote'],
  speech_style: 'educado e direto, frases curtas, chama o cliente de "chefe"',
};

interface CitizenSeed {
  id: string;
  first_name: string;
  last_name: string;
  birth_date: string;
  traits: Traits;
  schedule: WeeklySchedule | null;
  phone_number: string | null;
  role: 'head' | 'spouse' | 'child';
  /** ADR 0006: npc tem sexo (coluna). */
  sex: 'f' | 'm';
}

export const SEED_CITIZENS: CitizenSeed[] = [
  {
    // 45 anos em 2026.
    id: SEED_IDS.citizens.carlos,
    first_name: 'Carlos',
    last_name: 'Ramos',
    birth_date: '1981-06-14',
    traits: CARLOS_TRAITS,
    schedule: CARLOS_SCHEDULE,
    phone_number: SEED_PHONES.carlos,
    role: 'head',
    sex: 'm',
  },
  {
    id: SEED_IDS.citizens.marta,
    first_name: 'Marta',
    last_name: 'Ramos',
    birth_date: '1984-02-02',
    traits: {
      personality: { openness: 60, conscientiousness: 75, extraversion: 65, agreeableness: 70, neuroticism: 40 },
      tags: ['organizada', 'cuida das contas da casa'],
      values: ['família', 'estabilidade'],
    },
    schedule: null,
    phone_number: SEED_PHONES.marta,
    role: 'spouse',
    sex: 'f',
  },
  {
    id: SEED_IDS.citizens.lucas,
    first_name: 'Lucas',
    last_name: 'Ramos',
    birth_date: '2012-09-21',
    traits: { tags: ['estudante', 'fã de videogame'] },
    schedule: null,
    phone_number: null,
    role: 'child',
    sex: 'm',
  },
];

const AT_HOME: LogicalPosition = { kind: 'at_place', place_id: HOME };

export const CARLOS_VEHICLE = {
  id: SEED_IDS.carlosVehicle,
  owner_citizen_id: SEED_IDS.citizens.carlos,
  // Declasse Asea: sedã comum de Los Santos.
  model: 'asea',
  plate: 'CRL 1981',
  color: 'prata',
} as const;

export const CARLOS_OCCUPATION = {
  id: SEED_IDS.carlosOccupation,
  citizen_id: SEED_IDS.citizens.carlos,
  title: 'Motorista particular autônomo',
  employment_type: 'self_employed',
  available_for_hire: true,
  // Salário-alvo: US$ 900,00 por semana, em centavos.
  salary_cents: 90_000n,
  pay_period: 'weekly',
  valid_from: '2026-01-01T00:00:00Z',
} as const;

export interface SeedReport {
  inserted: Record<'places' | 'citizens' | 'households' | 'household_members' | 'vehicles' | 'occupations', number>;
  updatedPlaces: number;
}

/** Valida tudo com os schemas do domínio antes de tocar no banco. */
function validateSeedData(): void {
  causedBySchema.parse(SEED_CAUSE);
  logicalPositionSchema.parse(AT_HOME);
  weeklyScheduleSchema.parse(CARLOS_SCHEDULE);
  weeklyScheduleSchema.parse({ version: 1, entries: CARLOS_WORK_BLOCKS });
  for (const c of SEED_CITIZENS) {
    traitsSchema.parse(c.traits);
    if (c.schedule) weeklyScheduleSchema.parse(c.schedule);
    if (c.phone_number !== null) npcPhoneSchema.parse(c.phone_number);
  }
}

async function insertCount(client: PoolClient, sql: string, params: unknown[]): Promise<number> {
  const result = await client.query(sql, params);
  return result.rowCount ?? 0;
}

export async function seedCarlos(pool: Pool): Promise<SeedReport> {
  validateSeedData();
  return withTransaction(pool, async (client) => {
    const report: SeedReport = {
      inserted: { places: 0, citizens: 0, households: 0, household_members: 0, vehicles: 0, occupations: 0 },
      updatedPlaces: 0,
    };

    for (const p of SEED_PLACES) {
      const { rows } = await client.query<{ inserted: boolean }>(
        `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE
           SET code = EXCLUDED.code, name = EXCLUDED.name, kind = EXCLUDED.kind, region = EXCLUDED.region,
               x = EXCLUDED.x, y = EXCLUDED.y, z = EXCLUDED.z, heading = EXCLUDED.heading, source = EXCLUDED.source
           WHERE (places.code, places.name, places.kind, places.region, places.x, places.y, places.z, places.heading, places.source)
                 IS DISTINCT FROM
                 (EXCLUDED.code, EXCLUDED.name, EXCLUDED.kind, EXCLUDED.region, EXCLUDED.x, EXCLUDED.y, EXCLUDED.z, EXCLUDED.heading, EXCLUDED.source)
         RETURNING (xmax = 0) AS inserted`,
        [p.id, p.code, p.name, p.kind, REGION, p.x, p.y, p.z, p.heading, p.source],
      );
      if (rows[0]?.inserted === true) report.inserted.places++;
      else if (rows[0]) report.updatedPlaces++;
    }

    for (const c of SEED_CITIZENS) {
      const inserted = await insertCount(
        client,
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, status, traits, schedule, region,
                               logical_position, position_caused_by, position_updated_at, phone_number, sex, demotion_locked_reason)
         VALUES ($1, 'npc', $2, $3, $4, 'alive', $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, clock_timestamp(), $10, $11, $12)
         ON CONFLICT (id) DO NOTHING`,
        [
          c.id,
          c.first_name,
          c.last_name,
          c.birth_date,
          JSON.stringify(c.traits),
          JSON.stringify(c.schedule ?? {}),
          REGION,
          JSON.stringify(AT_HOME),
          SEED_CAUSE,
          c.phone_number,
          c.sex,
          SLICE_PROTAGONIST,
        ],
      );
      report.inserted.citizens += inserted;
      // Protagonistas do slice nunca são rebaixados (documento §5.4); vale também para bancos já semeados.
      await client.query(
        `UPDATE citizens SET demotion_locked_reason = $2 WHERE id = $1 AND demotion_locked_reason IS NULL`,
        [c.id, SLICE_PROTAGONIST],
      );
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      if (inserted > 0) {
        const ev = await openEvent(client, {
          idempotency_key: `seed:carlos:${c.id}`,
          type: 'seed',
          caused_by: SEED_CAUSE,
          virtual_time: await worldVirtualTime(client),
        });
        if (ev) await moveIndividual(client, ev, c.id, REGION, 1);
      }
    }

    report.inserted.households += await insertCount(
      client,
      `INSERT INTO households (id, address, region, location, place_id)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (id) DO NOTHING`,
      [
        SEED_IDS.household,
        'Forum Drive, Strawberry, Los Santos',
        REGION,
        JSON.stringify({ coords: { x: SEED_PLACES[0]!.x, y: SEED_PLACES[0]!.y, z: SEED_PLACES[0]!.z } }),
        HOME,
      ],
    );

    // joined_virtual_at: hora do mundo no seed (0032), a mesma dos eventos seed:carlos. Os testes de
    // migração rodam o seed num esquema anterior à 0032; aí a coluna não existe e fica de fora.
    const joinedVirtual = (
      await client.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'household_members' AND column_name = 'joined_virtual_at'`,
      )
    ).rowCount === 1;
    const joinedAt = joinedVirtual ? await worldVirtualTime(client) : null;
    for (const c of SEED_CITIZENS) {
      report.inserted.household_members += await insertCount(
        client,
        joinedVirtual
          ? `INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (household_id, citizen_id) DO NOTHING`
          : `INSERT INTO household_members (household_id, citizen_id, role)
             VALUES ($1, $2, $3)
             ON CONFLICT (household_id, citizen_id) DO NOTHING`,
        joinedVirtual ? [SEED_IDS.household, c.id, c.role, joinedAt] : [SEED_IDS.household, c.id, c.role],
      );
    }

    report.inserted.vehicles += await insertCount(
      client,
      `INSERT INTO vehicles (id, owner_citizen_id, model, plate, color, state,
                             logical_position, position_caused_by, position_updated_at)
       VALUES ($1, $2, $3, $4, $5, 'ok', $6::jsonb, $7, clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [
        CARLOS_VEHICLE.id,
        CARLOS_VEHICLE.owner_citizen_id,
        CARLOS_VEHICLE.model,
        CARLOS_VEHICLE.plate,
        CARLOS_VEHICLE.color,
        JSON.stringify(AT_HOME),
        SEED_CAUSE,
      ],
    );

    report.inserted.occupations += await insertCount(
      client,
      `INSERT INTO occupations (id, citizen_id, title, employment_type, available_for_hire, salary_cents,
                                pay_period, schedule, valid_from, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
       ON CONFLICT (id) DO NOTHING`,
      [
        CARLOS_OCCUPATION.id,
        CARLOS_OCCUPATION.citizen_id,
        CARLOS_OCCUPATION.title,
        CARLOS_OCCUPATION.employment_type,
        CARLOS_OCCUPATION.available_for_hire,
        CARLOS_OCCUPATION.salary_cents.toString(),
        CARLOS_OCCUPATION.pay_period,
        JSON.stringify({ version: 1, entries: CARLOS_WORK_BLOCKS }),
        CARLOS_OCCUPATION.valid_from,
        SEED_CAUSE,
      ],
    );

    return report;
  });
}
