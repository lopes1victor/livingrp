// REL-27 (ADR 0010 §7.1): o carma é escrito pelo commit do turno e lido SÓ pelos leitores
// permitidos (gerador de fatos noticiáveis e auditoria/painel admin, quando existirem). Nenhuma
// regra que decide como um terceiro trata o ator lê o carma; as coortes da Fase 5 leem só os
// fatos `public:` que chegaram a elas. Lista de permitidos, como o ARC-01.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

/** Únicos módulos que podem importar o leitor do carma (relations/karma.ts). Hoje: nenhum. */
const KARMA_IMPORTERS = new Set<string>([]);
/** Únicos módulos que podem citar a tabela karma_entries. */
const KARMA_TABLE = new Map<string, RegExp>([
  // o próprio leitor
  ['domain/relations/karma.ts', /SELECT weight, virtual_time FROM karma_entries/],
  // a escrita (INSERT) no commit do turno; nenhum SELECT
  ['domain/relations/repository.ts', /INSERT INTO karma_entries/],
]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(?:ts|mts|js|cjs|mjs)$/.test(name) && !name.endsWith('.d.ts') ? [p] : [];
  });
}

/** Sem linhas de comentário: a menção num comentário não é leitura. */
const code = (s: string) => s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '');
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), src: code(readFileSync(p, 'utf8')) }));
const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsKarma(rel: string, src: string): boolean {
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2]!;
    if (!spec.startsWith('.')) continue;
    const target = relative(SRC, resolve(join(SRC, dirname(rel)), spec)).split(sep).join('/').replace(/\.js$/, '.ts');
    if (target === 'domain/relations/karma.ts') return true;
  }
  return false;
}

describe('REL-27: leitores do carma', () => {
  it('só os módulos permitidos importam relations/karma.ts', () => {
    const offenders = files.filter((f) => importsKarma(f.rel, f.src) && !KARMA_IMPORTERS.has(f.rel)).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('o índice de relations não reexporta o leitor do carma', () => {
    const index = files.find((f) => f.rel === 'domain/relations/index.ts')!;
    expect(index.src).not.toMatch(/karma/);
  });

  it('só os módulos permitidos citam karma_entries, e só do jeito permitido', () => {
    const cites = files.filter((f) => /karma_entries/.test(f.src));
    for (const f of cites) {
      const allowed = KARMA_TABLE.get(f.rel);
      expect(allowed, `${f.rel} cita karma_entries`).toBeDefined();
      expect(f.src).toMatch(allowed!);
      // qualquer outra menção à tabela, fora do padrão permitido, reprova (ex.: um SELECT a mais)
      const others = [...f.src.matchAll(/[^\n]*karma_entries[^\n]*/g)].map((m) => m[0]).filter((l) => !allowed!.test(l));
      expect(others, f.rel).toEqual([]);
    }
  });

  it('as regras do turno (validate, Validator, SocialActRules), a reputação e os compromissos não leem carma', () => {
    // A reputação conhecida (§7.2) e os compromissos só leem o par e as memórias (REL-27).
    const NO_KARMA_READ = new Set(['domain/relations/SocialActRules.ts', 'domain/relations/reputation.ts', 'domain/relations/commitments.ts']);
    const decisionFiles = files.filter((f) => f.rel.startsWith('domain/agent/') || NO_KARMA_READ.has(f.rel) || f.rel.startsWith('agent/'));
    expect(decisionFiles.filter((f) => NO_KARMA_READ.has(f.rel))).toHaveLength(NO_KARMA_READ.size);
    for (const f of decisionFiles) expect(f.src, f.rel).not.toMatch(/readKarma|FROM\s+karma_entries/);
  });

  it('DIR-T23: o diretor político (domain/politics/) escreve carma, nunca lê', () => {
    const politics = files.filter((f) => f.rel.startsWith('domain/politics/'));
    expect(politics.length).toBeGreaterThanOrEqual(8);
    for (const f of politics) {
      expect(f.src, f.rel).not.toMatch(/readKarma|FROM\s+karma_entries|JOIN\s+karma_entries/);
      expect(importsKarma(f.rel, f.src), f.rel).toBe(false);
    }
  });
});
