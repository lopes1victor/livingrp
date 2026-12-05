// Diretor político, DIR-01 (ADR 0015 §15): gatilhos (só SQL), seleção, H e Y, escada até o N2, as
// ações POL_POSITION, POL_LOBBY (entre NPCs e ao governador), POL_COLLECT e POL_TIP, tetos, Validator
// com as opções oferecidas e métricas. DIR-T01..06, T08, T11..14, T16 e T18 (adaptado: sem a
// conspiração da DIR-04, o aliado avisa do lobby hostil que recebeu).
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadActivityConfig } from '../src/activity/config.js';
import { validatePlan } from '../src/activity/plan.js';
import { ActivityWorker } from '../src/activity/worker.js';
import { createPool, withTransaction, type Pool } from '../src/db.js';
import {
  bindPlayerGovernor,
  briefingTopics,
  governorNow,
  govOptions,
  openBill,
  proposeBill,
  seedGovernment,
  setBillPosition,
  type GovOptions,
} from '../src/domain/government/index.js';
import { DEFAULT_DIR_CONFIG, enqueueDirector, ensureDirectorCitizen, ensureDirectorPhones, type DirectorConfig } from '../src/domain/politics/index.js';
import type { DirOption } from '../src/domain/politics/options.js';
import { chooseByRules, motive, stepCampaign, type CampaignState } from '../src/domain/politics/rules.js';
import { loadTriggerFacts, participationOf, politicalHolders, selectCandidates, TRIGGER_COLUMNS, type TriggerRow } from '../src/domain/politics/select.js';
import { DIRECTOR_CITIZEN_ID } from '../src/domain/politics/store.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { createCommitment } from '../src/domain/relations/commitments.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { lockCitizens, writeEntry } from '../src/domain/relations/repository.js';
import { knownReputation } from '../src/domain/relations/reputation.js';
import { collectMetrics } from '../src/http/admin/metrics.js';
import { runMigrations } from '../src/migrate.js';
import { holdCitizen } from './helpers/custody.js';
import { BASE_DATABASE_URL, createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HOUR = 3_600_000;
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-05T10:00:00.000Z');
const GOV: GovOptions = govOptions();
const REL = DEFAULT_REL_CONFIG;
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const GOV_QBX = 'QBXDIR01';
const GOV_PHONE = '5557650001';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
// Corte de imposto do governador: o Popular perde no imposto e na receita das pastas (I = −812, P = −1000,
// D = −868); a Renova perde a receita das áreas (D = −552); o Mercado ganha (D = +483). Com o I escalado
// (revisão do PR 120), um aumento grande de imposto deixaria o Popular a favor com D = 1000, à frente de
// qualquer hostil: por isso o mundo A corta.
const TAX_BILL = [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 200 }];
const HEALTH_SHARES = [{ kind: 'set_budget_shares', shares_bps: { security: 1500, health: 3500, education: 3000, infrastructure: 2000 } }];

interface World {
  db: TestDatabase;
  pool: Pool;
  governor: string | null;
  vt: Date;
  tick: bigint;
  worker: ActivityWorker;
  cfg: DirectorConfig;
  /** Ordem de preferência dos atos no desempate (ver `prefer`); sem ela, o escolhedor de produção. */
  prefer?: string[];
}

/**
 * Escolhedor dos cenários: a população (e com ela o hash dos ids que desempata `chooseByRules`) muda
 * a cada banco novo, então o cenário diz qual ato quer ver quando há mais de um no maior nível. A
 * chave é o tipo, com o canal do lobby (`POL_LOBBY:npc`, `POL_LOBBY:pol_lobby`).
 */
function prefer(order: readonly string[]) {
  const key = (o: DirOption) => (o.params.channel ? `${o.kind}:${String(o.params.channel)}` : o.kind);
  return (options: readonly DirOption[]): DirOption | null => {
    const top = Math.max(...options.map((o) => o.level));
    const best = options.filter((o) => o.level === top);
    for (const k of order) {
      const hit = best.find((o) => key(o) === k);
      if (hit) return hit;
    }
    return chooseByRules(best);
  };
}

/** Temperamento fixo dos titulares (override em traits), o mesmo em todo banco novo. */
const HOLDER_TEMPER = { temper: 60, grudge: 50, loyalty: 30, warmth: 30, trust_baseline: 50 };

function newWorker(w: Pick<World, 'pool' | 'cfg' | 'prefer'> & { vt: Date }, n = 0): ActivityWorker {
  return new ActivityWorker(
    {
      pool: w.pool,
      clock: { now: () => w.vt },
      cfg: { ...loadActivityConfig({}), workers: { A: 0, B: 0, C: 0 } },
      logger: SILENT,
      politics: { cfg: w.cfg, gov: GOV, rel: REL, ...(w.prefer ? { choose: prefer(w.prefer) } : {}) },
    },
    n,
  );
}

async function makeWorld(name: string, opts: { player?: boolean; cfg?: Partial<DirectorConfig>; prefer?: string[] } = {}): Promise<World> {
  const db = await createTestDatabase(name);
  const pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV);
  await pool.query(
    `UPDATE citizens SET traits = coalesce(traits, '{}'::jsonb) || jsonb_build_object('temperament', $1::jsonb)
      WHERE id IN (SELECT holder_citizen_id FROM mandates WHERE status = 'active' AND holder_citizen_id IS NOT NULL)`,
    [JSON.stringify({ v: REL.rules.temperamentVersion, ...HOLDER_TEMPER })],
  );
  let governor: string | null = null;
  if (opts.player !== false) {
    await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOV_QBX, eventId: randomUUID(), virtualTime: SEED_VT }));
    governor = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
    // Online e com celular (o mesmo contato da assessoria).
    await pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'player.loaded', $2, now(), $3, 'test:dir')`, [
      randomUUID(),
      JSON.stringify({ citizenid: GOV_QBX, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 }),
      PLAY_VT,
    ]);
  }
  await ensureDirectorCitizen(pool);
  await ensureDirectorPhones(pool);
  const cfg: DirectorConfig = { ...DEFAULT_DIR_CONFIG, enabled: true, ...opts.cfg };
  const w = { db, pool, governor, vt: PLAY_VT, tick: 1n, cfg, ...(opts.prefer ? { prefer: opts.prefer } : {}) } as World;
  w.worker = newWorker(w);
  return w;
}

const TIMEOUTS = { lockMs: 200, statementMs: 2000 };

const dbUrl = (name: string) => {
  const u = new URL(BASE_DATABASE_URL);
  u.pathname = `/${name}`;
  return u.toString();
};

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: dbUrl('postgres') });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/**
 * Bancos novos idênticos ao `base` (CREATE DATABASE ... TEMPLATE): a mesma população, os mesmos ids
 * e a mesma semente. O pool do base é encerrado (o template não pode ter conexão aberta).
 */
async function clones(base: World, n: number): Promise<World[]> {
  await base.pool.end();
  const out: World[] = [];
  for (let i = 0; i < n; i++) {
    const name = `lw_test_dir_clone_${randomBytes(4).toString('hex')}`;
    for (let attempt = 0; ; attempt++) {
      try {
        await admin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${base.db.name}`));
        break;
      } catch (err) {
        // Conexões do pool recém-encerrado ainda saindo: espera um pouco e tenta de novo.
        if ((err as { code?: string }).code !== '55006' || attempt >= 50) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const pool = createPool(dbUrl(name), 5);
    const db: TestDatabase = {
      name,
      url: dbUrl(name),
      pool,
      drop: async () => {
        await pool.end();
        await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
      },
    };
    // Os clones usam o escolhedor de produção (o desempate pelo hash é o que o T01 confere).
    const { prefer: _ignored, ...rest } = base;
    const w = { ...rest, db, pool } as World;
    w.worker = newWorker(w);
    out.push(w);
  }
  return out;
}

async function tick(w: World) {
  return withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
}

/** Um tick médio do diretor (só SQL) e o worker até esvaziar. */
async function cycle(w: World): Promise<void> {
  await tick(w);
  await w.worker.drain();
}

async function propose(w: World, effects: unknown, title: string): Promise<{ id: string; number: number }> {
  const r = await withTransaction(w.pool, (c) => proposeBill(c, GOV, { citizenId: w.governor!, title, effects, at: w.vt, causedBy: `event:${randomUUID()}` }));
  if (!r.ok) throw new Error(`proposta recusada: ${r.reason}`);
  return { id: r.bill_id, number: r.number };
}

async function deputyBill(w: World, party: string, effects: unknown, title: string): Promise<{ id: string; number: number }> {
  const author = (
    await w.pool.query<{ id: string }>(`SELECT id FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active' AND party_code = $1 ORDER BY office_code LIMIT 1`, [party])
  ).rows[0]!;
  return withTransaction(w.pool, (c) => openBill(c, GOV, { authorRef: `mandate:${author.id}`, title, effects: effects as never, at: w.vt, causedBy: `event:${randomUUID()}` }));
}

async function offices(pool: Pool): Promise<Map<string, string>> {
  const { rows } = await pool.query<{ h: string; o: string }>(`SELECT holder_citizen_id AS h, office_code AS o FROM mandates WHERE status = 'active' AND holder_citizen_id IS NOT NULL`);
  return new Map(rows.map((r) => [r.h, r.o]));
}

/** O que dois bancos com a mesma semente precisam ter igual (cidadão pelo cargo; sem uuids aleatórios). */
async function snapshot(pool: Pool) {
  const off = await offices(pool);
  const sel = (await pool.query<{ trigger_seq: string; candidates: { citizen_id: string; stake: number; D: number }[]; skipped: unknown }>('SELECT trigger_seq, candidates, skipped FROM political_selections ORDER BY trigger_seq')).rows;
  const ev = (
    await pool.query<{ citizen_id: string; result: string; roll_milli: number | null; net: number; h: number; y: number; level: number; options: { id: string; kind: string }[]; blocked_reason: string | null }>(
      'SELECT citizen_id, result, roll_milli, net, h, y, level, options, blocked_reason FROM political_evaluations ORDER BY seq',
    )
  ).rows;
  const acts = (await pool.query<{ actor_citizen_id: string; kind: string; option: { id: string }; text: string; stance: string }>('SELECT actor_citizen_id, kind, option, text, stance FROM political_acts ORDER BY virtual_time, evaluation_seq')).rows;
  return {
    selections: sel.map((s) => ({ seq: s.trigger_seq, candidates: s.candidates.map((c) => [off.get(c.citizen_id), c.stake, c.D]), skipped: s.skipped })),
    evaluations: ev.map((e) => ({ who: off.get(e.citizen_id), result: e.result, roll: e.roll_milli, net: e.net, h: e.h, y: e.y, level: e.level, blocked: e.blocked_reason, options: e.options.map((o) => [o.kind, o.id]) })),
    acts: acts.map((a) => ({ who: off.get(a.actor_citizen_id), kind: a.kind, option: a.option.id, text: a.text, stance: a.stance })),
  };
}

/** Fixa trust e affection do par observador → ator em `pts` pontos, zerando raiva e rancor. */
async function setRelation(pool: Pool, observer: string, actor: string, pts: number, at: Date, key: string): Promise<void> {
  await withTransaction(pool, async (c) => {
    await lockCitizens(c, [observer]);
    await writeEntry(c, REL, {
      subject: observer,
      object: actor,
      kind: 'thanks',
      source: 'speech',
      idempotencyKey: `test:rel:${key}`,
      causedBy: `msg:test:${key}`,
      at,
      delta: (cur) => ({ affection: pts * 1000 - cur.affection, trust: pts * 1000 - cur.trust, anger: -cur.anger, grudge: -cur.grudge }),
    });
  });
}

/** Mágoa e raiva fortes do observador com o ator (tom bitter/furious), para o lado hostil sair de qualquer sorteio de população. */
async function setGrudge(pool: Pool, observer: string, actor: string, at: Date, key: string): Promise<void> {
  await withTransaction(pool, async (c) => {
    await lockCitizens(c, [observer]);
    await writeEntry(c, REL, {
      subject: observer,
      object: actor,
      kind: 'thanks',
      source: 'speech',
      idempotencyKey: `test:grudge:${key}`,
      causedBy: `msg:test:${key}`,
      at,
      delta: (cur) => ({ affection: -60_000 - cur.affection, trust: -10_000 - cur.trust, anger: 95_000 - cur.anger, grudge: 95_000 - cur.grudge }),
    });
  });
}

async function triggerRow(pool: Pool, sourceKey: string): Promise<TriggerRow> {
  return (await pool.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM political_triggers WHERE source_key = $1`, [sourceKey])).rows[0]!;
}

const count = async (pool: Pool, sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

// ---------------------------------------------------------------------------------------------
// Conta pura
// ---------------------------------------------------------------------------------------------

describe('regra (pura)', () => {
  const cfg = { stepDwellH: 24, hysteresis: 100 };

  /** Uma avaliação por hora virtual por `hours` horas, com Nh fixo; devolve as trocas de nível e os sorteios pedidos. */
  function ladder(net: number, hours: number, roll: (k: number) => number, maxLevel?: number) {
    const t0 = new Date('2027-02-01T00:00:00Z');
    const draws: number[] = [];
    let state: CampaignState | null = null;
    const levels: { level: number; at: Date }[] = [];
    for (let h = 0; h <= hours; h++) {
      const at = plus(t0, h * HOUR);
      const r = stepCampaign(state, net, at, cfg, (k) => {
        draws.push(k);
        return roll(k);
      }, maxLevel);
      if (r.state && (!state || r.state.level !== state.level)) levels.push({ level: r.state.level, at });
      state = r.state;
    }
    return { levels, draws, state: state! };
  }

  it('DIR-T04: Nh = 900 a cada hora por 3 dias: nunca pula de nível, 24 h ou mais em cada; o sorteio do N3 é feito uma vez e reusado', () => {
    // Com o teto da DIR-01 (N2): para no N2.
    const capped = ladder(900, 72, () => 0, 2);
    expect(capped.levels.map((l) => l.level)).toEqual([1, 2]);
    expect(capped.levels[1]!.at.getTime() - capped.levels[0]!.at.getTime()).toBeGreaterThanOrEqual(24 * HOUR);
    expect(capped.state.level).toBe(2);
    // O teto da DIR-04 (o padrão): N1 → N2 → N3 → N4, um de cada vez; nunca o N5 (DIR-05).
    const full = ladder(900, 120, () => 0);
    expect(full.levels.map((l) => l.level)).toEqual([1, 2, 3, 4]);
    for (let i = 1; i < full.levels.length; i++) expect(full.levels[i]!.at.getTime() - full.levels[i - 1]!.at.getTime()).toBeGreaterThanOrEqual(24 * HOUR);
    // Sorteio do N3 que falha (999 ≥ chance de 600): pedido uma vez só e guardado; as outras 24 avaliações reusam.
    const failed = ladder(900, 72, (k) => (k === 3 ? 999 : 0), 3);
    expect(failed.levels.map((l) => l.level)).toEqual([1, 2]);
    expect(failed.draws).toEqual([1, 2, 3]);
    expect(failed.state.rolls).toEqual({ '1': 0, '2': 0, '3': 999 });
  });

  it('DIR-T05: o governador retira a posição (G = 0): K e H caem e a campanha desce um nível por avaliação', () => {
    const base = { D: -800, R: 0, grudge: 'none' as const, anger: 'calm' as const, temper: 50, warmth: 50, loyalty: 50, same: 0 as const, rec: 0 as const };
    const hot = motive({ ...base, G: 1 });
    const cold = motive({ ...base, G: 0 });
    expect(hot.K).toBe(800);
    expect(cold.K).toBe(0);
    expect(cold.H).toBeLessThan(hot.H);
    const at = new Date('2027-02-01T00:00:00Z');
    const n2: CampaignState = { level: 2, level_since: plus(at, -48 * HOUR), low_since: null, rolls: { '1': 0, '2': 0 } };
    const r = stepCampaign(n2, cold.Nh, at, cfg, () => 0);
    expect(r.step).toBe('down');
    expect(r.state!.level).toBe(1);
    const r2 = stepCampaign(r.state, cold.Nh, plus(at, HOUR), cfg, () => 0);
    expect(r2.state!.level).toBe(0);
  });

  it('DIR-T08: plano com POL_LOBBY sem opções oferecidas, fora da lista, com o kind errado ou duas POL_*: R19', () => {
    const id = randomUUID();
    expect(validatePlan([{ kind: 'POL_LOBBY', option_id: id }])).toEqual({ outcome: 'decline', reasons: ['R19_OPTION_NOT_OFFERED'], intents: [] });
    expect(validatePlan([{ kind: 'POL_LOBBY', option_id: id }], [{ id: randomUUID(), kind: 'POL_LOBBY' }]).reasons).toEqual(['R19_OPTION_NOT_OFFERED']);
    expect(validatePlan([{ kind: 'POL_ORDER_ATTACK', option_id: id }], [{ id, kind: 'POL_LOBBY' }]).reasons).toEqual(['R19_OPTION_NOT_OFFERED']);
    const two = randomUUID();
    expect(
      validatePlan(
        [
          { kind: 'POL_LOBBY', option_id: id },
          { kind: 'POL_POSITION', option_id: two },
        ],
        [
          { id, kind: 'POL_LOBBY' },
          { id: two, kind: 'POL_POSITION' },
        ],
      ).reasons,
    ).toEqual(['R19_OPTION_NOT_OFFERED']);
    expect(validatePlan([{ kind: 'POL_LOBBY', option_id: id }], [{ id, kind: 'POL_LOBBY' }]).outcome).toBe('accept');
    // O plano comum da camada B não muda.
    expect(validatePlan([{ kind: 'SEEK_JOB' }]).outcome).toBe('accept');
    expect(validatePlan([{ kind: 'NOOP' }]).outcome).toBe('reply_only');
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo A: governador jogador, corte de imposto que o popular odeia
// ---------------------------------------------------------------------------------------------

describe('mundo A: imposto de renda menor (governador jogador)', () => {
  let a: World;
  const twins: World[] = [];
  let bill: { id: string; number: number };

  beforeAll(async () => {
    // O SMS ao governador primeiro (sai uma vez por projeto); depois, a posição pública.
    a = await makeWorld('dir_a', { cfg: { msgIntervalS: 0 }, prefer: ['POL_LOBBY:pol_lobby', 'POL_POSITION', 'POL_LOBBY:npc'] });
  });

  afterAll(async () => {
    await a?.db.drop();
    for (const t of twins) await t.db.drop();
  });

  it('DIR-T03: o tick só grava gatilhos e um pol_select; idempotente; com trava ocupada falha rápido pelo lock_timeout', async () => {
    bill = await propose(a, TAX_BILL, 'Imposto de renda menor');
    const first = await tick(a);
    expect(first.bill_event).toBe(1);
    expect(Object.values(first).reduce((s, n) => s + n, 0)).toBe(1);
    expect(await count(a.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_select' AND status = 'pending' AND citizen_id = $1`, [DIRECTOR_CITIZEN_ID])).toBe(1);
    // Nada de seleção nem avaliação no tick.
    expect(await count(a.pool, 'SELECT count(*) AS n FROM political_selections')).toBe(0);
    expect(await count(a.pool, 'SELECT count(*) AS n FROM political_evaluations')).toBe(0);
    const again = await tick(a);
    expect(Object.values(again).reduce((s, n) => s + n, 0)).toBe(0);
    expect(await count(a.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_select'`)).toBe(1);

    // Trava ocupada: o tick desiste em ~200 ms (lock_timeout), sem segurar o mundo.
    const holder = await a.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE political_triggers IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      await expect(tick(a)).rejects.toMatchObject({ code: '55P03' });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('DIR-T02: no máximo 5 candidatos, por participação; o governador nunca; custódia e cooldown ficam de fora', async () => {
    const t = await triggerRow(a.pool, (await a.pool.query<{ k: string }>(`SELECT source_key AS k FROM political_triggers ORDER BY seq LIMIT 1`)).rows[0]!.k);
    const deps = { cfg: a.cfg, gov: GOV, rel: REL };
    const sel = await withTransaction(a.pool, async (c) => selectCandidates(c, deps, await loadTriggerFacts(c, t, a.vt), a.vt));
    expect(sel.candidates.length).toBe(5);
    expect(sel.skipped.cut).toBeGreaterThan(0); // mais de 5 passaram do corte
    const stakes = sel.candidates.map((c) => c.stake);
    expect([...stakes].sort((x, y) => y - x)).toEqual(stakes);
    expect(sel.candidates.map((c) => c.citizen_id)).not.toContain(a.governor);
    for (const c of sel.candidates) expect(c.stake).toBeGreaterThanOrEqual(a.cfg.minStake);
  });

  it('DIR-T01 (parte 1) e DIR-T06: seleção e avaliação pelo worker; 3 hostis no dia, o resto blocked_limit; um registro por avaliação', async () => {
    await a.worker.drain();
    const sel = (await a.pool.query<{ candidates: unknown[] }>('SELECT candidates FROM political_selections')).rows;
    expect(sel).toHaveLength(1);
    expect(sel[0]!.candidates).toHaveLength(5);
    const ev = (await a.pool.query<{ result: string; blocked_reason: string | null; level: number; h: number; y: number }>('SELECT result, blocked_reason, level, h, y FROM political_evaluations ORDER BY seq')).rows;
    expect(ev).toHaveLength(5);
    expect(ev.filter((e) => e.result === 'act')).toHaveLength(3);
    // O teto de 3 hostis no dia segura o resto: quem ainda tinha ato hostil fica em blocked_limit; quem
    // (pela população sorteada) não tinha opção nenhuma fica em noop. Nenhum outro ato sai.
    const rest = ev.filter((e) => e.result !== 'act');
    expect(rest.filter((e) => e.result === 'blocked_limit').length).toBeGreaterThan(0);
    for (const e of rest) expect(e.result === 'noop' || (e.result === 'blocked_limit' && e.blocked_reason === 'hostile_per_day'), `${e.result}:${e.blocked_reason}`).toBe(true);
    for (const e of ev) {
      expect(e.level).toBe(1); // campanha aberta no N1 (Nh ≥ 150)
      expect(e.h).toBeGreaterThan(e.y);
    }
    const acts = (await a.pool.query<{ kind: string; stance: string; tier: string; text: string; chosen_by: string }>('SELECT kind, stance, tier, text, chosen_by FROM political_acts')).rows;
    expect(acts).toHaveLength(3);
    for (const x of acts) {
      expect(x).toMatchObject({ stance: 'hostile', tier: 'low', chosen_by: 'rules' });
      expect(x.text.length).toBeLessThanOrEqual(280);
      expect(x.text).toContain(`PL ${bill.number}`);
    }
    expect(await count(a.pool, `SELECT count(*) AS n FROM political_campaigns WHERE status = 'open' AND level = 1`)).toBe(5);
    // A decisão de cada avaliação com ato fica em agent_decisions (canal plan, regras, sem solicitante).
    expect(await count(a.pool, `SELECT count(*) AS n FROM agent_decisions WHERE channel = 'plan' AND parser = 'rules' AND requester_citizen_id IS NULL AND outcome = 'accept'`)).toBe(3);
    // Reprocesso: o mesmo pol_eval de novo não grava nada.
    const actor = (await a.pool.query<{ c: string }>('SELECT actor_citizen_id AS c FROM political_acts LIMIT 1')).rows[0]!.c;
    await a.pool.query(`INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'pol_eval', $3, 'dir:trigger:1')`, [`dir:${actor}:again`, actor, a.vt]);
    await a.worker.drain();
    expect(await count(a.pool, 'SELECT count(*) AS n FROM political_evaluations')).toBe(5);
    expect(await count(a.pool, 'SELECT count(*) AS n FROM political_acts')).toBe(3);
  });

  it('POL_POSITION vira memória pública dos outros titulares; POL_LOBBY ao governador sai por SMS uma vez por projeto', async () => {
    const pos = (await a.pool.query<{ id: string; actor_citizen_id: string; text: string }>(`SELECT id, actor_citizen_id, text FROM political_acts WHERE kind = 'POL_POSITION' ORDER BY virtual_time LIMIT 1`)).rows[0];
    expect(pos).toBeDefined();
    const holders = await withTransaction(a.pool, (c) => politicalHolders(c));
    const mem = (await a.pool.query<{ citizen_id: string; source: string; subject_ref: string; content: string }>(`SELECT citizen_id, source, subject_ref, content FROM memories WHERE caused_by = $1`, [`dir:${pos!.id}`])).rows;
    expect(mem).toHaveLength(holders.length - 1);
    expect(mem.map((m) => m.citizen_id)).not.toContain(pos!.actor_citizen_id);
    for (const m of mem) expect(m).toMatchObject({ source: `public:dir:${pos!.id}`, subject_ref: `citizen:${pos!.actor_citizen_id}`, content: pos!.text });

    const sms = (await a.pool.query<{ payload: { to_number: string; from_number: string; text: string }; caused_by: string; idempotency_key: string }>(`SELECT payload, caused_by, idempotency_key FROM bridge_commands WHERE type = 'phone.send_message'`)).rows;
    expect(sms).toHaveLength(1);
    expect(sms[0]!.payload.to_number).toBe(GOV_PHONE);
    expect(sms[0]!.payload.from_number).toMatch(/^5550100\d{3}$/);
    expect(sms[0]!.payload.text).toMatch(/^Governador, aqui é /);
    expect(sms[0]!.idempotency_key).toBe(`${sms[0]!.caused_by}:sms`);
    expect(await count(a.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'pol_lobby' AND subject_key = $1`, [`bill:${bill.id}`])).toBe(1);
  });

  it('DIR-T02 (cooldown e custódia): quem agiu ou está preso fica fora da próxima seleção', async () => {
    const actors = (await a.pool.query<{ c: string }>('SELECT actor_citizen_id AS c FROM political_acts')).rows.map((r) => r.c);
    const t = await triggerRow(a.pool, (await a.pool.query<{ k: string }>(`SELECT source_key AS k FROM political_triggers ORDER BY seq LIMIT 1`)).rows[0]!.k);
    const deps = { cfg: a.cfg, gov: GOV, rel: REL };
    const at = plus(a.vt, HOUR);
    const sel = await withTransaction(a.pool, async (c) => selectCandidates(c, deps, await loadTriggerFacts(c, t, at), at));
    expect(sel.skipped.cooldown).toBe(actors.length);
    for (const id of actors) expect(sel.candidates.map((c) => c.citizen_id)).not.toContain(id);
    // O primeiro dos que sobraram sob custódia: sai também.
    const first = sel.candidates[0]!.citizen_id;
    const release = await withTransaction(a.pool, (c) => holdCitizen(c, first, 'booking', at));
    const held = await withTransaction(a.pool, async (c) => selectCandidates(c, deps, await loadTriggerFacts(c, t, at), at));
    expect(held.candidates.map((c) => c.citizen_id)).not.toContain(first);
    expect(held.skipped.custody).toBe(1);
    await withTransaction(a.pool, () => release());
  });

  it('DIR-T01 (parte 2): dois bancos novos com o mesmo estado e a mesma semente dão os mesmos candidatos, sorteios, opções e atos', async () => {
    const base = await makeWorld('dir_t01', { cfg: { msgIntervalS: 0 } });
    await propose(base, TAX_BILL, 'Imposto de renda menor');
    await tick(base);
    const [x, y] = await clones(base, 2);
    twins.push(x!, y!);
    // O pool do base já foi encerrado por clones().
    await admin((c) => c.query(`DROP DATABASE IF EXISTS ${base.db.name} WITH (FORCE)`));
    await x!.worker.drain();
    await y!.worker.drain();
    const one = await snapshot(x!.pool);
    const two = await snapshot(y!.pool);
    expect(one.acts.length).toBeGreaterThan(0);
    expect(two).toEqual(one);
    expect(one.evaluations.every((e) => e.roll !== null)).toBe(true);
    // Os ids derivados também batem (opção, ato, evento sintético e campanha).
    const ids = async (p: Pool) =>
      (await p.query<{ k: string }>(`SELECT string_agg(id::text || caused_by, ',' ORDER BY id) AS k FROM political_acts`)).rows[0]!.k +
      (await p.query<{ k: string }>(`SELECT string_agg(id::text, ',' ORDER BY id) AS k FROM political_campaigns`)).rows[0]!.k;
    expect(await ids(y!.pool)).toBe(await ids(x!.pool));
  });

  it('DIR-T11: sem interesses, I = 0 e D só pelo partido (|D| ≤ 300)', async () => {
    const t = await triggerRow(a.pool, (await a.pool.query<{ k: string }>(`SELECT source_key AS k FROM political_triggers ORDER BY seq LIMIT 1`)).rows[0]!.k);
    const deps = { cfg: a.cfg, gov: GOV, rel: REL };
    const out = await withTransaction(a.pool, async (c) => {
      const facts = await loadTriggerFacts(c, t, a.vt);
      const gov = await governorNow(c);
      const res = [];
      for (const h of await politicalHolders(c)) res.push(await participationOf(c, deps, facts, h, gov, a.vt, []));
      return res;
    });
    for (const p of out) {
      expect(p.I).toBe(0);
      expect(Math.abs(p.D)).toBeLessThanOrEqual(300);
    }
    // Com o partido contra (mercado: P = −1000), D = −300 e a participação passa do mínimo.
    expect(out.some((p) => p.D === -300 && p.stake >= a.cfg.minStake)).toBe(true);
  });

  it('DIR-T16: compromisso appoint do governador vencendo em 20 h: POL_COLLECT manda um SMS (commitment:<id>), uma vez só', async () => {
    // Um deputado que ainda não agiu (sem cooldown) é o credor.
    const creditor = (
      await a.pool.query<{ h: string }>(
        `SELECT m.holder_citizen_id AS h FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
          WHERE m.office_code LIKE 'state.deputy.%' AND m.status = 'active' AND c.phone_number IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM political_acts p WHERE p.actor_citizen_id = m.holder_citizen_id)
          ORDER BY m.office_code LIMIT 1`,
      )
    ).rows[0]!.h;
    a.vt = plus(a.vt, HOUR);
    const id = await withTransaction(a.pool, (c) =>
      createCommitment(c, REL, {
        creditor,
        debtor: a.governor!,
        object: { kind: 'appoint', office: 'secretário de Saúde' },
        stored: { kind: 'appoint', office: 'secretário de Saúde', office_code: 'state.secretary.health', appointee_ref: `citizen:${creditor}` },
        deadline: plus(a.vt, 20 * HOUR),
        idempotencyKey: 'test:dir:appoint',
        causedBy: 'msg:test:dir-appoint',
        at: a.vt,
        debtorLabel: 'Governador',
        eventId: `test-${randomUUID()}`,
      }),
    );
    await cycle(a);
    const act = (await a.pool.query<{ id: string; stance: string; text: string }>(`SELECT id, stance, text FROM political_acts WHERE kind = 'POL_COLLECT'`)).rows;
    expect(act).toHaveLength(1);
    expect(act[0]!.stance).toBe('neutral');
    expect(act[0]!.text).toContain('a nomeação para secretário de Saúde');
    expect(act[0]!.text).toContain('está chegando');
    const msg = (await a.pool.query<{ caused_by: string }>(`SELECT caused_by FROM npc_proactive_messages WHERE channel = 'pol_collect' AND subject_key = $1`, [`commitment:${id}`])).rows;
    expect(msg).toEqual([{ caused_by: `dir:${act[0]!.id}` }]);
    expect(await count(a.pool, `SELECT count(*) AS n FROM bridge_commands WHERE caused_by = $1`, [`dir:${act[0]!.id}`])).toBe(1);
    // De novo: o mesmo compromisso não vira outro aviso.
    a.vt = plus(a.vt, 13 * HOUR);
    await cycle(a);
    expect(await count(a.pool, `SELECT count(*) AS n FROM political_acts WHERE kind = 'POL_COLLECT'`)).toBe(1);
    expect(await count(a.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'pol_collect'`)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo B: projeto de deputado que o governador rejeita (lobby entre NPCs, aviso do aliado)
// ---------------------------------------------------------------------------------------------

describe('mundo B: "Mais saúde e educação", de deputado, com o governador contra', () => {
  let b: World;
  let lobby: { id: string; actor_citizen_id: string; option: { params: { targets: string[]; desired: string } } };

  beforeAll(async () => {
    b = await makeWorld('dir_b', { cfg: { maxActsPerDay: 20, maxHostilePerDay: 10, maxActsPerRealH: 50, maxCandidates: 8 }, prefer: ['POL_LOBBY:npc', 'POL_TIP', 'POL_POSITION', 'POL_LOBBY:pol_lobby'] });
  });

  afterAll(async () => {
    await b?.db.drop();
  });

  it('o lobby entre NPCs pela mesma S: compromissos de voto ao ator, com caused_by do ato', async () => {
    const bill = await deputyBill(b, 'popular', HEALTH_SHARES, 'Mais saúde e educação');
    await withTransaction(b.pool, (c) => setBillPosition(c, { citizenId: b.governor!, billId: bill.id, position: -1, at: b.vt, causedBy: `event:${randomUUID()}` }));
    // A população (e o temperamento) muda a cada banco novo: todo deputado chega magoado com o governador.
    const deputies = (await b.pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active'`)).rows;
    for (const d of deputies) await setGrudge(b.pool, d.h, b.governor!, b.vt, `dir-b:${d.h}`);
    b.vt = plus(b.vt, HOUR);
    await cycle(b);
    const lobbies = (await b.pool.query<typeof lobby & { stance: string }>(`SELECT id, actor_citizen_id, option, stance FROM political_acts WHERE kind = 'POL_LOBBY' AND option->'params'->>'channel' = 'npc' ORDER BY virtual_time, id`)).rows;
    // Quem é do lado do governador (mercado, contra o projeto) é apoio; quem quer o projeto é hostil.
    const hostile = lobbies.filter((l) => l.stance === 'hostile');
    expect(hostile.length).toBeGreaterThan(0);
    expect(lobbies.length).toBeGreaterThan(0);
    lobby = hostile[0]!;
    expect(lobby.option.params.desired).toBe('yes');
    const commitments = (await b.pool.query<{ debtor_ref: string; creditor_ref: string; caused_by: string; object: { position: string } }>(`SELECT debtor_ref, creditor_ref, caused_by, object FROM commitments WHERE caused_by = $1`, [`dir:${lobby.id}`])).rows;
    expect(commitments.length).toBeGreaterThan(0);
    for (const c of commitments) {
      expect(c.creditor_ref).toBe(`citizen:${lobby.actor_citizen_id}`);
      expect(lobby.option.params.targets.map((t) => `citizen:${t}`)).toContain(c.debtor_ref);
      expect(c.object.position).toBe('yes');
    }
  });

  it('DIR-T18 (adaptado): o deputado aliado do governador que recebeu o pedido hostil avisa; vira assunto da assessoria (dir:<ato>)', async () => {
    const target = lobby.option.params.targets[0]!;
    await setRelation(b.pool, target, b.governor!, 80, b.vt, 'dir-ally');
    expect(await withTransaction(b.pool, (c) => knownReputation(c, REL, target, b.governor!, b.vt))).toMatch(/^(good|admired)$/);
    b.vt = plus(b.vt, HOUR);
    await cycle(b);
    const t = (await b.pool.query<{ seq: string }>(`SELECT seq FROM political_triggers WHERE source_key = $1`, [`act:${lobby.id}`])).rows[0];
    expect(t).toBeDefined();
    const tip = (await b.pool.query<{ id: string; actor_citizen_id: string; stance: string; text: string; option: { params: { source_act: string } } }>(`SELECT id, actor_citizen_id, stance, text, option FROM political_acts WHERE kind = 'POL_TIP'`)).rows;
    expect(tip).toHaveLength(1);
    expect(tip[0]).toMatchObject({ actor_citizen_id: target, stance: 'support' });
    expect(tip[0]!.option.params.source_act).toBe(lobby.id);
    expect(tip[0]!.text).toMatch(/me avisou que .* está pedindo votos contra o governo no PL \d+/);
    const topics = await withTransaction(b.pool, (c) => briefingTopics(c, b.vt));
    expect(topics[0]).toMatchObject({ key: 'dir_tip', subject: `dir:${tip[0]!.id}`, office: 'state.vice_governor', body: tip[0]!.text });
  });

  it('DIR-T13: todo efeito do diretor leva a um ato, e o ato a um gatilho', async () => {
    const acts = new Set((await b.pool.query<{ id: string }>('SELECT id FROM political_acts')).rows.map((r) => r.id));
    expect(acts.size).toBeGreaterThan(0);
    for (const table of ['commitments', 'relationship_entries', 'memories', 'npc_proactive_messages', 'bridge_commands']) {
      const rows = (await b.pool.query<{ caused_by: string }>(`SELECT caused_by FROM ${table} WHERE starts_with(caused_by, 'dir:') AND caused_by !~ '^dir:trigger:'`)).rows;
      for (const r of rows) expect(acts.has(r.caused_by.slice(4, 40)), `${table}: ${r.caused_by}`).toBe(true);
    }
    const chain = (
      await b.pool.query<{ act: string; trigger: string | null }>(
        `SELECT a.id AS act, t.source_key AS trigger
           FROM political_acts a
           JOIN political_evaluations e ON e.seq = a.evaluation_seq
           JOIN world_events w ON 'event:' || w.id = a.caused_by AND w.type = 'politics.eval_due'
           LEFT JOIN political_triggers t ON t.seq = (w.payload->>'trigger_seq')::bigint AND t.seq = e.trigger_seq`,
      )
    ).rows;
    expect(chain).toHaveLength(acts.size);
    for (const c of chain) expect(c.trigger).not.toBeNull();
  });

  it('DIR-T14: métricas só com os rótulos do §11 (nenhum id, nome ou texto)', async () => {
    const m = await collectMetrics(b.pool, { windowS: 86_400, virtualDays: 1 });
    const p = m.politics;
    expect(Object.keys(p).sort()).toEqual(['dir_acts_total', 'dir_chooser_total', 'dir_conspiracies_active', 'dir_eval_duration_ms', 'dir_evaluations_total', 'dir_triggers_total', 'window_s']);
    expect(p.dir_triggers_total.bill_event).toBeGreaterThan(0);
    expect(p.dir_triggers_total.act).toBeGreaterThan(0);
    expect(Object.keys(p.dir_acts_total).every((k) => ['support', 'low', 'high', 'severe'].includes(k))).toBe(true);
    expect(Object.keys(p.dir_evaluations_total).every((k) => ['noop', 'act', 'blocked_limit', 'blocked_state', 'not_individual', 'stale'].includes(k))).toBe(true);
    expect(p.dir_chooser_total).toEqual({ rules: await count(b.pool, 'SELECT count(*) AS n FROM political_acts') });
    expect(p.dir_eval_duration_ms.p95).toBeGreaterThanOrEqual(p.dir_eval_duration_ms.p50);
    const json = JSON.stringify(p);
    expect(json).not.toMatch(UUID);
    const names = (await b.pool.query<{ n: string }>(`SELECT btrim(first_name || ' ' || last_name) AS n FROM citizens c JOIN mandates m ON m.holder_citizen_id = c.id WHERE m.status = 'active'`)).rows;
    for (const n of names) expect(json).not.toContain(n.n);
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo C: governador NPC
// ---------------------------------------------------------------------------------------------

describe('mundo C: governador que não é jogador', () => {
  let c: World;

  beforeAll(async () => {
    c = await makeWorld('dir_c', { player: false, cfg: { maxActsPerRealH: 50 } });
  });

  afterAll(async () => {
    await c?.db.drop();
  });

  it('DIR-T12: nenhum SMS ao governador, nenhuma campanha contra ele; os atos entre NPCs seguem (lado neutro)', async () => {
    expect((await withTransaction(c.pool, (x) => governorNow(x)))?.kind ?? null).not.toBe('player');
    await deputyBill(c, 'popular', HEALTH_SHARES, 'Mais saúde e educação');
    c.vt = plus(c.vt, HOUR);
    await cycle(c);
    expect(await count(c.pool, 'SELECT count(*) AS n FROM political_evaluations')).toBeGreaterThan(0);
    expect(await count(c.pool, 'SELECT count(*) AS n FROM political_campaigns')).toBe(0);
    expect(await count(c.pool, `SELECT count(*) AS n FROM bridge_commands WHERE type = 'phone.send_message'`)).toBe(0);
    expect(await count(c.pool, 'SELECT count(*) AS n FROM npc_proactive_messages')).toBe(0);
    const acts = (await c.pool.query<{ stance: string; kind: string }>('SELECT stance, kind FROM political_acts')).rows;
    expect(acts.length).toBeGreaterThan(0);
    for (const x of acts) expect(x.stance).toBe('neutral');
    expect(acts.map((x) => x.kind)).toContain('POL_LOBBY');
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo D: tetos com dois workers em paralelo
// ---------------------------------------------------------------------------------------------

describe('mundo D: teto com avaliações em paralelo', () => {
  let d: World;

  beforeAll(async () => {
    d = await makeWorld('dir_d', { cfg: { maxActsPerDay: 1, msgIntervalS: 0 } });
  });

  afterAll(async () => {
    await d?.db.drop();
  });

  it('DIR-T06: duas avaliações em paralelo nunca passam juntas do teto do dia', async () => {
    await propose(d, TAX_BILL, 'Imposto de renda menor');
    await tick(d);
    await d.worker.drain(); // pol_select e as avaliações
    // Mais um fato no mesmo dia: os candidatos novos correm em dois workers ao mesmo tempo.
    await propose(d, [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 2500 }], 'Imposto sobre consumo maior');
    d.vt = plus(d.vt, HOUR);
    await tick(d);
    const second = newWorker(d, 1);
    await Promise.all([d.worker.drain(), second.drain()]);
    expect(await count(d.pool, 'SELECT count(*) AS n FROM political_acts')).toBe(1);
    const blocked = (await d.pool.query<{ blocked_reason: string }>(`SELECT blocked_reason FROM political_evaluations WHERE result = 'blocked_limit'`)).rows;
    expect(blocked.length).toBeGreaterThan(0);
    for (const r of blocked) expect(['acts_per_day', 'hostile_per_day']).toContain(r.blocked_reason);
    expect(await count(d.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind LIKE 'pol_%' AND status <> 'done'`)).toBe(0);
  });
});

