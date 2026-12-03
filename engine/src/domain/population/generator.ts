import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { AGE_BANDS, moveCell, moveCitizen, openEvent, type AgeBand, type IncomeBand, type Sex, type WorkStatus } from './ledger.js';
import { populationConfig } from './config.js';
import { prng, stableUuid, weightedPick } from './random.js';

/**
 * Gerador de individualizados (ADR 0006 §6, F3-02): promove pessoas das coortes a cidadãos,
 * por DOMICÍLIO, até a meta (`targetRatio` dos habitantes da região). Determinístico: o domicílio
 * n de (semente, região) usa um PRNG semeado por hash(semente, região, n), e a ordem das células
 * e das casas é a das dimensões/códigos (não a dos ids), então dois bancos iguais com a mesma
 * semente geram os mesmos domicílios. Continuar depois de `maxHouseholds` dá o mesmo resultado
 * que uma execução única (n continua do maior já usado).
 *
 * Cada domicílio é uma transação: evento 'promotion' (gen:<semente>:<região>:<n>) → casa livre
 * → para cada membro, célula compatível proporcional a size (−1) → cidadão novo (+1) → família,
 * ocupação. Qualquer falta (sem casa, sem célula) desfaz o domicílio inteiro (inclusive o
 * evento) e o gerador para com o motivo no relatório.
 */

export interface GeneratorOptions {
  seed: string;
  region: string;
  /** Meta de individualizados sobre o total da região (padrão LW_POP_INDIVIDUAL_RATIO, 0,10; meta, não limite). */
  targetRatio?: number;
  /** Teto de domicílios nesta execução. */
  maxHouseholds?: number;
  /** Hora virtual de referência (idade, início da ocupação). */
  virtualTime: Date;
}

export type StopReason = 'target_reached' | 'max_households' | 'no_free_residence' | 'no_cohort_member';

export interface GeneratorReport {
  households: number;
  citizens: number;
  stopped: StopReason;
  detail?: string;
}

type Role = 'head' | 'spouse' | 'child' | 'parent';
type HouseholdType = 'single' | 'couple' | 'couple_kids' | 'single_parent' | 'elderly' | 'elderly_single';

/**
 * Pesos dos tipos de domicílio, calibrados para a composição etária dos gerados ficar perto da
 * das coortes (GEN-04: crianças ≈ 20%, 65+ ≈ 11%, demais adultos ≈ 69%).
 */
const HOUSEHOLD_WEIGHTS: Array<[HouseholdType, number]> = [
  ['single', 40],
  ['couple', 25],
  ['couple_kids', 15],
  ['single_parent', 5],
  ['elderly', 5],
  ['elderly_single', 10],
];

const ADULT_BANDS: AgeBand[] = ['15_24', '25_34', '35_44', '45_54', '55_64'];
const CHILD_BANDS: AgeBand[] = ['0_4', '5_14'];
export const AGE_RANGE: Record<AgeBand, [number, number]> = {
  '0_4': [0, 4],
  '5_14': [5, 14],
  '15_24': [15, 24],
  '25_34': [25, 34],
  '35_44': [35, 44],
  '45_54': [45, 54],
  '55_64': [55, 64],
  '65_plus': [65, 90],
};

export const FIRST_F = ['Ana', 'Beatriz', 'Carla', 'Daniela', 'Elisa', 'Fernanda', 'Gabriela', 'Helena', 'Isabel', 'Joana', 'Larissa', 'Mariana', 'Natália', 'Paula', 'Renata', 'Sofia', 'Tatiana', 'Vera'];
export const FIRST_M = ['André', 'Bruno', 'Caio', 'Diego', 'Eduardo', 'Felipe', 'Gustavo', 'Henrique', 'Igor', 'João', 'Leonardo', 'Marcos', 'Nicolas', 'Otávio', 'Pedro', 'Rafael', 'Sérgio', 'Tiago'];
export const LAST = ['Almeida', 'Barbosa', 'Cardoso', 'Dias', 'Esteves', 'Ferreira', 'Gomes', 'Lima', 'Martins', 'Nunes', 'Oliveira', 'Pereira', 'Rocha', 'Santos', 'Teixeira', 'Vieira'];
export const JOBS: Record<IncomeBand, string[]> = {
  none: ['Bico'],
  low: ['Atendente', 'Entregador', 'Faxineiro', 'Frentista', 'Vendedor'],
  mid: ['Técnico', 'Motorista', 'Eletricista', 'Professor', 'Enfermeiro'],
  high: ['Engenheiro', 'Médico', 'Advogado', 'Gerente'],
};
/** Salário semanal (centavos) por faixa de renda. */
export const WEEKLY_WAGE: Record<IncomeBand, number> = { none: 0, low: 45_000, mid: 90_000, high: 200_000 };

class GenerationStop extends Error {
  constructor(
    readonly reason: StopReason,
    message: string,
  ) {
    super(message);
  }
}

export interface Cell {
  id: string;
  age_band: AgeBand;
  sex: Sex;
  income_band: IncomeBand;
  work_status: WorkStatus;
  size: number;
}

function rolesFor(type: HouseholdType, rnd: () => number): Role[] {
  switch (type) {
    case 'single':
      return ['head'];
    case 'couple':
      return ['head', 'spouse'];
    case 'couple_kids':
      return ['head', 'spouse', ...Array<Role>(1 + Math.floor(rnd() * 3)).fill('child')];
    case 'single_parent':
      return ['head', ...Array<Role>(1 + Math.floor(rnd() * 2)).fill('child')];
    case 'elderly':
      return ['head', 'spouse'];
    case 'elderly_single':
      return ['head'];
  }
}

async function pickCell(client: PoolClient, region: string, bands: AgeBand[], sex: Sex | null, rnd: () => number): Promise<Cell | null> {
  const { rows } = await client.query<Cell>(
    `SELECT id, age_band, sex, income_band, work_status, size FROM population_cohorts
      WHERE region_code = $1 AND size > 0 AND age_band = ANY($2::text[]) AND ($3::text IS NULL OR sex = $3)
      ORDER BY age_band, sex, income_band, work_status
        FOR UPDATE`,
    [region, bands, sex],
  );
  if (rows.length === 0) return null;
  return weightedPick(rnd, rows, (c) => c.size);
}

export async function regionState(client: Pick<PoolClient, 'query'>, region: string): Promise<{ total: number; individuals: number }> {
  const { rows } = await client.query<{ total: string; individuals: string }>(
    `SELECT coalesce((SELECT total FROM population_totals WHERE region_code = $1), 0) AS total,
            (SELECT count(*) FROM citizens
              WHERE kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing') AND region = $1) AS individuals`,
    [region],
  );
  return { total: Number(rows[0]!.total), individuals: Number(rows[0]!.individuals) };
}

async function nextHouseholdNo(client: Pick<PoolClient, 'query'>, seed: string, region: string): Promise<number> {
  const prefix = `gen:${seed}:${region}:`;
  const { rows } = await client.query<{ n: number | null }>(
    `SELECT max(substr(idempotency_key, length($1) + 1)::int) AS n FROM demographic_events WHERE idempotency_key LIKE $1 || '%'`,
    [prefix],
  );
  return (rows[0]?.n ?? 0) + 1;
}

export function birthDate(band: AgeBand, at: Date, rnd: () => number): string {
  const [lo, hi] = AGE_RANGE[band];
  const age = lo + Math.floor(rnd() * (hi - lo + 1));
  const d = new Date(Date.UTC(at.getUTCFullYear() - age - 1, at.getUTCMonth(), at.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 1 + Math.floor(rnd() * 364)); // dentro do ano em que completa `age`
  return d.toISOString().slice(0, 10);
}

/** Serializa o gerador por região (casa livre e `n` não colidem entre geradores concorrentes). */
export async function lockRegion(client: Pick<PoolClient, 'query'>, region: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('population:gen:' || $1))`, [region]);
}

/**
 * Próxima residência livre da região (a de menor código), travada; confere de novo depois do FOR UPDATE.
 *
 * O conjunto das casas ocupadas é montado UMA vez por consulta (subplano em hash) e as residências
 * são lidas em ordem de código até a primeira fora dele. Com `NOT EXISTS` + `ORDER BY ... LIMIT 1`, o
 * planejador escolhia um nested loop anti join que refiltrava a lista inteira de domicílios ocupados
 * para cada casa já ocupada: quadrático por chamada, e a consulta que dominava o GEN-04. O predicado,
 * a ordem e a trava são os mesmos de antes, então a casa escolhida também é a mesma.
 */
export async function freeResidence(client: PoolClient, region: string): Promise<{ id: string; name: string } | null> {
  const skip: string[] = [];
  for (;;) {
    const house = await client.query<{ id: string; name: string }>(
      `SELECT p.id, p.name FROM places p
        WHERE p.kind = 'residence' AND p.region = $1 AND NOT (p.id = ANY($2::uuid[]))
          AND p.id NOT IN (
            SELECT h.place_id FROM households h JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL
             WHERE h.place_id IS NOT NULL)
        ORDER BY p.code LIMIT 1
          FOR UPDATE OF p`,
      [region, skip],
    );
    const place = house.rows[0];
    if (!place) return null;
    // Novo comando, novo retrato (READ COMMITTED): vê domicílio confirmado enquanto esperávamos o lock.
    const busy = await client.query(
      `SELECT 1 FROM households h JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL
        WHERE h.place_id = $1 LIMIT 1`,
      [place.id],
    );
    if ((busy.rowCount ?? 0) === 0) return place;
    skip.push(place.id);
  }
}

type HouseholdOutcome = { made: number } | { done: true };

async function generateHousehold(pool: Pool, opts: GeneratorOptions, ratio: number): Promise<HouseholdOutcome> {
  return withTransaction(pool, async (client) => {
    await lockRegion(client, opts.region);
    const st = await regionState(client, opts.region);
    const remaining = Math.round(ratio * st.total) - st.individuals;
    if (remaining <= 0) return { done: true };
    const n = await nextHouseholdNo(client, opts.seed, opts.region);
    const rnd = prng(`${opts.seed}|${opts.region}|${n}`);
    const type = weightedPick(rnd, HOUSEHOLD_WEIGHTS, (h) => h[1])[0];
    const roles = rolesFor(type, rnd).slice(0, Math.max(1, remaining));
    const surname = LAST[Math.floor(rnd() * LAST.length)]!;
    const cause = `gen:${opts.seed}`;
    const ev = await openEvent(client, {
      idempotency_key: `gen:${opts.seed}:${opts.region}:${n}`,
      type: 'promotion',
      caused_by: cause,
      virtual_time: opts.virtualTime,
    });
    if (!ev) throw new Error(`gerador: evento gen:${opts.seed}:${opts.region}:${n} já existe sob o lock da região`);
    const place = await freeResidence(client, opts.region);
    if (!place) throw new GenerationStop('no_free_residence', `sem residência livre em ${opts.region}`);
    const hh = await client.query<{ id: string }>(
      `INSERT INTO households (id, address, region, place_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [stableUuid(`gen|${opts.seed}|${opts.region}|${n}|household`), place.name, opts.region, place.id],
    );
    let headSex: Sex | null = null;
    for (const [i, role] of roles.entries()) {
      const elderly = type === 'elderly' || type === 'elderly_single';
      const bands = role === 'child' ? CHILD_BANDS : elderly ? (['65_plus'] as AgeBand[]) : ADULT_BANDS;
      const wantSex: Sex | null = role === 'spouse' && headSex ? (headSex === 'f' ? 'm' : 'f') : null;
      const cell: Cell | null =
        (await pickCell(client, opts.region, bands, wantSex, rnd)) ?? (wantSex ? await pickCell(client, opts.region, bands, null, rnd) : null);
      if (!cell) throw new GenerationStop('no_cohort_member', `sem pessoa na coorte para ${role} (${bands.join(',')}) em ${opts.region}`);
      if (role === 'head') headSex = cell.sex;
      const names = cell.sex === 'f' ? FIRST_F : FIRST_M;
      const first = names[Math.floor(rnd() * names.length)]!;
      const c = await client.query<{ id: string }>(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier, traits,
                               logical_position, position_caused_by, position_updated_at)
         VALUES ($8, 'npc', $1, $2, $3, $4, $5, 'individual', '{}'::jsonb, $6::jsonb, $7, clock_timestamp())
         RETURNING id`,
        [first, surname, birthDate(cell.age_band, opts.virtualTime, rnd), cell.sex, opts.region, JSON.stringify({ kind: 'at_place', place_id: place.id }), cause, stableUuid(`gen|${opts.seed}|${opts.region}|${n}|${i}`)],
      );
      const citizenId = c.rows[0]!.id;
      // joined_virtual_at: entrada na hora virtual da geração (0032), a mesma do evento do livro.
      await client.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, $3, $4)`, [
        hh.rows[0]!.id,
        citizenId,
        role,
        opts.virtualTime,
      ]);
      if (cell.work_status === 'employed') {
        const jobs = JOBS[cell.income_band];
        await client.query(
          `INSERT INTO occupations (citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
           VALUES ($1, $2, $3, 'weekly', $4, $5, 'employee')`,
          [citizenId, jobs[Math.floor(rnd() * jobs.length)], WEEKLY_WAGE[cell.income_band], opts.virtualTime, cause],
        );
      }
      await moveCell(client, ev, cell.id, -1);
      await moveCitizen(client, ev, citizenId, opts.region, 1);
    }
    return { made: roles.length };
  });
}

export async function generateIndividuals(pool: Pool, opts: GeneratorOptions): Promise<GeneratorReport> {
  const ratio = opts.targetRatio ?? populationConfig().ratio; // LW_POP_INDIVIDUAL_RATIO
  const report: GeneratorReport = { households: 0, citizens: 0, stopped: 'target_reached' };
  for (;;) {
    if (opts.maxHouseholds !== undefined && report.households >= opts.maxHouseholds) {
      const st = await regionState(pool, opts.region);
      report.stopped = Math.round(ratio * st.total) - st.individuals <= 0 ? 'target_reached' : 'max_households';
      return report;
    }
    try {
      const out = await generateHousehold(pool, opts, ratio);
      if ('done' in out) {
        report.stopped = 'target_reached';
        return report;
      }
      report.households++;
      report.citizens += out.made;
    } catch (err) {
      if (err instanceof GenerationStop) {
        report.stopped = err.reason;
        report.detail = err.message;
        return report;
      }
      throw err;
    }
  }
}

export { AGE_BANDS };
