import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../src/db.js';
import {
  CitizenInvariantError,
  getCitizen,
  getCurrentHousehold,
  getCurrentOccupations,
  getPositionHistory,
  getVehiclesOf,
  moveCitizen,
  type LogicalPosition,
} from '../src/domain/citizens/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_CAUSE, SEED_IDS, SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
let pool: Pool;

const CARLOS = SEED_IDS.citizens.carlos;
const HOME = SEED_IDS.places.ramosHome;
const CITY_HALL = SEED_IDS.places.cityHall;
const AT_HOME: LogicalPosition = { kind: 'at_place', place_id: HOME };

beforeAll(async () => {
  db = await createTestDatabase('citizens');
  pool = db.pool;
  await runMigrations(pool);
});

afterAll(async () => {
  await db?.drop();
});

async function counts(): Promise<Record<string, number>> {
  const tables = ['places', 'citizens', 'households', 'household_members', 'vehicles', 'occupations', 'citizen_position_log'];
  const out: Record<string, number> = {};
  for (const t of tables) {
    const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`);
    out[t] = Number(rows[0]!.n);
  }
  return out;
}

async function expectInvariant(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(CitizenInvariantError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('seed do Carlos', () => {
  it('rodar 2x é idempotente (não duplica nada)', async () => {
    const first = await seedCarlos(pool);
    expect(first.inserted).toEqual({
      places: 3,
      citizens: 3,
      households: 1,
      household_members: 3,
      vehicles: 1,
      occupations: 1,
    });
    const after1 = await counts();

    const second = await seedCarlos(pool);
    expect(second.inserted).toEqual({
      places: 0,
      citizens: 0,
      households: 0,
      household_members: 0,
      vehicles: 0,
      occupations: 0,
    });
    expect(second.updatedPlaces).toBe(0);
    expect(await counts()).toEqual(after1);
    expect(after1.citizen_position_log).toBe(3);
  });

  it('Carlos completo: idade, casa com esposa e filho, carro, emprego, agenda, telefone, traços', async () => {
    const carlos = await getCitizen(pool, CARLOS);
    expect(carlos).toMatchObject({
      kind: 'npc',
      display_name: 'Carlos Ramos',
      birth_date: '1981-06-14',
      status: 'alive',
      phone_number: SEED_PHONES.carlos,
      logical_position: AT_HOME,
      position_caused_by: SEED_CAUSE,
    });
    expect(carlos!.traits.personality?.conscientiousness).toBeGreaterThan(50);
    expect(carlos!.schedule?.entries.some((e) => e.activity === 'work')).toBe(true);

    const home = await getCurrentHousehold(pool, CARLOS);
    expect(home).toMatchObject({ household_id: SEED_IDS.household, place_id: HOME, role: 'head' });
    expect(home!.members.map((m) => [m.display_name, m.role]).sort()).toEqual([
      ['Carlos Ramos', 'head'],
      ['Lucas Ramos', 'child'],
      ['Marta Ramos', 'spouse'],
    ]);

    const marta = await getCitizen(pool, SEED_IDS.citizens.marta);
    expect(marta?.phone_number).toBe(SEED_PHONES.marta);

    const vehicles = await getVehiclesOf(pool, CARLOS);
    expect(vehicles).toHaveLength(1);
    expect(vehicles[0]).toMatchObject({ model: 'asea', plate: 'CRL 1981', state: 'ok', logical_position: AT_HOME });

    const jobs = await getCurrentOccupations(pool, CARLOS);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      employment_type: 'self_employed',
      available_for_hire: true,
      employer_citizen_id: null,
      salary_cents: 90_000n,
      pay_period: 'weekly',
    });
  });

  it('não sobrescreve estado que o mundo já mudou', async () => {
    await moveCitizen(pool, {
      citizenId: CARLOS,
      to: { kind: 'coords', x: 100, y: 200, z: 30 },
      causedBy: 'test:mundo_mudou',
    });
    await seedCarlos(pool);
    expect((await getCitizen(pool, CARLOS))?.logical_position).toEqual({ kind: 'coords', x: 100, y: 200, z: 30 });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'test:volta' });
  });
});

describe('invariantes de posição', () => {
  it('mudança registra causa no histórico e só há uma posição por vez', async () => {
    const before = (await getPositionHistory(pool, CARLOS)).length;
    const transit: LogicalPosition = {
      kind: 'in_transit',
      from: HOME,
      to: CITY_HALL,
      departed_at_virtual: '2026-12-03T10:00:00Z',
      eta_virtual: '2026-12-03T10:25:00Z',
      vehicle_id: SEED_IDS.carlosVehicle,
    };
    const r1 = await moveCitizen(pool, { citizenId: CARLOS, to: transit, causedBy: 'task:t1', expectedFrom: AT_HOME });
    expect(r1.changed).toBe(true);
    expect(r1.citizen.logical_position).toEqual(transit);
    expect(r1.citizen.position_caused_by).toBe('task:t1');

    const r2 = await moveCitizen(pool, {
      citizenId: CARLOS,
      to: { kind: 'at_place', place_id: CITY_HALL },
      causedBy: 'task:t1',
    });
    expect(r2.changed).toBe(true);

    const history = await getPositionHistory(pool, CARLOS);
    expect(history).toHaveLength(before + 2);
    expect(history.at(-2)).toMatchObject({ from_position: AT_HOME, to_position: transit, caused_by: 'task:t1' });
    expect(history.at(-1)).toMatchObject({
      from_position: transit,
      to_position: { kind: 'at_place', place_id: CITY_HALL },
      caused_by: 'task:t1',
    });

    // Mover para onde já está não gera histórico.
    const r3 = await moveCitizen(pool, {
      citizenId: CARLOS,
      to: { kind: 'at_place', place_id: CITY_HALL },
      causedBy: 'task:t2',
    });
    expect(r3.changed).toBe(false);
    expect(await getPositionHistory(pool, CARLOS)).toHaveLength(before + 2);
  });

  it('exige caused_by válido', async () => {
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: '' }), 'invalid_input');
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'sem tipo' }), 'invalid_input');
  });

  it('recusa posição inválida, lugar inexistente e cidadão inexistente', async () => {
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: { kind: 'at_place' } as unknown as LogicalPosition, causedBy: 'test:x' }),
      'invalid_input',
    );
    await expectInvariant(
      moveCitizen(pool, {
        citizenId: CARLOS,
        to: { kind: 'at_place', place_id: '30000000-0000-4000-8000-0000000000ff' },
        causedBy: 'test:x',
      }),
      'unknown_place',
    );
    await expectInvariant(
      moveCitizen(pool, { citizenId: '10000000-0000-4000-8000-0000000000ff', to: AT_HOME, causedBy: 'test:x' }),
      'not_found',
    );
  });

  it('deslocamento parte de onde o cidadão está e não se sobrepõe a outro', async () => {
    // Carlos está na prefeitura (teste anterior).
    const fromHome: LogicalPosition = {
      kind: 'in_transit',
      from: HOME,
      to: CITY_HALL,
      departed_at_virtual: '2026-12-03T11:00:00Z',
      eta_virtual: '2026-12-03T11:20:00Z',
    };
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: fromHome, causedBy: 'task:t3' }), 'invalid_transit_origin');

    const fromCityHall: LogicalPosition = { ...fromHome, from: CITY_HALL, to: HOME };
    await moveCitizen(pool, { citizenId: CARLOS, to: fromCityHall, causedBy: 'task:t3' });

    const another: LogicalPosition = { ...fromHome, from: CITY_HALL, to: { x: 1, y: 2, z: 3 } };
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: another, causedBy: 'task:t4' }), 'invalid_transit_origin');

    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'task:t3' });
  });

  it('controle otimista: expectedFrom diferente da posição gravada é conflito', async () => {
    await expectInvariant(
      moveCitizen(pool, {
        citizenId: CARLOS,
        to: { kind: 'coords', x: 5, y: 5, z: 5 },
        causedBy: 'test:x',
        expectedFrom: { kind: 'at_place', place_id: CITY_HALL },
      }),
      'position_conflict',
    );
  });

  it('duas mudanças concorrentes com o mesmo expectedFrom: só uma vence', async () => {
    const attempt = (x: number) =>
      moveCitizen(pool, {
        citizenId: CARLOS,
        to: { kind: 'coords', x, y: 0, z: 0 },
        causedBy: `test:race_${x}`,
        expectedFrom: AT_HOME,
      });
    const results = await Promise.allSettled([attempt(1), attempt(2)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: 'position_conflict' });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'test:volta' });
  });

  it('veículo destruído não pode ser usado no deslocamento', async () => {
    await pool.query(`UPDATE vehicles SET state = 'destroyed' WHERE id = $1`, [SEED_IDS.carlosVehicle]);
    try {
      await expectInvariant(
        moveCitizen(pool, {
          citizenId: CARLOS,
          to: {
            kind: 'in_transit',
            from: HOME,
            to: CITY_HALL,
            departed_at_virtual: '2026-12-03T12:00:00Z',
            eta_virtual: '2026-12-03T12:20:00Z',
            vehicle_id: SEED_IDS.carlosVehicle,
          },
          causedBy: 'task:t5',
        }),
        'vehicle_unavailable',
      );
    } finally {
      await pool.query(`UPDATE vehicles SET state = 'ok' WHERE id = $1`, [SEED_IDS.carlosVehicle]);
    }
  });

  it('cidadão morto não se move', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, status) VALUES ('npc', 'Fulano', 'dead') RETURNING id`,
    );
    await expectInvariant(moveCitizen(pool, { citizenId: rows[0]!.id, to: AT_HOME, causedBy: 'test:x' }), 'not_alive');
  });
});

describe('garantias no banco', () => {
  it('UPDATE cru de posição sem novo carimbo/causa é recusado', async () => {
    await expect(
      pool.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [
        CARLOS,
        JSON.stringify({ kind: 'coords', x: 9, y: 9, z: 9 }),
      ]),
    ).rejects.toThrow(/sem position_updated_at/);
  });

  it('posição com kind desconhecido ou sem causa é recusada', async () => {
    await expect(
      pool.query(
        `INSERT INTO citizens (kind, first_name, logical_position, position_caused_by, position_updated_at)
         VALUES ('npc', 'X', '{"kind":"teleport"}', 'test:x', now())`,
      ),
    ).rejects.toThrow(/citizens_logical_position_shape/);
    await expect(
      pool.query(
        `INSERT INTO citizens (kind, first_name, logical_position, position_updated_at)
         VALUES ('npc', 'X', '{"kind":"coords","x":0,"y":0,"z":0}', now())`,
      ),
    ).rejects.toThrow(/citizens_logical_position_shape/);
  });

  it('número de NPC fora do formato 5550XXXXXX é recusado (jogador não é afetado)', async () => {
    for (const phone of ['555-0100', '1234567890', '55501000011']) {
      await expect(
        pool.query(`INSERT INTO citizens (kind, first_name, phone_number) VALUES ('npc', 'X', $1)`, [phone]),
      ).rejects.toThrow(/citizens_npc_phone_format/);
    }
    await pool.query(
      `INSERT INTO citizens (kind, first_name, phone_number, qbox_citizenid) VALUES ('player', 'P', '4155551234', 'ABC12345')`,
    );
  });

  it('número de telefone é único', async () => {
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name, phone_number) VALUES ('npc', 'X', $1)`, [SEED_PHONES.carlos]),
    ).rejects.toThrow(/duplicate key/);
  });

  it('placa inválida e autônomo com empregador são recusados', async () => {
    await expect(pool.query(`INSERT INTO vehicles (model, plate) VALUES ('asea', 'placa-longa-demais')`)).rejects.toThrow(
      /check constraint/,
    );
    await expect(
      pool.query(
        `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, valid_from, employment_type)
         VALUES ($1, $2, 'x', 1, now(), 'self_employed')`,
        [CARLOS, SEED_IDS.citizens.marta],
      ),
    ).rejects.toThrow(/occupations_self_employed_no_employer/);
  });
});
