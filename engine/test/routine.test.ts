import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler, type TickContext, type TickIntervals } from '../src/clock/scheduler.js';
import { withTransaction } from '../src/db.js';
import {
  getCitizen,
  getPositionHistory,
  getVehiclesOf,
  moveCitizenTx,
  type LogicalPosition,
} from '../src/domain/citizens/index.js';
import type { PlannedTask } from '../src/domain/agent/index.js';
import {
  distanceM,
  pgRoutineGuards,
  registerRoutine,
  routineTargetAt,
  runRoutineArrivals,
  runRoutineTick,
  travelSeconds,
  type RoutineGuards,
} from '../src/domain/routine/index.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { runMigrations } from '../src/migrate.js';
import { CARLOS_SCHEDULE, SEED_IDS, SEED_PLACES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
const CARLOS = SEED_IDS.citizens.carlos;
const CAR = SEED_IDS.carlosVehicle;
const HOME = SEED_IDS.places.ramosHome;
const STAND = SEED_IDS.places.taxiStand;
const AT_HOME: LogicalPosition = { kind: 'at_place', place_id: HOME };
const AT_STAND: LogicalPosition = { kind: 'at_place', place_id: STAND };
const homeXyz = SEED_PLACES.find((p) => p.id === HOME)!;
const standXyz = SEED_PLACES.find((p) => p.id === STAND)!;
const MEDIUM_S = 900;
// Tick rápido a cada 5 min virtuais: fecha as chegadas da rotina perto do ETA.
const FAST_S = 300;
const intervals: TickIntervals = { fast: FAST_S, medium: MEDIUM_S, slow: 3600, demographic: 86_400 };

// 2026-12-03 é quinta-feira (dia útil na agenda do Carlos).
const day = (hhmm: string) => new Date(`2026-12-03T${hhmm}:00.000Z`);
const mediumTickNo = (d: Date) => BigInt(Math.floor(d.getTime() / (MEDIUM_S * 1000)));
const fastTickNo = (d: Date) => BigInt(Math.floor(d.getTime() / (FAST_S * 1000)));

const dbs: TestDatabase[] = [];
afterEach(async () => {
  while (dbs.length > 0) await dbs.pop()!.drop();
});

/** Banco novo com o Carlos semeado e o relógio do mundo parado em `start`. */
async function world(start: Date): Promise<TestDatabase> {
  const db = await createTestDatabase('routine');
  dbs.push(db);
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [start]);
  return db;
}

/** Motor "ligado": relógio acelerado (1 s real = 1 tick médio) e agendador com a rotina. */
async function engineOn(db: TestDatabase) {
  let t = 0;
  const clock = await VirtualClock.resume(db.pool, { scale: MEDIUM_S, realNow: () => t });
  const registry = new TickRegistry();
  registerRoutine(registry);
  const scheduler = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger, maxCatchUp: 200 });
  return {
    /** Roda os ticks vencidos agora (o primeiro runDue roda o tick corrente). */
    runDue: () => scheduler.runDue(),
    /** Avança um tick médio (15 min virtuais) e roda o que venceu. */
    step: async () => {
      t += 1000;
      return scheduler.runDue();
    },
    now: () => clock.now(),
  };
}

async function carlosPos(db: TestDatabase): Promise<LogicalPosition | null> {
  return (await getCitizen(db.pool, CARLOS))!.logical_position;
}

async function carPos(db: TestDatabase): Promise<LogicalPosition | null> {
  return (await getVehiclesOf(db.pool, CARLOS))[0]!.logical_position;
}

describe('regras puras', () => {
  it('alvo da agenda: bloco atual com lugar, ou o próximo com lugar durante deslocamento/almoço', () => {
    expect(routineTargetAt(CARLOS_SCHEDULE, day('05:00'))).toMatchObject({ place_id: HOME, current: true });
    expect(routineTargetAt(CARLOS_SCHEDULE, day('06:50'))).toMatchObject({ place_id: STAND, current: false });
    expect(routineTargetAt(CARLOS_SCHEDULE, day('12:30'))).toMatchObject({ place_id: STAND, current: false });
    expect(routineTargetAt(CARLOS_SCHEDULE, day('17:40'))).toMatchObject({ place_id: HOME, current: false });
    expect(routineTargetAt({ version: 1, entries: [] }, day('10:00'))).toBeNull();
  });

  it('tempo de viagem coerente com distância e modo', () => {
    const car = travelSeconds(homeXyz, standXyz, 'car');
    const walk = travelSeconds(homeXyz, standXyz, 'walk');
    expect(car).toBeGreaterThan(120);
    expect(walk).toBeGreaterThan(car * 5);
    expect(travelSeconds(homeXyz, homeXyz, 'walk')).toBe(60);
  });
});

describe('um dia virtual do Carlos (relógio acelerado)', () => {
  it('acorda, vai ao ponto de carro, almoça por lá e volta para casa; um lugar por vez', async () => {
    const db = await world(day('05:00'));
    const eng = await engineOn(db);
    const seen = new Map<string, { carlos: LogicalPosition | null; car: LogicalPosition | null }>();
    await eng.runDue();
    seen.set('05:00', { carlos: await carlosPos(db), car: await carPos(db) });
    for (let i = 0; i < 4 * 19; i++) {
      await eng.step();
      const hhmm = eng.now().toISOString().slice(11, 16);
      seen.set(hhmm, { carlos: await carlosPos(db), car: await carPos(db) });
    }

    const carTrip = travelSeconds(homeXyz, standXyz, 'car');
    const toStand: LogicalPosition = {
      kind: 'in_transit',
      from: HOME,
      to: STAND,
      departed_at_virtual: day('06:45').toISOString(),
      eta_virtual: new Date(day('06:45').getTime() + carTrip * 1000).toISOString(),
      vehicle_id: CAR,
    };
    const toHome: LogicalPosition = {
      kind: 'in_transit',
      from: STAND,
      to: HOME,
      departed_at_virtual: day('17:30').toISOString(),
      eta_virtual: new Date(day('17:30').getTime() + carTrip * 1000).toISOString(),
      vehicle_id: CAR,
    };
    expect(seen.get('05:00')!.carlos).toEqual(AT_HOME); // dormindo
    expect(seen.get('06:30')!.carlos).toEqual(AT_HOME); // acordou, café em casa
    expect(seen.get('06:45')!.carlos).toEqual(toStand); // saiu de carro
    expect(seen.get('07:00')!.carlos).toEqual(AT_STAND); // chegou no tick seguinte ao ETA
    expect(seen.get('10:00')!.carlos).toEqual(AT_STAND); // trabalhando
    expect(seen.get('12:30')!.carlos).toEqual(AT_STAND); // almoço perto do ponto
    expect(seen.get('17:30')!.carlos).toEqual(toHome);
    expect(seen.get('17:45')!.carlos).toEqual(AT_HOME);
    expect(seen.get('23:45')!.carlos).toEqual(AT_HOME); // dormindo

    // O carro está sempre onde o Carlos está (ele sempre dirige o próprio carro).
    for (const [hhmm, s] of seen) expect(s.car, hhmm).toEqual(s.carlos);

    // Histórico encadeado: cada mudança parte de onde a anterior terminou (nunca dois lugares).
    const history = await getPositionHistory(db.pool, CARLOS);
    for (let i = 1; i < history.length; i++) expect(history[i]!.from_position).toEqual(history[i - 1]!.to_position);
    // Partidas pelo tick médio; chegadas pelo tick rápido logo depois do ETA (≈ 3 min de carro).
    const routineMoves = history.filter((h) => h.caused_by.startsWith('tick:'));
    expect(routineMoves.map((h) => h.caused_by)).toEqual([
      `tick:medium:${mediumTickNo(day('06:45'))}`,
      `tick:fast:${fastTickNo(day('06:50'))}`,
      `tick:medium:${mediumTickNo(day('17:30'))}`,
      `tick:fast:${fastTickNo(day('17:35'))}`,
    ]);
  });
});

describe('quem a rotina não move', () => {
  it('não sai durante uma tarefa de deslocamento ativa; sai no tick seguinte ao fim dela', async () => {
    const db = await world(day('06:30'));
    const task = randomUUID();
    await db.pool.query(
      `INSERT INTO tasks (id, type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
       VALUES ($1, 'PICKUP_PLAYER', true, $2, 'in_progress', 'test:tarefa', '2026-12-04T00:00:00Z')`,
      [task, CARLOS],
    );
    const eng = await engineOn(db);
    await eng.runDue();
    for (let i = 0; i < 4; i++) await eng.step(); // até 07:30
    expect(await carlosPos(db)).toEqual(AT_HOME);

    await db.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now() WHERE id = $1`, [task]);
    await eng.step(); // 07:45
    expect((await carlosPos(db))?.kind).toBe('in_transit');
  });

  it('não mexe em quem está materializado na ponte', async () => {
    const db = await world(day('06:30'));
    const entityEvent = (state: string) =>
      db.pool.query(
        `INSERT INTO world_events (id, type, payload, occurred_at)
         VALUES ($1, 'npc.entity.state', $2::jsonb, now())`,
        [randomUUID(), JSON.stringify({ citizen_id: CARLOS, task_id: randomUUID(), state, coords: { x: 0, y: 0, z: 0 }, heading: 0 })],
      );
    await entityEvent('materialized');
    const eng = await engineOn(db);
    await eng.runDue();
    await eng.step();
    await eng.step(); // 07:00
    expect(await carlosPos(db)).toEqual(AT_HOME);
    await entityEvent('dematerialized');
    await eng.step(); // 07:15
    expect((await carlosPos(db))?.kind).toBe('in_transit');
  });
});

describe('reinício do motor no meio do caminho', () => {
  it('a chegada acontece no primeiro tick depois do ETA, uma vez só', async () => {
    const db = await world(day('06:30'));
    // Sem carro: vai a pé (≈ 24 min), então o trajeto atravessa um tick.
    await db.pool.query(`UPDATE vehicles SET state = 'destroyed' WHERE id = $1`, [CAR]);
    const first = await engineOn(db);
    await first.runDue(); // 06:30
    await first.step(); // 06:45: parte a pé
    await first.step(); // 07:00: ainda a caminho
    const walking = await carlosPos(db);
    expect(walking).toMatchObject({ kind: 'in_transit', from: HOME, to: STAND });
    expect(walking).not.toHaveProperty('vehicle_id');
    const eta = Date.parse((walking as Extract<LogicalPosition, { kind: 'in_transit' }>).eta_virtual);
    expect(eta).toBe(day('06:45').getTime() + travelSeconds(homeXyz, standXyz, 'walk') * 1000);
    expect(eta).toBeGreaterThan(day('07:00').getTime());

    // "Reinício": relógio e agendador novos retomando do banco.
    const second = await engineOn(db);
    expect(await second.runDue()).toEqual([]); // nada novo: o relógio retoma em 07:00
    expect(await carlosPos(db)).toEqual(walking);
    await second.step(); // 07:15 > ETA
    expect(await carlosPos(db)).toEqual(AT_STAND);
    await second.step(); // 07:30
    const arrivals = (await getPositionHistory(db.pool, CARLOS)).filter(
      (h) => (h.to_position as { kind?: string }).kind === 'at_place' && h.caused_by.startsWith('tick:'),
    );
    expect(arrivals.map((h) => h.caused_by)).toEqual([`tick:fast:${fastTickNo(day('07:10'))}`]);
  });
});

describe('idempotência e isolamento de erro', () => {
  function ctxFor(client: TickContext['client'], at: Date, log: TickContext['log'] = logger): TickContext {
    const tickNo = mediumTickNo(at);
    return {
      client,
      kind: 'medium',
      tickNo,
      virtualTime: at,
      causedBy: `tick:medium:${tickNo}`,
      enqueueCommand: () => undefined,
      log,
    };
  }

  it('reprocessar o mesmo tick não move de novo', async () => {
    const db = await world(day('06:45'));
    await withTransaction(db.pool, async (client) => {
      const first = await runRoutineTick(ctxFor(client, day('06:45')));
      expect(first.departed).toBe(1);
      const again = await runRoutineTick(ctxFor(client, day('06:45')));
      expect(again).toMatchObject({ departed: 0, arrived: 0, skippedAlreadyProcessed: 1 });
    });
    const moves = (await getPositionHistory(db.pool, CARLOS)).filter((h) => h.caused_by.startsWith('tick:'));
    expect(moves).toHaveLength(1);
  });

  it('erro num cidadão vira alerta e não impede os outros nem derruba o tick', async () => {
    const db = await world(day('06:45'));
    // NPC com agenda apontando para um lugar que não existe.
    const ghostPlace = '30000000-0000-4000-8000-0000000000ee';
    await insertNpc(db.pool, {
      id: '00000000-0000-4000-8000-000000000001',
      first_name: 'Quebrado',
      schedule: { version: 1, entries: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00', activity: 'work', place_id: ghostPlace }] },
      logical_position: AT_HOME,
      position_caused_by: 'test:setup',
      position_updated_at: new Date(),
    });
    const error = vi.fn();
    const log = { info: vi.fn(), warn: vi.fn(), error, debug: vi.fn() };
    const stats = await withTransaction(db.pool, (client) => runRoutineTick(ctxFor(client, day('06:45'), log)));
    expect(stats).toMatchObject({ failed: 1, departed: 1 });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toMatchObject({ alert: 'routine_citizen_failed', citizen_id: '00000000-0000-4000-8000-000000000001' });
    expect((await carlosPos(db))?.kind).toBe('in_transit');
  });
});

describe('moveCitizenTx', () => {
  it('não aceita salto direto (a auditoria depois do COMMIT só existe em moveCitizen)', async () => {
    const db = await world(day('06:45'));
    await expect(
      withTransaction(db.pool, (client) =>
        moveCitizenTx(client, {
          citizenId: CARLOS,
          to: AT_STAND,
          causedBy: 'admin:x',
          directJump: { authorizedBy: 'teste', logger },
        }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await carlosPos(db)).toEqual(AT_HOME);
  });
});

function tickCtx(client: TickContext['client'], at: Date, kind: 'medium' | 'fast' = 'medium'): TickContext {
  const tickNo = kind === 'medium' ? mediumTickNo(at) : fastTickNo(at);
  return { client, kind, tickNo, virtualTime: at, causedBy: `tick:${kind}:${tickNo}`, enqueueCommand: () => undefined, log: logger };
}

describe('corrida com o turno do agente (revisão do #19)', () => {
  it('tarefa criada entre a varredura e o movimento: a rotina confere sob a trava e não move', async () => {
    const db = await world(day('06:45'));
    let scanned = false;
    const guards: RoutineGuards = {
      async withActiveMovementTask(client, ids) {
        const found = await pgRoutineGuards.withActiveMovementTask(client, ids);
        if (!scanned) {
          scanned = true;
          // Outra conexão (o turno do agente) cria a tarefa e dá COMMIT logo depois da varredura.
          await db.pool.query(
            `INSERT INTO tasks (type, is_movement, assignee_citizen_id, status, caused_by, deadline_virtual)
             VALUES ('PICKUP_PLAYER', true, $1, 'en_route', 'test:corrida', '2026-12-04T00:00:00Z')`,
            [CARLOS],
          );
        }
        return found;
      },
      materialized: (client, ids) => pgRoutineGuards.materialized(client, ids),
    };
    const stats = await withTransaction(db.pool, (c) => runRoutineTick(tickCtx(c, day('06:45')), { guards }));
    expect(stats).toMatchObject({ departed: 0, skippedBusy: 1 });
    expect(await carlosPos(db)).toEqual(AT_HOME);
  });
});

describe('chegada no ETA pelo tick rápido', () => {
  it('fecha a chegada da rotina logo depois do ETA, uma vez, e não mexe em trajeto de tarefa', async () => {
    const db = await world(day('06:45'));
    await withTransaction(db.pool, (c) => runRoutineTick(tickCtx(c, day('06:45'))));
    const trip = (await carlosPos(db)) as Extract<LogicalPosition, { kind: 'in_transit' }>;
    expect(trip.kind).toBe('in_transit');
    // Antes do ETA: nada.
    expect(await withTransaction(db.pool, (c) => runRoutineArrivals(tickCtx(c, day('06:46'), 'fast')))).toBe(0);
    // O agendador mantém o relógio persistido junto do instante do tick (checkpoint).
    await db.pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [day('06:50')]);
    expect(await withTransaction(db.pool, (c) => runRoutineArrivals(tickCtx(c, day('06:50'), 'fast')))).toBe(1);
    expect(await carlosPos(db)).toEqual(AT_STAND);
    expect(await withTransaction(db.pool, (c) => runRoutineArrivals(tickCtx(c, day('06:55'), 'fast')))).toBe(0);
  });
});

describe('NPC em trajeto da rotina pode atender (revisão do #19)', () => {
  it('PICKUP aceito com o Carlos a caminho do ponto: parte do ponto interpolado, sem no_logical_position', async () => {
    const db = await world(day('06:45'));
    await withTransaction(db.pool, (c) => runRoutineTick(tickCtx(c, day('06:45'))));
    expect((await carlosPos(db))?.kind).toBe('in_transit');
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Joana', 'ABC123', '4155550000') RETURNING id`,
    );
    const player = rows[0]!.id;
    // Relógio do mundo 1 min depois da partida.
    await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [day('06:46')]);
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: () => 0 });
    const engine = new TaskEngine({ clock, logger });
    const pickup = {
      kind: 'place' as const,
      place_id: SEED_IDS.places.cityHall,
      code: 'city_hall',
      label: 'Prefeitura',
      coords: { x: -265.0, y: -963.6, z: 31.2 },
      heading: 0,
    };
    const [task] = await withTransaction(db.pool, (client) =>
      engine.insertPlan(client, {
        npc_citizen_id: CARLOS,
        requester_citizen_id: player,
        requester_label: 'chefe',
        decision_id: null,
        caused_by: `event:${randomUUID()}`,
        transition_caused_by: `decision:${randomUUID()}`,
        plan: [
          {
            seq: 0,
            intent_index: 0,
            type: 'PICKUP_PLAYER',
            is_movement: true,
            initial_status: 'accepted',
            start_condition: null,
            params: { pickup, requester_citizen_id: player },
            eta_minutes: 10,
            deadline_virtual: day('08:00').toISOString(),
          } as PlannedTask,
        ],
      }),
    );
    const t = await db.pool.query('SELECT status, failure_reason FROM tasks WHERE id = $1', [task]);
    expect(t.rows[0]).toEqual({ status: 'en_route', failure_reason: null });
    // #30: longe da Prefeitura, o PICKUP interrompe o trajeto da rotina no ponto interpolado e
    // parte dali em viagem abstrata (npc.materialize só no raio do jogador).
    const hist = await getPositionHistory(db.pool, CARLOS);
    const interrupt = hist.at(-2)!;
    expect(interrupt).toMatchObject({ caused_by: `task:${task}`, to_position: { kind: 'coords' } });
    expect(hist.at(-1)).toMatchObject({ caused_by: `task:${task}`, to_position: { kind: 'in_transit', to: SEED_IDS.places.cityHall } });
    const p = interrupt.to_position as { x: number; y: number; z: number };
    // No segmento casa → ponto, já fora de casa (interpolado), não em (0,0,0).
    const total = distanceM(homeXyz, standXyz);
    expect(distanceM(homeXyz, p) + distanceM(p, standXyz)).toBeCloseTo(total, 0);
    expect(distanceM(homeXyz, p)).toBeGreaterThan(10);
  });
});
