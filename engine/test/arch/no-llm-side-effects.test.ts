// ARC-01 (ADR 0004 §2.1/§11), por LISTA DE PERMITIDOS (revisão 2 do #17):
// todo arquivo em src/domain/agent/** e todo arquivo que alcança @anthropic-ai/sdk só pode
// importar zod, módulos node: puros, arquivos do próprio domain/agent e — apenas nos arquivos
// do LLM — o SDK. Também reprova import() não literal, createRequire, require(, globalThis[,
// eval/Function e chamadas de rede diretas (fetch, XMLHttpRequest, WebSocket).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const SDK = '@anthropic-ai/sdk';
const AGENT = 'domain/agent/';

const ALLOWED_EXTERNAL = new Set(['zod', 'node:crypto', 'node:path', 'node:url']);
/** Arquivos que podem importar o SDK diretamente. */
const isLlmFile = (rel: string) => rel.startsWith(`${AGENT}parser/llm/`) || rel === `${AGENT}parser/factory.ts`;

const BANNED_SYNTAX: ReadonlyArray<readonly [string, RegExp]> = [
  ['import() não literal', /\bimport\s*\(\s*(?!['"][^'"]*['"]\s*\))/],
  ['createRequire', /\bcreateRequire\b/],
  ['require(', /(?<![.\w])require\s*\(/],
  // globalThis[...], (globalThis as any)[...], global/self/window idem
  ['globalThis[', /\b(?:globalThis|global|self|window)\b\s*(?:as\s+[\w<>]+\s*)?\)?\s*\[|\(\s*(?:globalThis|global)\s+as\s/],
  ['eval', /(?<![.\w])eval\s*\(/],
  ['Function()', /(?<![.\w])(?:new\s+)?Function\s*\(/],
  ['rede direta', /(?<![.\w])fetch\s*\(|\bglobalThis\s*\.\s*fetch\b|\bXMLHttpRequest\b|\bWebSocket\b/],
  ['process.binding/dlopen', /\bprocess\s*\.\s*(?:binding|dlopen)\b/],
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(?:ts|mts)$/.test(name) && !name.endsWith('.d.ts') ? [p] : [];
  });
}

const IMPORT_RE =
  /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Remove comentários para os padrões de sintaxe não acusarem texto explicativo. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function resolveSpec(fromRel: string, spec: string): string {
  if (!spec.startsWith('.')) {
    const parts = spec.split('/');
    return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
  }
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

function importsOf(rel: string, source: string): string[] {
  const out: string[] = [];
  for (const m of stripComments(source).matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec) out.push(resolveSpec(rel, spec));
  }
  return out;
}

/** Violações de um arquivo sujeito à lista de permitidos. */
export function checkFile(rel: string, source: string): string[] {
  const v: string[] = [];
  for (const dep of importsOf(rel, source)) {
    const internal = dep.endsWith('.ts');
    if (internal) {
      if (!dep.startsWith(AGENT)) v.push(`import interno fora de domain/agent: ${dep}`);
    } else if (dep === SDK) {
      if (!isLlmFile(rel)) v.push(`SDK fora dos arquivos do LLM`);
    } else if (!ALLOWED_EXTERNAL.has(dep)) {
      v.push(`import externo não permitido: ${dep}`);
    }
  }
  const code = stripComments(source);
  for (const [name, re] of BANNED_SYNTAX) if (re.test(code)) v.push(`sintaxe proibida: ${name}`);
  return v;
}

const files = new Map(walk(SRC).map((p) => [relative(SRC, p).split(sep).join('/'), readFileSync(p, 'utf8')]));
const graph = new Map([...files].map(([rel, src]) => [rel, new Set(importsOf(rel, src))]));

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

describe('ARC-01: lista de permitidos para o agente e para quem fala com o LLM', () => {
  const llmFiles = [...graph.keys()].filter((f) => reach(f).has(SDK));
  const subjects = [...new Set([...llmFiles, ...[...files.keys()].filter((f) => f.startsWith(AGENT))])].sort();

  it('o teste não é vazio', () => {
    expect(llmFiles).toContain(`${AGENT}parser/llm/LlmIntentParser.ts`);
    expect(subjects.length).toBeGreaterThan(10);
  });

  it.each(subjects.map((f) => [f]))('%s só usa imports e sintaxe permitidos', (rel) => {
    expect(checkFile(rel, files.get(rel)!)).toEqual([]);
  });

  it('nenhum arquivo que alcança o SDK está fora de domain/agent', () => {
    expect(llmFiles.filter((f) => !f.startsWith(AGENT))).toEqual([]);
  });

  describe('evasões da revisão (cada uma é reprovada)', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['p1 import() não literal', `import Anthropic from '@anthropic-ai/sdk';\nconst mod = 'p' + 'g';\nawait import(mod);`, /import\(\) não literal/],
      ['p2 createRequire', `import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('pg');`, /createRequire|node:module/],
      ['p3 globalThis[fetch]', `const u = 'x';\n(globalThis as any)['fet' + 'ch'](u, { method: 'POST' });`, /globalThis\[/],
      ['p4 node:fs', `import { writeFileSync } from 'node:fs';\nwriteFileSync('/tmp/x', 'y');`, /node:fs/],
      ['p5 ws', `import Sock from 'ws';\nnew Sock('ws://x');`, /ws/],
      ['axios', `import axios from 'axios';`, /axios/],
      ['require', `const pg = require('pg');`, /require\(|pg/],
      ['eval', `eval('1');`, /eval/],
      ['Function', `new Function('return 1')();`, /Function/],
      ['import interno de fora', `import { pool } from '../../db.js';`, /fora de domain\/agent/],
      ['fetch direto', `await fetch('https://x');`, /rede direta/],
    ];
    it.each(cases)('%s', (_n, src, expected) => {
      const v = checkFile(`${AGENT}zz/p.ts`, src);
      expect(v.length).toBeGreaterThan(0);
      expect(v.join('; ')).toMatch(expected);
    });

    it('o SDK só é permitido nos arquivos do LLM', () => {
      expect(checkFile(`${AGENT}validate/x.ts`, `import Anthropic from '@anthropic-ai/sdk';`)).toEqual(['SDK fora dos arquivos do LLM']);
      expect(checkFile(`${AGENT}parser/llm/x.ts`, `import Anthropic from '@anthropic-ai/sdk';\nimport { z } from 'zod';`)).toEqual([]);
    });

    it('comentários não acusam', () => {
      expect(checkFile(`${AGENT}x.ts`, `// usa require( e fetch( só em comentário\n/* globalThis[ */\nexport const a = 1;`)).toEqual([]);
    });
  });
});
