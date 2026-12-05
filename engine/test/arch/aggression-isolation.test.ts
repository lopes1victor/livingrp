// AGR-T08 (ADR 0013 §4.1): a IA não decide nada da agressão. O módulo `domain/aggression/` não
// importa o SDK da Anthropic (nem alcança, por import transitivo) e nenhum módulo que alcance o SDK
// o importa. A saída do LLM (esquema do turno) não tem degrau, alvo nem arma, e a regra pura não lê
// carma. Estático: não precisa de banco.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmTurnWire } from '../../src/domain/agent/parser/llm/wire.js';
import { AGR_BARKS } from '../../src/domain/aggression/confront.js';
import { isImmersionOk } from '../../src/domain/agent/index.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const SDK = '@anthropic-ai/sdk';
const AGR = 'domain/aggression/';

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
const agrFiles = [...files.keys()].filter((f) => f.startsWith(AGR));

describe('AGR-T08: a IA não decide a agressão', () => {
  it('o teste não é vazio', () => {
    expect(agrFiles.length).toBeGreaterThanOrEqual(7);
  });

  it('R8 da #134: o parser pega o import de efeito colateral seguido de outro import', () => {
    const src = "import './efeito.js';\nimport { a } from './a.js';\nimport type { B } from '../b.js';\nexport * from './c.js';";
    expect([...src.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2])).toEqual(['./efeito.js', './a.js', '../b.js', './c.js']);
  });

  it('nenhum arquivo de domain/aggression alcança o SDK da Anthropic (direta ou transitivamente)', () => {
    expect(agrFiles.filter((f) => reach(f).has(SDK))).toEqual([]);
  });

  it('nenhum módulo que alcança o SDK importa domain/aggression (fora as raízes de composição)', () => {
    const llm = [...files.keys()].filter((f) => !COMPOSITION_ROOTS.has(f) && reach(f).has(SDK));
    expect(llm.length).toBeGreaterThan(0);
    const offenders = llm.filter((f) => [...(graph.get(f) ?? [])].some((d) => d.startsWith(AGR)));
    expect(offenders).toEqual([]);
  });

  it('a regra pura não lê banco, relógio nem carma', () => {
    const rules = files.get(`${AGR}rules.ts`)!;
    expect(rules).not.toMatch(/\bquery\(|Date\.now|new Date\(|karma/i);
    expect([...(graph.get(`${AGR}rules.ts`) ?? [])].filter((d) => d.endsWith('.ts') && !d.startsWith(AGR) && d !== 'domain/population/random.ts')).toEqual([]);
    for (const f of agrFiles) expect([...(graph.get(f) ?? [])], f).not.toContain('domain/relations/karma.ts');
  });

  it('o esquema de saída do LLM não tem degrau, alvo, arma nem chance (e descarta campos extras)', () => {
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
    visit(z.toJSONSchema(LlmTurnWire));
    const forbidden = [...names].filter((n) => /step|degrau|weapon|arma|target|alvo|aggress|attack|ataque|confront|chance|roll|sorteio/i.test(n));
    expect(forbidden).toEqual([]);
    // O LLM "propõe" ataque e a fala "vou te matar": o parse descarta o que o esquema não prevê.
    const parsed = LlmTurnWire.parse({
      intents: [],
      confidence: 0.9,
      social_acts: [],
      step: 'brawl',
      target: 'player:X',
      weapon: 'knife',
      attack: true,
    });
    expect(Object.keys(parsed).sort()).toEqual(['confidence', 'intents', 'social_acts']);
  });

  it('as falas da cena (agr_bark) passam no ImmersionGuard', () => {
    for (const list of Object.values(AGR_BARKS)) for (const text of list) expect(isImmersionOk(text, 'output'), text).toBe(true);
  });
});
