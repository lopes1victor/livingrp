import type { PoolClient } from '../../db.js';

/**
 * Livro demográfico (ADR 0006 §4.2–§4.3). Toda mudança de contagem é um evento só de inserção
 * cujos movimentos fecham por tipo; R2 (célula) e R3 (cidadão por região) são conferidas pelo
 * banco no COMMIT. Este módulo é o único caminho de escrita do motor.
 */

export const AGE_BANDS = ['0_4', '5_14', '15_24', '25_34', '35_44', '45_54', '55_64', '65_plus'] as const;
export const SEXES = ['f', 'm'] as const;
export const INCOME_BANDS = ['none', 'low', 'mid', 'high'] as const;
export const WORK_STATUSES = ['child', 'student', 'employed', 'unemployed', 'inactive', 'retired'] as const;
/**
 * Regiões conhecidas do motor. `paleto_bay` só existe na tabela `regions` depois do seed do governo
 * (ADR 0011 §3.1): quem percorre a lista trata região sem coortes como vazia.
 */
export const REGIONS = ['los_santos', 'sandy_shores', 'paleto_bay'] as const;

export type AgeBand = (typeof AGE_BANDS)[number];
export type Sex = (typeof SEXES)[number];
export type IncomeBand = (typeof INCOME_BANDS)[number];
export type WorkStatus = (typeof WORK_STATUSES)[number];

export type DemographicEventType =
  | 'seed'
  | 'birth'
  | 'death'
  | 'immigration'
  | 'emigration'
  | 'internal_migration'
  | 'aging'
  | 'status_change'
  | 'promotion'
  | 'demotion'
  | 'adjustment';

export interface CellKey {
  region_code: string;
  age_band: AgeBand;
  sex: Sex;
  income_band: IncomeBand;
  work_status: WorkStatus;
}

/** A célula é válida pelas regras do ADR §3 (as mesmas CHECKs do banco). */
export function cellIsValid(c: Omit<CellKey, 'region_code'>): boolean {
  const child = c.age_band === '0_4' || c.age_band === '5_14';
  if (child && !((c.work_status === 'child' || c.work_status === 'student') && c.income_band === 'none')) return false;
  if (c.work_status === 'child' && !child) return false;
  if (c.work_status === 'employed' && c.income_band === 'none') return false;
  return true;
}

export interface NewEvent {
  idempotency_key: string;
  type: DemographicEventType;
  caused_by: string;
  reason?: string;
  virtual_time: Date;
}

/**
 * Cria o evento (ON CONFLICT DO NOTHING) e, se criado, ativa-o para esta transação
 * (`lw.demographic_event`). Devolve null quando a chave já existe (o efeito já foi feito).
 */
export async function openEvent(client: PoolClient, e: NewEvent): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO demographic_events (idempotency_key, type, caused_by, reason, virtual_time)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [e.idempotency_key, e.type, e.caused_by, e.reason ?? null, e.virtual_time],
  );
  const id = rows[0]?.id ?? null;
  if (id) await client.query(`SELECT set_config('lw.demographic_event', $1, true)`, [id]);
  return id;
}

/** Célula (cria vazia se não existir) e devolve o id. Não muda contagem. */
export async function ensureCell(client: PoolClient, c: CellKey): Promise<string> {
  const ins = await client.query<{ id: string }>(
    `INSERT INTO population_cohorts (region_code, age_band, sex, income_band, work_status)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (region_code, age_band, sex, income_band, work_status) DO NOTHING
     RETURNING id`,
    [c.region_code, c.age_band, c.sex, c.income_band, c.work_status],
  );
  if (ins.rows[0]) return ins.rows[0].id;
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM population_cohorts WHERE region_code = $1 AND age_band = $2 AND sex = $3 AND income_band = $4 AND work_status = $5`,
    [c.region_code, c.age_band, c.sex, c.income_band, c.work_status],
  );
  return rows[0]!.id;
}

/**
 * Trava células na ordem única do domínio (região, faixa, sexo, renda, trabalho). Quem mexe em
 * mais de uma célula na mesma transação chama isto antes dos moveCell, para não inverter a ordem
 * com os fluxos do tick (que travam todas as células da região nessa ordem).
 */
export async function lockCellsInOrder(client: PoolClient, cellIds: readonly string[]): Promise<void> {
  if (cellIds.length === 0) return;
  await client.query(
    `SELECT id FROM population_cohorts WHERE id = ANY($1::uuid[])
      ORDER BY region_code, age_band, sex, income_band, work_status FOR UPDATE`,
    [[...new Set(cellIds)]],
  );
}

/** Movimento numa célula: size += delta e a linha do livro (evento ativo desta transação). */
export async function moveCell(client: PoolClient, eventId: string, cohortId: string, delta: number): Promise<void> {
  if (delta === 0) return;
  await client.query('UPDATE population_cohorts SET size = size + $2 WHERE id = $1', [cohortId, delta]);
  await client.query('INSERT INTO demographic_moves (event_id, cohort_id, delta) VALUES ($1, $2, $3)', [eventId, cohortId, delta]);
}

/** Movimento de um cidadão individual numa região (+1 entra, −1 sai). */
export async function moveCitizen(client: PoolClient, eventId: string, citizenId: string, region: string, delta: 1 | -1): Promise<void> {
  await client.query('INSERT INTO demographic_moves (event_id, region_code, citizen_id, delta) VALUES ($1, $2, $3, $4)', [
    eventId,
    region,
    citizenId,
    delta,
  ]);
}

/** Totais por região derivados do livro. */
export async function populationTotals(client: Pick<PoolClient, 'query'>): Promise<Record<string, number>> {
  const { rows } = await client.query<{ region_code: string; total: string }>('SELECT region_code, total FROM population_totals');
  return Object.fromEntries(rows.map((r) => [r.region_code, Number(r.total)]));
}

/** Hora virtual persistida do mundo (para escritas fora de tick). */
export async function worldVirtualTime(client: Pick<PoolClient, 'query'>): Promise<Date> {
  const { rows } = await client.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id');
  return rows[0]!.v;
}
