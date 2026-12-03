import { randomInt } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import {
  CitizenInvariantError,
  getCitizen,
  getPositionHistory,
  getVehiclePositionHistory,
  markCitizenDead,
  moveCitizen,
  type LogicalPosition,
  type TransitEndpoint,
} from '../src/domain/citizens/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
let pool: Pool;

const HOME = SEED_IDS.places.ramosHome;
const CITY_HALL = SEED_IDS.places.cityHall;
const STAND = SEED_IDS.places.taxiStand;
const AT_HOME: LogicalPosition = { kind: 'at_place', place_id: HOME };
const AT_STAND: LogicalPosition = { kind: 'at_place', place_id: STAND };
const silent = pino({ level: 'silent' });

function transit(from: TransitEndpoint, to: TransitEndpoint, vehicle_id?: string): LogicalPosition {
  return {
    kind: 'in_transit',
    from,
    to,
    departed_at_virtual: '2026-12-03T10:00:00Z',
    eta_virtual: '2026-12-03T10:25:00Z',
    ...(vehicle_id !== undefined ? { vehicle_id } : {}),
  };
}

beforeAll(async () => {
  db = await createTestDatabase('poscause');
  pool = db.pool;
  await runMigrations(pool);
  await seedCarlos(pool);
});

afterAll(async () => {
  await db?.drop();
});

/** Motorista novo em casa com carro próprio estacionado ao lado. */
async function newDriver(): Promise<{ citizen: string; car: string }> {
  const c = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, logical_position, position_caused_by, position_updated_at)
     VALUES ('npc', 'Motorista', $1::jsonb, 'test:setup', now()) RETURNING id`,
    [JSON.stringify(AT_HOME)],
  );
  const citizen = c.rows[0]!.id;
  const v = await pool.query<{ id: string }>(
    `INSERT INTO vehicles (owner_citizen_id, model, plate, logical_position, position_caused_by, position_updated_at)
     VALUES ($1, 'asea', $2, $3::jsonb, 'test:setup', now()) RETURNING id`,
    [citizen, `T${randomInt(1_000_000, 9_999_999)}`, JSON.stringify(AT_HOME)],
  );
  return { citizen, car: v.rows[0]!.id };
}

async function vehiclePosition(id: string): Promise<unknown> {
  const { rows } = await pool.query<{ logical_position: unknown }>('SELECT logical_position FROM vehicles WHERE id = $1', [id]);
  return rows[0]!.logical_position;
}

async function expectInvariant(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(CitizenInvariantError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('causa de posição vale para uma mudança só', () => {
  it('causa definida no nível da sessão é consumida pela primeira mudança', async () => {
    const { citizen } = await newDriver();
    const client = await pool.connect();
    try {
      await client.query(`SELECT set_config('lw.position_cause', 'admin:sessao', false)`);
      await client.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_STAND)]);
      const after = await client.query<{ v: string }>(`SELECT current_setting('lw.position_cause', true) AS v`);
      expect(after.rows[0]!.v).toBe('');
      // Nova transação na mesma conexão (como a próxima requisição que pega este cliente do pool).
      await expect(
        client.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_HOME)]),
      ).rejects.toThrow(/sem causa/);
    } finally {
      client.release();
    }
    expect((await getPositionHistory(pool, citizen)).at(-1)).toMatchObject({ caused_by: 'admin:sessao', to_position: AT_STAND });
  });

  it('SET LOCAL seguido de mudança também limpa a causa da transação', async () => {
    const { citizen } = await newDriver();
    await expect(
      withTransaction(pool, async (c) => {
        await c.query(`SELECT set_config('lw.position_cause', 'admin:local', true)`);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_STAND)]);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_HOME)]);
      }),
    ).rejects.toThrow(/sem causa/);
  });
});

describe('salto direto exige autorização explícita', () => {
  it('prefixo admin: sozinho não dá privilégio', async () => {
    const { citizen } = await newDriver();
    await expectInvariant(moveCitizen(pool, { citizenId: citizen, to: AT_STAND, causedBy: 'admin:sem_flag' }), 'teleport_forbidden');
  });

  it('directJump exige causa admin:/seed: e autor não vazio', async () => {
    const { citizen } = await newDriver();
    await expectInvariant(
      moveCitizen(pool, {
        citizenId: citizen,
        to: AT_STAND,
        causedBy: 'task:x',
        directJump: { authorizedBy: 'alguem', logger: silent },
      }),
      'invalid_input',
    );
    await expectInvariant(
      moveCitizen(pool, {
        citizenId: citizen,
        to: AT_STAND,
        causedBy: 'admin:x',
        directJump: { authorizedBy: '  ', logger: silent },
      }),
      'invalid_input',
    );
  });

  it('salto autorizado acontece e fica registrado em log com quem autorizou', async () => {
    const { citizen } = await newDriver();
    const warn = vi.fn();
    const r = await moveCitizen(pool, {
      citizenId: citizen,
      to: AT_STAND,
      causedBy: 'admin:correcao_42',
      directJump: { authorizedBy: 'operador:victor', logger: { warn } as unknown as Pick<typeof silent, 'warn'> },
    });
    expect(r.changed).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({
      citizen_id: citizen,
      caused_by: 'admin:correcao_42',
      authorized_by: 'operador:victor',
      to: AT_STAND,
    });
    expect((await getPositionHistory(pool, citizen)).at(-1)).toMatchObject({ caused_by: 'admin:correcao_42' });
  });
});

describe('carro não fica preso em in_transit', () => {
  it('morte em trânsito: exige onde o corpo ficou e o carro fica lá', async () => {
    const { citizen, car } = await newDriver();
    const route = transit(HOME, CITY_HALL, car);
    await moveCitizen(pool, { citizenId: citizen, to: route, causedBy: 'task:d1', expectedFrom: AT_HOME });
    expect(await vehiclePosition(car)).toEqual(route);

    await expectInvariant(markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:ped_dead' }), 'invalid_input');
    await expectInvariant(
      markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:ped_dead', finalPosition: AT_STAND }),
      'invalid_transit_end',
    );

    const body: LogicalPosition = { kind: 'coords', x: -120.5, y: -1100, z: 29 };
    const r = await markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:ped_dead', finalPosition: body, expectedFrom: route });
    expect(r.vehicleMoved).toBe(car);
    expect(r.citizen).toMatchObject({ status: 'dead', logical_position: body, position_caused_by: 'event:ped_dead' });
    expect(await vehiclePosition(car)).toEqual(body);
    expect((await getVehiclePositionHistory(pool, car)).at(-1)).toMatchObject({
      from_position: route,
      to_position: body,
      caused_by: 'event:ped_dead',
    });
    await expectInvariant(markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:de_novo' }), 'not_alive');
  });

  it('o banco recusa marcar como morto quem está em trânsito sem dizer onde ficou', async () => {
    const { citizen, car } = await newDriver();
    await moveCitizen(pool, { citizenId: citizen, to: transit(HOME, CITY_HALL, car), causedBy: 'task:d2' });
    await expect(pool.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [citizen])).rejects.toThrow(
      /citizens_not_in_transit_unless_alive/,
    );
  });

  it('morte fora de trânsito não muda a posição', async () => {
    const { citizen, car } = await newDriver();
    const r = await markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:natural' });
    expect(r).toMatchObject({ vehicleMoved: null, citizen: { status: 'dead', logical_position: AT_HOME } });
    expect(await vehiclePosition(car)).toEqual(AT_HOME);
  });

  it('trajeto interrompido por fora do serviço (UPDATE com causa) também leva o carro', async () => {
    const { citizen, car } = await newDriver();
    await moveCitizen(pool, { citizenId: citizen, to: transit(HOME, CITY_HALL, car), causedBy: 'task:d3' });
    const stop: LogicalPosition = { kind: 'coords', x: 10, y: 20, z: 30 };
    await withTransaction(pool, async (c) => {
      await c.query(`SELECT set_config('lw.position_cause', 'admin:interrompe', true)`);
      await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(stop)]);
    });
    expect(await vehiclePosition(car)).toEqual(stop);
    expect((await getVehiclePositionHistory(pool, car)).at(-1)).toMatchObject({ caused_by: 'admin:interrompe' });
  });

  it('salto autorizado saindo de um trajeto leva o carro; chegada normal também', async () => {
    const a = await newDriver();
    await moveCitizen(pool, { citizenId: a.citizen, to: transit(HOME, CITY_HALL, a.car), causedBy: 'task:d4' });
    const r = await moveCitizen(pool, {
      citizenId: a.citizen,
      to: AT_STAND,
      causedBy: 'admin:desvio',
      directJump: { authorizedBy: 'teste', logger: silent },
    });
    expect(r.vehicleMoved).toBe(a.car);
    expect(await vehiclePosition(a.car)).toEqual(AT_STAND);

    const b = await newDriver();
    await moveCitizen(pool, { citizenId: b.citizen, to: transit(HOME, CITY_HALL, b.car), causedBy: 'task:d5' });
    const arrived = await moveCitizen(pool, { citizenId: b.citizen, to: { kind: 'at_place', place_id: CITY_HALL }, causedBy: 'task:d5' });
    expect(arrived.vehicleMoved).toBe(b.car);
    expect(await vehiclePosition(b.car)).toEqual({ kind: 'at_place', place_id: CITY_HALL });
  });

  it('carro que já não está no trajeto do motorista não é arrastado', async () => {
    const { citizen, car } = await newDriver();
    const route = transit(HOME, CITY_HALL, car);
    await moveCitizen(pool, { citizenId: citizen, to: route, causedBy: 'task:d6' });
    // Correção administrativa do carro no meio do caminho (ex.: guinchado).
    await withTransaction(pool, async (c) => {
      await c.query(`SELECT set_config('lw.position_cause', 'admin:guincho', true)`);
      await c.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1`, [car, JSON.stringify(AT_STAND)]);
    });
    const r = await moveCitizen(pool, { citizenId: citizen, to: { kind: 'coords', x: 1, y: 1, z: 1 }, causedBy: 'event:x' });
    expect(r.vehicleMoved).toBeNull();
    expect(await vehiclePosition(car)).toEqual(AT_STAND);
    expect((await getCitizen(pool, citizen))?.logical_position).toEqual({ kind: 'coords', x: 1, y: 1, z: 1 });
  });
});
