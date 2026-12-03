import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { replayEvents } from '../src/events/replay.js';
import { foldEvents, latestSnapshot, loadProjection, presenceProjection, saveSnapshot } from '../src/events/snapshot.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
let db: TestDatabase;

const coords = (x: number) => ({ x, y: 0, z: 0 });
const ev = (type: string, payload: object) => ({ id: randomUUID(), type, occurred_at: new Date().toISOString(), payload });
const loaded = (cid: string, x = 0) => ev('player.loaded', { citizenid: cid, name: cid, phone_number: '555', coords: coords(x), heading: 0 });
const moved = (cid: string, x: number) => ev('player.position', { citizenid: cid, coords: coords(x), heading: 0 });
const dropped = (cid: string) => ev('player.dropped', { citizenid: cid, reason: 'quit' });

// Projeção "materializada" de teste: última posição conhecida por jogador numa tabela.
const registry = new EventHandlerRegistry();
const sideEffects: string[] = [];
registry.on(
  'player.position',
  'ultima_posicao',
  async (e, ctx) => {
    await ctx.client.query(
      `INSERT INTO last_position (citizenid, x, ingest_seq) VALUES ($1, $2, $3)
       ON CONFLICT (citizenid) DO UPDATE SET x = EXCLUDED.x, ingest_seq = EXCLUDED.ingest_seq`,
      [e.payload.citizenid, e.payload.coords.x, e.ingest_seq.toString()],
    );
  },
  { replay: true },
);
// Handler com "efeito externo": não pode rodar no replay.
registry.on('player.position', 'efeito_externo', async (e) => {
  sideEffects.push(e.id);
});

async function ingest(events: object[]) {
  const r = await ingestEvents({ pool: db.pool, registry, logger }, events);
  expect(r.rejected).toEqual([]);
  return r;
}

async function lastPositions() {
  const { rows } = await db.pool.query('SELECT citizenid, x, ingest_seq FROM last_position ORDER BY citizenid');
  return rows;
}

beforeAll(async () => {
  db = await createTestDatabase('replay');
  await runMigrations(db.pool);
  await db.pool.query('CREATE TABLE last_position (citizenid text PRIMARY KEY, x double precision NOT NULL, ingest_seq bigint NOT NULL)');
});

afterAll(async () => {
  await db?.drop();
});

describe('replay de world_events', () => {
  it('reconstrói o estado derivado apagado, só com handlers replayáveis', async () => {
    await ingest([loaded('A'), moved('A', 1), loaded('B', 5), moved('A', 2), moved('B', 6), moved('A', 3)]);
    const live = await lastPositions();
    expect(live.map((r) => [r.citizenid, r.x])).toEqual([
      ['A', 3],
      ['B', 6],
    ]);
    const effectsBefore = sideEffects.length;

    await db.pool.query('TRUNCATE last_position');
    const last = await replayEvents(db.pool, registry, { logger });
    expect(await lastPositions()).toEqual(live);
    expect(sideEffects.length).toBe(effectsBefore); // efeito externo não repetiu
    const { rows } = await db.pool.query('SELECT max(ingest_seq)::text AS m FROM world_events');
    expect(last.toString()).toBe(rows[0].m);
  });

  it('replay parcial (afterSeq/untilSeq) e paginação respeitam a ordem de ingestão', async () => {
    await db.pool.query('TRUNCATE last_position');
    const { rows } = await db.pool.query<{ s: string }>(
      `SELECT ingest_seq::text AS s FROM world_events WHERE type = 'player.position' ORDER BY ingest_seq`,
    );
    // até o 2º evento de posição, com páginas de 1
    await replayEvents(db.pool, registry, { logger, untilSeq: BigInt(rows[1]!.s), batchSize: 1 });
    expect((await lastPositions()).map((r) => [r.citizenid, r.x])).toEqual([['A', 2]]);
  });
});

describe('projeção + snapshot', () => {
  it('snapshot + eventos posteriores = fold do zero', async () => {
    const before = await foldEvents(db.pool, presenceProjection);
    expect(Object.keys(before.state.online).sort()).toEqual(['A', 'B']);
    expect(before.state.online.A!.coords!.x).toBe(3);

    await saveSnapshot(db.pool, presenceProjection, before, new Date('2030-01-01T00:00:00Z'));
    const snap = await latestSnapshot(db.pool, presenceProjection);
    expect(snap?.lastSeq).toBe(before.lastSeq);

    await ingest([dropped('B'), loaded('C', 9), moved('C', 10)]);
    const fromSnapshot = await loadProjection(db.pool, presenceProjection);
    const fromScratch = await foldEvents(db.pool, presenceProjection);
    expect(fromSnapshot).toEqual(fromScratch);
    expect(Object.keys(fromScratch.state.online).sort()).toEqual(['A', 'C']);
    expect(fromScratch.state.online.C!.coords!.x).toBe(10);
  });

  it('posição de jogador não carregado é ignorada', async () => {
    await ingest([moved('Z', 1)]);
    const s = await loadProjection(db.pool, presenceProjection);
    expect(s.state.online.Z).toBeUndefined();
  });
});

describe('presença: ressincronização de player.loaded', () => {
  it('player.loaded reemitido sem coords mantém since e última posição', async () => {
    const before = (await loadProjection(db.pool, presenceProjection)).state.online.A!;
    await ingest([ev('player.loaded', { citizenid: 'A', name: 'A', phone_number: '' })]);
    const after = (await loadProjection(db.pool, presenceProjection)).state.online.A!;
    expect(after.since).toBe(before.since);
    expect(after.coords).toEqual(before.coords);
  });

  it('primeiro player.loaded sem coords deixa posição nula até o primeiro player.position', async () => {
    await ingest([ev('player.loaded', { citizenid: 'N', name: 'N', phone_number: '555-1' })]);
    expect((await loadProjection(db.pool, presenceProjection)).state.online.N!.coords).toBeNull();
    await ingest([moved('N', 4)]);
    expect((await loadProjection(db.pool, presenceProjection)).state.online.N!.coords).toEqual(coords(4));
  });
});
