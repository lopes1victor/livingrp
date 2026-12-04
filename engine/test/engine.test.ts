import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { runMigrations } from '../src/migrate.js';
import { startEngine, type Engine } from '../src/runtime.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { BASE_REDIS_URL } from './helpers/redis.js';

const logger = pino({ level: 'silent' });
const TOKEN = 'token-de-teste-com-mais-de-32-caracteres-0123456789';
// Porta 1 em loopback: nada escuta ali → Redis "fora do ar".
const DEAD_REDIS = 'redis://127.0.0.1:1/0';

function configFor(db: TestDatabase, redisUrl: string, extra: Record<string, string> = {}) {
  return loadConfig({
    ...extra,
    LW_DATABASE_URL: db.url,
    LW_REDIS_URL: redisUrl,
    LW_BRIDGE_TOKEN: TOKEN,
    LW_TIME_SCALE: '100', // 1 s real = 100 s virtuais
    LW_TICK_FAST_S: '10', // um tick rápido a cada 100 ms reais
    LW_CLOCK_CHECKPOINT_MS: '100',
  });
}

async function fastTicks(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query(`SELECT last_tick_no FROM world_ticks WHERE kind = 'fast'`);
  return rows[0]?.last_tick_no === null ? -1 : Number(rows[0]?.last_tick_no ?? -1);
}

let worldA: TestDatabase;
let worldB: TestDatabase;
const engines: Engine[] = [];

beforeAll(async () => {
  worldA = await createTestDatabase('engine_a');
  worldB = await createTestDatabase('engine_b');
  await runMigrations(worldA.pool);
  await runMigrations(worldB.pool);
});

afterAll(async () => {
  for (const e of engines) await e.stop().catch(() => undefined);
  await worldA?.drop();
  await worldB?.drop();
});

describe('motor completo (startEngine)', () => {
  it('world_ticks já vem semeado pela migração', async () => {
    const { rows } = await worldA.pool.query('SELECT kind FROM world_ticks ORDER BY kind');
    expect(rows.map((r) => r.kind)).toEqual(['demographic', 'fast', 'medium', 'slow']);
  });

  it('sobe e mantém relógio e ticks com o Redis fora do ar', async () => {
    const engine = await startEngine(configFor(worldA, DEAD_REDIS), logger, { listen: false });
    engines.push(engine);
    const before = (await worldA.pool.query('SELECT virtual_time FROM world_clock')).rows[0].virtual_time.getTime();
    await expect.poll(() => fastTicks(worldA), { timeout: 5000 }).toBeGreaterThan(0);
    const t1 = await fastTicks(worldA);
    await expect.poll(() => fastTicks(worldA), { timeout: 5000 }).toBeGreaterThan(t1 + 2);
    const res = await engine.app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(Date.parse(res.json().virtual_time)).toBeGreaterThan(before);
    expect(engine.redis.status).not.toBe('ready');
    await engine.stop();
  });

  it('dois mundos (bancos diferentes) no mesmo Redis e no mesmo servidor Postgres rodam ticks ao mesmo tempo', async () => {
    const a = await startEngine(configFor(worldA, BASE_REDIS_URL), logger, { listen: false });
    const b = await startEngine(configFor(worldB, BASE_REDIS_URL), logger, { listen: false });
    engines.push(a, b);
    const a0 = await fastTicks(worldA);
    const b0 = await fastTicks(worldB);
    await expect.poll(() => fastTicks(worldA), { timeout: 5000 }).toBeGreaterThan(a0 + 2);
    await expect.poll(() => fastTicks(worldB), { timeout: 5000 }).toBeGreaterThan(b0 + 2);
    // relógio de cada mundo persistido de forma independente
    const vb = (await worldB.pool.query('SELECT virtual_time FROM world_clock')).rows[0].virtual_time.getTime();
    await expect
      .poll(async () => (await worldB.pool.query('SELECT virtual_time FROM world_clock')).rows[0].virtual_time.getTime(), {
        timeout: 5000,
      })
      .toBeGreaterThan(vb);
    await a.stop();
    await b.stop();
  });

  it('governo ligado com a ponte na v0.4: registra o painel e grava gov.panel_unsupported uma vez por boot (GOV-12)', async () => {
    const engine = await startEngine(
      configFor(worldB, DEAD_REDIS, { LW_GOV_ENABLED: 'true', LW_BRIDGE_CONTRACT_VERSION: '0.4' }),
      logger,
      { listen: false },
    );
    engines.push(engine);
    expect(engine.eventRegistry.handlersFor('gov.action').map((h) => h.name)).toEqual(['log', 'government.panel']);
    // O painel não roda no replay (responde ao jogador e grava auditoria em hora real).
    expect(engine.eventRegistry.handlersFor('gov.action', 'replay')).toEqual([]);
    const alerts = await worldB.pool.query(`SELECT severity, detail FROM system_alerts WHERE kind = 'gov.panel_unsupported'`);
    expect(alerts.rows).toEqual([{ severity: 'warning', detail: { contract_version: '0.4', required: '0.5' } }]);
    await engine.stop();
  });

  it('governo desligado (padrão): o gov.action fica só com o handler log, sem painel e sem alerta', async () => {
    const world = await createTestDatabase('engine_gov_off');
    try {
      await runMigrations(world.pool);
      const engine = await startEngine(configFor(world, DEAD_REDIS, { LW_GOV_ENABLED: 'false', LW_BRIDGE_CONTRACT_VERSION: '0.5' }), logger, {
        listen: false,
      });
      engines.push(engine);
      expect(engine.eventRegistry.handlersFor('gov.action').map((h) => h.name)).toEqual(['log']);
      const alerts = await world.pool.query(`SELECT 1 FROM system_alerts WHERE kind = 'gov.panel_unsupported'`);
      expect(alerts.rows).toEqual([]);
      await engine.stop();
    } finally {
      await world.drop();
    }
  });
});
