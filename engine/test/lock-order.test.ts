// Carga: ingestão de eventos (6 emissores) + agendador de ticks, os DOIS enfileirando
// comandos. Ordem de locks única (world_clock → advisory do seq): zero deadlocks.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler } from '../src/clock/scheduler.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { createPool, type Pool } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;
let wide: Pool;

const EMITTERS = 6;
const BATCHES_PER_EMITTER = 20;
const EVENTS_PER_BATCH = 4;

async function deadlocks(): Promise<number> {
  // Estatísticas cumulativas podem atrasar: força a leitura do snapshot atual.
  await db.pool.query('SELECT pg_stat_clear_snapshot()');
  const { rows } = await db.pool.query<{ d: string }>('SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()');
  return Number(rows[0]!.d);
}

beforeAll(async () => {
  db = await createTestDatabase('lock_order');
  await runMigrations(db.pool);
  wide = createPool(db.url, EMITTERS + 6);
});

afterAll(async () => {
  await wide?.end();
  await db?.drop();
});

describe('ordem de locks (world_clock → advisory do seq)', () => {
  it('6 emissores + ticks, todos enfileirando comandos: 0 deadlocks e nenhuma falha', async () => {
    const clock = await VirtualClock.resume(wide, { scale: 600 });
    const registry = new EventHandlerRegistry();
    registry.on('player.position', 'carga', async (event, ctx) => {
      ctx.enqueueCommand({
        type: 'phone.send_message',
        payload: { from_number: '5550100001', to_citizenid: event.payload.citizenid, to_number: '5551234567', text: 'carga' },
        causedBy: `event:${event.id}`,
      });
    });
    const ticks = new TickRegistry();
    let tickCommands = 0;
    ticks.register('fast', 'carga', async (ctx) => {
      ctx.enqueueCommand({
        type: 'phone.send_message',
        payload: { from_number: '5550100001', to_citizenid: 'TICK', to_number: '5551234567', text: `tick ${ctx.tickNo}` },
        causedBy: ctx.causedBy,
      });
      tickCommands++;
    });
    // fast = 10 s virtuais com escala 600 → um tick a cada ~17 ms reais.
    const scheduler = new TickScheduler({
      pool: wide,
      clock,
      registry: ticks,
      logger,
      intervals: { fast: 10, medium: 900, slow: 3600, demographic: 86_400 },
      checkpointMs: 50,
      maxSleepMs: 20,
    });

    const before = await deadlocks();
    scheduler.start();
    const errors: unknown[] = [];
    let accepted = 0;
    const started = performance.now();
    await Promise.all(
      Array.from({ length: EMITTERS }, async (_, e) => {
        for (let b = 0; b < BATCHES_PER_EMITTER; b++) {
          const batch = Array.from({ length: EVENTS_PER_BATCH }, () => ({
            id: randomUUID(),
            type: 'player.position',
            occurred_at: new Date().toISOString(),
            payload: { citizenid: `P${e}`, coords: { x: 1, y: 2, z: 3 }, heading: 0 },
          }));
          try {
            const r = await ingestEvents({ pool: wide, registry, logger, clock }, batch);
            accepted += r.accepted.length;
          } catch (err) {
            errors.push(err);
          }
        }
      }),
    );
    const elapsedS = (performance.now() - started) / 1000;
    await scheduler.stop();

    const total = EMITTERS * BATCHES_PER_EMITTER * EVENTS_PER_BATCH;
    // Dá tempo de as estatísticas do backend chegarem.
    await new Promise((r) => setTimeout(r, 1200));
    const after = await deadlocks();
    const { rows } = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM bridge_commands');
    console.log(
      `[carga] ${total} eventos de ${EMITTERS} emissores em ${elapsedS.toFixed(2)} s = ${(total / elapsedS).toFixed(0)} eventos/s; ` +
        `ticks com comando: ${tickCommands}; comandos: ${rows[0]!.n}; deadlocks: ${after - before}; falhas: ${errors.length}`,
    );
    expect(errors).toEqual([]);
    expect(accepted).toBe(total);
    expect(after - before).toBe(0);
    expect(tickCommands).toBeGreaterThan(10);
    expect(rows[0]!.n).toBe(total + tickCommands);
    // Nada gravado ficou à frente do relógio persistido.
    const ahead = await db.pool.query(
      `SELECT count(*)::int AS n FROM world_events WHERE virtual_time > (SELECT virtual_time FROM world_clock WHERE id)`,
    );
    expect(ahead.rows[0].n).toBe(0);
  });
});
