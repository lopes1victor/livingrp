// Diretor político, DIR-02 (ADR 0015 §15): as ações do N2 e do N3 sem LLM. POL_PROPOSE_BILL
// (contra-projeto pelo `proposeBillAsDeputy`), POL_LEAK (memória pública nos titulares, fato da
// imprensa e assunto da assessoria), POL_THREATEN (SMS `pol_threat`, obstrução e CPI, sinal de aviso)
// e POL_BETRAY (quebra do acordo com `verified_by = dir:<ato>`, ou o segredo da conversa), com a escada
// até o N3. DIR-T17 (obstrução), DIR-T24 (contra-projeto fora da faixa ou autor no limite), DIR-A1, A2, A4
// e as recomendações da revisão (R1, R2, R8, R9, R10, R12).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadActivityConfig } from '../src/activity/config.js';
import { ActivityWorker } from '../src/activity/worker.js';
import { withTransaction, type Pool } from '../src/db.js';
import {
  bindPlayerGovernor,
  briefingTopics,
  closeBillSession,
  governorContact,
  governorNow,
  govOptions,
  openBill,
  pressFacts,
  proposeBill,
  proposeBillAsDeputy,
  seedGovernment,
  setBillPosition,
  voteOf,
  voteTerms,
  type BillEffect,
  type DeputyForVote,
  type GovOptions,
  type VoteInputs,
} from '../src/domain/government/index.js';
import { writeMemory } from '../src/domain/memory/repository.js';
import { counterEffect, counterTitle, DEFAULT_DIR_CONFIG, enqueueDirector, ensureDirectorCitizen, ensureDirectorPhones, warningSignals, type DirectorConfig } from '../src/domain/politics/index.js';
import { applyAct, lockActCitizens } from '../src/domain/politics/apply.js';
import { buildOptions, type DirOption } from '../src/domain/politics/options.js';
import { loadTriggerFacts, participationOf, politicalHolders, TRIGGER_COLUMNS, type TriggerRow } from '../src/domain/politics/select.js';
import { ensureDirRulesVersion, saveCampaign } from '../src/domain/politics/store.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { createCommitment } from '../src/domain/relations/commitments.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { lockCitizens, writeEntry } from '../src/domain/relations/repository.js';
import { reputationScore } from '../src/domain/relations/reputation.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HOUR = 3_600_000;
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-05T10:00:00.000Z');
const GOV: GovOptions = govOptions();
const REL = DEFAULT_REL_CONFIG;
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const GOV_QBX = 'QBXDIR02';
const GOV_PHONE = '5557650002';
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
/** Tetos folgados: os cenários querem ver o ato do ator, não o teto do dia (o teto é da DIR-01, DIR-T06). */
const LOOSE: Partial<DirectorConfig> = { maxCandidates: 15, maxActsPerDay: 100, maxHostilePerDay: 100, maxActsPerRealH: 1000, msgIntervalS: 0 };
/** Imposto sobre consumo de 8% para 25%: o mercado (tax_pref −1) e quem tem o interesse `taxes` −1 perdem. */
const CONSUMPTION_UP: BillEffect[] = [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 2500 }];

type Chooser = (options: readonly DirOption[]) => DirOption | null;

interface World {
  db: TestDatabase;
  pool: Pool;
  governor: string;
  vt: Date;
  tick: bigint;
  cfg: DirectorConfig;
  worker: ActivityWorker;
  choose: Chooser;
}

/** O escolhedor dos cenários: o primeiro tipo da lista que foi oferecido, em qualquer nível; senão NOOP. */
const only =
  (...keys: string[]): Chooser =>
  (options) => {
    const key = (o: DirOption) => (o.params.channel === 'npc' ? `${o.kind}:npc` : o.kind);
    for (const k of keys) {
      const hit = options.find((o) => key(o) === k || o.kind === k);
      if (hit) return hit;
    }
    return null;
  };

function newWorker(w: Pick<World, 'pool' | 'cfg' | 'choose'> & { vt: Date }): ActivityWorker {
  return new ActivityWorker(
    {
      pool: w.pool,
      clock: { now: () => w.vt },
      cfg: { ...loadActivityConfig({}), workers: { A: 0, B: 0, C: 0 } },
      logger: SILENT,
      // O escolhedor lê o mundo da hora: troca entre as avaliações do cenário.
      politics: { cfg: w.cfg, gov: GOV, rel: REL, choose: (o) => w.choose(o) },
    },
    0,
  );
}

const HOLDER_TEMPER = { temper: 60, grudge: 50, loyalty: 30, warmth: 30, trust_baseline: 50 };

async function makeWorld(name: string, cfg: Partial<DirectorConfig> = {}): Promise<World> {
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
  await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOV_QBX, eventId: randomUUID(), virtualTime: SEED_VT }));
  const governor = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
  await pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'player.loaded', $2, now(), $3, 'test:dir')`, [
    randomUUID(),
    JSON.stringify({ citizenid: GOV_QBX, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 }),
    PLAY_VT,
  ]);
  await ensureDirectorCitizen(pool);
  await ensureDirectorPhones(pool);
  const w = { db, pool, governor, vt: PLAY_VT, tick: 1n, cfg: { ...DEFAULT_DIR_CONFIG, enabled: true, ...LOOSE, ...cfg }, choose: () => null } as unknown as World;
  w.worker = newWorker(w);
  return w;
}

const TIMEOUTS = { lockMs: 200, statementMs: 2000 };

async function cycle(w: World): Promise<void> {
  await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
  await w.worker.drain();
}

const count = async (pool: Pool, sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

async function govBill(w: World, effects: unknown, title: string): Promise<{ id: string; number: number }> {
  const r = await withTransaction(w.pool, (c) => proposeBill(c, GOV, { citizenId: w.governor, title, effects, at: w.vt, causedBy: `event:${randomUUID()}` }));
  if (!r.ok) throw new Error(`proposta recusada: ${r.reason}`);
  return { id: r.bill_id, number: r.number };
}

interface Deputy extends DeputyForVote {
  name: string;
}

async function deputies(pool: Pool, party?: string): Promise<Deputy[]> {
  const { rows } = await pool.query<Deputy>(
    `SELECT m.id AS mandate_id, m.holder_citizen_id AS citizen_id, m.office_code, m.party_code, o.region_code, btrim(c.first_name || ' ' || c.last_name) AS name
       FROM mandates m JOIN offices o ON o.code = m.office_code JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE o.kind = 'deputy' AND m.status = 'active' AND ($1::text IS NULL OR m.party_code = $1)
      ORDER BY m.office_code`,
    [party ?? null],
  );
  return rows;
}

/** Interesses fixos (a causa termina no cargo: o `ensureNpcInterests` da sessão não os revê). */
async function setInterests(pool: Pool, d: Pick<Deputy, 'citizen_id' | 'office_code'>, rows: { sector: string; stance: 1 | -1; weight: number }[]): Promise<void> {
  await pool.query('DELETE FROM npc_interests WHERE citizen_id = $1', [d.citizen_id]);
  for (const r of rows) {
    await pool.query(
      `INSERT INTO npc_interests (citizen_id, sector, stance, weight, ambition, region_code, caused_by) VALUES ($1, $2, $3, $4, 500, NULL, $5)`,
      [d.citizen_id, r.sector, r.stance, r.weight, `seed:gov:interests:${d.office_code}`],
    );
  }
}

let relSeq = 0;
/**
 * Fixa trust e affection do par observador → alvo em `pts` pontos, zerando raiva e rancor. A faixa sai de
 * 0,6 × pts (o peso do par na reputação conhecida): ±30 dá good/bad, ±100 dá admired/hated.
 */
async function setRelation(pool: Pool, observer: string, target: string, pts: number, at: Date): Promise<void> {
  const key = `dir02:${observer}:${relSeq++}`;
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
      delta: (cur) => ({ affection: pts * 1000 - cur.affection, trust: pts * 1000 - cur.trust, anger: -cur.anger, grudge: -cur.grudge }),
    });
  });
}

/** Mágoa e raiva fortes do observador com o governador (tom bitter/furious; faixa `bad`). */
async function setGrudge(pool: Pool, observer: string, target: string, at: Date): Promise<void> {
  const key = `dir02:grudge:${observer}:${relSeq++}`;
  await withTransaction(pool, async (c) => {
    await lockCitizens(c, [observer]);
    await writeEntry(c, REL, {
      subject: observer,
      object: target,
      kind: 'thanks',
      source: 'speech',
      idempotencyKey: `test:grudge:${key}`,
      causedBy: `msg:test:${key}`,
      at,
      delta: (cur) => ({ affection: -60_000 - cur.affection, trust: -10_000 - cur.trust, anger: 95_000 - cur.anger, grudge: 95_000 - cur.grudge }),
    });
  });
}

/** Campanha já no nível `level` há `sinceH` horas, com os sorteios até o N3 guardados passando (0). */
async function seedCampaign(w: World, citizen: string, level: number, sinceH: number): Promise<void> {
  await withTransaction(w.pool, async (c) => {
    const version = await ensureDirRulesVersion(c, w.cfg);
    await saveCampaign(c, {
      current: null,
      next: { level, level_since: plus(w.vt, -sinceH * HOUR), low_since: null, rolls: { '1': 0, '2': 0, '3': 0 } },
      citizenId: citizen,
      targetRef: `citizen:${w.governor}`,
      sourceKey: `test:${citizen}`,
      causedBy: `event:${randomUUID()}`,
      at: w.vt,
      rulesVersion: version,
    });
  });
}

/** Grava os gatilhos do tick sem rodar o worker; devolve a source_key do fato do projeto. */
async function triggerOf(w: World, billId: string): Promise<TriggerRow> {
  await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
  return (await w.pool.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM political_triggers WHERE bill_id = $1 ORDER BY seq DESC LIMIT 1`, [billId])).rows[0]!;
}

/** As opções do ator neste gatilho, com o lado e os níveis dados (a escada e o Y são testados na DIR-01). */
async function optionsFor(w: World, citizen: string, t: TriggerRow, o: { side: 'hostile' | 'support'; hostileLevel?: number; supportLevel?: number }): Promise<DirOption[]> {
  return withTransaction(w.pool, async (c) => {
    const deps = { cfg: w.cfg, gov: GOV, rel: REL };
    const facts = await loadTriggerFacts(c, t, w.vt);
    const governor = await governorNow(c);
    const actor = (await politicalHolders(c, citizen))[0]!;
    const part = await participationOf(c, deps, facts, actor, governor, w.vt);
    return buildOptions({
      client: c,
      deps,
      facts,
      actor,
      part,
      governor,
      contact: await governorContact(c),
      side: o.side,
      hostileLevel: o.hostileLevel ?? 0,
      supportLevel: o.supportLevel ?? 0,
      smsOk: true,
      at: w.vt,
      evalKey: `dir:${citizen}:${t.source_key}`,
    });
  });
}

async function voteVow(w: World, creditor: string, debtor: string, bill: { number: number }, position: 'yes' | 'no', key: string): Promise<string> {
  const deadline = (await w.pool.query<{ d: Date }>(`SELECT voting_deadline_virtual AS d FROM bills WHERE number = $1`, [bill.number])).rows[0]!.d;
  const id = await withTransaction(w.pool, (c) =>
    createCommitment(c, REL, {
      creditor,
      debtor,
      object: { kind: 'vote', bill_ref: String(bill.number), position },
      stored: { kind: 'vote', bill_ref: String(bill.number), position, counterpart: null },
      deadline: new Date(deadline),
      idempotencyKey: `test:dir02:vow:${key}`,
      causedBy: `msg:test:dir02-vow-${key}`,
      at: w.vt,
      debtorLabel: 'Ele',
      eventId: `test-${randomUUID()}`,
    }),
  );
  return id!;
}

/**
 * O acordo do lobby do governador com contrapartida: `appoint` (o governador deve a secretaria ao
 * deputado) e o `vote` ligado a ela (A = w_deal + contrapartida).
 */
async function dealWithOffer(w: World, deputy: string, bill: { number: number }, position: 'yes' | 'no', key: string): Promise<{ vow: string; appoint: string }> {
  const deadline = new Date((await w.pool.query<{ d: Date }>(`SELECT voting_deadline_virtual AS d FROM bills WHERE number = $1`, [bill.number])).rows[0]!.d);
  return withTransaction(w.pool, async (c) => {
    const appoint = (await createCommitment(c, REL, {
      creditor: deputy,
      debtor: w.governor,
      object: { kind: 'appoint', office: 'secretário de Saúde' },
      stored: { kind: 'appoint', office: 'secretário de Saúde', office_code: 'state.secretary.health', appointee_ref: `citizen:${deputy}`, bill_ref: String(bill.number) },
      deadline: plus(deadline, 48 * HOUR),
      idempotencyKey: `test:dir02:appoint:${key}`,
      causedBy: `msg:test:dir02-appoint-${key}`,
      at: w.vt,
      debtorLabel: 'O governador',
      eventId: `test-${randomUUID()}`,
    }))!;
    const vow = (await createCommitment(c, REL, {
      creditor: w.governor,
      debtor: deputy,
      object: { kind: 'vote', bill_ref: String(bill.number), position },
      stored: { kind: 'vote', bill_ref: String(bill.number), position, counterpart: appoint },
      deadline,
      idempotencyKey: `test:dir02:vow-offer:${key}`,
      causedBy: `msg:test:dir02-vow-offer-${key}`,
      at: w.vt,
      debtorLabel: 'Ele',
      eventId: `test-${randomUUID()}`,
    }))!;
    return { vow, appoint };
  });
}

async function termsOf(w: World, d: DeputyForVote, bill: { id: string; number: number; effects: BillEffect[] }, at: Date): Promise<VoteInputs> {
  return withTransaction(w.pool, (c) => voteTerms(c, REL, GOV, d, bill, at));
}

/** Põe o S do deputado na janela [lo, hi] mexendo só na faixa da relação dele com o governador. */
async function tuneInto(w: World, d: DeputyForVote, bill: { id: string; number: number; effects: BillEffect[] }, lo: number, hi: number): Promise<boolean> {
  for (const pts of [0, 30, -30, 100, -100]) {
    await setRelation(w.pool, d.citizen_id, w.governor, pts, w.vt);
    const t = await termsOf(w, d, bill, w.vt);
    if (t.S >= lo && t.S <= hi) return true;
  }
  await setRelation(w.pool, d.citizen_id, w.governor, 0, w.vt);
  return false;
}

/** Todo efeito com causa `dir:` leva a um ato (DIR-T13, agora com as tabelas da DIR-02). */
async function effectsTraceToActs(pool: Pool): Promise<void> {
  const acts = new Set((await pool.query<{ id: string }>('SELECT id FROM political_acts')).rows.map((r) => r.id));
  const sources: [string, string][] = [
    ['commitments', 'caused_by'],
    ['relationship_entries', 'caused_by'],
    ['memories', 'caused_by'],
    ['npc_proactive_messages', 'caused_by'],
    ['bridge_commands', 'caused_by'],
    ['karma_entries', 'caused_by'],
    ['bills', 'caused_by'],
    ['bill_events', 'caused_by'],
    ['commitment_events', 'verified_by'],
  ];
  for (const [table, col] of sources) {
    const rows = (await pool.query<{ c: string }>(`SELECT ${col} AS c FROM ${table} WHERE starts_with(${col}, 'dir:') AND ${col} !~ '^dir:trigger:'`)).rows;
    for (const r of rows) expect(acts.has(r.c.slice(4, 40)), `${table}: ${r.c}`).toBe(true);
  }
}

// ---------------------------------------------------------------------------------------------
// Conta pura do contra-projeto
// ---------------------------------------------------------------------------------------------

describe('contra-projeto (puro)', () => {
  const seed = { income_tax_bps: 1000, consumption_tax_bps: 800, spending_weekly_cents: 1_000_000, shares_bps: { security: 3000, health: 2500, education: 2500, infrastructure: 2000 } };
  const bounds = { taxMinBps: GOV.taxMinBps, taxMaxBps: GOV.taxMaxBps };

  it('DIR-T24 (conta): o espelho de uma alta grande sai abaixo da faixa e não vira efeito; a alta menor vira a baixa oposta', () => {
    expect(counterEffect({ kind: 'set_tax_rate', tax: 'income', rate_bps: 4000 }, seed, seed, bounds)).toBeNull();
    const ok = counterEffect({ kind: 'set_tax_rate', tax: 'income', rate_bps: 2000 }, seed, seed, bounds);
    expect(ok).toEqual({ kind: 'set_tax_rate', tax: 'income', rate_bps: 500 });
    expect(counterTitle(ok!, seed, seed)).toBe('Baixa a alíquota de renda para 5%');
    // Acima da faixa (faixa estreita): também não.
    expect(counterEffect({ kind: 'set_tax_rate', tax: 'income', rate_bps: 200 }, seed, seed, { taxMinBps: 0, taxMaxBps: 1200 })).toBeNull();
    expect(counterEffect({ kind: 'set_tax_rate', tax: 'income', rate_bps: 200 }, seed, seed, bounds)).toEqual({ kind: 'set_tax_rate', tax: 'income', rate_bps: 1400 });
  });

  it('com o vigente longe do seed, vai ao meio do caminho ("devolve a alíquota de consumo a 12%"); contra a lei em vigor também', () => {
    const now = { ...seed, consumption_tax_bps: 1600 };
    const voting = counterEffect({ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 2000 }, now, seed, bounds);
    expect(voting).toEqual({ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 1200 });
    expect(counterTitle(voting!, now, seed)).toBe('Devolve a alíquota de consumo a 12%');
    // A lei que subiu de 8% para 16% (antes = seed) e segue em vigor: o mesmo "devolve a 12%".
    expect(counterEffect({ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 1600 }, now, seed, bounds, seed)).toEqual(voting);
    // Lei em vigor que não mudou nada (o alvo é o próprio valor de antes): nada a desfazer.
    expect(counterEffect({ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 800 }, seed, seed, bounds, seed)).toBeNull();
  });

  it('R8: o contra-projeto nunca vai no sentido da lei que o ator rejeita; lei superada não tem contra-projeto', () => {
    // A lei BAIXOU o consumo de 16% para 12% (rumo ao seed de 8%): o contra-projeto sobe (desfaz metade
    // do passo, 14%), em vez de "devolver ao seed", que seguiria baixando.
    const before = { ...seed, consumption_tax_bps: 1600 };
    const now = { ...seed, consumption_tax_bps: 1200 };
    const law = { kind: 'set_tax_rate', tax: 'consumption', rate_bps: 1200 } as const;
    expect(counterEffect(law, now, seed, bounds, before)).toEqual({ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 1400 });
    // Outra lei já levou o consumo a 6% (o vigente não é mais o alvo desta): nenhum contra-projeto.
    expect(counterEffect(law, { ...seed, consumption_tax_bps: 600 }, seed, bounds, before)).toBeNull();
    // Gasto: a lei cortou de 1.300.000 para 1.100.000 (rumo ao seed de 1.000.000): o contra-projeto aumenta.
    const spendBefore = { ...seed, spending_weekly_cents: 1_300_000 };
    const spendNow = { ...seed, spending_weekly_cents: 1_100_000 };
    expect(counterEffect({ kind: 'set_spending_total', weekly_cents: 1_100_000 }, spendNow, seed, bounds, spendBefore)).toEqual({ kind: 'set_spending_total', weekly_cents: 1_200_000 });
    // Fatias: a lei moveu a verba rumo ao seed; o contra-projeto desfaz no sentido oposto (produto escalar > 0 com a volta).
    const sharesBefore = { ...seed, shares_bps: { security: 4000, health: 2000, education: 2000, infrastructure: 2000 } };
    const sharesNow = { ...seed, shares_bps: { security: 3500, health: 2250, education: 2250, infrastructure: 2000 } };
    const e = counterEffect({ kind: 'set_budget_shares', shares_bps: sharesNow.shares_bps }, sharesNow, seed, bounds, sharesBefore);
    const v = (e as Extract<BillEffect, { kind: 'set_budget_shares' }>).shares_bps;
    expect(v.security).toBeGreaterThan(3500);
    expect(v.health).toBeLessThan(2250);
    expect(v.security + v.health + v.education + v.infrastructure).toBe(10_000);
  });

  it('fatias: o oposto do corte da infraestrutura soma 10.000 e devolve a verba dela', () => {
    const cut: BillEffect = { kind: 'set_budget_shares', shares_bps: { security: 3000, health: 3000, education: 2775, infrastructure: 1225 } };
    const e = counterEffect(cut, seed, seed, bounds);
    expect(e?.kind).toBe('set_budget_shares');
    const s = (e as Extract<BillEffect, { kind: 'set_budget_shares' }>).shares_bps;
    expect(s.security + s.health + s.education + s.infrastructure).toBe(10_000);
    expect(s.infrastructure).toBeGreaterThan(2000);
    expect(s.health).toBeLessThan(2500);
    expect(counterTitle(e!, seed, seed)).toContain('Infraestrutura');
    // Gasto total: múltiplo de 100.
    const spend = counterEffect({ kind: 'set_spending_total', weekly_cents: 1_300_000 }, seed, seed, bounds);
    expect(spend).toEqual({ kind: 'set_spending_total', weekly_cents: 850_000 });
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo T: pré-condições do N2 e do N3 (DIR-T17, DIR-T24) e a ameaça como sinal de aviso
// ---------------------------------------------------------------------------------------------

describe('mundo T: pré-condições do contra-projeto e da ameaça', () => {
  let w: World;
  let mercado: Deputy[];
  let others: Deputy[];

  beforeAll(async () => {
    w = await makeWorld('dir02_t');
    mercado = await deputies(w.pool, 'mercado');
    others = (await deputies(w.pool)).filter((d) => d.party_code !== 'mercado');
    expect(mercado.length).toBeGreaterThanOrEqual(1);
    expect(others.length).toBeGreaterThanOrEqual(2);
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('DIR-T24: contra-projeto com a alíquota fora da faixa, ou autor no limite de projetos em votação: opção não oferecida', async () => {
    const actor = mercado[0]!;
    // Alta de 10% para 40% (dentro da faixa do governador): o espelho (−5%) sai da faixa.
    const big = await govBill(w, [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 4000 }], 'Imposto de renda de 40%');
    const tBig = await triggerOf(w, big.id);
    const optsBig = await optionsFor(w, actor.citizen_id, tBig, { side: 'hostile', hostileLevel: 2 });
    expect(optsBig.map((o) => o.kind)).not.toContain('POL_PROPOSE_BILL');
    // Controle: alta de 10% para 20% tem contra-projeto (5%), N2 hostil, na direção de D.
    const small = await govBill(w, [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 2000 }], 'Imposto de renda de 20%');
    const tSmall = await triggerOf(w, small.id);
    const ok = (await optionsFor(w, actor.citizen_id, tSmall, { side: 'hostile', hostileLevel: 2 })).find((o) => o.kind === 'POL_PROPOSE_BILL');
    expect(ok).toMatchObject({ level: 2, stance: 'hostile', tier: 'low', target_ref: `bill:${small.number}` });
    expect(ok!.params).toMatchObject({ against_bill: small.number, effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 500 }], author_ref: `mandate:${actor.mandate_id}` });
    // Só no N1 da campanha: não (N2).
    expect((await optionsFor(w, actor.citizen_id, tSmall, { side: 'hostile', hostileLevel: 1 })).map((o) => o.kind)).not.toContain('POL_PROPOSE_BILL');
    // Autor com openBillsMax projetos em votação: não; e o proposeBillAsDeputy recusa igual.
    for (let i = 0; i < GOV.openBillsMax; i++) {
      await withTransaction(w.pool, (c) =>
        openBill(c, GOV, { authorRef: `mandate:${actor.mandate_id}`, title: `Projeto ${i}`, effects: [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 700 - i }], at: w.vt, causedBy: `event:${randomUUID()}` }),
      );
    }
    expect((await optionsFor(w, actor.citizen_id, tSmall, { side: 'hostile', hostileLevel: 2 })).map((o) => o.kind)).not.toContain('POL_PROPOSE_BILL');
    const refused = await withTransaction(w.pool, (c) =>
      proposeBillAsDeputy(c, GOV, { citizenId: actor.citizen_id, title: 'Mais um', effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 900 }], at: w.vt, causedBy: `event:${randomUUID()}` }),
    );
    expect(refused).toEqual({ ok: false, reason: 'too_many_bills' });
    // Quem não é deputado não propõe.
    const notDeputy = await withTransaction(w.pool, (c) =>
      proposeBillAsDeputy(c, GOV, { citizenId: w.governor, title: 'Do governador', effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 900 }], at: w.vt, causedBy: `event:${randomUUID()}` }),
    );
    expect(notDeputy).toEqual({ ok: false, reason: 'not_deputy' });
  });

  it('DIR-T17: obstrução com só um voto `no` comprometido não é oferecida; com dois, é; executada, conta como sinal de aviso', async () => {
    const actor = mercado[0]!;
    const bill = await govBill(w, CONSUMPTION_UP, 'Imposto sobre consumo maior');
    const t = await triggerOf(w, bill.id);
    await voteVow(w, actor.citizen_id, others[0]!.citizen_id, bill, 'no', 'obs1');
    const one = await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 });
    expect(one.filter((o) => o.kind === 'POL_THREATEN')).toEqual([]);
    // Um `yes` não conta, nem o compromisso do próprio ator.
    await voteVow(w, actor.citizen_id, others[1]!.citizen_id, bill, 'yes', 'obs-yes');
    expect((await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).filter((o) => o.kind === 'POL_THREATEN')).toEqual([]);
    const third = others[2] ?? mercado[1]!;
    await voteVow(w, actor.citizen_id, third.citizen_id, bill, 'no', 'obs2');
    const two = (await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).filter((o) => o.kind === 'POL_THREATEN');
    expect(two).toHaveLength(1);
    expect(two[0]).toMatchObject({ level: 3, stance: 'hostile', tier: 'high', target_ref: `citizen:${w.governor}`, bill_id: bill.id });
    expect(two[0]!.params).toMatchObject({ variant: 'obstruct', votes: 2, bill_number: bill.number, channel: 'pol_threat', subject: `obstruct:bill:${bill.id}` });
    // No N2 da campanha: não (N3).
    expect((await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 2 })).map((o) => o.kind)).not.toContain('POL_THREATEN');
    // Com LW_DIR_OBSTRUCT_MIN = 3, os dois não bastam.
    const strict = { ...w, cfg: { ...w.cfg, obstructMin: 3 } } as World;
    expect((await optionsFor(strict, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).map((o) => o.kind)).not.toContain('POL_THREATEN');

    // Executada pelo worker (campanha já no N3, o ator hostil): SMS `pol_threat`, carma −3 e sinal de aviso.
    await setInterests(w.pool, actor, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    await setGrudge(w.pool, actor.citizen_id, w.governor, w.vt);
    await seedCampaign(w, actor.citizen_id, 3, 30);
    w.choose = only('POL_THREATEN');
    w.vt = plus(w.vt, HOUR);
    await w.worker.drain();
    const act = (await w.pool.query<{ id: string; text: string; tier: string; option: DirOption }>(`SELECT id, text, tier, option FROM political_acts WHERE kind = 'POL_THREATEN'`)).rows;
    expect(act).toHaveLength(1);
    expect(act[0]!.tier).toBe('high');
    expect(act[0]!.option.params.variant).toBe('obstruct');
    expect(act[0]!.text).toContain(`PL ${bill.number}`);
    const sms = (await w.pool.query<{ payload: { to_number: string; text: string } }>(`SELECT payload FROM bridge_commands WHERE caused_by = $1 AND type = 'phone.send_message'`, [`dir:${act[0]!.id}`])).rows;
    expect(sms).toHaveLength(1);
    expect(sms[0]!.payload.to_number).toBe(GOV_PHONE);
    expect(sms[0]!.payload.text).toBe(act[0]!.text);
    expect(await count(w.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'pol_threat' AND subject_key = $1`, [`obstruct:bill:${bill.id}`])).toBe(1);
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE caused_by = $1`, [`dir:${act[0]!.id}`])).rows).toEqual([{ kind: 'threat', weight: -3 }]);
    const signals = await withTransaction(w.pool, (c) => warningSignals(c, w.governor));
    expect(signals.map((s) => [s.kind, s.act_id])).toEqual([['POL_THREATEN', act[0]!.id]]);
    expect(signals[0]!.sent_at).not.toBeNull();
    // A mesma ameaça não sai de novo (assunto do canal).
    expect((await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).map((o) => o.kind)).not.toContain('POL_THREATEN');
    await effectsTraceToActs(w.pool);
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo S: ameaça de CPI, traição de segredo e o acordo de voto que segura o voto (R1, R2, R10, R12)
// ---------------------------------------------------------------------------------------------

/** Põe o S do deputado em [lo, hi] mexendo na relação com o governador e no interesse em impostos. */
async function tuneS(w: World, d: Deputy, bill: { id: string; number: number; effects: BillEffect[] }, lo: number, hi: number): Promise<boolean> {
  for (const stance of [0, 1, -1] as const) {
    await setInterests(w.pool, d, stance === 0 ? [] : [{ sector: 'taxes', stance, weight: 1000 }]);
    if (await tuneInto(w, d, bill, lo, hi)) return true;
  }
  return false;
}

describe('mundo S: ameaça de CPI, traição de segredo e quebra de acordo de voto', () => {
  let w: World;
  let actor: Deputy;
  let teller: Deputy;
  let peer: Deputy;
  let voter: Deputy;

  beforeAll(async () => {
    w = await makeWorld('dir02_s');
    const gov = (await withTransaction(w.pool, (c) => governorNow(c)))!;
    actor = (await deputies(w.pool, 'mercado'))[0]!;
    // Quem conta o segredo é do mercado (a alta do imposto o fere, a campanha sobe); o par sem a memória, de outro partido.
    const market = await deputies(w.pool, 'mercado');
    expect(market.length).toBeGreaterThanOrEqual(2);
    teller = market[1]!;
    peer = (await deputies(w.pool)).find((d) => d.party_code !== gov.party_code && d.party_code !== 'mercado')!;
    // O do acordo de voto é da base do governador (a relação com ele cobre as duas janelas de S).
    voter = (await deputies(w.pool, gov.party_code))[0]!;
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('CPI: com um fato conhecido, a ameaça sai por SMS (assunto cpi:<causa>), carma −3; o fato não fica público e ainda pode vazar', async () => {
    const cause = `commitment:${randomUUID()}`;
    await writeMemory(w.pool, {
      citizen_id: actor.citizen_id,
      kind: 'episodic',
      content: 'Ele não cumpriu o que me prometeu.',
      source: 'witnessed',
      importance: 6,
      subject_ref: `citizen:${w.governor}`,
      predicate: 'commitment_outcome',
      caused_by: cause,
      virtual_time: w.vt.toISOString(),
      moral_weight: -4,
    });
    await setInterests(w.pool, actor, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    await setGrudge(w.pool, actor.citizen_id, w.governor, w.vt);
    await seedCampaign(w, actor.citizen_id, 3, 30);
    const bill = await govBill(w, CONSUMPTION_UP, 'Imposto sobre consumo maior');
    const t = await triggerOf(w, bill.id);
    const threats = (await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).filter((o) => o.kind === 'POL_THREATEN');
    // Sem bloco de votos, só a CPI.
    expect(threats).toHaveLength(1);
    expect(threats[0]).toMatchObject({ level: 3, stance: 'hostile', tier: 'high', target_ref: `citizen:${w.governor}`, bill_id: null });
    expect(threats[0]!.params).toMatchObject({ variant: 'cpi', fact_cause: cause, fact: 'broken_deal', channel: 'pol_threat', subject: `cpi:${cause}` });
    // No N2: não.
    expect((await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 2 })).map((o) => o.kind)).not.toContain('POL_THREATEN');

    w.choose = only('POL_THREATEN');
    w.vt = plus(w.vt, HOUR);
    await w.worker.drain();
    const act = (await w.pool.query<{ id: string; text: string; option: DirOption }>(`SELECT id, text, option FROM political_acts WHERE kind = 'POL_THREATEN'`)).rows;
    expect(act).toHaveLength(1);
    expect(act[0]!.option.params).toMatchObject({ variant: 'cpi', fact_cause: cause });
    expect(act[0]!.text).toContain('não cumpriu o acordo que fez comigo');
    expect(act[0]!.text).toContain('CPI');
    const cmd = `dir:${act[0]!.id}`;
    const sms = (await w.pool.query<{ payload: { to_number: string; text: string } }>(`SELECT payload FROM bridge_commands WHERE caused_by = $1 AND type = 'phone.send_message'`, [cmd])).rows;
    expect(sms).toHaveLength(1);
    expect(sms[0]!.payload).toMatchObject({ to_number: GOV_PHONE, text: act[0]!.text });
    expect(await count(w.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'pol_threat' AND subject_key = $1`, [`cpi:${cause}`])).toBe(1);
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE caused_by = $1`, [cmd])).rows).toEqual([{ kind: 'threat', weight: -3 }]);
    // A ameaça não publica nada: nenhuma memória do ato, e o fato segue vazável (mas a mesma CPI não sai de novo).
    expect(await count(w.pool, `SELECT count(*) AS n FROM memories WHERE caused_by = $1`, [cmd])).toBe(0);
    const again = await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 });
    expect(again.find((o) => o.kind === 'POL_LEAK')?.params.fact_cause).toBe(cause);
    expect(again.map((o) => o.kind)).not.toContain('POL_THREATEN');
    await effectsTraceToActs(w.pool);
  });

  it('segredo: só quem tem acordo com o governador E a memória da conversa; executado, vira fato público com carma −4', async () => {
    const cause = `event:${randomUUID()}`;
    await writeMemory(w.pool, {
      citizen_id: teller.citizen_id,
      kind: 'episodic',
      content: 'Ele me ofereceu dinheiro para votar com o governo.',
      source: `conversation:${randomUUID()}`,
      importance: 7,
      subject_ref: `citizen:${w.governor}`,
      caused_by: cause,
      virtual_time: w.vt.toISOString(),
      moral_weight: -3,
    });
    w.vt = plus(w.vt, HOUR);
    const bill = await govBill(w, [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 2000 }], 'Imposto de renda de 20%');
    const t = await triggerOf(w, bill.id);
    const secret = async (d: Deputy) =>
      (await optionsFor(w, d.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).filter((o) => o.kind === 'POL_BETRAY' && o.params.variant === 'secret');
    // Sem acordo com o governador: não.
    expect(await secret(teller)).toEqual([]);
    // Com acordo (aberto): sim, o fato da conversa.
    await voteVow(w, w.governor, teller.citizen_id, bill, 'yes', 's-teller');
    const offered = await secret(teller);
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ level: 3, stance: 'hostile', tier: 'high', target_ref: `citizen:${w.governor}` });
    expect(offered[0]!.params).toMatchObject({ variant: 'secret', fact_cause: cause, fact: 'bribe', moral_weight: -3 });
    // Privacidade: outro deputado com acordo, mas sem a memória da conversa, não tem o que contar.
    await voteVow(w, w.governor, peer.citizen_id, bill, 'yes', 's-peer');
    expect(await secret(peer)).toEqual([]);

    await setInterests(w.pool, teller, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    await setGrudge(w.pool, teller.citizen_id, w.governor, w.vt);
    await seedCampaign(w, teller.citizen_id, 3, 30);
    w.choose = (options) => options.find((o) => o.kind === 'POL_BETRAY' && o.params.variant === 'secret') ?? null;
    w.vt = plus(w.vt, HOUR);
    await w.worker.drain();
    const act = (await w.pool.query<{ id: string; text: string; actor: string; option: DirOption }>(
      `SELECT id, text, actor_citizen_id AS actor, option FROM political_acts WHERE kind = 'POL_BETRAY'`,
    )).rows;
    const evs = (await w.pool.query(`SELECT result, blocked_reason, level, h, y, net, inputs->>'side' AS side, options FROM political_evaluations WHERE citizen_id = $1`, [teller.citizen_id])).rows;
    expect(act, JSON.stringify(evs)).toHaveLength(1);
    expect(act[0]!.actor).toBe(teller.citizen_id);
    expect(act[0]!.text).toMatch(/contou em público que (o governador|a governadora) ofereceu dinheiro a (ele|ela) em troca de um favor do cargo\.$/);
    const c = `dir:${act[0]!.id}`;
    const holders = await withTransaction(w.pool, (x) => politicalHolders(x));
    const mem = (await w.pool.query<{ citizen_id: string; source: string; moral_weight: number }>(`SELECT citizen_id, source, moral_weight FROM memories WHERE caused_by = $1`, [c])).rows;
    expect(mem).toHaveLength(holders.length - 1);
    expect(mem.map((m) => m.citizen_id)).not.toContain(teller.citizen_id);
    for (const m of mem) expect(m).toMatchObject({ source: `public:${c}`, moral_weight: -3 });
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE caused_by = $1`, [c])).rows).toEqual([{ kind: 'broken', weight: -4 }]);
    const press = await withTransaction(w.pool, (x) => pressFacts(x, plus(w.vt, -48 * HOUR), 'o senhor'));
    expect(press.find((f) => f.key === `dir_leak:${act[0]!.id}`)).toBeDefined();
    // O segredo não rompe o acordo de voto (só a traição de voto rompe).
    expect(await count(w.pool, `SELECT count(*) AS n FROM commitments WHERE debtor_ref = $1 AND status = 'open'`, [`citizen:${teller.citizen_id}`])).toBe(1);
    // Contado, não se conta de novo.
    expect(await secret(teller)).toEqual([]);
    await effectsTraceToActs(w.pool);
  });

  it('R1, R2 e R12: a traição de voto só existe se o acordo segura o voto; rompida, a contrapartida cai; repetir não grava nada', async () => {
    const bill = await govBill(w, [{ kind: 'set_budget_shares', shares_bps: { security: 3500, health: 2500, education: 2000, infrastructure: 2000 } }], 'Mais segurança');
    const full = { ...bill, effects: [{ kind: 'set_budget_shares', shares_bps: { security: 3500, health: 2500, education: 2000, infrastructure: 2000 } }] as BillEffect[] };
    // A contrapartida do governador (secretaria) e o voto `yes` ligado a ela.
    const { vow, appoint } = await dealWithOffer(w, voter.citizen_id, bill, 'yes', 's');
    const theta = GOV.voteWeights.theta;
    const deal = GOV.voteWeights.deal + GOV.offerAppoint;
    const t = await triggerOf(w, bill.id);
    const betray = async () => (await optionsFor(w, voter.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).filter((o) => o.kind === 'POL_BETRAY' && o.params.variant === 'vote');
    // R1: ele votaria sim mesmo sem o acordo (S − A ≥ θ): romper não mudaria o voto, então não é opção.
    expect(await tuneS(w, voter, full, theta + deal, theta + deal + 2000)).toBe(true);
    expect(voteOf((await termsOf(w, voter, full, w.vt)).S - deal, theta)).toBe('yes');
    expect(await betray()).toEqual([]);
    // O acordo segura o voto (com ele sim, sem ele não): é opção, com a contrapartida nos parâmetros.
    expect(await tuneS(w, voter, full, theta, theta + deal - 1)).toBe(true);
    const terms = await termsOf(w, voter, full, w.vt);
    expect(terms.vote).toBe('yes');
    expect(voteOf(terms.S - deal, theta)).not.toBe('yes');
    const opts = await betray();
    expect(opts).toHaveLength(1);
    expect(opts[0]!.params).toMatchObject({ variant: 'vote', commitment_id: vow, counterpart_id: appoint, position: 'yes', bill_number: bill.number });

    // R12: executado, o `vote` fica broken e a contrapartida cancelled (sem carma), as duas pelo ato.
    const run = (actId: string) =>
      withTransaction(w.pool, async (c) => {
        const deps = { cfg: w.cfg, gov: GOV, rel: REL };
        const actorH = (await politicalHolders(c, voter.citizen_id))[0]!;
        await lockActCitizens(c, opts[0]!, voter.citizen_id);
        return applyAct({ client: c, deps, option: opts[0]!, actor: actorH, facts: await loadTriggerFacts(c, t, w.vt), contact: null, actId, eventId: randomUUID(), at: w.vt, now: new Date() }, 'texto');
      });
    const actId = randomUUID();
    const eff = await run(actId);
    expect(eff.broken).toBe(vow);
    const ev = (await w.pool.query<{ commitment_id: string; status: string; verified_by: string }>(
      `SELECT commitment_id, status, verified_by FROM commitment_events WHERE commitment_id = ANY($1::uuid[]) ORDER BY status`,
      [[vow, appoint]],
    )).rows;
    expect(ev).toEqual([
      { commitment_id: vow, status: 'broken', verified_by: `dir:${actId}` },
      { commitment_id: appoint, status: 'cancelled', verified_by: `dir:${actId}` },
    ]);
    expect((await w.pool.query(`SELECT actor_id, kind, weight FROM karma_entries WHERE caused_by = ANY($1::text[]) ORDER BY kind`, [[`commitment:${vow}`, `commitment:${appoint}`]])).rows).toEqual([
      { actor_id: voter.citizen_id, kind: 'commitment_broken', weight: -4 },
    ]);
    // A contrapartida não pode mais ser cobrada (só compromisso aberto vira POL_COLLECT).
    expect(await count(w.pool, `SELECT count(*) AS n FROM commitments WHERE id = $1 AND status = 'open'`, [appoint])).toBe(0);
    // R2: o mesmo ato com o acordo já resolvido falha e a transação inteira volta (nada gravado).
    const karmaBefore = await count(w.pool, 'SELECT count(*) AS n FROM karma_entries');
    const eventsBefore = await count(w.pool, 'SELECT count(*) AS n FROM commitment_events');
    await expect(run(randomUUID())).rejects.toThrow(/já não está aberto/);
    expect(await count(w.pool, 'SELECT count(*) AS n FROM karma_entries')).toBe(karmaBefore);
    expect(await count(w.pool, 'SELECT count(*) AS n FROM commitment_events')).toBe(eventsBefore);
  });
});

// ---------------------------------------------------------------------------------------------
// DIR-A1: barrar o projeto do governador
// ---------------------------------------------------------------------------------------------

describe('DIR-A1 (barrar): o mercado fecha votos contra a alta do imposto e a sessão rejeita', () => {
  let w: World;

  beforeAll(async () => {
    w = await makeWorld('dir02_a1');
    // Só o lobby que pede `não` sai (o resto dos candidatos fica em NOOP): o cenário é o do bloco.
    w.choose = (options) => options.find((o) => o.kind === 'POL_LOBBY' && o.params.channel === 'npc' && o.params.desired === 'no') ?? null;
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('o projeto entra em votação; os afetados são candidatos e fazem lobby; a S rejeita só por causa dos votos comprometidos', async () => {
    const mercado = await deputies(w.pool, 'mercado');
    for (const d of mercado) await setInterests(w.pool, d, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    const bill = await govBill(w, CONSUMPTION_UP, 'Imposto sobre consumo maior');
    const billFull = { ...bill, effects: CONSUMPTION_UP };
    // Dois deputados de fora do mercado indecisos (S entre −θ e θ + w_deal: o acordo sem contrapartida vira o voto).
    const theta = GOV.voteWeights.theta;
    let undecided = 0;
    for (const d of (await deputies(w.pool)).filter((x) => x.party_code !== 'mercado')) {
      if (undecided >= 2) break;
      if (await tuneInto(w, d, billFull, -theta + 1, GOV.voteWeights.deal - theta)) undecided++;
    }
    expect(undecided).toBe(2);
    w.vt = plus(w.vt, HOUR);
    await cycle(w);

    // Os afetados (I ≤ −700) foram candidatos.
    const sel = (await w.pool.query<{ candidates: { citizen_id: string; D: number }[] }>(`SELECT s.candidates FROM political_selections s JOIN political_triggers t ON t.seq = s.trigger_seq WHERE t.bill_id = $1`, [bill.id])).rows[0]!;
    const candidates = new Set(sel.candidates.map((c) => c.citizen_id));
    for (const d of mercado) expect(candidates.has(d.citizen_id), d.office_code).toBe(true);
    for (const d of mercado) expect((await termsOf(w, d, billFull, w.vt)).I).toBeLessThanOrEqual(-700);

    const lobbies = (await w.pool.query<{ id: string; actor_citizen_id: string; stance: string; option: DirOption }>(`SELECT id, actor_citizen_id, stance, option FROM political_acts WHERE kind = 'POL_LOBBY'`)).rows;
    expect(lobbies.length).toBeGreaterThan(0);
    for (const l of lobbies) expect(l).toMatchObject({ stance: 'hostile', option: { params: { desired: 'no', channel: 'npc' } } });
    expect(Math.max(...lobbies.map((l) => (l.option.params.targets as string[]).length))).toBe(2);
    const vows = (await w.pool.query<{ id: string; debtor_ref: string; creditor_ref: string; caused_by: string }>(
      `SELECT id, debtor_ref, creditor_ref, caused_by FROM commitments WHERE object->>'kind' = 'vote' AND object->>'bill_ref' = $1 AND object->>'position' = 'no' AND status = 'open'`,
      [String(bill.number)],
    )).rows;
    expect(vows.length).toBeGreaterThan(0);
    const byAct = new Map(lobbies.map((l) => [`dir:${l.id}`, l]));
    for (const v of vows) {
      const l = byAct.get(v.caused_by)!;
      expect(l).toBeDefined();
      expect(v.creditor_ref).toBe(`citizen:${l.actor_citizen_id}`);
    }
    const lobbied = new Set(vows.map((v) => v.debtor_ref.slice('citizen:'.length)));

    // O placar: com os acordos rejeita, sem eles passaria. Só os deputados de fora dos acordos têm a relação
    // ajustada (a população muda a cada banco novo); os lobbiados ficam como o lobby os deixou.
    const deadline = new Date((await w.pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [bill.id])).rows[0]!.d);
    const all = await deputies(w.pool);
    // Os de fora do mercado primeiro (o mercado é o bloco do cenário).
    const free = all.filter((d) => !lobbied.has(d.citizen_id)).sort((a, b) => Number(a.party_code === 'mercado') - Number(b.party_code === 'mercado'));
    const tally = async () => {
      let withDeals = 0;
      let without = 0;
      const vote: Record<string, string> = {};
      for (const d of all) {
        const t = await termsOf(w, d, billFull, deadline);
        const wo = voteOf(t.S - t.A, theta);
        withDeals += t.vote === 'yes' ? 1 : t.vote === 'no' ? -1 : 0;
        without += wo === 'yes' ? 1 : wo === 'no' ? -1 : 0;
        vote[d.citizen_id] = wo;
      }
      return { withDeals, without, vote };
    };
    let t = await tally();
    expect(t.without - t.withDeals).toBeGreaterThanOrEqual(1);
    // O placar do ADR (8 a 7 a favor sem os acordos): os lobbiados que, sem o acordo, votariam sim
    // (S entre θ e w_deal − θ, o acordo de não ainda vira o voto).
    for (const d of all.filter((x) => lobbied.has(x.citizen_id))) {
      if (t.without >= 1) break;
      let kept = false;
      for (const pts of [30, 100]) {
        await setRelation(w.pool, d.citizen_id, w.governor, pts, w.vt);
        const x = await termsOf(w, d, billFull, deadline);
        if (voteOf(x.S - x.A, theta) === 'yes' && x.vote === 'no') {
          kept = true;
          break;
        }
      }
      if (!kept) await setRelation(w.pool, d.citizen_id, w.governor, 0, w.vt);
      t = await tally();
    }
    const tried = new Set<string>();
    for (let i = 0; i < 40 && !(t.withDeals <= 0 && t.without >= 1); i++) {
      const up = t.without < 1;
      const pick = free.find((d) => !tried.has(`${d.citizen_id}:${up}`) && (up ? t.vote[d.citizen_id] !== 'yes' : t.vote[d.citizen_id] !== 'no'));
      if (!pick) break;
      tried.add(`${pick.citizen_id}:${up}`);
      // Relação com o governador (±300 em S) e o interesse no imposto (±250): o voto dele vira o necessário.
      await setRelation(w.pool, pick.citizen_id, w.governor, up ? 100 : -100, w.vt);
      await setInterests(w.pool, pick, [{ sector: 'taxes', stance: up ? 1 : -1, weight: 1000 }]);
      t = await tally();
    }
    expect(t.withDeals, JSON.stringify(t)).toBeLessThanOrEqual(0);
    expect(t.without, JSON.stringify(t)).toBeGreaterThanOrEqual(1);

    w.vt = deadline;
    const session = await withTransaction(w.pool, (c) => closeBillSession(c, REL, GOV, bill.id, deadline));
    expect(session?.status).toBe('rejected');
    const ev = (await w.pool.query<{ status: string }>(`SELECT status FROM bill_events WHERE bill_id = $1 ORDER BY seq DESC LIMIT 1`, [bill.id])).rows[0];
    expect(ev?.status).toBe('rejected');
    // Cada voto comprometido tem a cadeia: voto → acordo (dir:<ato>) → ato → avaliação → gatilho do projeto.
    const votes = (await w.pool.query<{ deputy_citizen_id: string; vote: string; inputs: VoteInputs }>(`SELECT deputy_citizen_id, vote, inputs FROM bill_votes WHERE bill_id = $1`, [bill.id])).rows;
    for (const v of votes.filter((x) => lobbied.has(x.deputy_citizen_id))) {
      expect(v.vote).toBe('no');
      expect(v.inputs.A).toBeLessThan(0);
      for (const id of v.inputs.deals_counted) {
        const chain = (
          await w.pool.query<{ source_key: string; bill_id: string }>(
            `SELECT t.source_key, t.bill_id FROM commitments c
               JOIN political_acts a ON 'dir:' || a.id = c.caused_by
               JOIN political_evaluations e ON e.seq = a.evaluation_seq
               JOIN political_triggers t ON t.seq = e.trigger_seq
              WHERE c.id = $1`,
            [id],
          )
        ).rows[0];
        expect(chain).toMatchObject({ bill_id: bill.id });
        expect(chain!.source_key).toMatch(/^bill_event:\d+$/);
      }
    }
    await effectsTraceToActs(w.pool);
  });
});

// ---------------------------------------------------------------------------------------------
// DIR-A2: trair o acordo e vazar
// ---------------------------------------------------------------------------------------------

const A2_SHARES: BillEffect[] = [{ kind: 'set_budget_shares', shares_bps: { security: 3000, health: 2500, education: 2000, infrastructure: 2500 } }];

describe('DIR-A2 (trair): o deputado do acordo com o governador rompe e depois vaza', () => {
  let w: World;
  let actor: Deputy;
  let vow: string;
  let first: { id: string; number: number };
  let factCause: string;

  beforeAll(async () => {
    w = await makeWorld('dir02_a2');
    actor = (await deputies(w.pool, 'mercado'))[0]!;
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('N2 → N3 com o sorteio passando: POL_BETRAY quebra o acordo (verified_by dir:<ato>), carma −4, e o acordo sai de A', async () => {
    // O deputado aceitou o pedido do governador: `vote yes` aberto num projeto dele em votação. O projeto
    // não mexe na segurança (a área do mercado, P = 0): sem o acordo ele não votaria sim (R1).
    first = await govBill(w, A2_SHARES, 'Mais obras');
    // Com a secretaria de contrapartida (A = w_deal + contrapartida): é o acordo que segura o voto sim.
    let appoint: string;
    ({ vow, appoint } = await dealWithOffer(w, actor.citizen_id, first, 'yes', 'a2'));
    const firstFull = { ...first, effects: A2_SHARES };
    const deal = GOV.voteWeights.deal + GOV.offerAppoint;
    expect((await termsOf(w, actor, firstFull, w.vt)).A).toBe(deal);
    // Ele sabe de um fato negativo do governador (um compromisso que o governador quebrou com ele).
    factCause = `commitment:${randomUUID()}`;
    await writeMemory(w.pool, {
      citizen_id: actor.citizen_id,
      kind: 'episodic',
      content: 'Ele não cumpriu o que me prometeu.',
      source: 'witnessed',
      importance: 6,
      subject_ref: `citizen:${w.governor}`,
      predicate: 'commitment_outcome',
      caused_by: factCause,
      virtual_time: w.vt.toISOString(),
      moral_weight: -4,
    });
    // O novo projeto do governador fere o setor dele (I = −1000) e a relação cai para `bad`.
    await setInterests(w.pool, actor, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    await setGrudge(w.pool, actor.citizen_id, w.governor, w.vt);
    // A escada já subiu até o N2 há mais de 24 h (DIR-T04 cobre a subida); o sorteio do N3 guardado passa.
    await seedCampaign(w, actor.citizen_id, 2, 30);
    // R1: o acordo segura o voto (com ele, sim; sem ele, não), então rompê-lo muda o voto de fato.
    const held = await termsOf(w, actor, firstFull, w.vt);
    expect(held.vote).toBe('yes');
    expect(voteOf(held.S - deal, GOV.voteWeights.theta)).not.toBe('yes');
    w.vt = plus(w.vt, HOUR);
    await govBill(w, CONSUMPTION_UP, 'Imposto sobre consumo maior');
    w.choose = only('POL_BETRAY');
    w.vt = plus(w.vt, HOUR);
    await cycle(w);

    const ev = (await w.pool.query<{ level: number; net: number; options: DirOption[]; inputs: { campaign_step: string; band: string } }>(
      `SELECT level, net, options, inputs FROM political_evaluations WHERE citizen_id = $1`,
      [actor.citizen_id],
    )).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0]!.inputs.campaign_step).toBe('up');
    expect(ev[0]!.level).toBe(3);
    expect(ev[0]!.net).toBeGreaterThanOrEqual(450);
    expect(ev[0]!.inputs.band).toBe('bad');
    const kinds = ev[0]!.options.map((o) => `${o.kind}:${o.level}`);
    expect(kinds).toContain('POL_BETRAY:3');
    expect(kinds).toContain('POL_LEAK:2');
    const act = (await w.pool.query<{ id: string; text: string; tier: string; option: DirOption }>(`SELECT id, text, tier, option FROM political_acts WHERE actor_citizen_id = $1`, [actor.citizen_id])).rows;
    expect(act).toHaveLength(1);
    expect(act[0]!.option).toMatchObject({ kind: 'POL_BETRAY', params: { variant: 'vote', commitment_id: vow, bill_number: first.number } });
    expect(act[0]!.tier).toBe('high');
    expect(act[0]!.text).toContain(`PL ${first.number}`);
    const broken = (await w.pool.query(`SELECT status, verified_by FROM commitment_events WHERE commitment_id = $1`, [vow])).rows;
    expect(broken).toEqual([{ status: 'broken', verified_by: `dir:${act[0]!.id}` }]);
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE actor_id = $1 AND caused_by = $2`, [actor.citizen_id, `commitment:${vow}`])).rows).toEqual([
      { kind: 'commitment_broken', weight: -4 },
    ]);
    // R12: a secretaria que o governador devia ao traidor cai junto (cancelled, pelo mesmo ato, sem carma).
    expect((await w.pool.query(`SELECT status, verified_by FROM commitment_events WHERE commitment_id = $1`, [appoint])).rows).toEqual([{ status: 'cancelled', verified_by: `dir:${act[0]!.id}` }]);
    expect(await count(w.pool, `SELECT count(*) AS n FROM karma_entries WHERE caused_by = $1`, [`commitment:${appoint}`])).toBe(0);
    // Na sessão, o acordo não conta mais em A (o voto continua saindo da S; o diretor não escreve voto).
    const after = await termsOf(w, actor, firstFull, w.vt);
    expect(after.A).toBe(0);
    expect(after.deals_counted).toEqual([]);
    expect(await count(w.pool, 'SELECT count(*) AS n FROM bill_votes')).toBe(0);
  });

  it('na avaliação seguinte, o vazamento: memória `public` com o mesmo peso nos titulares, pauta da imprensa e da assessoria', async () => {
    const holders = await withTransaction(w.pool, (c) => politicalHolders(c));
    // Um titular fora do partido do governador, sem par com ele: o M da reputação conhecida cai.
    const gov = (await withTransaction(w.pool, (c) => governorNow(c)))!;
    const observer = holders.find((h) => h.citizen_id !== actor.citizen_id && h.party.code !== gov.party_code)!;
    const before = await withTransaction(w.pool, (c) => reputationScore(c, REL, observer.citizen_id, w.governor, w.vt));
    // Outro projeto que fere o setor dele, depois do cooldown de 12 h.
    w.vt = plus(w.vt, 13 * HOUR);
    await govBill(w, [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 2000 }], 'Imposto de renda de 20%');
    w.choose = only('POL_LEAK');
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const leak = (await w.pool.query<{ id: string; text: string; tier: string; option: DirOption }>(`SELECT id, text, tier, option FROM political_acts WHERE kind = 'POL_LEAK'`)).rows;
    expect(leak).toHaveLength(1);
    expect(leak[0]!.option.params).toMatchObject({ fact_cause: factCause, fact: 'broken_deal', moral_weight: -4 });
    expect(leak[0]!.text).toMatch(/contou em público que o governador não cumpriu um acordo que fez com (ele|ela)\.$/);
    const cause = `dir:${leak[0]!.id}`;
    const mem = (await w.pool.query<{ citizen_id: string; source: string; subject_ref: string; moral_weight: number; content: string }>(
      `SELECT citizen_id, source, subject_ref, moral_weight, content FROM memories WHERE caused_by = $1`,
      [cause],
    )).rows;
    expect(mem).toHaveLength(holders.length - 1);
    expect(mem.map((m) => m.citizen_id)).not.toContain(actor.citizen_id);
    for (const m of mem) expect(m).toMatchObject({ source: `public:${cause}`, subject_ref: `citizen:${w.governor}`, moral_weight: -4, content: leak[0]!.text });
    const after = await withTransaction(w.pool, (c) => reputationScore(c, REL, observer.citizen_id, w.governor, w.vt));
    expect(after).toBeLessThan(before);
    // Custo: carma −2 e trust −5 dos titulares do partido do governador sobre quem vazou.
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE caused_by = $1`, [cause])).rows).toEqual([{ kind: 'leak', weight: -2 }]);
    const party = holders.filter((h) => h.party.code === gov.party_code && h.citizen_id !== actor.citizen_id);
    const trust = (await w.pool.query<{ subject_id: string; object_id: string; d_trust: number; source: string }>(`SELECT subject_id, object_id, d_trust, source FROM relationship_entries WHERE caused_by = $1`, [cause])).rows;
    expect(trust.map((r) => r.subject_id).sort()).toEqual(party.map((h) => h.citizen_id).sort());
    for (const r of trust) expect(r).toMatchObject({ object_id: actor.citizen_id, d_trust: -5000, source: 'politics' });
    // A imprensa e a assessoria enxergam (fato `dir_leak`, assunto `dir:<ato>`).
    const press = await withTransaction(w.pool, (c) => pressFacts(c, plus(w.vt, -48 * HOUR), 'o senhor'));
    expect(press.find((f) => f.key === `dir_leak:${leak[0]!.id}`)?.body).toBe(`${leak[0]!.text} O que o senhor tem a dizer sobre isso?`);
    const topics = await withTransaction(w.pool, (c) => briefingTopics(c, w.vt));
    expect(topics.find((x) => x.key === 'dir_leak')).toMatchObject({ subject: cause, office: 'state.vice_governor' });
    // O mesmo fato não vaza de novo (nem por outro).
    const t = (await w.pool.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM political_triggers ORDER BY seq DESC LIMIT 1`)).rows[0]!;
    expect((await optionsFor(w, actor.citizen_id, t, { side: 'hostile', hostileLevel: 3 })).map((o) => o.kind)).not.toContain('POL_LEAK');
    await effectsTraceToActs(w.pool);
  });
});

// ---------------------------------------------------------------------------------------------
// DIR-A4: avançar, aliado
// ---------------------------------------------------------------------------------------------

describe('DIR-A4 (aliado): o deputado do partido do governador barra o corte da oposição e propõe o contrário', () => {
  let w: World;
  let ally: Deputy;
  /** Corte da infraestrutura de 20% para 12,25% (I = −600 para quem quer mais infraestrutura). */
  const CUT: BillEffect[] = [{ kind: 'set_budget_shares', shares_bps: { security: 3000, health: 3000, education: 2775, infrastructure: 1225 } }];

  beforeAll(async () => {
    w = await makeWorld('dir02_a4');
    ally = (await deputies(w.pool, 'renova'))[0]!;
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  async function oppositionBill(title: string): Promise<{ id: string; number: number }> {
    const author = (await deputies(w.pool, 'popular'))[0]!;
    const b = await withTransaction(w.pool, (c) => openBill(c, GOV, { authorRef: `mandate:${author.mandate_id}`, title, effects: CUT, at: w.vt, causedBy: `event:${randomUUID()}` }));
    await withTransaction(w.pool, (c) => setBillPosition(c, { citizenId: w.governor, billId: b.id, position: -1, at: w.vt, causedBy: `event:${randomUUID()}` }));
    return b;
  }

  it('admired: POL_LOBBY contra o projeto da oposição e, na avaliação seguinte, POL_PROPOSE_BILL com o efeito oposto; nada hostil', async () => {
    await setInterests(w.pool, ally, [{ sector: 'infrastructure', stance: 1, weight: 1000 }]);
    await setRelation(w.pool, ally.citizen_id, w.governor, 100, w.vt);
    const a = await oppositionBill('Corte nas obras');
    const aFull = { ...a, effects: CUT };
    // Um deputado indeciso para o pedido de `não` (sem acordo, sim; com o acordo, não).
    const theta = GOV.voteWeights.theta;
    let tuned = false;
    for (const d of (await deputies(w.pool)).filter((x) => x.citizen_id !== ally.citizen_id)) {
      if (await tuneInto(w, d, aFull, -theta + 1, GOV.voteWeights.deal - theta)) {
        tuned = true;
        break;
      }
    }
    expect(tuned).toBe(true);
    w.choose = only('POL_LOBBY:npc');
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const ev = (await w.pool.query<{ y: number; h: number; options: DirOption[]; inputs: { D: number; I: number; band: string; side: string } }>(
      `SELECT y, h, options, inputs FROM political_evaluations WHERE citizen_id = $1 ORDER BY seq`,
      [ally.citizen_id],
    )).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0]!.inputs).toMatchObject({ I: -600, D: -720, band: 'admired', side: 'support' });
    expect(ev[0]!.y).toBe(832);
    expect(ev[0]!.options.map((o) => o.kind)).toEqual(expect.arrayContaining(['POL_LOBBY', 'POL_PROPOSE_BILL']));
    for (const o of ev[0]!.options) expect(o.stance).toBe('support');
    const lobby = (await w.pool.query<{ option: DirOption; stance: string }>(`SELECT option, stance FROM political_acts WHERE actor_citizen_id = $1`, [ally.citizen_id])).rows;
    expect(lobby).toHaveLength(1);
    expect(lobby[0]).toMatchObject({ stance: 'support', option: { kind: 'POL_LOBBY', params: { desired: 'no', channel: 'npc', bill_number: a.number } } });

    // Outro corte da oposição, depois do cooldown: agora o contra-projeto.
    w.vt = plus(w.vt, 13 * HOUR);
    const b = await oppositionBill('Mais um corte nas obras');
    w.choose = only('POL_PROPOSE_BILL');
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const prop = (await w.pool.query<{ id: string; text: string; stance: string; tier: string; option: DirOption }>(
      `SELECT id, text, stance, tier, option FROM political_acts WHERE actor_citizen_id = $1 AND kind = 'POL_PROPOSE_BILL'`,
      [ally.citizen_id],
    )).rows;
    expect(prop).toHaveLength(1);
    expect(prop[0]).toMatchObject({ stance: 'support', tier: 'support' });
    expect(prop[0]!.option.params.against_bill).toBe(b.number);
    const counter = (await w.pool.query<{ number: number; author_ref: string; title: string; effects: BillEffect[]; status: string; caused_by: string }>(
      `SELECT number, author_ref, title, effects, status, caused_by FROM bills WHERE caused_by = $1`,
      [`dir:${prop[0]!.id}`],
    )).rows;
    expect(counter).toHaveLength(1);
    expect(counter[0]).toMatchObject({ author_ref: `mandate:${ally.mandate_id}`, status: 'voting', title: prop[0]!.option.params.title });
    const shares = (counter[0]!.effects[0] as Extract<BillEffect, { kind: 'set_budget_shares' }>).shares_bps;
    expect(shares.infrastructure).toBeGreaterThan(2000); // o oposto do corte
    expect(prop[0]!.text).toContain(`contra o PL ${b.number}`);
    expect(await count(w.pool, `SELECT count(*) AS n FROM bill_events WHERE caused_by = $1 AND status = 'voting'`, [`dir:${prop[0]!.id}`])).toBe(1);
    // O contra-projeto entra no ciclo normal: o próximo tick já o vê como fato.
    await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_triggers t JOIN bills b ON b.id = t.bill_id WHERE b.number = $1`, [counter[0]!.number])).toBe(1);
    // Nenhum ato hostil dele.
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_acts WHERE actor_citizen_id = $1 AND stance = 'hostile'`, [ally.citizen_id])).toBe(0);
    await effectsTraceToActs(w.pool);
  });

  it('hated (Gr = 0): Y = 532 contra H = 300, o apoio pelo interesse continua, mas POL_TIP nunca é oferecido', async () => {
    await setRelation(w.pool, ally.citizen_id, w.governor, -100, w.vt);
    w.vt = plus(w.vt, 13 * HOUR);
    await oppositionBill('Terceiro corte nas obras');
    w.choose = () => null;
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const ev = (await w.pool.query<{ y: number; h: number; options: DirOption[]; inputs: { band: string; side: string; trigger: { source_key: string } } }>(
      `SELECT y, h, options, inputs FROM political_evaluations WHERE citizen_id = $1 ORDER BY seq DESC LIMIT 1`,
      [ally.citizen_id],
    )).rows[0]!;
    expect(ev.inputs).toMatchObject({ band: 'hated', side: 'support' });
    expect(ev.y).toBe(532);
    expect(ev.h).toBe(300);
    expect(ev.options.length).toBeGreaterThan(0);
    for (const o of ev.options) expect(o.stance).toBe('support');
    expect(ev.options.map((o) => o.kind)).not.toContain('POL_TIP');
    // O aviso de aliado exige `good` ou `admired`: com ele alvo de um pedido hostil, hated não avisa e admired avisa.
    const source = (await w.pool.query<{ id: string }>(`SELECT id FROM political_acts ORDER BY virtual_time LIMIT 1`)).rows[0]!.id;
    const fake: TriggerRow = { seq: 0, source_key: `act:${source}`, kind: 'act', bill_id: null, detail: { act_id: source, targets: [ally.citizen_id] }, virtual_time: w.vt, caused_by: `dir:${source}` };
    const hated = await optionsFor(w, ally.citizen_id, fake, { side: 'support', supportLevel: 2 });
    expect(hated.map((o) => o.kind)).not.toContain('POL_TIP');
    await setRelation(w.pool, ally.citizen_id, w.governor, 100, w.vt);
    const admired = await optionsFor(w, ally.citizen_id, fake, { side: 'support', supportLevel: 2 });
    expect(admired.map((o) => o.kind)).toContain('POL_TIP');
  });

  it('R2, R9 e R10: contra-projeto recusado não grava nada; o segundo ator não propõe no mesmo PL; reprocessar não duplica', async () => {
    await setRelation(w.pool, ally.citizen_id, w.governor, 100, w.vt);
    w.vt = plus(w.vt, 13 * HOUR);
    const c = await oppositionBill('Quarto corte nas obras');
    const t = await triggerOf(w, c.id);
    // Outro deputado, de fora da oposição, também ferido pelo corte e aliado do governador.
    const second = (await deputies(w.pool)).find((d) => d.citizen_id !== ally.citizen_id && d.party_code === ally.party_code) ?? (await deputies(w.pool)).find((d) => d.citizen_id !== ally.citizen_id && d.party_code !== 'popular')!;
    await setInterests(w.pool, second, [{ sector: 'infrastructure', stance: 1, weight: 1000 }]);
    await setRelation(w.pool, second.citizen_id, w.governor, 100, w.vt);
    const proposes = async (d: Deputy, tr: TriggerRow) => (await optionsFor(w, d.citizen_id, tr, { side: 'support', supportLevel: 2 })).some((o) => o.kind === 'POL_PROPOSE_BILL');
    // Antes de qualquer contra-projeto, os dois poderiam propor.
    expect(await proposes(ally, t)).toBe(true);
    expect(await proposes(second, t)).toBe(true);

    // R2: o projeto é recusado na hora de abrir (aqui, o limite de projetos cai a 0 depois da escolha):
    // nada fica gravado, nem o ato nem a avaliação, e o job volta para nova tentativa.
    const gov: GovOptions = { ...GOV };
    const failing = new ActivityWorker(
      {
        pool: w.pool,
        clock: { now: () => w.vt },
        cfg: { ...loadActivityConfig({}), workers: { A: 0, B: 0, C: 0 } },
        logger: SILENT,
        politics: {
          cfg: w.cfg,
          gov,
          rel: REL,
          choose: (o) => {
            const hit = o.find((x) => x.kind === 'POL_PROPOSE_BILL') ?? null;
            if (hit) gov.openBillsMax = 0;
            return hit;
          },
        },
      },
      0,
    );
    const bills0 = await count(w.pool, 'SELECT count(*) AS n FROM bills');
    w.vt = plus(w.vt, HOUR);
    await failing.drain();
    const failed = (await w.pool.query<{ id: string; citizen_id: string }>(
      `SELECT id, citizen_id FROM activity_jobs WHERE kind = 'pol_eval' AND last_error LIKE '%contra-projeto recusado%'`,
    )).rows;
    expect(failed).toHaveLength(1);
    const refusedBy = failed[0]!.citizen_id;
    expect([ally.citizen_id, second.citizen_id]).toContain(refusedBy);
    // A nova tentativa (backoff vencido) ainda no mundo que recusa: a avaliação refeita não tem ato.
    await w.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE id = $1 AND status = 'pending'`, [failed[0]!.id]);
    await failing.drain();
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE id = $1 AND status = 'done'`, [failed[0]!.id])).toBe(1);
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_acts WHERE kind = 'POL_PROPOSE_BILL' AND option->'params'->>'against_bill' = $1`, [String(c.number)])).toBe(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_evaluations WHERE citizen_id = $1 AND trigger_seq = $2 AND result = 'act'`, [refusedBy, t.seq])).toBe(0);
    expect(await count(w.pool, 'SELECT count(*) AS n FROM bills')).toBe(bills0);
    // O projeto não fica travado por um contra-projeto fantasma: os dois ainda poderiam propor.
    expect(await proposes(ally, t)).toBe(true);
    expect(await proposes(second, t)).toBe(true);

    // Outro corte, no mundo normal: o contra-projeto sai e é um só; o outro ator não recebe a opção.
    w.vt = plus(w.vt, 13 * HOUR);
    const d = await oppositionBill('Quinto corte nas obras');
    w.choose = only('POL_PROPOSE_BILL');
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const prop = (await w.pool.query<{ id: string; actor: string }>(
      `SELECT id, actor_citizen_id AS actor FROM political_acts WHERE kind = 'POL_PROPOSE_BILL' AND option->'params'->>'against_bill' = $1`,
      [String(d.number)],
    )).rows;
    expect(prop).toHaveLength(1);
    const proposer = prop[0]!.actor;
    expect([ally.citizen_id, second.citizen_id]).toContain(proposer);
    const counter = (await w.pool.query<{ id: string; number: number }>(`SELECT id, number FROM bills WHERE caused_by = $1`, [`dir:${prop[0]!.id}`])).rows;
    expect(counter).toHaveLength(1);
    const tD = (await w.pool.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM political_triggers WHERE bill_id = $1 ORDER BY seq DESC LIMIT 1`, [d.id])).rows[0]!;
    const other = proposer === ally.citizen_id ? second : ally;
    expect(await proposes(other, tD)).toBe(false);

    // Reprocessar a mesma avaliação (o job do proponente de novo pendente) não duplica nada.
    const snapshot = async () =>
      Promise.all(
        ['political_acts', 'political_evaluations', 'bills', 'bill_events', 'memories', 'karma_entries', 'commitments', 'npc_proactive_messages'].map((tb) =>
          count(w.pool, `SELECT count(*) AS n FROM ${tb}`),
        ),
      );
    const before = await snapshot();
    await w.pool.query(
      `UPDATE activity_jobs SET status = 'pending', finished_at = NULL, not_before = now()
        WHERE id = (SELECT max(id) FROM activity_jobs WHERE kind = 'pol_eval' AND citizen_id = $1 AND status = 'done')`,
      [proposer],
    );
    await w.worker.drain();
    expect(await snapshot()).toEqual(before);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_eval' AND citizen_id = $1 AND status = 'pending'`, [proposer])).toBe(0);

    // R9: na assessoria, o contra-projeto é informado como tal, não como um pedido de apoio.
    await w.pool.query(
      `UPDATE bills SET voting_deadline_virtual = (SELECT min(voting_deadline_virtual) FROM bills WHERE status = 'voting') - interval '1 minute' WHERE id = $1`,
      [counter[0]!.id],
    );
    const topics = await withTransaction(w.pool, (x) => briefingTopics(x, w.vt));
    const topic = topics.find((x) => x.subject === `bill:${counter[0]!.id}:voting`);
    expect(topic?.key).toBe('dir_counter');
    expect(topic?.body).toContain(`como contraprojeto ao PL ${d.number}`);
    expect(topic?.body).not.toContain('pedindo o seu apoio');
    await effectsTraceToActs(w.pool);
  });
});

// ---------------------------------------------------------------------------------------------
// R7 da revisão do #130 (DIR-03): a ameaça de obstrução e os votos do próprio ator
// ---------------------------------------------------------------------------------------------

describe('mundo R7: obstrução só com o ator contra e sem promessa de voto ao governador', () => {
  let w: World;
  let mercado: Deputy[];
  let others: Deputy[];

  beforeAll(async () => {
    w = await makeWorld('dir03_r7');
    mercado = await deputies(w.pool, 'mercado');
    others = (await deputies(w.pool)).filter((d) => d.party_code !== 'mercado');
    expect(mercado.length).toBeGreaterThanOrEqual(1);
    expect(others.length).toBeGreaterThanOrEqual(2);
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('R7 do #130 (DIR-03): a ameaça de obstrução exige o ator contra o projeto e nenhum `vote yes` dele com o governador', async () => {
    const actor = mercado[0]!;
    // Contra (D < 0): consumo de 8% para 20%. Com dois `no` fechados de outros, a ameaça é oferecida.
    const against = await govBill(w, [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 2000 }], 'Imposto sobre consumo de 20%');
    const tAgainst = await triggerOf(w, against.id);
    await voteVow(w, actor.citizen_id, others[0]!.citizen_id, against, 'no', 'r7a1');
    await voteVow(w, actor.citizen_id, others[1]!.citizen_id, against, 'no', 'r7a2');
    const offered = await optionsFor(w, actor.citizen_id, tAgainst, { side: 'hostile', hostileLevel: 3 });
    expect(offered.filter((o) => o.kind === 'POL_THREATEN' && o.params.variant === 'obstruct')).toHaveLength(1);
    // "Os meus" votos: o ator prometeu `yes` ao governador neste projeto. A ameaça sai da lista.
    await voteVow(w, w.governor, actor.citizen_id, against, 'yes', 'r7yes');
    const promised = await optionsFor(w, actor.citizen_id, tAgainst, { side: 'hostile', hostileLevel: 3 });
    expect(promised.filter((o) => o.kind === 'POL_THREATEN' && o.params.variant === 'obstruct')).toEqual([]);

    // A favor (D > 0): o corte do imposto de renda ajuda o Mercado. Dois `no` fechados não bastam.
    const favor = await govBill(w, [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 500 }], 'Imposto de renda de 5%');
    const tFavor = await triggerOf(w, favor.id);
    await voteVow(w, actor.citizen_id, others[0]!.citizen_id, favor, 'no', 'r7f1');
    await voteVow(w, actor.citizen_id, others[1]!.citizen_id, favor, 'no', 'r7f2');
    const pro = await optionsFor(w, actor.citizen_id, tFavor, { side: 'hostile', hostileLevel: 3 });
    expect(pro.filter((o) => o.kind === 'POL_THREATEN' && o.params.variant === 'obstruct')).toEqual([]);
  });

});
