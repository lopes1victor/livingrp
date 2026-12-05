// Agressão autônoma, fatia AGR-03 (ADR 0013 §7): o contrato da capacidade `confront` no motor. O
// emissor real enfileira o `npc.confront` (CHECK da 0060), o resultado do comando fecha ou faz subir a
// cena, e o `player.health_state` abre e fecha o episódio de queda pelo handler do evento.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ActivityWorker, loadActivityConfig, type ActivityConfig } from '../src/activity/index.js';
import { commandPayloadSchemas, eventPayloadSchemas } from '../src/bridge/contract.js';
import type { VirtualClock } from '../src/clock/clock.js';
import type { CommandResultContext, CommandResultHandler, StoredResult } from '../src/commands/outbox.js';
import { classifyResult } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import {
  bridgeConfrontEmitter,
  confrontPayload,
  ensureAgrRulesVersion,
  failureOutcome,
  loadAggressionConfig,
  onConfrontResult,
  registerConfrontBridge,
  registerTrigger,
  type AggressionConfig,
  type ConfrontCommand,
} from '../src/domain/aggression/index.js';
import { writeEntry } from '../src/domain/relations/repository.js';
import { EventHandlerRegistry, type StoredEvent } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const VT0 = new Date('2026-03-02T08:00:00.000Z');
const NPC_POS = { x: 100, y: 100, z: 30 };
const PLAYER_POS = { x: 105, y: 100, z: 30 };
const silent = pino({ level: 'silent' });

const baseCmd = (o: Partial<ConfrontCommand> = {}): ConfrontCommand => ({
  sceneId: randomUUID(),
  taskId: randomUUID(),
  npcId: randomUUID(),
  targetCitizenid: 'ABC12345',
  step: 'verbal',
  weapon: 'none',
  bark: { text: 'Repete isso na minha cara!', speech: 'GENERIC_INSULT_MED' },
  stopHp: 0,
  maxDistanceM: 30,
  timeoutS: 90,
  ...o,
});

describe('AGR-03: contrato da capacidade confront (puro)', () => {
  it('o payload do npc.confront sai no formato do §7.1 e passa no esquema; brawl sem fala, com freio', () => {
    const v = confrontPayload(baseCmd());
    expect(commandPayloadSchemas['npc.confront'].safeParse(v).success).toBe(true);
    expect(v).toMatchObject({ step: 'verbal', weapon: 'none', target: { citizenid: 'ABC12345' }, bark: { speech: 'GENERIC_INSULT_MED' } });
    const b = confrontPayload(baseCmd({ step: 'brawl', bark: null, stopHp: 130 }));
    expect(b).not.toHaveProperty('bark');
    expect(commandPayloadSchemas['npc.confront'].safeParse(b).success).toBe(true);
    expect(() => confrontPayload(baseCmd({ step: 'blade' }))).toThrow(/fora da capacidade/);
  });

  it('a fala com 200 caracteres, com marcação, em duas linhas ou com código fora da lista é recusada pelo esquema', () => {
    const bad = (bark: unknown) => commandPayloadSchemas['npc.confront'].safeParse({ ...confrontPayload(baseCmd()), bark }).success;
    expect(bad({ text: 'a'.repeat(200), speech: 'GENERIC_INSULT_MED' })).toBe(false);
    expect(bad({ text: '<b>sai</b>', speech: 'GENERIC_INSULT_MED' })).toBe(false);
    expect(bad({ text: '~r~sai', speech: 'GENERIC_INSULT_MED' })).toBe(false);
    expect(bad({ text: 'sai\ndaqui', speech: 'GENERIC_INSULT_MED' })).toBe(false);
    expect(bad({ text: 'sai daqui', speech: 'GENERIC_CURSE_HIGH' })).toBe(false);
    expect(bad({ text: 'a'.repeat(120), speech: 'GENERIC_INSULT_HIGH' })).toBe(true);
  });

  it('desfecho da falha: ped_dead → npc_hurt; too_far e target_not_found → target_left; o resto → bridge_failed', () => {
    expect(failureOutcome('ped_dead')).toBe('npc_hurt');
    expect(failureOutcome('too_far')).toBe('target_left');
    expect(failureOutcome('target_not_found')).toBe('target_left');
    for (const d of ['in_vehicle', 'not_materialized', 'aggression_disabled', 'deadline', 'invalid_payload', null]) expect(failureOutcome(d)).toBe('bridge_failed');
  });

  it('eventos: player.health_state com seq de relógio em ms e fee_source fechado; npc.perceived só witnessed_act com cena', () => {
    const at = new Date().toISOString();
    const hs = eventPayloadSchemas['player.health_state'];
    const ok = { citizenid: 'ABC12345', state: 'last_stand', transition_seq: Date.now(), coords: PLAYER_POS, at, weapon_code: 'unarmed' };
    expect(hs.safeParse(ok).success).toBe(true);
    expect(hs.safeParse({ ...ok, state: 'respawned', fee_source: 'qbx_ambulancejob' }).success).toBe(true);
    expect(hs.safeParse({ ...ok, fee_source: 'outro_hospital' }).success).toBe(false);
    expect(hs.safeParse({ ...ok, weapon_code: 'WEAPON_BAT' }).success).toBe(false);
    expect(hs.safeParse({ ...ok, weapon_code: 'h2725352035' }).success).toBe(true);
    const pe = eventPayloadSchemas['npc.perceived'];
    const w = { observer_citizen_id: randomUUID(), subject_citizen_id: randomUUID(), kind: 'witnessed_act', scene_id: randomUUID(), coords: NPC_POS, at };
    expect(pe.safeParse(w).success).toBe(true);
    expect(pe.safeParse({ ...w, kind: 'target_sighted' }).success).toBe(false);
    expect(pe.safeParse({ ...w, scene_id: undefined }).success).toBe(false);
    const cb = eventPayloadSchemas['npc.combat'];
    expect(cb.safeParse({ citizen_id: randomUUID(), task_id: randomUUID(), scene_id: randomUUID(), kind: 'hit_dealt', by: 'npc', weapon_code: 'unarmed', coords: NPC_POS, at }).success).toBe(true);
  });
});

interface World {
  db: TestDatabase;
  agr: AggressionConfig;
  clock: { t: Date; now(): Date };
  real: { t: number };
  worker: ActivityWorker;
  npc: string;
  player: string;
  qbox: string;
}

async function makeWorld(name: string, env: Record<string, string> = {}): Promise<World> {
  const db = await createTestDatabase(name);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
  const clock = { t: VT0, now() { return this.t; } };
  const real = { t: Date.now() };
  const agr: AggressionConfig = { ...loadAggressionConfig({ LW_AGR_ENABLED: 'true', LW_BRIDGE_CAPABILITIES: 'confront', ...env }), realNowMs: () => real.t };
  const cfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'agr3-1', bEnabled: false, workers: { A: 4, B: 0, C: 4 }, agr };
  const stampClock = { peek: async () => clock.t, stamp: async () => clock.t } as unknown as VirtualClock;
  const tasks = new TaskEngine({ clock: stampClock, logger: silent, density: new PhysicalDensity({ maxPerRegion: 1000 }) });
  const worker = new ActivityWorker({ pool: db.pool, clock, cfg, logger: silent, agr: { tasks, emitter: bridgeConfrontEmitter() } });
  const npc = await insertNpc(db.pool, { first_name: 'Brutus', traits: { temperament: { v: 1, temper: 100, warmth: 0 } } });
  const qbox = `P${randomUUID().slice(0, 8)}`;
  const player = (await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogadora', $1) RETURNING id`, [qbox])).rows[0]!.id;
  const w: World = { db, agr, clock, real, worker, npc, player, qbox };
  await event(w, 'npc.entity.state', { citizen_id: npc, task_id: randomUUID(), state: 'materialized', coords: NPC_POS, heading: 0 });
  await event(w, 'player.position', { citizenid: qbox, coords: PLAYER_POS, heading: 0 });
  await withTransaction(db.pool, async (c) => {
    await c.query('SELECT id FROM citizens WHERE id = $1 FOR UPDATE', [npc]);
    await writeEntry(c, agr.rel, {
      subject: npc,
      object: player,
      kind: 'insult',
      source: 'speech',
      idempotencyKey: `test:axes:${randomUUID()}`,
      causedBy: 'test:axes',
      at: clock.t,
      delta: () => ({ anger: 100_000, grudge: 100_000, affection: 0, trust: 0 }),
    });
  });
  return w;
}

async function event(w: World, type: string, payload: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await w.db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, $2, $3::jsonb, now(), $4)`, [id, type, JSON.stringify(payload), w.clock.t]);
  return id;
}

const rows = async <T extends object>(w: World, sql: string, params: unknown[] = []) => (await w.db.pool.query<T & Record<string, unknown>>(sql, params)).rows;
const sceneRow = async (w: World, id: string) =>
  (
    await rows<{ status: string; outcome: string | null; hits_dealt: number; hits_taken: number; first_hit_by: string | null; result_real: Date | null }>(
      w,
      'SELECT status, outcome, hits_dealt, hits_taken, first_hit_by, result_real FROM aggression_scenes WHERE id = $1',
      [id],
    )
  )[0]!;

/** Cena ativa no degrau `step`, direto no banco (a escada é da AGR-02). */
async function openScene(w: World, step: number): Promise<string> {
  const id = randomUUID();
  const version = await withTransaction(w.db.pool, (c) => ensureAgrRulesVersion(c, w.agr));
  await w.db.pool.query(
    `INSERT INTO aggression_scenes (id, npc_citizen_id, target_ref, status, step, max_step, unrestrained, started_virtual, started_real, step_since_real, contact_real, caused_by, rules_version)
     VALUES ($1, $2, $3, 'active', $4, $4, false, $5, $6, $6, $6, 'msg:teste', $7)`,
    [id, w.npc, `player:${w.qbox}`, step, w.clock.t, new Date(w.real.t), version],
  );
  return id;
}

const STEPS = ['verbal', 'shove', 'brawl'] as const;

/** Resultado do npc.confront pelo handler, como o outbox chamaria na transação do resultado. */
async function deliver(w: World, sceneId: string, step: number, result: Partial<StoredResult>, o: { reconciliation?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  const payload = confrontPayload(baseCmd({ sceneId, npcId: w.npc, targetCitizenid: w.qbox, step: STEPS[step - 1]!, bark: null }));
  const stored: StoredResult = { status: 'ok', detail: null, data: {}, reported_at: new Date().toISOString(), source: 'bridge', ...result };
  await withTransaction(w.db.pool, (client) => {
    const ctx: CommandResultContext = {
      client,
      command: { id, seq: 1n, type: 'npc.confront', payload, caused_by: `agr:${sceneId}`, issued_at: new Date() },
      result: stored,
      resultClass: classifyResult(stored),
      reconciliation: o.reconciliation ?? false,
      log: silent,
      enqueueCommand: () => undefined,
    };
    return onConfrontResult(ctx, { cfg: w.agr, virtualNow: async () => w.clock.t });
  });
  return id;
}

const okData = (o: Record<string, unknown>) => ({ outcome: 'done', hits_dealt: 0, hits_taken: 0, first_hit_by: null, npc_health: 200, ...o });

describe('AGR-03: emissor, resultado do npc.confront e player.health_state', () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld('agr3_bridge');
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  it('o emissor real grava um npc.confront (aceito pelo CHECK da 0060), com a chave agr:<cena>:step:1; a mesma chave não duplica', async () => {
    const r = await withTransaction(w.db.pool, (c) =>
      registerTrigger(c, w.agr, { npcId: w.npc, targetRef: `player:${w.qbox}`, kind: 'provocation', eventId: 'msg:agr3-start', p: 10, virtualTime: w.clock.t, causedBy: 'msg:agr3-start' }),
    );
    expect(r).toMatchObject({ registered: true });
    await w.worker.drain();
    const scene = (await rows<{ id: string; step: number }>(w, `SELECT id, step FROM aggression_scenes WHERE status = 'active'`))[0]!;
    expect(scene.step).toBe(1);
    const cmds = await rows<{ type: string; payload: Record<string, unknown>; idempotency_key: string; caused_by: string; task_id: string | null }>(
      w,
      `SELECT type, payload, idempotency_key, caused_by, task_id FROM bridge_commands WHERE type = 'npc.confront'`,
    );
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ idempotency_key: `agr:${scene.id}:step:1`, caused_by: `agr:${scene.id}`, task_id: null });
    expect(cmds[0]!.payload).toMatchObject({ citizen_id: w.npc, scene_id: scene.id, step: 'verbal', weapon: 'none', target: { citizenid: w.qbox }, stop_hp: 0 });
    expect(commandPayloadSchemas['npc.confront'].safeParse(cmds[0]!.payload).success).toBe(true);
    // Reemissão do mesmo degrau (job reentregue): o enqueue idempotente devolve o mesmo comando.
    const cmd = baseCmd({ sceneId: scene.id, npcId: w.npc, targetCitizenid: w.qbox });
    const payload = cmds[0]!.payload as { task_id: string; bark?: { text: string; speech: 'GENERIC_INSULT_MED' } };
    await withTransaction(w.db.pool, (c) =>
      bridgeConfrontEmitter().confront(c, { ...cmd, taskId: payload.task_id, bark: payload.bark ?? null }, `agr:${scene.id}:step:1`),
    );
    expect(await rows(w, `SELECT 1 FROM bridge_commands WHERE type = 'npc.confront'`)).toHaveLength(1);
    // Fecha a cena para os casos seguintes (uma cena ativa por mundo).
    await w.db.pool.query(`UPDATE aggression_scenes SET status = 'closed', closed_virtual = now() WHERE id = $1`, [scene.id]);
  });

  it('D1 done com golpe do jogador: a cena segue ativa, soma os golpes e grava o gatilho scene_step (P = 30) com a chave do comando', async () => {
    const id = await openScene(w, 1);
    const cmd = await deliver(w, id, 1, { data: okData({ hits_taken: 1, first_hit_by: 'target' }) });
    expect(await sceneRow(w, id)).toMatchObject({ status: 'active', hits_dealt: 0, hits_taken: 1, first_hit_by: 'target' });
    const t = await rows<{ kind: string; p_milli: number; event_id: string; caused_by: string }>(w, `SELECT kind, p_milli, event_id, caused_by FROM aggression_triggers WHERE event_id = $1`, [`cmd:${cmd}`]);
    expect(t).toEqual([{ kind: 'scene_step', p_milli: 30_000, event_id: `cmd:${cmd}`, caused_by: `agr:${id}` }]);
    await w.db.pool.query(`UPDATE aggression_scenes SET status = 'closed', closed_virtual = now() WHERE id = $1`, [id]);
  });

  it('D3 com freio: target_floor fecha a cena (closing) com os golpes somados aos dos degraus anteriores; o first_hit_by é o primeiro visto', async () => {
    const id = await openScene(w, 3);
    await w.db.pool.query(`UPDATE aggression_scenes SET hits_dealt = 1, first_hit_by = 'npc' WHERE id = $1`, [id]);
    await deliver(w, id, 3, { data: okData({ outcome: 'target_floor', hits_dealt: 3, hits_taken: 1, first_hit_by: 'target' }) });
    const s = await sceneRow(w, id);
    expect(s).toMatchObject({ status: 'closing', outcome: 'target_floor', hits_dealt: 4, hits_taken: 1, first_hit_by: 'npc' });
    expect(s.result_real?.getTime()).toBe(w.real.t);
    await w.db.pool.query(`UPDATE aggression_scenes SET status = 'closed', closed_virtual = now() WHERE id = $1`, [id]);
  });

  it('superseded, degrau antigo e conciliação não mudam a cena; rejected too_far fecha como target_left; aggression_disabled como bridge_failed', async () => {
    const id = await openScene(w, 2);
    await deliver(w, id, 2, { status: 'failed', detail: 'superseded' });
    await deliver(w, id, 1, { data: okData({ outcome: 'target_left' }) });
    await deliver(w, id, 2, { data: okData({ outcome: 'target_left' }) }, { reconciliation: true });
    expect(await sceneRow(w, id)).toMatchObject({ status: 'active', outcome: null });
    await deliver(w, id, 2, { status: 'rejected', detail: 'too_far' });
    expect(await sceneRow(w, id)).toMatchObject({ status: 'closing', outcome: 'target_left' });
    await w.db.pool.query(`UPDATE aggression_scenes SET status = 'closed', closed_virtual = now() WHERE id = $1`, [id]);

    const id2 = await openScene(w, 1);
    await deliver(w, id2, 1, { status: 'rejected', detail: 'aggression_disabled' });
    expect(await sceneRow(w, id2)).toMatchObject({ status: 'closing', outcome: 'bridge_failed' });
    await w.db.pool.query(`UPDATE aggression_scenes SET status = 'closed', closed_virtual = now() WHERE id = $1`, [id2]);
  });

  it('player.health_state pelo handler: last_stand com atacante em cena abre o episódio atribuído; repetido não muda; com LW_AGR_ENABLED=false nada', async () => {
    const id = await openScene(w, 3);
    const events = new EventHandlerRegistry();
    const handlers = new Map<string, CommandResultHandler>();
    registerConfrontBridge(
      { outbox: { onResult: (type, name, fn) => void handlers.set(`${type}/${name}`, fn) }, events, logger: silent },
      { cfg: w.agr, virtualNow: async () => w.clock.t },
    );
    expect([...handlers.keys()]).toEqual(['npc.confront/agr.confront']);
    const seq = Date.now();
    const payload: { citizenid: string; state: 'last_stand' | 'dead'; transition_seq: number; attacker_citizen_id: string; weapon_code: string; coords: typeof PLAYER_POS; at: string } = { citizenid: w.qbox, state: 'last_stand', transition_seq: seq, attacker_citizen_id: w.npc, weapon_code: 'unarmed', coords: PLAYER_POS, at: new Date().toISOString() };
    const run = (p: typeof payload, reg = events) =>
      withTransaction(w.db.pool, async (client) => {
        const e: StoredEvent<'player.health_state'> = { id: randomUUID(), type: 'player.health_state', payload: p, occurred_at: new Date().toISOString(), ingest_seq: 1n, virtual_time: w.clock.t };
        for (const h of reg.handlersFor('player.health_state')) await h.fn(e as never, { client, causedBy: `event:${e.id}`, replay: false } as never);
      });
    await run(payload);
    await run(payload);
    const eps = await rows<{ scene_id: string; attacker_citizen_id: string; last_seq: string }>(w, 'SELECT scene_id, attacker_citizen_id, last_seq FROM player_down_episodes');
    expect(eps).toEqual([{ scene_id: id, attacker_citizen_id: w.npc, last_seq: expect.anything() }]);
    expect(Number(eps[0]!.last_seq)).toBe(seq);
    // transition_seq em ms (a ponte usa o relógio): o episódio aberto é lido de novo sem estourar int
    await run({ ...payload, state: 'dead', transition_seq: seq + 1 });
    const dead = await rows<{ last_state: string; last_seq: string }>(w, 'SELECT last_state, last_seq FROM player_down_episodes');
    expect(dead.map((r) => [r.last_state, Number(r.last_seq)])).toEqual([['dead', seq + 1]]);

    const off = new EventHandlerRegistry();
    registerConfrontBridge({ outbox: { onResult: () => undefined }, events: off, logger: silent }, { cfg: { ...w.agr, enabled: false }, virtualNow: async () => w.clock.t });
    await run({ ...payload, state: 'last_stand', transition_seq: seq + 2 }, off);
    expect((await rows<{ last_state: string }>(w, 'SELECT last_state FROM player_down_episodes'))[0]!.last_state).toBe('dead');
  });
});
