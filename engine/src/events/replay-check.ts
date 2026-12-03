import { isDeepStrictEqual } from 'node:util';
import type { Logger } from 'pino';
import type { Pool } from '../db.js';
import { registerGovernmentEvents } from '../domain/government/player.js';
import type { EventHandlerRegistry } from './registry.js';
import { replayEvents } from './replay.js';
import { foldEvents, presenceProjection, type Projection, type ProjectionState } from './snapshot.js';

/**
 * Projeções conferidas pela ferramenta de replay (npm run replay). Projeção nova entra aqui.
 */
export const REPLAY_PROJECTIONS: readonly Projection<unknown>[] = [presenceProjection as Projection<unknown>];

/**
 * Handlers de domínio que podem ser re-executados (EventHandlerRegistry.on com { replay: true }).
 * O runtime e a ferramenta de replay chamam esta MESMA função, com a mesma configuração, para o
 * replay exercitar o que produção registra. Hoje o único é o vínculo do jogador ao mandato
 * reservado (ADR 0011 §3.5, `government.bind_player`), só com LW_GOV_ENABLED; os demais handlers de
 * domínio têm efeito externo ou dependem de estado fora de world_events, e as projeções acima são o
 * estado derivado conferido.
 */
export interface ReplayableHandlersOptions {
  gov?: { enabled: boolean; playerCitizenId?: string | undefined };
}

export function registerReplayableHandlers(registry: EventHandlerRegistry, opts: ReplayableHandlersOptions = {}): void {
  if (opts.gov?.enabled) registerGovernmentEvents(registry, { playerCitizenId: opts.gov.playerCitizenId });
}

export interface SeqRange {
  /** Exclusivo: último ingest_seq ANTES de `from` (0 se nenhum). */
  afterSeq: bigint;
  /** Inclusivo: último ingest_seq até `to`. */
  untilSeq: bigint;
  eventsInWindow: number;
  eventsUpToTo: number;
}

/**
 * Converte o intervalo de tempo em faixa de ingest_seq, por world_events.received_at.
 *
 * LIMITAÇÃO: received_at é o now() do INÍCIO da transação de ingestão, e o ingest_seq é dado na
 * hora do INSERT. Uma transação longa pode gravar um seq maior com hora menor, então eventos na
 * borda da janela podem cair do lado errado. Para uma janela exata, use --from-seq/--to-seq.
 * (O replay segue a ordem de ingestão, não a hora do jogo: occurred_at não define a janela.)
 */
export async function seqRange(pool: Pool, from: Date, to: Date): Promise<SeqRange> {
  const { rows } = await pool.query<{ after_seq: string | null; until_seq: string | null; in_window: string; up_to: string }>(
    `SELECT (SELECT max(ingest_seq) FROM world_events WHERE received_at < $1) AS after_seq,
            (SELECT max(ingest_seq) FROM world_events WHERE received_at <= $2) AS until_seq,
            (SELECT count(*) FROM world_events WHERE received_at >= $1 AND received_at <= $2) AS in_window,
            (SELECT count(*) FROM world_events WHERE received_at <= $2) AS up_to`,
    [from, to],
  );
  const r = rows[0]!;
  return {
    afterSeq: BigInt(r.after_seq ?? '0'),
    untilSeq: BigInt(r.until_seq ?? '0'),
    eventsInWindow: Number(r.in_window),
    eventsUpToTo: Number(r.up_to),
  };
}

/** Copia world_events com ingest_seq <= untilSeq para a base descartável, mantendo o ingest_seq. */
export async function copyEvents(source: Pool, scratch: Pool, untilSeq: bigint, batchSize = 1000): Promise<number> {
  let after = 0n;
  let copied = 0;
  for (;;) {
    const { rows } = await source.query<{
      id: string;
      ingest_seq: string;
      type: string;
      payload: unknown;
      occurred_at: Date;
      received_at: Date;
      virtual_time: Date | null;
      caused_by: string | null;
    }>(
      `SELECT id, ingest_seq, type, payload, occurred_at, received_at, virtual_time, caused_by
         FROM world_events WHERE ingest_seq > $1 AND ingest_seq <= $2 ORDER BY ingest_seq LIMIT $3`,
      [after.toString(), untilSeq.toString(), batchSize],
    );
    if (rows.length === 0) break;
    await scratch.query(
      `INSERT INTO world_events (id, ingest_seq, type, payload, occurred_at, received_at, virtual_time, caused_by)
       OVERRIDING SYSTEM VALUE
       SELECT * FROM jsonb_to_recordset($1::jsonb)
         AS x(id uuid, ingest_seq bigint, type text, payload jsonb, occurred_at timestamptz, received_at timestamptz,
              virtual_time timestamptz, caused_by text)`,
      [JSON.stringify(rows)],
    );
    copied += rows.length;
    after = BigInt(rows[rows.length - 1]!.ingest_seq);
  }
  return copied;
}

/** Caminhos (até `max`) onde dois estados JSON diferem. Só chaves, nunca valores (podem ter nome). */
export function diffPaths(a: unknown, b: unknown, max = 20, path = '$'): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const out: string[] = [];
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (out.length >= max) break;
      if (!(key in a)) out.push(`${path}.${key} (só na réplica)`);
      else if (!(key in b)) out.push(`${path}.${key} (só na origem)`);
      else out.push(...diffPaths(a[key], b[key], max - out.length, `${path}.${key}`));
    }
    return out;
  }
  return [path];
}

export interface ProjectionCheck {
  projection: string;
  /** Origem, do zero até untilSeq × base descartável (cópia + replayEvents), do zero até untilSeq. */
  replay_matches: boolean;
  replay_diff: string[];
  /** Último snapshot salvo na origem (<= untilSeq) + eventos seguintes × do zero. null = sem snapshot. */
  snapshot_seq: string | null;
  snapshot_matches: boolean | null;
  snapshot_diff: string[];
}

export interface ReplayReport {
  from: string | null;
  to: string | null;
  after_seq: string;
  until_seq: string;
  events_in_window: number;
  events_copied: number;
  replayed_until_seq: string;
  projections: ProjectionCheck[];
  ok: boolean;
}

async function snapshotAtOrBefore<S>(pool: Pool, projection: Projection<S>, untilSeq: bigint): Promise<ProjectionState<S> | undefined> {
  const { rows } = await pool.query<{ state: S; last_ingest_seq: string }>(
    `SELECT state, last_ingest_seq FROM world_snapshots
      WHERE projection = $1 AND last_ingest_seq <= $2 ORDER BY last_ingest_seq DESC, id DESC LIMIT 1`,
    [projection.name, untilSeq.toString()],
  );
  const row = rows[0];
  return row ? { state: row.state, lastSeq: BigInt(row.last_ingest_seq) } : undefined;
}

/**
 * Replay de conferência: copia os eventos até `to` para a base descartável `scratch` (já
 * migrada e vazia), roda `replayEvents` na janela (from, to] com os handlers reexecutáveis e
 * compara as projeções da réplica com as da origem. Também confere o último snapshot salvo
 * na origem contra o cálculo do zero. Nunca escreve na origem.
 */
export async function replayCheck(opts: {
  source: Pool;
  scratch: Pool;
  /** Janela por received_at (ver limitação em seqRange)… */
  from?: Date;
  to?: Date;
  /** …ou por ingest_seq, exata: (afterSeq, untilSeq]. Tem precedência sobre from/to. */
  seq?: { afterSeq: bigint; untilSeq: bigint };
  registry: EventHandlerRegistry;
  logger: Logger;
  projections?: readonly Projection<unknown>[];
}): Promise<ReplayReport> {
  let range: SeqRange;
  if (opts.seq) {
    const { rows } = await opts.source.query<{ n: string }>(
      'SELECT count(*) AS n FROM world_events WHERE ingest_seq > $1 AND ingest_seq <= $2',
      [opts.seq.afterSeq.toString(), opts.seq.untilSeq.toString()],
    );
    range = { ...opts.seq, eventsInWindow: Number(rows[0]!.n), eventsUpToTo: 0 };
  } else if (opts.from && opts.to) {
    range = await seqRange(opts.source, opts.from, opts.to);
  } else {
    throw new Error('replayCheck: informe from/to ou seq');
  }
  const copied = await copyEvents(opts.source, opts.scratch, range.untilSeq);
  const replayed = await replayEvents(opts.scratch, opts.registry, {
    afterSeq: range.afterSeq,
    untilSeq: range.untilSeq,
    logger: opts.logger,
  });

  const checks: ProjectionCheck[] = [];
  for (const projection of opts.projections ?? REPLAY_PROJECTIONS) {
    const sourceFull = await foldEvents(opts.source, projection, undefined, range.untilSeq);
    const replica = await foldEvents(opts.scratch, projection, undefined, range.untilSeq);
    const replayDiff = diffPaths(sourceFull.state, replica.state);
    const snap = await snapshotAtOrBefore(opts.source, projection, range.untilSeq);
    let snapshotDiff: string[] = [];
    if (snap) {
      const fromSnap = await foldEvents(opts.source, projection, snap, range.untilSeq);
      snapshotDiff = diffPaths(sourceFull.state, fromSnap.state);
    }
    checks.push({
      projection: projection.name,
      replay_matches: replayDiff.length === 0,
      replay_diff: replayDiff,
      snapshot_seq: snap ? snap.lastSeq.toString() : null,
      snapshot_matches: snap ? snapshotDiff.length === 0 : null,
      snapshot_diff: snapshotDiff,
    });
  }

  return {
    from: opts.seq ? null : (opts.from?.toISOString() ?? null),
    to: opts.seq ? null : (opts.to?.toISOString() ?? null),
    after_seq: range.afterSeq.toString(),
    until_seq: range.untilSeq.toString(),
    events_in_window: range.eventsInWindow,
    events_copied: copied,
    replayed_until_seq: replayed.toString(),
    projections: checks,
    ok: checks.every((c) => c.replay_matches && c.snapshot_matches !== false),
  };
}
