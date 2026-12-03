// Calibração da economia (F4-01) e fumaça "ligar no servidor": seed padrão, 8 semanas virtuais e
// o motor completo com LW_ECON_ENABLED/LW_GOV_ENABLED. Arquivo pesado (fase "mundo").
import { pino } from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { economyOptionsFromConfig, govOptionsFromConfig } from '../src/domain/economy/from-config.js';
import { simulateEconomy } from '../src/domain/economy/simulate.js';
import { nextWeek, weekOf } from '../src/domain/economy/weeks.js';
import { getGlobalSum } from '../src/domain/ledger/index.js';
import { runMigrations } from '../src/migrate.js';
import { startEngine } from '../src/runtime.js';
import { seedWorld } from '../src/seed/world.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const TOKEN = 'token-de-teste-com-mais-de-32-caracteres-0123456789';
const ADMIN = 'admin-token-de-teste-com-mais-de-32-caracteres-ABCDEF';
const logger = pino({ level: 'silent' });
const dbs: TestDatabase[] = [];

afterAll(async () => {
  for (const d of dbs) await d.drop().catch(() => undefined);
});

/** A configuração do servidor com a economia (e o governo) ligados e os padrões calibrados. */
function serverConfig(url: string, gov: boolean, extra: Record<string, string> = {}) {
  return loadConfig({
    LW_DATABASE_URL: url,
    LW_REDIS_URL: 'redis://127.0.0.1:1/0',
    LW_BRIDGE_TOKEN: TOKEN,
    LW_ADMIN_TOKEN: ADMIN,
    LW_ECON_ENABLED: 'true',
    LW_GOV_ENABLED: gov ? 'true' : 'false',
    ...extra,
  });
}

async function seeded(name: string, gov: boolean): Promise<TestDatabase> {
  const db = await createTestDatabase(name);
  dbs.push(db);
  await runMigrations(db.pool);
  await seedWorld(db.pool, { gov });
  return db;
}

describe('calibração: 8 semanas virtuais com o seed padrão (F4-01)', () => {
  for (const gov of [false, true]) {
    it(`${gov ? 'com' : 'sem'} o governo: a maioria sem dívida, alguma desigualdade, E1–E5${gov ? ' e E6' : ''} ok toda semana, sem alertas`, async () => {
      const db = await seeded(gov ? 'econcal_gov' : 'econcal', gov);
      const config = serverConfig(db.url, gov);
      const report = await simulateEconomy(db.pool, economyOptionsFromConfig(config), { weeks: 8, gov: gov ? govOptionsFromConfig(config) : null });
      expect(report.weeks).toHaveLength(8);
      for (const w of report.weeks) {
        // Limites folgados: o seed não é determinístico (BACKLOG), e o teste não deve quebrar por isso.
        expect(w.units).toBeGreaterThan(30);
        expect(w.check).toMatchObject({ ok: true, in_band: true });
        expect(w.alerts).toEqual([]);
        // Meta do guardião: a maioria dos domicílios não fica endividada (folga: menos de 30%).
        expect(w.in_debt_share).toBeLessThan(0.3);
        // Renda mínima em uso (desempregados, aposentados, o recorte sem corridas).
        expect(w.min_income_units).toBeGreaterThan(0);
        if (gov) expect(w.treasury_check).toEqual({ ok: true });
      }
      const last = report.weeks.at(-1)!;
      // Alguma desigualdade: o saldo do domicílio do p90 é bem maior que o do p50, e o Gini sobe
      // com a poupança de quem ganha mais (sem explodir em 8 semanas).
      expect(last.balance.p90).toBeGreaterThan(1.5 * last.balance.p50);
      expect(last.balance.gini).toBeGreaterThan(0.15);
      expect(last.balance.gini).toBeLessThan(0.9);
      expect(report.ok).toBe(true);
      expect(await getGlobalSum(db.pool)).toBe(0);
    });
  }
});

describe('fumaça "ligar no servidor": motor com LW_ECON_ENABLED e LW_GOV_ENABLED', () => {
  it('o motor sobe, a passada fecha a semana e /v1/admin/metrics mostra a economia sem erro', async () => {
    const db = await seeded('econsmoke', true);
    // O mundo foi semeado agora; a primeira semana inteira dos domicílios termina daqui a até duas
    // semanas virtuais. Adianta o relógio até o fim dela, como se o servidor tivesse ficado no ar.
    const t0 = (await db.pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
    const first = nextWeek(weekOf(t0));
    await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [new Date(first.end.getTime() + 60_000)]);
    const engine = await startEngine(serverConfig(db.url, true, { LW_ECON_PASS_INTERVAL_MS: '200' }), logger, { listen: false });
    try {
      // Espera a passada da economia fechar a semana, a conferência dela e a E6 do tesouro.
      const deadline = Date.now() + 120_000;
      for (;;) {
        const r = await db.pool.query<{ econ: number; gov: number }>(
          `SELECT (SELECT count(*)::int FROM economy_checks WHERE period = $1) AS econ,
                  (SELECT count(*)::int FROM gov_treasury_checks WHERE week = $1) AS gov`,
          [first.period],
        );
        if (r.rows[0]!.econ > 0 && r.rows[0]!.gov > 0) break;
        if (Date.now() > deadline) throw new Error(`a passada não fechou ${first.period} em 120 s`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const res = await engine.app.inject({ method: 'GET', url: '/v1/admin/metrics', headers: { authorization: `Bearer ${ADMIN}` } });
      expect(res.statusCode).toBe(200);
      const eco = res.json().economy;
      expect(eco.last_week).toMatchObject({ period: first.period });
      expect(eco.last_week.units_closed).toBeGreaterThan(40);
      expect(eco.last_week.min_income.units).toBeGreaterThan(0);
      expect(eco.last_week.world_flows_cents.wage).toBeGreaterThan(0);
      expect(eco.last_week.household_balance_cents.p90).toBeGreaterThan(0);
      expect(eco.checks[0]).toMatchObject({ period: first.period, ok: true, in_band: true });
      expect(eco.alerts_open).toEqual({});
      expect(eco.treasury).toMatchObject({ last_week: first.period, e6_ok: true });
      // Só números agregados: nenhum id de pessoa ou domicílio na seção.
      expect(JSON.stringify(eco)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    } finally {
      await engine.stop();
    }
  });
});
