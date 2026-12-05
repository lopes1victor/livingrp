// ARC-01 (ADR 0004 §2.1/§11), por LISTA DE PERMITIDOS (revisões 2 e 3 do #17):
// todo arquivo em src/domain/agent/** e todo arquivo que alcança @anthropic-ai/sdk só pode
// importar zod, módulos node: puros, arquivos do próprio domain/agent e — apenas nos arquivos
// do LLM — o SDK. Também reprova import() não literal, createRequire, require(, globalThis[,
// eval/Function, chamadas de rede diretas (fetch, XMLHttpRequest, WebSocket), QUALQUER
// referência a globalThis, process e Reflect, e arquivos .js/.cjs/.mjs.
// Pendência registrada: trocar regex por ts.preProcessFile / scanner do TypeScript.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const SDK = '@anthropic-ai/sdk';
const AGENT = 'domain/agent/';

const ALLOWED_EXTERNAL = new Set(['zod', 'node:crypto', 'node:path', 'node:url']);
/** Arquivos que podem importar o SDK diretamente (DIR-03: o escolhedor do diretor e a factory dele). */
const isLlmFile = (rel: string) =>
  rel.startsWith(`${AGENT}parser/llm/`) ||
  rel.startsWith(`${AGENT}reply/llm/`) ||
  rel.startsWith(`${AGENT}plan/llm/`) ||
  rel === `${AGENT}parser/factory.ts` ||
  rel === `${AGENT}plan/factory.ts`;

const BANNED_SYNTAX: ReadonlyArray<readonly [string, RegExp]> = [
  ['import() não literal', /\bimport\s*\(\s*(?!['"][^'"]*['"]\s*\))/],
  ['createRequire', /\bcreateRequire\b/],
  ['require(', /(?<![.\w])require\s*\(/],
  // globalThis[...], (globalThis as any)[...], global/self/window idem
  ['globalThis[', /\b(?:globalThis|global|self|window)\b\s*(?:as\s+[\w<>]+\s*)?\)?\s*\[|\(\s*(?:globalThis|global)\s+as\s/],
  ['eval', /(?<![.\w])eval\s*\(/],
  ['Function()', /(?<![.\w])(?:new\s+)?Function\s*\(/],
  ['rede direta', /(?<![.\w])fetch\s*\(|\bglobalThis\s*\.\s*fetch\b|\bXMLHttpRequest\b|\bWebSocket\b/],
  // Sem acesso ao ambiente global: o módulo recebe tudo por parâmetro.
  ['globalThis/process/Reflect', /(?<![.\w$])(?:globalThis|process|Reflect)\b/],
];

const JS_RE = /\.(?:js|cjs|mjs)$/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(?:ts|mts|js|cjs|mjs)$/.test(name) && !name.endsWith('.d.ts') ? [p] : [];
  });
}

const IMPORT_RE =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

/**
 * Remove só comentários que COMEÇAM a linha (// ou bloco). Um "/*" dentro de string não esconde
 * mais código (evasão q1 da revisão 3): o que não está no começo da linha continua sendo lido.
 */
function stripComments(src: string): string {
  return src.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '');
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
  if (JS_RE.test(rel)) v.push('arquivo JavaScript em domain/agent (só .ts)');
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

/**
 * Raízes de composição (worker de turno, PER-04): montam o motor (banco, ponte) e injetam o
 * IntentParser construído pela factory no AgentService. Alcançam o SDK só por esse import; não
 * são "módulos que falam com o LLM" e ficam fora da lista de permitidos (checada abaixo).
 */
const COMPOSITION_ROOTS = new Set(['runtime.ts', 'main.ts']);
/** As factories que montam os adaptadores do LLM (ADR 0015 §7.3: a do parser e a do diretor). */
const FACTORIES: ReadonlySet<string> = new Set([`${AGENT}parser/factory.ts`, `${AGENT}plan/factory.ts`]);

/** Alcançáveis a partir de start; `skip` corta a travessia nesses arquivos. */
function reach(start: string, skip?: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    for (const d of graph.get(stack.pop()!) ?? []) {
      if (skip?.has(d)) continue;
      if (!seen.has(d)) {
        seen.add(d);
        stack.push(d);
      }
    }
  }
  return seen;
}

describe('ARC-01: lista de permitidos para o agente e para quem fala com o LLM', () => {
  const llmFiles = [...graph.keys()].filter((f) => !COMPOSITION_ROOTS.has(f) && reach(f).has(SDK));
  const subjects = [...new Set([...llmFiles, ...[...files.keys()].filter((f) => f.startsWith(AGENT))])].sort();

  it('o teste não é vazio', () => {
    expect(llmFiles).toContain(`${AGENT}parser/llm/LlmIntentParser.ts`);
    expect(llmFiles).toContain(`${AGENT}plan/llm/LlmDirectorChooser.ts`);
    expect(llmFiles).toContain(`${AGENT}plan/factory.ts`);
    expect(subjects.length).toBeGreaterThan(10);
  });

  it('R8 da #134: o parser pega o import de efeito colateral seguido de outro import', () => {
    const src = "import './efeito.js';\nimport { a } from './a.js';\nimport type { B } from '../b.js';\nexport * from './c.js';\nrequire('./d.js');";
    expect([...src.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2] ?? m[3])).toEqual(['./efeito.js', './a.js', '../b.js', './c.js', './d.js']);
  });

  it('não há .js/.cjs/.mjs em domain/agent', () => {
    expect([...files.keys()].filter((f) => f.startsWith(AGENT) && JS_RE.test(f))).toEqual([]);
  });

  it.each(subjects.map((f) => [f]))('%s só usa imports e sintaxe permitidos', (rel) => {
    expect(checkFile(rel, files.get(rel)!)).toEqual([]);
  });

  it('nenhum arquivo que alcança o SDK está fora de domain/agent (fora as raízes de composição)', () => {
    expect(llmFiles.filter((f) => !f.startsWith(AGENT))).toEqual([]);
  });

  it('as raízes de composição só alcançam o SDK pelas factories (injetam o parser e o escolhedor; não chamam o LLM)', () => {
    const outside = [...graph.keys()].filter((f) => !f.startsWith(AGENT) && reach(f).has(SDK)).sort();
    expect(outside.every((f) => COMPOSITION_ROOTS.has(f))).toBe(true);
    for (const f of outside) expect(reach(f, FACTORIES).has(SDK)).toBe(false);
    // Só a raiz importa cada factory diretamente (fora de domain/agent).
    for (const factory of FACTORIES) {
      const importers = [...graph].filter(([f, deps]) => !f.startsWith(AGENT) && deps.has(factory)).map(([f]) => f);
      expect(importers, factory).toEqual(['runtime.ts']);
    }
  });

  it('DIR-T23: domain/agent/plan/ fica sob a lista de permitidos e só plan/llm/ e plan/factory.ts alcançam o SDK', () => {
    const plan = subjects.filter((f) => f.startsWith(`${AGENT}plan/`));
    expect(plan).toContain(`${AGENT}plan/chooser.ts`);
    expect(plan).toContain(`${AGENT}plan/DirectorTextGuard.ts`);
    for (const f of plan) expect(checkFile(f, files.get(f)!), f).toEqual([]);
    const sdk = plan.filter((f) => reach(f).has(SDK)).sort();
    expect(sdk.every((f) => f.startsWith(`${AGENT}plan/llm/`) || f === `${AGENT}plan/factory.ts`)).toBe(true);
  });

  describe('evasões das revisões (cada uma é reprovada)', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['p1 import() não literal', `import Anthropic from '@anthropic-ai/sdk';\nconst mod = 'p' + 'g';\nawait import(mod);`, /import\(\) não literal/],
      ['p2 createRequire', `import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('pg');`, /createRequire|node:module/],
      ['p3 globalThis[fetch]', `const u = 'x';\n(globalThis as any)['fet' + 'ch'](u, { method: 'POST' });`, /globalThis/],
      ['p4 node:fs', `import { writeFileSync } from 'node:fs';\nwriteFileSync('/tmp/x', 'y');`, /node:fs/],
      ['p5 ws', `import Sock from 'ws';\nnew Sock('ws://x');`, /ws/],
      ['axios', `import axios from 'axios';`, /axios/],
      ['require', `const pg = require('pg');`, /require\(|pg/],
      ['eval', `eval('1');`, /eval/],
      ['Function', `new Function('return 1')();`, /Function/],
      ['import interno de fora', `import { pool } from '../../db.js';`, /fora de domain\/agent/],
      ['fetch direto', `await fetch('https://x');`, /rede direta/],
      ['q1 /* em string', `const open = '/*'; import pg from 'pg'; const close = '*/';`, /pg/],
      ['q2 alias de globalThis', `const g = globalThis; (g as any)['fet' + 'ch']('u');`, /globalThis/],
      ['q3 Reflect.get', `Reflect.get(globalThis, 'fe' + 'tch')('u');`, /Reflect/],
      ['q4 process.getBuiltinModule', `process.getBuiltinModule('node:fs').writeFileSync('x', 'y');`, /process/],
      ['q5 desestruturar globalThis', `const { fetch: f } = globalThis;`, /globalThis/],
      ['process.env', `export const k = process.env.ANTHROPIC_API_KEY;`, /process/],
    ];
    it.each(cases)('%s', (_n, src, expected) => {
      const v = checkFile(`${AGENT}zz/p.ts`, src);
      expect(v.length).toBeGreaterThan(0);
      expect(v.join('; ')).toMatch(expected);
    });

    it('q6: arquivo .js em domain/agent é reprovado', () => {
      expect(checkFile(`${AGENT}zz/q6impl.js`, `import pg from 'pg';`).join('; ')).toMatch(/JavaScript/);
    });

    it('o SDK só é permitido nos arquivos do LLM', () => {
      expect(checkFile(`${AGENT}validate/x.ts`, `import Anthropic from '@anthropic-ai/sdk';`)).toEqual(['SDK fora dos arquivos do LLM']);
      expect(checkFile(`${AGENT}parser/llm/x.ts`, `import Anthropic from '@anthropic-ai/sdk';\nimport { z } from 'zod';`)).toEqual([]);
    });

    it('comentários no começo da linha não acusam', () => {
      expect(checkFile(`${AGENT}x.ts`, `// usa require( e fetch( e process só em comentário\n/* globalThis[ */\nexport const a = 1;`)).toEqual([]);
    });
  });
});
