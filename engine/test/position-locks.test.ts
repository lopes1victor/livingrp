// Ordem de travas com movimentos de posição (re-revisão do #39): rotina (chegadas, vários
// cidadãos por transação em ordem de id) + TaskEngine (sinais por cidadão) + advanceTravel
// (vários cidadãos por transação) concorrentes. Mover NÃO grava o relógio (ele é o último lock,
// no COMMIT): 0 deadlocks.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, type TickContext } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { createPool, withTransaction, type Pool } from '../src/db.js';
import { runRoutineArrivals } from '../src/domain/routine/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let wide: Pool;

async function deadlocks(): Promise<number> {
  await db.pool.query('SELECT pg_stat_clear_snapshot()');
  const { rows } = await db.pool.query<{ d: string }>('SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()');
  return Number(rows[0]!.d);
}

beforeAll(async () => {
  db = await createTestDatabase('position_locks');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  wide = createPool(db.url, 12);
});

afterAll(async () => {
  await wide?.end();
  await db?.drop();
});

describe('ordem de travas com movimentos', () => {
  it('rotina + TaskEngine + advanceTravel concorrentes: 0 deadlocks e nenhuma falha', async () => {
    const clock = await VirtualClock.resume(wide, { scale: 1 });
    const engine = new TaskEngine({ clock, logger });
    const notifier = new PgCommandNotifier(wide, logger);
    const events = new EventHandlerRegistry();
    engine.register({ events, outbox: new CommandOutbox({ pool: wide, notifier, logger }), ticks: new TickRegistry() });
    const { rows: pr } = await db.pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'J', 'LOCKP1', '4155000099') RETURNING id`,
    );
    const player = pr[0]!.id;
    const vt = clock.now();

    // 8 NPCs: metade em trajeto da rotina com ETA vencido; metade com PICKUP em viagem abstrata.
    const npcs: string[] = [];
    const tasks: string[] = [];
    for (let i = 0; i < 8; i++) {
      const id = randomUUID();
      npcs.push(id);
      await db.pool.query(
        `INSERT INTO citizens (id, kind, first_name, status, logical_position, position_caused_by, position_updated_at, phone_number)
         VALUES ($1, 'npc', 'N', 'alive', $2, 'seed:t', clock_timestamp(), $3)`,
        [id, JSON.stringify({ kind: 'at_place', place_id: SEED_IDS.places.ramosHome }), `5550${String(900000 + i)}`],
      );
      await db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [
        id,
        randomBytes(3).toString('hex').toUpperCase(),
      ]);
      if (i % 2 === 0) {
        await withTransaction(db.pool, async (c) => {
          await c.query(`SELECT lw_set_cause('position_cause', 'tick:medium:1')`);
          await c.query('UPDATE citizens SET logical_position = $2 WHERE id = $1', [
            id,
            JSON.stringify({
              kind: 'in_transit',
              from: SEED_IDS.places.ramosHome,
              to: SEED_IDS.places.taxiStand,
              departed_at_virtual: new Date(vt.getTime() - 3_600_000).toISOString(),
              eta_virtual: new Date(vt.getTime() - 60_000).toISOString(),
            }),
          ]);
        });
      } else {
        const [t] = await withTransaction(db.pool, (c) =>
          engine.insertPlan(c, {
            npc_citizen_id: id,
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
                params: {
                  pickup: { kind: 'place', place_id: SEED_IDS.places.cityHall, code: 'city_hall', label: 'Prefeitura', coords: { x: -265, y: -963.6, z: 31.2 }, heading: 0 },
                  requester_citizen_id: player,
                },
                eta_minutes: 10,
                deadline_virtual: new Date(vt.getTime() + 7_200_000).toISOString(),
              } as never,
            ],
          }),
        );
        tasks.push(t!);
      }
    }

    const before = await deadlocks();
    const errors: unknown[] = [];
    const deadline = Date.now() + 2500;
    const loop = async (fn: () => Promise<unknown>) => {
      while (Date.now() < deadline) {
        try {
          await fn();
        } catch (err) {
          errors.push(err);
        }
      }
    };
    const tickCtx = (client: TickContext['client']): TickContext => ({
      client,
      kind: 'fast',
      tickNo: 1n,
      virtualTime: clock.now(),
      causedBy: `tick:fast:${randomUUID()}`,
      enqueueCommand: () => undefined,
      log: logger,
    });
    await Promise.all([
      loop(() => withTransaction(wide, (c) => runRoutineArrivals(tickCtx(c)))),
      loop(() => withTransaction(wide, (c) => engine.advanceTravel(c, clock.now(), `tick:fast:${randomUUID()}`))),
      loop(async () => {
        // sinais da ponte para os NPCs com tarefa (cada um trava o cidadão)
        const i = Math.floor(Math.random() * tasks.length);
        await ingestEvents({ pool: wide, registry: events, logger, clock }, [
          {
            id: randomUUID(),
            type: 'npc.entity.state',
            occurred_at: new Date().toISOString(),
            payload: { citizen_id: npcs[i * 2 + 1], task_id: tasks[i], state: 'stuck', detail: 'recover:1', coords: { x: 0, y: 0, z: 0 }, heading: 0 },
          },
        ]);
      }),
      loop(() => withTransaction(wide, async (c) => { await clock.checkpoint(c); })),
    ]);
    await notifier.close();
    await new Promise((r) => setTimeout(r, 1200));
    expect(errors).toEqual([]);
    expect((await deadlocks()) - before).toBe(0);
  });

  it('mover não trava o relógio no meio da transação (rotina e advanceTravel): outra conexão o trava com NOWAIT', async () => {
    const clock = await VirtualClock.resume(wide, { scale: 1 });
    const engine = new TaskEngine({ clock, logger });
    const vt = clock.now();
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO citizens (id, kind, first_name, status, logical_position, position_caused_by, position_updated_at)
       VALUES ($1, 'npc', 'R', 'alive', $2, 'seed:t', clock_timestamp())`,
      [id, JSON.stringify({ kind: 'at_place', place_id: SEED_IDS.places.ramosHome })],
    );
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'tick:medium:2')`);
      await c.query('UPDATE citizens SET logical_position = $2 WHERE id = $1', [
        id,
        JSON.stringify({
          kind: 'in_transit',
          from: SEED_IDS.places.ramosHome,
          to: SEED_IDS.places.taxiStand,
          departed_at_virtual: new Date(vt.getTime() - 3_600_000).toISOString(),
          eta_virtual: new Date(vt.getTime() - 60_000).toISOString(),
        }),
      ]);
    });
    const tx = await wide.connect();
    const other = await wide.connect();
    try {
      await tx.query('BEGIN');
      const ctx: TickContext = {
        client: tx,
        kind: 'fast',
        tickNo: 1n,
        virtualTime: clock.now(),
        causedBy: 'tick:fast:nowait',
        enqueueCommand: () => undefined,
        log: logger,
      };
      expect(await runRoutineArrivals(ctx)).toBeGreaterThanOrEqual(1); // moveu (chegada) na transação aberta
      await engine.advanceTravel(tx, clock.now(), 'tick:fast:nowait');
      // o relógio continua livre: o avanço fica para o COMMIT (triggers adiados da 0006)
      await other.query('BEGIN');
      await expect(other.query('SELECT 1 FROM world_clock WHERE id FOR UPDATE NOWAIT')).resolves.toBeDefined();
      await other.query('ROLLBACK');
      await tx.query('COMMIT');
    } finally {
      tx.release();
      other.release();
    }
  });
});
