import { defineConfig } from 'vitest/config';

/**
 * Cada arquivo cria e destrói os próprios bancos no MESMO Postgres do docker-compose, e várias
 * suítes (de devs diferentes) podem rodar ao mesmo tempo nele. Para não estourar prazo por
 * disputa de CPU/disco do Postgres, a suíte roda em duas fases:
 *
 *  1. "rapidos" e "migracoes" (juntas): o grosso da suíte, em paralelo. "migracoes" são os
 *     arquivos que aplicam/reaplicam migrações dentro do teste: prazo maior.
 *  2. "mundo", DEPOIS da fase 1: testes de MUNDO INTEIRO (população de 1.000 por teste, motor
 *     completo em HTTP, CLIs como processo filho, cópias de banco do replay), com no máximo
 *     3 arquivos ao mesmo tempo e prazos proporcionais ao trabalho.
 *
 * LW_TEST_HEAVY: `on` (padrão: tudo), `off` (só a fase 1, para o ciclo rápido de
 * desenvolvimento) ou `only` (só a fase 2).
 * LW_TEST_MAX_WORKERS: workers da fase 1 (padrão 4).
 */
const HEAVY = [
  'test/promotion.test.ts',
  'test/population.test.ts',
  'test/population-flows.test.ts', // #45
  'test/cli-smoke.test.ts',
  'test/observability.test.ts',
  'test/e2e/**/*.test.ts',
];
const MIGRATIONS_HEAVY = [
  'test/migrate.test.ts',
  'test/migration-0010.test.ts',
  'test/memory-migration.test.ts',
  'test/position-cause.test.ts',
  'test/clock.test.ts',
  'test/routine.test.ts',
];

const mode = process.env.LW_TEST_HEAVY ?? 'on';
if (!['on', 'off', 'only'].includes(mode)) throw new Error(`LW_TEST_HEAVY inválido: ${mode} (use on, off ou only)`);
const maxWorkers = Number(process.env.LW_TEST_MAX_WORKERS ?? 4);

const rapidos = {
  extends: true,
  test: { name: 'rapidos', include: ['test/**/*.test.ts'], exclude: [...HEAVY, ...MIGRATIONS_HEAVY], sequence: { groupOrder: 0 } },
};
const migracoes = {
  extends: true,
  test: { name: 'migracoes', include: MIGRATIONS_HEAVY, testTimeout: 90_000, hookTimeout: 120_000, sequence: { groupOrder: 0 } },
};
const mundo = {
  extends: true,
  test: {
    name: 'mundo',
    include: HEAVY,
    // Cada teste monta um mundo ou sobe o motor inteiro; o afterAll apaga dezenas de bancos.
    testTimeout: 180_000,
    hookTimeout: 300_000,
    maxWorkers: 3,
    sequence: { groupOrder: 1 },
  },
};

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    maxWorkers,
    globalSetup: ['test/helpers/global-setup.ts'],
    projects: mode === 'off' ? [rapidos, migracoes] : mode === 'only' ? [mundo] : [rapidos, migracoes, mundo],
  },
});
