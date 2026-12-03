import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const TOKEN = 'token-de-teste-com-mais-de-32-caracteres-0123456789';
const auth = { authorization: `Bearer ${TOKEN}` };
const FIXED_VIRTUAL = new Date('2031-05-01T12:00:00.000Z');

let db: TestDatabase;
let app: FastifyInstance;
const registry = new EventHandlerRegistry();
const handled: string[] = [];
let failNext: string | undefined;

const coords = { x: 1.5, y: -2, z: 30 };
const loaded = (id = randomUUID(), citizenid = 'ABC123') => ({
  id,
  type: 'player.loaded',
  occurred_at: '2026-12-03T04:20:00Z',
  payload: { citizenid, name: 'Fulano', phone_number: '555-0101', coords, heading: 90 },
});

async function post(events: unknown[]) {
  return app.inject({ method: 'POST', url: '/v1/bridge/events', headers: auth, payload: { events } });
}

async function countEvents(id: string): Promise<number> {
  const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM world_events WHERE id = $1', [id]);
  return rows[0].n;
}

beforeAll(async () => {
  db = await createTestDatabase('events');
  await runMigrations(db.pool);
  for (const type of ['player.loaded', 'player.dropped', 'player.position', 'phone.message.inbound', 'npc.entity.state'] as const) {
    registry.on(type, 'teste', async (event, ctx) => {
      if (failNext === event.id) throw new Error('falha simulada no handler');
      // O handler grava na mesma transação do evento (verificado abaixo).
      await ctx.client.query(`INSERT INTO memories_probe (event_id) VALUES ($1)`, [event.id]);
      handled.push(event.id);
    });
  }
  await db.pool.query('CREATE TABLE memories_probe (event_id uuid NOT NULL)');
  app = await buildApp({
    config: { LW_BRIDGE_TOKEN: TOKEN },
    pool: db.pool,
    logger: pino({ level: 'silent' }),
    eventRegistry: registry,
    clock: { now: () => FIXED_VIRTUAL, peek: async () => FIXED_VIRTUAL, stamp: async () => FIXED_VIRTUAL } as never,
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

beforeEach(() => {
  handled.length = 0;
  failNext = undefined;
});

describe('POST /v1/bridge/events', () => {
  it('exige token', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/bridge/events', payload: { events: [loaded()] } });
    expect(res.statusCode).toBe(401);
  });

  it('aceita os cinco tipos do contrato e despacha cada um uma vez', async () => {
    const events = [
      loaded(),
      { id: randomUUID(), type: 'player.dropped', occurred_at: '2026-12-03T04:21:00Z', payload: { citizenid: 'ABC123', reason: 'quit' } },
      {
        id: randomUUID(),
        type: 'player.position',
        occurred_at: '2026-12-03T04:21:05.123Z',
        payload: { citizenid: 'ABC123', coords, heading: 10, in_vehicle_net_id: 77 },
      },
      {
        id: randomUUID(),
        type: 'phone.message.inbound',
        occurred_at: '2026-12-03T04:22:00-03:00',
        payload: { from_citizenid: 'ABC123', from_number: '555-0101', to_number: '555-0199', text: 'Carlos, me busca?' },
      },
      {
        id: randomUUID(),
        type: 'npc.entity.state',
        occurred_at: '2026-12-03T04:23:00Z',
        payload: { citizen_id: randomUUID(), task_id: randomUUID(), state: 'arrived', coords, heading: 0 },
      },
    ];
    const res = await post(events);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: events.map((e) => e.id), duplicates: [], rejected: [] });
    expect(handled).toEqual(events.map((e) => e.id));
    const { rows } = await db.pool.query('SELECT virtual_time FROM world_events WHERE id = $1', [events[0]!.id]);
    expect(rows[0].virtual_time.toISOString()).toBe(FIXED_VIRTUAL.toISOString());
  });

  it('mesmo id 2x → 1 linha, segunda resposta em duplicates e handler não roda de novo', async () => {
    const ev = loaded();
    const first = await post([ev]);
    expect(first.json()).toEqual({ accepted: [ev.id], duplicates: [], rejected: [] });
    const second = await post([ev]);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ accepted: [], duplicates: [ev.id], rejected: [] });
    expect(await countEvents(ev.id)).toBe(1);
    expect(handled).toEqual([ev.id]);
  });

  it('id repetido dentro do mesmo lote também é duplicate (inclusive com maiúsculas)', async () => {
    const ev = loaded();
    const res = await post([ev, { ...ev, id: ev.id.toUpperCase() }]);
    expect(res.json()).toEqual({ accepted: [ev.id], duplicates: [ev.id.toUpperCase()], rejected: [] });
    expect(await countEvents(ev.id)).toBe(1);
  });

  it('payload inválido, tipo desconhecido e envelope ruim → rejected, nada gravado', async () => {
    const badPayload = { ...loaded(), payload: { citizenid: 'X', coords: { x: 'a' } } };
    const unknown = { ...loaded(), type: 'player.teleported' };
    const noId = { ...loaded(), id: undefined };
    const badDate = { ...loaded(), occurred_at: 'ontem' };
    const good = loaded();
    const res = await post([badPayload, unknown, noId, badDate, good]);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.accepted).toEqual([good.id]);
    expect(body.duplicates).toEqual([]);
    expect(body.rejected).toHaveLength(4);
    expect(body.rejected[0]).toMatchObject({ id: badPayload.id, reason: expect.stringMatching(/^invalid_payload/) });
    expect(body.rejected[1]).toMatchObject({ id: unknown.id, reason: 'unknown_type: player.teleported' });
    expect(body.rejected[2]).toMatchObject({ id: null, reason: expect.stringMatching(/^invalid_envelope/) });
    expect(body.rejected[3]).toMatchObject({ id: badDate.id, reason: expect.stringMatching(/occurred_at/) });
    for (const e of [badPayload, unknown, badDate]) expect(await countEvents(e.id)).toBe(0);
    expect(handled).toEqual([good.id]);
  });

  it('player.loaded sem coords/heading e com phone_number "" é aceito; "" vira null no payload gravado', async () => {
    const ev = {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: '2026-12-03T04:20:00Z',
      payload: { citizenid: 'SEMFONE1', name: 'Sem Fone', phone_number: '' },
    };
    expect((await post([ev])).json().accepted).toEqual([ev.id]);
    const { rows } = await db.pool.query('SELECT payload FROM world_events WHERE id = $1', [ev.id]);
    expect(rows[0].payload).toEqual({ citizenid: 'SEMFONE1', name: 'Sem Fone', phone_number: null });
    // phone_number ausente continua inválido (contrato: sempre presente)
    const missing = { ...ev, id: randomUUID(), payload: { citizenid: 'X', name: 'X' } };
    expect((await post([missing])).json().rejected[0].id).toBe(missing.id);
  });

  it('player.loaded reemitido (novo id, mesmo citizenid) é aceito como ressincronização', async () => {
    const a = loaded(randomUUID(), 'RESYNC1');
    const b = loaded(randomUUID(), 'RESYNC1');
    expect((await post([a])).json().accepted).toEqual([a.id]);
    expect((await post([b])).json().accepted).toEqual([b.id]);
  });

  it('npc.entity.state com state fora da lista é rejeitado', async () => {
    const ev = {
      id: randomUUID(),
      type: 'npc.entity.state',
      occurred_at: '2026-12-03T04:23:00Z',
      payload: { citizen_id: randomUUID(), task_id: randomUUID(), state: 'voando', coords, heading: 0 },
    };
    expect((await post([ev])).json().rejected[0].id).toBe(ev.id);
  });

  it('corpo fora do formato → 400', async () => {
    for (const payload of [{}, { events: [] }, { events: 'x' }]) {
      const res = await app.inject({ method: 'POST', url: '/v1/bridge/events', headers: auth, payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('falha no handler → 503, evento e efeitos revertidos; reenvio aceita e os anteriores voltam como duplicates', async () => {
    const a = loaded();
    const b = loaded();
    failNext = b.id;
    const res = await post([a, b]);
    expect(res.statusCode).toBe(503);
    expect(await countEvents(a.id)).toBe(1);
    expect(await countEvents(b.id)).toBe(0);
    const probe = await db.pool.query('SELECT count(*)::int AS n FROM memories_probe WHERE event_id = $1', [b.id]);
    expect(probe.rows[0].n).toBe(0);

    failNext = undefined;
    const retry = await post([a, b]);
    expect(retry.json()).toEqual({ accepted: [b.id], duplicates: [a.id], rejected: [] });
    const probe2 = await db.pool.query('SELECT count(*)::int AS n FROM memories_probe WHERE event_id = ANY($1)', [[a.id, b.id]]);
    expect(probe2.rows[0].n).toBe(2);
  });

  it('atribui ingest_seq crescente na ordem de aceitação', async () => {
    const evs = [loaded(), loaded(), loaded()];
    await post(evs);
    const { rows } = await db.pool.query<{ id: string }>(
      'SELECT id FROM world_events WHERE id = ANY($1) ORDER BY ingest_seq',
      [evs.map((e) => e.id)],
    );
    expect(rows.map((r) => r.id)).toEqual(evs.map((e) => e.id));
  });
});
