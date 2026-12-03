import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { extractBearer } from '../src/http/plugins/bridge-auth.js';
import { runMigrations } from '../src/migrate.js';
import { ENGINE_VERSION } from '../src/version.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const TOKEN = 'token-de-teste-com-mais-de-32-caracteres-0123456789';

let db: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  db = await createTestDatabase('http');
  await runMigrations(db.pool);
  app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool: db.pool, logger: pino({ level: 'silent' }) });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe('GET /v1/health', () => {
  it('responde 200 sem token com ok/version/virtual_time', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.version).toBe(ENGINE_VERSION);
    expect(new Date(body.virtual_time).toISOString()).toBe(body.virtual_time);
  });
});

describe('autenticação /v1/bridge/*', () => {
  it('401 sem token', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/bridge/ping' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer/);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('401 com token errado, prefixo do token ou esquema errado', async () => {
    for (const authorization of [
      'Bearer errado',
      `Bearer ${TOKEN.slice(0, -1)}`,
      `Bearer ${TOKEN}x`,
      `Basic ${TOKEN}`,
      TOKEN,
      'Bearer ',
    ]) {
      const res = await app.inject({ method: 'GET', url: '/v1/bridge/ping', headers: { authorization } });
      expect(res.statusCode, authorization).toBe(401);
    }
  });

  it('401 também em rota inexistente sob /v1/bridge (não vaza 404 sem token)', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/bridge/nao-existe', payload: {} });
    expect(res.statusCode).toBe(401);
    const authed = await app.inject({
      method: 'POST',
      url: '/v1/bridge/nao-existe',
      payload: {},
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(authed.statusCode).toBe(404);
  });

  it('200 com token correto', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/bridge/ping',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, pong: true });
  });

  it('esquema Bearer não diferencia maiúsculas', () => {
    expect(extractBearer(`bearer ${TOKEN}`)).toBe(TOKEN);
    expect(extractBearer(undefined)).toBeUndefined();
    expect(extractBearer('Bearer a b')).toBeUndefined();
  });
});

describe('config', () => {
  const valid = {
    LW_DATABASE_URL: 'postgres://u:p@127.0.0.1:55432/db',
    LW_REDIS_URL: 'redis://127.0.0.1:56379/0',
    LW_BRIDGE_TOKEN: TOKEN,
  };

  it('aplica padrões (porta 4100, time scale 1)', () => {
    const c = loadConfig(valid);
    expect(c.LW_PORT).toBe(4100);
    expect(c.LW_TIME_SCALE).toBe(1);
    expect(c.LW_HOST).toBe('127.0.0.1');
  });

  it('converte valores numéricos do ambiente', () => {
    const c = loadConfig({ ...valid, LW_PORT: '5000', LW_TIME_SCALE: '6' });
    expect(c.LW_PORT).toBe(5000);
    expect(c.LW_TIME_SCALE).toBe(6);
  });

  it('rejeita token curto, URL inválida e time scale não positivo sem ecoar segredos', () => {
    expect(() => loadConfig({ ...valid, LW_BRIDGE_TOKEN: 'curto' })).toThrow(/LW_BRIDGE_TOKEN/);
    expect(() => loadConfig({ ...valid, LW_DATABASE_URL: 'mysql://x' })).toThrow(/LW_DATABASE_URL/);
    expect(() => loadConfig({ ...valid, LW_TIME_SCALE: '0' })).toThrow(/LW_TIME_SCALE/);
    let message = '';
    try {
      loadConfig({ ...valid, LW_BRIDGE_TOKEN: 'segredo-curto' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/LW_BRIDGE_TOKEN/);
    expect(message).not.toContain('segredo-curto');
  });

  it('recusa o token de exemplo do .env.example e outros placeholders', () => {
    const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
    const exampleToken = /^LW_BRIDGE_TOKEN=(.*)$/m.exec(example)?.[1]?.trim();
    expect(exampleToken).toBeTruthy();
    expect(() => loadConfig({ ...valid, LW_BRIDGE_TOKEN: exampleToken })).toThrow(/valor de exemplo/);
    expect(() => loadConfig({ ...valid, LW_BRIDGE_TOKEN: 'changeme-changeme-changeme-changeme-1234' })).toThrow(
      /valor de exemplo/,
    );
    expect(() => loadConfig({ ...valid, LW_BRIDGE_TOKEN: 'a'.repeat(40) })).toThrow(/pouca variedade/);
    expect(() => loadConfig({ ...valid, LW_BRIDGE_TOKEN: 'abc def ghi jkl mno pqr stu vwx yz012' })).toThrow(/espaços/);
    expect(() =>
      loadConfig({ ...valid, LW_BRIDGE_TOKEN: '9f2c4e1a7b3d8f6e0a5c2b9d4e7f1a3c6b8d0e2f4a6c8e1b3d5f7a9c0e2b4d6f' }),
    ).not.toThrow();
  });
});
