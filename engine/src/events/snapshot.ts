import type { Pool } from '../db.js';
import { readEvents } from './replay.js';
import type { StoredEvent } from './registry.js';

/**
 * Projeção = estado derivado calculado só a partir de world_events, por uma função
 * pura (estado, evento) → estado. Pode ser recalculada do zero a qualquer momento
 * (replay) ou a partir do último snapshot salvo em world_snapshots.
 * O estado precisa ser serializável em JSON.
 */
export interface Projection<S> {
  name: string;
  initial(): S;
  apply(state: S, event: StoredEvent): S;
}

export interface ProjectionState<S> {
  state: S;
  /** Último ingest_seq incorporado. */
  lastSeq: bigint;
}

/** Aplica os eventos com ingest_seq > from.lastSeq (e <= untilSeq, se dado), em ordem. */
export async function foldEvents<S>(
  pool: Pool,
  projection: Projection<S>,
  from?: ProjectionState<S>,
  untilSeq?: bigint,
): Promise<ProjectionState<S>> {
  let state = from?.state ?? projection.initial();
  let lastSeq = from?.lastSeq ?? 0n;
  for await (const event of readEvents(pool, { afterSeq: lastSeq, ...(untilSeq === undefined ? {} : { untilSeq }) })) {
    state = projection.apply(state, event);
    lastSeq = event.ingest_seq;
  }
  return { state, lastSeq };
}

export async function saveSnapshot<S>(
  pool: Pool,
  projection: Projection<S>,
  current: ProjectionState<S>,
  virtualTime: Date | null = null,
): Promise<void> {
  await pool.query(
    `INSERT INTO world_snapshots (projection, last_ingest_seq, state, virtual_time) VALUES ($1, $2, $3, $4)`,
    [projection.name, current.lastSeq.toString(), JSON.stringify(current.state), virtualTime],
  );
}

export async function latestSnapshot<S>(pool: Pool, projection: Projection<S>): Promise<ProjectionState<S> | undefined> {
  const { rows } = await pool.query<{ state: S; last_ingest_seq: string }>(
    `SELECT state, last_ingest_seq FROM world_snapshots
      WHERE projection = $1 ORDER BY last_ingest_seq DESC, id DESC LIMIT 1`,
    [projection.name],
  );
  const row = rows[0];
  return row ? { state: row.state, lastSeq: BigInt(row.last_ingest_seq) } : undefined;
}

/** Estado atual da projeção: último snapshot (se houver) + eventos posteriores. */
export async function loadProjection<S>(pool: Pool, projection: Projection<S>): Promise<ProjectionState<S>> {
  return foldEvents(pool, projection, await latestSnapshot(pool, projection));
}

// ---------------------------------------------------------------------------
// Projeção de exemplo: presença de jogadores (quem está online e onde)
// ---------------------------------------------------------------------------

export interface PresenceState {
  online: Record<
    string,
    { name: string; coords: { x: number; y: number; z: number } | null; heading: number | null; since: string }
  >;
}

/**
 * player.loaded pode vir sem coords/heading (ped ainda não existe) e é reemitido quando a
 * ponte reinicia (ressincronização): para quem já está online, mantém `since` e a última
 * posição conhecida se o novo evento não trouxer uma.
 */
export const presenceProjection: Projection<PresenceState> = {
  name: 'presence',
  initial: () => ({ online: {} }),
  apply(state, event) {
    switch (event.type) {
      case 'player.loaded': {
        const p = event.payload as StoredEvent<'player.loaded'>['payload'];
        const cur = state.online[p.citizenid];
        return {
          online: {
            ...state.online,
            [p.citizenid]: {
              name: p.name,
              coords: p.coords ?? cur?.coords ?? null,
              heading: p.heading ?? cur?.heading ?? null,
              since: cur?.since ?? event.occurred_at,
            },
          },
        };
      }
      case 'player.position': {
        const p = event.payload as StoredEvent<'player.position'>['payload'];
        const cur = state.online[p.citizenid];
        if (!cur) return state;
        return { online: { ...state.online, [p.citizenid]: { ...cur, coords: p.coords, heading: p.heading } } };
      }
      case 'player.dropped': {
        const p = event.payload as StoredEvent<'player.dropped'>['payload'];
        const { [p.citizenid]: _gone, ...rest } = state.online;
        return { online: rest };
      }
      default:
        return state;
    }
  },
};
