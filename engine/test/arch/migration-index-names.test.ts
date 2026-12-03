// Nomes de índice entre migrações (correção da 0029). A 0022 pediu
// `CREATE INDEX IF NOT EXISTS world_events_player_position_idx` com outra definição, mas o nome
// já era da 0009, e o IF NOT EXISTS pulou a criação sem erro. Este teste varre os .sql em ordem e
// reprova um CREATE INDEX cujo nome ainda está vivo (criado antes e não apagado nem renomeado).
// Estático: não precisa de banco.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Colisões que já estão no main e não podem ser editadas (migração no main nunca muda). */
const KNOWN_COLLISIONS = [
  // A 0022 nunca criou o índice por virtual_time. Corrigido na 0029 (world_events_player_position_vt_idx).
  { name: 'world_events_player_position_idx', file: '0022_camadas_atividade.sql', firstFile: '0009_indices_posicao_jogador.sql' },
];

interface SqlFile {
  file: string;
  sql: string;
}

interface Collision {
  name: string;
  file: string;
  line: number;
  firstFile: string;
  firstLine: number;
}

/** Troca comentários por espaços, mantendo as quebras de linha (os números de linha continuam certos). */
function blankComments(sql: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ');
  return sql.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/--[^\n]*/g, blank);
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?`;

/** Nome sem esquema; sem aspas vira minúsculo, como o Postgres faz. */
function normalize(raw: string): string {
  const parts = raw.split('.').map((p) => p.trim());
  const last = parts[parts.length - 1]!;
  return last.startsWith('"') ? last.slice(1, -1) : last.toLowerCase();
}

type Op = { kind: 'create'; name: string; line: number } | { kind: 'drop'; name: string } | { kind: 'rename'; name: string; to: string };

function scan(sql: string): Op[] {
  const text = blankComments(sql);
  const lineOf = (i: number) => text.slice(0, i).split('\n').length;
  const ops: { at: number; op: Op }[] = [];
  const create = new RegExp(
    String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})\s+ON\b`,
    'gi',
  );
  for (const m of text.matchAll(create)) ops.push({ at: m.index!, op: { kind: 'create', name: normalize(m[1]!), line: lineOf(m.index!) } });
  const drop = new RegExp(String.raw`\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?((?:${IDENT})(?:\s*,\s*(?:${IDENT}))*)`, 'gi');
  for (const m of text.matchAll(drop)) {
    for (const n of m[1]!.split(',')) ops.push({ at: m.index!, op: { kind: 'drop', name: normalize(n) } });
  }
  const rename = new RegExp(String.raw`\bALTER\s+INDEX\s+(?:IF\s+EXISTS\s+)?(${IDENT})\s+RENAME\s+TO\s+(${IDENT})`, 'gi');
  for (const m of text.matchAll(rename)) ops.push({ at: m.index!, op: { kind: 'rename', name: normalize(m[1]!), to: normalize(m[2]!) } });
  return ops.sort((a, b) => a.at - b.at).map((o) => o.op);
}

/** Aplica as migrações em ordem e devolve cada CREATE INDEX cujo nome já estava vivo. */
function findCollisions(files: SqlFile[]): Collision[] {
  const live = new Map<string, { file: string; line: number }>();
  const out: Collision[] = [];
  for (const { file, sql } of files) {
    for (const op of scan(sql)) {
      if (op.kind === 'create') {
        const first = live.get(op.name);
        if (first) out.push({ name: op.name, file, line: op.line, firstFile: first.file, firstLine: first.line });
        else live.set(op.name, { file, line: op.line });
      } else if (op.kind === 'drop') {
        live.delete(op.name);
      } else {
        const v = live.get(op.name);
        if (v) {
          live.delete(op.name);
          live.set(op.to, v);
        }
      }
    }
  }
  return out;
}

function loadSqlFiles(): SqlFile[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((file) => ({ file, sql: readFileSync(join(MIGRATIONS, file), 'utf8') }));
}

describe('arquitetura: nomes de índice nas migrações', () => {
  it('nenhuma migração cria um índice com nome que já existe (fora das colisões conhecidas do main)', () => {
    const files = loadSqlFiles();
    expect(files.length).toBeGreaterThan(20);
    const found = findCollisions(files).map(({ name, file, firstFile }) => ({ name, file, firstFile }));
    // Igualdade exata: colisão nova reprova, e colisão conhecida que sumiu também (lista velha).
    expect(found).toEqual(KNOWN_COLLISIONS);
  });

  it('a 0029 cria o índice por virtual_time com nome que não colide', () => {
    const files = loadSqlFiles();
    const f = files.find((x) => x.file.startsWith('0029_'));
    expect(f?.file).toBe('0029_indice_posicao_jogador_virtual.sql');
    expect(scan(f!.sql)).toEqual([{ kind: 'create', name: 'world_events_player_position_vt_idx', line: expect.any(Number) }]);
    expect(findCollisions(files).some((c) => c.file === f!.file)).toBe(false);
  });

  describe('o verificador', () => {
    const run = (...sqls: string[]) => findCollisions(sqls.map((sql, i) => ({ file: `000${i + 1}_t.sql`, sql })));

    it('acusa o mesmo nome em duas migrações, mesmo com IF NOT EXISTS, UNIQUE, esquema e maiúsculas', () => {
      expect(run('CREATE INDEX a_idx ON t (x);', 'CREATE INDEX IF NOT EXISTS a_idx ON t (y);')).toEqual([
        { name: 'a_idx', file: '0002_t.sql', line: 1, firstFile: '0001_t.sql', firstLine: 1 },
      ]);
      expect(run('CREATE UNIQUE INDEX public.A_Idx ON t (x);', '\n\ncreate index concurrently if not exists a_idx on t (y);')).toEqual([
        { name: 'a_idx', file: '0002_t.sql', line: 3, firstFile: '0001_t.sql', firstLine: 1 },
      ]);
      expect(run('CREATE INDEX a_idx ON t (x);\nCREATE INDEX a_idx ON t (y);')).toHaveLength(1);
    });

    it('aceita recriar depois de DROP INDEX (lista e IF EXISTS) ou de renomear', () => {
      expect(run('CREATE INDEX a_idx ON t (x);', 'DROP INDEX a_idx;\nCREATE INDEX a_idx ON t (y);')).toEqual([]);
      expect(run('CREATE INDEX a_idx ON t (x); CREATE INDEX b_idx ON t (y);', 'DROP INDEX IF EXISTS b_idx, public.a_idx;', 'CREATE INDEX a_idx ON t (z); CREATE INDEX b_idx ON t (z);')).toEqual([]);
      expect(run('CREATE INDEX a_idx ON t (x);', 'ALTER INDEX a_idx RENAME TO a_old_idx;', 'CREATE INDEX a_idx ON t (y);')).toEqual([]);
      expect(run('CREATE INDEX a_idx ON t (x);', 'ALTER INDEX a_idx RENAME TO a_old_idx;', 'CREATE INDEX a_old_idx ON t (y);')).toHaveLength(1);
    });

    it('ignora comentários e diferencia nomes entre aspas', () => {
      expect(run('CREATE INDEX a_idx ON t (x);', '-- CREATE INDEX a_idx ON t (y);\n/* CREATE INDEX a_idx ON t (z); */')).toEqual([]);
      expect(run('CREATE INDEX "A_idx" ON t (x);', 'CREATE INDEX a_idx ON t (y);')).toEqual([]);
    });
  });
});
