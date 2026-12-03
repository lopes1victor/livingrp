import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyBridgeMoneyResult,
  ensureCitizenAccount,
  issueFromWorld,
  requestChargePlayer,
} from '../src/domain/ledger/index.js';
import { enqueueCommand } from '../src/commands/outbox.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const BRIDGE_TOKEN = 'token-da-ponte-de-teste-com-mais-de-32-caracteres';
const ADMIN_TOKEN = 'token-do-admin-de-teste-com-mais-de-32-caracteres-xyz';
const VT = new Date('2026-12-03T12:00:00Z');
const CARLOS = SEED_IDS.citizens.carlos;

let db: TestDatabase;
let app: FastifyInstance;
let carlosAccount: string;

const asAdmin = { authorization: `Bearer ${ADMIN_TOKEN}` };

async function adminActions(targetId: string) {
  const { rows } = await db.pool.query<{ action: string; operator: string; caused_by: string; note: string; changed: boolean; detail: Record<string, unknown> }>(
    'SELECT action, operator, caused_by, note, changed, detail FROM admin_actions WHERE target_id = $1 ORDER BY id',
    [targetId],
  );
  return rows;
}

async function countTransactions(): Promise<number> {
  const { rows } = await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM ledger_transactions');
  return Number(rows[0]!.n);
}

/** Cria um pedido de cobrança e o deixa 'uncertain' (a ponte não soube dizer se cobrou). */
async function uncertainCharge(): Promise<string> {
  const { request } = await requestChargePlayer(db.pool, {
    idempotency_key: `admin-test-${randomUUID()}`,
    citizenid: 'QBX00001',
    account: { account_id: carlosAccount },
    amount_cents: 2500,
    reason: 'Corrida até o aeroporto',
    caused_by: `task:${randomUUID()}`,
    virtual_time: VT,
  });
  const result = await applyBridgeMoneyResult(db.pool, {
    request_id: request.id,
    status: 'failed',
    detail: 'adapter_error',
    data: { charged: false, uncertain: true },
  });
  expect(result.outcome).toBe('uncertain');
  return request.id;
}

beforeAll(async () => {
  db = await createTestDatabase('admin');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  const account = await ensureCitizenAccount(db.pool, CARLOS);
  carlosAccount = account.id;
  await issueFromWorld(db.pool, {
    idempotency_key: 'admin-test:fund',
    description: 'patrimônio inicial',
    caused_by: 'seed:teste',
    virtual_time: VT,
    account: { account_id: carlosAccount },
    amount_cents: 100_000,
  });
  await db.pool.query(
    `INSERT INTO citizens (kind, first_name, phone_number, qbox_citizenid) VALUES ('player', 'Jogador', '4155550000', 'QBX00001')`,
  );
  app = await buildApp({
    config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: ADMIN_TOKEN },
    pool: db.pool,
    logger: pino({ level: 'silent' }),
    // Os testes de 401 erram o token de propósito muitas vezes; o freio tem teste próprio.
    adminRateLimit: { windowMs: 60_000, maxRequests: 10_000, maxAuthFailures: 10_000 },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe('autenticação do painel', () => {
  const routes = [
    ['GET', '/v1/admin/citizens'],
    ['GET', `/v1/admin/citizens/${CARLOS}`],
    ['GET', '/v1/admin/accounts'],
    ['GET', '/v1/admin/money-requests'],
    ['POST', `/v1/admin/money-requests/${randomUUID()}/resolve`],
    ['POST', `/v1/admin/citizens/${CARLOS}/position`],
  ] as const;

  it('401 sem token em todas as rotas', async () => {
    for (const [method, url] of routes) {
      const res = await app.inject({ method, url, ...(method === 'POST' ? { payload: {} } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json()).toEqual({ error: 'unauthorized' });
      expect(res.headers['www-authenticate']).toContain('livingworld-admin');
    }
  });

  it('o token da ponte não serve no admin', async () => {
    for (const [method, url] of routes) {
      const res = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('o token do admin não serve na ponte', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/bridge/npc-numbers', headers: asAdmin });
    expect(res.statusCode).toBe(401);
  });

  it('token errado e esquema diferente de Bearer dão 401', async () => {
    const wrong = await app.inject({ method: 'GET', url: '/v1/admin/citizens', headers: { authorization: `Bearer ${ADMIN_TOKEN}x` } });
    expect(wrong.statusCode).toBe(401);
    const basic = await app.inject({ method: 'GET', url: '/v1/admin/citizens', headers: { authorization: `Basic ${ADMIN_TOKEN}` } });
    expect(basic.statusCode).toBe(401);
  });

  it('buildApp recusa token admin igual ao da ponte', async () => {
    await expect(
      buildApp({
        config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: BRIDGE_TOKEN },
        pool: db.pool,
        logger: pino({ level: 'silent' }),
      }),
    ).rejects.toThrow(/diferente de LW_BRIDGE_TOKEN/);
  });

  it('freio por IP: tokens errados demais bloqueiam só quem erra; excesso de requisições válidas dá 429', async () => {
    let now = 1_000_000;
    const limited = await buildApp({
      config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: ADMIN_TOKEN },
      pool: db.pool,
      logger: pino({ level: 'silent' }),
      adminRateLimit: { windowMs: 60_000, maxRequests: 15, maxAuthFailures: 10, now: () => now },
    });
    try {
      const get = (authorization?: string) =>
        limited.inject({ method: 'GET', url: '/v1/admin/places', headers: authorization ? { authorization } : {} });
      for (let i = 0; i < 10; i++) expect((await get('Bearer errado')).statusCode).toBe(401);
      // Depois de 10 falhas o IP está bloqueado para token errado ou ausente...
      const blocked = await get('Bearer errado');
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toEqual({ error: 'rate_limited' });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect((await get()).statusCode).toBe(429);
      // ...mas o token certo ainda dá 200; só as requisições válidas contam para o limite geral.
      for (let i = 0; i < 15; i++) expect((await get(`Bearer ${ADMIN_TOKEN}`)).statusCode).toBe(200);
      expect((await get(`Bearer ${ADMIN_TOKEN}`)).statusCode).toBe(429);

      now += 60_001; // nova janela: falhas e requisições zeradas
      expect((await get('Bearer errado')).statusCode).toBe(401);
      expect((await get(`Bearer ${ADMIN_TOKEN}`)).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it('freio por IP com os limites padrão: 312 tentativas erradas não trancam o token certo', async () => {
    const limited = await buildApp({
      config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: ADMIN_TOKEN },
      pool: db.pool,
      logger: pino({ level: 'silent' }),
    });
    try {
      const get = (authorization: string) =>
        limited.inject({ method: 'GET', url: '/v1/admin/places', headers: { authorization } });
      const codes = new Set<number>();
      for (let i = 0; i < 312; i++) codes.add((await get('Bearer errado')).statusCode);
      expect(codes).toEqual(new Set([401, 429]));
      expect((await get(`Bearer ${ADMIN_TOKEN}`)).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it('sem LW_ADMIN_TOKEN o painel não existe (404)', async () => {
    const off = await buildApp({ config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN }, pool: db.pool, logger: pino({ level: 'silent' }) });
    try {
      expect((await off.inject({ method: 'GET', url: '/v1/admin/citizens', headers: asAdmin })).statusCode).toBe(404);
      expect((await off.inject({ method: 'GET', url: '/admin' })).statusCode).toBe(404);
    } finally {
      await off.close();
    }
  });
});

describe('UI estática', () => {
  it('serve /admin com CSP restrita e sem dado nenhum do banco', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain('/admin/admin.js');
    expect(res.body).not.toContain('Carlos');
    const js = await app.inject({ method: 'GET', url: '/admin/admin.js' });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toContain('javascript');
    expect(js.body).not.toContain('innerHTML');
  });
});

describe('leitura', () => {
  it('lista cidadãos com posição, emprego e veículo', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/citizens?kind=npc', headers: asAdmin });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body.total).toBe(3);
    const carlos = body.items.find((c: { id: string }) => c.id === CARLOS);
    expect(carlos).toMatchObject({ display_name: 'Carlos Ramos', kind: 'npc', status: 'alive' });
    expect(carlos.occupation).toMatchObject({ title: expect.any(String) });
    expect(carlos.vehicles).toEqual([expect.objectContaining({ id: SEED_IDS.carlosVehicle })]);
    expect(carlos.logical_position).toMatchObject({ kind: expect.any(String) });
  });

  it('busca por nome e valida a query', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/citizens?q=marta', headers: asAdmin });
    expect(res.json().items.map((c: { id: string }) => c.id)).toEqual([SEED_IDS.citizens.marta]);
    const bad = await app.inject({ method: 'GET', url: '/v1/admin/citizens?limit=0', headers: asAdmin });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('invalid_input');
  });

  it('ficha do cidadão com contas e saldo; 404 e 400 nos ids', async () => {
    const res = await app.inject({ method: 'GET', url: `/v1/admin/citizens/${CARLOS}`, headers: asAdmin });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.citizen.id).toBe(CARLOS);
    expect(typeof body.occupations[0].salary_cents).toBe('number');
    expect(body.accounts).toEqual([expect.objectContaining({ id: carlosAccount, balance_cents: expect.any(Number) })]);
    expect((await app.inject({ method: 'GET', url: `/v1/admin/citizens/${randomUUID()}`, headers: asAdmin })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/citizens/nao-e-uuid', headers: asAdmin })).statusCode).toBe(400);
  });

  it('contas com saldo e extrato', async () => {
    const list = await app.inject({ method: 'GET', url: '/v1/admin/accounts?owner_kind=citizen', headers: asAdmin });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual([
      expect.objectContaining({ id: carlosAccount, owner_name: 'Carlos Ramos', balance_cents: 100_000, available_cents: 100_000 }),
    ]);
    const st = await app.inject({ method: 'GET', url: `/v1/admin/accounts/${carlosAccount}/statement`, headers: asAdmin });
    expect(st.statusCode).toBe(200);
    expect(st.json().balance.balance_cents).toBe(100_000);
    expect(st.json().lines[0]).toMatchObject({ amount_cents: 100_000, caused_by: 'seed:teste' });
    const missing = await app.inject({ method: 'GET', url: `/v1/admin/accounts/${randomUUID()}/statement`, headers: asAdmin });
    expect(missing.statusCode).toBe(404);
  });

  it("money_requests: 'uncertain' primeiro e contados", async () => {
    const id = await uncertainCharge();
    const res = await app.inject({ method: 'GET', url: '/v1/admin/money-requests', headers: asAdmin });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.uncertain_total).toBeGreaterThanOrEqual(1);
    expect(body.items[0]).toMatchObject({ status: 'uncertain', amount_cents: 2500 });
    const one = await app.inject({ method: 'GET', url: `/v1/admin/money-requests/${id}`, headers: asAdmin });
    expect(one.json().request).toMatchObject({ id, status: 'uncertain', bridge_data: { uncertain: true } });
  });
});

describe('conciliar money_request uncertain', () => {
  it('confirma com causa admin:<operador>, uma vez só (idempotente)', async () => {
    const id = await uncertainCharge();
    const before = await countTransactions();
    const url = `/v1/admin/money-requests/${id}/resolve`;
    const payload = { operator: 'Ana', resolution: 'confirmed', note: 'conferi o banco do jogador no Qbox' };

    const first = await app.inject({ method: 'POST', url, headers: asAdmin, payload });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      changed: true,
      request: { status: 'confirmed', resolution_caused_by: 'admin:ana' },
      transaction: { caused_by: 'admin:ana' },
    });
    expect(await countTransactions()).toBe(before + 1);

    const again = await app.inject({ method: 'POST', url, headers: asAdmin, payload });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ changed: false, request: { status: 'confirmed' } });
    expect(await countTransactions()).toBe(before + 1);

    const opposite = await app.inject({ method: 'POST', url, headers: asAdmin, payload: { ...payload, resolution: 'failed' } });
    expect(opposite.statusCode).toBe(409);
    expect(await countTransactions()).toBe(before + 1);

    // Auditoria no banco: a ação e a repetição; a resolução recusada (409) não deixa linha.
    const actions = await adminActions(id);
    expect(actions).toEqual([
      expect.objectContaining({
        action: 'money_request.resolve',
        operator: 'ana',
        caused_by: 'admin:ana',
        note: 'conferi o banco do jogador no Qbox',
        changed: true,
        detail: expect.objectContaining({ resolution: 'confirmed', transaction_id: first.json().transaction.id }),
      }),
      expect.objectContaining({ action: 'money_request.resolve', changed: false }),
    ]);
    await expect(db.pool.query(`UPDATE admin_actions SET note = 'apagado' WHERE target_id = $1`, [id])).rejects.toThrow(
      /só de inserção/,
    );
    await expect(db.pool.query('DELETE FROM admin_actions WHERE target_id = $1', [id])).rejects.toThrow(/só de inserção/);
  });

  it('falha sem lançar nada e libera a reserva', async () => {
    const id = await uncertainCharge();
    const before = await countTransactions();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/admin/money-requests/${id}/resolve`,
      headers: asAdmin,
      payload: { operator: 'ana', resolution: 'failed', note: 'o Qbox não mostra a cobrança' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ changed: true, transaction: null, request: { status: 'failed', resolution_caused_by: 'admin:ana' } });
    expect(await countTransactions()).toBe(before);
  });

  it('400 sem operador ou sem nota; 404 para pedido inexistente', async () => {
    const id = await uncertainCharge();
    const url = `/v1/admin/money-requests/${id}/resolve`;
    for (const payload of [
      { resolution: 'confirmed', note: 'x' },
      { operator: 'ana', resolution: 'confirmed' },
      { operator: 'Ana Maria', resolution: 'confirmed', note: 'x' },
      { operator: 'ana', resolution: 'talvez', note: 'x' },
    ]) {
      const res = await app.inject({ method: 'POST', url, headers: asAdmin, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const missing = await app.inject({
      method: 'POST',
      url: `/v1/admin/money-requests/${randomUUID()}/resolve`,
      headers: asAdmin,
      payload: { operator: 'ana', resolution: 'confirmed', note: 'x' },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('corrigir posição de cidadão', () => {
  it('salto direto autorizado, com causa admin:<operador> no histórico; repetir não grava de novo', async () => {
    const detail = (await app.inject({ method: 'GET', url: `/v1/admin/citizens/${CARLOS}`, headers: asAdmin })).json();
    const from = detail.citizen.logical_position;
    const to = { kind: 'at_place', place_id: SEED_IDS.places.cityHall };
    const url = `/v1/admin/citizens/${CARLOS}/position`;
    const payload = { operator: 'ana', to, expected_from: from, note: 'NPC preso fora do mapa' };

    const first = await app.inject({ method: 'POST', url, headers: asAdmin, payload });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      changed: true,
      caused_by: 'admin:ana',
      citizen: { logical_position: to, position_caused_by: 'admin:ana' },
    });

    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM citizen_position_log WHERE citizen_id = $1 AND caused_by = 'admin:ana'`,
      [CARLOS],
    );
    expect(Number(rows[0]!.n)).toBe(1);

    // Mesmo pedido de novo (expected_from agora velho): nada muda, sem erro, sem histórico novo.
    const again = await app.inject({ method: 'POST', url, headers: asAdmin, payload });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ changed: false });
    const after = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM citizen_position_log WHERE citizen_id = $1 AND caused_by = 'admin:ana'`,
      [CARLOS],
    );
    expect(Number(after.rows[0]!.n)).toBe(1);

    // A nota fica no banco (admin_actions), com a posição de antes e de depois.
    const actions = await adminActions(CARLOS);
    expect(actions).toEqual([
      expect.objectContaining({
        action: 'citizen.position',
        operator: 'ana',
        caused_by: 'admin:ana',
        note: 'NPC preso fora do mapa',
        changed: true,
        detail: expect.objectContaining({ from, to }),
      }),
      expect.objectContaining({ action: 'citizen.position', changed: false, note: 'NPC preso fora do mapa' }),
    ]);
  });

  it('auditoria na mesma transação: se a linha de admin_actions falha, a posição não muda', async () => {
    const before = (await app.inject({ method: 'GET', url: `/v1/admin/citizens/${CARLOS}`, headers: asAdmin })).json();
    const logCount = async () =>
      Number(
        (await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM citizen_position_log WHERE citizen_id = $1', [CARLOS]))
          .rows[0]!.n,
      );
    const logBefore = await logCount();
    await db.pool.query(`
      CREATE FUNCTION test_fail_admin_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'auditoria indisponível (teste)'; END $$;
      CREATE TRIGGER test_fail_admin_audit BEFORE INSERT ON admin_actions
        FOR EACH ROW WHEN (NEW.note = 'falha-auditoria') EXECUTE FUNCTION test_fail_admin_audit();
    `);
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/admin/citizens/${CARLOS}/position`,
        headers: asAdmin,
        payload: {
          operator: 'ana',
          to: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
          expected_from: before.citizen.logical_position,
          note: 'falha-auditoria',
        },
      });
      expect(res.statusCode).toBe(500);
    } finally {
      await db.pool.query('DROP TRIGGER test_fail_admin_audit ON admin_actions; DROP FUNCTION test_fail_admin_audit()');
    }
    const after = (await app.inject({ method: 'GET', url: `/v1/admin/citizens/${CARLOS}`, headers: asAdmin })).json();
    expect(after.citizen.logical_position).toEqual(before.citizen.logical_position);
    expect(await logCount()).toBe(logBefore);
    expect((await adminActions(CARLOS)).some((a) => a.note === 'falha-auditoria')).toBe(false);
  });

  it('posição mudou desde que o operador olhou: 409', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/admin/citizens/${CARLOS}/position`,
      headers: asAdmin,
      payload: {
        operator: 'ana',
        to: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
        expected_from: { kind: 'at_place', place_id: SEED_IDS.places.ramosHome },
        note: 'tela antiga',
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('position_conflict');
  });

  it('recusa jogador, lugar inexistente, posição inválida e cidadão inexistente', async () => {
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'player' LIMIT 1`);
    const player = await app.inject({
      method: 'POST',
      url: `/v1/admin/citizens/${rows[0]!.id}/position`,
      headers: asAdmin,
      payload: { operator: 'ana', to: { kind: 'at_place', place_id: SEED_IDS.places.cityHall }, note: 'x' },
    });
    expect(player.statusCode).toBe(400);

    const unknownPlace = await app.inject({
      method: 'POST',
      url: `/v1/admin/citizens/${CARLOS}/position`,
      headers: asAdmin,
      payload: { operator: 'ana', to: { kind: 'at_place', place_id: randomUUID() }, note: 'x' },
    });
    expect(unknownPlace.statusCode).toBe(400);

    const invalid = await app.inject({
      method: 'POST',
      url: `/v1/admin/citizens/${CARLOS}/position`,
      headers: asAdmin,
      payload: { operator: 'ana', to: { kind: 'teleporte' }, note: 'x' },
    });
    expect(invalid.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'POST',
      url: `/v1/admin/citizens/${randomUUID()}/position`,
      headers: asAdmin,
      payload: { operator: 'ana', to: { kind: 'at_place', place_id: SEED_IDS.places.cityHall }, note: 'x' },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('eventos, tarefas e comandos (só leitura, via extensions)', () => {
  it('lista comandos da ponte, filtra e valida a query', async () => {
    for (let i = 0; i < 2; i++) {
      await enqueueCommand(db.pool, {
        type: 'npc.dematerialize',
        payload: { citizen_id: CARLOS, task_id: randomUUID() },
        causedBy: 'teste:admin',
      });
    }
    const all = await app.inject({ method: 'GET', url: '/v1/admin/commands?limit=200', headers: asAdmin });
    expect(all.statusCode).toBe(200);
    const items = all.json().items as { seq: string; type: string; status: string }[];
    expect(items.filter((c) => c.type === 'npc.dematerialize').length).toBeGreaterThanOrEqual(2);
    const seqs = items.map((c) => Number(c.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));

    const pending = await app.inject({ method: 'GET', url: '/v1/admin/commands?status=pending', headers: asAdmin });
    expect(pending.statusCode).toBe(200);
    expect((pending.json().items as { status: string }[]).every((c) => c.status === 'pending')).toBe(true);

    expect((await app.inject({ method: 'GET', url: '/v1/admin/commands?status=xyz', headers: asAdmin })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/tasks?citizen_id=abc', headers: asAdmin })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/events?limit=0', headers: asAdmin })).statusCode).toBe(400);
  });

  it('eventos e tarefas respondem lista; tudo exige o token admin', async () => {
    for (const path of ['/v1/admin/events', `/v1/admin/tasks?citizen_id=${CARLOS}`, '/v1/admin/commands']) {
      const ok = await app.inject({ method: 'GET', url: path, headers: asAdmin });
      expect(ok.statusCode).toBe(200);
      expect(Array.isArray(ok.json().items)).toBe(true);
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);
    }
  });
});

describe('privacidade e paginação das listagens', () => {
  const secret = 'Me encontra na praça, meu número novo é 5551234567';

  it('mascara pelo que NÃO está na lista de permitidos; POST reveal mostra tudo e registra a consulta', async () => {
    const cmd = await enqueueCommand(db.pool, {
      type: 'phone.send_message',
      payload: { from_number: '5550100001', to_citizenid: 'ABC123', to_number: '5551234567', text: secret },
      causedBy: 'teste:privacidade',
    });
    const find = (body: { items: { id: string; payload: Record<string, unknown> }[] }) => body.items.find((c) => c.id === cmd.id)!;

    const masked = await app.inject({ method: 'GET', url: '/v1/admin/commands?type=phone.send_message', headers: asAdmin });
    expect(masked.statusCode).toBe(200);
    expect(masked.json().revealed).toBe(false);
    expect(masked.body).not.toContain('5551234567');
    expect(masked.body).not.toContain('praça');
    // from_number é número de NPC (permitido); o do jogador e o texto não.
    expect(find(masked.json()).payload).toEqual({
      from_number: '5550100001',
      to_citizenid: 'ABC123',
      to_number: '•••67',
      text: expect.stringMatching(/^\[oculto/),
    });

    // reveal só por POST (nota no corpo); o GET com ?reveal=1 nem é aceito.
    expect(
      (await app.inject({ method: 'GET', url: '/v1/admin/commands?reveal=1&operator=ana&note=x', headers: asAdmin })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/admin/commands/reveal', headers: asAdmin, payload: { operator: 'ana' } })).statusCode,
    ).toBe(400);

    const before = await db.pool.query(`SELECT count(*)::int AS n FROM admin_actions WHERE action = 'world.reveal'`);
    const shown = await app.inject({
      method: 'POST',
      url: '/v1/admin/commands/reveal',
      headers: asAdmin,
      payload: { type: 'phone.send_message', operator: 'ana', note: 'denúncia de assédio' },
    });
    expect(shown.statusCode).toBe(200);
    expect(shown.json().revealed).toBe(true);
    expect(find(shown.json()).payload).toMatchObject({ text: secret, to_number: '5551234567' });
    const { rows } = await db.pool.query(
      `SELECT operator, caused_by, target_id, note, detail FROM admin_actions WHERE action = 'world.reveal' ORDER BY id`,
    );
    expect(rows.length).toBe(before.rows[0].n + 1);
    expect(rows.at(-1)).toMatchObject({
      operator: 'ana',
      caused_by: 'admin:ana',
      target_id: null,
      note: 'denúncia de assédio',
      detail: { what: 'commands', filters: { type: 'phone.send_message', limit: 50 } },
    });
  });

  it('campo novo (ex.: transcrição de voz), detail livre do resultado e nome do personagem saem mascarados', async () => {
    const cmd = await enqueueCommand(db.pool, {
      type: 'npc.dematerialize',
      payload: { citizen_id: CARLOS, task_id: randomUUID() },
      causedBy: 'teste:privacidade',
    });
    await db.pool.query(`UPDATE bridge_commands SET status = 'failed', completed_at = now(), result = $2 WHERE id = $1`, [
      cmd.id,
      JSON.stringify({
        status: 'failed',
        detail: 'jogador Fulano de Tal saiu',
        data: { hidden: false, voice_transcript: 'oi, sou eu' },
        reported_at: new Date().toISOString(),
        source: 'bridge',
      }),
    ]);
    const res = await app.inject({ method: 'GET', url: '/v1/admin/commands?type=npc.dematerialize&limit=200', headers: asAdmin });
    const row = (res.json().items as { id: string; result: Record<string, unknown> }[]).find((c) => c.id === cmd.id)!;
    expect(res.body).not.toContain('Fulano');
    expect(res.body).not.toContain('sou eu');
    expect(row.result).toMatchObject({
      status: 'failed',
      source: 'bridge',
      detail: expect.stringMatching(/^\[oculto/),
      data: { hidden: false, voice_transcript: expect.stringMatching(/^\[oculto/) },
    });
  });

  it('parâmetro desconhecido (offset) e limit acima de 200 dão 400', async () => {
    for (const path of ['/v1/admin/events?offset=50', '/v1/admin/commands?offset=1', '/v1/admin/tasks?page=2', '/v1/admin/events?limit=201']) {
      expect((await app.inject({ method: 'GET', url: path, headers: asAdmin })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: '/v1/admin/events?limit=200', headers: asAdmin })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/admin/events/reveal', headers: asAdmin, payload: { operator: 'ana', note: 'x', offset: 5 } }))
        .statusCode,
    ).toBe(400);
  });
});

describe('privacidade do jogador na ficha de cidadãos', () => {
  let player: string;
  beforeAll(async () => {
    const r = await db.pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, last_name, qbox_citizenid, phone_number)
       VALUES ('player', 'Joana', 'Personagem', 'QBXPRIV1', '4155550199') RETURNING id`,
    );
    player = r.rows[0]!.id;
  });

  it('lista e ficha mascaram nome, telefone, posição, domicílio e histórico do jogador; NPC aparece', async () => {
    const list = await app.inject({ method: 'GET', url: '/v1/admin/citizens?kind=player', headers: asAdmin });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain('Joana');
    expect(list.body).not.toContain('4155550199');
    const item = (list.json().items as { id: string; display_name: string; phone_number: string }[]).find((c) => c.id === player)!;
    expect(item).toMatchObject({ display_name: 'jogador (oculto)', phone_number: '•••99' });

    const detail = await app.inject({ method: 'GET', url: `/v1/admin/citizens/${player}`, headers: asAdmin });
    expect(detail.body).not.toContain('Joana');
    expect(detail.body).not.toContain('Personagem');
    const d = detail.json();
    expect(d.citizen.phone_number).toBe('•••99');
    expect(d.citizen.logical_position === null || d.citizen.logical_position === '[oculto]').toBe(true);

    const npc = (await app.inject({ method: 'GET', url: `/v1/admin/citizens/${CARLOS}`, headers: asAdmin })).json();
    expect(npc.citizen.first_name).toBe('Carlos');
    expect(npc.household).not.toBe('[oculto]');
  });

  it('busca não é oráculo: nome/telefone de jogador não casam; id e citizenid exatos casam', async () => {
    for (const q of ['Joana', 'Jo', 'Personagem', 'Joana Personagem', '415555019', '4155550199']) {
      const res = (await app.inject({ method: 'GET', url: `/v1/admin/citizens?q=${encodeURIComponent(q)}`, headers: asAdmin })).json();
      expect((res.items as { id: string }[]).some((c) => c.id === player), q).toBe(false);
      expect(res.total, q).toBe(0);
    }
    for (const q of [player, 'QBXPRIV1']) {
      const res = (await app.inject({ method: 'GET', url: `/v1/admin/citizens?q=${q}`, headers: asAdmin })).json();
      expect((res.items as { id: string }[]).map((c) => c.id)).toEqual([player]);
      expect(JSON.stringify(res)).not.toContain('Joana');
    }
    // NPC continua buscável por nome e telefone.
    const npc = (await app.inject({ method: 'GET', url: '/v1/admin/citizens?q=Carlos', headers: asAdmin })).json();
    expect((npc.items as { id: string }[]).map((c) => c.id)).toContain(CARLOS);
  });

  it('jogadores são ordenados por id (a ordem não entrega o sobrenome)', async () => {
    await db.pool.query(
      `INSERT INTO citizens (kind, first_name, last_name, qbox_citizenid) VALUES ('player', 'Ana', 'Aaaa', 'QBXORD1'), ('player', 'Zé', 'Zzzz', 'QBXORD2')`,
    );
    const res = (await app.inject({ method: 'GET', url: '/v1/admin/citizens?kind=player&limit=200', headers: asAdmin })).json();
    const ids = (res.items as { id: string }[]).map((c) => c.id);
    expect(ids).toEqual([...ids].sort());
  });

  it('busca por nome de jogador só por POST com nota, registrada como citizen.search', async () => {
    const url = '/v1/admin/citizens/search/reveal';
    expect((await app.inject({ method: 'POST', url, headers: asAdmin, payload: { q: 'Joana', operator: 'ana' } })).statusCode).toBe(400);
    const res = await app.inject({ method: 'POST', url, headers: asAdmin, payload: { q: 'Joana', operator: 'ana', note: 'ticket 77' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ revealed: true, total: 1 });
    expect(res.json().items[0]).toMatchObject({ id: player, display_name: 'Joana Personagem', phone_number: '4155550199' });
    const { rows } = await db.pool.query(
      `SELECT operator, target_id, note, detail FROM admin_actions WHERE action = 'citizen.search' ORDER BY id DESC LIMIT 1`,
    );
    expect(rows[0]).toMatchObject({ operator: 'ana', target_id: null, note: 'ticket 77', detail: { q: 'Joana', total: 1 } });
  });

  it('POST /citizens/:id/reveal mostra a ficha inteira e grava citizen.reveal com a nota', async () => {
    const url = `/v1/admin/citizens/${player}/reveal`;
    expect((await app.inject({ method: 'POST', url, headers: asAdmin, payload: { operator: 'ana' } })).statusCode).toBe(400);
    const res = await app.inject({ method: 'POST', url, headers: asAdmin, payload: { operator: 'ana', note: 'ticket 42' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().citizen).toMatchObject({ first_name: 'Joana', last_name: 'Personagem', phone_number: '4155550199' });
    expect(res.json()).toHaveProperty('position_history');
    expect(await adminActions(player)).toEqual([
      expect.objectContaining({ action: 'citizen.reveal', operator: 'ana', caused_by: 'admin:ana', note: 'ticket 42', changed: false }),
    ]);
  });
});

describe('privacidade nos pedidos de dinheiro e no extrato', () => {
  it('citizenid e motivo mascarados; reveal por POST registrado; extrato sem citizenid', async () => {
    const id = await uncertainCharge();
    const list = await app.inject({ method: 'GET', url: '/v1/admin/money-requests?status=', headers: asAdmin });
    expect(list.body).not.toContain('QBX00001');
    expect(list.body).not.toContain('aeroporto');
    const one = (await app.inject({ method: 'GET', url: `/v1/admin/money-requests/${id}`, headers: asAdmin })).json();
    expect(one.request).toMatchObject({ citizenid: expect.stringMatching(/^\[oculto/), reason: expect.stringMatching(/^\[oculto/) });

    const url = `/v1/admin/money-requests/${id}/reveal`;
    expect((await app.inject({ method: 'POST', url, headers: asAdmin, payload: { operator: 'ana' } })).statusCode).toBe(400);
    const shown = await app.inject({ method: 'POST', url, headers: asAdmin, payload: { operator: 'ana', note: 'conferir no Qbox' } });
    expect(shown.json().request).toMatchObject({ citizenid: 'QBX00001', reason: 'Corrida até o aeroporto' });
    expect(await adminActions(id)).toEqual([expect.objectContaining({ action: 'money_request.reveal', note: 'conferir no Qbox' })]);

    // Conciliar como confirmado gera a liquidação "charge_player QBX00001: ..." no extrato.
    await app.inject({ method: 'POST', url: `/v1/admin/money-requests/${id}/resolve`, headers: asAdmin, payload: { operator: 'ana', resolution: 'confirmed', note: 'moveu' } });
    const st = await app.inject({ method: 'GET', url: `/v1/admin/accounts/${carlosAccount}/statement`, headers: asAdmin });
    expect(st.statusCode).toBe(200);
    expect(st.body).not.toContain('QBX00001');
    expect(st.body).not.toContain('aeroporto');
  });
});

