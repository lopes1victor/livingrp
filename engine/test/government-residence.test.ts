// Residência oficial do governador (LW_GOV_RESIDENCE_ENABLED): seed idempotente dos quatro seguranças de
// posto fixo (8) com IDs determinísticos, papel próprio `seguranca_residencia` (migração 0055) que não
// se mistura com a escolta, e a rota GET /v1/bridge/residence (governador e seguranças por posto).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import {
  bindPlayerGovernor,
  govOptions,
  isSittingGovernor,
  listResidenceGuards,
  homeSpawnHold,
  PALACE,
  PALACE_PLACE_ID,
  RESIDENCE_GUARDS,
  RESIDENCE_ROLE,
  seedGovernment,
  seedGovernorStaff,
  seedResidenceGuards,
  STAFF_IDS,
  STAFF_SEED,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const GOVERNOR = 'QBXGOV';
const TOKEN = 'token-de-teste-residence-0123456789';
const GUARD_IDS = RESIDENCE_GUARDS.map((g) => g.id);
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
  it('semeia 8 seguranças com os IDs fixos, papel seguranca_residencia e um posto por slot', async () => {
    const r = await seedResidenceGuards(pool);
    expect(r.inserted).toEqual({ places: 1, citizens: 8, occupations: 8, staff: 8 });
    const rows = (
      await pool.query<{ citizen_id: string; role: string; slot: number; principal_office: string }>(
        `SELECT citizen_id, role, slot, principal_office FROM gov_staff WHERE role = $1 ORDER BY slot`,
        [RESIDENCE_ROLE],
      )
    ).rows;
    expect(rows.map((x) => [x.citizen_id, x.slot])).toEqual(GUARD_IDS.map((id, i) => [id, i + 1]));
    expect(new Set(GUARD_IDS).size).toBe(8);
    expect(rows.every((x) => x.principal_office === 'state.governor')).toBe(true);
  });

  it('é idempotente: rodar de novo não insere nada nem muda a população', async () => {
    const before = await count(`SELECT count(*) AS n FROM citizens`);
    const again = await seedResidenceGuards(pool);
    expect(again.inserted).toEqual({ places: 0, citizens: 0, occupations: 0, staff: 0 });
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = $1`, [RESIDENCE_ROLE])).toBe(8);
    expect(await count(`SELECT count(*) AS n FROM citizens`)).toBe(before);
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = $1`, [RESIDENCE_ROLE])).toBe(8);
  });

  it('abre o evento demográfico de cada segurança (+1 na região), uma vez só', async () => {
    expect(await count(`SELECT count(*) AS n FROM demographic_events WHERE idempotency_key LIKE 'seed:gov_residence:%'`)).toBe(8);
  });

  it('não mistura com a escolta: o seed da equipe não pega os da residência e vice-versa', async () => {
    const staff = await seedGovernorStaff(pool, RULES);
    expect(staff.inserted.staff).toBe(STAFF_SEED.length + 1); // a equipe da escolta e do comboio (#127) e o motorista; nada da residência
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = 'seguranca'`)).toBe(STAFF_SEED.filter((s) => s.role === 'seguranca').length);
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = 'seguranca' AND citizen_id = ANY($1::uuid[])`, [GUARD_IDS])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM gov_staff WHERE role = $1 AND citizen_id = ANY($2::uuid[])`, [RESIDENCE_ROLE, [STAFF_IDS.guard1, STAFF_IDS.guard2]])).toBe(0);
    // Os carros da escolta continuam só dos 2 seguranças dela (a residência não tem carro).
    expect(await count(`SELECT count(*) AS n FROM vehicles WHERE owner_citizen_id = ANY($1::uuid[])`, [GUARD_IDS])).toBe(0);
  });

  it('o papel só vale com os valores do CHECK da 0055 (e o slot é único por papel)', async () => {
    await expect(
      pool.query(`UPDATE gov_staff SET role = 'segurança' WHERE citizen_id = $1`, [GUARD_IDS[0]]),
    ).rejects.toThrow(/gov_staff_role_check/);
    await expect(
      pool.query(`UPDATE gov_staff SET slot = 1 WHERE citizen_id = $1`, [GUARD_IDS[1]]),
    ).rejects.toThrow(/gov_staff_role_slot_idx/);
  });

  it('a lista da residência traz só os vigentes (desligado sai da lista), com o posto pelo slot', async () => {
    const list = await listResidenceGuards(pool);
    expect(list.map((g) => g.post)).toEqual(['portao_1', 'portao_2', 'porta_1', 'porta_2', 'jardim', 'fundos', 'garagem', 'lateral']);
    expect(list.map((g) => g.post)).toEqual(RESIDENCE_GUARDS.map((g) => g.post));
    await pool.query(`UPDATE gov_staff SET valid_to = valid_from + interval '1 day' WHERE citizen_id = $1`, [GUARD_IDS[7]]);
    expect((await listResidenceGuards(pool)).map((g) => g.slot)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await pool.query(`UPDATE gov_staff SET valid_to = NULL WHERE citizen_id = $1`, [GUARD_IDS[7]]);
  });
});

describe('GET /v1/bridge/residence', () => {
  let app: FastifyInstance;
  let bare: FastifyInstance;

  beforeAll(async () => {
    const logger = pino({ level: 'silent' });
    app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger, residence: { prologueEnabled: true } });
    bare = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger });
  });

  afterAll(async () => {
    await app?.close();
    await bare?.close();
  });

  const get = (a: FastifyInstance, citizenid: string, token: string | null = TOKEN) =>
    a.inject({ method: 'GET', url: `/v1/bridge/residence?citizenid=${citizenid}`, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });

  it('governador: governor true e os 8 seguranças por posto', async () => {
    expect(await isSittingGovernor(pool, GOVERNOR)).toBe(true);
    const res = await get(app, GOVERNOR);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ governor: boolean; guards: Array<{ citizen_id: string; slot: number; post: string; name: string }>; palace: unknown }>();
    expect(body.governor).toBe(true);
    expect(body.guards.map((g) => [g.slot, g.post, g.citizen_id])).toEqual([
      ...GUARD_IDS.map((id, i) => [i + 1, RESIDENCE_GUARDS[i]!.post, id]),
    ]);
    expect(body.guards).toHaveLength(8);
    expect(body.palace).toEqual({ x: PALACE.x, y: PALACE.y, z: PALACE.z, heading: PALACE.heading });
    expect(body.guards[0]!.name).toBe('Marcos Teixeira');
  });

  it('quem não governa recebe governor false e nenhum segurança', async () => {
    const res = await get(app, 'QBXOUTRO');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ governor: false, home_spawn_hold: false, guards: [] });
  });

  it('sem token 401; citizenid inválido 400; sem a flag a rota não existe (404)', async () => {
    expect((await get(app, GOVERNOR, null)).statusCode).toBe(401);
    expect((await get(app, 'ab-cd')).statusCode).toBe(400);
    expect((await get(bare, GOVERNOR)).statusCode).toBe(404);
  });
});

describe('prólogo e residência: o lar espera a história', () => {
  it('sem prólogo e sem corrida ativa, o lar vale; com o prólogo ligado e a história por começar, espera', async () => {
    expect(await homeSpawnHold(pool, GOVERNOR, false)).toBe(false);
    expect(await homeSpawnHold(pool, GOVERNOR, true)).toBe(true);
    expect(await homeSpawnHold(pool, 'QBXDESCONHECIDO', true)).toBe(false);
  });

  it('corrida de história ativa segura o lar; terminada (ou com a flag prologo_concluido), libera', async () => {
    const id = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
    await pool.query(
      `INSERT INTO story_runs (story, citizen_id, status, step, step_entered_virtual, caused_by)
       VALUES ('prologo', $1, 'active', 'p1_estacionamento', $2, 'test:residence')`,
      [id, SEED_VT],
    );
    expect(await homeSpawnHold(pool, GOVERNOR, false)).toBe(true);
    await pool.query(`UPDATE story_runs SET status = 'completed', finished_at = now() WHERE citizen_id = $1`, [id]);
    expect(await homeSpawnHold(pool, GOVERNOR, true)).toBe(false);
  });
});

describe('um palácio só', () => {
  it('o lugar palacio existe uma vez, na fachada de Rockford Hills, com os apelidos', async () => {
    const row = (await pool.query<{ code: string; x: number; y: number }>('SELECT code, x, y FROM places WHERE id = $1', [PALACE_PLACE_ID])).rows[0]!;
    expect(row).toMatchObject({ code: 'palacio', x: PALACE.x, y: PALACE.y });
    expect(await count(`SELECT count(*) AS n FROM place_aliases WHERE place_id = $1`, [PALACE_PLACE_ID])).toBeGreaterThanOrEqual(3);
  });

  it('a escolta de plantão fica no palácio (não no City Services do qbx_cityhall)', async () => {
    expect(await count(`SELECT count(*) AS n FROM citizens WHERE id = ANY($1::uuid[]) AND logical_position->>'place_id' = $2`, [[STAFF_IDS.chief, STAFF_IDS.guard1, STAFF_IDS.guard2], PALACE_PLACE_ID])).toBe(3);
  });

  describe('mundo já semeado (equipe ainda no City Services)', () => {
    const hall = SEED_IDS.places.cityHall;
    const posOf = async (id: string) => (await pool.query<{ p: string }>(`SELECT logical_position->>'place_id' AS p FROM citizens WHERE id = $1`, [id])).rows[0]!.p;
    const carOf = async (id: string) => (await pool.query<{ p: string }>(`SELECT logical_position->>'place_id' AS p FROM vehicles WHERE id = $1`, [id])).rows[0]!.p;
    async function put(ids: string[], placeId: string) {
      await withTransaction(pool, async (c) => {
        for (const id of ids) {
          await c.query(`SELECT lw_set_cause('position_cause', 'teste:residencia')`);
          await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [id, JSON.stringify({ kind: 'at_place', place_id: placeId })]);
        }
      });
    }
    async function putCar(id: string, placeId: string) {
      await withTransaction(pool, async (c) => {
        await c.query(`SELECT lw_set_cause('position_cause', 'teste:residencia')`);
        await c.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1`, [id, JSON.stringify({ kind: 'at_place', place_id: placeId })]);
      });
    }

    it('quem está livre vai para o palácio (com o carro); a agenda troca só o id do lugar', async () => {
      await put([STAFF_IDS.chief, STAFF_IDS.guard1], hall);
      await putCar(STAFF_IDS.guard1Vehicle, hall);
      // agenda de um deles com o id antigo e uma observação do admin, que tem de sobreviver
      await pool.query(
        `UPDATE citizens SET schedule = replace(schedule::text, $2, $3)::jsonb WHERE id = $1`,
        [STAFF_IDS.guard1, PALACE_PLACE_ID, hall],
      );
      await pool.query(
        `UPDATE citizens SET schedule = jsonb_set(schedule, '{entries,0,note}', '"anotação do admin"') WHERE id = $1`,
        [STAFF_IDS.guard1],
      );
      const report = await seedGovernorStaff(pool, RULES);
      expect(report.moved_to_palace).toEqual(expect.arrayContaining([STAFF_IDS.chief, STAFF_IDS.guard1]));
      expect(await posOf(STAFF_IDS.chief)).toBe(PALACE_PLACE_ID);
      expect(await posOf(STAFF_IDS.guard1)).toBe(PALACE_PLACE_ID);
      expect(await carOf(STAFF_IDS.guard1Vehicle)).toBe(PALACE_PLACE_ID);
      const sched = (await pool.query<{ t: string }>(`SELECT schedule::text AS t FROM citizens WHERE id = $1`, [STAFF_IDS.guard1])).rows[0]!.t;
      expect(sched).toContain(PALACE_PLACE_ID);
      expect(sched).not.toContain(hall);
      expect(sched).toContain('anotação do admin');
    });

    it('quem está em serviço (entidade no mundo) fica onde está; quem já saiu do City Services não volta', async () => {
      await put([STAFF_IDS.chief, STAFF_IDS.guard1], hall);
      await put([STAFF_IDS.guard2], '30000000-0000-4000-8000-000000000001'); // movido por outro motivo
      await putCar(STAFF_IDS.guard1Vehicle, hall);
      // a ponte já materializou o guard1 (sinal recente de entidade no mundo)
      await pool.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at)
         VALUES ($1, 'npc.entity.state', $2, now(), $3, now())`,
        [randomUUID(), JSON.stringify({ citizen_id: STAFF_IDS.guard1, task_id: randomUUID(), state: 'following', coords: { x: 0, y: 0, z: 0 }, heading: 0 }), SEED_VT],
      );
      const report = await seedGovernorStaff(pool, RULES);
      expect(report.moved_to_palace).toEqual([STAFF_IDS.chief]);
      expect(await posOf(STAFF_IDS.chief)).toBe(PALACE_PLACE_ID);
      expect(await posOf(STAFF_IDS.guard1)).toBe(hall); // em serviço: fica para o próximo seed
      expect(await carOf(STAFF_IDS.guard1Vehicle)).toBe(hall);
      expect(await posOf(STAFF_IDS.guard2)).toBe('30000000-0000-4000-8000-000000000001');
      await put([STAFF_IDS.guard2], PALACE_PLACE_ID);
    });
  });

  it('o apelido "prefeitura" continua no City Services (qbx_cityhall); o palácio tem os dele', async () => {
    const alias = async (a: string) => (await pool.query<{ place_id: string }>(`SELECT place_id FROM place_aliases WHERE alias_norm = $1`, [a])).rows[0]?.place_id;
    expect(await alias('prefeitura')).toBe(SEED_IDS.places.cityHall);
    for (const a of ['palacio', 'palacio do governo', 'gabinete', 'governo']) expect(await alias(a)).toBe(PALACE_PLACE_ID);
  });

  it('a fachada da ponte (modules/places/config.lua) tem a mesma coordenada do lugar do motor', () => {
    const lua = readFileSync(fileURLToPath(new URL('../../resources/[livingworld]/lw_bridge/modules/places/config.lua', import.meta.url)), 'utf8');
    const m = /rockford = \{[\s\S]*?pos = v4\((-?[\d.]+), (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)\)/.exec(lua);
    expect(m).not.toBeNull();
    expect(m!.slice(1).map(Number)).toEqual([PALACE.x, PALACE.y, PALACE.z, PALACE.heading]);
  });
});
