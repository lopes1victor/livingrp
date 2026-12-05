// Agressão autônoma, fatia AGR-04 (ADR 0013 §5, §6): episódio de queda, fechamento da cena com
// incidente e percepções, notícia do hospital, efeitos no par e carma do §5.4, `player.hospitalized`
// e a indenização pelo domicílio. Cobre AGR-T10 (sem a visita, que espera a etapa 4 do ADR 0009),
// T11, T12, T13, T14, T19 e T20. A cena nasce direto no banco (a escada é da AGR-02) e o resultado
// chega por `recordSceneResult`; o relógio real e o virtual são do teste.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ActivityWorker, loadActivityConfig, type ActivityConfig } from '../src/activity/index.js';
import type { VirtualClock } from '../src/clock/clock.js';
import { withTransaction, type PoolClient } from '../src/db.js';
import { registerActivityTicks, ACTIVITY_TICK_HANDLERS } from '../src/activity/ticks.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import {
  AGR_CLOSE_MAX_FAILED,
  aggressionJusticeHooks,
  authorKarma,
  enqueueOrphanAgrClose,
  ensureAgrRulesVersion,
  hospitalObserver,
  loadAggressionConfig,
  recordHealthState,
  recordSceneResult,
  reportAssaultByPlayer,
  sceneGravity,
  type AggressionConfig,
} from '../src/domain/aggression/index.js';
import {
  arriveCustody,
  DEFAULT_JUSTICE_RULES,
  orderArrest,
  resolveAttempt,
  seedJusticeFacilities,
  sentenceCustody,
  type JusticeOptions,
  type JusticeRules,
} from '../src/domain/justice/index.js';
import { applyBridgeMoneyResult, ensureOwnerAccount, getBalance, issueFromWorld, SYSTEM_ACCOUNTS } from '../src/domain/ledger/index.js';
import { checkDrift } from '../src/domain/relations/repository.js';
import { effectiveTemperament } from '../src/domain/relations/temperament.js';
import { runMigrations } from '../src/migrate.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const VT0 = new Date('2026-03-02T08:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const NPC_POS = { x: 100, y: 100, z: 30 };
const PLAYER_POS = { x: 105, y: 100, z: 30 };
const SEED = 'mvp';
/** Captura quase certa (como em justice-custody.test.ts): o teste não depende da sorte do sorteio. */
const ARREST: JusticeRules = {
  ...DEFAULT_JUSTICE_RULES,
  capture: { ...DEFAULT_JUSTICE_RULES.capture, findCovered: 1, findPerOfficer: 0, fleeBase: 0, fleePerTemper: 0, fleeGrave: 0 },
};
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);

interface World {
  db: TestDatabase;
  agr: AggressionConfig;
  clock: { t: Date; now(): Date };
  real: { t: number };
  worker: ActivityWorker;
  npc: string;
  player: string;
  qbox: string;
  household: string;
  opts: JusticeOptions;
}

async function makeWorld(name: string, env: Record<string, string> = {}): Promise<World> {
  const db = await createTestDatabase(name);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
  await seedJusticeFacilities(db.pool);
  const clock = { t: VT0, now() { return this.t; } };
  const real = { t: Date.now() };
  const agr: AggressionConfig = { ...loadAggressionConfig({ LW_AGR_ENABLED: 'true', LW_BRIDGE_CAPABILITIES: 'confront', ...env }), realNowMs: () => real.t };
  const cfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'agr4-1', bEnabled: false, workers: { A: 4, B: 0, C: 4 }, agr };
  const logger = pino({ level: 'silent' });
  const stampClock = { peek: async () => clock.t, stamp: async () => clock.t } as unknown as VirtualClock;
  const tasks = new TaskEngine({ clock: stampClock, logger, density: new PhysicalDensity({ maxPerRegion: 1000 }) });
  const worker = new ActivityWorker({ pool: db.pool, clock, cfg, logger, agr: { tasks, justice: ARREST } });
  const home = (
    await db.pool.query<{ id: string }>(
      `INSERT INTO places (code, name, kind, region, x, y, z, heading, source) VALUES ($1, 'Casa', 'residence', 'los_santos', -120, -1500, 30, 0, 'teste') RETURNING id`,
      [`home:${randomUUID()}`],
    )
  ).rows[0]!.id;
  // Sem override de temperamento: o agressor é preso e levado (moveCitizen relê `traits` pelo
  // schema estrito dos cidadãos, que não aceita `temperament`); vale o temperamento derivado.
  const npc = await insertNpc(db.pool, {
    first_name: 'Brutus',
    logical_position: { kind: 'coords', ...NPC_POS },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
  });
  const household = (await db.pool.query<{ id: string }>(`INSERT INTO households (address, region, place_id) VALUES ('Rua Teste', 'los_santos', $1) RETURNING id`, [home]))
    .rows[0]!.id;
  await db.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [household, npc]);
  const qbox = `P${randomUUID().slice(0, 8)}`;
  const player = (await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogadora', $1) RETURNING id`, [qbox])).rows[0]!.id;
  const w: World = { db, agr, clock, real, worker, npc, player, qbox, household, opts: { rules: ARREST, worldSeed: SEED, hooks: aggressionJusticeHooks(agr.rel) } };
  await place(w, npc, NPC_POS);
  await playerAt(w, PLAYER_POS);
  return w;
}

async function place(w: World, citizenId: string, p: { x: number; y: number; z: number }, state = 'materialized', at = w.clock.t): Promise<void> {
  await w.db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'npc.entity.state', $2::jsonb, now(), $3)`, [
    randomUUID(),
    JSON.stringify({ citizen_id: citizenId, task_id: randomUUID(), state, coords: p, heading: 0 }),
    at,
  ]);
}

async function playerAt(w: World, p: { x: number; y: number; z: number }, at = w.clock.t): Promise<void> {
  await w.db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'player.position', $2::jsonb, now(), $3)`, [
    randomUUID(),
    JSON.stringify({ citizenid: w.qbox, coords: p, heading: 0 }),
    at,
  ]);
}

/** Um cidadão NPC com ocupação (policial pelo título do #68). */
async function withJob(w: World, title: string, first = 'Agente'): Promise<string> {
  const id = await insertNpc(w.db.pool, { first_name: first });
  await w.db.pool.query(
    `INSERT INTO occupations (citizen_id, title, employment_type, salary_cents, valid_from, caused_by) VALUES ($1, $2, 'self_employed', 300000, '2000-01-01', 'seed:teste')`,
    [id, title],
  );
  return id;
}

/** O relato `npc.perceived` (`witnessed_act`) da ponte, uma vez por observador e cena. */
async function perceived(w: World, observer: string, sceneId: string, at = w.clock.t): Promise<void> {
  await w.db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'npc.perceived', $2::jsonb, now(), $3)`, [
    randomUUID(),
    JSON.stringify({ observer_citizen_id: observer, subject_citizen_id: w.npc, kind: 'witnessed_act', scene_id: sceneId, coords: NPC_POS, at: new Date().toISOString() }),
    at,
  ]);
}

interface SceneOpts {
  maxStep?: number;
  unrestrained?: boolean;
  hitsDealt?: number;
  hitsTaken?: number;
  firstHitBy?: 'npc' | 'target' | null;
  outcome?: 'done' | 'target_down' | 'target_floor' | 'target_left' | 'npc_hurt';
}

/** Cena ativa no degrau `maxStep`, com o job de fechamento da AGR-02. Não manda o resultado ainda. */
async function openScene(w: World, o: SceneOpts = {}): Promise<string> {
  const id = randomUUID();
  const step = o.maxStep ?? 3;
  const version = await withTransaction(w.db.pool, (c) => ensureAgrRulesVersion(c, w.agr));
  await w.db.pool.query(
    `INSERT INTO aggression_scenes (id, npc_citizen_id, target_ref, status, step, max_step, unrestrained, started_virtual, started_real, step_since_real, contact_real, caused_by, rules_version)
     VALUES ($1, $2, $3, 'active', $4, $4, $5, $6, $7, $7, $7, 'msg:teste', $8)`,
    [id, w.npc, `player:${w.qbox}`, step, o.unrestrained ?? false, w.clock.t, new Date(w.real.t), version],
  );
  await w.db.pool.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by, not_before) VALUES ($1, $2, 'agr_close', $3, $4, now() + interval '1 hour')`,
    [`agr_close:${id}`, w.npc, w.clock.t, `agr:${id}`],
  );
  return id;
}

async function result(w: World, sceneId: string, o: SceneOpts = {}): Promise<void> {
  await withTransaction(w.db.pool, (c) =>
    recordSceneResult(c, {
      sceneId,
      outcome: o.outcome ?? 'done',
      hitsDealt: o.hitsDealt ?? 2,
      hitsTaken: o.hitsTaken ?? 0,
      firstHitBy: o.firstHitBy === undefined ? 'npc' : o.firstHitBy,
      realAt: new Date(w.real.t),
    }),
  );
}

/** Avança o relógio real e roda o que venceu (o job reagendado acorda já). */
async function advance(w: World, ms: number): Promise<void> {
  w.real.t += ms;
  await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind IN ('agr_close', 'agr_restitution') AND status = 'pending'`);
  await w.worker.drain();
}

let seq = 0;
const health = (w: World, state: 'last_stand' | 'dead' | 'respawned' | 'alive', attacker: string | null = null, extra: { fee?: boolean } = {}) =>
  withTransaction(w.db.pool, (c) =>
    recordHealthState(c, {
      citizenid: w.qbox,
      state,
      seq: ++seq,
      attackerCitizenId: attacker,
      coords: PLAYER_POS,
      at: w.clock.t,
      realAt: new Date(w.real.t),
      ...(extra.fee ? { feeSource: 'qbx_ambulancejob' as const } : {}),
      causedBy: `event:${randomUUID()}`,
    }),
  );

const rows = async <T extends object>(w: World, sql: string, params: unknown[] = []) => (await w.db.pool.query<T & Record<string, unknown>>(sql, params)).rows;
const scene = async (w: World, id: string) =>
  (await rows<{ status: string; incident_id: string | null; outcome: string }>(w, 'SELECT status, incident_id, outcome FROM aggression_scenes WHERE id = $1', [id]))[0]!;
const incidentOf = async (w: World, sceneId: string) =>
  (
    await rows<{ id: string; crime: string; perpetrator_citizen_id: string; victim_citizen_id: string; details: Record<string, unknown>; occurred_at_virtual: Date; caused_by: string }>(
      w,
      `SELECT i.id, i.crime, i.perpetrator_citizen_id, i.victim_citizen_id, i.details, i.occurred_at_virtual, i.caused_by
         FROM incidents i JOIN aggression_scenes s ON s.incident_id = i.id WHERE s.id = $1`,
      [sceneId],
    )
  )[0];
const tx = <T>(w: World, fn: (c: PoolClient) => Promise<T>) => withTransaction(w.db.pool, fn);
const clockTo = (w: World, t: Date) => w.db.pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [t]);

/** Prisão pela ordem com base aceita, tentativas resolvidas no vencimento, e chegada à delegacia. */
async function arrestAndBook(w: World, base: Date): Promise<{ operation_id: string; custody_id: string }> {
  const order = await tx(w, (c) => orderArrest(c, { key: randomUUID(), target_citizen_id: w.npc, at: base, caused_by: 'test:arrest_order' }, w.opts));
  expect(order.decision.outcome).toBe('accept');
  const op = order.operation_id!;
  for (let i = 0; i < ARREST.capture.maxAttempts; i++) {
    const live = (await rows<{ id: string; resolve_at_virtual: Date }>(w, `SELECT id, resolve_at_virtual FROM capture_attempts WHERE operation_id = $1 AND status = 'pending'`, [op]))[0];
    if (!live) break;
    const now = plus(live.resolve_at_virtual, 1000);
    await clockTo(w, now);
    const r = await tx(w, (c) => resolveAttempt(c, live.id, now, 'test:resolve', w.opts));
    if (r.status === 'resolved' && r.outcome === 'arrested') break;
  }
  const arrest = (await rows<{ arrest_key: string; arrival_at_virtual: Date }>(w, 'SELECT arrest_key, arrival_at_virtual FROM custody_arrests WHERE operation_id = $1', [op]))[0];
  expect(arrest).toBeDefined();
  const now = plus(arrest!.arrival_at_virtual, MIN);
  await clockTo(w, now);
  const r = await tx(w, (c) => arriveCustody(c, arrest!.arrest_key, now, 'test:arrive', w.opts));
  expect(r.status).toBe('opened');
  return { operation_id: op, custody_id: (r as { custody_id: string }).custody_id };
}

// ---------------------------------------------------------------------------------------------
// Regra pura
// ---------------------------------------------------------------------------------------------

describe('AGR-04: gravidade e carma (regra pura, §5.1 e §5.4)', () => {
  it('a gravidade sai da conduta: sem contato, nada; freio que derrubou, assault grave; sem freio que derrubou, tentativa de homicídio', () => {
    const base = { maxStep: 3, unrestrained: false, hitsDealt: 2, hitsTaken: 0, firstHitBy: 'npc' as const, fall: false };
    expect(sceneGravity({ ...base, hitsDealt: 0 })).toBeNull();
    expect(sceneGravity(base)).toEqual({ crime: 'assault', serious: false, author: 'npc' });
    expect(sceneGravity({ ...base, fall: true })).toEqual({ crime: 'assault', serious: true, author: 'npc' });
    expect(sceneGravity({ ...base, unrestrained: true })).toEqual({ crime: 'assault', serious: true, author: 'npc' });
    expect(sceneGravity({ ...base, unrestrained: true, fall: true })).toEqual({ crime: 'attempted_homicide', serious: true, author: 'npc' });
    expect(sceneGravity({ ...base, maxStep: 4, fall: true })?.crime).toBe('attempted_homicide');
    expect(sceneGravity({ ...base, hitsDealt: 0, fall: true })?.crime).toBe('assault');
    expect(sceneGravity({ ...base, firstHitBy: 'target', hitsTaken: 1 })).toEqual({ crime: 'assault', serious: false, author: 'target' });
    expect(authorKarma(1, null)).toEqual({ kind: 'aggression_d1', weight: -3 });
    expect(authorKarma(2, 'assault')).toEqual({ kind: 'aggression_d2', weight: -4 });
    expect(authorKarma(3, 'assault')).toEqual({ kind: 'aggression_d3', weight: -8 });
    expect(authorKarma(3, 'attempted_homicide')).toEqual({ kind: 'attempted_homicide', weight: -25 });
  });
});

// ---------------------------------------------------------------------------------------------
// Fechamento: testemunhas, par, carma, flagrante e prisão
// ---------------------------------------------------------------------------------------------

describe('AGR-04: fechamento com testemunhas e prisão', () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld('agr4_close');
    // Uma versão de regras da agressão a mais: a da cena vira 2, e a das relações fica 1. O
    // aggression_done tem de gravar a versão das RELAÇÕES (FK de relationship_entries).
    await w.db.pool.query(`INSERT INTO agr_rules_versions (version, config_hash, config) VALUES (1, $1, '{}'::jsonb)`, ['0'.repeat(64)]);
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  it('AGR-T20: duas testemunhas NPC: aggression_done e aggression_witnessed nas duas direções, causa agr:<cena>; reprocessar não duplica; replay = cache', async () => {
    const a = await insertNpc(w.db.pool, { first_name: 'Ana', traits: { temperament: { v: 1, temper: 30, warmth: 70 } } });
    const b = await insertNpc(w.db.pool, { first_name: 'Beto', traits: { temperament: { v: 1, temper: 30, warmth: 70 } } });
    const id = await openScene(w, { maxStep: 3 });
    await perceived(w, a, id);
    await perceived(w, b, id);
    await perceived(w, b, id); // a ponte repetiu: uma percepção por observador
    await result(w, id);
    // Antes dos 10 s reais: fica em closing, sem nada gravado.
    await advance(w, 5_000);
    expect((await scene(w, id)).status).toBe('closing');
    expect(await rows(w, 'SELECT 1 FROM incidents')).toHaveLength(0);
    await advance(w, 5_001);
    expect((await scene(w, id)).status).toBe('closed');
    const inc = (await incidentOf(w, id))!;
    expect(inc).toMatchObject({ crime: 'assault', perpetrator_citizen_id: w.npc, victim_citizen_id: w.player, caused_by: `agr:${id}` });
    expect(inc.details).toMatchObject({ scene_id: id, serious: false, max_step: 3, fall: false });
    const entries = await rows<{ subject_id: string; object_id: string; kind: string; caused_by: string; d_trust: number; d_affection: number }>(
      w,
      `SELECT subject_id, object_id, kind, caused_by, d_trust, d_affection FROM relationship_entries WHERE caused_by = $1 ORDER BY kind, subject_id, object_id`,
      [`agr:${id}`],
    );
    expect(entries.filter((e) => e.kind === 'aggression_done')).toEqual([expect.objectContaining({ subject_id: w.npc, object_id: w.player })]);
    const versions = (
      await rows<{ entry: number; rel: number; agr: number }>(
        w,
        `SELECT e.rules_version AS entry, (SELECT max(version) FROM rel_rules_versions) AS rel, s.rules_version AS agr
           FROM relationship_entries e JOIN aggression_scenes s ON s.id = $1 WHERE e.kind = 'aggression_done' AND e.caused_by = $2`,
        [id, `agr:${id}`],
      )
    )[0]!;
    expect(versions.agr).toBe(2);
    expect(versions.entry).toBe(versions.rel);
    expect(versions.entry).not.toBe(versions.agr);
    const witnessed = entries.filter((e) => e.kind === 'aggression_witnessed');
    expect(witnessed).toHaveLength(4);
    for (const s of [a, b]) {
      const toAggressor = witnessed.find((e) => e.subject_id === s && e.object_id === w.npc)!;
      expect(toAggressor).toMatchObject({ d_trust: -10_000 });
      expect(toAggressor.d_affection).toBe(-8_000);
      const toVictim = witnessed.find((e) => e.subject_id === s && e.object_id === w.player)!;
      expect(toVictim.d_affection).toBeGreaterThan(0);
      expect(toVictim.d_trust).toBe(0);
    }
    // Percepções com o instante original e identificação; memória com fonte nas testemunhas.
    const per = await rows<{ observer_citizen_id: string; channel: string; identified_citizen_id: string }>(
      w,
      'SELECT observer_citizen_id, channel, identified_citizen_id FROM perceptions WHERE incident_id = $1 ORDER BY observer_citizen_id',
      [inc.id],
    );
    expect(per.map((p) => p.observer_citizen_id).sort()).toEqual([a, b].sort());
    expect(per.every((p) => p.channel === 'witnessed' && p.identified_citizen_id === w.npc)).toBe(true);
    // Carma do autor: D3, −8.
    expect(await rows(w, 'SELECT actor_id, kind, weight FROM karma_entries WHERE caused_by = $1', [`agr:${id}`])).toEqual([
      { actor_id: w.npc, kind: 'aggression_d3', weight: -8 },
    ]);
    const closed = await rows<{ payload: Record<string, unknown> }>(w, `SELECT payload FROM world_events WHERE type = 'agr.scene_closed' AND caused_by = $1`, [`agr:${id}`]);
    expect(closed[0]!.payload).toMatchObject({ crime: 'assault', witnesses: 2, hospital: 'none' });

    // Reprocessar: o job de fechamento reentregue não acha cena aberta; nada duplica.
    await w.db.pool.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'agr_close', $3, $4)`,
      [`agr_close:${id}:again`, w.npc, w.clock.t, `agr:${id}`],
    );
    await advance(w, 1);
    expect(await rows(w, 'SELECT 1 FROM relationship_entries WHERE caused_by = $1', [`agr:${id}`])).toHaveLength(entries.length);
    expect(await rows(w, 'SELECT 1 FROM incidents')).toHaveLength(1);
    // Replay dos pares = cache.
    expect((await tx(w, (c) => checkDrift(c, 100))).drift).toBe(0);
  });

  it('AGR-T10: D3 com golpe e um policial que viu: assault, percepção identificada, flagrante, operação, prisão (arrested_after_report) e custódia', async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    await place(w, w.npc, NPC_POS);
    const cop = await withJob(w, 'Policial militar', 'Soldado');
    const id = await openScene(w, { maxStep: 3 });
    await perceived(w, cop, id);
    await result(w, id);
    await advance(w, 10_001);
    const inc = (await incidentOf(w, id))!;
    expect(inc.crime).toBe('assault');
    const p = (await rows<{ id: string; identified_citizen_id: string; channel: string }>(w, 'SELECT id, identified_citizen_id, channel FROM perceptions WHERE incident_id = $1', [inc.id]))[0]!;
    expect(p).toMatchObject({ identified_citizen_id: w.npc, channel: 'witnessed' });
    const flag = await rows<{ target_citizen_id: string; observer_is_police: boolean }>(w, 'SELECT target_citizen_id, observer_is_police FROM flagrante_records WHERE perception_id = $1', [p.id]);
    expect(flag).toEqual([{ target_citizen_id: w.npc, observer_is_police: true }]);
    // O agressor some fora da visão (dematerialize when_hidden); a polícia o procura pelo que sabe.
    await place(w, w.npc, NPC_POS, 'dematerialized');
    const { operation_id, custody_id } = await arrestAndBook(w, plus(w.clock.t, 5 * MIN));
    expect((await rows(w, 'SELECT outcome FROM police_operations WHERE id = $1', [operation_id]))[0]).toEqual({ outcome: 'arrested' });
    expect((await rows(w, 'SELECT citizen_id, status FROM custody WHERE id = $1', [custody_id]))[0]).toEqual({ citizen_id: w.npc, status: 'booking' });
    // §5.4: o preso guarda rancor de quem o identificou (o policial), na causa da cena.
    const grudge = await rows<{ subject_id: string; object_id: string; d_grudge: number; caused_by: string }>(
      w,
      `SELECT subject_id, object_id, d_grudge, caused_by FROM relationship_entries WHERE kind = 'arrested_after_report'`,
    );
    // 10 pontos × (0,5 + rancor/100), pelo temperamento derivado do agressor.
    const g = effectiveTemperament(w.npc, w.agr.rel.rules.temperamentVersion, null).grudge;
    expect(grudge).toEqual([{ subject_id: w.npc, object_id: cop, d_grudge: Math.round(10 * (0.5 + g / 100) * 1000), caused_by: `agr:${id}` }]);
  });

  it('AGR-T19: o jogador bate primeiro: o jogador é o autor, legitimate_defense para o NPC; carma do NPC 0, do jogador −8; o NPC grava aggression_received', async () => {
    // O NPC agora está preso: a regra da cena é a mesma para outro NPC.
    const other = await insertNpc(w.db.pool, { first_name: 'Caio', traits: { temperament: { v: 1, temper: 80, warmth: 10 } } });
    const saved = w.npc;
    w.npc = other;
    try {
      w.clock.t = plus(w.clock.t, 3 * HOUR);
      await place(w, other, NPC_POS);
      const id = await openScene(w, { maxStep: 3 });
      await result(w, id, { firstHitBy: 'target', hitsDealt: 1, hitsTaken: 2 });
      await advance(w, 10_001);
      const inc = (await incidentOf(w, id))!;
      expect(inc).toMatchObject({ crime: 'assault', perpetrator_citizen_id: w.player, victim_citizen_id: other });
      expect(inc.details).toMatchObject({ legitimate_defense: other, serious: false });
      expect(await rows(w, 'SELECT actor_id, weight FROM karma_entries WHERE caused_by = $1 ORDER BY actor_id', [`agr:${id}`])).toEqual([{ actor_id: w.player, weight: -8 }]);
      const rec = await rows<{ subject_id: string; object_id: string; d_anger: number; d_trust: number; d_affection: number }>(
        w,
        `SELECT subject_id, object_id, d_anger, d_trust, d_affection FROM relationship_entries WHERE kind = 'aggression_received' AND caused_by = $1`,
        [`agr:${id}`],
      );
      expect(rec).toHaveLength(1);
      expect(rec[0]).toMatchObject({ subject_id: other, object_id: w.player, d_trust: -15_000, d_affection: -15_000 });
      expect(rec[0]!.d_anger).toBeGreaterThan(25_000); // temper 80: × (0,5 + 0,8)
    } finally {
      w.npc = saved;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Revisão da #132: sem contato sem carma (R2), varredura de cena órfã (R5), contato sem lugar (R7)
// ---------------------------------------------------------------------------------------------

describe('AGR-04: carma só com contato, cena órfã e contato sem coordenada', () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld('agr4_review');
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  it('D1 sem golpe e sem queda: fecha sem incidente e sem carma (§5.1); a memória e o par ficam', async () => {
    const id = await openScene(w, { maxStep: 1 });
    await result(w, id, { hitsDealt: 0, hitsTaken: 0, firstHitBy: null });
    await advance(w, 10_001);
    expect((await scene(w, id)).status).toBe('closed');
    expect(await incidentOf(w, id)).toBeUndefined();
    expect(await rows(w, 'SELECT 1 FROM karma_entries WHERE caused_by = $1', [`agr:${id}`])).toHaveLength(0);
    expect(await rows(w, `SELECT 1 FROM relationship_entries WHERE kind = 'aggression_done' AND caused_by = $1`, [`agr:${id}`])).toHaveLength(1);
  });

  it('cena em closing sem agr_close pendente (reagendamento perdido): a varredura cria um job, uma vez por tick, e a cena fecha', async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 3 });
    await result(w, id);
    await w.db.pool.query(`DELETE FROM activity_jobs WHERE kind = 'agr_close' AND status = 'pending'`);
    const tick = { tickNo: 42n, virtualTime: w.clock.t, causedBy: 'tick:medium:42' };
    expect(await tx(w, (c) => enqueueOrphanAgrClose(c, tick))).toBe(1);
    // Já tem job pendente: nem o mesmo tick nem o seguinte criam outro.
    expect(await tx(w, (c) => enqueueOrphanAgrClose(c, tick))).toBe(0);
    expect(await tx(w, (c) => enqueueOrphanAgrClose(c, { ...tick, tickNo: 43n }))).toBe(0);
    const job = await rows<{ dedupe_key: string; caused_by: string }>(w, `SELECT dedupe_key, caused_by FROM activity_jobs WHERE kind = 'agr_close' AND status = 'pending'`);
    expect(job).toEqual([{ dedupe_key: `agr_close:${id}:sweep:42`, caused_by: `agr:${id}` }]);
    await advance(w, 10_001);
    expect((await scene(w, id)).status).toBe('closed');
    // Cena fechada: nada a varrer.
    expect(await tx(w, (c) => enqueueOrphanAgrClose(c, { ...tick, tickNo: 44n }))).toBe(0);
  });

  it('varredura com agr_close em execução (running): não cria outro job', async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 3 });
    await result(w, id);
    await w.db.pool.query(
      `UPDATE activity_jobs SET status = 'running', locked_by = 'teste', locked_until = now() + interval '1 hour'
        WHERE kind = 'agr_close' AND status = 'pending' AND caused_by = $1`,
      [`agr:${id}`],
    );
    const tick = { tickNo: 60n, virtualTime: w.clock.t, causedBy: 'tick:medium:60' };
    expect(await tx(w, (c) => enqueueOrphanAgrClose(c, tick))).toBe(0);
    expect(await rows(w, `SELECT status FROM activity_jobs WHERE kind = 'agr_close' AND caused_by = $1 AND status IN ('pending', 'running')`, [`agr:${id}`]))
      .toEqual([{ status: 'running' }]);
    // O job volta a pending (como o lease vencido faz) e a cena fecha pelo caminho normal.
    await w.db.pool.query(
      `UPDATE activity_jobs SET status = 'pending', locked_by = NULL, locked_until = NULL WHERE kind = 'agr_close' AND status = 'running' AND caused_by = $1`,
      [`agr:${id}`],
    );
    await advance(w, 10_001);
    expect((await scene(w, id)).status).toBe('closed');
  });

  it(`R11: a varredura não revive agr_close dead nem skipped além de ${AGR_CLOSE_MAX_FAILED} vezes; depois sai agr.scene_stuck uma vez`, async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 3 });
    await result(w, id);
    const cause = `agr:${id}`;
    const fail = (status: 'dead' | 'skipped') =>
      w.db.pool.query(
        `UPDATE activity_jobs SET status = $2, finished_at = now(), last_error = 'teste' WHERE kind = 'agr_close' AND status = 'pending' AND caused_by = $1`,
        [cause, status],
      );
    const sweep = (n: bigint) => tx(w, (c) => enqueueOrphanAgrClose(c, { tickNo: n, virtualTime: w.clock.t, causedBy: `tick:medium:${n}` }));
    const stuck = () => rows<{ detail: unknown }>(w, `SELECT detail FROM system_alerts WHERE kind = 'agr.scene_stuck' AND caused_by = $1`, [cause]);
    expect(AGR_CLOSE_MAX_FAILED).toBe(3);
    // Abaixo do limite (1 e 2 falhas, dead e skipped contam igual): a varredura cria job, sem alerta.
    await fail('dead');
    expect(await sweep(70n)).toBe(1);
    await fail('skipped');
    expect(await sweep(71n)).toBe(1);
    expect(await stuck()).toHaveLength(0);
    // No limite: nenhum job novo, e o alerta sai uma vez só, mesmo com ticks repetidos.
    await fail('dead');
    expect(await sweep(72n)).toBe(0);
    expect(await sweep(73n)).toBe(0);
    expect(await sweep(74n)).toBe(0);
    expect(await stuck()).toEqual([{ detail: { scene_id: id, failed: 3 } }]);
    expect(await rows(w, `SELECT 1 FROM activity_jobs WHERE kind = 'agr_close' AND caused_by = $1 AND status IN ('pending', 'running')`, [cause])).toHaveLength(0);
    expect((await scene(w, id)).status).not.toBe('closed');
    // Reconhecido o alerta e mantida a cena presa, o tick seguinte avisa de novo (um por vez).
    await w.db.pool.query(`UPDATE system_alerts SET acknowledged_at = now() WHERE kind = 'agr.scene_stuck' AND caused_by = $1`, [cause]);
    expect(await sweep(75n)).toBe(0);
    expect(await sweep(76n)).toBe(0);
    expect(await stuck()).toHaveLength(2);
    // Com as falhas limpas (como a retenção faz), a varredura volta a agir e a cena fecha.
    await w.db.pool.query(`DELETE FROM activity_jobs WHERE kind = 'agr_close' AND caused_by = $1 AND status IN ('dead', 'skipped')`, [cause]);
    expect(await sweep(77n)).toBe(1);
    await advance(w, 10_001);
    expect((await scene(w, id)).status).toBe('closed');
  });

  it('R12: o tick activity.agr.sweep só é registrado com a agressão ligada', () => {
    const names = (enabled: boolean) => {
      const reg = new TickRegistry();
      registerActivityTicks(reg, { ...loadActivityConfig({}), agr: { ...w.agr, enabled } });
      return reg.handlersFor('medium').map((h) => h.name);
    };
    expect(names(true)).toContain(ACTIVITY_TICK_HANDLERS.agrSweep);
    expect(names(false)).not.toContain(ACTIVITY_TICK_HANDLERS.agrSweep);
    // Sem bloco de agressão nenhum (motor sem a fatia ligada), também não.
    const reg = new TickRegistry();
    registerActivityTicks(reg, loadActivityConfig({}));
    expect(reg.handlersFor('medium').map((h) => h.name)).not.toContain(ACTIVITY_TICK_HANDLERS.agrSweep);
  });

  it('contato sem coordenada (NPC e jogador sem posição): fecha sem incidente, com o alerta agr.incident_no_coords; o carma do contato fica', async () => {
    const saved = { npc: w.npc, player: w.player, qbox: w.qbox };
    w.npc = await insertNpc(w.db.pool, { first_name: 'Sem Lugar' });
    w.qbox = `P${randomUUID().slice(0, 8)}`;
    w.player = (await w.db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Outra', $1) RETURNING id`, [w.qbox])).rows[0]!.id;
    try {
      w.clock.t = plus(w.clock.t, 2 * HOUR);
      w.real.t += 3_600_000;
      const id = await openScene(w, { maxStep: 3 });
      await result(w, id);
      await advance(w, 10_001);
      expect((await scene(w, id)).status).toBe('closed');
      expect(await incidentOf(w, id)).toBeUndefined();
      expect(await rows(w, `SELECT detail FROM system_alerts WHERE kind = 'agr.incident_no_coords' AND caused_by = $1`, [`agr:${id}`])).toEqual([{ detail: { scene_id: id } }]);
      expect(await rows(w, 'SELECT kind FROM karma_entries WHERE caused_by = $1', [`agr:${id}`])).toEqual([{ kind: 'aggression_d3' }]);
    } finally {
      Object.assign(w, saved);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Denúncia do jogador (§5.2)
// ---------------------------------------------------------------------------------------------

describe('B1 da revisão do #133: queda numa cena só de fala', () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld('agr4_b1');
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  it('o atacante de uma cena no degrau 1 (fala) não é atribuído: o episódio nasce sem cena e sem NPC', async () => {
    const id = await openScene(w, { maxStep: 1 });
    const ls = await health(w, 'last_stand', w.npc);
    expect(ls).toMatchObject({ action: 'opened', sceneId: null });
    expect(await rows(w, 'SELECT scene_id, attacker_citizen_id FROM player_down_episodes WHERE id = $1', [ls.episodeId])).toEqual([
      { scene_id: null, attacker_citizen_id: null },
    ]);
    await health(w, 'respawned');
    await result(w, id, { hitsDealt: 0, hitsTaken: 0, firstHitBy: null });
    await advance(w, 10_001);
    expect((await scene(w, id)).status).toBe('closed');
    expect(await incidentOf(w, id)).toBeUndefined();
    expect(await rows(w, 'SELECT 1 FROM karma_entries WHERE caused_by = $1', [`agr:${id}`])).toHaveLength(0);
  });

  it('no degrau 2 (empurrão) a mesma queda é atribuída à cena', async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 2 });
    const ls = await health(w, 'last_stand', w.npc);
    expect(ls).toMatchObject({ action: 'opened', sceneId: id });
    await health(w, 'respawned');
  });
});

describe('AGR-T11: o jogador liga para a polícia', () => {
  let w: World;
  let incident = '';
  beforeAll(async () => {
    w = await makeWorld('agr4_report');
    const id = await openScene(w, { maxStep: 3 });
    await result(w, id);
    await advance(w, 10_001);
    incident = (await incidentOf(w, id))!.id;
    expect(await rows(w, 'SELECT 1 FROM perceptions')).toHaveLength(0);
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  const report = (at: Date, named?: string) =>
    tx(w, (c) =>
      reportAssaultByPlayer(
        c,
        { key: `call:${randomUUID()}`, incident_id: incident, player_citizen_id: w.player, ...(named ? { named_citizen_id: named } : {}), at, caused_by: `msg:${randomUUID()}` },
        ARREST,
      ),
    );

  it('sem nomear: percepção sem identificação, caso aberto, sem flagrante', async () => {
    const r = await report(plus(VT0, 20 * MIN));
    const p = (await rows<{ identified_citizen_id: string | null }>(w, 'SELECT identified_citizen_id FROM perceptions WHERE id = $1', [r.perception_id]))[0]!;
    expect(p.identified_citizen_id).toBeNull();
    expect(r.report.case_created).toBe(true);
    expect(r.report.flagrante_id).toBeNull();
  });

  it('nomeando em 30 min virtuais: flagrante', async () => {
    const r = await report(plus(VT0, 30 * MIN), w.npc);
    expect(r.mode).toBe('flagrante_window');
    const p = (await rows<{ channel: string; identified_citizen_id: string }>(w, 'SELECT channel, identified_citizen_id FROM perceptions WHERE id = $1', [r.perception_id]))[0]!;
    expect(p).toEqual({ channel: 'witnessed', identified_citizen_id: w.npc });
    expect(r.report.flagrante_id).not.toBeNull();
  });

  it('nomeando em 90 min: percepção told identificada, evidência no caso, sem flagrante', async () => {
    const r = await report(plus(VT0, 90 * MIN), w.npc);
    expect(r.mode).toBe('told');
    const p = (await rows<{ channel: string; identified_citizen_id: string; confidence: number }>(
      w,
      'SELECT channel, identified_citizen_id, confidence FROM perceptions WHERE id = $1',
      [r.perception_id],
    ))[0]!;
    expect(p).toEqual({ channel: 'told', identified_citizen_id: w.npc, confidence: ARREST.hearsayConfidence });
    expect(r.report.case_created).toBe(false);
    expect(r.report.evidence_created).toBe(true);
    expect(r.report.flagrante_id).toBeNull();
    expect(await rows(w, 'SELECT 1 FROM flagrante_records WHERE perception_id = $1', [r.perception_id])).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Queda e hospital (§5.1, §5.2, §6)
// ---------------------------------------------------------------------------------------------

describe('AGR-04: episódio de queda, hospital e player.hospitalized', () => {
  let w: World;
  let delegate = '';
  beforeAll(async () => {
    w = await makeWorld('agr4_down');
    // Dois policiais: o delegado é o observador do hospital mesmo com o outro de id menor ou maior.
    await withJob(w, 'Policial militar', 'Soldado');
    delegate = await withJob(w, 'Delegado de polícia', 'Delegado');
    await withJob(w, 'Policial civil', 'Investigador');
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  it('observador do hospital: o delegado primeiro, sem sorteio; nunca o agressor nem a vítima', async () => {
    expect(await tx(w, (c) => hospitalObserver(c))).toBe(delegate);
    const rest = (await tx(w, (c) => hospitalObserver(c, [delegate])))!;
    expect(rest).not.toBe(delegate);
    expect(await tx(w, (c) => hospitalObserver(c, [delegate]))).toBe(rest);
  });

  it('AGR-T12: sem freio, last_stand atribuído → dead sem atacante 360 s depois → respawned: um episódio, um attempted_homicide só no respawned, hospital sem identificar, player.hospitalized; nada no ledger nem custódia', async () => {
    const mandatesBefore = await rows(w, 'SELECT 1 FROM mandate_events');
    const ledgerBefore = await rows(w, 'SELECT 1 FROM ledger_entries');
    const id = await openScene(w, { maxStep: 3, unrestrained: true });
    await result(w, id, { outcome: 'target_down' });
    w.real.t += 2_000;
    const ls = await health(w, 'last_stand', w.npc);
    expect(ls).toMatchObject({ action: 'opened', sceneId: id });
    // A cena espera o fim do episódio: nada gravado ainda.
    await advance(w, 10_000);
    expect((await scene(w, id)).status).toBe('closing');
    w.clock.t = plus(w.clock.t, 6 * MIN);
    w.real.t += 350_000;
    expect(await health(w, 'dead', null)).toMatchObject({ action: 'updated', episodeId: ls.episodeId, sceneId: id });
    await advance(w, 1);
    expect(await rows(w, 'SELECT 1 FROM incidents')).toHaveLength(0);
    // Reentrega da mesma transição: nada.
    expect(
      await tx(w, (c) => recordHealthState(c, { citizenid: w.qbox, state: 'dead', seq, at: w.clock.t, realAt: new Date(w.real.t), causedBy: 'event:x' })),
    ).toMatchObject({ action: 'duplicate' });
    w.clock.t = plus(w.clock.t, 5 * MIN);
    w.real.t += 60_000;
    expect(await health(w, 'respawned', null, { fee: true })).toMatchObject({ action: 'ended', episodeId: ls.episodeId, sceneId: id });
    await w.worker.drain();
    const eps = await rows<{ id: string; scene_id: string; attacker_citizen_id: string; last_state: string; fee_source: string }>(
      w,
      'SELECT id, scene_id, attacker_citizen_id, last_state, fee_source FROM player_down_episodes',
    );
    expect(eps).toEqual([{ id: ls.episodeId, scene_id: id, attacker_citizen_id: w.npc, last_state: 'respawned', fee_source: 'qbx_ambulancejob' }]);
    const inc = (await incidentOf(w, id))!;
    expect(await rows(w, 'SELECT 1 FROM incidents')).toHaveLength(1);
    expect(inc).toMatchObject({ crime: 'attempted_homicide', perpetrator_citizen_id: w.npc, victim_citizen_id: w.player });
    expect(inc.details).toMatchObject({ serious: true, fall: true });
    // Hospital: informant, fonte institucional, observador o delegado, sem identificar.
    const hosp = await rows<{ observer_citizen_id: string; channel: string; source_institution: string; source_citizen_id: string | null; identified_citizen_id: string | null }>(
      w,
      'SELECT observer_citizen_id, channel, source_institution, source_citizen_id, identified_citizen_id FROM perceptions WHERE incident_id = $1',
      [inc.id],
    );
    expect(hosp).toEqual([{ observer_citizen_id: delegate, channel: 'informant', source_institution: 'hospital', source_citizen_id: null, identified_citizen_id: null }]);
    expect(await rows(w, 'SELECT 1 FROM legal_cases WHERE incident_id = $1', [inc.id])).toHaveLength(1);
    expect(await rows(w, 'SELECT source FROM memories WHERE citizen_id = $1 AND source = $2', [delegate, 'told_by:institution:hospital'])).toHaveLength(1);
    const hz = await rows<{ payload: Record<string, unknown>; caused_by: string }>(w, `SELECT payload, caused_by FROM world_events WHERE type = 'player.hospitalized'`);
    expect(hz).toEqual([{ payload: { citizenid: w.qbox, episode_id: ls.episodeId, scene_id: id, fee_source: 'qbx_ambulancejob' }, caused_by: `agr:${id}` }]);
    // Carma da tentativa de homicídio no lugar do degrau.
    expect(await rows(w, 'SELECT kind, weight FROM karma_entries WHERE caused_by = $1', [`agr:${id}`])).toEqual([{ kind: 'attempted_homicide', weight: -25 }]);
    // Nada no ledger, nenhuma custódia, mandato e ids iguais.
    expect(await rows(w, 'SELECT 1 FROM ledger_entries')).toHaveLength(ledgerBefore.length);
    expect(await rows(w, 'SELECT 1 FROM money_requests')).toHaveLength(0);
    expect(await rows(w, 'SELECT 1 FROM custody')).toHaveLength(0);
    expect(await rows(w, 'SELECT 1 FROM mandate_events')).toHaveLength(mandatesBefore.length);
    expect(await rows(w, `SELECT id FROM citizens WHERE qbox_citizenid = $1 AND status = 'alive'`, [w.qbox])).toEqual([{ id: w.player }]);
  });

  it('AGR-T13 (a): briga com freio que mesmo assim derrubou: assault com serious = true, não attempted_homicide', async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 3, unrestrained: false });
    await result(w, id, { outcome: 'target_down' });
    const ls = await health(w, 'last_stand', w.npc);
    expect(ls.sceneId).toBe(id);
    w.real.t += 360_000;
    await health(w, 'dead', null);
    w.real.t += 30_000;
    await health(w, 'respawned', null, { fee: true });
    await advance(w, 1);
    const inc = (await incidentOf(w, id))!;
    expect(inc.crime).toBe('assault');
    expect(inc.details).toMatchObject({ serious: true, fall: true });
  });

  it('AGR-T13 (b): last_stand sem atacante (queda, carro) → dead → respawned: nenhum incidente, nenhuma cena, nenhum hospital', async () => {
    const incidents = (await rows(w, 'SELECT 1 FROM incidents')).length;
    const perceptions = (await rows(w, 'SELECT 1 FROM perceptions')).length;
    const hospitalized = (await rows(w, `SELECT 1 FROM world_events WHERE type = 'player.hospitalized'`)).length;
    w.real.t += 3_600_000;
    const ls = await health(w, 'last_stand', null);
    expect(ls).toMatchObject({ action: 'opened', sceneId: null });
    await health(w, 'dead', null);
    await health(w, 'respawned', null, { fee: true });
    await w.worker.drain();
    expect(await rows(w, 'SELECT 1 FROM incidents')).toHaveLength(incidents);
    expect(await rows(w, 'SELECT 1 FROM perceptions')).toHaveLength(perceptions);
    expect(await rows(w, `SELECT 1 FROM world_events WHERE type = 'player.hospitalized'`)).toHaveLength(hospitalized);
    expect(await rows(w, `SELECT 1 FROM aggression_scenes WHERE status <> 'closed'`)).toHaveLength(0);
  });

  it('teto do episódio (LW_AGR_EPISODE_MAX_S): fecha com o que se sabe; o respawned depois só gera o player.hospitalized', async () => {
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 3, unrestrained: true });
    await result(w, id, { outcome: 'target_down' });
    await health(w, 'last_stand', w.npc);
    await advance(w, 600_000);
    expect((await scene(w, id)).status).toBe('closing');
    await advance(w, 300_001);
    expect((await scene(w, id)).status).toBe('closed');
    const inc = (await incidentOf(w, id))!;
    expect(inc.crime).toBe('attempted_homicide');
    // Sem fim do episódio no fechamento: nenhuma notícia do hospital.
    expect(await rows(w, 'SELECT 1 FROM perceptions WHERE incident_id = $1', [inc.id])).toHaveLength(0);
    w.real.t += 60_000;
    await health(w, 'respawned', null, { fee: true });
    await w.worker.drain();
    expect(await rows(w, 'SELECT 1 FROM perceptions WHERE incident_id = $1', [inc.id])).toHaveLength(0);
    expect(await rows(w, `SELECT 1 FROM world_events WHERE type = 'player.hospitalized' AND caused_by = $1`, [`agr:${id}`])).toHaveLength(1);
  });

  it('sem policial vivo: o alerta agr.hospital_no_police e nenhum caso pela notícia do hospital', async () => {
    await w.db.pool.query(`UPDATE occupations SET valid_to = '2001-01-01' WHERE valid_to IS NULL`);
    w.clock.t = plus(w.clock.t, 2 * HOUR);
    w.real.t += 3_600_000;
    const id = await openScene(w, { maxStep: 3, unrestrained: true });
    await result(w, id, { outcome: 'target_down' });
    await health(w, 'last_stand', w.npc);
    w.real.t += 60_000;
    await health(w, 'respawned', null, { fee: true });
    await advance(w, 1);
    const inc = (await incidentOf(w, id))!;
    expect(await rows(w, 'SELECT 1 FROM perceptions WHERE incident_id = $1', [inc.id])).toHaveLength(0);
    expect(await rows(w, 'SELECT 1 FROM legal_cases WHERE incident_id = $1', [inc.id])).toHaveLength(0);
    expect(await rows(w, `SELECT kind FROM system_alerts WHERE kind = 'agr.hospital_no_police' AND caused_by = $1`, [`agr:${id}`])).toEqual([{ kind: 'agr.hospital_no_police' }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Indenização (§6.4)
// ---------------------------------------------------------------------------------------------

describe('AGR-T14: indenização pelo domicílio do agressor condenado', () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld('agr4_restitution', { LW_AGR_RESTITUTION_CENTS: '200000' });
  });
  afterAll(async () => {
    await w?.db.drop();
  });

  it('R$ 500 disponíveis e teto de R$ 2.000: um money.pay_player de R$ 500 do household/checking, causa case:<id>:restitution; soma zero; reentrega não paga de novo', async () => {
    const account = await ensureOwnerAccount(w.db.pool, { owner_kind: 'household', owner_id: w.household });
    await issueFromWorld(w.db.pool, {
      idempotency_key: `fund:${randomUUID()}`,
      description: 'patrimônio inicial',
      caused_by: 'seed:teste',
      virtual_time: VT0,
      account: { account_id: account.id },
      amount_cents: 50_050,
    });
    // Um domicílio antigo, com id menor e dinheiro, do qual o agressor já saiu (left_at): não paga.
    const old = (
      await w.db.pool.query<{ id: string }>(`INSERT INTO households (id, address, region) VALUES ('00000000-0000-4000-8000-000000000001', 'Rua Antiga', 'los_santos') RETURNING id`)
    ).rows[0]!.id;
    await w.db.pool.query(
      `INSERT INTO household_members (household_id, citizen_id, role, joined_at, left_at) VALUES ($1, $2, 'child', now() - interval '2 days', now() - interval '1 day')`,
      [old, w.npc],
    );
    const oldAccount = await ensureOwnerAccount(w.db.pool, { owner_kind: 'household', owner_id: old });
    await issueFromWorld(w.db.pool, {
      idempotency_key: `fund:${randomUUID()}`,
      description: 'patrimônio da casa antiga',
      caused_by: 'seed:teste',
      virtual_time: VT0,
      account: { account_id: oldAccount.id },
      amount_cents: 900_000,
    });
    const issuesBefore = (await rows(w, 'SELECT 1 FROM ledger_transactions')).length;
    const cop = await withJob(w, 'Policial militar', 'Soldado');
    const id = await openScene(w, { maxStep: 3 });
    await perceived(w, cop, id);
    await result(w, id);
    await advance(w, 10_001);
    await place(w, w.npc, NPC_POS, 'dematerialized');
    const inc = (await incidentOf(w, id))!;
    const caseId = (await rows<{ id: string }>(w, 'SELECT id FROM legal_cases WHERE incident_id = $1', [inc.id]))[0]!.id;
    const { custody_id } = await arrestAndBook(w, plus(w.clock.t, 5 * MIN));
    const at = plus(w.clock.t, 3 * 24 * HOUR);
    await clockTo(w, at);
    const s = await tx(w, (c) => sentenceCustody(c, { custody_id, convicted: true, at, caused_by: 'test:trial' }, w.opts));
    expect(s.status).toBe('serving');
    // O job sai na sentença (depois do COMMIT); a sentença não trava contas.
    const job = await rows<{ dedupe_key: string; citizen_id: string; status: string }>(w, `SELECT dedupe_key, citizen_id, status FROM activity_jobs WHERE kind = 'agr_restitution'`);
    expect(job).toEqual([{ dedupe_key: `agr_restitution:${caseId}`, citizen_id: w.npc, status: 'pending' }]);
    expect(await rows(w, 'SELECT 1 FROM money_requests')).toHaveLength(0);
    await w.worker.drain();
    const req = await rows<{ kind: string; amount_cents: string; account_id: string; caused_by: string; idempotency_key: string; citizenid: string; status: string }>(
      w,
      'SELECT kind, amount_cents, account_id, caused_by, idempotency_key, citizenid, status FROM money_requests',
    );
    const key = `case:${caseId}:restitution`;
    expect(req).toEqual([{ kind: 'pay_player', amount_cents: '50000', account_id: account.id, caused_by: key, idempotency_key: key, citizenid: w.qbox, status: 'requested' }]);
    const cmd = await rows<{ type: string; payload: { amount_cents: number; citizenid: string } }>(w, `SELECT type, payload FROM bridge_commands WHERE idempotency_key = $1`, [key]);
    expect(cmd).toHaveLength(1);
    expect(cmd[0]).toMatchObject({ type: 'money.pay_player', payload: { amount_cents: 50_000, citizenid: w.qbox } });
    // Nenhuma emissão nova (issueFromWorld): o dinheiro já existia.
    expect(await rows(w, 'SELECT 1 FROM ledger_transactions')).toHaveLength(issuesBefore);
    // Reentrega do job (e um job novo do mesmo caso): nada de novo.
    await w.db.pool.query(`UPDATE activity_jobs SET status = 'pending', not_before = now() WHERE kind = 'agr_restitution'`);
    await w.worker.drain();
    expect(await rows(w, 'SELECT 1 FROM money_requests')).toHaveLength(1);
    expect(await rows(w, `SELECT 1 FROM world_events WHERE type = 'agr.restitution'`)).toHaveLength(1);
    // A ponte confirma: lançamento de soma zero, domicílio nunca negativo.
    const qboxBefore = (await getBalance(w.db.pool, { account_code: SYSTEM_ACCOUNTS.QBOX })).balance_cents;
    const applied = await applyBridgeMoneyResult(w.db.pool, { idempotency_key: key, status: 'ok', data: { paid: true } });
    expect(applied.outcome).toBe('confirmed');
    const entries = await rows<{ amount_cents: string }>(w, 'SELECT amount_cents FROM ledger_entries WHERE transaction_id = $1', [applied.transaction!.id]);
    expect(entries.reduce((s, e) => s + Number(e.amount_cents), 0)).toBe(0);
    expect((await getBalance(w.db.pool, { account_id: account.id })).balance_cents).toBe(50);
    expect((await getBalance(w.db.pool, { account_code: SYSTEM_ACCOUNTS.QBOX })).balance_cents).toBe(qboxBefore + 50_000);
  });
});
