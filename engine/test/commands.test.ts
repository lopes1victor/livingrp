import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import {
  classifyResult,
  CommandOutbox,
  enqueueCommand,
  InvalidCommandError,
  MAX_FINALIZE_FAILURES,
  type CommandResultContext,
} from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const TOKEN = 'token-de-teste-com-mais-de-32-caracteres-0123456789';
const auth = { authorization: `Bearer ${TOKEN}` };
const logger = pino({ level: 'silent' });

let db: TestDatabase;
let app: FastifyInstance;
let notifier: PgCommandNotifier;
let outbox: CommandOutbox;
const results: CommandResultContext[] = [];

const dematerialize = () => ({
  type: 'npc.dematerialize' as const,
  payload: { citizen_id: randomUUID(), task_id: randomUUID() },
  causedBy: `task:${randomUUID()}`,
});

async function maxSeq(): Promise<number> {
  const { rows } = await db.pool.query('SELECT coalesce(max(seq), 0)::int AS s FROM bridge_commands');
  return rows[0].s;
}

function poll(after: number, wait: number) {
  return app.inject({ method: 'GET', url: `/v1/bridge/commands?after=${after}&wait=${wait}`, headers: auth });
}

function report(id: string, body: unknown) {
  return app.inject({ method: 'POST', url: `/v1/bridge/commands/${id}/result`, headers: auth, payload: body as object });
}

beforeAll(async () => {
  db = await createTestDatabase('commands');
  await runMigrations(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  await notifier.start();
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
  outbox.onResult('npc.dematerialize', 'teste', async (ctx) => {
    results.push(ctx);
  });
  app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool: db.pool, logger, outbox });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await notifier?.close();
  await db?.drop();
});

describe('enqueueCommand', () => {
  it('valida o payload contra o contrato e exige caused_by', async () => {
    const before = await maxSeq();
    await expect(
      enqueueCommand(db.pool, { type: 'npc.drive_to', payload: { citizen_id: 'x' } as never, causedBy: 'task:1' }),
    ).rejects.toBeInstanceOf(InvalidCommandError);
    await expect(
      enqueueCommand(db.pool, { ...dematerialize(), causedBy: '' }),
    ).rejects.toBeInstanceOf(InvalidCommandError);
    await expect(
      enqueueCommand(db.pool, {
        type: 'money.charge_player',
        payload: { citizenid: 'A', account: 'bank', amount_cents: 10.5, reason: 'x', idempotency_key: 'k' },
        causedBy: 'task:1',
      }),
    ).rejects.toThrow(/amount_cents/);
    expect(await maxSeq()).toBe(before);
  });

  it('comando enfileirado numa transação revertida não aparece nem acorda o long-poll', async () => {
    const after = await maxSeq();
    const pending = poll(after, 1);
    await new Promise((r) => setTimeout(r, 100));
    await expect(
      withTransaction(db.pool, async (client) => {
        await enqueueCommand(client, dematerialize());
        throw new Error('desistiu');
      }),
    ).rejects.toThrow('desistiu');
    const res = await pending;
    expect(res.json()).toEqual({ commands: [] });
  });
});

describe('seq em ordem de commit e histórico imutável', () => {
  it('transação que enfileira depois não comita um seq menor que um já visível (long-poll não pula comando)', async () => {
    const after = await maxSeq();
    const slow = await db.pool.connect();
    try {
      await slow.query('BEGIN');
      const a = await enqueueCommand(slow, dematerialize()); // segura o lock até o COMMIT
      let bDone = false;
      const bPromise = outbox.enqueue(dematerialize()).then((r) => {
        bDone = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(bDone).toBe(false); // B espera A terminar
      // Antes do commit de A, a ponte não vê nada.
      expect((await poll(after, 0)).json().commands).toEqual([]);
      await slow.query('COMMIT');
      const b = await bPromise;
      expect(b.seq > a.seq).toBe(true);
      const seen = (await poll(after, 0)).json().commands.map((c: { id: string }) => c.id);
      expect(seen).toEqual([a.id, b.id]);
    } finally {
      slow.release();
    }
  });

  it('rollback libera o lock e não deixa comando', async () => {
    const after = await maxSeq();
    await expect(
      withTransaction(db.pool, async (client) => {
        await enqueueCommand(client, dematerialize());
        throw new Error('volta');
      }),
    ).rejects.toThrow('volta');
    const c = await outbox.enqueue(dematerialize());
    expect((await poll(after, 0)).json().commands.map((x: { id: string }) => x.id)).toEqual([c.id]);
  });

  it('DELETE e TRUNCATE em bridge_commands são bloqueados', async () => {
    const c = await outbox.enqueue(dematerialize());
    await expect(db.pool.query('DELETE FROM bridge_commands WHERE id = $1', [c.id])).rejects.toThrow(/não é permitido/);
    // (com a FK de money_request_commands, o Postgres recusa o TRUNCATE antes do trigger)
    await expect(db.pool.query('TRUNCATE bridge_commands')).rejects.toThrow(/não é permitido|foreign key/);
  });
});

describe('GET /v1/bridge/commands (long-poll)', () => {
  it('exige token', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/bridge/commands?after=0&wait=0' });
    expect(res.statusCode).toBe(401);
  });

  it('devolve na hora os pendentes com seq > after, em ordem', async () => {
    const after = await maxSeq();
    const a = await outbox.enqueue(dematerialize());
    const b = await outbox.enqueue({
      type: 'phone.send_message',
      payload: { from_number: '5550100001', to_citizenid: 'ABC123', to_number: '5551234567', text: 'Chego em 5 min' },
      causedBy: 'task:t',
      deadline: new Date(Date.now() + 60_000),
    });
    const started = Date.now();
    const res = await poll(after, 25);
    expect(Date.now() - started).toBeLessThan(1000);
    const cmds = res.json().commands;
    expect(cmds.map((c: { id: string }) => c.id)).toEqual([a.id, b.id]);
    expect(cmds[1]).toMatchObject({
      seq: Number(b.seq),
      type: 'phone.send_message',
      payload: { text: 'Chego em 5 min' },
    });
    expect(new Date(cmds[1].issued_at).toISOString()).toBe(cmds[1].issued_at);
    expect(new Date(cmds[1].deadline).toISOString()).toBe(cmds[1].deadline);
    // after = seq do primeiro → só o segundo
    const res2 = await poll(Number(a.seq), 0);
    expect(res2.json().commands.map((c: { id: string }) => c.id)).toEqual([b.id]);
  });

  it('retorna assim que um comando é enfileirado (NOTIFY), sem esperar o timeout', async () => {
    const after = await maxSeq();
    const started = Date.now();
    const pending = poll(after, 20);
    await new Promise((r) => setTimeout(r, 300));
    expect(notifier.waiting).toBe(1);
    const cmd = await outbox.enqueue(dematerialize());
    const res = await pending;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(3000);
    expect(res.json().commands.map((c: { id: string }) => c.id)).toEqual([cmd.id]);
    expect(notifier.waiting).toBe(0);
  });

  it('comando enfileirado por INSERT direto (outro módulo) também acorda o long-poll', async () => {
    const after = await maxSeq();
    const pending = poll(after, 20);
    await new Promise((r) => setTimeout(r, 200));
    await db.pool.query(
      `INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('npc.dematerialize', '{}', 'test:direto')`,
    );
    const res = await pending;
    expect(res.json().commands).toHaveLength(1);
  });

  it('faz timeout vazio quando nada chega', async () => {
    const after = await maxSeq();
    const started = Date.now();
    const res = await poll(after, 1);
    const elapsed = Date.now() - started;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ commands: [] });
    expect(elapsed).toBeGreaterThanOrEqual(950);
    expect(elapsed).toBeLessThan(3000);
    expect(notifier.waiting).toBe(0);
  });

  it('valida a query', async () => {
    for (const q of ['after=-1', 'after=abc', 'wait=999']) {
      const res = await app.inject({ method: 'GET', url: `/v1/bridge/commands?${q}`, headers: auth });
      expect(res.statusCode, q).toBe(400);
    }
  });
});

describe('POST /v1/bridge/commands/{id}/result', () => {
  it('grava, é idempotente para o mesmo resultado e dá 409 para resultado diferente', async () => {
    const cmd = await outbox.enqueue(dematerialize());
    results.length = 0;
    const body = { status: 'ok', detail: 'feito', data: { coords: { x: 1, y: 2, z: 3 } }, reported_at: '2026-12-03T05:00:00Z' };
    const first = await report(cmd.id, body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true, status: 'ok', duplicate: false });

    // mesmo resultado: compara só status+data (detail, reported_at e ordem de chaves não importam)
    const again = await report(cmd.id, {
      ...body,
      detail: 'outro texto',
      data: { coords: { z: 3, y: 2, x: 1 } },
      reported_at: '2026-12-03T05:00:09Z',
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ok: true, status: 'ok', duplicate: true });

    const conflict = await report(cmd.id, { status: 'failed', detail: 'stuck' });
    expect(conflict.statusCode).toBe(409);
    const conflictData = await report(cmd.id, { ...body, data: { coords: { x: 9, y: 2, z: 3 } } });
    expect(conflictData.statusCode).toBe(409);

    expect(results).toHaveLength(1);
    expect(results[0]!.result).toMatchObject({ status: 'ok', detail: 'feito', source: 'bridge' });
    const { rows } = await db.pool.query('SELECT status, completed_at FROM bridge_commands WHERE id = $1', [cmd.id]);
    expect(rows[0].status).toBe('ok');
    expect(rows[0].completed_at).not.toBeNull();

    // finalizado não volta no long-poll, nem com after=0
    const res = await poll(0, 0);
    expect(res.json().commands.map((c: { id: string }) => c.id)).not.toContain(cmd.id);
  });

  it('reports concorrentes do mesmo resultado: um grava, o outro é duplicate', async () => {
    const cmd = await outbox.enqueue(dematerialize());
    const body = { status: 'rejected', detail: 'modelo inválido' };
    const [a, b] = await Promise.all([report(cmd.id, body), report(cmd.id, body)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect([a.json().duplicate, b.json().duplicate].sort()).toEqual([false, true]);
  });

  it('404 para comando inexistente e 400 para corpo/id inválidos', async () => {
    expect((await report(randomUUID(), { status: 'ok' })).statusCode).toBe(404);
    expect((await report('nao-uuid', { status: 'ok' })).statusCode).toBe(400);
    const cmd = await outbox.enqueue(dematerialize());
    expect((await report(cmd.id, { status: 'talvez' })).statusCode).toBe(400);
    expect((await report(cmd.id, { status: 'ok', data: [1] })).statusCode).toBe(400);
  });
});

describe('deadline', () => {
  it('comando vencido some do long-poll e é finalizado como failed/deadline', async () => {
    const after = await maxSeq();
    const overdue = await outbox.enqueue({ ...dematerialize(), deadline: new Date(Date.now() - 1000) });
    const live = await outbox.enqueue({ ...dematerialize(), deadline: new Date(Date.now() + 60_000) });
    const res = await poll(after, 0);
    expect(res.json().commands.map((c: { id: string }) => c.id)).toEqual([live.id]);

    results.length = 0;
    const expired = await outbox.expireOverdue();
    expect(expired).toContain(overdue.id);
    expect(expired).not.toContain(live.id);
    const { rows } = await db.pool.query('SELECT status, result FROM bridge_commands WHERE id = $1', [overdue.id]);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].result).toMatchObject({ status: 'failed', detail: 'deadline', source: 'engine' });
    expect(results.map((r) => r.command.id)).toContain(overdue.id);

    // a ponte reportando o mesmo (failed/deadline) é idempotente; outro resultado → 409
    expect((await report(overdue.id, { status: 'failed', detail: 'deadline' })).statusCode).toBe(200);
    expect((await report(overdue.id, { status: 'ok' })).statusCode).toBe(409);
    // expirar de novo não faz nada
    expect(await outbox.expireOverdue()).not.toContain(overdue.id);
  });

  it('a varredura periódica expira sozinha', async () => {
    const cmd = await outbox.enqueue({ ...dematerialize(), deadline: new Date(Date.now() + 300) });
    outbox.startExpiry(100);
    try {
      await expect
        .poll(async () => (await db.pool.query('SELECT status FROM bridge_commands WHERE id = $1', [cmd.id])).rows[0].status, {
          timeout: 3000,
          interval: 100,
        })
        .toBe('failed');
    } finally {
      outbox.stopExpiry();
    }
  });
});

describe('dinheiro e classificação de resultados (contrato §2)', () => {
  const charge = (key = `k-${randomUUID()}`) => ({
    type: 'money.charge_player' as const,
    payload: { citizenid: 'ABC123', account: 'bank' as const, amount_cents: 1500, reason: 'corrida', idempotency_key: key },
    causedBy: `task:${randomUUID()}`,
  });

  it('valida múltiplo de 100 e formato da idempotency_key', async () => {
    await expect(outbox.enqueue({ ...charge(), payload: { ...charge().payload, amount_cents: 1550 } })).rejects.toThrow(
      /múltiplo de 100/,
    );
    await expect(outbox.enqueue({ ...charge(), payload: { ...charge().payload, idempotency_key: 'tem espaço' } })).rejects.toThrow(
      /idempotency_key/,
    );
    await expect(outbox.enqueue({ ...charge(), payload: { ...charge().payload, idempotency_key: 'x'.repeat(129) } })).rejects.toThrow(
      /idempotency_key/,
    );
  });

  it('comando de dinheiro com deadline vencido continua sendo entregue e não expira por deadline', async () => {
    const after = await maxSeq();
    const cmd = await outbox.enqueue({ ...charge(), deadline: new Date(Date.now() - 60_000) });
    expect((await poll(after, 0)).json().commands.map((c: { id: string }) => c.id)).toEqual([cmd.id]);
    expect(await outbox.expireOverdue()).not.toContain(cmd.id);
    // a ponte devolve o resultado gravado, que vence o deadline
    expect((await report(cmd.id, { status: 'ok', data: { charged: true } })).statusCode).toBe(200);
  });

  it('comando de dinheiro mais velho que a retenção não é entregue e é finalizado como incerto', async () => {
    const after = await maxSeq();
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO bridge_commands (type, payload, caused_by, issued_at)
       VALUES ('money.pay_player', $1, 'task:velho', now() - interval '40 days') RETURNING id`,
      [JSON.stringify(charge().payload)],
    );
    const old = rows[0]!.id;
    expect((await poll(after, 0)).json().commands.map((c: { id: string }) => c.id)).not.toContain(old);
    results.length = 0;
    outbox.onResult('money.pay_player', 'teste-retencao', async (ctx) => {
      results.push(ctx);
    });
    expect(await outbox.expireOverdue()).toContain(old);
    const r = await db.pool.query('SELECT status, result FROM bridge_commands WHERE id = $1', [old]);
    expect(r.rows[0].status).toBe('failed');
    expect(r.rows[0].result).toMatchObject({ detail: 'money_retention', data: { uncertain: true }, source: 'engine' });
    expect(results.find((x) => x.command.id === old)?.resultClass).toBe('uncertain');
  });

  it('classifyResult: uncertain, retryable (player_offline), rejected, failed, ok', () => {
    expect(classifyResult({ status: 'ok', detail: null, data: {} })).toBe('ok');
    expect(classifyResult({ status: 'failed', detail: 'saldo', data: { charged: false } })).toBe('failed');
    expect(classifyResult({ status: 'failed', detail: 'x', data: { charged: false, uncertain: true } })).toBe('uncertain');
    expect(classifyResult({ status: 'rejected', detail: 'player_offline', data: {} })).toBe('retryable');
    expect(classifyResult({ status: 'rejected', detail: 'modelo inválido', data: {} })).toBe('rejected');
  });

  it('handler de resultado recebe resultClass', async () => {
    const cmd = await outbox.enqueue(dematerialize());
    results.length = 0;
    await report(cmd.id, { status: 'rejected', detail: 'player_offline' });
    expect(results[0]?.resultClass).toBe('retryable');
  });
});

describe('entrega, teto de execução e reconciliação (deadline = prazo para começar)', () => {
  it('long-poll registra a entrega (delivered_at fixo, delivery_count cresce na reentrega)', async () => {
    const after = await maxSeq();
    const cmd = await outbox.enqueue(dematerialize());
    await poll(after, 0);
    const first = (await db.pool.query('SELECT delivered_at, delivery_count FROM bridge_commands WHERE id = $1', [cmd.id])).rows[0];
    expect(first.delivery_count).toBe(1);
    expect(first.delivered_at).not.toBeNull();
    await poll(after, 0); // ponte reiniciou e pediu de novo
    const second = (await db.pool.query('SELECT delivered_at, delivery_count FROM bridge_commands WHERE id = $1', [cmd.id])).rows[0];
    expect(second.delivery_count).toBe(2);
    expect(second.delivered_at.getTime()).toBe(first.delivered_at.getTime());
  });

  it('comando entregue antes do deadline e com resultado ok depois dele é gravado (não expira por deadline)', async () => {
    const after = await maxSeq();
    const cmd = await outbox.enqueue({
      type: 'npc.drive_to',
      payload: {
        citizen_id: randomUUID(),
        task_id: randomUUID(),
        destination: { x: 1, y: 2, z: 3 },
        arrive_radius_m: 5,
        driving_style: 'normal',
      },
      causedBy: 'task:longa',
      deadline: new Date(Date.now() + 300),
    });
    expect((await poll(after, 0)).json().commands.map((c: { id: string }) => c.id)).toEqual([cmd.id]);
    await new Promise((r) => setTimeout(r, 600)); // deadline passou com a ponte executando
    expect(await outbox.expireOverdue()).not.toContain(cmd.id);
    // reentrega após reinício da ponte continua incluindo o comando em execução
    expect((await poll(after, 0)).json().commands.map((c: { id: string }) => c.id)).toContain(cmd.id);
    const res = await report(cmd.id, { status: 'ok', data: { coords: { x: 1, y: 2, z: 3 } } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'ok', duplicate: false });
  });

  it('não entregue: continua entregável até deadline + folga (a ponte decide) e só então expira', async () => {
    const graceful = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 2_000 });
    const after = await maxSeq();
    const cmd = await graceful.enqueue({ ...dematerialize(), deadline: new Date(Date.now() - 500) });
    expect(await graceful.expireOverdue()).not.toContain(cmd.id);
    expect((await graceful.pending(BigInt(after))).map((c) => c.id)).toEqual([cmd.id]);
  });

  it('npc.dematerialize: o teto de execução é 2x o timeout_s do payload (a ponte só força o apagamento depois disso)', async () => {
    const out = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
    const after = await maxSeq();
    const cmd = await out.enqueue({ ...dematerialize(), payload: { ...dematerialize().payload, timeout_s: 1 } });
    await out.pending(BigInt(after));
    // Relógio injetado a partir do delivered_at real (sem tempo de parede): 1,4 s passou de 1x mas não de 2x.
    const { rows } = await db.pool.query<{ delivered_at: Date }>('SELECT delivered_at FROM bridge_commands WHERE id = $1', [cmd.id]);
    const delivered = rows[0]!.delivered_at.getTime();
    expect(await out.expireOverdue(100, new Date(delivered + 1_400))).not.toContain(cmd.id);
    expect(await out.expireOverdue(100, new Date(delivered + 2_200))).toContain(cmd.id);
  });

  it('entregue e sem resultado além do teto → failed/execution_timeout incerto; resultado tardio reconcilia', async () => {
    const seen: CommandResultContext[] = [];
    const strict = new CommandOutbox({
      pool: db.pool,
      notifier,
      logger,
      graceMs: 0,
      execTimeoutsS: { 'npc.dematerialize': 0.2 },
    });
    strict.onResult('npc.dematerialize', 'teste', async (ctx) => {
      seen.push(ctx);
    });
    const after = await maxSeq();
    const cmd = await strict.enqueue(dematerialize());
    expect(await strict.expireOverdue()).not.toContain(cmd.id); // nunca entregue, sem deadline
    await strict.pending(BigInt(after));
    await new Promise((r) => setTimeout(r, 400));
    expect(await strict.expireOverdue()).toContain(cmd.id);
    const row = (await db.pool.query('SELECT status, result FROM bridge_commands WHERE id = $1', [cmd.id])).rows[0];
    expect(row.status).toBe('failed');
    expect(row.result).toMatchObject({ detail: 'execution_timeout', data: { uncertain: true }, source: 'engine' });
    expect(seen.filter((s) => s.command.id === cmd.id).map((s) => [s.resultClass, s.reconciliation])).toEqual([['uncertain', false]]);

    // resultado real chegando depois: aceito como reconciliação, sem 409
    const late = await strict.report(cmd.id, { status: 'ok', data: { coords: { x: 1, y: 1, z: 1 } } });
    expect(late).toEqual({ outcome: 'reconciled', status: 'ok' });
    expect(seen.filter((s) => s.command.id === cmd.id).map((s) => [s.resultClass, s.reconciliation])).toEqual([
      ['uncertain', false],
      ['ok', true],
    ]);
    const after2 = (await db.pool.query('SELECT status, result, reconciliation FROM bridge_commands WHERE id = $1', [cmd.id])).rows[0];
    expect(after2.status).toBe('failed'); // o final original não é reescrito
    expect(after2.reconciliation).toMatchObject({ status: 'ok', source: 'bridge' });
    // reenvio igual → duplicate; diferente → conflito
    expect(await strict.report(cmd.id, { status: 'ok', detail: 'x', data: { coords: { x: 1, y: 1, z: 1 } } })).toEqual({
      outcome: 'duplicate',
      status: 'ok',
    });
    expect((await strict.report(cmd.id, { status: 'failed', data: {} })).outcome).toBe('conflict');
    expect(seen.filter((s) => s.command.id === cmd.id)).toHaveLength(2);
    // reconciliação não pode ser reescrita nem por SQL direto
    await expect(
      db.pool.query(`UPDATE bridge_commands SET reconciliation = '{"status":"failed"}' WHERE id = $1`, [cmd.id]),
    ).rejects.toThrow(/já registrada/);
  });

  it('via HTTP: resultado tardio de comando incerto responde 200 com reconciled', async () => {
    const strict = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0, execTimeoutsS: { 'npc.dematerialize': 0.1 } });
    const after = await maxSeq();
    const cmd = await strict.enqueue(dematerialize());
    await strict.pending(BigInt(after));
    await new Promise((r) => setTimeout(r, 300));
    await strict.expireOverdue();
    const res = await report(cmd.id, { status: 'failed', detail: 'stuck', data: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'failed', duplicate: false, reconciled: true });
  });

  it('timeout_s do payload define o teto de execução', async () => {
    const strict = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
    const after = await maxSeq();
    const cmd = await strict.enqueue({
      type: 'npc.wait_for_player',
      payload: { citizen_id: randomUUID(), task_id: randomUUID(), citizenid: 'ABC123', timeout_s: 1 },
      causedBy: 'task:espera',
    });
    await strict.pending(BigInt(after));
    await new Promise((r) => setTimeout(r, 400));
    expect(await strict.expireOverdue()).not.toContain(cmd.id);
    await new Promise((r) => setTimeout(r, 900));
    expect(await strict.expireOverdue()).toContain(cmd.id);
  });

  it('banco recusa tipo desconhecido e payload que não é objeto', async () => {
    await expect(
      db.pool.query(`INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('npc.voar', '{}', 'test:x')`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('npc.dematerialize', '[]', 'test:x')`),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('ctx.enqueueCommand nos handlers de resultado', () => {
  it('grava no fim da transação, depois de todos os handlers; o de um handler que falhou cai', async () => {
    const o = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
    const citizen = randomUUID();
    const seen: number[] = [];
    const visible = async (ctx: CommandResultContext) =>
      Number(
        (await ctx.client.query(`SELECT count(*)::int AS n FROM bridge_commands WHERE payload->>'citizen_id' = $1`, [citizen])).rows[0]
          .n,
      );
    o.onResult('npc.dematerialize', 'primeiro', async (ctx) => {
      ctx.enqueueCommand({ type: 'npc.dematerialize', payload: { citizen_id: citizen, task_id: randomUUID() }, causedBy: 'test:primeiro' });
      seen.push(await visible(ctx));
    });
    o.onResult('npc.dematerialize', 'quebrado', async (ctx) => {
      ctx.enqueueCommand({ type: 'npc.dematerialize', payload: { citizen_id: citizen, task_id: randomUUID() }, causedBy: 'test:quebrado' });
      throw new Error('bug de domínio');
    });
    o.onResult('npc.dematerialize', 'segundo', async (ctx) => {
      // a trava de seq ainda não foi pega: o comando do primeiro não existe no meio dos handlers
      seen.push(await visible(ctx));
    });
    // payload inválido é recusado já no handler (o handler falha, nada é gravado por ele)
    o.onResult('npc.dematerialize', 'invalido', async (ctx) => {
      ctx.enqueueCommand({ type: 'npc.drive_to', payload: { citizen_id: citizen } as never, causedBy: 'test:invalido' });
    });
    const cmd = await o.enqueue(dematerialize());
    const out = await o.report(cmd.id, { status: 'ok', data: {} });
    expect(out).toMatchObject({ outcome: 'recorded', handlerError: expect.stringMatching(/quebrado: bug de domínio | invalido: /) });
    expect(seen).toEqual([0, 0]);
    const rows = (
      await db.pool.query(`SELECT caused_by FROM bridge_commands WHERE payload->>'citizen_id' = $1 ORDER BY seq`, [citizen])
    ).rows.map((r) => r.caused_by);
    expect(rows).toEqual(['test:primeiro']);
  });
});

describe('falha de handler de resultado não trava nada', () => {
  it('POST /result com handler que lança: grava o resultado, marca handler_error e responde 200 com aviso', async () => {
    const o = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
    const effects: string[] = [];
    o.onResult('npc.dematerialize', 'quebrado', async (ctx) => {
      await ctx.client.query(`SELECT 1/0`); // erro SQL dentro do handler (transação abortaria sem savepoint)
    });
    o.onResult('npc.dematerialize', 'ok', async (ctx) => {
      effects.push(ctx.command.id);
    });
    const app2 = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool: db.pool, logger, outbox: o });
    try {
      const cmd = await o.enqueue(dematerialize());
      const res = await app2.inject({
        method: 'POST',
        url: `/v1/bridge/commands/${cmd.id}/result`,
        headers: auth,
        payload: { status: 'ok', data: {} },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, status: 'ok', duplicate: false, warning: 'handler_error' });
      const row = (await db.pool.query('SELECT status, handler_error FROM bridge_commands WHERE id = $1', [cmd.id])).rows[0];
      expect(row.status).toBe('ok');
      expect(row.handler_error).toMatch(/quebrado: .*division by zero/);
      expect(effects).toEqual([cmd.id]); // os outros handlers rodaram
      // reenvio da ponte: duplicate normal
      const again = await app2.inject({
        method: 'POST',
        url: `/v1/bridge/commands/${cmd.id}/result`,
        headers: auth,
        payload: { status: 'ok', data: {} },
      });
      expect(again.json()).toMatchObject({ duplicate: true });
    } finally {
      await app2.close();
    }
  });

  it('cenário do revisor: comando de menor seq com handler que lança não impede a expiração dos seguintes', async () => {
    const o = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
    o.onResult('npc.dematerialize', 'quebrado', async () => {
      throw new Error('bug de domínio');
    });
    const poisoned = await o.enqueue({ ...dematerialize(), deadline: new Date(Date.now() - 1000) });
    const normal = await o.enqueue({
      type: 'phone.send_message',
      payload: { from_number: '5550100001', to_citizenid: 'ABC123', to_number: '5551234567', text: 'oi' },
      causedBy: 'task:t',
      deadline: new Date(Date.now() - 1000),
    });
    const expired = await o.expireOverdue();
    expect(expired).toEqual(expect.arrayContaining([poisoned.id, normal.id]));
    const rows = (
      await db.pool.query('SELECT id, status, handler_error FROM bridge_commands WHERE id = ANY($1)', [[poisoned.id, normal.id]])
    ).rows;
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[poisoned.id]).toMatchObject({ status: 'failed', handler_error: expect.stringMatching(/bug de domínio/) });
    expect(byId[normal.id]).toMatchObject({ status: 'failed', handler_error: null });
  });

  it('falha que derruba a finalização inteira: pula o comando na passada e, após N passadas, finaliza como handler_error incerto', async () => {
    const o = new CommandOutbox({ pool: db.pool, notifier, logger, graceMs: 0 });
    // 40P01 refaz a transação inteira (não é isolado pelo savepoint) → simula falha persistente
    o.onResult('npc.wait_for_player', 'deadlock', async () => {
      throw Object.assign(new Error('deadlock simulado'), { code: '40P01' });
    });
    const bad = await o.enqueue({
      type: 'npc.wait_for_player',
      payload: { citizen_id: randomUUID(), task_id: randomUUID(), citizenid: 'ABC123', timeout_s: 10 },
      causedBy: 'task:x',
      deadline: new Date(Date.now() - 1000),
    });
    const after = await o.enqueue({ ...dematerialize(), deadline: new Date(Date.now() - 1000) });
    const first = await o.expireOverdue();
    expect(first).toContain(after.id); // o seguinte não ficou travado
    expect(first).not.toContain(bad.id);
    for (let i = 1; i < MAX_FINALIZE_FAILURES; i++) await o.expireOverdue();
    const row = (await db.pool.query('SELECT status, result, handler_error, finalize_failures FROM bridge_commands WHERE id = $1', [bad.id]))
      .rows[0];
    expect(row.finalize_failures).toBe(MAX_FINALIZE_FAILURES);
    expect(row.status).toBe('failed');
    expect(row.result).toMatchObject({ detail: 'handler_error', data: { uncertain: true }, source: 'engine' });
    expect(row.handler_error).toMatch(/deadlock simulado/);
  });
});

describe('encerramento do notifier', () => {
  it('close() responde o long-poll em curso com [] e poll() depois do close não consulta nem faz laço', async () => {
    const n = new PgCommandNotifier(db.pool, logger);
    await n.start();
    const o = new CommandOutbox({ pool: db.pool, notifier: n, logger });
    let calls = 0;
    const original = o.pending.bind(o);
    o.pending = async (after: bigint) => {
      calls++;
      return original(after);
    };
    const started = Date.now();
    const inFlight = o.poll(BigInt(await maxSeq()), 20_000);
    await new Promise((r) => setTimeout(r, 200));
    await n.close();
    expect(await inFlight).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(calls).toBe(1); // a consulta inicial; nenhuma depois do close
    expect(await o.poll(0n, 20_000)).toEqual([]);
    expect(calls).toBe(1);
  });
});
