import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { loadConfig, type Config } from '../../src/config.js';
import { runMigrations } from '../../src/migrate.js';
import { startEngine, type Engine } from '../../src/runtime.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';

/**
 * Mundo de teste ponta a ponta: banco descartável + motor completo (startEngine) escutando
 * em HTTP de verdade numa porta livre de 127.0.0.1. O motor pode ser parado e religado na
 * MESMA porta (reinício no meio de um comando), com o mesmo banco.
 */
export const E2E_TOKEN = 'e2e-token-com-mais-de-32-caracteres-ABCdef0123456789';

/** Redis inexistente: o motor sobe e funciona sem ele (fora do caminho crítico). */
const NO_REDIS = 'redis://127.0.0.1:1/0';

export interface WorldOptions {
  /** Variáveis extras do motor (ex.: LW_COMMAND_EXEC_TIMEOUTS). */
  env?: Record<string, string>;
  /** Intervalo da varredura de prazos de comandos (ms). Padrão 100. */
  expiryIntervalMs?: number;
}

export interface TestWorld {
  db: TestDatabase;
  /** Motor atual (troca a cada restartEngine). */
  engine: Engine;
  baseUrl: string;
  config: Config;
  /** Para o motor (como uma queda) e sobe outro no mesmo banco e na mesma porta. */
  restartEngine(opts?: { downMs?: number }): Promise<void>;
  /** Só para o motor (fica fora até startAgain). */
  stopEngine(): Promise<void>;
  startAgain(): Promise<void>;
  close(): Promise<void>;
}

const logger = pino({ level: process.env.LW_E2E_LOG ?? 'silent' });

export async function createWorld(name: string, opts: WorldOptions = {}): Promise<TestWorld> {
  const db = await createTestDatabase(`e2e_${name}`);
  await runMigrations(db.pool);
  const config = loadConfig({
    LW_DATABASE_URL: db.url,
    LW_REDIS_URL: NO_REDIS,
    LW_BRIDGE_TOKEN: E2E_TOKEN,
    LW_COMMAND_GRACE_S: '0',
    LW_CLOCK_CHECKPOINT_MS: '200',
    ...opts.env,
  });
  const expiryIntervalMs = opts.expiryIntervalMs ?? 100;

  let port = 0;
  let running: Engine | null = null;

  async function boot(): Promise<Engine> {
    const engine = await startEngine(config, logger, { listen: false, expiryIntervalMs });
    // Primeira subida: porta livre escolhida pelo SO; reinícios reutilizam a mesma porta.
    await engine.app.listen({ host: '127.0.0.1', port });
    port = (engine.app.server.address() as AddressInfo).port;
    running = engine;
    return engine;
  }

  await boot();
  const world: TestWorld = {
    db,
    get engine() {
      if (!running) throw new Error('motor parado');
      return running;
    },
    get baseUrl() {
      return `http://127.0.0.1:${port}`;
    },
    config,
    async stopEngine() {
      const e = running;
      running = null;
      if (!e) return;
      // Queda do motor: além do stop normal (checkpoint, LISTEN, pool), derruba TODAS as
      // conexões HTTP — inclusive keep-alive de long-polls abortados pelo cliente, que senão
      // seguram o app.close() (como numa queda real, nenhum socket sobrevive).
      const stopping = e.stop();
      const kill = setInterval(() => e.app.server.closeAllConnections(), 200);
      try {
        await stopping;
      } finally {
        clearInterval(kill);
      }
    },
    async startAgain() {
      await boot();
    },
    async restartEngine(o = {}) {
      await world.stopEngine();
      if (o.downMs) await new Promise((r) => setTimeout(r, o.downMs));
      await boot();
    },
    async close() {
      await world.stopEngine().catch(() => undefined);
      await db.drop();
    },
  };
  return world;
}
