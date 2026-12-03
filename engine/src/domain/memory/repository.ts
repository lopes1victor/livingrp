// Repositório de memórias (ADR 0004 §9; F2-03). Escrita sempre com fonte e causa, idempotente
// por `memories_idem`. A hora virtual vem como parâmetro até o relógio do #10 (`clock.stamp`).
import { z } from 'zod';
import type { Pool, PoolClient } from '../../db.js';
import { SOURCE_RE } from '../agent/perception/rules.js';
import type { MemoryKind, MemoryRecord, MemoryRetriever } from '../agent/perception/types.js';
import { causedBySchema } from '../citizens/schemas.js';

export type Db = Pool | PoolClient;

export const memoryInputSchema = z
  .object({
    citizen_id: z.uuid(),
    kind: z.enum(['episodic', 'fact', 'commitment', 'summary']).default('episodic'),
    content: z.string().trim().min(1).max(500),
    summary: z.string().trim().min(1).max(200).optional(),
    source: z.string().regex(SOURCE_RE, 'source fora do vocabulário (memória sem fonte não existe)'),
    importance: z.number().int().min(0).max(10).default(5),
    confidence: z.number().min(0).max(1).default(1),
    subject_ref: z.string().regex(/^(?:citizen|place|contact):\S/).optional(),
    predicate: z.string().regex(/^[a-z][a-z0-9_]*$/).optional(),
    caused_by: causedBySchema,
    virtual_time: z.iso.datetime({ offset: true }),
  })
  .strict()
  .refine((m) => m.kind !== 'fact' || (m.subject_ref !== undefined && m.predicate !== undefined), {
    message: 'fato exige subject_ref e predicate',
  });
export type MemoryInput = z.input<typeof memoryInputSchema>;

export interface WriteResult {
  id: string;
  /** false = a memória já existia para essa causa (reprocessamento). */
  created: boolean;
}

/**
 * Grava uma memória. Reprocessar a mesma causa não duplica (devolve a existente). Um fato novo
 * substitui (superseded_by) os fatos anteriores do mesmo sujeito+predicado do mesmo cidadão,
 * na mesma instrução (atômico mesmo fora de transação).
 */
export async function writeMemory(db: Db, input: MemoryInput): Promise<WriteResult> {
  const m = memoryInputSchema.parse(input);
  const params = [
    m.citizen_id,
    m.kind,
    m.content,
    m.summary ?? null,
    m.source,
    m.importance,
    m.confidence,
    m.subject_ref ?? null,
    m.predicate ?? null,
    m.caused_by,
    m.virtual_time,
  ];
  const { rows } = await db.query<{ id: string }>(
    `WITH ins AS (
       INSERT INTO memories (citizen_id, kind, content, summary, source, importance, confidence,
                             subject_ref, predicate, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (citizen_id, caused_by, kind, (coalesce(predicate, '')), (coalesce(subject_ref, '')))
         WHERE caused_by IS NOT NULL DO NOTHING
       RETURNING id
     ), sup AS (
       UPDATE memories old SET superseded_by = (SELECT id FROM ins)
        WHERE $2 = 'fact' AND EXISTS (SELECT 1 FROM ins)
          AND old.citizen_id = $1 AND old.kind = 'fact' AND old.subject_ref = $8 AND old.predicate = $9
          AND old.superseded_by IS NULL AND old.virtual_time <= $11
     )
     SELECT id FROM ins`,
    params,
  );
  if (rows[0]) return { id: rows[0].id, created: true };
  const existing = await db.query<{ id: string }>(
    `SELECT id FROM memories
      WHERE citizen_id = $1 AND caused_by = $2 AND kind = $3
        AND coalesce(predicate, '') = coalesce($4, '') AND coalesce(subject_ref, '') = coalesce($5, '')`,
    [m.citizen_id, m.caused_by, m.kind, m.predicate ?? null, m.subject_ref ?? null],
  );
  return { id: existing.rows[0]!.id, created: false };
}

interface MemoryRow {
  id: string;
  citizen_id: string;
  kind: MemoryKind;
  content: string;
  summary: string | null;
  source: string;
  importance: number;
  confidence: number;
  subject_ref: string | null;
  predicate: string | null;
  virtual_time: Date;
}

const COLUMNS = `id, citizen_id, kind, content, summary, source, importance, confidence, subject_ref, predicate, virtual_time`;
// Mesmo vocabulário do CHECK da 0011, repetido no SQL para excluir linhas legadas (NOT VALID).
const SOURCE_SQL = `(source ~ '^(conversation|witnessed|told_by|rumor|public)(:\\S.*)?$' OR source = 'self_summary')`;

function toRecord(r: MemoryRow): MemoryRecord {
  return { ...r, confidence: Number(r.confidence), virtual_time: r.virtual_time.toISOString() };
}

/** Leitor de memórias FIXADO num cidadão: a única consulta filtra `citizen_id = :npc`. */
export class PgMemoryRetriever implements MemoryRetriever {
  constructor(
    private readonly db: Db,
    readonly citizenId: string,
  ) {}

  async active(limit: number): Promise<MemoryRecord[]> {
    const { rows } = await this.db.query<MemoryRow>(
      `SELECT ${COLUMNS} FROM memories
        WHERE citizen_id = $1 AND NOT archived AND superseded_by IS NULL AND importance > 0 AND ${SOURCE_SQL}
        ORDER BY virtual_time DESC, id
        LIMIT $2`,
      [this.citizenId, limit],
    );
    return rows.map(toRecord);
  }

  /** Códigos de lugares que o NPC conhece por memória com fonte (`place:<code>`). */
  async knownPlaceCodes(): Promise<Set<string>> {
    const { rows } = await this.db.query<{ code: string }>(
      `SELECT DISTINCT substr(subject_ref, 7) AS code FROM memories
        WHERE citizen_id = $1 AND NOT archived AND superseded_by IS NULL
          AND subject_ref LIKE 'place:%' AND ${SOURCE_SQL}`,
      [this.citizenId],
    );
    return new Set(rows.map((r) => r.code));
  }
}
