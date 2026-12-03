import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler, type TickIntervals, type TickKind } from '../src/clock/scheduler.js';
import { withTransaction } from '../src/db.js';
import { ensureCitizenAccount, issueFromWorld } from '../src/domain/ledger/index.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { PgLeaderLock } from '../src/clock/leader.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
const T0 = new Date('2030-01-01T08:00:00.000Z');

let db: TestDatabase;

/** Relógio real falso: o teste decide quanto tempo "passou". */
function fakeReal(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

async function setPersisted(at: Date): Promise<void> {
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [at]);
}

async function persisted(): Promise<Date> {
  const { rows } = await db.pool.query('SELECT virtual_time FROM world_clock WHERE id');
  return rows[0].virtual_time;
}

beforeAll(async () => {
  db = await createTestDatabase('clock');
  await runMigrations(db.pool);
});

afterAll(async () => {
  await db?.drop();
});

describe('VirtualClock', () => {
  beforeEach(async () => {
    await db.pool.query('DELETE FROM world_ticks');
    await db.pool.query('DELETE FROM world_events');
    await setPersisted(T0);
  });

  it('avança conforme LW_TIME_SCALE', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: real.now });
    expect(clock.now().toISOString()).toBe(T0.toISOString());
    real.advance(1000); // 1 s real
    expect(clock.nowMs() - T0.getTime()).toBe(60_000); // 1 min virtual
    real.advance(30_000);
    expect(clock.nowMs() - T0.getTime()).toBe(31 * 60_000);
    const { rows } = await db.pool.query('SELECT time_scale FROM world_clock');
    expect(Number(rows[0].time_scale)).toBe(60);
  });

  it('é monotônico mesmo se a fonte real oscilar', async () => {
    const real = fakeReal(5000);
    const clock = await VirtualClock.resume(db.pool, { scale: 10, realNow: real.now });
    real.advance(1000);
    const a = clock.nowMs();
    real.advance(-500);
    expect(clock.nowMs()).toBe(a);
  });

  it('retoma do checkpoint após "reinício" sem salto (tempo desligado não conta) e sem perda', async () => {
    const real = fakeReal();
    const first = await VirtualClock.resume(db.pool, { scale: 60, realNow: real.now });
    real.advance(10_000); // 10 min virtuais
    const saved = await first.checkpoint(db.pool);
    expect(saved.getTime() - T0.getTime()).toBe(600_000);
    expect((await persisted()).toISOString()).toBe(saved.toISOString());

    // "Reinício": nova instância, horas reais depois.
    const real2 = fakeReal(9_999_999);
    const second = await VirtualClock.resume(db.pool, { scale: 60, realNow: real2.now });
    expect(second.now().toISOString()).toBe(saved.toISOString());
    real2.advance(1000);
    expect(second.nowMs() - saved.getTime()).toBe(60_000);
  });

  it('checkpoint nunca faz o relógio persistido recuar', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    await setPersisted(new Date(T0.getTime() + 3_600_000));
    await clock.checkpoint(db.pool);
    expect((await persisted()).getTime()).toBe(T0.getTime() + 3_600_000);
  });

  it('após queda sem checkpoint, retoma no maior instante já gravado (tick ou evento)', async () => {
    const later = new Date(T0.getTime() + 120_000);
    await db.pool.query(
      `INSERT INTO world_ticks (kind, interval_ms, last_tick_no, last_virtual_time) VALUES ('fast', 60000, $1, $2)`,
      [later.getTime() / 60_000, later],
    );
    const evAt = new Date(T0.getTime() + 125_000);
    await db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES (gen_random_uuid(), 'player.dropped', '{}', now(), $1)`,
      [evAt],
    );
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: fakeReal().now });
    expect(clock.now().toISOString()).toBe(evAt.toISOString());
    expect((await persisted()).toISOString()).toBe(evAt.toISOString());
  });

  it('mudar a escala não causa salto', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    real.advance(10_000);
    const before = clock.nowMs();
    clock.setScale(100);
    expect(clock.nowMs()).toBe(before);
    real.advance(1000);
    expect(clock.nowMs() - before).toBe(100_000);
  });

  it('health devolve a hora virtual corrente do relógio', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 3600, realNow: real.now });
    const app: FastifyInstance = await buildApp({
      config: { LW_BRIDGE_TOKEN: 'token-de-teste-com-mais-de-32-caracteres-0123456789' },
      pool: db.pool,
      logger,
      clock,
    });
    try {
      real.advance(2000); // 2 h virtuais
      const res = await app.inject({ method: 'GET', url: '/v1/health' });
      const shown = new Date(T0.getTime() + 7_200_000).toISOString();
      expect(res.json()).toMatchObject({ ok: true, virtual_time: shown });
      // health não escreve no banco (rota pública): o checkpoint é só do relógio.
      expect((await persisted()).toISOString()).toBe(T0.toISOString());
      // se o persistido estiver à frente do relógio em memória, health mostra o persistido
      const ahead = new Date(T0.getTime() + 9_000_000);
      await setPersisted(ahead);
      const res2 = await app.inject({ method: 'GET', url: '/v1/health' });
      expect(res2.json().virtual_time).toBe(ahead.toISOString());
    } finally {
      await app.close();
    }
  });
});

describe('TickScheduler', () => {
  const intervals: TickIntervals = { fast: 10, medium: 60, slow: 3600, demographic: 86_400 };
  const seen: string[] = [];
  const registry = new TickRegistry();
  let failOn: string | undefined;
  for (const kind of ['fast', 'medium', 'slow', 'demographic'] as TickKind[]) {
    registry.register(kind, 'registro', async (ctx) => {
      const key = `${ctx.kind}:${ctx.tickNo}`;
      if (failOn === key) throw new Error('falha simulada no tick');
      await ctx.client.query('INSERT INTO tick_probe (key, caused_by) VALUES ($1, $2)', [key, ctx.causedBy]);
      seen.push(key);
    });
  }

  async function probeKeys(): Promise<string[]> {
    const { rows } = await db.pool.query<{ key: string }>('SELECT key FROM tick_probe ORDER BY id');
    return rows.map((r) => r.key);
  }

  beforeAll(async () => {
    await db.pool.query('CREATE TABLE tick_probe (id bigserial PRIMARY KEY, key text NOT NULL UNIQUE, caused_by text NOT NULL)');
  });

  beforeEach(async () => {
    await db.pool.query('DELETE FROM world_ticks');
    await db.pool.query('DELETE FROM tick_probe');
    await setPersisted(T0);
    seen.length = 0;
    failOn = undefined;
  });

  const fastNo = (ms: number) => BigInt(Math.floor(ms / 10_000));

  it('primeira passada roda o tick corrente de cada tipo; segunda no mesmo instante não roda nada', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    const s = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger });
    const ran = await s.runDue();
    expect(ran.map((r) => r.kind)).toEqual(['fast', 'medium', 'slow', 'demographic']);
    expect(ran[0]!.tickNo).toBe(fastNo(T0.getTime()));
    expect(ran[0]!.virtualTime.toISOString()).toBe(T0.toISOString());
    expect(await s.runDue()).toEqual([]);
    const { rows } = await db.pool.query(`SELECT caused_by FROM tick_probe WHERE key LIKE 'fast:%'`);
    expect(rows[0].caused_by).toBe(`tick:fast:${fastNo(T0.getTime())}`);
  });

  it('com o tempo avançando roda cada tick atrasado uma vez, em ordem', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 6, realNow: real.now });
    const s = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger });
    await s.runDue();
    real.advance(10_000); // 60 s virtuais → 6 ticks rápidos + 1 médio
    const ran = await s.runDue();
    const first = fastNo(T0.getTime());
    expect(ran.filter((r) => r.kind === 'fast').map((r) => r.tickNo)).toEqual([1n, 2n, 3n, 4n, 5n, 6n].map((d) => first + d));
    expect(ran.filter((r) => r.kind === 'medium')).toHaveLength(1);
  });

  it('não duplica nem pula ticks após reinício (nova instância de relógio e agendador)', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    const s1 = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger });
    await s1.runDue();
    real.advance(25_000);
    await s1.runDue();
    await s1.stop(); // não iniciado: no-op
    await clock.checkpoint(db.pool);

    // reinício: relógio retoma do checkpoint, agendador novo
    const real2 = fakeReal(123_456);
    const clock2 = await VirtualClock.resume(db.pool, { scale: 1, realNow: real2.now });
    const s2 = new TickScheduler({ pool: db.pool, clock: clock2, registry, intervals, logger });
    expect(await s2.runDue()).toEqual([]);
    real2.advance(10_000);
    const ran = await s2.runDue();
    expect(ran.map((r) => `${r.kind}:${r.tickNo}`)).toEqual([`fast:${fastNo(T0.getTime()) + 3n}`]);

    const keys = await probeKeys();
    expect(new Set(keys).size).toBe(keys.length);
    const fast = keys.filter((k) => k.startsWith('fast:')).map((k) => BigInt(k.slice(5)));
    const base = fastNo(T0.getTime());
    expect(fast).toEqual([base, base + 1n, base + 2n, base + 3n]);
  });

  it('dois agendadores concorrentes executam cada tick exatamente uma vez', async () => {
    const real = fakeReal();
    const clockA = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    const clockB = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    const a = new TickScheduler({ pool: db.pool, clock: clockA, registry, intervals, logger });
    const b = new TickScheduler({ pool: db.pool, clock: clockB, registry, intervals, logger });
    await a.runDue();
    real.advance(100_000);
    const [ra, rb] = await Promise.all([a.runDue(), b.runDue()]);
    const all = [...ra, ...rb].map((r) => `${r.kind}:${r.tickNo}`);
    expect(new Set(all).size).toBe(all.length);
    const keys = await probeKeys();
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => k.startsWith('fast:'))).toHaveLength(11);
  });

  it('tick cujo handler falha não é registrado e roda de novo na próxima passada', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    const s = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger });
    await s.runDue();
    const next = `fast:${fastNo(T0.getTime()) + 1n}`;
    failOn = next;
    real.advance(10_000);
    await expect(s.runDue()).rejects.toThrow('falha simulada');
    expect(await probeKeys()).not.toContain(next);
    failOn = undefined;
    const ran = await s.runDue();
    expect(ran.map((r) => `${r.kind}:${r.tickNo}`)).toContain(next);
  });

  it('mudança de intervalo re-baseia o contador sem repetir instantes', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: real.now });
    await new TickScheduler({ pool: db.pool, clock, registry, intervals, logger }).runDue();
    const s2 = new TickScheduler({ pool: db.pool, clock, registry, intervals: { ...intervals, fast: 5 }, logger });
    expect((await s2.runDue()).filter((r) => r.kind === 'fast')).toEqual([]);
    real.advance(5_000);
    const ran = (await s2.runDue()).filter((r) => r.kind === 'fast');
    expect(ran).toHaveLength(1);
    expect(ran[0]!.virtualTime.getTime()).toBe(T0.getTime() + 5_000);
  });

  it('loop real (start/stop) produz ticks contíguos, faz checkpoint e não é busy loop', async () => {
    const clock = await VirtualClock.resume(db.pool, { scale: 100 });
    // escala 100 e fast = 10 s virtuais → um tick rápido a cada 100 ms reais
    const lease = new PgLeaderLock(db.pool, logger);
    const s = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger, lease, checkpointMs: 100 });
    s.start();
    await new Promise((r) => setTimeout(r, 650));
    await s.stop();
    const fast = (await probeKeys()).filter((k) => k.startsWith('fast:')).map((k) => BigInt(k.slice(5)));
    expect(fast.length).toBeGreaterThanOrEqual(4);
    expect(fast.length).toBeLessThanOrEqual(9);
    fast.forEach((n, i) => expect(n).toBe(fast[0]! + BigInt(i)));
    // checkpoint final gravado e lock liberado
    expect((await persisted()).getTime()).toBeGreaterThan(T0.getTime() + 50_000);
    expect(lease.isHeld).toBe(false);
  });

  it('instância que não é líder não roda ticks mas continua fazendo checkpoint do relógio', async () => {
    const holder = new PgLeaderLock(db.pool, logger);
    expect(await holder.acquireOrRenew()).toBe(true);
    try {
      const clock = await VirtualClock.resume(db.pool, { scale: 100 });
      const s = new TickScheduler({
        pool: db.pool,
        clock,
        registry,
        intervals,
        logger,
        lease: new PgLeaderLock(db.pool, logger),
        checkpointMs: 100,
      });
      s.start();
      await new Promise((r) => setTimeout(r, 450));
      expect(await probeKeys()).toEqual([]);
      expect((await persisted()).getTime()).toBeGreaterThan(T0.getTime() + 20_000);
      await s.stop();
    } finally {
      await holder.release();
    }
  });

  it('eleição indisponível (erro) não para os ticks: segue sem líder', async () => {
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: fakeReal().now });
    const broken = {
      isHeld: false,
      acquireOrRenew: async () => {
        throw new Error('eleição fora do ar');
      },
      release: async () => undefined,
    };
    const s = new TickScheduler({ pool: db.pool, clock, registry, intervals, logger, lease: broken, maxSleepMs: 20 });
    s.start();
    await expect.poll(async () => (await probeKeys()).length, { timeout: 3000 }).toBeGreaterThan(0);
    await s.stop();
  });
});

describe('PgLeaderLock', () => {
  it('um líder por banco; solta ao liberar; assume se a conexão do líder cair', async () => {
    const a = new PgLeaderLock(db.pool, logger);
    const b = new PgLeaderLock(db.pool, logger);
    expect(await a.acquireOrRenew()).toBe(true);
    expect(await b.acquireOrRenew()).toBe(false);
    expect(await a.acquireOrRenew()).toBe(true); // renovação
    await a.release();
    expect(await b.acquireOrRenew()).toBe(true);
    // derruba a sessão do líder b
    await db.pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objid::bigint = 4100000003 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    await expect.poll(() => a.acquireOrRenew(), { timeout: 3000 }).toBe(true);
    expect(await b.acquireOrRenew()).toBe(false);
    await a.release();
  });

  it('dois mundos (bancos diferentes) no mesmo servidor têm líderes independentes', async () => {
    const other = await createTestDatabase('clock_outro_mundo');
    try {
      const here = new PgLeaderLock(db.pool, logger);
      const there = new PgLeaderLock(other.pool, logger);
      expect(await here.acquireOrRenew()).toBe(true);
      expect(await there.acquireOrRenew()).toBe(true);
      await here.release();
      await there.release();
    } finally {
      await other.drop();
    }
  });
});

describe('carimbo de hora virtual (clock.stamp) e queda antes do checkpoint', () => {
  beforeEach(async () => {
    await db.pool.query('DELETE FROM world_ticks');
    await db.pool.query('DELETE FROM world_events');
    await setPersisted(T0);
  });

  async function npcAccount(): Promise<string> {
    const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name) VALUES ('npc', 'Carlos') RETURNING id`);
    return (await ensureCitizenAccount(db.pool, rows[0]!.id)).id;
  }

  it('stamp avança world_clock na mesma transação; retomada após queda fica >= memória e ledger carimbados', async () => {
    const account = await npcAccount();
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: real.now });
    await clock.checkpoint(db.pool);
    real.advance(900); // 54 s virtuais sem checkpoint
    const memVt = await withTransaction(db.pool, async (client) => {
      const vt = await clock.stamp(client);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name) VALUES ('npc', 'Rita') RETURNING id`,
      );
      await client.query(
        `INSERT INTO memories (citizen_id, content, source, virtual_time) VALUES ($1, 'viu o carro', 'witnessed', $2)`,
        [rows[0]!.id, vt],
      );
      return vt;
    });
    real.advance(100);
    const ledgerVt = await withTransaction(db.pool, async (client) => {
      const vt = await clock.stamp(client);
      await issueFromWorld(client, {
        idempotency_key: `fund:${randomUUID()}`,
        description: 'teste',
        caused_by: 'seed:teste',
        virtual_time: vt,
        account: { account_id: account },
        amount_cents: 1000,
      });
      return vt;
    });
    expect(ledgerVt.getTime()).toBeGreaterThan(memVt.getTime());
    expect(ledgerVt.getTime() - T0.getTime()).toBe(60_000);

    // queda: nenhum checkpoint depois disso; nova instância
    const after = await VirtualClock.resume(db.pool, { scale: 60, realNow: fakeReal(777).now });
    expect(after.nowMs()).toBeGreaterThanOrEqual(ledgerVt.getTime());
  });

  it('rede de segurança no banco: memória e ledger gravados SEM stamp também empurram a retomada', async () => {
    const account = await npcAccount();
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: real.now });
    await clock.checkpoint(db.pool);
    real.advance(900);
    const memVt = clock.now(); // carimbado "por fora", sem stamp
    const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name) VALUES ('npc', 'Ze') RETURNING id`);
    await db.pool.query(
      `INSERT INTO memories (citizen_id, content, source, virtual_time) VALUES ($1, 'fato', 'witnessed', $2)`,
      [rows[0]!.id, memVt],
    );
    real.advance(500);
    const ledgerVt = clock.now();
    await issueFromWorld(db.pool, {
      idempotency_key: `fund:${randomUUID()}`,
      description: 'teste',
      caused_by: 'seed:teste',
      virtual_time: ledgerVt,
      account: { account_id: account },
      amount_cents: 1000,
    });
    // um evento mais antigo que os dois não muda nada
    const after = await VirtualClock.resume(db.pool, { scale: 60, realNow: fakeReal(5).now });
    expect(after.nowMs()).toBeGreaterThanOrEqual(ledgerVt.getTime());
    expect(after.nowMs()).toBeGreaterThanOrEqual(memVt.getTime());
  });

  it('stamp nunca devolve menos que o relógio persistido (outra instância à frente): o relógio salta', async () => {
    const clock = await VirtualClock.resume(db.pool, { scale: 1, realNow: fakeReal().now });
    const ahead = new Date(T0.getTime() + 3_600_000);
    await setPersisted(ahead);
    const vt = await withTransaction(db.pool, (client) => clock.stamp(client));
    expect(vt.toISOString()).toBe(ahead.toISOString());
    expect(clock.nowMs()).toBeGreaterThanOrEqual(ahead.getTime());
  });

  it('stamp revertido junto com a transação não avança o relógio', async () => {
    const real = fakeReal();
    const clock = await VirtualClock.resume(db.pool, { scale: 60, realNow: real.now });
    real.advance(1000);
    await expect(
      withTransaction(db.pool, async (client) => {
        await clock.stamp(client);
        throw new Error('desistiu');
      }),
    ).rejects.toThrow('desistiu');
    expect((await persisted()).toISOString()).toBe(T0.toISOString());
  });
});
