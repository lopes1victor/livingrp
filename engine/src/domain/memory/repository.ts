// Repositório de memórias (ADR 0004 §9; F2-03). Escrita sempre com fonte e causa, idempotente
// por `memories_idem`. A hora virtual vem como parâmetro até o relógio do #10 (`clock.stamp`).
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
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
    /** Peso moral na unidade do carma (ADR 0010 §7.2); só template do motor preenche. */
    moral_weight: z.number().int().min(-100).max(100).default(0),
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

type Parsed = z.output<typeof memoryInputSchema>;

/**
 * Grava uma memória. Reprocessar a mesma causa não duplica (devolve a existente).
 * Fatos: um só VIGENTE por (cidadão, sujeito, predicado) — vale o de maior `virtual_time`.
 * Um fato mais novo substitui o vigente; um fato mais antigo que chega depois (fora de ordem)
 * entra já substituído pelo vigente. As escritas do mesmo fato são serializadas por advisory
 * lock, e o índice `memories_one_active_fact` é a garantia final.
 * Com `Pool`, abre a própria transação; com `PoolClient`, o chamador DEVE estar em transação.
 */
export async function writeMemory(db: Db, input: MemoryInput): Promise<WriteResult> {
  const m = memoryInputSchema.parse(input);
  if (m.kind !== 'fact') return insertOne(db, m, randomUUID(), null);
  if (isPool(db)) return withTransaction(db, (client) => writeFact(client, m));
  return writeFact(db, m);
}

function isPool(db: Db): db is Pool {
  return 'totalCount' in db;
}

async function writeFact(client: Db, m: Parsed): Promise<WriteResult> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('memory-fact:' || $1 || ':' || $2 || ':' || $3))`, [
    m.citizen_id,
    m.subject_ref!,
    m.predicate!,
  ]);
  const existing = await findByCause(client, m);
  if (existing) return { id: existing, created: false };
  const { rows } = await client.query<{ id: string; virtual_time: Date }>(
    `SELECT id, virtual_time FROM memories
      WHERE citizen_id = $1 AND kind = 'fact' AND subject_ref = $2 AND predicate = $3
        AND superseded_by IS NULL AND NOT archived`,
    [m.citizen_id, m.subject_ref!, m.predicate!],
  );
  const current = rows[0];
  const id = randomUUID();
  if (current && current.virtual_time.getTime() > Date.parse(m.virtual_time)) {
    // Fora de ordem: este fato é mais antigo que o vigente; entra já substituído.
    return insertOne(client, m, id, current.id);
  }
  if (current) {
    // FK superseded_by é DEFERRABLE: aponta para o novo antes de ele existir (mesma transação).
    await client.query(`UPDATE memories SET superseded_by = $2 WHERE id = $1`, [current.id, id]);
  }
  return insertOne(client, m, id, null);
}

async function insertOne(db: Db, m: Parsed, id: string, supersededBy: string | null): Promise<WriteResult> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO memories (id, citizen_id, kind, content, summary, source, importance, confidence,
                           subject_ref, predicate, caused_by, virtual_time, superseded_by, moral_weight)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (citizen_id, caused_by, kind, (coalesce(predicate, '')), (coalesce(subject_ref, '')))
       WHERE caused_by IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      id,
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
      supersededBy,
      m.moral_weight,
    ],
  );
  if (rows[0]) return { id: rows[0].id, created: true };
  return { id: (await findByCause(db, m))!, created: false };
}

async function findByCause(db: Db, m: Parsed): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM memories
      WHERE citizen_id = $1 AND caused_by = $2 AND kind = $3
        AND coalesce(predicate, '') = coalesce($4, '') AND coalesce(subject_ref, '') = coalesce($5, '')`,
    [m.citizen_id, m.caused_by, m.kind, m.predicate ?? null, m.subject_ref ?? null],
  );
  return rows[0]?.id;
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

  /**
   * ADR §9.4: fatos vigentes sobre o solicitante (até `factLimit`) e compromissos ativos,
   * consultados À PARTE — não dependem do corte por recência de `active`.
   */
  async aboutRequester(subjectRef: string, factLimit: number): Promise<MemoryRecord[]> {
    const { rows } = await this.db.query<MemoryRow>(
      `(SELECT ${COLUMNS} FROM memories
         WHERE citizen_id = $1 AND kind = 'fact' AND subject_ref = $2
           AND NOT archived AND superseded_by IS NULL AND importance > 0 AND ${SOURCE_SQL}
         ORDER BY importance DESC, virtual_time DESC, id
         LIMIT $3)
       UNION ALL
       (SELECT ${COLUMNS} FROM memories
         WHERE citizen_id = $1 AND kind = 'commitment'
           AND NOT archived AND superseded_by IS NULL AND importance > 0 AND ${SOURCE_SQL}
         ORDER BY virtual_time DESC, id
         LIMIT 20)`,
      [this.citizenId, subjectRef, factLimit],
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
