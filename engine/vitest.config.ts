import { defineConfig } from 'vitest/config';
import { HEAVY, MIGRATIONS_HEAVY, parseExcludes, parseHeavyMode, parseMaxWorkers, TIMEOUTS } from './test/helpers/suite-groups.js';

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
 * Grupos e prazos em test/helpers/suite-groups.ts. ATENÇÃO: um `vi.setConfig` no arquivo
 * SOBREPÕE o prazo do projeto; test/suite-config.test.ts recusa prazo menor que o do grupo.
 *
 * LW_TEST_HEAVY: `on` (padrão: tudo), `off` (só a fase 1, para o ciclo rápido de
 * desenvolvimento) ou `only` (só a fase 2).
 * LW_TEST_MAX_WORKERS: workers da fase 1 (inteiro de 1 a 32, padrão 4).
 * LW_TEST_EXCLUDE: globs de test/ (vírgula) tirados de todos os projetos; o CI tira os de tempo de parede.
 * Bancos de teste órfãos (> 30 min, sem conexão) são apagados no início (test/helpers/global-setup.ts).
 */
const mode = parseHeavyMode(process.env.LW_TEST_HEAVY);
const maxWorkers = parseMaxWorkers(process.env.LW_TEST_MAX_WORKERS);
const excluded = parseExcludes(process.env.LW_TEST_EXCLUDE);

const rapidos = {
  extends: true,
  test: { name: 'rapidos', include: ['test/**/*.test.ts'], exclude: [...HEAVY, ...MIGRATIONS_HEAVY, ...excluded], sequence: { groupOrder: 0 } },
};
const migracoes = {
  extends: true,
  test: { name: 'migracoes', include: MIGRATIONS_HEAVY, exclude: excluded, ...TIMEOUTS.migracoes, sequence: { groupOrder: 0 } },
};
const mundo = {
  extends: true,
  test: { name: 'mundo', include: HEAVY, exclude: excluded, ...TIMEOUTS.mundo, maxWorkers: 3, sequence: { groupOrder: 1 } },
};

export default defineConfig({
  test: {
    environment: 'node',
    ...TIMEOUTS.rapidos,
    maxWorkers,
    globalSetup: ['test/helpers/global-setup.ts'],
    projects: mode === 'off' ? [rapidos, migracoes] : mode === 'only' ? [mundo] : [rapidos, migracoes, mundo],
  },
});
