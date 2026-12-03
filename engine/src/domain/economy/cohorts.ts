import type { PoolClient } from '../../db.js';
import type { EconomyOptions } from './close.js';
import type { EconomyPrices } from './prices.js';
import { nextWeek, weekByPeriod, weekOf, type Week } from './weeks.js';

/** Célula agregada no fim de uma semana (tamanho pelo livro demográfico). */
export interface CohortCellSize {
  age_band: string;
  income_band: string;
  work_status: string;
  size: number;
}

export type CohortCategory = 'food' | 'rent' | 'transport' | 'fuel' | 'other';

/**
 * Consumo semanal das coortes de uma região pela tabela do ADR 0008 §8 (função pura): a mesma conta
 * do fechamento das coortes e da base de consumo do seed do governo (ADR 0011 §6.2).
 */
export function cohortConsumptionTotals(region: string, cells: readonly CohortCellSize[], p: EconomyPrices): Array<[CohortCategory, number, number]> {
  const tot = { people: 0, food: 0, rent: 0, transport: 0, other: 0, adults: 0, employed: 0 };
  for (const c of cells) {
    const n = c.size;
    tot.people += n;
    const child = c.age_band === '0_4' || c.age_band === '5_14';
    tot.food += n * (c.age_band === '0_4' ? p.food.child04 : c.age_band === '5_14' ? p.food.child514 : c.age_band === '65_plus' ? p.food.elder : p.food.adult);
    if (!child) tot.adults += n;
    if (c.work_status === 'employed') {
      tot.employed += n;
      tot.transport += n * 5 * p.transportPerDay;
    }
    tot.other += n * (p.cohortOther[c.income_band as keyof typeof p.cohortOther] ?? p.cohortOther.none);
  }
  const rentRow = p.rent[region] ?? p.rent.los_santos!;
  tot.rent = Math.round(tot.adults * (rentRow[1] / 2)); // domicílio médio de 2 adultos
  return [
    ['food', tot.people, tot.food],
    ['rent', tot.adults, tot.rent],
    ['transport', tot.employed, tot.transport],
    ['fuel', 0, 0],
    ['other', tot.people, tot.other],
  ];
}

/** Células da região com tamanho > 0 no fim de `end` (Σ movimentos com virtual_time < end). */
export async function cohortCellsAt(client: Pick<PoolClient, 'query'>, region: string, end: Date): Promise<CohortCellSize[]> {
  const { rows } = await client.query<{ age_band: string; income_band: string; work_status: string; size: string }>(
    `SELECT c.age_band, c.income_band, c.work_status, sum(m.delta) AS size
       FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id JOIN population_cohorts c ON c.id = m.cohort_id
      WHERE c.region_code = $1 AND e.virtual_time < $2
      GROUP BY 1, 2, 3 HAVING sum(m.delta) > 0`,
    [region, end],
  );
  return rows.map((r) => ({ age_band: r.age_band, income_band: r.income_band, work_status: r.work_status, size: Number(r.size) }));
}

/**
 * Consumo agregado das coortes (ADR 0008 §8): só indicador, fora do ledger. Tamanho das células
 * no FIM da semana pelo livro demográfico (Σ movimentos com virtual_time < fim), então
 * recuperar uma semana atrasada dá o mesmo que fechá-la em tempo real. As cinco categorias da
 * semana são gravadas juntas e servem de marcador (semanas em ordem por região).
 */
export async function closeCohortWeek(client: PoolClient, region: string, now: Date, o: EconomyOptions): Promise<Week | null> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('economy:cohorts:' || $1))`, [region]);
  const last = (await client.query<{ p: string | null }>('SELECT max(period) AS p FROM cohort_consumption WHERE region_code = $1', [region])).rows[0]?.p ?? null;
  let w: Week;
  if (last) w = nextWeek(weekByPeriod(last));
  else {
    const first = (
      await client.query<{ t: Date | null }>(
        `SELECT min(e.virtual_time) AS t FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
          WHERE m.region_code = $1 AND m.cohort_id IS NOT NULL`,
        [region],
      )
    ).rows[0]?.t;
    if (!first) return null;
    w = nextWeek(weekOf(first));
  }
  if (w.end.getTime() > now.getTime()) return null;

  const cells = await cohortCellsAt(client, region, w.end);
  const cause = `tick:econ:${w.period}`;
  for (const [cat, people, amount] of cohortConsumptionTotals(region, cells, o.prices)) {
    await client.query(
      `INSERT INTO cohort_consumption (region_code, period, category, people, amount_cents, caused_by) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [region, w.period, cat, people, amount, cause],
    );
  }
  return w;
}
