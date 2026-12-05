// Diretor político, DIR-05 (ADR 0015 §6.3): o atentado. POL_ORDER_ATTACK no N5 (só com
// LW_DIR_ATTACK_ENABLED, a conspiração armada há 3 dias virtuais e 24 h reais, o aviso entregue, o
// motivo forte, o executor do conjunto fixo e o dinheiro do mandante), o pagamento pelo ledger
// (`dir_contract_pay`), as tentativas do executor (`pol_strike`: janela, escolta, as duas pernas a pé) e
// a cena do ADR 0013 aberta pelo gatilho `contract`. Cobre DIR-T19, T20, T21, T22, DIR-A3 e os bloqueios
// da revisão do #136 (B1 a B4, R1 a R3). Relógio virtual e relógio REAL do teste; sem LLM, sem rede.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ActivityService, ActivityWorker, loadActivityConfig, type ActivityConfig } from '../src/activity/index.js';
import { directorMount } from '../src/activity/politicsJob.js';
import type { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { withTransaction, type Pool } from '../src/db.js';
import {
  decide,
  loadAggressionConfig,
  recordSceneResult,
  registerSceneStep,
  registerTrigger,
  type AggressionConfig,
  type ConfrontCommand,
  type ConfrontEmitter,
} from '../src/domain/aggression/index.js';
import { bindPlayerGovernor, CHIEF_PHONE, govOptions, proposeBill, seedGovernment, seedGovernorStaff, STAFF_IDS, type BillEffect, type GovOptions } from '../src/domain/government/index.js';
import { seedJusticeFacilities } from '../src/domain/justice/index.js';
import { ensureOwnerAccount, issueFromWorld, postTransaction } from '../src/domain/ledger/index.js';
import { attackRoom, payContract, strikeSpot } from '../src/domain/politics/attack.js';
import { WALK_ARRIVE_RADIUS_M } from '../src/tasks/TaskEngine.js';
import { DEFAULT_DIR_CONFIG, DIR_FORMULA, enqueueDirector, ensureDirectorCitizen, ensureDirectorPhones, loadDirectorConfig, type DirectorConfig, type DirOption } from '../src/domain/politics/index.js';
import { CONTRACTORS, contractorId, contractorIds, ensureContractors } from '../src/domain/politics/contractors.js';
import { chanceMilli, stepCampaign, type CampaignState } from '../src/domain/politics/rules.js';
import { politicalHolders, type Holder } from '../src/domain/politics/select.js';
import { ensureDirRulesVersion, saveCampaign } from '../src/domain/politics/store.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { lockCitizens, writeEntry } from '../src/domain/relations/repository.js';
import { deriveTemperament } from '../src/domain/relations/temperament.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { PhysicalDensity } from '../src/tasks/density.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
const SILENT = pino({ level: 'silent' });
const REL = DEFAULT_REL_CONFIG;

// ---------------------------------------------------------------------------------------------
// Regra pura e configuração
// ---------------------------------------------------------------------------------------------

describe('DIR-05: regra pura e configuração', () => {
  it('desligado por padrão; os padrões do §6.3 e do §12', () => {
    const d = loadDirectorConfig({});
    expect(d).toMatchObject({
      attackEnabled: false,
      attackP: 0.2,
      attackMaxPer4w: 1,
      attackMinRealGapH: 72,
      attackMinRealH: 24,
      conspiracyMinDays: 3,
      contractCents: 500_000,
      strikeMaxTries: 3,
      recruitCitizens: false,
    });
    const a = loadAggressionConfig({});
    expect(a).toMatchObject({ enabled: false, contractP: 40, contractLethalP: 0.5, contractEnabled: false });
    // A chave do gatilho `contract` (B3 da revisão do #136): o diretor E o atentado ligados.
    expect(loadAggressionConfig({ LW_DIR_ATTACK_ENABLED: 'true' }).contractEnabled).toBe(false);
    expect(loadAggressionConfig({ LW_DIR_ENABLED: 'true', LW_DIR_ATTACK_ENABLED: 'true' }).contractEnabled).toBe(true);
    expect(loadAggressionConfig({ LW_DIR_CONTRACT_P: '70', LW_DIR_CONTRACT_LETHAL_P: '0.25' })).toMatchObject({ contractP: 70, contractLethalP: 0.25 });
    // A escada da fatia continua no N4 sem a flag (o N5 só com LW_DIR_ATTACK_ENABLED).
    expect(DIR_FORMULA.maxLevel).toBe(4);
  });

  it('N5: chance min(LW_DIR_ATTACK_P × 1000, (Nh − 850) × 2); só sobe com maxLevel 5', () => {
    const at = new Date('2027-03-01T00:00:00Z');
    const n4: CampaignState = { level: 4, level_since: plus(at, -30 * HOUR), low_since: null, rolls: { '1': 0, '2': 0, '3': 0, '4': 0 } };
    const cfg = { stepDwellH: 24, hysteresis: 100 };
    expect(chanceMilli(5, 1000, 200)).toBe(200);
    expect(chanceMilli(5, 900, 1000)).toBe(100);
    expect(chanceMilli(5, 850, 1000)).toBe(0);
    expect(stepCampaign(n4, 1000, at, cfg, () => 0).step).toBe('hold');
    const up = stepCampaign(n4, 1000, at, cfg, () => 150, 5, 0, 200);
    expect(up).toMatchObject({ step: 'up', state: { level: 5 }, roll: { level: 5, milli: 150, chance: 200 } });
    // O teto da chance vem de LW_DIR_ATTACK_P: com 0,1 o mesmo sorteio falha.
    expect(stepCampaign(n4, 1000, at, cfg, () => 150, 5, 0, 100).step).toBe('roll_failed');
    // Abaixo de 850, nada.
    expect(stepCampaign(n4, 849, at, cfg, () => 0, 5, 0, 1000).step).toBe('hold');
  });

  it('o ponto escondido fica a 150–450 m do governador, estável por tentativa', () => {
    const g = { x: 100, y: -200, z: 30 };
    const act = randomUUID();
    for (let n = 1; n <= 20; n++) {
      const s = strikeSpot(g, act, n);
      const d = Math.hypot(s.x - g.x, s.y - g.y);
      expect(d).toBeGreaterThanOrEqual(150 - 1e-6);
      expect(d).toBeLessThanOrEqual(450 + 1e-6);
      expect(s.z).toBe(g.z);
      expect(strikeSpot(g, act, n)).toEqual(s);
    }
  });

  it('o conjunto fixo: três executores quentes (temperamento derivado do id) e dois intermediários, ids estáveis', () => {
    expect(contractorIds('executor')).toHaveLength(3);
    expect(contractorIds('intermediary')).toHaveLength(2);
    for (const s of CONTRACTORS.filter((c) => c.role === 'executor')) {
      const t = deriveTemperament(contractorId(s), REL.rules.temperamentVersion);
      expect(t.temper).toBeGreaterThanOrEqual(80);
      expect(t.warmth).toBeLessThanOrEqual(25);
    }
    expect(contractorId(CONTRACTORS[0]!)).toBe(contractorId({ key: 'executor:1', salt: 11 }));
  });

  it('DIR-T22 (regra): o sorteio do freio usa o unrestrainedP (LW_DIR_CONTRACT_LETHAL_P na cena encomendada); a escada não muda', () => {
    const base = {
      inputs: { anger: 0, grudge: 0, affection: 0, provocation: 100, temper: 100, warmth: 0, witnesses: 0, police: 0 as const, authority: 0 as const, custody: 0 as const },
      scene: { step: 2, dwellS: 60, rolls: { '3': 0 }, unrestrainedDrawn: false },
      sceneId: randomUUID(),
      worldSeed: 'mvp',
    };
    const params = { maxStep: 3, lethalP: 0, firearmP: 0, stepDwellS: 8, hysteresis: 10 };
    expect(decide({ ...base, params }).unrestrainedRoll?.passed).toBe(false);
    expect(decide({ ...base, params: { ...params, unrestrainedP: 1 } })).toMatchObject({ action: 'rise', decidedStep: 3, unrestrainedRoll: { passed: true } });
    // Sem cena: começa pelo D1, com ou sem contrato.
    expect(decide({ ...base, scene: null, params: { ...params, unrestrainedP: 1 } })).toMatchObject({ action: 'start', decidedStep: 1 });
  });
});

// ---------------------------------------------------------------------------------------------
// DIR-T22: a cena encomendada (gatilho `contract`), sem o diretor: só a agressão
// ---------------------------------------------------------------------------------------------

describe('DIR-T22: cena aberta por `contract`', () => {
  const VT0 = new Date('2026-03-02T08:00:00.000Z');
  const NPC_POS = { x: 100, y: 100, z: 30 };
  let db: TestDatabase;
  let agr: AggressionConfig;
  let worker: ActivityWorker;
  const clock = { t: VT0, now() { return this.t; } };
  const real = { t: Date.now() };
  const emitted: ConfrontCommand[] = [];

  beforeAll(async () => {
    db = await createTestDatabase('dir05_t22');
    await runMigrations(db.pool);
    await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
    await seedJusticeFacilities(db.pool);
    agr = {
      ...loadAggressionConfig({ LW_AGR_ENABLED: 'true', LW_BRIDGE_CAPABILITIES: 'confront', LW_AGR_LETHAL_P: '0', LW_DIR_CONTRACT_P: '100', LW_DIR_CONTRACT_LETHAL_P: '1',
        LW_DIR_ENABLED: 'true', LW_DIR_ATTACK_ENABLED: 'true',
        // Os tetos por NPC, par e dia folgados: só o teto semanal do ramo sem freio importa aqui.
        LW_AGR_NPC_COOLDOWN_H: '0', LW_AGR_PAIR_COOLDOWN_H: '0', LW_AGR_MAX_SCENES_PER_DAY: '9', LW_AGR_MAX_VS_PLAYER_PER_DAY: '9', LW_AGR_MIN_REAL_GAP_MIN: '0' }),
      realNowMs: () => real.t,
    };
    const cfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'dir05-t22', bEnabled: false, workers: { A: 0, B: 0, C: 4 }, agr };
    const stamp = { peek: async () => clock.t, stamp: async () => clock.t } as unknown as VirtualClock;
    const tasks = new TaskEngine({ clock: stamp, logger: SILENT, density: new PhysicalDensity({ maxPerRegion: 1000 }) });
    const emitter: ConfrontEmitter = { confront: async (_c, cmd) => void emitted.push(cmd) };
    worker = new ActivityWorker({ pool: db.pool, clock, cfg, logger: SILENT, agr: { tasks, emitter } });
  });

  afterAll(async () => {
    await db?.drop();
  });

  async function pair(): Promise<{ npc: string; qbox: string; player: string }> {
    const npc = await insertNpc(db.pool, { first_name: 'Executor', traits: { temperament: { v: 1, temper: 100, warmth: 0 } } });
    const qbox = `P${randomUUID().slice(0, 8)}`;
    const player = (await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Governador', $1) RETURNING id`, [qbox])).rows[0]!.id;
    await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'npc.entity.state', $2::jsonb, now(), $3)`, [
      randomUUID(),
      JSON.stringify({ citizen_id: npc, task_id: randomUUID(), state: 'materialized', coords: NPC_POS, heading: 0 }),
      clock.t,
    ]);
    await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'player.position', $2::jsonb, now(), $3)`, [
      randomUUID(),
      JSON.stringify({ citizenid: qbox, coords: { x: 104, y: 100, z: 30 }, heading: 0 }),
      clock.t,
    ]);
    return { npc, qbox, player };
  }

  /** Gatilho `contract` (causa `dir:<ato>`), a cena no D1 e a subida até o D3 com os sorteios dos degraus passando. */
  async function contractScene(p: { npc: string; qbox: string }, act: string): Promise<string> {
    const r = await withTransaction(db.pool, (c) =>
      registerTrigger(c, agr, { npcId: p.npc, targetRef: `player:${p.qbox}`, kind: 'contract', eventId: `dir:${act}:strike:1`, p: agr.contractP, virtualTime: clock.t, causedBy: `dir:${act}` }),
    );
    expect(r).toMatchObject({ registered: true });
    await worker.drain();
    const s = (await db.pool.query<{ id: string; step: number; caused_by: string }>(`SELECT id, step, caused_by FROM aggression_scenes WHERE npc_citizen_id = $1`, [p.npc])).rows;
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ step: 1, caused_by: `dir:${act}` });
    // Os sorteios dos degraus D2 e D3 passando (a escada é a do ADR 0013; só o freio é do contrato).
    await db.pool.query(`UPDATE aggression_scenes SET rolls = '{"2": 0, "3": 0}'::jsonb WHERE id = $1`, [s[0]!.id]);
    for (const k of [2, 3]) {
      real.t += 10_000;
      await withTransaction(db.pool, (c) =>
        registerSceneStep(c, agr, { npcId: p.npc, targetRef: `player:${p.qbox}`, sceneId: s[0]!.id, resultEventId: `agr:${s[0]!.id}:${k}`, hitsTaken: 0, virtualTime: clock.t }),
      );
      await worker.drain();
      expect((await db.pool.query<{ step: number }>(`SELECT step FROM aggression_scenes WHERE id = $1`, [s[0]!.id])).rows[0]!.step).toBe(k);
    }
    return s[0]!.id;
  }

  it('começa pelo D1; o freio sorteia com LW_DIR_CONTRACT_LETHAL_P (LW_AGR_LETHAL_P = 0); o teto semanal vale; ordered_by_act no incidente', async () => {
    const actA = randomUUID();
    const a = await pair();
    const sceneA = await contractScene(a, actA);
    // A cena começou pelo D1 (o primeiro CONFRONT é o degrau 1) e a avaliação marca o contrato.
    expect(emitted.filter((c) => c.npcId === a.npc).map((c) => c.step)).toEqual(['verbal', 'shove', 'brawl']);
    const ev = (await db.pool.query<{ trigger: string; inputs: { contract?: boolean; provocation: number } }>(
      `SELECT trigger, inputs FROM aggression_evaluations WHERE npc_citizen_id = $1 ORDER BY seq LIMIT 1`,
      [a.npc],
    )).rows[0]!;
    expect(ev.trigger).toBe('contract');
    expect(ev.inputs).toMatchObject({ contract: true, provocation: 100 });
    const sa = (await db.pool.query<{ unrestrained: boolean; rolls: Record<string, number> }>(`SELECT unrestrained, rolls FROM aggression_scenes WHERE id = $1`, [sceneA])).rows[0]!;
    expect('unrestrained' in sa.rolls).toBe(true);
    expect(sa.unrestrained).toBe(true);

    // Fechamento: o incidente leva o ato que mandou, só como rastro.
    await withTransaction(db.pool, (c) =>
      recordSceneResult(c, { sceneId: sceneA, outcome: 'done', hitsDealt: 2, hitsTaken: 0, firstHitBy: 'npc', realAt: new Date(real.t) }),
    );
    real.t += 10_001;
    await db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'agr_close' AND status = 'pending'`);
    await worker.drain();
    const inc = (await db.pool.query<{ perpetrator_citizen_id: string; details: Record<string, unknown> }>(
      `SELECT i.perpetrator_citizen_id, i.details FROM incidents i JOIN aggression_scenes s ON s.incident_id = i.id WHERE s.id = $1`,
      [sceneA],
    )).rows[0]!;
    expect(inc.perpetrator_citizen_id).toBe(a.npc);
    expect(inc.details).toMatchObject({ ordered_by_act: actA });
    // Outra cena encomendada na mesma semana: o sorteio passa de novo (P = 1), mas o teto semanal (1) segura.
    clock.t = plus(clock.t, HOUR);
    const b = await pair();
    const sceneB = await contractScene(b, randomUUID());
    const sb = (await db.pool.query<{ unrestrained: boolean; rolls: Record<string, number> }>(`SELECT unrestrained, rolls FROM aggression_scenes WHERE id = $1`, [sceneB])).rows[0]!;
    expect('unrestrained' in sb.rolls).toBe(true);
    expect(sb.unrestrained).toBe(false);
  });

  it('`ordered_by_act` não é lido pela identificação: só o fechamento da cena o escreve', () => {
    const src = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith('.ts') ? [join(d, n)] : []));
    const users = walk(src).filter((f) => readFileSync(f, 'utf8').includes('ordered_by_act'));
    expect(users.map((f) => f.slice(src.length + 1).replace(/\\/g, '/'))).toEqual(['domain/aggression/consequences.ts']);
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo L: o atentado inteiro pelo diretor (DIR-T19, T20, T21, DIR-A3)
// ---------------------------------------------------------------------------------------------

const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-05T10:00:00.000Z');
const GOV: GovOptions = { ...govOptions(), openBillsMax: 50 };
const GOV_QBX = 'QBXDIR05';
const GOV_PHONE = '5557650005';
const GOV_POS = { x: 0, y: 0, z: 30 };
const ESCORT_RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const TIMEOUTS = { lockMs: 200, statementMs: 2000 };
const HOLDER_TEMPER = { temper: 60, grudge: 50, loyalty: 30, warmth: 30, trust_baseline: 50 };
const consumption = (bps: number): BillEffect[] => [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: bps }];

type Chooser = (options: readonly DirOption[]) => DirOption | null;

interface World {
  db: TestDatabase;
  pool: Pool;
  governor: string;
  vt: Date;
  real: { t: number };
  tick: bigint;
  cfg: DirectorConfig;
  agr: AggressionConfig;
  svc: ActivityService;
  events: EventHandlerRegistry;
  choose: Chooser;
  emitted: ConfrontCommand[];
  bills: number;
  tasks: TaskEngine;
}

async function makeWorld(name: string): Promise<World> {
  const db = await createTestDatabase(name);
  const pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV);
  await seedGovernorStaff(pool, ESCORT_RULES);
  await pool.query(
    `UPDATE citizens SET traits = coalesce(traits, '{}'::jsonb) || jsonb_build_object('temperament', $1::jsonb)
      WHERE id IN (SELECT holder_citizen_id FROM mandates WHERE status = 'active' AND holder_citizen_id IS NOT NULL)`,
    [JSON.stringify({ v: REL.rules.temperamentVersion, ...HOLDER_TEMPER })],
  );
  await pool.query('DELETE FROM npc_interests');
  await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOV_QBX, eventId: randomUUID(), virtualTime: SEED_VT }));
  const governor = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
  await pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'player.loaded', $2, now(), $3, 'test:dir')`, [
    randomUUID(),
    JSON.stringify({ citizenid: GOV_QBX, name: 'Governador Teste', phone_number: GOV_PHONE, coords: GOV_POS, heading: 0 }),
    PLAY_VT,
  ]);
  // O login foi há 2 h reais: fora da carência da agressão (LW_AGR_GRACE_MIN).
  await pool.query("UPDATE world_events SET received_at = now() - interval '2 hours' WHERE type = 'player.loaded'");
  await ensureDirectorCitizen(pool);
  await ensureDirectorPhones(pool);
  expect(await ensureContractors(pool)).toBe(CONTRACTORS.length);
  expect(await ensureContractors(pool)).toBe(0);

  const real = { t: Date.now() };
  const agr: AggressionConfig = {
    ...loadAggressionConfig({ LW_AGR_ENABLED: 'true', LW_BRIDGE_CAPABILITIES: 'patrol,confront', LW_DIR_ENABLED: 'true', LW_DIR_ATTACK_ENABLED: 'true' }),
    realNowMs: () => real.t,
  };
  const cfg: DirectorConfig = {
    ...DEFAULT_DIR_CONFIG,
    enabled: true,
    maxCandidates: 15,
    maxActsPerDay: 100,
    maxHostilePerDay: 100,
    maxActsPerRealH: 1000,
    msgIntervalS: 0,
    conspiracyInvites: 15,
    conspiracyGapD: 0,
    npcCooldownH: 0,
    attackEnabled: true,
    attackP: 1,
  };
  const acfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'dir05', bEnabled: false, workers: { A: 0, B: 0, C: 4 }, agr };
  const w = { db, pool, governor, vt: PLAY_VT, real, tick: 1n, cfg, agr, choose: () => null, emitted: [], bills: 0 } as unknown as World;
  const stamp = { peek: async () => w.vt, stamp: async () => w.vt } as unknown as VirtualClock;
  const tasks = new TaskEngine({ clock: stamp, logger: SILENT, density: new PhysicalDensity({ maxPerRegion: 1000 }) });
  w.tasks = tasks;
  const emitter: ConfrontEmitter = { confront: async (_c, cmd) => void w.emitted.push(cmd) };
  w.svc = new ActivityService({
    pool,
    clock: { now: () => w.vt },
    cfg: acfg,
    logger: SILENT,
    agr: { tasks: { signal: (c, id, s, by) => tasks.signal(c, id, s, by), insertPlan: (c, i) => tasks.insertPlan(c, i) }, emitter },
  });
  w.events = new EventHandlerRegistry();
  w.svc.register(new TickRegistry(), w.events);
  w.svc.worker.setPolitics({ cfg, gov: GOV, rel: REL, choose: (o) => w.choose(o), realNow: () => new Date(w.real.t) });
  return w;
}

const count = async (pool: Pool, sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

async function cycle(w: World): Promise<void> {
  await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
  await w.svc.worker.drain();
}

async function govBill(w: World): Promise<void> {
  const r = await withTransaction(w.pool, (c) =>
    proposeBill(c, GOV, { citizenId: w.governor, title: `Imposto sobre consumo maior (${++w.bills})`, effects: consumption(Math.min(GOV.taxMaxBps, 2000 + w.bills * 100)), at: w.vt, causedBy: `event:${randomUUID()}` }),
  );
  if (!r.ok) throw new Error(`proposta recusada: ${r.reason}`);
}

let relSeq = 0;
async function setPair(pool: Pool, observer: string, target: string, pts: number, at: Date, heat = 0): Promise<void> {
  const key = `dir05:${observer}:${relSeq++}`;
  await withTransaction(pool, async (c) => {
    await lockCitizens(c, [observer]);
    await writeEntry(c, REL, {
      subject: observer,
      object: target,
      kind: 'thanks',
      source: 'speech',
      idempotencyKey: `test:rel:${key}`,
      causedBy: `msg:test:${key}`,
      at,
      delta: (cur) => ({ affection: pts * 1000 - cur.affection, trust: pts * 1000 - cur.trust, anger: heat * 1000 - cur.anger, grudge: heat * 1000 - cur.grudge }),
    });
  });
}

async function finishCommand(pool: Pool, key: string, completedAt: Date): Promise<void> {
  const result = { status: 'ok', detail: null, data: {}, reported_at: completedAt.toISOString(), source: 'bridge' };
  const r = await pool.query(`UPDATE bridge_commands SET status = 'ok', result = $2::jsonb, completed_at = $3 WHERE idempotency_key = $1 AND status = 'pending'`, [
    key,
    JSON.stringify(result),
    completedAt,
  ]);
  expect(r.rowCount).toBe(1);
}

/** O governador a pé, com posição fresca pelo relógio real do teste. */
async function governorAt(w: World, p = GOV_POS, inVehicle = false): Promise<void> {
  await w.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, received_at, virtual_time) VALUES ($1, 'player.position', $2::jsonb, now(), $3, $4)`, [
    randomUUID(),
    JSON.stringify({ citizenid: GOV_QBX, coords: p, heading: 0, ...(inVehicle ? { in_vehicle_net_id: 77 } : {}) }),
    new Date(w.real.t),
    w.vt,
  ]);
}

/** Roda o worker até a condição valer (para parar entre o ato e o pagamento). */
async function runUntil(w: World, cond: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    const s = await w.svc.worker.runOnce();
    if (s.done + s.skipped + s.failed + s.dead === 0 && !(await cond())) throw new Error('runUntil: a fila acabou sem a condição');
  }
  throw new Error('runUntil: passadas demais');
}

describe('mundo L: o atentado pelo diretor (DIR-T19, T20, T21, DIR-A3)', () => {
  let w: World;
  let leader: Holder;
  let member: Holder;
  let leaderHh = '';
  let leaderAcc = '';

  /** POL_CONSPIRE só do líder (os alvos do ato dele incluem o membro). */
  const leaderConspires: Chooser = (options) => options.find((o) => o.kind === 'POL_CONSPIRE' && ((o.params.targets as string[]) ?? []).includes(member.citizen_id)) ?? null;
  const orderAttack: Chooser = (options) => options.find((o) => o.kind === 'POL_ORDER_ATTACK') ?? null;

  /** Um fato novo, o líder conspira, o membro aceita (armada) e o aviso do chefe é entregue. */
  async function arm(): Promise<{ actId: string; conspiracyId: string }> {
    // Um fato antes: o membro precisa de uma avaliação hostil (Nh ≥ 450) para ser convidado.
    await govBill(w);
    w.choose = () => null;
    await cycle(w);
    w.vt = plus(w.vt, HOUR);
    await govBill(w);
    w.choose = leaderConspires;
    await cycle(w);
    const act = (await w.pool.query<{ id: string }>(`SELECT id FROM political_acts WHERE kind = 'POL_CONSPIRE' AND actor_citizen_id = $1 ORDER BY virtual_time DESC, id LIMIT 1`, [leader.citizen_id])).rows[0];
    expect(act).toBeDefined();
    w.vt = plus(w.vt, HOUR);
    w.choose = () => null;
    await cycle(w);
    const k = (await w.pool.query<{ id: string; status: string; warnings: number }>(`SELECT id, status, warnings FROM conspiracies WHERE formed_by_act = $1`, [act!.id])).rows[0]!;
    expect(k.status).toBe('armed');
    const n = k.warnings;
    await finishCommand(w.pool, `dir:${act!.id}:warning:${n}`, new Date(w.real.t + MIN));
    return { actId: act!.id, conspiracyId: k.id };
  }

  /** 3 dias virtuais e 25 h reais: a conspiração madura para o N5. */
  function ripen(): void {
    w.vt = plus(w.vt, 3 * DAY + HOUR);
    w.real.t += 25 * HOUR;
  }

  /** Um fato novo com a escolha do N5. */
  async function attackCycle(): Promise<void> {
    await govBill(w);
    w.choose = orderAttack;
    await governorAt(w);
    await cycle(w);
  }

  const lastLeaderEval = async () =>
    (await w.pool.query<{ net: number; level: number; inputs: { attack?: { offered: boolean; reason?: string } } }>(
      `SELECT net, level, inputs FROM political_evaluations WHERE citizen_id = $1 ORDER BY seq DESC LIMIT 1`,
      [leader.citizen_id],
    )).rows[0]!;

  const attackAct = async (conspiracyId: string) =>
    (await w.pool.query<{ id: string; kind: string; stance: string; tier: string; target_ref: string; text: string; option: DirOption; chosen_by: string }>(
      `SELECT id, kind, stance, tier, target_ref, text, option, chosen_by FROM political_acts WHERE kind = 'POL_ORDER_ATTACK' AND option->'params'->>'conspiracy_id' = $1`,
      [conspiracyId],
    )).rows;

  const ledgerOf = (actId: string) =>
    w.pool.query<{ id: string; caused_by: string; idempotency_key: string; account_id: string; amount_cents: string }>(
      `SELECT t.id, t.caused_by, t.idempotency_key, e.account_id, e.amount_cents FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
        WHERE t.caused_by LIKE $1 ORDER BY e.amount_cents`,
      [`dir:${actId}%`],
    );

  /** Dinheiro novo no domicílio do mandante (um contrato a mais). */
  const fund = (tag: string) =>
    issueFromWorld(w.pool, { idempotency_key: `test:dir05:funds:${tag}`, description: 'Fundos do teste', caused_by: 'seed:test:dir05', virtual_time: w.vt, account: { account_id: leaderAcc }, amount_cents: w.cfg.contractCents });

  /** As pernas da tentativa n (espera, aproximação), na ordem do plano. */
  const legsOf = async (actId: string, n: number) =>
    (await w.pool.query<{ id: string; type: string; status: string; failure_reason: string | null; assignee_citizen_id: string; requester_citizen_id: string; caused_by: string; start_condition: unknown; params: Record<string, unknown> }>(
      `SELECT id, type, status, failure_reason, assignee_citizen_id, requester_citizen_id, caused_by, start_condition, params FROM tasks
        WHERE caused_by = $1 AND (params->'dir_strike'->>'n')::int = $2 ORDER BY chain_seq`,
      [`dir:${actId}`, n],
    )).rows;

  /** O comando físico mais recente de uma tarefa (ou null). */
  const cmdOf = async (taskId: string, type: string) =>
    (await w.pool.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM bridge_commands WHERE task_id = $1 AND type = $2 ORDER BY seq DESC LIMIT 1`, [taskId, type])).rows[0] ?? null;

  /** Resultado ok de um comando físico, entregue ao motor de tarefas. */
  const result = (taskId: string, command: 'npc.materialize' | 'npc.drive_to', data: Record<string, unknown> = {}) =>
    withTransaction(w.pool, (c) => w.tasks.signal(c, taskId, { kind: 'command_result', command, status: 'ok', detail: null, data }, `test:${taskId}:${command}:ok`));

  /** Um npc.entity.state do executor pela ingestão (os ganchos da atividade). */
  const ingest = (npc: string, taskId: string, state: string, coords: { x: number; y: number; z: number }) =>
    ingestEvents({ pool: w.pool, registry: w.events, logger: SILENT, clock: { peek: async () => w.vt, stamp: async () => w.vt } as never }, [
      { id: randomUUID(), type: 'npc.entity.state', occurred_at: new Date().toISOString(), payload: { citizen_id: npc, task_id: taskId, state, coords, heading: 0 } },
    ]);

  /** A próxima tentativa (ou o fechamento) no dia virtual seguinte, com o governador a pé e visto. */
  const nextDay = async () => {
    w.vt = plus(w.vt, DAY);
    await governorAt(w);
    await w.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'pol_strike' AND status = 'pending'`);
    await w.svc.worker.drain();
  };

  const statusOf = async (conspiracyId: string) =>
    (await w.pool.query<{ status: string; ended_reason: string | null }>(`SELECT status, ended_reason FROM conspiracies WHERE id = $1`, [conspiracyId])).rows[0]!;

  beforeAll(async () => {
    w = await makeWorld('dir05_l');
    const holders = await politicalHolders(w.pool);
    const market = holders.filter((h) => h.office_kind === 'deputy' && h.party.code === 'mercado');
    leader = market[0]!;
    member = market[1]!;
    for (const h of [leader, member]) {
      await w.pool.query('DELETE FROM npc_interests WHERE citizen_id = $1', [h.citizen_id]);
      await w.pool.query(`INSERT INTO npc_interests (citizen_id, sector, stance, weight, ambition, region_code, caused_by) VALUES ($1, 'taxes', -1, 1000, 500, NULL, $2)`, [
        h.citizen_id,
        `seed:gov:interests:${h.office_code}`,
      ]);
      await setPair(w.pool, h.citizen_id, w.governor, -30, w.vt, 95);
    }
    // O mandante: quente e frio (temper 100, warmth 0), com rancor amargo e raiva furiosa do governador.
    await w.pool.query(`UPDATE citizens SET traits = jsonb_set(traits, '{temperament}', $2::jsonb) WHERE id = $1`, [
      leader.citizen_id,
      JSON.stringify({ v: REL.rules.temperamentVersion, temper: 100, grudge: 90, loyalty: 0, warmth: 0, trust_baseline: 20 }),
    ]);
    await setPair(w.pool, member.citizen_id, leader.citizen_id, 30, w.vt);
    // Campanha do líder no N4 há 30 h, com os sorteios guardados passando (inclusive o do N5).
    await withTransaction(w.pool, async (c) => {
      const version = await ensureDirRulesVersion(c, w.cfg);
      await saveCampaign(c, {
        current: null,
        next: { level: 4, level_since: plus(w.vt, -30 * HOUR), low_since: null, rolls: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } },
        citizenId: leader.citizen_id,
        targetRef: `citizen:${w.governor}`,
        sourceKey: `test:${leader.citizen_id}`,
        causedBy: `event:${randomUUID()}`,
        at: w.vt,
        rulesVersion: version,
      });
    });
    // O domicílio do mandante, com a conta corrente e dinheiro para dois contratos.
    leaderHh =
      (await w.pool.query<{ id: string }>(`SELECT household_id AS id FROM household_members WHERE citizen_id = $1 AND left_at IS NULL ORDER BY household_id LIMIT 1`, [leader.citizen_id])).rows[0]
        ?.id ?? '';
    if (!leaderHh) {
      leaderHh = (await w.pool.query<{ id: string }>(`INSERT INTO households (address, region) VALUES ('Rua do Mandante, 1', 'los_santos') RETURNING id`)).rows[0]!.id;
      await w.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [leaderHh, leader.citizen_id]);
    }
    leaderAcc = (await ensureOwnerAccount(w.pool, { owner_kind: 'household', owner_id: leaderHh })).id;
    await issueFromWorld(w.pool, { idempotency_key: 'test:dir05:funds', description: 'Fundos do teste', caused_by: 'seed:test:dir05', virtual_time: w.vt, account: { account_id: leaderAcc }, amount_cents: 2 * w.cfg.contractCents });
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('§6.3 item 1: sem a agressão ou sem `confront`, o N5 não é oferecido e o alerta dir.attack_unsupported sai uma vez', async () => {
    const strength = { net: 1000, temper: 100, grudge: 'bitter' as const, anger: 'furious' as const };
    const room = (agr: AggressionConfig) =>
      withTransaction(w.pool, (c) =>
        attackRoom(c, { cfg: w.cfg, agr, actorId: leader.citizen_id, governor: { citizen_id: w.governor, qbox_citizenid: GOV_QBX }, strength, at: w.vt, now: new Date(w.real.t) }),
      );
    expect(await room({ ...w.agr, enabled: false })).toEqual({ ok: false, reason: 'unsupported' });
    expect(await room({ ...w.agr, bridgeConfront: false })).toEqual({ ok: false, reason: 'unsupported' });
    expect(await count(w.pool, `SELECT count(*) AS n FROM system_alerts WHERE kind = 'dir.attack_unsupported'`)).toBe(1);
    // Com suporte, sem conspiração armada do ator: nada (e nenhum alerta novo).
    expect(await room(w.agr)).toEqual({ ok: false, reason: 'no_conspiracy' });
  });

  it('DIR-T19: N5 aplicado (contracted, carma −25, texto do template); o domicílio do mandante fica sem saldo antes do pagamento: aborted no_funds, nenhum lançamento, nenhum pol_strike', async () => {
    const k = await arm();
    // Cedo demais (3 dias virtuais e 24 h reais): o N5 não é oferecido.
    await govBill(w);
    w.choose = orderAttack;
    await cycle(w);
    expect((await lastLeaderEval()).inputs.attack).toEqual({ offered: false, reason: 'too_soon' });
    expect(await attackAct(k.conspiracyId)).toHaveLength(0);

    ripen();
    await govBill(w);
    w.choose = orderAttack;
    await governorAt(w);
    await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
    // Para entre a avaliação e o pagamento: o dinheiro some do domicílio do mandante.
    await runUntil(w, async () => (await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'dir_contract_pay' AND status = 'pending'`)) > 0);
    const ev = await lastLeaderEval();
    expect(ev.level).toBe(5);
    expect(ev.net).toBeGreaterThanOrEqual(850);
    expect(ev.inputs.attack).toMatchObject({ offered: true, conspiracy_id: k.conspiracyId, signal: 'gov_security' });
    const acts = await attackAct(k.conspiracyId);
    expect(acts).toHaveLength(1);
    const act = acts[0]!;
    expect(act).toMatchObject({ stance: 'hostile', tier: 'severe', target_ref: `citizen:${w.governor}`, chosen_by: 'rules' });
    expect(act.option.level).toBe(5);
    expect(act.text).toMatch(/mandou, por um intermediário, alguém atacar o governador\.$/);
    const p = act.option.params as { executor_id: string; intermediary_id: string; cents: number; members: number };
    expect(contractorIds('executor')).toContain(p.executor_id);
    expect(contractorIds('intermediary')).toContain(p.intermediary_id);
    expect(p.cents).toBe(w.cfg.contractCents);
    expect(p.members).toBeGreaterThanOrEqual(2);
    // O nome do executor e o valor não aparecem no texto do ato.
    const exec = (await w.pool.query<{ first_name: string }>(`SELECT first_name FROM citizens WHERE id = $1`, [p.executor_id])).rows[0]!;
    expect(act.text).not.toContain(exec.first_name);
    expect((await w.pool.query(`SELECT status, executor_citizen_id FROM conspiracies WHERE id = $1`, [k.conspiracyId])).rows[0]).toEqual({
      status: 'contracted',
      executor_citizen_id: p.executor_id,
    });
    const contracted = (await w.pool.query<{ citizen_id: string; detail: Record<string, unknown>; caused_by: string }>(
      `SELECT citizen_id, detail, caused_by FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'contracted'`,
      [k.conspiracyId],
    )).rows;
    expect(contracted).toHaveLength(1);
    expect(contracted[0]).toMatchObject({ citizen_id: p.executor_id, caused_by: `dir:${act.id}`, detail: { act_id: act.id, intermediary: p.intermediary_id, cents: p.cents } });
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE caused_by = $1`, [`dir:${act.id}`])).rows).toEqual([{ kind: 'attack', weight: -25 }]);
    // Nenhum dinheiro se moveu na T2.
    expect((await ledgerOf(act.id)).rows).toHaveLength(0);
    const job = (await w.pool.query(`SELECT dedupe_key, citizen_id, caused_by FROM activity_jobs WHERE kind = 'dir_contract_pay'`)).rows;
    expect(job).toEqual([{ dedupe_key: `dir_contract_pay:${act.id}`, citizen_id: leader.citizen_id, caused_by: `dir:${act.id}` }]);

    // O saldo vai embora (outra despesa do domicílio) antes do pagamento.
    const other = (await ensureOwnerAccount(w.pool, { owner_kind: 'household', owner_id: (await w.pool.query<{ id: string }>(`INSERT INTO households (address, region) VALUES ('Loja', 'los_santos') RETURNING id`)).rows[0]!.id })).id;
    const avail = Number((await w.pool.query<{ a: string }>('SELECT lw_account_available_cents($1) AS a', [leaderAcc])).rows[0]!.a);
    await postTransaction(w.pool, {
      idempotency_key: 'test:dir05:spend',
      description: 'Despesa',
      caused_by: 'test:dir05',
      virtual_time: w.vt,
      entries: [
        { account_id: leaderAcc, amount_cents: -(avail - 100) },
        { account_id: other, amount_cents: avail - 100 },
      ],
    });
    await w.svc.worker.drain();
    expect((await w.pool.query(`SELECT status, ended_reason FROM conspiracies WHERE id = $1`, [k.conspiracyId])).rows[0]).toEqual({ status: 'aborted', ended_reason: 'no_funds' });
    const aborted = (await w.pool.query<{ caused_by: string; detail: Record<string, unknown> }>(`SELECT caused_by, detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`, [k.conspiracyId])).rows;
    expect(aborted).toEqual([{ caused_by: `dir:${act.id}:contract`, detail: { reason: 'no_funds', act_id: act.id, tries: 0, cents: p.cents } }]);
    expect((await ledgerOf(act.id)).rows).toHaveLength(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike'`)).toBe(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'dir_contract_pay' AND status = 'done'`)).toBe(1);
    // O dinheiro volta para os próximos contratos.
    await issueFromWorld(w.pool, { idempotency_key: 'test:dir05:funds:2', description: 'Fundos do teste', caused_by: 'seed:test:dir05', virtual_time: w.vt, account: { account_id: leaderAcc }, amount_cents: 2 * w.cfg.contractCents });
  });

  it('§6.3 item 8: o teto de 1 atentado por 4 semanas virtuais segura o N5', async () => {
    const k = await arm();
    ripen();
    await attackCycle();
    expect((await lastLeaderEval()).inputs.attack).toEqual({ offered: false, reason: 'attack_cap' });
    expect(await attackAct(k.conspiracyId)).toHaveLength(0);
    // Com o teto de 4 semanas folgado, o intervalo REAL desde o último contrato (aqui 1000 h) ainda segura.
    w.cfg.attackMaxPer4w = 10;
    w.cfg.attackMinRealGapH = 1000;
    await attackCycle();
    expect((await lastLeaderEval()).inputs.attack).toEqual({ offered: false, reason: 'attack_gap' });
    w.cfg.attackMinRealGapH = 0;
  });

  let escortedAct = '';
  let escortedConspiracy = '';

  it('DIR-T20 (R3): o contrato pago pelo ledger em duas pernas (mandante → intermediário → executor, soma zero, dir:<act>:contract, nada de sys:world); reentregue, não lança de novo', async () => {
    // A conspiração do teste anterior continua armada: com escolta viva, o executor nunca acha janela.
    const k = (await w.pool.query<{ id: string }>(`SELECT id FROM conspiracies WHERE status = 'armed'`)).rows[0]!;
    escortedConspiracy = k.id;
    const rule = (await w.pool.query<{ id: string }>(`SELECT id FROM gov_escort_rules ORDER BY id DESC LIMIT 1`)).rows[0]!;
    await w.pool.query(
      `INSERT INTO motorcades (id, principal_office, leader_citizen_id, requester_citizen_id, chief_citizen_id, chain_task_ids, week, rules_id, budget_cents, cars, state, caused_by, created_virtual)
       VALUES ($1, 'state.governor', $2, $3, $2, ARRAY[$4::uuid], '2027-W01', $5, 0, 1, 'following', 'test:dir05', $6)`,
      [randomUUID(), STAFF_IDS.chief, w.governor, randomUUID(), rule.id, w.vt],
    );
    await attackCycle();
    const act = (await attackAct(k.id))[0]!;
    escortedAct = act.id;
    const p = act.option.params as { executor_id: string; intermediary_id: string; cents: number };
    const tx = (await ledgerOf(act.id)).rows;
    expect(tx).toHaveLength(4);
    const ids = [...new Set(tx.map((r) => r.id))];
    expect(ids).toHaveLength(2);
    expect(tx.reduce((s, r) => s + Number(r.amount_cents), 0)).toBe(0);
    expect(tx.every((r) => r.caused_by === `dir:${act.id}:contract`)).toBe(true);
    const ownerOf = async (account: string) => {
      const a = (await w.pool.query<{ owner_kind: string; owner_id: string }>(`SELECT owner_kind, owner_id FROM accounts WHERE id = $1`, [account])).rows[0]!;
      expect(a.owner_kind).toBe('household');
      return (await w.pool.query<{ citizen_id: string }>(`SELECT citizen_id FROM household_members WHERE household_id = $1 AND left_at IS NULL`, [a.owner_id])).rows.map((r) => r.citizen_id);
    };
    // Perna 1 (chave dir:<ato>:contract): o mandante paga o intermediário, que fica com nada no fim.
    const leg1 = tx.filter((r) => r.idempotency_key === `dir:${act.id}:contract`);
    expect(leg1.map((r) => Number(r.amount_cents)).sort((a, b) => a - b)).toEqual([-p.cents, p.cents]);
    expect(leg1.find((r) => Number(r.amount_cents) < 0)!.account_id).toBe(leaderAcc);
    const midAcc = leg1.find((r) => Number(r.amount_cents) > 0)!.account_id;
    expect(await ownerOf(midAcc)).toContain(p.intermediary_id);
    // Perna 2 (chave dir:<ato>:contract:executor): o intermediário repassa ao executor.
    const leg2 = tx.filter((r) => r.idempotency_key === `dir:${act.id}:contract:executor`);
    expect(leg2.find((r) => Number(r.amount_cents) < 0)).toMatchObject({ account_id: midAcc, amount_cents: String(-p.cents) });
    expect(await ownerOf(leg2.find((r) => Number(r.amount_cents) > 0)!.account_id)).toContain(p.executor_id);
    // Nenhuma emissão do mundo com causa do diretor.
    expect(
      await count(
        w.pool,
        `SELECT count(*) AS n FROM ledger_entries e JOIN accounts a ON a.id = e.account_id JOIN ledger_transactions t ON t.id = e.transaction_id
          WHERE a.code = 'sys:world' AND starts_with(t.caused_by, 'dir:')`,
      ),
    ).toBe(0);
    const paid = (await w.pool.query<{ caused_by: string; detail: { transaction_ids: string[]; intermediary: string } }>(`SELECT caused_by, detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'paid'`, [k.id])).rows;
    expect(paid).toHaveLength(1);
    expect(paid[0]!.detail).toMatchObject({ transaction_ids: [leg1[0]!.id, leg2[0]!.id], intermediary: p.intermediary_id });
    // O job reentregue (mesmo ato): nenhum lançamento novo, nenhum evento novo.
    expect(await withTransaction(w.pool, (c) => payContract(c, { actId: act.id, at: w.vt, cfg: w.cfg, agr: w.agr }))).toBe('already_paid');
    expect((await ledgerOf(act.id)).rows).toHaveLength(4);
    expect(await count(w.pool, `SELECT count(*) AS n FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'paid'`, [k.id])).toBe(1);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike' AND dedupe_key = $1`, [`pol_strike:${act.id}:1`])).toBe(1);
  });

  it('DIR-T21: com a comitiva `following`, cada tentativa fica `escorted` e o chefe avisa de novo (no máximo um por dia virtual); na 3ª, aborted', async () => {
    const strikes = async () =>
      (await w.pool.query<{ detail: { n: number; blocked_reason?: string }; virtual_time: Date }>(
        `SELECT detail, virtual_time FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'strike' ORDER BY seq`,
        [escortedConspiracy],
      )).rows;
    const warnings = async () =>
      (await w.pool.query<{ detail: { n: number; command_key: string }; virtual_time: Date }>(
        `SELECT detail, virtual_time FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'warning' ORDER BY seq`,
        [escortedConspiracy],
      )).rows;
    // A 1ª tentativa rodou logo depois do pagamento.
    expect((await strikes()).map((s) => s.detail)).toEqual([expect.objectContaining({ n: 1, blocked_reason: 'escorted' })]);
    const w1 = await warnings();
    const strikeWarn = w1[w1.length - 1]!;
    expect(new Date(strikeWarn.virtual_time).getTime()).toBe((await strikes())[0]!.virtual_time.getTime());
    const sms = (await w.pool.query<{ payload: { from_number: string; to_number: string } }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [strikeWarn.detail.command_key])).rows[0]!;
    expect(sms.payload).toMatchObject({ from_number: CHIEF_PHONE, to_number: GOV_PHONE });

    // A 2ª só no dia virtual seguinte (o job espera a hora dele).
    await w.svc.worker.drain();
    expect(await strikes()).toHaveLength(1);
    // Um aviso de outro caminho no mesmo dia: a 2ª tentativa não manda outro (um por dia virtual).
    w.vt = plus(w.vt, DAY);
    await w.pool.query(`INSERT INTO conspiracy_events (conspiracy_id, kind, detail, virtual_time, caused_by) VALUES ($1, 'warning', '{"n": 0}'::jsonb, $2, 'test:dir05')`, [
      escortedConspiracy,
      plus(w.vt, -HOUR),
    ]);
    const before = (await warnings()).length;
    await w.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'pol_strike' AND status = 'pending'`);
    await w.svc.worker.drain();
    expect((await strikes()).map((s) => s.detail.n)).toEqual([1, 2]);
    expect((await warnings()).length).toBe(before);
    // A 3ª, outro dia: avisa de novo e aborta.
    w.vt = plus(w.vt, DAY);
    await w.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'pol_strike' AND status = 'pending'`);
    await w.svc.worker.drain();
    expect((await strikes()).map((s) => [s.detail.n, s.detail.blocked_reason])).toEqual([
      [1, 'escorted'],
      [2, 'escorted'],
      [3, 'escorted'],
    ]);
    expect((await warnings()).length).toBe(before + 1);
    expect((await w.pool.query(`SELECT status, ended_reason FROM conspiracies WHERE id = $1`, [escortedConspiracy])).rows[0]).toEqual({ status: 'aborted', ended_reason: 'escorted' });
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike' AND status = 'pending'`)).toBe(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM tasks WHERE caused_by = $1`, [`dir:${escortedAct}`])).toBe(0);
    expect(w.emitted).toHaveLength(0);
  });

  it('DIR-A3 (B4): sem escolta, o executor anda até o ponto escondido, conclui ali e segue a pé a posição viva do governador; o gatilho `contract` sai no fim da aproximação (sem salto), a cena do ADR 0013 começa pelo D1 e a conspiração vira executed', async () => {
    await w.pool.query(`UPDATE motorcades SET state = 'dissolved', ended_virtual = $1, end_reason = 'test' WHERE state = 'following'`, [w.vt]);
    const k = await arm();
    ripen();
    await attackCycle();
    const act = (await attackAct(k.conspiracyId))[0]!;
    expect(act).toBeDefined();
    const p = act.option.params as { executor_id: string; intermediary_id: string };
    // O pagamento e a 1ª tentativa: janela aberta, as duas pernas a pé.
    const strike = (await w.pool.query<{ detail: { n: number; dispatched: boolean; task_ids: string[] }; caused_by: string }>(
      `SELECT detail, caused_by FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'strike'`,
      [k.conspiracyId],
    )).rows;
    expect(strike).toHaveLength(1);
    expect(strike[0]).toMatchObject({ caused_by: `dir:${act.id}:strike:1`, detail: { n: 1, dispatched: true } });
    const [wait, approach] = await legsOf(act.id, 1);
    expect(strike[0]!.detail.task_ids).toEqual([wait!.id, approach!.id]);
    expect(wait).toMatchObject({ type: 'DRIVE_TO', status: 'en_route', assignee_citizen_id: p.executor_id, requester_citizen_id: w.governor, caused_by: `dir:${act.id}` });
    expect(wait!.params).toMatchObject({
      on_foot: true,
      complete_on_arrival: true,
      dir_strike: { act_id: act.id, n: 1, intermediary: p.intermediary_id, leg: 'wait' },
      destination: { kind: 'live_position', citizenid: GOV_QBX },
    });
    expect(approach).toMatchObject({ type: 'DRIVE_TO', status: 'pending', start_condition: { type: 'after_task', task_id: wait!.id, state: 'completed' } });
    expect(approach!.params).toMatchObject({ on_foot: true, follow_requester: true, dir_strike: { leg: 'approach' } });
    const spot = (wait!.params.destination as { coords: { x: number; y: number; z: number } }).coords;
    const d = Math.hypot(spot.x - GOV_POS.x, spot.y - GOV_POS.y);
    expect(d).toBeGreaterThanOrEqual(150 - 1e-6);
    expect(d).toBeLessThanOrEqual(450 + 1e-6);
    // R1: o executor com telefone e o governador com telefone; mesmo assim, nenhum aviso da tarefa sai.
    await w.pool.query(`UPDATE citizens SET phone_number = '5550500101' WHERE id = $1`, [p.executor_id]);
    await w.pool.query(`UPDATE citizens SET phone_number = $2 WHERE id = $1 AND phone_number IS NULL`, [w.governor, GOV_PHONE]);

    // Perna 1: a ponte materializa o executor fora da vista e ele anda (on_foot) até o ponto escondido.
    expect((await cmdOf(wait!.id, 'npc.materialize'))!.payload).toMatchObject({ citizen_id: p.executor_id, relevant_citizenid: GOV_QBX });
    await result(wait!.id, 'npc.materialize');
    const walk1 = (await cmdOf(wait!.id, 'npc.drive_to'))!.payload;
    expect(walk1).toMatchObject({ on_foot: true, destination: spot, arrive_radius_m: WALK_ARRIVE_RADIUS_M });
    expect(walk1.target_citizenid).toBeUndefined();
    await ingest(p.executor_id, wait!.id, 'materialized', spot);
    // No ponto (150–450 m): nenhum gatilho.
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1`, [p.executor_id])).toBe(0);

    // Enquanto ele espera, o governador anda: a aproximação segue a posição viva, não a do despacho.
    const govNow = { x: GOV_POS.x + 40, y: GOV_POS.y - 25, z: 30 };
    await governorAt(w, govNow);
    // Chegou ao ponto: a perna 1 conclui (sem aviso) e a 2 parte com a MESMA entidade (nenhum materialize novo).
    await result(wait!.id, 'npc.drive_to');
    const [wait2, approach2] = await legsOf(act.id, 1);
    expect(wait2!.status).toBe('completed');
    expect(approach2!.status).toBe('en_route');
    expect(approach2!.params.physical).toBe('materialized');
    expect(await cmdOf(approach!.id, 'npc.materialize')).toBeNull();
    const walk2 = (await cmdOf(approach!.id, 'npc.drive_to'))!.payload;
    expect(walk2).toMatchObject({ on_foot: true, target_citizenid: GOV_QBX, destination: govNow, arrive_radius_m: WALK_ARRIVE_RADIUS_M });
    // A caminho (ainda no ponto): nada.
    await ingest(p.executor_id, approach!.id, 'en_route', spot);
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1`, [p.executor_id])).toBe(0);
    // O fim da aproximação: o executor para no raio de chegada do governador, vindo do ponto (nada injetado
    // colado nele: é onde a ponte o deixa, a WALK_ARRIVE_RADIUS_M do destino do npc.drive_to).
    const dest = walk2.destination as { x: number; y: number; z: number };
    const back = Math.hypot(spot.x - dest.x, spot.y - dest.y);
    const end = {
      x: dest.x + ((spot.x - dest.x) / back) * WALK_ARRIVE_RADIUS_M,
      y: dest.y + ((spot.y - dest.y) / back) * WALK_ARRIVE_RADIUS_M,
      z: dest.z,
    };
    await ingest(p.executor_id, approach!.id, 'arrived', end);
    await result(approach!.id, 'npc.drive_to', { coords: end, parked: false, distance_m: WALK_ARRIVE_RADIUS_M });
    const trig = (await w.pool.query<{ kind: string; event_id: string; p_milli: number; target_ref: string; caused_by: string }>(
      `SELECT kind, event_id, p_milli, target_ref, caused_by FROM aggression_triggers WHERE npc_citizen_id = $1`,
      [p.executor_id],
    )).rows;
    expect(trig).toEqual([{ kind: 'contract', event_id: `dir:${act.id}:strike:1`, p_milli: w.agr.contractP * 1000, target_ref: `player:${GOV_QBX}`, caused_by: `dir:${act.id}` }]);
    await w.svc.worker.drain();
    const scene = (await w.pool.query<{ id: string; step: number; status: string; caused_by: string; target_ref: string }>(
      `SELECT id, step, status, caused_by, target_ref FROM aggression_scenes WHERE npc_citizen_id = $1`,
      [p.executor_id],
    )).rows;
    expect(scene).toHaveLength(1);
    expect(scene[0]).toMatchObject({ step: 1, status: 'active', caused_by: `dir:${act.id}`, target_ref: `player:${GOV_QBX}` });
    // O D1 é o último aviso: o primeiro CONFRONT é a ameaça verbal.
    expect(w.emitted.map((c) => c.step)).toEqual(['verbal']);
    // A aproximação foi encerrada pela cena; nenhum SMS das duas pernas (R1).
    expect((await legsOf(act.id, 1)).map((t) => t.status)).toEqual(['completed', 'failed']);
    expect(await count(w.pool, `SELECT count(*) AS n FROM bridge_commands WHERE type = 'phone.send_message' AND task_id = ANY($1::uuid[])`, [[wait!.id, approach!.id]])).toBe(0);
    const task = approach!;
    expect((await w.pool.query(`SELECT status, scene_id, ended_reason FROM conspiracies WHERE id = $1`, [k.conspiracyId])).rows[0]).toEqual({
      status: 'executed',
      scene_id: scene[0]!.id,
      ended_reason: 'scene',
    });
    expect(await count(w.pool, `SELECT count(*) AS n FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'executed'`, [k.conspiracyId])).toBe(1);
    // Um gatilho por tentativa: o executor andando perto não dispara outro.
    await ingest(p.executor_id, task.id, 'arrived', { x: GOV_POS.x + 3, y: GOV_POS.y, z: 30 });
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1`, [p.executor_id])).toBe(1);
    // Todo efeito com causa `dir:` leva a um ato.
    const acts = new Set((await w.pool.query<{ id: string }>('SELECT id FROM political_acts')).rows.map((r) => r.id));
    for (const [table, col] of [
      ['conspiracy_events', 'caused_by'],
      ['karma_entries', 'caused_by'],
      ['ledger_transactions', 'caused_by'],
      ['tasks', 'caused_by'],
      ['aggression_triggers', 'caused_by'],
      ['aggression_scenes', 'caused_by'],
      ['activity_jobs', 'caused_by'],
    ] as const) {
      const rows = (await w.pool.query<{ c: string }>(`SELECT ${col} AS c FROM ${table} WHERE starts_with(${col}, 'dir:') AND ${col} !~ '^dir:(trigger|attack):'`)).rows;
      for (const r of rows) expect(acts.has(r.c.slice(4, 40)), `${table}: ${r.c}`).toBe(true);
    }
    // Nenhum job do diretor ou da agressão falhou no caminho.
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE status = 'dead' OR (last_error IS NOT NULL AND kind IN ('pol_eval', 'pol_strike', 'dir_contract_pay', 'agr_eval'))`)).toBe(0);
    // Fecha a cena (o resultado da ponte não é o assunto aqui): os cenários B reusam o mundo.
    await w.pool.query(`UPDATE aggression_scenes SET status = 'closed', closed_virtual = $2, outcome = 'done' WHERE id = $1`, [scene[0]!.id, w.vt]);
  });

  it('B1: o contrato tem fim. Três tentativas despachadas sem gatilho e o fechamento do dia seguinte aborta com `expired` (cancelando a aproximação aberta); fora da aproximação o executor perto do governador não dispara nada; nenhum SMS das pernas (R1)', async () => {
    await fund('b1');
    const k = await arm();
    ripen();
    await attackCycle();
    const act = (await attackAct(k.conspiracyId))[0]!;
    const exec = (act.option.params as { executor_id: string }).executor_id;
    expect(await statusOf(k.conspiracyId)).toEqual({ status: 'contracted', ended_reason: null });
    // R1: com telefone dos dois lados, a perna que vence o prazo (falha com aviso) não manda SMS.
    await w.pool.query(`UPDATE citizens SET phone_number = '5550500102' WHERE id = $1`, [exec]);
    const [wait1] = await legsOf(act.id, 1);
    await withTransaction(w.pool, (c) => w.tasks.signal(c, wait1!.id, { kind: 'deadline' }, `test:${wait1!.id}:deadline`));
    expect((await legsOf(act.id, 1)).map((t) => t.status)).toEqual(['failed', 'cancelled']);
    // B1 (a): sem perna aberta, o executor é só um morador: perto do governador, nenhum gatilho.
    await ingest(exec, wait1!.id, 'materialized', { x: GOV_POS.x + 2, y: GOV_POS.y, z: 30 });
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1 AND starts_with(event_id, $2)`, [exec, `dir:${act.id}:`])).toBe(0);
    // 2ª tentativa no dia seguinte: despacha e vence também.
    await nextDay();
    const [wait2] = await legsOf(act.id, 2);
    expect(wait2!.status).toBe('en_route');
    await withTransaction(w.pool, (c) => w.tasks.signal(c, wait2!.id, { kind: 'deadline' }, `test:${wait2!.id}:deadline`));
    // 3ª (a última): despacha; a aproximação fica aberta.
    await nextDay();
    expect((await legsOf(act.id, 3)).map((t) => t.status)).toEqual(['en_route', 'pending']);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE dedupe_key = $1 AND status = 'pending'`, [`pol_strike:${act.id}:4`])).toBe(1);
    // B1 (b): o fechamento no dia seguinte: cancela a aproximação e aborta com `expired`.
    await nextDay();
    expect(await statusOf(k.conspiracyId)).toEqual({ status: 'aborted', ended_reason: 'expired' });
    const aborted = (await w.pool.query<{ caused_by: string; detail: Record<string, unknown> }>(`SELECT caused_by, detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`, [k.conspiracyId])).rows;
    expect(aborted).toEqual([{ caused_by: `dir:${act.id}:strike:4`, detail: { reason: 'expired', act_id: act.id, tries: 3, cancelled: 2 } }]);
    const legs3 = await legsOf(act.id, 3);
    expect(legs3.map((t) => t.status)).toEqual(['cancelled', 'cancelled']);
    expect(legs3[0]!.failure_reason).toBe('contract_ended');
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike' AND status = 'pending'`)).toBe(0);
    // conspiracies_one_active livre: nenhuma conspiração ativa no mundo.
    expect(await count(w.pool, `SELECT count(*) AS n FROM conspiracies WHERE status IN ('forming', 'armed', 'contracted')`)).toBe(0);
    // R1: nenhum SMS de nenhuma perna (o prazo da 1ª e da 2ª, o cancelamento da 3ª).
    expect(await count(w.pool, `SELECT count(*) AS n FROM bridge_commands b JOIN tasks t ON t.id = b.task_id WHERE b.type = 'phone.send_message' AND t.caused_by = $1`, [`dir:${act.id}`])).toBe(0);
    expect(w.emitted).toHaveLength(1);
  });

  it('B2 e B3: a comitiva chamada depois do despacho barra a cena na chegada do executor (e no agr_eval); com a chave desligada no meio do contrato pago, a aproximação para e a tentativa seguinte aborta com `disabled`', async () => {
    await fund('b2');
    const k = await arm();
    ripen();
    await attackCycle();
    const act = (await attackAct(k.conspiracyId))[0]!;
    const exec = (act.option.params as { executor_id: string }).executor_id;
    const [wait, approach] = await legsOf(act.id, 1);
    await result(wait!.id, 'npc.materialize');
    await result(wait!.id, 'npc.drive_to');
    expect((await legsOf(act.id, 1)).map((t) => t.status)).toEqual(['completed', 'en_route']);
    // O chefe avisou; o governador chama a comitiva DEPOIS do despacho.
    const rule = (await w.pool.query<{ id: string }>(`SELECT id FROM gov_escort_rules ORDER BY id DESC LIMIT 1`)).rows[0]!;
    const motorcade = randomUUID();
    await w.pool.query(
      `INSERT INTO motorcades (id, principal_office, leader_citizen_id, requester_citizen_id, chief_citizen_id, chain_task_ids, week, rules_id, budget_cents, cars, state, caused_by, created_virtual)
       VALUES ($1, 'state.governor', $2, $3, $2, ARRAY[$4::uuid], '2027-W02', $5, 0, 1, 'following', 'test:dir05', $6)`,
      [motorcade, STAFF_IDS.chief, w.governor, randomUUID(), rule.id, w.vt],
    );
    // O executor chega ao fim da aproximação: com a comitiva viva, nenhum gatilho, a tentativa fica
    // bloqueada (uma vez) e ele desiste (a perna é cancelada e a entidade sai).
    const dest = (await cmdOf(approach!.id, 'npc.drive_to'))!.payload.destination as { x: number; y: number; z: number };
    const end = { x: dest.x + WALK_ARRIVE_RADIUS_M, y: dest.y, z: dest.z };
    await ingest(exec, approach!.id, 'arrived', end);
    await ingest(exec, approach!.id, 'arrived', end);
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1 AND starts_with(event_id, $2)`, [exec, `dir:${act.id}:`])).toBe(0);
    const late = (await w.pool.query<{ detail: Record<string, unknown>; caused_by: string }>(
      `SELECT detail, caused_by FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'strike' AND detail ? 'late'`,
      [k.conspiracyId],
    )).rows;
    expect(late).toEqual([{ detail: { n: 1, blocked_reason: 'escorted', late: true }, caused_by: `dir:${act.id}:strike:1` }]);
    const legs1 = await legsOf(act.id, 1);
    expect(legs1.map((t) => [t.status, t.failure_reason])).toEqual([
      ['completed', null],
      ['cancelled', 'contract_ended'],
    ]);
    expect(await cmdOf(approach!.id, 'npc.dematerialize')).not.toBeNull();
    // Um gatilho registrado antes da comitiva chegar também para no agr_eval: a cena nem abre.
    await withTransaction(w.pool, (c) =>
      registerTrigger(c, w.agr, { npcId: exec, targetRef: `player:${GOV_QBX}`, kind: 'contract', eventId: `dir:${act.id}:strike:1`, p: w.agr.contractP, virtualTime: w.vt, causedBy: `dir:${act.id}` }),
    );
    await w.svc.worker.drain();
    const ev = (await w.pool.query<{ action: string; blocked_reason: string; inputs: { protected?: string } }>(
      `SELECT action, blocked_reason, inputs FROM aggression_evaluations WHERE npc_citizen_id = $1 ORDER BY seq DESC LIMIT 1`,
      [exec],
    )).rows[0]!;
    expect(ev).toMatchObject({ action: 'blocked', blocked_reason: 'protected_state', inputs: { protected: 'escorted' } });
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_scenes WHERE npc_citizen_id = $1 AND caused_by = $2`, [exec, `dir:${act.id}`])).toBe(0);

    // A comitiva se desfaz; a 2ª tentativa, no dia seguinte, despacha as pernas de novo.
    await w.pool.query(`UPDATE motorcades SET state = 'dissolved', ended_virtual = $2, end_reason = 'test' WHERE id = $1`, [motorcade, w.vt]);
    await nextDay();
    const [wait2] = await legsOf(act.id, 2);
    expect(wait2!.status).toBe('en_route');
    // B3: o operador desliga o atentado (LW_DIR_ATTACK_ENABLED=false) no meio do contrato pago. No
    // próximo sinal do executor, a aproximação para (R2) e nada dispara, mesmo perto do governador.
    w.cfg.attackEnabled = false;
    w.agr.contractEnabled = false;
    try {
      await ingest(exec, wait2!.id, 'materialized', { x: GOV_POS.x + 2, y: GOV_POS.y, z: 30 });
      expect((await legsOf(act.id, 2)).map((t) => [t.status, t.failure_reason])).toEqual([
        ['cancelled', 'contract_ended'],
        ['cancelled', 'predecessor_failed'],
      ]);
      expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1 AND event_id = $2`, [exec, `dir:${act.id}:strike:2`])).toBe(0);
      // A tentativa seguinte aborta com `disabled` (o dinheiro já pago fica onde está, sem lançamento novo).
      await nextDay();
      expect(await statusOf(k.conspiracyId)).toEqual({ status: 'aborted', ended_reason: 'disabled' });
      const aborted = (await w.pool.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`, [k.conspiracyId])).rows;
      expect(aborted).toEqual([
        { detail: { reason: 'disabled', act_id: act.id, tries: 2, cancelled: 0, dir_enabled: true, attack_enabled: false, agr_enabled: true, bridge_confront: true } },
      ]);
      expect((await ledgerOf(act.id)).rows).toHaveLength(4);
      expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike' AND status = 'pending'`)).toBe(0);
    } finally {
      w.cfg.attackEnabled = true;
      w.agr.contractEnabled = true;
    }
    expect(w.emitted).toHaveLength(1);
  });

  it('B3: a chave desligada entre a ordem e o pagamento: aborted `disabled`, nenhum lançamento, nenhum pol_strike', async () => {
    await fund('b3');
    const k = await arm();
    ripen();
    await govBill(w);
    w.choose = orderAttack;
    await governorAt(w);
    await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
    await runUntil(w, async () => (await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'dir_contract_pay' AND status = 'pending'`)) > 0);
    const act = (await attackAct(k.conspiracyId))[0]!;
    w.cfg.attackEnabled = false;
    try {
      await w.svc.worker.drain();
    } finally {
      w.cfg.attackEnabled = true;
    }
    expect(await statusOf(k.conspiracyId)).toEqual({ status: 'aborted', ended_reason: 'disabled' });
    expect((await ledgerOf(act.id)).rows).toHaveLength(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike' AND caused_by = $1`, [`dir:${act.id}`])).toBe(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM tasks WHERE caused_by = $1`, [`dir:${act.id}`])).toBe(0);
  });

  it('R1 (revisão delta): sem o diretor (LW_DIR_ENABLED=false), o worker monta só o contrato em curso; a tentativa seguinte aborta já com `disabled` e nenhuma avaliação roda', async () => {
    expect(directorMount({ enabled: true }, { gov: true, activity: true })).toBe('full');
    expect(directorMount({ enabled: false }, { gov: true, activity: true })).toBe('contract_only');
    expect(directorMount({ enabled: true }, { gov: false, activity: true })).toBe('contract_only');
    expect(directorMount({ enabled: true }, { gov: true, activity: false })).toBe('none');
    await fund('r1');
    const k = await arm();
    ripen();
    await attackCycle();
    const act = (await attackAct(k.conspiracyId))[0]!;
    const exec = (act.option.params as { executor_id: string }).executor_id;
    const [wait] = await legsOf(act.id, 1);
    expect(wait!.status).toBe('en_route');
    // Uma avaliação do diretor já na fila (um fato novo e o tick anterior ao desligamento).
    await govBill(w);
    await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
    const queued = await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind IN ('pol_select', 'pol_eval') AND status = 'pending'`);
    expect(queued).toBeGreaterThan(0);
    // O operador desliga o diretor e reinicia: o runtime monta o worker como `contract_only` (a configuração
    // desligada) e a agressão lê LW_DIR_ENABLED=false.
    w.svc.worker.setPolitics({ cfg: { ...w.cfg, enabled: false }, gov: GOV, rel: REL, choose: (o) => w.choose(o), realNow: () => new Date(w.real.t) });
    w.agr.contractEnabled = false;
    try {
      // O próximo sinal do executor: a perna para, nada dispara.
      await ingest(exec, wait!.id, 'materialized', { x: GOV_POS.x + 2, y: GOV_POS.y, z: 30 });
      expect((await legsOf(act.id, 1)).map((t) => t.status)).toEqual(['cancelled', 'cancelled']);
      // Sem esperar o dia virtual da tentativa 2: aborta já.
      await w.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE kind = 'pol_strike' AND status = 'pending'`);
      await w.svc.worker.drain();
      expect(await statusOf(k.conspiracyId)).toEqual({ status: 'aborted', ended_reason: 'disabled' });
      const aborted = (await w.pool.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`, [k.conspiracyId])).rows;
      expect(aborted).toEqual([
        { detail: { reason: 'disabled', act_id: act.id, tries: 1, cancelled: 0, dir_enabled: false, attack_enabled: true, agr_enabled: true, bridge_confront: true } },
      ]);
      // pol_select e pol_eval não rodam com o diretor desligado.
      expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind IN ('pol_select', 'pol_eval') AND status = 'pending'`)).toBe(queued);
    } finally {
      w.svc.worker.setPolitics({ cfg: w.cfg, gov: GOV, rel: REL, choose: (o) => w.choose(o), realNow: () => new Date(w.real.t) });
      w.agr.contractEnabled = true;
      await w.pool.query(`UPDATE activity_jobs SET status = 'skipped', finished_at = now() WHERE kind IN ('pol_select', 'pol_eval') AND status = 'pending'`);
    }
  });

  it('R5 e R3 (revisão delta): o gancho para as pernas com LW_AGR_ENABLED=false e sem a capacidade confront; o agr_eval do contrato com a chave desligada dá `contract_disabled`, e a cena que não abre faz o executor desistir', async () => {
    // Os dias virtuais dos cenários anteriores esfriaram a raiva do mandante: o rancor de volta.
    for (const h of [leader, member]) await setPair(w.pool, h.citizen_id, w.governor, -30, w.vt, 95);
    await fund('r5');
    const k = await arm();
    ripen();
    await attackCycle();
    const act = (await attackAct(k.conspiracyId))[0]!;
    const exec = (act.option.params as { executor_id: string }).executor_id;
    const trig = (n: number) =>
      count(w.pool, `SELECT count(*) AS n FROM aggression_triggers WHERE npc_citizen_id = $1 AND event_id = $2`, [exec, `dir:${act.id}:strike:${n}`]);
    const stopped = [
      ['cancelled', 'contract_ended'],
      ['cancelled', 'predecessor_failed'],
    ];
    // Tentativa 1, com LW_AGR_ENABLED=false: o próximo sinal do executor cancela as pernas.
    const [wait1] = await legsOf(act.id, 1);
    w.agr.enabled = false;
    try {
      await ingest(exec, wait1!.id, 'materialized', { x: GOV_POS.x + 2, y: GOV_POS.y, z: 30 });
    } finally {
      w.agr.enabled = true;
    }
    expect((await legsOf(act.id, 1)).map((t) => [t.status, t.failure_reason])).toEqual(stopped);
    expect(await trig(1)).toBe(0);
    // Tentativa 2, sem a capacidade confront na ponte: o mesmo.
    await nextDay();
    const [wait2] = await legsOf(act.id, 2);
    expect(wait2!.status).toBe('en_route');
    w.agr.bridgeConfront = false;
    try {
      await ingest(exec, wait2!.id, 'materialized', { x: GOV_POS.x + 2, y: GOV_POS.y, z: 30 });
    } finally {
      w.agr.bridgeConfront = true;
    }
    expect((await legsOf(act.id, 2)).map((t) => [t.status, t.failure_reason])).toEqual(stopped);
    expect(await trig(2)).toBe(0);
    // Tentativa 3: o executor chega ao fim da aproximação (gatilho registrado) e a chave cai antes do
    // agr_eval: `contract_disabled`, a cena não abre, e ele desiste (R3), sem ficar parado a 3 m até o prazo.
    await nextDay();
    const [wait3, approach3] = await legsOf(act.id, 3);
    await result(wait3!.id, 'npc.materialize');
    await result(wait3!.id, 'npc.drive_to');
    expect((await legsOf(act.id, 3)).map((t) => t.status)).toEqual(['completed', 'en_route']);
    const dest = (await cmdOf(approach3!.id, 'npc.drive_to'))!.payload.destination as { x: number; y: number; z: number };
    await ingest(exec, approach3!.id, 'arrived', { x: dest.x + WALK_ARRIVE_RADIUS_M, y: dest.y, z: dest.z });
    expect(await trig(3)).toBe(1);
    w.agr.contractEnabled = false;
    try {
      await w.svc.worker.drain();
    } finally {
      w.agr.contractEnabled = true;
    }
    const ev = (await w.pool.query<{ action: string; blocked_reason: string; caused_by: string }>(
      `SELECT action, blocked_reason, caused_by FROM aggression_evaluations WHERE npc_citizen_id = $1 ORDER BY seq DESC LIMIT 1`,
      [exec],
    )).rows[0]!;
    expect(ev).toEqual({ action: 'blocked', blocked_reason: 'contract_disabled', caused_by: `dir:${act.id}` });
    expect(await count(w.pool, `SELECT count(*) AS n FROM aggression_scenes WHERE caused_by = $1`, [`dir:${act.id}`])).toBe(0);
    expect((await legsOf(act.id, 3)).map((t) => [t.status, t.failure_reason])).toEqual([
      ['completed', null],
      ['cancelled', 'contract_ended'],
    ]);
    expect(await cmdOf(approach3!.id, 'npc.dematerialize')).not.toBeNull();
    const gaveUp = (await w.pool.query<{ detail: Record<string, unknown>; caused_by: string }>(
      `SELECT detail, caused_by FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'strike' AND detail ? 'abandoned'`,
      [k.conspiracyId],
    )).rows;
    expect(gaveUp).toEqual([{ detail: { n: 3, blocked_reason: 'contract_disabled', abandoned: true }, caused_by: `dir:${act.id}:strike:3` }]);
    // O fechamento no dia seguinte: `expired`, três tentativas feitas (R6), nada a cancelar.
    await nextDay();
    expect(await statusOf(k.conspiracyId)).toEqual({ status: 'aborted', ended_reason: 'expired' });
    const aborted = (await w.pool.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`, [k.conspiracyId])).rows;
    expect(aborted).toEqual([{ detail: { reason: 'expired', act_id: act.id, tries: 3, cancelled: 0 } }]);
  });

});
