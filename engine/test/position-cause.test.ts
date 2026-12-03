import { randomInt } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import { positionXyzAt,
  CitizenInvariantError,
  getCitizen,
  getPositionHistory,
  getStatusHistory,
  getVehiclePositionHistory,
  markCitizenDead,
  moveCitizen,
  type LogicalPosition,
  type TransitEndpoint,
} from '../src/domain/citizens/index.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { moveCitizen as moveDemographic, openEvent } from '../src/domain/population/ledger.js';
import type { PoolClient } from '../src/db.js';
import { SEED_IDS, SEED_PLACES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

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
  // Relógio do mundo depois dos trajetos fixos dos testes (2026-12-03): chegada só com o ETA cumprido.
  await pool.query("UPDATE world_clock SET virtual_time = '2026-12-05T00:00:00Z' WHERE id");
  await seedCarlos(pool);
});

afterAll(async () => {
  await db?.drop();
});

/** Motorista novo em casa com carro próprio estacionado ao lado. */
async function newDriver(): Promise<{ citizen: string; car: string }> {
  const citizen = await insertNpc(pool, {
    first_name: 'Motorista',
    logical_position: AT_HOME,
    position_caused_by: 'test:setup',
    position_updated_at: new Date(),
  });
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

describe('causa por transação vale para uma mudança só', () => {
  it('causa de sessão definida em outra transação expira (não é herdada)', async () => {
    const { citizen } = await newDriver();
    const client = await pool.connect();
    try {
      // "Pendurada": definida para a sessão numa transação (autocommit) que já terminou.
      await client.query(
        `SELECT set_config('lw.position_cause', 'admin:pendurada', false),
                set_config('lw.position_cause_xact', pg_current_xact_id()::text, false)`,
      );
      await expect(
        client.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_STAND)]),
      ).rejects.toThrow(/não foi definida nesta transação/);
      // Mesmo um set_config de sessão sem o id da transação é recusado.
      await client.query(`SELECT set_config('lw.position_cause', 'admin:sessao', false)`);
      await expect(
        client.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_STAND)]),
      ).rejects.toThrow(/não foi definida nesta transação/);
    } finally {
      client.release();
    }
    expect((await getCitizen(pool, citizen))?.logical_position).toEqual(AT_HOME);
  });

  it('causa de sessão definida na própria transação vale uma vez e é limpa da sessão', async () => {
    const { citizen } = await newDriver();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('lw.position_cause', 'admin:sessao', false),
                set_config('lw.position_cause_xact', pg_current_xact_id()::text, false)`,
      );
      await client.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_STAND)]);
      await client.query('COMMIT');
      const after = await client.query<{ v: string }>(`SELECT current_setting('lw.position_cause', true) AS v`);
      expect(after.rows[0]!.v).toBe('');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect((await getPositionHistory(pool, citizen)).at(-1)).toMatchObject({ caused_by: 'admin:sessao', to_position: AT_STAND });
  });

  it('lw_set_cause vale para uma mudança só e valida nome e formato', async () => {
    const { citizen } = await newDriver();
    await expect(
      withTransaction(pool, async (c) => {
        await c.query(`SELECT lw_set_cause('position_cause', 'admin:local')`);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_STAND)]);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [citizen, JSON.stringify(AT_HOME)]);
      }),
    ).rejects.toThrow(/sem causa/);
    await expect(pool.query(`SELECT lw_set_cause('outra_coisa', 'admin:x')`)).rejects.toThrow(/causa desconhecida/);
    await expect(pool.query(`SELECT lw_set_cause('status_cause', 'sem tipo')`)).rejects.toThrow(/causa inválida/);
  });
});

describe('status do cidadão com causa', () => {
  it('morte fora de trânsito grava a causa no cidadão e no histórico de status', async () => {
    const { citizen } = await newDriver();
    const r = await markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:m2' });
    expect(r.citizen).toMatchObject({ status: 'dead', status_caused_by: 'event:m2' });
    expect(r.citizen.status_changed_at).toBeInstanceOf(Date);
    expect(await getStatusHistory(pool, citizen)).toMatchObject([
      { from_status: 'alive', to_status: 'dead', caused_by: 'event:m2' },
    ]);
  });

  it('UPDATE cru de status sem causa é recusado, inclusive "ressuscitar"', async () => {
    const { citizen } = await newDriver();
    // Sem causa de status (e, desde a 0017, sem evento demográfico): recusado.
    await expect(pool.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [citizen])).rejects.toThrow(/sem causa|sem evento demográfico/);
    await markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:m3' });
    await expect(pool.query(`UPDATE citizens SET status = 'alive' WHERE id = $1`, [citizen])).rejects.toThrow(/sem causa|sem evento demográfico/);
    // A causa de posição não serve para status.
    await expect(
      withTransaction(pool, async (c) => {
        await reviveEvent(c, citizen, 'pos');
        await c.query(`SELECT lw_set_cause('position_cause', 'admin:x')`);
        await c.query(`UPDATE citizens SET status = 'alive' WHERE id = $1`, [citizen]);
      }),
    ).rejects.toThrow(/sem causa/);

    await withTransaction(pool, async (c) => {
      await reviveEvent(c, citizen, 'ok');
      await c.query(`SELECT lw_set_cause('status_cause', 'admin:erro_de_registro')`);
      await c.query(`UPDATE citizens SET status = 'alive' WHERE id = $1`, [citizen]);
    });
    expect((await getStatusHistory(pool, citizen)).map((e) => [e.from_status, e.to_status, e.caused_by])).toEqual([
      ['alive', 'dead', 'event:m3'],
      ['dead', 'alive', 'admin:erro_de_registro'],
    ]);
  });

  it('causa e data do status não podem ser editadas sem mudança de status', async () => {
    const { citizen } = await newDriver();
    await markCitizenDead(pool, { citizenId: citizen, causedBy: 'event:m4' });
    const before = await getCitizen(pool, citizen);
    await pool.query(`UPDATE citizens SET status_caused_by = 'falso:x', status_changed_at = now() - interval '1 day' WHERE id = $1`, [
      citizen,
    ]);
    const after = await getCitizen(pool, citizen);
    expect(after?.status_caused_by).toBe('event:m4');
    expect(after?.status_changed_at).toEqual(before?.status_changed_at);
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

describe('warn do salto só depois de gravar', () => {
  it('sem mudança, ou com a gravação recusada, não há warn', async () => {
    const { citizen } = await newDriver();
    const warn = vi.fn();
    const logger = { warn } as unknown as Pick<typeof silent, 'warn'>;
    const same = await moveCitizen(pool, {
      citizenId: citizen,
      to: AT_HOME,
      causedBy: 'admin:nada',
      directJump: { authorizedBy: 'teste', logger },
    });
    expect(same.changed).toBe(false);
    await expectInvariant(
      moveCitizen(pool, {
        citizenId: citizen,
        to: { kind: 'at_place', place_id: '30000000-0000-4000-8000-0000000000ff' },
        causedBy: 'admin:x',
        directJump: { authorizedBy: 'teste', logger },
      }),
      'unknown_place',
    );
    expect(warn).not.toHaveBeenCalled();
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
    expect(r.citizen).toMatchObject({
      status: 'dead',
      status_caused_by: 'event:ped_dead',
      logical_position: body,
      position_caused_by: 'event:ped_dead',
    });
    expect(await getStatusHistory(pool, citizen)).toMatchObject([{ to_status: 'dead', caused_by: 'event:ped_dead' }]);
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
    await expect(
      withTransaction(pool, async (c) => {
        // Com a causa de status e o evento demográfico da morte (0017), sobra a CHECK.
        const ev = await openEvent(c, { idempotency_key: `death:${citizen}`, type: 'death', caused_by: 'admin:x', virtual_time: new Date() });
        await moveDemographic(c, ev!, citizen, 'los_santos', -1);
        await c.query(`SELECT lw_set_cause('status_cause', 'admin:x')`);
        await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [citizen]);
      }),
    ).rejects.toThrow(/citizens_not_in_transit_unless_alive/);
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
      await c.query(`SELECT lw_set_cause('position_cause', 'admin:interrompe')`);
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
      await c.query(`SELECT lw_set_cause('position_cause', 'admin:guincho')`);
      await c.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1`, [car, JSON.stringify(AT_STAND)]);
    });
    // Interrupção no ponto do trajeto (regra endurecida: in_transit → coords só pelo ponto interpolado).
    if (route.kind !== 'in_transit') throw new Error('trajeto esperado');
    const at = new Date((Date.parse(route.departed_at_virtual) + Date.parse(route.eta_virtual)) / 2);
    const point = { kind: 'coords' as const, ...(await positionXyzAt(pool, route, at)) };
    const r = await moveCitizen(pool, { citizenId: citizen, to: point, causedBy: 'event:x', at });
    expect(r.vehicleMoved).toBeNull();
    expect(await vehiclePosition(car)).toEqual(AT_STAND);
    expect((await getCitizen(pool, citizen))?.logical_position).toEqual(point);
  });
});

describe('upgrade para a 0005 com morto em trânsito', () => {
  it('o passo de dados tira o morto do trajeto (posição desconhecida) e o carro acompanha', async () => {
    const old = await createTestDatabase('pos0005');
    const dir = await mkdtemp(join(tmpdir(), 'lw-mig-'));
    try {
      for (const f of (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql') && n < '0005')) {
        await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
      }
      await runMigrations(old.pool, { dir });
      const carlos = SEED_IDS.citizens.carlos;
      const car = SEED_IDS.carlosVehicle;
      // Retrato do banco antes da 0005 (o seed de hoje já grava colunas da 0017): lugares,
      // Carlos e o carro dele, em casa.
      for (const pl of SEED_PLACES.filter((x) => x.id === HOME || x.id === CITY_HALL)) {
        await old.pool.query(
          `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source) VALUES ($1, $2, $3, $4, 'los_santos', $5, $6, $7, $8, $9)`,
          [pl.id, pl.code, pl.name, pl.kind, pl.x, pl.y, pl.z, pl.heading, pl.source],
        );
      }
      await old.pool.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, region, logical_position, position_caused_by, position_updated_at)
         VALUES ($1, 'npc', 'Carlos', 'Ramos', 'los_santos', $2::jsonb, 'seed:carlos', now())`,
        [carlos, JSON.stringify({ kind: 'at_place', place_id: HOME })],
      );
      await old.pool.query(
        `INSERT INTO vehicles (id, owner_citizen_id, model, plate, logical_position, position_caused_by, position_updated_at)
         VALUES ($1, $2, 'asea', 'CRL 1981', $3::jsonb, 'seed:carlos', now())`,
        [car, carlos, JSON.stringify({ kind: 'at_place', place_id: HOME })],
      );
      const route = transit(HOME, CITY_HALL, car);
      // Estado possível antes da 0005: trajeto com carro e depois morte por UPDATE cru.
      await withTransaction(old.pool, async (c) => {
        await c.query(`SELECT set_config('lw.position_cause', 'task:antigo', true)`);
        await c.query(`UPDATE citizens SET logical_position = $2::jsonb WHERE id = $1`, [carlos, JSON.stringify(route)]);
        await c.query(`SELECT set_config('lw.position_cause', 'task:antigo', true)`);
        await c.query(`UPDATE vehicles SET logical_position = $2::jsonb WHERE id = $1`, [car, JSON.stringify(route)]);
      });
      await old.pool.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [carlos]);

      const result = await runMigrations(old.pool);
      expect(result.applied).toContain('0005_posicao_causa_e_veiculo_preso.sql');
      const c = await old.pool.query<{ logical_position: unknown; position_caused_by: string }>(
        'SELECT logical_position, position_caused_by FROM citizens WHERE id = $1',
        [carlos],
      );
      expect(c.rows[0]).toEqual({ logical_position: {}, position_caused_by: 'migration:0005' });
      const v = await old.pool.query<{ logical_position: unknown; position_caused_by: string }>(
        'SELECT logical_position, position_caused_by FROM vehicles WHERE id = $1',
        [car],
      );
      expect(v.rows[0]).toEqual({ logical_position: {}, position_caused_by: 'migration:0005' });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await old.drop();
    }
  });
});

/** "Ressuscitar" exige evento demográfico (0017): ajuste admin com +1 na região. */
async function reviveEvent(c: PoolClient, citizen: string, tag: string): Promise<void> {
  const ev = await openEvent(c, {
    idempotency_key: `adjust:revive:${citizen}:${tag}`,
    type: 'adjustment',
    caused_by: 'admin:erro_de_registro',
    reason: 'erro de registro',
    virtual_time: new Date(),
  });
  await moveDemographic(c, ev!, citizen, 'los_santos', 1);
}
