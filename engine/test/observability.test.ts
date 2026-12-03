import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueueCommand } from '../src/commands/outbox.js';
import { loadConfig } from '../src/config.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { diffPaths, replayCheck } from '../src/events/replay-check.js';
import { foldEvents, presenceProjection, saveSnapshot } from '../src/events/snapshot.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { EngineMetrics } from '../src/observability/metrics.js';
import { startEngine } from '../src/runtime.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const BRIDGE_TOKEN = 'token-de-teste-com-mais-de-32-caracteres-0123456789';
const ADMIN_TOKEN = 'admin-obs-0123456789-abcdefghijklmnopqrstuvwxyz-XYZ';
const asAdmin = { authorization: `Bearer ${ADMIN_TOKEN}` };
const CARLOS = SEED_IDS.citizens.carlos;

/** Logger pino que guarda as linhas JSON numa lista. */
function captureLogger() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n')) if (line.trim()) lines.push(JSON.parse(line));
      cb();
    },
  });
  return { logger: pino({ level: 'debug' }, stream), lines };
}

const ev = (type: string, payload: object, extra: object = {}) => ({
  id: randomUUID(),
  type,
  occurred_at: new Date().toISOString(),
  payload,
  ...extra,
});

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase('obs');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
});

afterAll(async () => {
  await db?.drop();
});

describe('logs com caused_by e ids de correlação', () => {
  it('ingestão e comando enfileirado levam event_id, caused_by, command_id, task_id e citizen_id; sem texto do jogador', async () => {
    const { logger, lines } = captureLogger();
    const registry = new EventHandlerRegistry();
    const taskId = randomUUID();
    registry.on('phone.message.inbound', 'teste', async (_e, ctx) => {
      ctx.enqueueCommand({ type: 'npc.dematerialize', payload: { citizen_id: CARLOS, task_id: taskId }, causedBy: ctx.causedBy });
    });
    const metrics = new EngineMetrics();
    const event = ev('phone.message.inbound', {
      from_citizenid: 'QBXLOG1',
      from_number: '4155550123',
      to_number: '5550100001',
      text: 'segredo do jogador',
    });
    const res = await ingestEvents({ pool: db.pool, registry, logger, metrics }, [event, event, { id: 'x', type: 'nada' }]);
    expect(res.accepted).toEqual([event.id]);

    const accepted = lines.find((l) => l.msg === 'evento aceito')!;
    expect(accepted).toMatchObject({ event_id: event.id, event_type: 'phone.message.inbound', caused_by: `event:${event.id}`, citizenid: 'QBXLOG1' });
    const enqueued = lines.find((l) => l.msg === 'comando enfileirado')!;
    expect(enqueued).toMatchObject({
      event_id: event.id,
      caused_by: `event:${event.id}`,
      command_type: 'npc.dematerialize',
      task_id: taskId,
      citizen_id: CARLOS,
    });
    expect(enqueued.command_id).toEqual(expect.any(String));
    expect(lines.some((l) => l.msg === 'evento duplicado (já gravado)' && l.event_id === event.id)).toBe(true);
    expect(lines.some((l) => l.msg === 'evento recusado (payload fora do contrato)')).toBe(true);
    // Nem texto nem telefone do jogador vão para o log.
    const all = JSON.stringify(lines);
    expect(all).not.toContain('segredo do jogador');
    expect(all).not.toContain('4155550123');

    expect(metrics.snapshot().ingest).toEqual({ accepted: 1, duplicates: 1, rejected: 1, batches: 1 });
  });

  it('resultado da ponte loga o comando finalizado com status, detail e ids', async () => {
    const { logger, lines } = captureLogger();
    const app = await buildApp({ config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN }, pool: db.pool, logger });
    try {
      const taskId = randomUUID();
      const cmd = await enqueueCommand(db.pool, {
        type: 'npc.drive_to',
        payload: { citizen_id: CARLOS, task_id: taskId, destination: { x: 1, y: 2, z: 3 } },
        causedBy: `task:${taskId}`,
      });
      const r = await app.inject({
        method: 'POST',
        url: `/v1/bridge/commands/${cmd.id}/result`,
        headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
        payload: { status: 'failed', detail: 'stuck', data: {} },
      });
      expect(r.statusCode).toBe(200);
      // detail plantado com cara de código: vira 'other' no log.
      const other = await enqueueCommand(db.pool, {
        type: 'npc.dematerialize',
        payload: { citizen_id: CARLOS, task_id: randomUUID() },
        causedBy: 'teste:obs',
      });
      await app.inject({
        method: 'POST',
        url: `/v1/bridge/commands/${other.id}/result`,
        headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
        payload: { status: 'failed', detail: 'fulano_tal:minha_senha', data: {} },
      });
      expect(lines.find((l) => l.command_id === other.id && l.msg === 'comando finalizado sem sucesso')).toMatchObject({ detail: 'other' });
      // Resultado diferente para comando já finalizado (409): stored_detail/detail também passam pelo filtro.
      await app.inject({
        method: 'POST',
        url: `/v1/bridge/commands/${other.id}/result`,
        headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
        payload: { status: 'ok', detail: 'outro_fulano:x', data: {} },
      });
      expect(JSON.stringify(lines)).not.toMatch(/fulano/);
      expect(lines.find((l) => l.msg === 'comando finalizado sem sucesso')).toMatchObject({
        command_id: cmd.id,
        command_type: 'npc.drive_to',
        caused_by: `task:${taskId}`,
        task_id: taskId,
        citizen_id: CARLOS,
        status: 'failed',
        detail: 'stuck',
        source: 'bridge',
      });
    } finally {
      await app.close();
    }
  });
});

describe('GET /v1/admin/metrics', () => {
  it('exige o token admin, valida a query e traz as seções pedidas', async () => {
    const metrics = new EngineMetrics();
    metrics.recordTick('fast', 42n, 12.5, 30, true);
    metrics.recordTick('fast', 43n, 7.5, 10, true);
    metrics.recordTick('slow', 1n, 1, 1, false);
    // Uso de IA de um NPC num dia virtual (documento §15).
    await db.pool.query(
      `INSERT INTO ai_usage (citizen_id, purpose, model, real_day, virtual_day, reserved_tokens, input_tokens, output_tokens,
                             est_cost_micro_usd, cost_micro_usd, scopes, status, resolved_at)
       VALUES ($1, 'intent', 'modelo-teste', current_date, '2026-03-10', 100, 60, 20, 900, 800, ARRAY['global:2026-03'], 'committed', now()),
              ($1, 'reply', 'modelo-teste', current_date, '2026-03-10', 100, 50, 30, 700, 700, ARRAY['global:2026-03'], 'committed', now())`,
      [CARLOS],
    );

    const app = await buildApp({
      config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: ADMIN_TOKEN },
      pool: db.pool,
      logger: pino({ level: 'silent' }),
      metrics,
    });
    try {
      expect((await app.inject({ method: 'GET', url: '/v1/admin/metrics' })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/v1/admin/metrics?offset=1', headers: asAdmin })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/admin/metrics?window_s=10', headers: asAdmin })).statusCode).toBe(400);

      const res = await app.inject({ method: 'GET', url: '/v1/admin/metrics?window_s=86400', headers: asAdmin });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const m = res.json();
      expect(Object.keys(m)).toEqual(
        expect.arrayContaining([
          'events',
          'commands',
          'ticks',
          'tasks',
          'physical_failures',
          'money',
          'ai_budget',
          'cost_per_npc_virtual_day',
        ]),
      );
      // Eventos do describe anterior.
      expect(m.events.in_window).toBeGreaterThanOrEqual(1);
      expect(m.events.per_s_last_300s).toBeGreaterThan(0);
      // Comandos: o dematerialize do teste de log segue pendente; o drive_to terminou failed/stuck.
      expect(m.commands.open_by_type).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'npc.dematerialize', pending: 1 })]));
      expect(m.commands.results).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'npc.drive_to', status: 'failed', detail: 'stuck', count: 1 })]),
      );
      expect(m.physical_failures.commands_by_detail).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'npc.drive_to', detail: 'stuck' })]),
      );
      expect(m.physical_failures.drive_to_stuck_rate).toBe(1);
      // Ticks: memória do processo (duração e atraso) e linhas do banco.
      expect(m.ticks.process.fast).toMatchObject({ runs: 2, failures: 0, last_tick_no: '43', max_duration_ms: 12.5, avg_duration_ms: 10, max_lag_ms: 30 });
      expect(m.ticks.process.slow).toMatchObject({ runs: 0, failures: 1 });
      expect(m.ticks.db.map((t: { kind: string }) => t.kind).sort()).toEqual(['demographic', 'fast', 'medium', 'slow']);
      // Custo por NPC/dia virtual.
      expect(m.cost_per_npc_virtual_day.days[0]).toMatchObject({
        virtual_day: '2026-03-10',
        npcs: 1,
        calls: 2,
        tokens: 160,
        cost_micro_usd: 1500,
        cost_usd_per_npc: 0.0015,
      });
      expect(m.cost_per_npc_virtual_day.top_npc_days[0]).toMatchObject({ citizen_id: CARLOS, cost_micro_usd: 1500 });
      expect(m.money).toMatchObject({ open: expect.any(Array), uncertain_total: expect.any(Number), ledger_errors: { handler_errors: 0 } });
      expect(m.ai_budget.usage_in_window).toEqual(expect.arrayContaining([expect.objectContaining({ purpose: 'intent', calls: 1 })]));
      // Nada de texto de jogador na resposta.
      expect(res.body).not.toContain('segredo do jogador');
    } finally {
      await app.close();
    }
  });

  it('detail e motivo fora da lista fechada viram "other", mesmo com cara de código', async () => {
    const cmd = await enqueueCommand(db.pool, {
      type: 'npc.dematerialize',
      payload: { citizen_id: CARLOS, task_id: randomUUID() },
      causedBy: 'teste:obs',
    });
    await db.pool.query(`UPDATE bridge_commands SET status = 'failed', completed_at = now(), result = $2 WHERE id = $1`, [
      cmd.id,
      JSON.stringify({ status: 'failed', detail: 'Fulano Saiu Do Jogo', data: {}, reported_at: new Date().toISOString(), source: 'bridge' }),
    ]);
    // Valores plantados com formato de código (snake_case com sufixo), fora da lista.
    const planted = await enqueueCommand(db.pool, {
      type: 'npc.drive_to',
      payload: { citizen_id: CARLOS, task_id: randomUUID(), destination: { x: 1, y: 2, z: 3 } },
      causedBy: 'teste:obs',
    });
    await db.pool.query(`UPDATE bridge_commands SET status = 'failed', completed_at = now(), result = $2 WHERE id = $1`, [
      planted.id,
      JSON.stringify({ status: 'failed', detail: 'fulano_tal:x', data: {}, reported_at: new Date().toISOString(), source: 'bridge' }),
    ]);
    await db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at) VALUES (gen_random_uuid(), 'npc.entity.state', $1, now())`,
      [JSON.stringify({ citizen_id: CARLOS, task_id: randomUUID(), state: 'stuck', coords: { x: 0, y: 0, z: 0 }, heading: 0, detail: 'marcela_quintanilha:senha' })],
    );
    await db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, status, failure_reason, finished_at)
       VALUES ('PICKUP_PLAYER', true, $1, 'teste:obs', 'failed', 'fulano_tal', now())`,
      [CARLOS],
    );
    const app = await buildApp({
      config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: ADMIN_TOKEN },
      pool: db.pool,
      logger: pino({ level: 'silent' }),
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/v1/admin/metrics', headers: asAdmin });
      expect(res.body).not.toContain('Fulano');
      expect(res.body).not.toMatch(/fulano|marcela/i);
      const m = res.json();
      expect(m.commands.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'npc.dematerialize', status: 'failed', detail: 'other' }),
          expect.objectContaining({ type: 'npc.drive_to', status: 'failed', detail: 'other' }),
          // Código conhecido continua aparecendo.
          expect.objectContaining({ type: 'npc.drive_to', status: 'failed', detail: 'stuck' }),
        ]),
      );
      expect(m.physical_failures.commands_by_detail).toEqual(expect.arrayContaining([expect.objectContaining({ detail: 'other' })]));
      expect(m.physical_failures.entity_states).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'stuck', detail: 'other' })]));
      expect(m.physical_failures.tasks_by_reason).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'other' })]));
      // Sem EngineMetrics: process null e ticks.process vazio.
      expect(res.json().process).toBeNull();
      expect(res.json().ticks.process).toEqual({});
    } finally {
      await app.close();
    }
  });
});

describe('evento recusado não leva valor cru para o log', () => {
  it('id só se for UUID; tipo desconhecido e payload inválido só pela classe', async () => {
    const { logger, lines } = captureLogger();
    const goodId = randomUUID();
    await ingestEvents({ pool: db.pool, registry: new EventHandlerRegistry(), logger }, [
      { id: 'ZZID nome do jogador', type: 'player.loaded', occurred_at: new Date().toISOString(), payload: {} },
      { id: goodId, type: 'ZZTIPO texto livre', occurred_at: new Date().toISOString(), payload: {} },
      { id: randomUUID(), type: 'player.dropped', occurred_at: new Date().toISOString(), payload: { citizenid: 'ZZPAYLOAD texto', reason: 7 } },
      'ZZLIXO',
    ]);
    const rejected = lines.filter((l) => l.msg === 'evento recusado (payload fora do contrato)');
    expect(rejected).toHaveLength(4);
    expect(rejected.map((l) => l.reason)).toEqual(['invalid_envelope', 'unknown_type', 'invalid_payload', 'invalid_envelope']);
    expect(rejected[0]!.event_id).toBeNull();
    expect(rejected[1]!.event_id).toBe(goodId);
    expect(JSON.stringify(lines)).not.toMatch(/ZZ/);
  });
});

describe('cache do /metrics', () => {
  it('LRU limitado: a entrada mais antiga sai quando passa do limite', async () => {
    const { default: Fastify } = await import('fastify');
    const { adminMetrics } = await import('../src/http/admin/metrics.js');
    const app = Fastify();
    const ext = adminMetrics(undefined, { cacheMs: 60_000, cacheMax: 2 });
    await app.register(async (scope) => ext(scope, { pool: db.pool }));
    try {
      const at = async (w: number) => (await app.inject({ method: 'GET', url: `/metrics?window_s=${w}` })).json().generated_at as string;
      const tick = () => new Promise((r) => setTimeout(r, 5));
      const a6 = await at(600);
      await tick();
      const a7 = await at(700);
      await tick();
      expect(await at(600)).toBe(a6); // do cache, e vira a mais recente
      await tick();
      const a8 = await at(800); // passa do limite (2): sai a menos recente, 700
      await tick();
      expect(await at(800)).toBe(a8);
      expect(await at(700)).not.toBe(a7); // recalculada: tinha saído do cache
    } finally {
      await app.close();
    }
  });

  it('responde do cache por alguns segundos (mesmos parâmetros)', async () => {
    const app = await buildApp({
      config: { LW_BRIDGE_TOKEN: BRIDGE_TOKEN, LW_ADMIN_TOKEN: ADMIN_TOKEN },
      pool: db.pool,
      logger: pino({ level: 'silent' }),
    });
    try {
      const get = async (q = '') => (await app.inject({ method: 'GET', url: `/v1/admin/metrics${q}`, headers: asAdmin })).json();
      const a = await get();
      await ingestEvents({ pool: db.pool, registry: new EventHandlerRegistry(), logger: pino({ level: 'silent' }) }, [
        ev('player.position', { citizenid: 'QBXCACHE', coords: { x: 0, y: 0, z: 0 }, heading: 0 }),
      ]);
      const b = await get();
      expect(b.generated_at).toBe(a.generated_at);
      expect(b.events.in_window).toBe(a.events.in_window);
      // Outros parâmetros: outra entrada do cache, já com o evento novo.
      const c = await get('?window_s=3601');
      expect(c.events.in_window).toBe(a.events.in_window + 1);
    } finally {
      await app.close();
    }
  });
});

describe('runtime: métricas de tick e orçamento de IA ligados', () => {
  it('startEngine registra expireStale no tick lento e mede os ticks', async () => {
    const world = await createTestDatabase('obs_rt');
    try {
      await runMigrations(world.pool);
      const config = loadConfig({
        LW_DATABASE_URL: world.url,
        LW_REDIS_URL: 'redis://127.0.0.1:1/0',
        LW_BRIDGE_TOKEN: BRIDGE_TOKEN,
        LW_ADMIN_TOKEN: ADMIN_TOKEN,
        LW_TIME_SCALE: '100',
        LW_TICK_FAST_S: '10',
        LW_CLOCK_CHECKPOINT_MS: '100',
      });
      const engine = await startEngine(config, pino({ level: 'silent' }), { listen: false });
      try {
        expect(engine.tickRegistry.handlersFor('slow').map((h) => h.name)).toContain('ai_budget:expire_stale');
        // Reserva órfã: fechada pelo estimado.
        await world.pool.query(
          `INSERT INTO ai_usage (purpose, model, real_day, reserved_tokens, est_cost_micro_usd, scopes, status, created_at)
           VALUES ('intent', 'm', current_date, 10, 123, ARRAY['global:2026-01'], 'reserved', now() - interval '1 day')`,
        );
        expect(await engine.aiBudget.expireStale(config.LW_AI_STALE_RESERVATION_S * 1000)).toBe(1);

        await expect.poll(() => engine.metrics.snapshot().ticks.fast?.runs ?? 0, { timeout: 5000 }).toBeGreaterThan(1);
        const res = await engine.app.inject({ method: 'GET', url: '/v1/admin/metrics', headers: asAdmin });
        expect(res.statusCode).toBe(200);
        expect(res.json().ticks.process.fast.runs).toBeGreaterThan(1);
        expect(res.json().ticks.process.fast.last_duration_ms).toEqual(expect.any(Number));
      } finally {
        await engine.stop();
      }
    } finally {
      await world.drop();
    }
  });
});

describe('replay de conferência (npm run replay)', () => {
  it('copia para base descartável, replaya a janela e confere projeção e snapshot', async () => {
    const source = await createTestDatabase('obs_src');
    const scratch = await createTestDatabase('obs_scr');
    try {
      await runMigrations(source.pool);
      await runMigrations(scratch.pool);
      const registry = new EventHandlerRegistry();
      const silent = pino({ level: 'silent' });
      const t0 = new Date();
      await ingestEvents({ pool: source.pool, registry, logger: silent }, [
        ev('player.loaded', { citizenid: 'QBXA', name: 'Ana', phone_number: '', coords: { x: 1, y: 1, z: 1 }, heading: 0 }),
        ev('player.loaded', { citizenid: 'QBXB', name: 'Bia', phone_number: '' }),
        ev('player.position', { citizenid: 'QBXA', coords: { x: 5, y: 5, z: 5 }, heading: 90 }),
      ]);
      const good = await foldEvents(source.pool, presenceProjection);
      await saveSnapshot(source.pool, presenceProjection, good);
      await ingestEvents({ pool: source.pool, registry, logger: silent }, [ev('player.dropped', { citizenid: 'QBXB', reason: 'saiu' })]);
      const t1 = new Date(Date.now() + 1000);

      const ok = await replayCheck({ source: source.pool, scratch: scratch.pool, from: t0, to: t1, registry, logger: silent });
      expect(ok).toMatchObject({ ok: true, events_copied: 4, events_in_window: 4 });
      expect(ok.projections[0]).toMatchObject({ projection: 'presence', replay_matches: true, snapshot_matches: true });

      // Snapshot corrompido na origem: o replay acusa (sem ecoar valores, só caminhos).
      await source.pool.query(
        `INSERT INTO world_snapshots (projection, last_ingest_seq, state) VALUES ('presence', $1, $2)`,
        [good.lastSeq.toString(), JSON.stringify({ online: { QBXZ: { name: 'Zé', coords: null, heading: null, since: 'x' } } })],
      );
      const scratch2 = await createTestDatabase('obs_scr2');
      try {
        await runMigrations(scratch2.pool);
        const bad = await replayCheck({ source: source.pool, scratch: scratch2.pool, from: t0, to: t1, registry, logger: silent });
        expect(bad.ok).toBe(false);
        expect(bad.projections[0]!.snapshot_matches).toBe(false);
        expect(bad.projections[0]!.snapshot_diff).toEqual(expect.arrayContaining(['$.online.QBXZ (só na réplica)']));
        expect(JSON.stringify(bad)).not.toContain('Zé');
      } finally {
        await scratch2.drop();
      }
    } finally {
      await scratch.drop();
      await source.drop();
    }
  });

  it('janela exata por ingest_seq (--from-seq/--to-seq)', async () => {
    const source = await createTestDatabase('obs_seq');
    const scratch = await createTestDatabase('obs_seq_s');
    try {
      await runMigrations(source.pool);
      await runMigrations(scratch.pool);
      const registry = new EventHandlerRegistry();
      const silent = pino({ level: 'silent' });
      await ingestEvents({ pool: source.pool, registry, logger: silent }, [
        ev('player.loaded', { citizenid: 'QBXA', name: 'Ana', phone_number: '' }),
        ev('player.loaded', { citizenid: 'QBXB', name: 'Bia', phone_number: '' }),
        ev('player.dropped', { citizenid: 'QBXA', reason: 'saiu' }),
      ]);
      const r = await replayCheck({ source: source.pool, scratch: scratch.pool, seq: { afterSeq: 1n, untilSeq: 2n }, registry, logger: silent });
      expect(r).toMatchObject({ ok: true, from: null, to: null, after_seq: '1', until_seq: '2', events_in_window: 1, events_copied: 2 });
    } finally {
      await scratch.drop();
      await source.drop();
    }
  });

  it('diffPaths lista só caminhos', () => {
    expect(diffPaths({ a: 1, b: { c: 'x' } }, { a: 1, b: { c: 'y' }, d: 2 })).toEqual(['$.b.c', '$.d (só na réplica)']);
    expect(diffPaths({ a: [1] }, { a: [1] })).toEqual([]);
  });
});

