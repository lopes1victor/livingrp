/**
 * Grupos da suíte (usados pelo vitest.config.ts e conferidos por test/suite-config.test.ts).
 *
 * HEAVY: testes de MUNDO INTEIRO, fase 2 ("mundo"). MIGRATIONS_HEAVY: arquivos que aplicam ou
 * reaplicam migrações dentro do teste, fase 1 com prazo maior ("migracoes").
 */
export const HEAVY = [
  'test/promotion.test.ts',
  'test/population.test.ts',
  'test/population-flows.test.ts',
  'test/cli-smoke.test.ts',
  'test/economy-calibration.test.ts',
  'test/observability.test.ts',
  'test/activity-perf.test.ts',
  'test/relations-sim.test.ts',
  'test/relations-perf.test.ts',
  'test/e2e/**/*.test.ts',
];

export const MIGRATIONS_HEAVY = [
  'test/migrate.test.ts',
  'test/migration-0010.test.ts',
  'test/memory-migration.test.ts',
  'test/position-cause.test.ts',
  'test/clock.test.ts',
  'test/routine.test.ts',
];

/** Prazos dos projetos. Um `vi.setConfig` no arquivo SOBREPÕE estes (ver suite-config.test.ts). */
export const TIMEOUTS = {
  rapidos: { testTimeout: 30_000, hookTimeout: 60_000 },
  migracoes: { testTimeout: 90_000, hookTimeout: 120_000 },
  mundo: { testTimeout: 180_000, hookTimeout: 300_000 },
} as const;

/** LW_TEST_MAX_WORKERS validado: inteiro de 1 a 32 (padrão 4). */
export function parseMaxWorkers(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 4;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 32) {
    throw new Error(`LW_TEST_MAX_WORKERS inválido: ${raw} (use um inteiro de 1 a 32)`);
  }
  return n;
}

/** LW_TEST_HEAVY validado: on (padrão), off ou only. */
export function parseHeavyMode(raw: string | undefined): 'on' | 'off' | 'only' {
  const mode = raw === undefined || raw === '' ? 'on' : raw;
  if (mode !== 'on' && mode !== 'off' && mode !== 'only') {
    throw new Error(`LW_TEST_HEAVY inválido: ${raw} (use on, off ou only)`);
  }
  return mode;
}

/**
 * LW_TEST_EXCLUDE validado: globs de `test/` separados por vírgula, tirados de TODOS os projetos
 * (o `--exclude` da CLI não chega aos projetos). Uso: deixar de fora do CI os testes que medem
 * tempo de parede (ex.: `test/activity-perf.test.ts`), cujo resultado depende da máquina.
 */
export function parseExcludes(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const globs = raw.split(',').map((g) => g.trim());
  for (const g of globs) {
    if (!g.startsWith('test/') || g.includes('..')) {
      throw new Error(`LW_TEST_EXCLUDE inválido: ${raw} (use globs de test/ separados por vírgula)`);
    }
  }
  return globs;
}
