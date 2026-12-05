import type { Pool, PoolClient } from '../../db.js';
import { withTransaction } from '../../db.js';
import { traitsSchema, weeklyScheduleSchema, type Traits, type WeeklySchedule } from '../citizens/schemas.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../population/ledger.js';
import { GOVERNOR_OFFICE } from './staff.js';

/**
 * Residência oficial do governador: seguranças de posto fixo (portão, porta, jardim, fundos, garagem e lateral).
 *
 * Quem fica nos postos NÃO é a equipe da escolta: os seguranças do comboio (`gov_staff.role =
 * 'seguranca'`, staff.ts) ficam com a escolta (escort.ts), e estes têm o papel próprio
 * `seguranca_residencia` (migração 0055). O comboio só escolhe `role = 'seguranca'`, então os dois
 * grupos nunca se misturam: ninguém da residência vira motorista de comboio e ninguém da escolta
 * fica parado num posto. O slot (1 a 8) é o posto: a ponte (lw_bridge, módulo de locais do governo)
 * liga o slot ao posto fixo da residência e materializa o ped perto do governador.
 *
 * Idempotente como o seed da equipe: UUIDs fixos e ON CONFLICT DO NOTHING; rodar de novo não duplica
 * nem sobrescreve o que o mundo mudou. Exige o seed do governo (o cargo `state.governor`).
 */

export const RESIDENCE_CAUSE = 'seed:gov:residence';
export const RESIDENCE_ROLE = 'seguranca_residencia';
export const RESIDENCE_REGION = 'los_santos';

export const RESIDENCE_PLACE_ID = '30000000-0000-4000-8000-000000000021';
/** Ped dos seguranças da residência (já liberado na ponte, junto do segurança da escolta). */
export const RESIDENCE_GUARD_PED_MODEL = 's_m_m_highsec_01';

/**
 * Os postos da residência (slot 1 a 8; o esquema aceita até 9). O slot liga o segurança ao posto da
 * ponte (`modules/places/config.lua`, que descreve as coordenadas): portão (2), porta (2), jardim,
 * fundos, garagem e lateral. Mais postos = acrescentar uma linha aqui e uma linha na ponte (e rodar o
 * seed: o que já existe não muda).
 */
export type ResidencePost = 'portao_1' | 'portao_2' | 'porta_1' | 'porta_2' | 'jardim' | 'fundos' | 'garagem' | 'lateral';

interface ResidenceGuardSeed {
  key: string;
  id: string;
  first_name: string;
  last_name: string;
  birth_date: string;
  traits: Traits;
  slot: number;
  post: ResidencePost;
}

const SCHEDULE: WeeklySchedule = {
  version: 1,
  entries: [
    { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00', activity: 'work', place_id: RESIDENCE_PLACE_ID, note: 'posto na residência oficial' },
  ],
};

const guardId = (i: number): string => `10000000-0000-4000-8000-0000000000${21 + i}`;
const occupationId = (i: number): string => `50000000-0000-4000-8000-0000000000${21 + i}`;

const GUARD_DEFS: ReadonlyArray<{ post: ResidencePost; label: string; first: string; last: string; born: string; value: string }> = [
  { post: 'portao_1', label: 'posto do portão', first: 'Marcos', last: 'Teixeira', born: '1985-02-14', value: 'disciplina' },
  { post: 'portao_2', label: 'posto do portão', first: 'Vinícius', last: 'Albuquerque', born: '1991-07-21', value: 'atenção' },
  { post: 'porta_1', label: 'posto da porta', first: 'Rafael', last: 'Bittencourt', born: '1988-08-30', value: 'lealdade' },
  { post: 'porta_2', label: 'posto da porta', first: 'Gustavo', last: 'Menezes', born: '1986-11-09', value: 'disciplina' },
  { post: 'jardim', label: 'ronda do jardim', first: 'Caio', last: 'Furtado', born: '1992-04-05', value: 'atenção' },
  { post: 'fundos', label: 'ronda dos fundos', first: 'Anderson', last: 'Pacheco', born: '1990-12-19', value: 'disciplina' },
  { post: 'garagem', label: 'posto da garagem', first: 'Leandro', last: 'Cavalcante', born: '1989-03-27', value: 'lealdade' },
  { post: 'lateral', label: 'ronda da lateral', first: 'Fábio', last: 'Nogueira', born: '1993-09-15', value: 'atenção' },
];

/** Seguranças da residência com UUID fixo (…0021 a …0028); os postos vêm na ordem de GUARD_DEFS (slot 1 a 8). */
export const RESIDENCE_GUARDS: readonly ResidenceGuardSeed[] = GUARD_DEFS.map((g, i) => ({
  key: g.post,
  id: guardId(i),
  first_name: g.first,
  last_name: g.last,
  birth_date: g.born,
  traits: { tags: ['segurança', g.label, 'residência oficial'], values: [g.value] },
  slot: i + 1,
  post: g.post,
}));

/**
 * Onde a residência fica no motor (posição lógica dos seguranças). É a casa do Michael, o padrão do
 * build atual; com o build 3717 a residência vai para a Richman Villa, mas o lugar aqui só serve de
 * âncora lógica (os peds saem da ponte, nos postos da própria residência escolhida).
 */
export const RESIDENCE_PLACE = {
  code: 'residencia_oficial',
  name: 'Residência oficial do governador',
  x: -812.0,
  y: 179.0,
  z: 72.2,
  heading: 0,
  source: 'lw_bridge modules/places/config.lua (casa do Michael, Rockford Hills); validar in-game',
} as const;

export interface ResidenceSeedReport {
  inserted: { places: number; citizens: number; occupations: number; staff: number };
}

function validateSeed(): void {
  traitsSchema.array().parse(RESIDENCE_GUARDS.map((g) => g.traits));
  weeklyScheduleSchema.parse(SCHEDULE);
  const slots = new Set(RESIDENCE_GUARDS.map((g) => g.slot));
  if (slots.size !== RESIDENCE_GUARDS.length) throw new Error('residência: slots repetidos');
  if (RESIDENCE_GUARDS.some((g) => g.slot < 1 || g.slot > 9)) throw new Error('residência: slot fora de 1 a 9 (gov_staff)');
}

export async function seedResidenceGuards(pool: Pool): Promise<ResidenceSeedReport> {
  validateSeed();
  return withTransaction(pool, async (client) => {
    const report: ResidenceSeedReport = { inserted: { places: 0, citizens: 0, occupations: 0, staff: 0 } };
    const vt = await worldVirtualTime(client);
    const p = await client.query(
      `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source)
       VALUES ($1, $2, $3, 'residence', $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
      [RESIDENCE_PLACE_ID, RESIDENCE_PLACE.code, RESIDENCE_PLACE.name, RESIDENCE_REGION, RESIDENCE_PLACE.x, RESIDENCE_PLACE.y,
        RESIDENCE_PLACE.z, RESIDENCE_PLACE.heading, RESIDENCE_PLACE.source],
    );
    report.inserted.places += p.rowCount ?? 0;
    const at = JSON.stringify({ kind: 'at_place', place_id: RESIDENCE_PLACE_ID });
    for (const g of RESIDENCE_GUARDS) {
      const c = await client.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, status, traits, schedule, region,
                               logical_position, position_caused_by, position_updated_at, sex, demotion_locked_reason)
         VALUES ($1, 'npc', $2, $3, $4, 'alive', $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, clock_timestamp(), 'm', 'gov_staff')
         ON CONFLICT (id) DO NOTHING`,
        [g.id, g.first_name, g.last_name, g.birth_date, JSON.stringify(g.traits), JSON.stringify(SCHEDULE), RESIDENCE_REGION, at, RESIDENCE_CAUSE],
      );
      const inserted = c.rowCount ?? 0;
      report.inserted.citizens += inserted;
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      if (inserted > 0) {
        const ev = await openEvent(client, { idempotency_key: `seed:gov_residence:${g.id}`, type: 'seed', caused_by: RESIDENCE_CAUSE, virtual_time: vt });
        if (ev) await moveIndividual(client, ev, g.id, RESIDENCE_REGION, 1);
      }
      const o = await client.query(
        `INSERT INTO occupations (id, citizen_id, title, employment_type, available_for_hire, salary_cents, pay_period, schedule, valid_from, caused_by)
         VALUES ($1, $2, 'Segurança da residência oficial', 'employee', false, 0, 'weekly', $3::jsonb, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [occupationId(RESIDENCE_GUARDS.indexOf(g)), g.id, JSON.stringify(SCHEDULE), vt, RESIDENCE_CAUSE],
      );
      report.inserted.occupations += o.rowCount ?? 0;
      const st = await client.query(
        `INSERT INTO gov_staff (citizen_id, principal_office, role, slot, valid_from, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (citizen_id) DO NOTHING`,
        [g.id, GOVERNOR_OFFICE, RESIDENCE_ROLE, g.slot, vt, RESIDENCE_CAUSE],
      );
      report.inserted.staff += st.rowCount ?? 0;
    }
    return report;
  });
}

export interface ResidenceGuardView {
  citizen_id: string;
  slot: number;
  post: ResidencePost | null;
  name: string;
}

const POST_BY_SLOT = new Map<number, ResidencePost>(RESIDENCE_GUARDS.map((g) => [g.slot, g.post]));

/** Seguranças vivos da residência, em ordem de posto. Quem morreu ou foi desligado não aparece. */
export async function listResidenceGuards(db: Pick<PoolClient, 'query'>): Promise<ResidenceGuardView[]> {
  const { rows } = await db.query<{ citizen_id: string; slot: number; first_name: string; last_name: string }>(
    `SELECT s.citizen_id, s.slot, c.first_name, c.last_name
       FROM gov_staff s JOIN citizens c ON c.id = s.citizen_id AND c.status = 'alive'
      WHERE s.principal_office = $1 AND s.role = $2 AND s.valid_to IS NULL
      ORDER BY s.slot`,
    [GOVERNOR_OFFICE, RESIDENCE_ROLE],
  );
  return rows.map((r) => ({
    citizen_id: r.citizen_id,
    slot: r.slot,
    post: POST_BY_SLOT.get(r.slot) ?? null,
    name: `${r.first_name} ${r.last_name}`,
  }));
}

/** O jogador `citizenid` (Qbox) ocupa o cargo de governador agora? */
export async function isSittingGovernor(db: Pick<PoolClient, 'query'>, qboxCitizenid: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code = $1 AND m.status = 'active' AND c.qbox_citizenid = $2 LIMIT 1`,
    [GOVERNOR_OFFICE, qboxCitizenid],
  );
  return rows.length > 0;
}

/**
 * O governador está numa história em curso (ou a história de abertura ainda vai começar para ele)? Então a
 * ponte NÃO o leva para casa nem grava a "primeira vez" (`lw_home_set`): o prólogo "A Posse" posiciona o
 * personagem e termina com a entrada no gabinete; a residência vale a partir do login seguinte.
 * Verdadeiro com uma `story_runs` ativa, ou com o prólogo ligado e a história ainda sem corrida e sem a flag
 * `prologo_concluido` (o primeiro login, antes de o motor abrir a corrida).
 */
export async function homeSpawnHold(db: Pick<PoolClient, 'query'>, qboxCitizenid: string, prologueEnabled: boolean): Promise<boolean> {
  const { rows } = await db.query<{ id: string; active: boolean; any_run: boolean; done: boolean }>(
    `SELECT c.id,
            EXISTS (SELECT 1 FROM story_runs r WHERE r.citizen_id = c.id AND r.status = 'active') AS active,
            EXISTS (SELECT 1 FROM story_runs r WHERE r.citizen_id = c.id AND r.story = 'prologo') AS any_run,
            COALESCE((SELECT f.value = 'true'::jsonb FROM story_flags f WHERE f.citizen_id = c.id AND f.key = 'prologo_concluido'
                       ORDER BY f.id DESC LIMIT 1), false) AS done
       FROM citizens c WHERE c.qbox_citizenid = $1 LIMIT 1`,
    [qboxCitizenid],
  );
  const r = rows[0];
  if (!r) return false;
  if (r.active) return true;
  return prologueEnabled && !r.any_run && !r.done;
}
