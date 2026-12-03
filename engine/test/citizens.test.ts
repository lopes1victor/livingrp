import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import { positionXyzAt,
  CitizenInvariantError,
  getCitizen,
  getCurrentHousehold,
  getCurrentOccupations,
  getPositionHistory,
  getVehiclePositionHistory,
  getVehiclesOf,
  moveCitizen,
  type LogicalPosition,
  type TransitEndpoint,
} from '../src/domain/citizens/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_CAUSE, SEED_IDS, SEED_PHONES, SEED_PLACES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

let db: TestDatabase;
let pool: Pool;

const CARLOS = SEED_IDS.citizens.carlos;
const MARTA = SEED_IDS.citizens.marta;
const CAR = SEED_IDS.carlosVehicle;
const HOME = SEED_IDS.places.ramosHome;
const CITY_HALL = SEED_IDS.places.cityHall;
const STAND = SEED_IDS.places.taxiStand;
const AT_HOME: LogicalPosition = { kind: 'at_place', place_id: HOME };
const AT_CITY_HALL: LogicalPosition = { kind: 'at_place', place_id: CITY_HALL };
const AT_STAND: LogicalPosition = { kind: 'at_place', place_id: STAND };
const cityHallPlace = SEED_PLACES.find((p) => p.id === CITY_HALL)!;
/** Autorização explícita de salto direto usada nas correções dos testes. */
const ADMIN = { authorizedBy: 'teste', logger: pino({ level: 'silent' }) };

function transit(
  from: TransitEndpoint,
  to: TransitEndpoint,
  extra: { vehicle_id?: string; hour?: number } = {},
): LogicalPosition {
  const h = String(extra.hour ?? 10).padStart(2, '0');
  return {
    kind: 'in_transit',
    from,
    to,
    departed_at_virtual: `2026-12-03T${h}:00:00Z`,
    eta_virtual: `2026-12-03T${h}:25:00Z`,
    ...(extra.vehicle_id !== undefined ? { vehicle_id: extra.vehicle_id } : {}),
  };
}

beforeAll(async () => {
  db = await createTestDatabase('citizens');
  pool = db.pool;
  await runMigrations(pool);
  // Relógio do mundo depois dos trajetos fixos dos testes (2026-12-03): chegada só com o ETA cumprido.
  await pool.query("UPDATE world_clock SET virtual_time = '2026-12-05T00:00:00Z' WHERE id");
});

afterAll(async () => {
  await db?.drop();
});

async function counts(): Promise<Record<string, number>> {
  const tables = [
    'places',
    'citizens',
    'households',
    'household_members',
    'vehicles',
    'occupations',
    'citizen_position_log',
    'vehicle_position_log',
  ];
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

/** Escrita "crua" de posição de veículo, como faria uma correção administrativa. */
async function adminSetVehiclePosition(pos: LogicalPosition, cause = 'admin:test'): Promise<void> {
  await withTransaction(pool, async (c) => {
    await c.query(`SELECT lw_set_cause('position_cause', $1)`, [cause]);
    await c.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1`, [CAR, JSON.stringify(pos)]);
  });
}

async function carPosition(): Promise<LogicalPosition | null> {
  return (await getVehiclesOf(pool, CARLOS))[0]!.logical_position;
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
    expect(after1.vehicle_position_log).toBe(1);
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

    const marta = await getCitizen(pool, MARTA);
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
      causedBy: 'admin:mundo_mudou',
      directJump: ADMIN,
    });
    await seedCarlos(pool);
    expect((await getCitizen(pool, CARLOS))?.logical_position).toEqual({ kind: 'coords', x: 100, y: 200, z: 30 });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'admin:volta', directJump: ADMIN });
  });
});

describe('invariantes de posição do cidadão', () => {
  it('trajeto com veículo: o carro parte e chega junto, com causa no histórico dos dois', async () => {
    const before = (await getPositionHistory(pool, CARLOS)).length;
    const vBefore = (await getVehiclePositionHistory(pool, CAR)).length;
    const route = transit(HOME, CITY_HALL, { vehicle_id: CAR });

    const r1 = await moveCitizen(pool, { citizenId: CARLOS, to: route, causedBy: 'task:t1', expectedFrom: AT_HOME });
    expect(r1).toMatchObject({ changed: true, vehicleMoved: CAR });
    expect(r1.citizen.logical_position).toEqual(route);
    expect(r1.citizen.position_caused_by).toBe('task:t1');
    expect(await carPosition()).toEqual(route);

    const r2 = await moveCitizen(pool, { citizenId: CARLOS, to: AT_CITY_HALL, causedBy: 'task:t1', expectedFrom: route });
    expect(r2).toMatchObject({ changed: true, vehicleMoved: CAR });
    expect(await carPosition()).toEqual(AT_CITY_HALL);

    const history = await getPositionHistory(pool, CARLOS);
    expect(history).toHaveLength(before + 2);
    expect(history.at(-2)).toMatchObject({ from_position: AT_HOME, to_position: route, caused_by: 'task:t1' });
    expect(history.at(-1)).toMatchObject({ from_position: route, to_position: AT_CITY_HALL, caused_by: 'task:t1' });
    const vHistory = await getVehiclePositionHistory(pool, CAR);
    expect(vHistory).toHaveLength(vBefore + 2);
    expect(vHistory.at(-1)).toMatchObject({ from_position: route, to_position: AT_CITY_HALL, caused_by: 'task:t1' });

    // Mover para onde já está não gera histórico.
    const r3 = await moveCitizen(pool, { citizenId: CARLOS, to: AT_CITY_HALL, causedBy: 'task:t2' });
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
        causedBy: 'admin:x',
      }),
      'unknown_place',
    );
    await expectInvariant(
      moveCitizen(pool, { citizenId: '10000000-0000-4000-8000-0000000000ff', to: AT_HOME, causedBy: 'test:x' }),
      'not_found',
    );
  });

  it('sem teletransporte lógico: sair de um lugar exige deslocamento (salvo admin:/seed:)', async () => {
    // Carlos está na prefeitura.
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'task:x' }), 'teleport_forbidden');
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: { kind: 'coords', x: 1, y: 2, z: 3 }, causedBy: 'event:x' }),
      'teleport_forbidden',
    );
    const r = await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'admin:correcao', directJump: ADMIN });
    expect(r.changed).toBe(true);
    // Correção administrativa do cidadão não leva o carro (que continua na prefeitura).
    expect(r.vehicleMoved).toBeNull();
    expect(await carPosition()).toEqual(AT_CITY_HALL);
  });

  it('trajeto termina só no destino declarado; coords valem como interrupção; entrar num lugar exige estar perto', async () => {
    // Carlos em casa, a pé.
    const route = transit(HOME, CITY_HALL, { hour: 11 });
    await moveCitizen(pool, { citizenId: CARLOS, to: route, causedBy: 'task:t3', expectedFrom: AT_HOME });

    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: AT_STAND, causedBy: 'task:t3' }), 'invalid_transit_end');
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, STAND, { hour: 11 }), causedBy: 'task:t4' }),
      'invalid_transit_origin',
    );

    // Interrupção no caminho: só pelo ponto do trajeto naquele instante (com tolerância).
    const mid = new Date('2026-12-03T11:13:30Z');
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: { kind: 'coords', x: 500, y: 500, z: 30 }, causedBy: 'event:salto', at: mid }),
      'invalid_transit_exit',
    );
    // Mesmo ponto, mas num instante em que o trajeto ainda estava no começo: longe demais.
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: { kind: 'coords', x: -150, y: -1200, z: 30 }, causedBy: 'event:cedo', at: new Date('2026-12-03T11:00:00Z') }),
      'invalid_transit_exit',
    );
    const stuck: LogicalPosition = { kind: 'coords', x: -150, y: -1200, z: 30 };
    await moveCitizen(pool, { citizenId: CARLOS, to: stuck, causedBy: 'event:stuck', at: mid });
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: AT_CITY_HALL, causedBy: 'event:x' }), 'teleport_forbidden');

    const nearCityHall: LogicalPosition = { kind: 'coords', x: cityHallPlace.x + 20, y: cityHallPlace.y, z: cityHallPlace.z };
    // coords → coords longe (255 m) é salto: exige deslocamento.
    await expectInvariant(moveCitizen(pool, { citizenId: CARLOS, to: nearCityHall, causedBy: 'event:salto' }), 'teleport_forbidden');
    const hop: LogicalPosition = {
      kind: 'in_transit',
      from: { x: -150, y: -1200, z: 30 },
      to: { x: cityHallPlace.x + 20, y: cityHallPlace.y, z: cityHallPlace.z },
      departed_at_virtual: '2026-12-03T11:20:00Z',
      eta_virtual: '2026-12-03T11:22:00Z',
    };
    await moveCitizen(pool, { citizenId: CARLOS, to: hop, causedBy: 'event:pos' });
    await moveCitizen(pool, { citizenId: CARLOS, to: nearCityHall, causedBy: 'event:pos' });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_CITY_HALL, causedBy: 'event:arrived' });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'admin:volta', directJump: ADMIN });
  });

  it('deslocamento não começa fora da posição atual', async () => {
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: transit(CITY_HALL, HOME), causedBy: 'task:t5' }),
      'invalid_transit_origin',
    );
  });

  it('controle otimista: expectedFrom diferente da posição gravada é conflito', async () => {
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, CITY_HALL), causedBy: 'task:x', expectedFrom: AT_CITY_HALL }),
      'position_conflict',
    );
  });

  it('duas mudanças concorrentes com o mesmo expectedFrom: só uma vence', async () => {
    const attempt = (to: string) =>
      moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, to), causedBy: `task:race_${to}`, expectedFrom: AT_HOME });
    const results = await Promise.allSettled([attempt(CITY_HALL), attempt(STAND)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: 'position_conflict' });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'admin:volta', directJump: ADMIN });
  });

  it('cidadão morto não se move', async () => {
    const dead = await insertNpc(pool, { first_name: 'Fulano', status: 'dead' });
    await expectInvariant(moveCitizen(pool, { citizenId: dead, to: AT_HOME, causedBy: 'test:x' }), 'not_alive');
  });
});

describe('invariantes do veículo no deslocamento', () => {
  it('o veículo precisa estar onde o cidadão está', async () => {
    // Carlos em casa; o carro ficou na prefeitura.
    expect(await carPosition()).toEqual(AT_CITY_HALL);
    await expectInvariant(
      moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, STAND, { vehicle_id: CAR }), causedBy: 'task:v1' }),
      'vehicle_not_here',
    );
    await adminSetVehiclePosition(AT_HOME);
    expect(await carPosition()).toEqual(AT_HOME);
  });

  it('só o dono usa o veículo', async () => {
    await expectInvariant(
      moveCitizen(pool, { citizenId: MARTA, to: transit(HOME, CITY_HALL, { vehicle_id: CAR }), causedBy: 'task:v2' }),
      'vehicle_not_owned',
    );
    expect(await carPosition()).toEqual(AT_HOME);
    expect((await getCitizen(pool, MARTA))?.logical_position).toEqual(AT_HOME);
  });

  it('veículo já em deslocamento não pode ser usado de novo', async () => {
    await adminSetVehiclePosition(transit(HOME, STAND));
    try {
      await expectInvariant(
        moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, CITY_HALL, { vehicle_id: CAR }), causedBy: 'task:v3' }),
        'vehicle_in_use',
      );
    } finally {
      await adminSetVehiclePosition(AT_HOME);
    }
  });

  it('mesmo carro pedido ao mesmo tempo: só um deslocamento usa o carro e ele acompanha o motorista', async () => {
    // Cenário da revisão: Carlos e Marta pedem o carro ao mesmo tempo.
    const results = await Promise.allSettled([
      moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, STAND, { vehicle_id: CAR }), causedBy: 'task:c1' }),
      moveCitizen(pool, { citizenId: MARTA, to: transit(HOME, CITY_HALL, { vehicle_id: CAR }), causedBy: 'task:c2' }),
    ]);
    expect(results[0]!.status).toBe('fulfilled');
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'vehicle_not_owned' } });
    expect(await carPosition()).toEqual(transit(HOME, STAND, { vehicle_id: CAR }));
    expect((await getCitizen(pool, MARTA))?.logical_position).toEqual(AT_HOME);

    // Carlos chega ao ponto; o carro estaciona lá.
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_STAND, causedBy: 'task:c1' });
    expect(await carPosition()).toEqual(AT_STAND);

    // Duas viagens simultâneas do Carlos com o carro: só uma acontece.
    const twice = await Promise.allSettled([
      moveCitizen(pool, { citizenId: CARLOS, to: transit(STAND, HOME, { vehicle_id: CAR }), causedBy: 'task:c3' }),
      moveCitizen(pool, { citizenId: CARLOS, to: transit(STAND, CITY_HALL, { vehicle_id: CAR }), causedBy: 'task:c4' }),
    ]);
    expect(twice.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(twice.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'invalid_transit_origin' } });
    const carlosPos = (await getCitizen(pool, CARLOS))!.logical_position;
    expect(await carPosition()).toEqual(carlosPos);

    // Interrupção no caminho: o carro fica onde o Carlos ficou.
    if (carlosPos?.kind !== 'in_transit') throw new Error('trajeto esperado');
    const stopAt = new Date('2026-12-03T10:10:00Z');
    const stop: LogicalPosition = { kind: 'coords', ...(await positionXyzAt(pool, carlosPos, stopAt)) };
    await moveCitizen(pool, { citizenId: CARLOS, to: stop, causedBy: 'event:vehicle_stuck', at: stopAt });
    expect(await carPosition()).toEqual(stop);
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'admin:volta', directJump: ADMIN });
    await adminSetVehiclePosition(AT_HOME);
  });

  it('veículo destruído não pode ser usado no deslocamento', async () => {
    await pool.query(`UPDATE vehicles SET state = 'destroyed' WHERE id = $1`, [CAR]);
    try {
      await expectInvariant(
        moveCitizen(pool, { citizenId: CARLOS, to: transit(HOME, CITY_HALL, { vehicle_id: CAR }), causedBy: 'task:t5' }),
        'vehicle_unavailable',
      );
    } finally {
      await pool.query(`UPDATE vehicles SET state = 'ok' WHERE id = $1`, [CAR]);
    }
  });
});

describe('garantias no banco', () => {
  it('UPDATE cru de posição sem causa da própria mudança é recusado', async () => {
    await expect(
      pool.query(`UPDATE citizens SET logical_position = $2::jsonb, position_updated_at = clock_timestamp() WHERE id = $1`, [
        CARLOS,
        JSON.stringify(AT_CITY_HALL),
      ]),
    ).rejects.toThrow(/sem causa/);
    await expect(
      pool.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1`, [CAR, JSON.stringify(AT_CITY_HALL)]),
    ).rejects.toThrow(/sem causa/);
  });

  it('a causa vale para uma única mudança e é gravada no histórico', async () => {
    await expect(
      withTransaction(pool, async (c) => {
        await c.query(`SELECT lw_set_cause('position_cause', 'admin:uma_vez')`);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [CARLOS, JSON.stringify(AT_CITY_HALL)]);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [CARLOS, JSON.stringify(AT_HOME)]);
      }),
    ).rejects.toThrow(/sem causa/);

    await withTransaction(pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'admin:uma_vez')`);
      await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [CARLOS, JSON.stringify(AT_CITY_HALL)]);
    });
    expect((await getPositionHistory(pool, CARLOS)).at(-1)).toMatchObject({
      caused_by: 'admin:uma_vez',
      to_position: AT_CITY_HALL,
    });
    await moveCitizen(pool, { citizenId: CARLOS, to: AT_HOME, causedBy: 'admin:volta', directJump: ADMIN });
  });

  it('causa e carimbo não podem ser editados sem mudança de posição', async () => {
    const before = await getCitizen(pool, CARLOS);
    await pool.query(
      `UPDATE citizens SET position_caused_by = 'falso:x', position_updated_at = now() - interval '1 day' WHERE id = $1`,
      [CARLOS],
    );
    const after = await getCitizen(pool, CARLOS);
    expect(after?.position_caused_by).toBe(before?.position_caused_by);
    expect(after?.position_updated_at).toEqual(before?.position_updated_at);
  });

  it('posição com forma inválida é recusada mesmo com causa', async () => {
    const insert = (pos: string, cause: string | null = 'test:x') =>
      pool.query(
        `INSERT INTO citizens (kind, first_name, logical_position, position_caused_by, position_updated_at)
         VALUES ('npc', 'X', $1::jsonb, $2, now())`,
        [pos, cause],
      );
    for (const pos of [
      '{"kind":"teleport"}',
      '{"kind":"at_place"}',
      '{"kind":"at_place","place_id":"casa"}',
      '{"kind":"coords","x":0,"y":0}',
      '{"kind":"coords","x":"0","y":0,"z":0}',
      '{"kind":"in_transit","from":"30000000-0000-4000-8000-000000000001"}',
      '{"kind":"in_transit","from":"30000000-0000-4000-8000-000000000001","to":{"x":1},"departed_at_virtual":"a","eta_virtual":"b"}',
    ]) {
      await expect(insert(pos), pos).rejects.toThrow(/citizens_logical_position_shape/);
    }
    await expect(insert('{"kind":"coords","x":0,"y":0,"z":0}', null)).rejects.toThrow(/citizens_logical_position_shape/);
    await expect(
      pool.query(
        `INSERT INTO vehicles (model, plate, logical_position, position_caused_by, position_updated_at)
         VALUES ('asea', 'XX 1', '{"kind":"at_place"}', 'test:x', now())`,
      ),
    ).rejects.toThrow(/vehicles_logical_position_shape/);
  });

  it('número de NPC fora do formato 5550XXXXXX é recusado (jogador não é afetado)', async () => {
    for (const phone of ['555-0100', '1234567890', '55501000011']) {
      await expect(
        pool.query(`INSERT INTO citizens (kind, first_name, phone_number, sex, region) VALUES ('npc', 'X', $1, 'm', 'los_santos')`, [phone]),
      ).rejects.toThrow(/citizens_npc_phone_format/);
    }
    await pool.query(
      `INSERT INTO citizens (kind, first_name, phone_number, qbox_citizenid) VALUES ('player', 'P', '4155551234', 'ABC12345')`,
    );
  });

  it('número de telefone é único', async () => {
    await expect(
      pool.query(`INSERT INTO citizens (kind, first_name, phone_number, sex, region) VALUES ('npc', 'X', $1, 'm', 'los_santos')`, [SEED_PHONES.carlos]),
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
        [CARLOS, MARTA],
      ),
    ).rejects.toThrow(/occupations_self_employed_no_employer/);
  });
});

describe('regra de movimento endurecida (revisão do #39)', () => {
  // Relógio do mundo nestes testes: 2026-12-05T00:00:00Z (beforeAll).
  async function walker(pos: LogicalPosition): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, logical_position, position_caused_by, position_updated_at)
       VALUES ('npc', 'Andarilho', $1, 'seed:teste', clock_timestamp()) RETURNING id`,
      [JSON.stringify(pos)],
    );
    return rows[0]!.id;
  }
  const trip = (): LogicalPosition => ({
    kind: 'in_transit',
    from: { x: 0, y: 0, z: 0 },
    to: { x: 4000, y: 0, z: 0 },
    departed_at_virtual: '2026-12-04T23:30:00Z',
    eta_virtual: '2026-12-05T00:30:00Z', // depois do relógio
  });

  it('B2: coords → coords limitado pela velocidade implícita (60 m/s) desde a última posição; ajuste fino; admin pode', async () => {
    const id = await walker({ kind: 'coords', x: 0, y: 0, z: 0 });
    await expectInvariant(moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 5000, y: 5000, z: 0 }, causedBy: 'event:x' }), 'teleport_forbidden');
    // saltos encadeados de 140 m no mesmo instante não passam (antes: 40 × 140 m = 5,6 km)
    await expectInvariant(moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 140, y: 0, z: 0 }, causedBy: 'event:x' }), 'teleport_forbidden');
    await moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 5, y: 0, z: 0 }, causedBy: 'event:ajuste' }); // ajuste fino
    // 1 s real com escala 10 = 10 s virtuais: até 10 + 60 × 10 = 610 m
    await pool.query('UPDATE world_clock SET time_scale = 10 WHERE id');
    try {
      await new Promise((r) => setTimeout(r, 1000));
      await moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 500, y: 0, z: 0 }, causedBy: 'event:andou' });
      // logo em seguida, outro salto grande: velocidade implícita alta
      await expectInvariant(moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 5500, y: 0, z: 0 }, causedBy: 'event:x' }), 'teleport_forbidden');
    } finally {
      await pool.query('UPDATE world_clock SET time_scale = 1 WHERE id');
    }
    await moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 5000, y: 5000, z: 0 }, causedBy: 'admin:corrige', directJump: ADMIN });
  });

  it('B1: `at` além do relógio (+5 s) ou antes da partida é invalid_at; dentro da janela, ponto interpolado', async () => {
    const id = await walker(trip());
    const dest = { kind: 'coords' as const, x: 4000, y: 0, z: 0 };
    await expectInvariant(moveCitizen(pool, { citizenId: id, to: dest, causedBy: 'event:x', at: new Date('2026-12-05T00:30:00Z') }), 'invalid_at');
    await expectInvariant(moveCitizen(pool, { citizenId: id, to: dest, causedBy: 'event:x', at: new Date('2027-12-05T00:00:00Z') }), 'invalid_at');
    await expectInvariant(
      moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 0, y: 0, z: 0 }, causedBy: 'event:x', at: new Date('1970-01-01T00:00:00Z') }),
      'invalid_at',
    );
    await expectInvariant(moveCitizen(pool, { citizenId: id, to: dest, causedBy: 'event:x' }), 'invalid_transit_exit');
    // às 00:00 (relógio), metade do trajeto: x = 2000
    await moveCitizen(pool, { citizenId: id, to: { kind: 'coords', x: 2000, y: 0, z: 0 }, causedBy: 'event:interrompe', at: new Date('2026-12-05T00:00:00Z') });
  });

  it('B3: chegar ao lugar de destino antes do ETA é recusado (admin pode)', async () => {
    const id = await walker({ kind: 'at_place', place_id: SEED_IDS.places.ramosHome });
    const early: LogicalPosition = {
      kind: 'in_transit',
      from: SEED_IDS.places.ramosHome,
      to: SEED_IDS.places.cityHall,
      departed_at_virtual: '2026-12-04T23:50:00Z',
      eta_virtual: '2026-12-05T00:20:00Z',
    };
    await moveCitizen(pool, { citizenId: id, to: early, causedBy: 'task:longe' });
    await expectInvariant(
      moveCitizen(pool, { citizenId: id, to: { kind: 'at_place', place_id: SEED_IDS.places.cityHall }, causedBy: 'task:longe' }),
      'invalid_transit_end',
    );
    await moveCitizen(pool, {
      citizenId: id,
      to: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
      causedBy: 'admin:chegou',
      directJump: ADMIN,
    });
  });
});
