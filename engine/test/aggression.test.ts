// Agressão autônoma, fatia AGR-02 (ADR 0013 §4): gatilhos, jobs agr_eval/agr_close, escada,
// limites e CONFRONT. Determinístico: relógio virtual e relógio REAL controlados pelo teste, sorteios
// semeados por cena. Cobre AGR-T01, T04, T05, T06, T09, T15, T16, T17, T18, T21 e T22.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityWorker, loadActivityConfig, type ActivityConfig } from '../src/activity/index.js';
import type { VirtualClock } from '../src/clock/clock.js';
import { withTransaction } from '../src/db.js';
import {
  loadAggressionConfig,
  maybeEncounter,
  provocationHook,
  provocationP,
  recordSceneResult,
  registerTrigger,
  rollMilli,
  worldContext,
  type AggressionConfig,
  type ConfrontCommand,
  type ConfrontEmitter,
} from '../src/domain/aggression/index.js';
import { stableUuid } from '../src/domain/population/random.js';
import { writeEntry } from '../src/domain/relations/repository.js';
import { collectMetrics } from '../src/http/admin/metrics.js';
import { runMigrations } from '../src/migrate.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 120_000 });

const VT0 = new Date('2026-03-02T08:00:00.000Z');
const HOUR = 3_600_000;
const NPC_POS = { x: 100, y: 100, z: 30 };
const PLAYER_POS = { x: 105, y: 100, z: 30 };

interface World {
  db: TestDatabase;
  cfg: ActivityConfig;
  agr: AggressionConfig;
  clock: { t: Date; now(): Date };
  real: { t: number };
  worker: ActivityWorker;
  emitted: Array<{ cmd: ConfrontCommand; key: string }>;
  logs: string[];
  npc: string;
  player: string;
  qbox: string;
}

const worlds: TestDatabase[] = [];
afterEach(async () => {
  for (const db of worlds.splice(0)) await db.drop();
});

interface Opts {
  env?: Record<string, string>;
  /** Sem emissor (a AGR-03 ainda não existe). */
  noEmitter?: boolean;
  npcTraits?: Record<string, number>;
}

async function makeWorld(o: Opts = {}): Promise<World> {
  const db = await createTestDatabase('agr');
  worlds.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
  const clock = { t: VT0, now() { return this.t; } };
  const real = { t: Date.now() };
  const env = { LW_AGR_ENABLED: 'true', LW_BRIDGE_CAPABILITIES: 'patrol,confront', ...o.env };
  const agr: AggressionConfig = { ...loadAggressionConfig(env), realNowMs: () => real.t };
  const cfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'agr-1', bEnabled: false, workers: { A: 4, B: 0, C: 4 }, agr };
  const emitted: World['emitted'] = [];
  const emitter: ConfrontEmitter = { confront: async (_c, cmd, key) => void emitted.push({ cmd, key }) };
  const logs: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void logs.push(s) });
  const stampClock = { peek: async () => clock.t, stamp: async () => clock.t } as unknown as VirtualClock;
  const tasks = new TaskEngine({ clock: stampClock, logger, density: new PhysicalDensity({ maxPerRegion: 1000 }) });
  const worker = new ActivityWorker({ pool: db.pool, clock, cfg, logger, agr: { tasks, ...(o.noEmitter ? {} : { emitter }) } });
  const npc = await insertNpc(db.pool, { first_name: 'Brutus', traits: { temperament: { v: 1, temper: 100, warmth: 0, ...o.npcTraits } } });
  const qbox = `P${randomUUID().slice(0, 8)}`;
  const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogadora', $1) RETURNING id`, [qbox]);
  const w: World = { db, cfg, agr, clock, real, worker, emitted, logs, npc, player: rows[0]!.id, qbox };
  await place(w, w.npc, NPC_POS);
  await playerAt(w, PLAYER_POS);
  await setAxes(w, { anger: 100, grudge: 100 });
  return w;
}

async function place(w: World, citizenId: string, p: { x: number; y: number; z: number }, state = 'materialized'): Promise<void> {
  await w.db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'npc.entity.state', $2::jsonb, now(), $3)`,
    [randomUUID(), JSON.stringify({ citizen_id: citizenId, task_id: randomUUID(), state, coords: p, heading: 0 }), w.clock.t],
  );
}

async function playerAt(w: World, p: { x: number; y: number; z: number }): Promise<void> {
  await w.db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'player.position', $2::jsonb, now(), $3)`,
    [randomUUID(), JSON.stringify({ citizenid: w.qbox, coords: p, heading: 0 }), w.clock.t],
  );
}

/** Eixos do NPC sobre o jogador em pontos (o par grava em milésimos). */
async function setAxes(w: World, a: { anger?: number; grudge?: number; affection?: number }, npc = w.npc): Promise<void> {
  await withTransaction(w.db.pool, async (c) => {
    await c.query('SELECT id FROM citizens WHERE id = $1 FOR UPDATE', [npc]);
    await writeEntry(c, w.agr.rel, {
      subject: npc,
      object: w.player,
      kind: 'insult',
      source: 'speech',
      idempotencyKey: `test:axes:${randomUUID()}`,
      causedBy: `test:axes`,
      at: w.clock.t,
      delta: () => ({ anger: (a.anger ?? 0) * 1000, grudge: (a.grudge ?? 0) * 1000, affection: (a.affection ?? 0) * 1000, trust: 0 }),
    });
  });
}

let n = 0;
async function trigger(w: World, o: { event?: string; p?: number; kind?: 'provocation' | 'encounter' | 'scene_step'; npc?: string; at?: Date } = {}) {
  const event = o.event ?? `msg:ev-${++n}-${randomUUID().slice(0, 6)}`;
  const r = await withTransaction(w.db.pool, (c) =>
    registerTrigger(c, w.agr, {
      npcId: o.npc ?? w.npc,
      targetRef: `player:${w.qbox}`,
      kind: o.kind ?? 'provocation',
      eventId: event,
      p: o.p ?? 10,
      virtualTime: o.at ?? w.clock.t,
      causedBy: event.includes(':') ? event : `msg:${event}`,
    }),
  );
  return { event, r };
}

const rows = async <T extends object>(w: World, sql: string, params: unknown[] = []) => (await w.db.pool.query<T & Record<string, unknown>>(sql, params)).rows;

const evaluations = (w: World) =>
  rows<{ action: string; blocked_reason: string | null; decided_step: number; roll_milli: number | null; scene_id: string | null; net_milli: number | null; caused_by: string; idempotency_key: string }>(
    w,
    `SELECT action, blocked_reason, decided_step, roll_milli, scene_id, net_milli, caused_by, idempotency_key FROM aggression_evaluations ORDER BY seq`,
  );

const scenes = (w: World) => rows<{ id: string; status: string; step: number; max_step: number; rolls: Record<string, number>; outcome: string | null; unrestrained: boolean; task_id: string | null }>(w, `SELECT id, status, step, max_step, rolls, outcome, unrestrained, task_id FROM aggression_scenes ORDER BY started_virtual, id`);

/** Procura um evento cujo sorteio do degrau caia dentro do que o teste quer. */
function eventWith(pred: (m2: number, m3: number) => boolean): string {
  for (let i = 0; i < 100_000; i++) {
    const ev = `msg:find-${i}`;
    const id = stableUuid(`agr:scene:${ev}`);
    if (pred(rollMilli('mvp', id, 'step:2'), rollMilli('mvp', id, 'step:3'))) return ev;
  }
  throw new Error('nenhum evento serve');
}

/** Cena antiga já fechada (arranjo dos limites). */
async function oldScene(w: World, o: { closedAt: Date; maxStep: number; npc?: string; contactReal?: Date | null; target?: string; unrestrained?: boolean }): Promise<void> {
  await w.db.pool.query(`INSERT INTO agr_rules_versions (version, config_hash, config) VALUES (1, 'x', '{}') ON CONFLICT DO NOTHING`);
  await w.db.pool.query(
    `INSERT INTO aggression_scenes (id, npc_citizen_id, target_ref, status, step, max_step, unrestrained, started_virtual, closed_virtual, started_real, step_since_real, contact_real, caused_by, rules_version)
     VALUES ($1, $2, $3, 'closed', $4, $4, $7, $5, $5, now(), now(), $6, 'agr:old', (SELECT min(version) FROM agr_rules_versions))`,
    [randomUUID(), o.npc ?? w.npc, o.target ?? `player:${w.qbox}`, o.maxStep, o.closedAt, o.contactReal ?? null, o.unrestrained ?? false],
  );
}

/** Passam os 10 s reais sem queda (AGR-04): o fechamento reagendado roda já. */
async function quiet(w: World): Promise<void> {
  w.real.t += 10_001;
  await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'agr_close' AND status = 'pending'`);
  await w.worker.drain();
}

async function startScene(w: World, event?: string): Promise<string> {
  const ev = event ?? `msg:start-${randomUUID().slice(0, 8)}`;
  await trigger(w, { event: ev });
  await w.worker.drain();
  const s = (await scenes(w)).filter((x) => x.status === 'active');
  expect(s).toHaveLength(1);
  return s[0]!.id;
}

describe('AGR-02: desligado por padrão', () => {
  it('LW_AGR_ENABLED=false: nenhum gatilho enfileira job nem grava linha', async () => {
    const w = await makeWorld({ env: { LW_AGR_ENABLED: 'false' } });
    const { r } = await trigger(w);
    expect(r).toEqual({ registered: false, reason: 'disabled' });
    expect((await rows(w, `SELECT 1 FROM aggression_triggers`)).length).toBe(0);
    expect((await rows(w, `SELECT 1 FROM activity_jobs WHERE kind = 'agr_eval'`)).length).toBe(0);
    expect(loadAggressionConfig({}).enabled).toBe(false);
  });

  it('o CHECK de activity_jobs.kind traz a lista inteira, com agr_eval e agr_close', async () => {
    const w = await makeWorld();
    const { rows: r } = await w.db.pool.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'activity_jobs_kind_check'`);
    for (const k of ['layer_a', 'layer_b_plan', 'layer_c_step', 'relevance', 'agr_eval', 'agr_close', 'agr_restitution']) expect(r[0]!.def).toContain(`'${k}'`);
  });
});

describe('AGR-02: avaliação e escada', () => {
  it('AGR-T01: o mesmo gatilho e o mesmo snapshot dão o mesmo scene_id, decided_step e roll_milli; reprocessar não duplica', async () => {
    const ev = eventWith((m2) => m2 < 300);
    const run = async () => {
      const w = await makeWorld();
      await trigger(w, { event: ev });
      await w.worker.drain();
      await trigger(w, { event: 'msg:second' });
      w.real.t += 10_000;
      await w.worker.drain();
      // reprocessa: nada novo para consumir
      await w.worker.drain();
      return { ev: await evaluations(w), sc: await scenes(w) };
    };
    const a = await run();
    const b = await run();
    expect(a.ev.map((e) => [e.action, e.decided_step, e.roll_milli, e.scene_id])).toEqual(b.ev.map((e) => [e.action, e.decided_step, e.roll_milli, e.scene_id]));
    expect(a.ev).toHaveLength(2);
    expect(a.ev[0]).toMatchObject({ action: 'start', decided_step: 1, scene_id: stableUuid(`agr:scene:${ev}`) });
    expect(a.ev[1]).toMatchObject({ action: 'rise', decided_step: 2, roll_milli: rollMilli('mvp', stableUuid(`agr:scene:${ev}`), 'step:2') });
    expect(a.sc[0]!.id).toBe(stableUuid(`agr:scene:${ev}`));
    expect(a.sc[0]!.rolls['2']).toBe(a.ev[1]!.roll_milli);
    expect(new Set(a.ev.map((e) => e.idempotency_key)).size).toBe(2);
  });

  it('a cena começa em D1 com o comando (verbal, fala do mundo) e cria a tarefa CONFRONT sem deslocamento', async () => {
    const w = await makeWorld();
    const id = await startScene(w);
    expect(w.emitted).toHaveLength(1);
    expect(w.emitted[0]!.cmd).toMatchObject({ sceneId: id, npcId: w.npc, targetCitizenid: w.qbox, step: 'verbal', weapon: 'none', stopHp: 0 });
    expect(w.emitted[0]!.cmd.bark?.text.length).toBeGreaterThan(0);
    expect(w.emitted[0]!.key).toBe(`agr:${id}:step:1`);
    const t = await rows<{ type: string; is_movement: boolean; status: string }>(w, `SELECT type, is_movement, status FROM tasks WHERE assignee_citizen_id = $1`, [w.npc]);
    expect(t).toEqual([{ type: 'CONFRONT', is_movement: false, status: 'in_progress' }]);
    const close = await rows<{ status: string }>(w, `SELECT status FROM activity_jobs WHERE kind = 'agr_close' AND citizen_id = $1`, [w.npc]);
    expect(close).toEqual([{ status: 'pending' }]);
  });

  it('AGR-T03 no banco: gatilhos seguidos sem esperar o tempo mínimo nunca sobem; depois dele, um degrau só', async () => {
    const w = await makeWorld();
    const ev = eventWith((m2) => m2 < 300);
    await startScene(w, ev);
    for (let i = 0; i < 3; i++) {
      await trigger(w);
      await w.worker.drain();
    }
    expect((await scenes(w))[0]!.step).toBe(1);
    expect((await evaluations(w)).slice(1).every((e) => e.action === 'hold' && e.roll_milli === null)).toBe(true);
    w.real.t += 8_000;
    await trigger(w);
    await w.worker.drain();
    const s = (await scenes(w))[0]!;
    expect(s.step).toBe(2); // um degrau, nunca D3 numa avaliação só
    expect(w.emitted.map((e) => e.cmd.step)).toEqual(['verbal', 'shove']);
  });

  it('um sorteio por degrau e por cena: o que falhou fica gravado e 20 gatilhos não o refazem', async () => {
    const w = await makeWorld();
    const ev = eventWith((m2) => m2 >= 700);
    await startScene(w, ev);
    w.real.t += 10_000;
    for (let i = 0; i < 20; i++) {
      await trigger(w);
      await w.worker.drain();
    }
    const s = (await scenes(w))[0]!;
    expect(s.step).toBe(1);
    expect(Object.keys(s.rolls)).toEqual(['2']);
    const rolled = (await evaluations(w)).filter((e) => e.roll_milli !== null);
    expect(new Set(rolled.map((e) => e.roll_milli)).size).toBe(1);
  });

  it('D3: o freio vai a 130 HP; o ramo sem freio (se sorteado e dentro do teto semanal) vai a 0', async () => {
    const w = await makeWorld({ env: { LW_AGR_LETHAL_P: '1' } });
    const ev = eventWith((m2, m3) => m2 < 300 && m3 < 200);
    await startScene(w, ev);
    for (let i = 0; i < 2; i++) {
      w.real.t += 10_000;
      await trigger(w);
      await w.worker.drain();
    }
    const s = (await scenes(w))[0]!;
    expect(s.step).toBe(3);
    expect(s.unrestrained).toBe(true); // LW_AGR_LETHAL_P=1 e nenhuma outra cena na semana
    expect(w.emitted.at(-1)!.cmd).toMatchObject({ step: 'brawl', stopHp: 0 });
    // o teto semanal (1): a segunda cena sem freio da semana vira briga com freio
    const w2 = await makeWorld({ env: { LW_AGR_LETHAL_P: '1', LW_AGR_NPC_COOLDOWN_H: '0', LW_AGR_PAIR_COOLDOWN_H: '0', LW_AGR_MAX_SCENES_PER_DAY: '9', LW_AGR_MAX_VS_PLAYER_PER_DAY: '9', LW_AGR_MIN_REAL_GAP_MIN: '0' } });
    await oldScene(w2, { closedAt: new Date(VT0.getTime() - 2 * HOUR), maxStep: 3, unrestrained: true, npc: await insertNpc(w2.db.pool, { first_name: 'Outro' }) });
    await startScene(w2, ev);
    for (let i = 0; i < 2; i++) {
      w2.real.t += 10_000;
      await trigger(w2);
      await w2.worker.drain();
    }
    const s2 = (await scenes(w2)).find((x) => x.status === 'active')!;
    expect(s2.step).toBe(3);
    expect(s2.unrestrained).toBe(false);
    expect(w2.emitted.at(-1)!.cmd).toMatchObject({ step: 'brawl', stopHp: 130 });
  });

  it('AGR-T15: o jogador pede desculpa (a raiva cai) e a cena encerra (disengage); o NPC vai embora', async () => {
    const w = await makeWorld();
    const id = await startScene(w);
    // o pedido de desculpa derruba a raiva e o rancor (ADR 0010 §5.1)
    await setAxes(w, { anger: -99, grudge: -99 });
    await trigger(w, { p: 0, kind: 'encounter' });
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'disengage', decided_step: 0 });
    // o agr_close pendente passou a rodar já e fechou a cena
    await w.worker.drain();
    const s = (await scenes(w))[0]!;
    expect(s).toMatchObject({ id, status: 'closed', outcome: 'disengage' });
    const cmds = await rows<{ type: string; payload: { mode?: string } }>(w, `SELECT type, payload FROM bridge_commands WHERE type = 'npc.dematerialize'`);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.payload.mode).toBe('when_hidden');
    expect((await rows<{ status: string }>(w, `SELECT status FROM tasks WHERE type = 'CONFRONT'`))[0]!.status).toBe('completed');
  });

  it('AGR-T22: três gatilhos com um agr_eval pendente: um job só; vale o de maior P e a causa é o evento dele', async () => {
    const w = await makeWorld();
    const a = await trigger(w, { event: 'msg:t22-a', p: 5 });
    const b = await trigger(w, { event: 'msg:t22-b', p: 16 });
    const c = await trigger(w, { event: 'msg:t22-c', p: 0, kind: 'encounter' });
    expect([a.r.merged, b.r.merged, c.r.merged]).toEqual([false, true, true]);
    expect((await rows(w, `SELECT 1 FROM activity_jobs WHERE kind = 'agr_eval' AND status = 'pending'`)).length).toBe(1);
    await w.worker.drain();
    const ev = await evaluations(w);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.idempotency_key).toBe(`agr_eval:${w.npc}:msg:t22-b`);
    expect(ev[0]!.caused_by).toBe('msg:t22-b');
    // os três foram consumidos: nada novo para avaliar
    await w.worker.drain();
    expect(await evaluations(w)).toHaveLength(1);
  });
});

describe('AGR-02: limites e estados protegidos', () => {
  const free = { LW_AGR_NPC_COOLDOWN_H: '24', LW_AGR_PAIR_COOLDOWN_H: '72', LW_AGR_MIN_REAL_GAP_MIN: '0' };

  it('AGR-T05: cooldown do NPC (24 h) e do par (72 h), por hora virtual', async () => {
    const w = await makeWorld({ env: free });
    await oldScene(w, { closedAt: VT0, maxStep: 2 });
    // 23 h depois: cooldown do NPC
    w.clock.t = new Date(VT0.getTime() + 23 * HOUR);
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'npc_cooldown' });
    // 25 h depois: o NPC já pode, mas o par ainda não (72 h)
    w.clock.t = new Date(VT0.getTime() + 25 * HOUR);
    await place(w, w.npc, NPC_POS);
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'pair_cooldown' });
    // 73 h depois: avaliação normal
    w.clock.t = new Date(VT0.getTime() + 73 * HOUR);
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'start', decided_step: 1 });
  });

  it('o NPC em cooldown vale para outro alvo; o par de uma cena só verbal esfria em 2 h', async () => {
    const w = await makeWorld({ env: free });
    await oldScene(w, { closedAt: VT0, maxStep: 1 });
    w.clock.t = new Date(VT0.getTime() + 1 * HOUR);
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'pair_cooldown' });
    w.clock.t = new Date(VT0.getTime() + 3 * HOUR);
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'start' });
  });

  it('AGR-T05: o intervalo real de 20 min vale mesmo com os tetos virtuais livres', async () => {
    const w = await makeWorld({ env: { ...free, LW_AGR_MIN_REAL_GAP_MIN: '20', LW_AGR_MAX_SCENES_PER_DAY: '9', LW_AGR_MAX_VS_PLAYER_PER_DAY: '9', LW_AGR_NPC_COOLDOWN_H: '0', LW_AGR_PAIR_COOLDOWN_H: '0' } });
    const ev = eventWith((m2) => m2 < 300);
    await oldScene(w, { closedAt: new Date(VT0.getTime() - 48 * HOUR), maxStep: 2, npc: await insertNpc(w.db.pool, { first_name: 'Antes' }), contactReal: new Date(w.real.t - 5 * 60_000) });
    await startScene(w, ev);
    w.real.t += 10_000;
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'real_gap' });
    expect((await scenes(w)).find((s) => s.status === 'active')!.step).toBe(1);
    // passados 20 min reais desde o contato anterior, sobe
    w.real.t += 16 * 60_000;
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'rise', decided_step: 2 });
  });

  it('o teto diário de cenas com contato contra o jogador (1 por dia virtual) bloqueia a subida a D2', async () => {
    const w = await makeWorld({ env: { ...free, LW_AGR_NPC_COOLDOWN_H: '0', LW_AGR_PAIR_COOLDOWN_H: '0' } });
    const ev = eventWith((m2) => m2 < 300);
    await oldScene(w, { closedAt: VT0, maxStep: 2, npc: await insertNpc(w.db.pool, { first_name: 'Antes' }) });
    await startScene(w, ev);
    w.real.t += 10_000;
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'player_day_cap' });
  });

  it('AGR-T06: duas avaliações elegíveis em paralelo: uma cena só; a outra fica bloqueada pelo limite; sem deadlock', async () => {
    const w = await makeWorld({ env: free });
    const other = await insertNpc(w.db.pool, { first_name: 'Segundo', traits: { temperament: { v: 1, temper: 100, warmth: 0 } } });
    await place(w, other, { x: 101, y: 100, z: 30 });
    await setAxes(w, { anger: 100, grudge: 100 }, other);
    await trigger(w, { event: 'msg:par-1' });
    await trigger(w, { event: 'msg:par-2', npc: other });
    const claimed = await w.worker.claim(['agr_eval'], 10);
    expect(claimed).toHaveLength(2);
    const results = await Promise.all(claimed.map((j) => w.worker.execute(j)));
    expect(results).toEqual(['done', 'done']);
    const sc = await scenes(w);
    expect(sc.filter((s) => s.status === 'active')).toHaveLength(1);
    const ev = await evaluations(w);
    expect(ev.filter((e) => e.action === 'start')).toHaveLength(1);
    expect(ev.filter((e) => e.action === 'blocked').map((e) => e.blocked_reason)).toEqual(['scene_active']);
  });

  it('AGR-T16: estados protegidos não passam (blocked_state): queda, recuperação, login recente, NPC em carro, tarefa com o jogador', async () => {
    const w = await makeWorld({ env: free });
    const check = async (reason: string) => {
      await trigger(w);
      await w.worker.drain();
      expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'protected_state' });
      expect(((await rows<{ inputs: { protected: string } }>(w, `SELECT inputs FROM aggression_evaluations ORDER BY seq DESC LIMIT 1`))[0]!).inputs.protected).toBe(reason);
      expect(await scenes(w)).toHaveLength(0);
      expect(w.emitted).toHaveLength(0);
    };
    // jogador num episódio de queda
    const ep = randomUUID();
    await w.db.pool.query(`INSERT INTO player_down_episodes (id, citizenid, started_at, last_state, caused_by) VALUES ($1, $2, $3, 'last_stand', 'test:ep')`, [ep, w.qbox, new Date(w.real.t)]);
    await check('target_down');
    // episódio encerrado há pouco (hospital, respawn): em carência
    await w.db.pool.query(`UPDATE player_down_episodes SET ended_at = $2, last_state = 'respawned' WHERE id = $1`, [ep, new Date(w.real.t)]);
    await check('target_recovering');
    // passada a carência, o jogador volta a ser alvo; login recente protege de novo
    w.real.t += 31 * 60_000;
    await w.db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at) VALUES ($1, 'player.loaded', $2::jsonb, now(), $3, $4)`,
      [randomUUID(), JSON.stringify({ citizenid: w.qbox, name: 'Jogadora', phone_number: '' }), w.clock.t, new Date(w.real.t - 60_000)],
    );
    await check('target_login_grace');
    w.real.t += 31 * 60_000;
    // NPC dentro de um veículo (deslocamento de carro ativo)
    const car = randomUUID();
    await w.db.pool.query(
      `INSERT INTO tasks (id, type, is_movement, assignee_citizen_id, params, status, caused_by, deadline_virtual)
       VALUES ($1, 'DRIVE_TO', true, $2, '{"physical":"materialized"}'::jsonb, 'en_route', 'test:car', $3)`,
      [car, w.npc, new Date(w.clock.t.getTime() + HOUR)],
    );
    await check('npc_in_vehicle');
    await w.db.pool.query(`UPDATE tasks SET status = 'failed', finished_at = now() WHERE id = $1`, [car]);
    // NPC numa tarefa de deslocamento com o jogador (PICKUP_PLAYER)
    await w.db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, requester_citizen_id, params, status, caused_by, deadline_virtual)
       VALUES ('PICKUP_PLAYER', true, $1, $2, '{"physical":"materialized","on_foot":true}'::jsonb, 'in_progress', 'test:pickup', $3)`,
      [w.npc, w.player, new Date(w.clock.t.getTime() + HOUR)],
    );
    await check('npc_task_with_player');
  });

  it('o alvo longe do NPC (> 15 m) não gera cena (not_near); a distância entra por posição conhecida', async () => {
    const w = await makeWorld({ env: free });
    await playerAt(w, { x: 500, y: 500, z: 30 });
    const { r } = await trigger(w);
    expect(r).toEqual({ registered: false, reason: 'not_near' });
    expect(await scenes(w)).toHaveLength(0);
  });

  it('AGR-T04 no banco: 3 testemunhas e um policial cidadão a 50 m entram na contenção; sem eles, não; viaturas não contam', async () => {
    const w = await makeWorld({ env: free });
    const target = { ref: `player:${w.qbox}`, citizenId: w.player, qboxCitizenid: w.qbox, firstName: 'Jogadora' };
    const ctx = () => withTransaction(w.db.pool, (c) => worldContext(c, w.agr, w.npc, NPC_POS, target, 30 * 60_000));
    expect(await ctx()).toMatchObject({ witnesses: 0, police: 0, authority: 0, custody: 0 });
    const wit: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await insertNpc(w.db.pool, { first_name: `Testemunha${i}` });
      wit.push(id);
      await place(w, id, { x: 110 + i, y: 100, z: 30 });
    }
    expect(await ctx()).toMatchObject({ witnesses: 3, police: 0 });
    const cop = await insertNpc(w.db.pool, { first_name: 'Policial' });
    await w.db.pool.query(
      `INSERT INTO occupations (citizen_id, title, salary_cents, valid_from, employment_type) VALUES ($1, 'Policial Militar', 0, $2, 'self_employed')`,
      [cop, VT0],
    );
    await place(w, cop, { x: 150, y: 100, z: 30 }); // 50 m
    expect(await ctx()).toMatchObject({ witnesses: 3, police: 1 });
    // viatura parada (veículo) não é policial cidadão
    await w.db.pool.query(`DELETE FROM occupations WHERE citizen_id = $1`, [cop]);
    expect(await ctx()).toMatchObject({ police: 0 });
    // a avaliação grava o snapshot
    await trigger(w);
    await w.worker.drain();
    const inp = (await rows<{ inputs: Record<string, number> }>(w, `SELECT inputs FROM aggression_evaluations ORDER BY seq DESC LIMIT 1`))[0]!.inputs;
    expect(inp.witnesses).toBe(3);
  });
});

describe('AGR-02: gatilhos ligados ao mundo', () => {
  it('provocation: insulto e ameaça confirmados viram gatilho com P = 5 ou 8 × intensidade; desligada, o gancho nem existe', async () => {
    expect(provocationHook(loadAggressionConfig({}), { warn: () => undefined })).toBeUndefined();
    const w = await makeWorld();
    const hook = provocationHook(w.agr, { warn: () => undefined })!;
    expect(hook).toBeTypeOf('function');
    await withTransaction(w.db.pool, async (c) => {
      await hook(c, { npcId: w.npc, speakerId: w.player, speakerQboxId: w.qbox, act: 'threat', intensity: 2, eventId: 'msg:prov-1', at: w.clock.t });
      // sem citizenid do jogador no turno: nada
      await hook(c, { npcId: w.npc, speakerId: w.player, speakerQboxId: null, act: 'insult', intensity: 1, eventId: 'msg:prov-2', at: w.clock.t });
    });
    const t = await rows<{ kind: string; p_milli: number; caused_by: string; event_id: string }>(w, `SELECT kind, p_milli, caused_by, event_id FROM aggression_triggers`);
    expect(t).toEqual([{ kind: 'provocation', p_milli: 16_000, caused_by: 'msg:prov-1', event_id: 'msg:prov-1:threat' }]);
    expect((await rows(w, `SELECT 1 FROM activity_jobs WHERE kind = 'agr_eval' AND status = 'pending'`)).length).toBe(1);
    expect(provocationP('insult', 3)).toBe(15);
    // um gatilho que falha (NPC sem linha de camada) nunca derruba a transação do turno
    const ghost = randomUUID();
    await withTransaction(w.db.pool, async (c) => {
      await hook(c, { npcId: ghost, speakerId: w.player, speakerQboxId: w.qbox, act: 'insult', intensity: 1, eventId: 'msg:prov-3', at: w.clock.t });
      await c.query('SELECT 1');
    });
  });

  it('provocation: insulto e ameaça da mesma mensagem viram dois gatilhos e a avaliação usa o de maior P', async () => {
    const w = await makeWorld();
    const hook = provocationHook(w.agr, { warn: () => undefined })!;
    await withTransaction(w.db.pool, async (c) => {
      await hook(c, { npcId: w.npc, speakerId: w.player, speakerQboxId: w.qbox, act: 'insult', intensity: 1, eventId: 'msg:both-1', at: w.clock.t });
      await hook(c, { npcId: w.npc, speakerId: w.player, speakerQboxId: w.qbox, act: 'threat', intensity: 2, eventId: 'msg:both-1', at: w.clock.t });
    });
    const t = await rows<{ p_milli: number }>(w, `SELECT p_milli FROM aggression_triggers ORDER BY seq`);
    expect(t.map((x) => x.p_milli)).toEqual([5000, 16_000]);
    await w.worker.drain();
    const ev = await evaluations(w);
    expect(ev).toHaveLength(1);
    expect((await rows<{ p: number }>(w, `SELECT (inputs->>'provocation')::float AS p FROM aggression_evaluations`))[0]!.p).toBe(16);
  });

  it('encounter: dois NPCs na mesma janela virtual têm gatilhos e scene_id distintos; a cena nasce com o fechamento agendado', async () => {
    const w = await makeWorld();
    const npc2 = await insertNpc(w.db.pool, { first_name: 'Outro', traits: { temperament: { v: 1, temper: 100, warmth: 0 } } });
    await place(w, npc2, NPC_POS);
    await setAxes(w, { anger: 100, grudge: 100 }, npc2);
    for (const id of [w.npc, npc2]) {
      const r = await withTransaction(w.db.pool, (c) => maybeEncounter(c, w.agr, { npcId: id, playerCitizenids: [w.qbox], eventId: 'evt-same', virtualTime: w.clock.t, causedBy: 'event:evt-same', axes: async () => ({ anger: 90, grudge: 90 }) }));
      expect(r[0]).toMatchObject({ registered: true });
    }
    const ids = await rows<{ event_id: string }>(w, `SELECT event_id FROM aggression_triggers`);
    expect(new Set(ids.map((x) => stableUuid('agr:scene:' + x.event_id))).size).toBe(2);
    await w.worker.drain();
    const sc = await scenes(w);
    expect(sc).toHaveLength(1);
    expect((await rows(w, `SELECT 1 FROM tasks WHERE type = 'CONFRONT' AND status = 'in_progress'`)).length).toBe(1);
    expect((await rows(w, `SELECT 1 FROM activity_jobs WHERE kind = 'agr_close'`)).length).toBe(1);
  });

  it('encounter: NPC furioso (ou com rancor amargo) perto do jogador gera gatilho P = 0, no máximo um por janela de verificação', async () => {
    const w = await makeWorld();
    const calm = await makeWorld();
    const run = async (x: World, anger: number, grudge: number) =>
      withTransaction(x.db.pool, (c) =>
        maybeEncounter(c, x.agr, {
          npcId: x.npc,
          playerCitizenids: [x.qbox],
          eventId: 'evt-1',
          virtualTime: x.clock.t,
          causedBy: 'event:evt-1',
          axes: async () => ({ anger, grudge }),
        }),
      );
    expect((await run(w, 80, 0))[0]).toMatchObject({ registered: true });
    // a mesma janela de verificação (30 s reais) não gera outro
    expect((await run(w, 80, 0))[0]).toMatchObject({ registered: false, reason: 'duplicate' });
    w.clock.t = new Date(w.clock.t.getTime() + 31_000);
    expect((await run(w, 0, 70))[0]).toMatchObject({ registered: true });
    expect((await rows<{ kind: string; p_milli: number }>(w, `SELECT kind, p_milli FROM aggression_triggers ORDER BY seq`))).toEqual([
      { kind: 'encounter', p_milli: 0 },
      { kind: 'encounter', p_milli: 0 },
    ]);
    // dois eventos de origem diferentes na mesma janela virtual: continua um só por par
    expect(
      (await withTransaction(w.db.pool, (c) => maybeEncounter(c, w.agr, { npcId: w.npc, playerCitizenids: [w.qbox], eventId: 'evt-2', virtualTime: w.clock.t, causedBy: 'event:evt-2', axes: async () => ({ anger: 80, grudge: 0 }) })))[0],
    ).toMatchObject({ registered: false, reason: 'duplicate' });
    // irritado (anger 30) e rancor só ressentido (30): nenhum gatilho
    expect(await run(calm, 30, 30)).toEqual([]);
    expect((await rows(calm, `SELECT 1 FROM aggression_triggers`)).length).toBe(0);
  });
});

describe('AGR-02: ponte, CONFRONT e fechamento', () => {
  it('AGR-T17: sem a capacidade `confront` na ponte (ou sem emissor) nenhuma cena nasce; um alerta, uma vez', async () => {
    for (const w of [await makeWorld({ env: { LW_BRIDGE_CAPABILITIES: 'patrol,talk' } }), await makeWorld({ noEmitter: true })]) {
      await trigger(w);
      await w.worker.drain();
      await trigger(w);
      await w.worker.drain();
      const ev = await evaluations(w);
      expect(ev.map((e) => [e.action, e.blocked_reason])).toEqual([['blocked', 'bridge_unsupported'], ['blocked', 'bridge_unsupported']]);
      expect(await scenes(w)).toHaveLength(0);
      expect(w.emitted).toHaveLength(0);
      expect((await rows(w, `SELECT 1 FROM tasks WHERE type = 'CONFRONT'`)).length).toBe(0);
      expect((await rows(w, `SELECT 1 FROM world_events WHERE type = 'agr.bridge_unsupported'`)).length).toBe(1);
      expect(w.logs.filter((l) => l.includes('agr.bridge_unsupported')).length).toBe(1);
    }
  });

  it('portão da capacidade: `confront` na lista de LW_BRIDGE_CAPABILITIES liga; versão do contrato não conta', () => {
    expect(loadAggressionConfig({ LW_BRIDGE_CAPABILITIES: 'confront' }).bridgeConfront).toBe(true);
    expect(loadAggressionConfig({ LW_BRIDGE_CAPABILITIES: ' talk , confront ' }).bridgeConfront).toBe(true);
    expect(loadAggressionConfig({}).bridgeConfront).toBe(false);
    expect(loadAggressionConfig({ LW_BRIDGE_CAPABILITIES: 'confronto,patrol' }).bridgeConfront).toBe(false);
    expect(loadAggressionConfig({ LW_BRIDGE_CONTRACT_VERSION: '0.7' }).bridgeConfront).toBe(false);
  });

  it('AGR-T21: o NPC a pé com um DRIVE_TO da rotina (sem o jogador): a tarefa falha com interrupted_by_confront, na mesma transação', async () => {
    const w = await makeWorld();
    const old = randomUUID();
    await w.db.pool.query(
      `INSERT INTO tasks (id, type, is_movement, assignee_citizen_id, params, status, caused_by, deadline_virtual)
       VALUES ($1, 'DRIVE_TO', true, $2, '{"physical":"materialized","on_foot":true,"physical_region":"los_santos"}'::jsonb, 'en_route', 'test:routine', $3)`,
      [old, w.npc, new Date(VT0.getTime() + HOUR)],
    );
    const id = await startScene(w);
    const t = (await rows<{ status: string; failure_reason: string | null }>(w, `SELECT status, failure_reason FROM tasks WHERE id = $1`, [old]))[0]!;
    expect(t).toEqual({ status: 'failed', failure_reason: 'interrupted_by_confront' });
    const tr = await rows<{ to_status: string; caused_by: string }>(w, `SELECT to_status, caused_by FROM task_transitions WHERE task_id = $1 AND to_status = 'failed'`, [old]);
    expect(tr).toEqual([{ to_status: 'failed', caused_by: `agr:${id}` }]);
    // um só deslocamento ativo: nenhum (o CONFRONT não é deslocamento)
    expect((await rows(w, `SELECT 1 FROM tasks WHERE assignee_citizen_id = $1 AND is_movement AND status IN ('accepted', 'en_route', 'arrived', 'in_progress')`, [w.npc])).length).toBe(0);
    const confront = (await rows<{ params: { physical_region?: string; physical: string } }>(w, `SELECT params FROM tasks WHERE type = 'CONFRONT'`))[0]!;
    expect(confront.params).toMatchObject({ physical: 'materialized', physical_region: 'los_santos' });
    // depois da cena, a camada A volta a rodar a rotina do NPC: sem tarefa de deslocamento no caminho
    await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'agr_close'`);
    w.real.t += 100_000;
    await w.worker.drain();
    expect((await scenes(w))[0]!.status).toBe('closed');
  });

  it('AGR-T09: cena em D2 sem golpe encerra com target_left: nenhum incidente; memória e efeito no par; cooldown do par', async () => {
    const w = await makeWorld();
    const ev = eventWith((m2) => m2 < 300);
    const id = await startScene(w, ev);
    w.real.t += 10_000;
    await trigger(w);
    await w.worker.drain();
    expect((await scenes(w))[0]!.step).toBe(2);
    const before = (await rows<{ anger: number }>(w, `SELECT anger FROM relationship_state WHERE subject_id = $1 AND object_id = $2`, [w.npc, w.player]))[0]!.anger;
    await withTransaction(w.db.pool, (c) => recordSceneResult(c, { sceneId: id, outcome: 'target_left', hitsDealt: 0, hitsTaken: 0, firstHitBy: null, realAt: new Date(w.real.t) }));
    // AGR-04 (§5.1): o fechamento espera 10 s reais sem queda do alvo; antes disso, reagenda.
    await w.worker.drain();
    expect((await scenes(w))[0]!.status).toBe('closing');
    await quiet(w);
    const s = (await scenes(w))[0]!;
    expect(s).toMatchObject({ status: 'closed', outcome: 'target_left', max_step: 2 });
    expect((await rows(w, `SELECT 1 FROM incidents`)).length).toBe(0);
    // Sem contato, sem carma (§5.1): o D2 sem golpe não grava aggression_d2.
    expect((await rows(w, `SELECT 1 FROM karma_entries WHERE caused_by = $1`, [`agr:${id}`])).length).toBe(0);
    const mem = await rows<{ content: string; source: string; predicate: string }>(w, `SELECT content, source, predicate FROM memories WHERE citizen_id = $1`, [w.npc]);
    expect(mem).toHaveLength(1);
    expect(mem[0]).toMatchObject({ predicate: 'aggression_scene', source: `witnessed:agr:${id}` });
    expect(mem[0]!.content).toContain('empurrei');
    const after = (await rows<{ anger: number }>(w, `SELECT anger FROM relationship_state WHERE subject_id = $1 AND object_id = $2`, [w.npc, w.player]))[0]!.anger;
    expect(after).toBe(before - Math.round(before * 0.5));
    expect((await rows<{ kind: string; caused_by: string }>(w, `SELECT kind, caused_by FROM relationship_entries WHERE kind = 'aggression_done'`))).toEqual([{ kind: 'aggression_done', caused_by: `agr:${id}` }]);
    // cooldown: uma hora depois, o par segue em cooldown
    w.clock.t = new Date(VT0.getTime() + HOUR);
    await trigger(w);
    await w.worker.drain();
    expect((await evaluations(w)).at(-1)).toMatchObject({ action: 'blocked', blocked_reason: 'npc_cooldown' });
    expect((await rows<{ type: string }>(w, `SELECT type FROM bridge_commands WHERE type = 'npc.dematerialize'`)).length).toBe(1);
  });

  it('a cena que não termina fecha por tempo (LW_AGR_SCENE_MAX_S = 90 s reais), sem resultado', async () => {
    const w = await makeWorld();
    const id = await startScene(w);
    // o job de fechamento acorda antes da hora (relógio real do teste): reagenda
    await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'agr_close'`);
    w.real.t += 30_000;
    await w.worker.drain();
    expect((await scenes(w))[0]!.status).toBe('active');
    expect((await rows(w, `SELECT 1 FROM activity_jobs WHERE kind = 'agr_close' AND status = 'pending'`)).length).toBe(1);
    w.real.t += 91_000;
    await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'agr_close' AND status = 'pending'`);
    await w.worker.drain();
    expect((await scenes(w))[0]).toMatchObject({ id, status: 'closed', outcome: 'timeout' });
  });

  it('AGR-T18: logs e métricas sem id de cidadão, nome, texto de fala, coordenada ou valor de eixo', async () => {
    const w = await makeWorld();
    const ev = eventWith((m2) => m2 < 300);
    const id = await startScene(w, ev);
    w.real.t += 10_000;
    await trigger(w);
    await w.worker.drain();
    await withTransaction(w.db.pool, (c) => recordSceneResult(c, { sceneId: id, outcome: 'done', hitsDealt: 1, hitsTaken: 0, firstHitBy: 'npc', realAt: new Date(w.real.t) }));
    await quiet(w);
    await trigger(w); // bloqueado por cooldown: gera uma avaliação blocked_limit
    await w.worker.drain();
    // Logs da agressão: só scene_id, task_id e códigos. (Os logs genéricos do motor de tarefas já
    // trazem o citizen_id do NPC e ficam como estão: o teste cobre o que esta fatia escreve.)
    const own = w.logs.filter((l) => l.includes('agressão:')).join('\n');
    expect(own).toContain('scene_id');
    for (const secret of [w.npc, w.player, w.qbox, 'Brutus', 'Jogadora', 'Repete isso', 'Sai da minha', '"coords"', '"x":', 'anger', 'grudge']) {
      expect(own, `log da agressão vazou ${secret}`).not.toContain(secret);
    }
    // Nada do jogador (id, citizenid, nome), fala, coordenada ou eixo em NENHUM log.
    const text = w.logs.join('\n');
    for (const secret of [w.player, w.qbox, 'Jogadora', 'Repete isso', 'Sai da minha', '"coords"', 'anger', 'grudge']) {
      expect(text, `log vazou ${secret}`).not.toContain(secret);
    }
    const m = await collectMetrics(w.db.pool, { windowS: 3600, virtualDays: 1 });
    expect(Object.keys(m.aggression).sort()).toEqual(['agr_evaluations_total', 'agr_scenes_active', 'window_s']);
    expect(Object.keys(m.aggression.agr_evaluations_total).every((k) => ['none', 'verbal', 'contact', 'blocked_limit', 'blocked_state'].includes(k))).toBe(true);
    expect(m.aggression.agr_evaluations_total.blocked_limit).toBeGreaterThanOrEqual(1);
    expect(m.aggression.agr_scenes_active).toBe(0);
    const json = JSON.stringify(m.aggression);
    for (const secret of [w.npc, w.player, w.qbox, 'Brutus']) expect(json).not.toContain(secret);
  });
});
