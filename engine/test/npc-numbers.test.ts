import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const TOKEN = 'token-de-teste-com-mais-de-32-caracteres-npc-numbers';

let db: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  db = await createTestDatabase('npcnumbers');
  await runMigrations(db.pool);
  app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool: db.pool, logger: pino({ level: 'silent' }) });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe('GET /v1/bridge/npc-numbers', () => {
  it('401 sem token e com token errado', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/bridge/npc-numbers' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
    const wrong = await app.inject({
      method: 'GET',
      url: '/v1/bridge/npc-numbers',
      headers: { authorization: 'Bearer errado' },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('lista vazia antes do seed', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/bridge/npc-numbers',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ numbers: [] });
  });

  it('lista o Carlos (e a esposa) com token, conforme CONTRACT §4', async () => {
    await seedCarlos(db.pool);
    // NPC morto e jogador não aparecem.
    await insertNpc(db.pool, { first_name: 'Morto', phone_number: '5550199999', status: 'dead' });
    await db.pool.query(
      `INSERT INTO citizens (kind, first_name, phone_number, qbox_citizenid) VALUES ('player', 'Jogador', '4155550000', 'QBX00001')`,
    );

    const res = await app.inject({
      method: 'GET',
      url: '/v1/bridge/npc-numbers',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      numbers: [
        { number: SEED_PHONES.carlos, citizen_id: SEED_IDS.citizens.carlos, display_name: 'Carlos Ramos' },
        { number: SEED_PHONES.marta, citizen_id: SEED_IDS.citizens.marta, display_name: 'Marta Ramos' },
      ],
    });
  });

  it('não quebra as outras rotas da ponte (ping e 404 do escopo)', async () => {
    const ping = await app.inject({ method: 'GET', url: '/v1/bridge/ping', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ping.statusCode).toBe(200);
    const missing = await app.inject({ method: 'GET', url: '/v1/bridge/nao-existe' });
    expect(missing.statusCode).toBe(401);
  });
});
