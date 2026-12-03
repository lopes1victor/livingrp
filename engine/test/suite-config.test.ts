import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HEAVY, MIGRATIONS_HEAVY, parseExcludes, parseHeavyMode, parseMaxWorkers, TIMEOUTS } from './helpers/suite-groups.js';

/** Configuração da suíte (vitest.config.ts): grupos, prazos e variáveis. Revisão do #47. */

const ENGINE = fileURLToPath(new URL('..', import.meta.url));
const files = (patterns: readonly string[]) => patterns.flatMap((p) => globSync(p, { cwd: ENGINE }));

/** Menor testTimeout/hookTimeout de um `vi.setConfig({...})` no arquivo (null se não há). */
function setConfigTimeouts(source: string): { testTimeout: number | null; hookTimeout: number | null } {
  const out = { testTimeout: null as number | null, hookTimeout: null as number | null };
  for (const m of source.matchAll(/vi\.setConfig\(\s*\{([^}]*)\}/g)) {
    for (const key of ['testTimeout', 'hookTimeout'] as const) {
      const v = new RegExp(`${key}\\s*:\\s*([\\d_]+)`).exec(m[1]!);
      if (v) {
        const n = Number(v[1]!.replace(/_/g, ''));
        out[key] = out[key] === null ? n : Math.min(out[key]!, n);
      }
    }
  }
  return out;
}

describe('grupos da suíte', () => {
  it('cada padrão dos grupos pesados acha arquivo (lista sem nome velho)', () => {
    for (const p of [...HEAVY, ...MIGRATIONS_HEAVY]) expect(globSync(p, { cwd: ENGINE }), p).not.toHaveLength(0);
  });

  it('vi.setConfig num arquivo dos grupos não pode baixar o prazo do projeto (ele sobrepõe o do projeto)', () => {
    const groups = [
      { name: 'mundo', files: files(HEAVY), t: TIMEOUTS.mundo },
      { name: 'migracoes', files: files(MIGRATIONS_HEAVY), t: TIMEOUTS.migracoes },
    ];
    for (const g of groups) {
      for (const f of g.files) {
        const got = setConfigTimeouts(readFileSync(`${ENGINE}/${f}`, 'utf8'));
        if (got.testTimeout !== null) expect(got.testTimeout, `${f} (${g.name})`).toBeGreaterThanOrEqual(g.t.testTimeout);
        if (got.hookTimeout !== null) expect(got.hookTimeout, `${f} (${g.name})`).toBeGreaterThanOrEqual(g.t.hookTimeout);
      }
    }
  });
});

describe('variáveis da suíte', () => {
  it('LW_TEST_MAX_WORKERS: inteiro de 1 a 32; padrão 4; resto recusado', () => {
    expect(parseMaxWorkers(undefined)).toBe(4);
    expect(parseMaxWorkers('')).toBe(4);
    expect(parseMaxWorkers('2')).toBe(2);
    for (const bad of ['abc', '0', '-1', '2.5', '33', 'NaN']) expect(() => parseMaxWorkers(bad), bad).toThrow(/LW_TEST_MAX_WORKERS/);
  });

  it('LW_TEST_HEAVY: on (padrão), off ou only; resto recusado', () => {
    expect(parseHeavyMode(undefined)).toBe('on');
    expect(parseHeavyMode('off')).toBe('off');
    expect(parseHeavyMode('only')).toBe('only');
    expect(() => parseHeavyMode('sim')).toThrow(/LW_TEST_HEAVY/);
  });

  it('LW_TEST_EXCLUDE: globs de test/ separados por vírgula; vazio = nada; resto recusado', () => {
    expect(parseExcludes(undefined)).toEqual([]);
    expect(parseExcludes(' ')).toEqual([]);
    expect(parseExcludes('test/a.test.ts, test/e2e/**')).toEqual(['test/a.test.ts', 'test/e2e/**']);
    for (const bad of ['src/x.ts', 'test/a.test.ts,,test/b.test.ts', 'test/../src/x.ts']) {
      expect(() => parseExcludes(bad), bad).toThrow(/LW_TEST_EXCLUDE/);
    }
  });
});
