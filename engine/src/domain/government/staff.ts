import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { npcPhoneSchema } from '../citizens/phone.js';
import { traitsSchema, weeklyScheduleSchema, type Traits, type WeeklySchedule } from '../citizens/schemas.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../population/ledger.js';
import { CitizenInvariantError, moveCitizen } from '../citizens/repository.js';
import { pgRoutineGuards } from '../routine/guards.js';
import type { Logger } from 'pino';
import { SEED_IDS } from '../../seed/carlos.js';
import { ensurePalacePlace, PALACE_PLACE_ID } from './palace.js';
import type { GuardTemperament } from '../agent/reply/voice.js';

/**
 * Equipe pessoal do governador (BACKLOG, Fase 5, Onda 1; F5-18 etapa 2): o chefe da segurança, que
 * atende o telefone e monta a comitiva, dois seguranças, que dirigem os carros de escolta, e o
 * motorista, que é o Carlos do slice (o fluxo de corrida dele não muda: o chefe só delega).
 * Comboio em formação (fase B): mais cinco seguranças sem carro (slots 3 a 7: dois em cada SUV e
 * um no banco do passageiro do carro oficial) e dois PMs fixos da escolta (`policial_escolta`: o
 * sargento dirige a viatura, a cabo vai ao lado). O chefe continua no telefone, fora dos carros.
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
  // fase B: seguranças sem carro (ocupantes das SUVs e o do carro oficial) e os PMs da viatura
  guard3: '10000000-0000-4000-8000-000000000013',
  guard4: '10000000-0000-4000-8000-000000000014',
  guard5: '10000000-0000-4000-8000-000000000015',
  guard6: '10000000-0000-4000-8000-000000000016',
  guard7: '10000000-0000-4000-8000-000000000017',
  pm1: '10000000-0000-4000-8000-000000000018',
  pm2: '10000000-0000-4000-8000-000000000019',
  pm1Vehicle: '40000000-0000-4000-8000-000000000018',
  guard3Occupation: '50000000-0000-4000-8000-000000000013',
  guard4Occupation: '50000000-0000-4000-8000-000000000014',
  guard5Occupation: '50000000-0000-4000-8000-000000000015',
  guard6Occupation: '50000000-0000-4000-8000-000000000016',
  guard7Occupation: '50000000-0000-4000-8000-000000000017',
  pm1Occupation: '50000000-0000-4000-8000-000000000018',
  pm2Occupation: '50000000-0000-4000-8000-000000000019',
} as const;

/** Viatura da PM no comboio: o mesmo modelo e o mesmo ped da patrulha (lista da ponte e do qbx). */
export const ESCORT_POLICE_VEHICLE_MODEL = 'police';
export const ESCORT_POLICE_PED_MODEL = 'csb_cop';

/** Número npwd do chefe da segurança (faixa dos NPCs, CONTRACT §4). */
export const CHIEF_PHONE = '5550100010';
/**
 * Segurança de terno e SUV preta: modelos que a ponte precisa permitir (lw_npc_ped_models /
 * lw_npc_vehicle_models). O modelo do ped vai fixo no comando (traits é estrito e não guarda modelo).
 */
export const GUARD_PED_MODEL = 's_m_m_highsec_01';
export const GUARD_VEHICLE_MODEL = 'baller';

/**
 * Seguranças como personagens (Task E, LW_GOV_GUARDS_ENABLED): número na faixa dos NPCs (conversa por
 * SMS e presencial), jeito e temperamento. Aplicado por cima do seed acima, só onde o mundo ainda
 * está como o seed deixou: número nulo e livre, traits iguais aos do seed mínimo, temperamento nulo.
 */
export interface GuardPersona {
  id: string;
  phone_number: string | null;
  /** traits do seed mínimo: só são trocados se a linha ainda estiver assim. */
  minimal_traits: Traits | null;
  traits: Traits | null;
  temperament: GuardTemperament;
}

const REGION = 'los_santos';
/** De plantão no Palácio Estadual (fachada de Rockford Hills; palace.ts), o mesmo lugar do prólogo e da ponte. */
const CITY_HALL = PALACE_PLACE_ID;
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
  role: 'chefe_seguranca' | 'seguranca' | 'policial_escolta';
  slot: number;
  vehicle?: { id: string; plate: string; model?: string; color?: string };
}

const GUARD_CREW_TRAITS = (values: string[]): Traits => ({ tags: ['segurança', 'escolta do governador'], values });
const PM_SCHEDULE = GUARD_SCHEDULE;

/** Seguranças sem carro (fase B): slots 3 a 7. Nomes fora do elenco e da patrulha. */
const CREW_SEED: Array<Pick<StaffSeed, 'id' | 'first_name' | 'last_name' | 'birth_date' | 'sex' | 'occupation_id'> & { values: string[] }> = [
  { id: STAFF_IDS.guard3, first_name: 'Wagner', last_name: 'Brito', birth_date: '1985-02-14', sex: 'm', occupation_id: STAFF_IDS.guard3Occupation, values: ['lealdade'] },
  { id: STAFF_IDS.guard4, first_name: 'Cíntia', last_name: 'Fontes', birth_date: '1993-07-08', sex: 'f', occupation_id: STAFF_IDS.guard4Occupation, values: ['atenção'] },
  { id: STAFF_IDS.guard5, first_name: 'Fábio', last_name: 'Arruda', birth_date: '1989-10-21', sex: 'm', occupation_id: STAFF_IDS.guard5Occupation, values: ['disciplina'] },
  { id: STAFF_IDS.guard6, first_name: 'Jéssica', last_name: 'Lacerda', birth_date: '1995-04-03', sex: 'f', occupation_id: STAFF_IDS.guard6Occupation, values: ['coragem'] },
  { id: STAFF_IDS.guard7, first_name: 'Rogério', last_name: 'Dantas', birth_date: '1982-12-30', sex: 'm', occupation_id: STAFF_IDS.guard7Occupation, values: ['sigilo'] },
];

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
  ...CREW_SEED.map((g, i): StaffSeed => ({
    id: g.id,
    first_name: g.first_name,
    last_name: g.last_name,
    birth_date: g.birth_date,
    sex: g.sex,
    traits: GUARD_CREW_TRAITS(g.values),
    schedule: GUARD_SCHEDULE,
    phone_number: null,
    occupation_id: g.occupation_id,
    title: 'Segurança do governador',
    role: 'seguranca',
    slot: 3 + i,
  })),
  {
    id: STAFF_IDS.pm1,
    first_name: 'Edson',
    last_name: 'Quintela',
    birth_date: '1980-09-17',
    sex: 'm',
    traits: { tags: ['policial militar', 'sargento', 'escolta do governador'], values: ['ordem', 'disciplina'] },
    schedule: PM_SCHEDULE,
    phone_number: null,
    occupation_id: STAFF_IDS.pm1Occupation,
    title: 'Sargento da PM',
    role: 'policial_escolta',
    slot: 1,
    vehicle: { id: STAFF_IDS.pm1Vehicle, plate: 'PM 0018', model: ESCORT_POLICE_VEHICLE_MODEL, color: 'branco' },
  },
  {
    id: STAFF_IDS.pm2,
    first_name: 'Tânia',
    last_name: 'Mourão',
    birth_date: '1991-01-25',
    sex: 'f',
    traits: { tags: ['policial militar', 'cabo', 'escolta do governador'], values: ['atenção'] },
    schedule: PM_SCHEDULE,
    phone_number: null,
    occupation_id: STAFF_IDS.pm2Occupation,
    title: 'Cabo da PM',
    role: 'policial_escolta',
    slot: 2,
  },
];

const SEED_BY_ID = new Map(STAFF_SEED.map((s) => [s.id, s]));

export const GUARD_PERSONAS: GuardPersona[] = [
  // O chefe já nasce com número e jeito: só ganha o temperamento.
  { id: STAFF_IDS.chief, phone_number: null, minimal_traits: null, traits: null, temperament: 'calmo' },
  {
    id: STAFF_IDS.guard1,
    phone_number: '5550100011',
    minimal_traits: SEED_BY_ID.get(STAFF_IDS.guard1)!.traits,
    traits: {
      personality: { openness: 40, conscientiousness: 80, extraversion: 35, agreeableness: 45, neuroticism: 70 },
      tags: ['ex-militar', 'sempre atento', 'segurança do governador'],
      values: ['lealdade', 'disciplina'],
      dislikes: ['multidão', 'gente chegando perto do governador sem aviso'],
      speech_style: 'frases curtas e diretas, chama o governador de "governador" e sempre aponta algum risco',
    },
    temperament: 'tenso',
  },
  {
    id: STAFF_IDS.guard2,
    phone_number: '5550100012',
    minimal_traits: SEED_BY_ID.get(STAFF_IDS.guard2)!.traits,
    traits: {
      personality: { openness: 60, conscientiousness: 75, extraversion: 75, agreeableness: 70, neuroticism: 30 },
      tags: ['ex-policial', 'bem-humorado', 'segurança do governador'],
      values: ['disciplina', 'camaradagem'],
      likes: ['futebol', 'churrasco com a equipe'],
      dislikes: ['descuido'],
      speech_style: 'descontraído e respeitoso, chama o governador de "governador", solta uma piada leve sem perder a atenção',
    },
    temperament: 'brincalhao',
  },
];

export interface GuardPersonaReport {
  phones: number;
  traits: number;
  temperaments: number;
}

/**
 * Dá número, jeito e temperamento aos seguranças (Task E). Idempotente e conservador: não sobrescreve
 * o que o mundo (ou o admin) já mudou. Mesma transação do seed da equipe.
 */
export async function applyGuardPersonas(client: PoolClient): Promise<GuardPersonaReport> {
  const report: GuardPersonaReport = { phones: 0, traits: 0, temperaments: 0 };
  for (const g of GUARD_PERSONAS) {
    if (g.phone_number) {
      const p = await client.query(
        `UPDATE citizens SET phone_number = $2
          WHERE id = $1 AND phone_number IS NULL
            AND NOT EXISTS (SELECT 1 FROM citizens WHERE phone_number = $2)`,
        [g.id, g.phone_number],
      );
      report.phones += p.rowCount ?? 0;
    }
    if (g.traits && g.minimal_traits) {
      const t = await client.query(`UPDATE citizens SET traits = $2::jsonb WHERE id = $1 AND traits = $3::jsonb`, [
        g.id,
        JSON.stringify(g.traits),
        JSON.stringify(g.minimal_traits),
      ]);
      report.traits += t.rowCount ?? 0;
    }
    const m = await client.query(`UPDATE gov_staff SET temperament = $2 WHERE citizen_id = $1 AND temperament IS NULL`, [g.id, g.temperament]);
    report.temperaments += m.rowCount ?? 0;
  }
  return report;
}

export interface EscortRulesInput {
  thresholdACents: number;
  thresholdBCents: number;
  followDistanceM: number;
}

export interface StaffSeedReport {
  inserted: { citizens: number; vehicles: number; occupations: number; staff: number };
  rules_id: number;
  rules_inserted: boolean;
  /** Equipe movida do City Services para o palácio neste seed (só quem estava livre). */
  moved_to_palace?: string[];
  /** Task E: só com `guards` (LW_GOV_GUARDS_ENABLED). */
  guards?: GuardPersonaReport;
}

function validateStaffSeed(r: EscortRulesInput): void {
  for (const s of STAFF_SEED) {
    traitsSchema.parse(s.traits);
    weeklyScheduleSchema.parse(s.schedule);
    if (s.phone_number !== null) npcPhoneSchema.parse(s.phone_number);
  }
  for (const g of GUARD_PERSONAS) {
    if (g.traits) traitsSchema.parse(g.traits);
    if (g.phone_number !== null) npcPhoneSchema.parse(g.phone_number);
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
export async function seedGovernorStaff(
  pool: Pool,
  rules: EscortRulesInput,
  opts: { guards?: boolean; logger?: Pick<Logger, 'info' | 'warn'> } = {},
): Promise<StaffSeedReport> {
  validateStaffSeed(rules);
  const report = await withTransaction(pool, async (client) => {
    const report: StaffSeedReport = { inserted: { citizens: 0, vehicles: 0, occupations: 0, staff: 0 }, rules_id: 0, rules_inserted: false };
    const vt = await worldVirtualTime(client);
    await ensurePalacePlace(client);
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
      // Mundo já semeado: a agenda nasceu com o City Services; troca só o id do lugar e preserva o resto
      // (o que o admin personalizou fica). A posição só muda depois do commit, para quem está livre (movePalaceStaff).
      if (inserted === 0) {
        await client.query(
          `UPDATE citizens SET schedule = replace(schedule::text, $2, $3)::jsonb WHERE id = $1 AND schedule::text LIKE '%' || $2 || '%'`,
          [s.id, SEED_IDS.places.cityHall, CITY_HALL],
        );
        await client.query(
          `UPDATE occupations SET schedule = replace(schedule::text, $2, $3)::jsonb WHERE id = $1 AND schedule::text LIKE '%' || $2 || '%'`,
          [s.occupation_id, SEED_IDS.places.cityHall, CITY_HALL],
        );
      }
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      if (inserted > 0) {
        const ev = await openEvent(client, { idempotency_key: `seed:gov_staff:${s.id}`, type: 'seed', caused_by: STAFF_CAUSE, virtual_time: vt });
        if (ev) await moveIndividual(client, ev, s.id, REGION, 1);
      }
      if (s.vehicle) {
        const v = await client.query(
          `INSERT INTO vehicles (id, owner_citizen_id, model, plate, color, state, logical_position, position_caused_by, position_updated_at)
           VALUES ($1, $2, $3, $4, $5, 'ok', $6::jsonb, $7, clock_timestamp())
           ON CONFLICT (id) DO NOTHING`,
          [s.vehicle.id, s.id, s.vehicle.model ?? GUARD_VEHICLE_MODEL, s.vehicle.plate, s.vehicle.color ?? 'preto', atCityHall, STAFF_CAUSE],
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
    if (opts.guards) report.guards = await applyGuardPersonas(client);
    return report;
  });
  report.moved_to_palace = await movePalaceStaff(pool, opts.logger ?? { info: () => undefined, warn: () => undefined });
  return report;
}

/**
 * Mundo já semeado: a equipe nasceu com o plantão no City Services (cityHall); passa para o palácio, mas só
 * quem está LIVRE agora (como o standby.reposition): sem tarefa de movimento ativa, sem entidade no mundo e
 * fora de comitiva viva. Quem está em serviço fica onde está e muda no próximo seed. A posição é do motor
 * (sem a ponte atualizar a do ped em jogo), então um salto no meio da escolta descolaria o motor do jogo.
 * Salto direto autorizado pela causa `seed:` (a regra do ledger de posição não admite at_place → at_place);
 * `expectedFrom` garante que só sai de quem ainda está no City Services. Devolve os ids movidos.
 */
/** Quem está ocupado agora (tarefa de movimento, entidade no mundo ou comitiva viva). */
async function busyStaff(client: PoolClient, ids: string[]): Promise<Set<string>> {
  const busy = await pgRoutineGuards.withActiveMovementTask(client, ids);
  const present = await pgRoutineGuards.materialized(client, ids);
  const convoy = await client.query<{ id: string }>(
    `SELECT DISTINCT mm.citizen_id AS id FROM motorcade_members mm JOIN motorcades m ON m.id = mm.motorcade_id
      WHERE m.state IN ('planned', 'forming', 'following', 'dissolving') AND mm.citizen_id = ANY($1::uuid[])`,
    [ids],
  );
  return new Set([...busy, ...present, ...convoy.rows.map((r) => r.id)]);
}

async function movePalaceStaff(pool: Pool, logger: Pick<Logger, 'info' | 'warn'>): Promise<string[]> {
  const ids = STAFF_SEED.map((s) => s.id);
  const oldHall = { kind: 'at_place' as const, place_id: SEED_IDS.places.cityHall };
  const target = { kind: 'at_place' as const, place_id: CITY_HALL };
  const free = await withTransaction(pool, async (client) => {
    const busy = await busyStaff(client, ids);
    return ids.filter((id) => !busy.has(id));
  });
  const moved: string[] = [];
  for (const id of free) {
    const seed = STAFF_SEED.find((s) => s.id === id);
    try {
      // Re-checagem de ocupado e carro na MESMA transação do dono (inTransaction): se o processo morrer no meio,
      // nada fica pela metade; se ficou ocupado desde a primeira consulta, desfaz tudo (rollback) e fica para depois.
      const r = await moveCitizen(
        pool,
        { citizenId: id, to: target, causedBy: STAFF_CAUSE, expectedFrom: oldHall, directJump: { authorizedBy: STAFF_CAUSE, logger } },
        {
          inTransaction: async (client, res) => {
            if (!res.changed) return;
            if ((await busyStaff(client, [id])).has(id)) throw new CitizenInvariantError('position_conflict', 'ficou ocupado durante o seed');
            if (seed?.vehicle) {
              await client.query(`SELECT lw_set_cause('position_cause', $1)`, [STAFF_CAUSE]);
              await client.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1 AND logical_position = $3::jsonb`, [seed.vehicle.id, JSON.stringify(target), JSON.stringify(oldHall)]);
            }
          },
        },
      );
      if (r.changed) moved.push(id);
    } catch (e) {
      // Não estava mais no City Services, ou ficou ocupado: fica para o próximo seed.
      if (!(e instanceof CitizenInvariantError)) throw e;
    }
  }
  if (moved.length > 0) logger.info({ moved }, 'equipe do governador movida do City Services para o palácio');
  return moved;
}
