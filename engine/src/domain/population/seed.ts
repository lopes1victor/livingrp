import { withTransaction, type Pool } from '../../db.js';
import { AGE_BANDS, cellIsValid, ensureCell, moveCell, openEvent, worldVirtualTime, type AgeBand, type CellKey, type IncomeBand, type WorkStatus } from './ledger.js';
import { prng } from './random.js';

/**
 * Seed do MVP (ADR 0006 §6): 1.000 pessoas no estado, sempre. As coortes recebem, por região,
 * a meta da região menos os individualizados vivos ali (Carlos e família, se vivos), com a
 * pirâmide ilustrativa (documento §6.5). O gerador promove
 * depois até 10% por região (Los Santos 80, Sandy Shores 20) → 100 individualizados e 900 em
 * coortes. Também cria o catálogo de residências que o gerador usa.
 *
 * Idempotente: um evento 'seed' por célula (chave seed:population_mvp:<cohort_id>); se o seed
 * já rodou (qualquer chave seed:<key>:), as coortes não são tocadas de novo.
 */

/** Meta do MVP por região (soma 1.000): o Carlos e a família moram em Los Santos. */
export const MVP_REGION_TOTAL: Record<string, number> = { los_santos: 803, sandy_shores: 197 };

/** Peso de cada faixa etária (pirâmide ilustrativa). */
const AGE_WEIGHTS: Record<AgeBand, number> = {
  '0_4': 6,
  '5_14': 13,
  '15_24': 14,
  '25_34': 15,
  '35_44': 14,
  '45_54': 13,
  '55_64': 12,
  '65_plus': 13,
};

type Category = [WorkStatus, IncomeBand, number];
const ADULT: Category[] = [
  ['employed', 'low', 30],
  ['employed', 'mid', 35],
  ['employed', 'high', 10],
  ['unemployed', 'none', 10],
  ['unemployed', 'low', 5],
  ['inactive', 'none', 10],
];
const CATEGORIES: Record<AgeBand, Category[]> = {
  '0_4': [['child', 'none', 1]],
  '5_14': [['student', 'none', 1]],
  '15_24': [
    ['student', 'none', 40],
    ['employed', 'low', 30],
    ['employed', 'mid', 5],
    ['unemployed', 'none', 15],
    ['inactive', 'none', 10],
  ],
  '25_34': ADULT,
  '35_44': ADULT,
  '45_54': ADULT,
  '55_64': [
    ['employed', 'low', 25],
    ['employed', 'mid', 25],
    ['employed', 'high', 10],
    ['unemployed', 'none', 10],
    ['inactive', 'none', 15],
    ['retired', 'low', 15],
  ],
  '65_plus': [
    ['retired', 'low', 50],
    ['retired', 'mid', 30],
    ['retired', 'high', 5],
    ['inactive', 'none', 15],
  ],
};

/**
 * Distribuição determinística de `total` pessoas nas células de uma região (maior resto).
 * Útil também nos testes (ex.: 10.000 em coortes).
 */
export function pyramid(region: string, total: number): Array<CellKey & { size: number }> {
  const sumAge = Object.values(AGE_WEIGHTS).reduce((a, b) => a + b, 0);
  const exact: Array<{ cell: CellKey; v: number }> = [];
  for (const age of AGE_BANDS) {
    const cats = CATEGORIES[age];
    const sumCat = cats.reduce((a, c) => a + c[2], 0);
    for (const sex of ['f', 'm'] as const) {
      for (const [work, income, w] of cats) {
        const cell: CellKey = { region_code: region, age_band: age, sex, income_band: income, work_status: work };
        if (!cellIsValid(cell)) throw new Error(`célula inválida na pirâmide: ${JSON.stringify(cell)}`);
        exact.push({ cell, v: (total * AGE_WEIGHTS[age]) / sumAge / 2 * (w / sumCat) });
      }
    }
  }
  const floors = exact.map((e) => Math.floor(e.v));
  let rest = total - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, r: e.v - floors[i]! })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (rest <= 0) break;
    floors[i]!++;
    rest--;
  }
  return exact.map((e, i) => ({ ...e.cell, size: floors[i]! })).filter((c) => c.size > 0);
}

/** Catálogo de residências (centros de bairro conhecidos + deslocamento determinístico). */
const RESIDENCE_CENTERS: Record<string, Array<{ name: string; x: number; y: number; z: number }>> = {
  los_santos: [
    { name: 'Davis', x: 90, y: -1880, z: 25 },
    { name: 'Strawberry', x: 140, y: -1300, z: 29 },
    { name: 'Mirror Park', x: 1200, y: -600, z: 67 },
    { name: 'Vespucci', x: -1100, y: -1300, z: 5 },
    { name: 'El Burro Heights', x: 1300, y: -1700, z: 55 },
  ],
  sandy_shores: [{ name: 'Sandy Shores', x: 1850, y: 3700, z: 33 }],
  // Paleto Bay (ADR 0011 §3.1): só semeada pelo seed do governo (PALETO_BAY_RESIDENCES).
  paleto_bay: [
    { name: 'Paleto Bay', x: -250, y: 6300, z: 31 },
    { name: 'Procopio Drive', x: -100, y: 6450, z: 31 },
  ],
};
/** Residências padrão do seed da população (sem Paleto Bay, que vem do seed do governo). */
export const RESIDENCES_PER_REGION: Record<string, number> = { los_santos: 70, sandy_shores: 25 };

/**
 * Ponto público de chegada por região (`arrival:<região>`, kind `landmark`): destino de quem migra
 * para a região sem casa (migrateIndividuals). Coordenadas de lugares conhecidos do mapa; validar
 * in-game, como as residências.
 */
export const ARRIVAL_POINTS: Record<string, { name: string; x: number; y: number; z: number; heading: number }> = {
  los_santos: { name: 'Praça Legion (centro de Los Santos)', x: 195.2, y: -933.8, z: 30.7, heading: 145 },
  sandy_shores: { name: 'Ponto de ônibus da Alhambra Drive (Sandy Shores)', x: 1951.6, y: 3740.9, z: 32.3, heading: 210 },
  // Só é gravado quando a região existe (seed do governo): o INSERT abaixo exige a linha em regions.
  paleto_bay: { name: 'Praça de Paleto Bay (Paleto Boulevard)', x: -150.0, y: 6300.0, z: 31.5, heading: 45 },
};

export const arrivalPointCode = (region: string) => `arrival:${region}`;

export interface PopulationSeedReport {
  cells: number;
  people: number;
  residences: number;
}

export async function seedPopulationMvp(
  pool: Pool,
  opts: { cells?: Record<string, number>; residences?: Record<string, number>; key?: string } = {},
): Promise<PopulationSeedReport> {
  const key = opts.key ?? 'population_mvp';
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('population:seed:' || $1))`, [key]);
    const vt = await worldVirtualTime(client);
    const report: PopulationSeedReport = { cells: 0, people: 0, residences: 0 };
    const done = await client.query(`SELECT 1 FROM demographic_events WHERE idempotency_key LIKE $1 LIMIT 1`, [`seed:${key}:%`]);
    let cells: Record<string, number> = {};
    if ((done.rowCount ?? 0) === 0) {
      if (opts.cells) cells = opts.cells;
      else {
        const alive = await client.query<{ region: string; n: string }>(
          `SELECT region, count(*) AS n FROM citizens
            WHERE kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing') GROUP BY region`,
        );
        const living = Object.fromEntries(alive.rows.map((r) => [r.region, Number(r.n)]));
        for (const [region, total] of Object.entries(MVP_REGION_TOTAL)) cells[region] = Math.max(0, total - (living[region] ?? 0));
      }
    }
    for (const [region, total] of Object.entries(cells)) {
      for (const c of pyramid(region, total)) {
        const id = await ensureCell(client, c);
        const ev = await openEvent(client, {
          idempotency_key: `seed:${key}:${id}`,
          type: 'seed',
          caused_by: 'seed:population_mvp',
          virtual_time: vt,
        });
        if (!ev) continue;
        await moveCell(client, ev, id, c.size);
        report.cells++;
        report.people += c.size;
      }
    }
    for (const [region, count] of Object.entries(opts.residences ?? RESIDENCES_PER_REGION)) {
      const centers = RESIDENCE_CENTERS[region]!;
      const rnd = prng(`residences|${region}`);
      for (let n = 1; n <= count; n++) {
        const c = centers[(n - 1) % centers.length]!;
        const dx = Math.round((rnd() - 0.5) * 300);
        const dy = Math.round((rnd() - 0.5) * 300);
        const r = await client.query(
          `INSERT INTO places (code, name, kind, region, x, y, z, heading, source)
           VALUES ($1, $2, 'residence', $3, $4, $5, $6, 0, $7)
           ON CONFLICT (code) DO NOTHING`,
          [
            `res:${region}:${String(n).padStart(3, '0')}`,
            `Residência ${n} (${c.name})`,
            region,
            c.x + dx,
            c.y + dy,
            c.z,
            'ilustrativo: centro de bairro conhecido + deslocamento determinístico (±150 m); validar in-game',
          ],
        );
        report.residences += r.rowCount ?? 0;
      }
    }
    // Ponto de chegada de cada região do catálogo (idempotente pelo código).
    for (const [region, p] of Object.entries(ARRIVAL_POINTS)) {
      await client.query(
        `INSERT INTO places (code, name, kind, region, x, y, z, heading, source)
         SELECT $1, $2, 'landmark', $3, $4, $5, $6, $7, $8 WHERE EXISTS (SELECT 1 FROM regions WHERE code = $3)
         ON CONFLICT (code) DO NOTHING`,
        [arrivalPointCode(region), p.name, region, p.x, p.y, p.z, p.heading, 'ponto de chegada de migrantes; coordenadas do mapa, validar in-game'],
      );
    }
    return report;
  });
}
