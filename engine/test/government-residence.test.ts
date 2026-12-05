// Residência oficial do governador (LW_GOV_RESIDENCE_ENABLED): seed idempotente dos quatro seguranças de
// posto fixo com IDs determinísticos, papel próprio `seguranca_residencia` (migração 0055) que não
// se mistura com a escolta, e a rota GET /v1/bridge/residence (governador e seguranças por posto).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import {
  bindPlayerGovernor,
  govOptions,
  isSittingGovernor,
  listResidenceGuards,
  RESIDENCE_GUARD_IDS,
  RESIDENCE_GUARDS,
  RESIDENCE_ROLE,
  seedGovernment,
  seedGovernorStaff,
  seedResidenceGuards,
  STAFF_IDS,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const GOVERNOR = 'QBXGOV';
const TOKEN = 'token-de-teste-residence-0123456789';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };

let db: TestDatabase;
let pool: Pool;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}

beforeAll(async () => {
  db = await createTestDatabase('govresidence');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: SEED_VT }));
  expect(bound.outcome).toBe('bound');
});

afterAll(async () => {
  await db?.drop();
});

describe('seed dos seguranças da residência', () => {
  it('semeia 4 seguranças com os IDs fixos, papel seguranca_residencia e um posto por slot', async () => {
    const r = await seedResidenceGuards(pool);
    expect(r.inserted).toEqual({ places: 1, citizens: 4, occupations: 4, staff: 4 });
    const rows = (
      await pool.query<{ citizen_id: string; role: string; slot: number; principal_office: string }>(
        `SELECT citizen_id, role, slot, principal_office FROM gov_staff WHERE role = $1 ORDER BY slot`,
        [RESIDENCE_ROLE],
      )
    ).rows;
    expect(rows.map((x) => [x.citizen_id, x.slot])).toEqual([
      [RESIDENCE_GUARD_IDS.gate, 1],
      [RESIDENCE_GUARD_IDS.door, 2],
      [RESIDENCE_GUARD_IDS.garden1, 3],
      [RESIDENCE_GUARD_IDS.garden2, 4],
    ]);
    expect(rows.every((x) => x.principal_office === 'state.governor')).toBe(true);
  });

  it('é idempotente: rodar de novo não insere nada nem muda a população', async () => {
    const before = await count(`SELECT count(*) AS n FROM citizens`);
    const again = await seedResidenceGuards(pool);
    expect(again.inserted).toEqual({ places: 0, citizens: 0, occupations: 0, staff: 0 });
    expect(await count(`SELECT count(*) AS n FROM citizens`)).toBe(before);
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = $1`, [RESIDENCE_ROLE])).toBe(4);
  });

  it('abre o evento demográfico de cada segurança (+1 na região), uma vez só', async () => {
    expect(await count(`SELECT count(*) AS n FROM demographic_events WHERE idempotency_key LIKE 'seed:gov_residence:%'`)).toBe(4);
  });

  it('não mistura com a escolta: o seed da equipe não pega os da residência e vice-versa', async () => {
    const staff = await seedGovernorStaff(pool, RULES);
    expect(staff.inserted.staff).toBe(4); // chefe, 2 seguranças da escolta e o motorista; nada da residência
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = 'seguranca'`)).toBe(2);
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = 'seguranca' AND citizen_id = ANY($1::uuid[])`, [Object.values(RESIDENCE_GUARD_IDS)])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = $1 AND citizen_id = ANY($2::uuid[])`, [RESIDENCE_ROLE, [STAFF_IDS.guard1, STAFF_IDS.guard2]])).toBe(0);
    // Os carros da escolta continuam só dos 2 seguranças dela (a residência não tem carro).
    expect(await count(`SELECT count(*) AS n FROM vehicles WHERE owner_citizen_id = ANY($1::uuid[])`, [Object.values(RESIDENCE_GUARD_IDS)])).toBe(0);
  });

  it('o papel só vale com os valores do CHECK da 0055 (e o slot é único por papel)', async () => {
    await expect(
      pool.query(`UPDATE gov_staff SET role = 'segurança' WHERE citizen_id = $1`, [RESIDENCE_GUARD_IDS.gate]),
    ).rejects.toThrow(/gov_staff_role_check/);
    await expect(
      pool.query(`UPDATE gov_staff SET slot = 1 WHERE citizen_id = $1`, [RESIDENCE_GUARD_IDS.door]),
    ).rejects.toThrow(/gov_staff_role_slot_idx/);
  });

  it('a lista da residência traz só os vigentes (desligado sai da lista), com o posto pelo slot', async () => {
    const list = await listResidenceGuards(pool);
    expect(list.map((g) => g.post)).toEqual(['portao', 'porta', 'jardim_1', 'jardim_2']);
    expect(list.map((g) => g.post)).toEqual(RESIDENCE_GUARDS.map((g) => g.post));
    await pool.query(`UPDATE gov_staff SET valid_to = valid_from + interval '1 day' WHERE citizen_id = $1`, [RESIDENCE_GUARD_IDS.garden2]);
    expect((await listResidenceGuards(pool)).map((g) => g.slot)).toEqual([1, 2, 3]);
    await pool.query(`UPDATE gov_staff SET valid_to = NULL WHERE citizen_id = $1`, [RESIDENCE_GUARD_IDS.garden2]);
  });
});

describe('GET /v1/bridge/residence', () => {
  let app: FastifyInstance;
  let bare: FastifyInstance;

  beforeAll(async () => {
    const logger = pino({ level: 'silent' });
    app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger, residence: true });
    bare = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger });
  });

  afterAll(async () => {
    await app?.close();
    await bare?.close();
  });

  const get = (a: FastifyInstance, citizenid: string, token: string | null = TOKEN) =>
    a.inject({ method: 'GET', url: `/v1/bridge/residence?citizenid=${citizenid}`, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });

  it('governador: governor true e os 4 seguranças por posto', async () => {
    expect(await isSittingGovernor(pool, GOVERNOR)).toBe(true);
    const res = await get(app, GOVERNOR);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ governor: boolean; guards: Array<{ citizen_id: string; slot: number; post: string; name: string }> }>();
    expect(body.governor).toBe(true);
    expect(body.guards.map((g) => [g.slot, g.post, g.citizen_id])).toEqual([
      [1, 'portao', RESIDENCE_GUARD_IDS.gate],
      [2, 'porta', RESIDENCE_GUARD_IDS.door],
      [3, 'jardim_1', RESIDENCE_GUARD_IDS.garden1],
      [4, 'jardim_2', RESIDENCE_GUARD_IDS.garden2],
    ]);
    expect(body.guards[0]!.name).toBe('Marcos Teixeira');
  });

  it('quem não governa recebe governor false e nenhum segurança', async () => {
    const res = await get(app, 'QBXOUTRO');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ governor: false, guards: [] });
  });

  it('sem token 401; citizenid inválido 400; sem a flag a rota não existe (404)', async () => {
    expect((await get(app, GOVERNOR, null)).statusCode).toBe(401);
    expect((await get(app, 'ab-cd')).statusCode).toBe(400);
    expect((await get(bare, GOVERNOR)).statusCode).toBe(404);
  });
});
