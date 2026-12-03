// ARC-01 (ADR 0004 §2.1/§11): nenhum arquivo que alcança @anthropic-ai/sdk no grafo de imports
// alcança pg, o acesso a banco, o ledger, a ponte/outbox de comandos ou o HTTP do motor.
// Além disso, o módulo do agente (src/domain/agent) é puro: não alcança nada disso.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const SDK = '@anthropic-ai/sdk';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(?:ts|mts)$/.test(name) && !name.endsWith('.d.ts') ? [p] : [];
  });
}

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Nó = caminho relativo a src (arquivos) ou nome de pacote externo. */
function buildGraph(): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const file of walk(SRC)) {
    const from = relative(SRC, file).split(sep).join('/');
    const deps = new Set<string>();
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      if (spec.startsWith('.')) {
        let target = resolve(dirname(file), spec).replace(/\.js$/, '.ts');
        // import de diretório ('../ledger') → '../ledger/index.ts'
        if (!target.endsWith('.ts')) {
          const isDir = (() => {
            try {
              return statSync(target).isDirectory();
            } catch {
              return false;
            }
          })();
          target = isDir ? join(target, 'index.ts') : `${target}.ts`;
        }
        deps.add(relative(SRC, target).split(sep).join('/'));
      } else {
        // pacote: '@scope/pkg/sub' → '@scope/pkg'; 'pkg/sub' → 'pkg'; 'node:x' fica igual
        const parts = spec.split('/');
        deps.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
      }
    }
    graph.set(from, deps);
  }
  return graph;
}

function reach(graph: Map<string, Set<string>>, start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const n = stack.pop()!;
    for (const d of graph.get(n) ?? []) {
      if (!seen.has(d)) {
        seen.add(d);
        stack.push(d);
      }
    }
  }
  return seen;
}

/** Proibidos para quem fala com o LLM e para o domínio do agente. */
function isForbidden(node: string): boolean {
  return (
    node === 'pg' ||
    node === 'ioredis' ||
    node === 'redis' ||
    node === 'fastify' ||
    node === 'undici' ||
    /^(?:node:)?(?:http|https|http2|net|tls|dgram|child_process|worker_threads|cluster)$/.test(node) ||
    node === 'db.ts' ||
    node === 'migrate.ts' ||
    /(^|\/)(db|repo|repository|repositories|ledger|bridge|outbox|commands|http)(\/|\.ts$)/.test(node) ||
    /(^|\/)(db|ledger|outbox)[^/]*\.ts$/.test(node)
  );
}

const graph = buildGraph();

describe('ARC-01: módulos com LLM não têm efeito colateral', () => {
  const llmFiles = [...graph.keys()].filter((f) => reach(graph, f).has(SDK));

  it('encontra os módulos que importam o SDK (o teste não é vazio)', () => {
    expect(llmFiles).toContain('domain/agent/parser/llm/LlmIntentParser.ts');
  });

  it.each(llmFiles.map((f) => [f]))('%s não alcança banco, ledger, ponte nem HTTP', (file) => {
    const forbidden = [...reach(graph, file)].filter(isForbidden);
    expect(forbidden).toEqual([]);
  });

  it('src/domain/agent é puro (nenhum arquivo alcança banco, ledger, ponte nem HTTP)', () => {
    const agentFiles = [...graph.keys()].filter((f) => f.startsWith('domain/agent/'));
    expect(agentFiles.length).toBeGreaterThan(5);
    const offenders = agentFiles.flatMap((f) => [...reach(graph, f)].filter(isForbidden).map((n) => `${f} → ${n}`));
    expect(offenders).toEqual([]);
  });

  it('o detector enxerga violações (sanidade)', () => {
    const fake = new Map<string, Set<string>>([
      ['a.ts', new Set(['b.ts', SDK])],
      ['b.ts', new Set(['db.ts'])],
      ['db.ts', new Set(['pg'])],
    ]);
    expect([...reach(fake, 'a.ts')].filter(isForbidden).sort()).toEqual(['db.ts', 'pg']);
    expect(isForbidden('http/routes/bridge.ts')).toBe(true);
    for (const n of ['node:http', 'https', 'node:net', 'child_process', 'node:child_process', 'undici']) {
      expect(isForbidden(n)).toBe(true);
    }
    expect(isForbidden('domain/agent/intent.ts')).toBe(false);
    expect(isForbidden('node:path')).toBe(false);
  });

  it('nenhum arquivo do agente nem que alcança o SDK chama fetch direto', () => {
    const files = new Set([...llmFiles, ...[...graph.keys()].filter((f) => f.startsWith('domain/agent/'))]);
    const offenders = [...files].filter((f) => /(?<![.\w])fetch\s*\(|globalThis\.fetch|XMLHttpRequest|WebSocket/.test(readFileSync(join(SRC, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
