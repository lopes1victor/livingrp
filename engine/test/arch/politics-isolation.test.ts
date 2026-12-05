// DIR-T23 (ADR 0015 §7.3): a regra decide e a IA só escolhe entre as opções válidas. O diretor
// (`domain/politics/`) não alcança o SDK da Anthropic, nem por import transitivo; nenhum módulo que
// alcance o SDK o importa; e ele não lê carma (o leitor de `karma_entries` fica fora de alcance).
// O que o escolhedor LLM devolve não tem alvo, nível, valor nem voto: só o id de uma opção e o
// texto. Estático: não precisa de banco. No molde do aggression-isolation (AGR-T08).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DIRECTOR_SYSTEM_PROMPT } from '../../src/domain/agent/plan/llm/prompt.js';
import { DirectorWire } from '../../src/domain/agent/plan/llm/LlmDirectorChooser.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const SDK = '@anthropic-ai/sdk';
const POL = 'domain/politics/';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.ts$/.test(name) && !name.endsWith('.d.ts') ? [p] : [];
  });
}

const IMPORT_RE =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
const strip = (s: string) => s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '');

function resolveSpec(fromRel: string, spec: string): string {
  if (!spec.startsWith('.')) return spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!;
  let target = resolve(join(SRC, dirname(fromRel)), spec).replace(/\.js$/, '.ts');
  if (!target.endsWith('.ts')) {
    let isDir = false;
    try {
      isDir = statSync(target).isDirectory();
    } catch {
      isDir = false;
    }
    target = isDir ? join(target, 'index.ts') : `${target}.ts`;
  }
  return relative(SRC, target).split(sep).join('/');
}

const files = new Map(walk(SRC).map((p) => [relative(SRC, p).split(sep).join('/'), strip(readFileSync(p, 'utf8'))]));
const graph = new Map(
  [...files].map(([rel, src]) => [rel, new Set([...src.matchAll(IMPORT_RE)].map((m) => resolveSpec(rel, (m[1] ?? m[2])!)))]),
);

function reach(start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    for (const d of graph.get(stack.pop()!) ?? []) {
      if (!seen.has(d)) {
        seen.add(d);
        stack.push(d);
      }
    }
  }
  return seen;
}

const COMPOSITION_ROOTS = new Set(['runtime.ts', 'main.ts']);
const polFiles = [...files.keys()].filter((f) => f.startsWith(POL));

describe('DIR-T23: o diretor político é regra; a IA só escolhe', () => {
  it('o teste não é vazio', () => {
    expect(polFiles.length).toBeGreaterThanOrEqual(8);
    expect(polFiles).toContain(`${POL}llm.ts`);
  });

  it('R8 da #134: o parser pega o import de efeito colateral seguido de outro import', () => {
    const src = "import './efeito.js';\nimport { a } from './a.js';\nimport type { B } from '../b.js';\nexport * from './c.js';\nimport('./d.js');";
    expect([...src.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2])).toEqual(['./efeito.js', './a.js', '../b.js', './c.js', './d.js']);
  });

  it('nenhum arquivo de domain/politics alcança o SDK da Anthropic (direta ou transitivamente)', () => {
    expect(polFiles.filter((f) => reach(f).has(SDK))).toEqual([]);
  });

  it('o job do diretor também não alcança o SDK (o escolhedor chega injetado pela raiz)', () => {
    expect(reach('activity/politicsJob.ts').has(SDK)).toBe(false);
  });

  it('nenhum módulo que alcança o SDK importa domain/politics (fora as raízes de composição)', () => {
    const llm = [...files.keys()].filter((f) => !COMPOSITION_ROOTS.has(f) && reach(f).has(SDK));
    expect(llm).toContain('domain/agent/plan/llm/LlmDirectorChooser.ts');
    const offenders = llm.filter((f) => [...(graph.get(f) ?? [])].some((d) => d.startsWith(POL)));
    expect(offenders).toEqual([]);
  });

  it('domain/politics não alcança o leitor do carma', () => {
    for (const f of polFiles) expect(reach(f).has('domain/relations/karma.ts'), f).toBe(false);
  });

  it('a saída do LLM só tem kind, option_id e text (sem alvo, nível, valor nem voto) e descarta extras', () => {
    const names = new Set<string>();
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) return void node.forEach(visit);
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === 'properties' && v && typeof v === 'object') Object.keys(v).forEach((p) => names.add(p));
          visit(v);
        }
      }
    };
    visit(z.toJSONSchema(DirectorWire));
    expect([...names].sort()).toEqual(['intents', 'kind', 'option_id', 'text']);
    const parsed = DirectorWire.parse({
      intents: [{ kind: 'POL_LEAK', option_id: null, text: null, target: 'citizen:x', level: 5, amount: 1000, vote: 'no' }],
      escalate: true,
    });
    expect(Object.keys(parsed)).toEqual(['intents']);
    expect(Object.keys(parsed.intents[0]!).sort()).toEqual(['kind', 'option_id', 'text']);
  });

  it('o prompt do diretor manda escolher só entre as opções dadas', () => {
    expect(DIRECTOR_SYSTEM_PROMPT).toMatch(/únicas que existem/);
    expect(DIRECTOR_SYSTEM_PROMPT).toMatch(/Nunca invente opção/);
  });
});
