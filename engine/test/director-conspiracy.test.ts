// Diretor político, DIR-04 (ADR 0015 §6.1, §6.3 item 4, §6.4): conspiração e avisos, sem LLM.
// POL_CONSPIRE no N4 (convite a outros titulares com Nh ≥ 450), a resposta do convidado no pol_eval
// dele (aceita com Nh ≥ 450 e trust no líder ≥ neutral), o bloco de votos `no`, `armed` com dois
// membros e o aviso de inteligência do chefe da segurança (`gov_security`). DIR-T18 (quem recusa
// fica sabendo e avisa), DIR-T15 (o N5 só depois do aviso entregue há 60 min reais) e DIR-T05 (o
// governador cede e a conspiração aborta). Os tetos do §19 (uma ativa, uma a cada 8 semanas).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadActivityConfig } from '../src/activity/config.js';
import { ActivityWorker } from '../src/activity/worker.js';
import { enqueueCommand } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import {
  bindPlayerGovernor,
  briefingTopics,
  closeBillSession,
  CHIEF_PHONE,
  governorContact,
  govOptions,
  proposeBill,
  proposeBillAsDeputy,
  seedGovernment,
  seedGovernorStaff,
  setBillPosition,
  STAFF_IDS,
  type BillEffect,
  type GovOptions,
} from '../src/domain/government/index.js';
import { DEFAULT_DIR_CONFIG, enqueueDirector, ensureDirectorCitizen, ensureDirectorPhones, type DirectorConfig, type DirOption } from '../src/domain/politics/index.js';
import {
  activeConspiracy,
  attackWarningReady,
  conspiracyRoom,
  decideInvite,
  lastWarningState,
  pendingWarning,
  shouldAbort,
  warningLockIds,
} from '../src/domain/politics/conspiracy.js';
import { ambitionBonus, chanceMilli, stepCampaign, type CampaignState } from '../src/domain/politics/rules.js';
import { politicalHolders, type Holder } from '../src/domain/politics/select.js';
import { ensureDirRulesVersion, saveCampaign } from '../src/domain/politics/store.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { lockCitizens, writeEntry } from '../src/domain/relations/repository.js';
import { knownReputation } from '../src/domain/relations/reputation.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HOUR = 3_600_000;
const MIN = 60_000;
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-05T10:00:00.000Z');
const GOV: GovOptions = govOptions();
const REL = DEFAULT_REL_CONFIG;
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const GOV_QBX = 'QBXDIR04';
const GOV_PHONE = '5557650004';
const ESCORT_RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const TIMEOUTS = { lockMs: 200, statementMs: 2000 };
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
/** Tetos folgados (os da DIR-01 têm teste próprio); convites para todos os elegíveis. */
const LOOSE: Partial<DirectorConfig> = { maxCandidates: 15, maxActsPerDay: 100, maxHostilePerDay: 100, maxActsPerRealH: 1000, msgIntervalS: 0, conspiracyInvites: 15 };
const consumption = (bps: number): BillEffect[] => [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: bps }];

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

const only =
  (...kinds: string[]): Chooser =>
  (options) => {
    for (const k of kinds) {
      const hit = options.find((o) => o.kind === k);
      if (hit) return hit;
    }
    return null;
  };

const HOLDER_TEMPER = { temper: 60, grudge: 50, loyalty: 30, warmth: 30, trust_baseline: 50 };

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
  // Sem interesses de ninguém: só quem o cenário escolhe tem participação forte no projeto.
  await pool.query('DELETE FROM npc_interests');
  await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOV_QBX, eventId: randomUUID(), virtualTime: SEED_VT }));
  const governor = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
  await pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'player.loaded', $2, now(), $3, 'test:dir')`, [
    randomUUID(),
    JSON.stringify({ citizenid: GOV_QBX, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 }),
    PLAY_VT,
  ]);
  await ensureDirectorCitizen(pool);
  await ensureDirectorPhones(pool);
  const w = { db, pool, governor, vt: PLAY_VT, tick: 1n, cfg: { ...DEFAULT_DIR_CONFIG, enabled: true, ...LOOSE }, choose: () => null } as unknown as World;
  w.worker = new ActivityWorker(
    {
      pool,
      clock: { now: () => w.vt },
      cfg: { ...loadActivityConfig({}), workers: { A: 0, B: 0, C: 0 } },
      logger: SILENT,
      politics: { cfg: w.cfg, gov: GOV, rel: REL, choose: (o) => w.choose(o) },
    },
    0,
  );
  return w;
}

async function cycle(w: World): Promise<void> {
  await withTransaction(w.pool, (c) => enqueueDirector({ client: c, virtualTime: w.vt, causedBy: `tick:test:${w.tick}`, tickNo: w.tick++ }, w.cfg, TIMEOUTS));
  await w.worker.drain();
}

const count = async (pool: Pool, sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

async function govBill(w: World, effects: BillEffect[], title: string): Promise<{ id: string; number: number }> {
  const r = await withTransaction(w.pool, (c) => proposeBill(c, GOV, { citizenId: w.governor, title, effects, at: w.vt, causedBy: `event:${randomUUID()}` }));
  if (!r.ok) throw new Error(`proposta recusada: ${r.reason}`);
  return { id: r.bill_id, number: r.number };
}

async function setInterests(pool: Pool, h: Pick<Holder, 'citizen_id' | 'office_code'>, rows: { sector: string; stance: 1 | -1; weight: number; ambition?: number }[]): Promise<void> {
  await pool.query('DELETE FROM npc_interests WHERE citizen_id = $1', [h.citizen_id]);
  for (const r of rows) {
    await pool.query(
      `INSERT INTO npc_interests (citizen_id, sector, stance, weight, ambition, region_code, caused_by) VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
      [h.citizen_id, r.sector, r.stance, r.weight, r.ambition ?? 500, `seed:gov:interests:${h.office_code}`],
    );
  }
}

async function setTemper(pool: Pool, citizen: string, t: Partial<typeof HOLDER_TEMPER>): Promise<void> {
  await pool.query(`UPDATE citizens SET traits = jsonb_set(traits, '{temperament}', $2::jsonb) WHERE id = $1`, [
    citizen,
    JSON.stringify({ v: REL.rules.temperamentVersion, ...HOLDER_TEMPER, ...t }),
  ]);
}

let relSeq = 0;
/**
 * Par observador → alvo: afeto e confiança em `pts` pontos, raiva e rancor em `heat` pontos. A faixa da
 * reputação sai do afeto e da confiança (±30 dá good/bad); o tom (Gr) sai da raiva e do rancor.
 */
async function setPair(pool: Pool, observer: string, target: string, pts: number, at: Date, heat = 0): Promise<void> {
  const key = `dir04:${observer}:${relSeq++}`;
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

/** Campanha já no nível `level` há `sinceH` horas, com os sorteios até o N4 guardados passando (0). */
async function seedCampaign(w: World, citizen: string, level: number, sinceH: number): Promise<void> {
  await withTransaction(w.pool, async (c) => {
    const version = await ensureDirRulesVersion(c, w.cfg);
    await saveCampaign(c, {
      current: null,
      next: { level, level_since: plus(w.vt, -sinceH * HOUR), low_since: null, rolls: { '1': 0, '2': 0, '3': 0, '4': 0 } },
      citizenId: citizen,
      targetRef: `citizen:${w.governor}`,
      sourceKey: `test:${citizen}`,
      causedBy: `event:${randomUUID()}`,
      at: w.vt,
      rulesVersion: version,
    });
  });
}

/** Fecha o phone.send_message pela ponte (o resultado final que o N5 confere). */
async function finishCommand(pool: Pool, key: string, status: 'ok' | 'failed', completedAt: Date): Promise<void> {
  const result = { status, detail: status === 'ok' ? null : 'deadline_exceeded', data: {}, reported_at: completedAt.toISOString(), source: status === 'ok' ? 'bridge' : 'engine' };
  const r = await pool.query(`UPDATE bridge_commands SET status = $2, result = $3::jsonb, completed_at = $4 WHERE idempotency_key = $1 AND status = 'pending'`, [
    key,
    status,
    JSON.stringify(result),
    completedAt,
  ]);
  expect(r.rowCount).toBe(1);
}

/** Todo efeito com causa `dir:` leva a um ato (DIR-T13, agora com as tabelas da conspiração). */
async function effectsTraceToActs(pool: Pool): Promise<void> {
  const acts = new Set((await pool.query<{ id: string }>('SELECT id FROM political_acts')).rows.map((r) => r.id));
  const sources: [string, string][] = [
    ['commitments', 'caused_by'],
    ['memories', 'caused_by'],
    ['npc_proactive_messages', 'caused_by'],
    ['bridge_commands', 'caused_by'],
    ['karma_entries', 'caused_by'],
    ['conspiracies', 'caused_by'],
    ['conspiracy_members', 'caused_by'],
    ['conspiracy_events', 'caused_by'],
  ];
  for (const [table, col] of sources) {
    const rows = (await pool.query<{ c: string }>(`SELECT ${col} AS c FROM ${table} WHERE starts_with(${col}, 'dir:') AND ${col} !~ '^dir:trigger:'`)).rows;
    for (const r of rows) expect(acts.has(r.c.slice(4, 40)), `${table}: ${r.c}`).toBe(true);
  }
}

// ---------------------------------------------------------------------------------------------
// Regra pura
// ---------------------------------------------------------------------------------------------

describe('conspiração (regra pura)', () => {
  it('N4: chance min(300, Nh − 650); o vice soma trunc(100 × amb / 1000); abaixo de 650, nada', () => {
    expect(chanceMilli(4, 800)).toBe(150);
    expect(chanceMilli(4, 1000)).toBe(300);
    expect(chanceMilli(4, 640, 200, 90)).toBe(0);
    expect(ambitionBonus('vice_governor', 900)).toBe(90);
    expect(ambitionBonus('deputy', 900)).toBe(0);
    expect(chanceMilli(4, 800, 200, ambitionBonus('vice_governor', 900))).toBe(240);
    // Com o teto da DIR-04, a escada para no N4 (o N5 é da DIR-05).
    const at = new Date('2027-02-01T00:00:00Z');
    const n4: CampaignState = { level: 4, level_since: plus(at, -48 * HOUR), low_since: null, rolls: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } };
    expect(stepCampaign(n4, 1000, at, { stepDwellH: 24, hysteresis: 100 }, () => 0).step).toBe('hold');
  });

  it('convite: aceita com Nh ≥ 450 e trust no líder ≥ neutral; DIR-T05: aborta abaixo de 650 − 100', () => {
    const base = { active: true, governorIsPlayer: true };
    expect(decideInvite({ ...base, net: 450, trust: 'neutral' })).toEqual({ accept: true, reason: 'accepted' });
    expect(decideInvite({ ...base, net: 449, trust: 'trusting' })).toEqual({ accept: false, reason: 'low_hostility' });
    expect(decideInvite({ ...base, net: 900, trust: 'wary' })).toEqual({ accept: false, reason: 'distrust_leader' });
    expect(decideInvite({ ...base, net: 900, trust: 'distrust' }).accept).toBe(false);
    expect(decideInvite({ ...base, active: false, net: 900, trust: 'trusting' }).reason).toBe('closed');
    expect(shouldAbort(549, { hysteresis: 100 })).toBe(true);
    expect(shouldAbort(550, { hysteresis: 100 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Mundo K: a conspiração inteira (DIR-T18, DIR-T15, DIR-T05)
// ---------------------------------------------------------------------------------------------

describe('mundo K: conspiração, convite, bloco, aviso de inteligência e aborto', () => {
  let w: World;
  let leader: Holder;
  let member: Holder;
  let secretary: Holder;
  let bills: { id: string; number: number }[] = [];
  let actId = '';
  let conspiracyId = '';

  beforeAll(async () => {
    w = await makeWorld('dir04_k');
    const holders = await politicalHolders(w.pool);
    const market = holders.filter((h) => h.office_kind === 'deputy' && h.party.code === 'mercado');
    leader = market[0]!;
    member = market[1]!;
    secretary = holders.find((h) => h.office_kind === 'secretary')!;
    expect(secretary).toBeDefined();
    // O líder e o membro: a alta do consumo fere o setor deles, e a relação com o governador é ruim e quente.
    for (const h of [leader, member]) {
      await setInterests(w.pool, h, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
      await setPair(w.pool, h.citizen_id, w.governor, -30, w.vt, 95);
    }
    // O secretário: ferido pela mesma alta, magoado com o governador, mas com a relação good (afeto e
    // confiança altos), e sem confiança nenhuma no líder.
    await setInterests(w.pool, secretary, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    await setTemper(w.pool, secretary.citizen_id, { warmth: 0, loyalty: 0, temper: 100 });
    await setPair(w.pool, secretary.citizen_id, w.governor, 40, w.vt, 95);
    await setPair(w.pool, member.citizen_id, leader.citizen_id, 30, w.vt);
    await setPair(w.pool, secretary.citizen_id, leader.citizen_id, -60, w.vt);
    // O líder já no N3 há 30 h, com os sorteios guardados passando: sobe ao N4 na primeira avaliação.
    await seedCampaign(w, leader.citizen_id, 3, 30);
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('POL_CONSPIRE: no N4, convida os titulares com Nh ≥ 450; conspiração `forming`, carma −8, gatilho só dos convidados', async () => {
    // 1º fato: todos avaliam (ninguém age); o líder sobe ao N4; os outros ganham o Nh que o líder lê.
    bills.push(await govBill(w, consumption(2500), 'Imposto sobre consumo maior'));
    w.choose = () => null;
    await cycle(w);
    const lvl = (await w.pool.query<{ level: number }>(`SELECT level FROM political_campaigns WHERE citizen_id = $1 AND status = 'open'`, [leader.citizen_id])).rows[0];
    expect(lvl?.level).toBe(4);
    const nets = async (id: string) =>
      (await w.pool.query<{ net: number }>(`SELECT net FROM political_evaluations WHERE citizen_id = $1 ORDER BY seq DESC LIMIT 1`, [id])).rows[0]!.net;
    expect(await nets(member.citizen_id)).toBeGreaterThanOrEqual(450);
    expect(await nets(secretary.citizen_id)).toBeGreaterThanOrEqual(450);
    expect(await withTransaction(w.pool, (c) => knownReputation(c, REL, secretary.citizen_id, w.governor, w.vt))).toMatch(/^(good|admired)$/);

    // 2º fato, um dia depois: o líder conspira.
    w.vt = plus(w.vt, 25 * HOUR);
    bills.push(await govBill(w, consumption(2200), 'Imposto sobre consumo maior, de novo'));
    w.choose = only('POL_CONSPIRE');
    await cycle(w);
    const acts = (await w.pool.query<{ id: string; actor_citizen_id: string; stance: string; tier: string; target_ref: string; text: string; option: DirOption }>(
      `SELECT id, actor_citizen_id, stance, tier, target_ref, text, option FROM political_acts WHERE kind = 'POL_CONSPIRE'`,
    )).rows;
    expect(acts).toHaveLength(1);
    const act = acts[0]!;
    actId = act.id;
    expect(act).toMatchObject({ actor_citizen_id: leader.citizen_id, stance: 'hostile', tier: 'high', target_ref: `citizen:${w.governor}` });
    expect(act.option.level).toBe(4);
    const targets = act.option.params.targets as string[];
    expect(targets).toEqual(expect.arrayContaining([member.citizen_id, secretary.citizen_id]));
    expect(targets).not.toContain(leader.citizen_id);
    expect(act.text).toContain('conspiração');
    const c = (await w.pool.query(`SELECT id, status, leader_citizen_id, caused_by, formed_by_act FROM conspiracies`)).rows;
    expect(c).toHaveLength(1);
    conspiracyId = c[0].id;
    expect(c[0]).toMatchObject({ status: 'forming', leader_citizen_id: leader.citizen_id, caused_by: `dir:${actId}`, formed_by_act: actId });
    expect((await w.pool.query(`SELECT kind, weight FROM karma_entries WHERE caused_by = $1`, [`dir:${actId}`])).rows).toEqual([{ kind: 'conspire', weight: -8 }]);
    // Uma ativa no mundo e uma a cada 8 semanas: nenhuma nova opção de conspirar.
    expect(await withTransaction(w.pool, (x) => conspiracyRoom(x, w.cfg, w.vt))).toBe('active');
    // O convite é segredo: nenhuma memória pública, nenhum fato de imprensa.
    expect(await count(w.pool, `SELECT count(*) AS n FROM memories WHERE caused_by = $1`, [`dir:${actId}`])).toBe(0);
  });

  it('DIR-T18 (1): o convidado responde no pol_eval dele: o deputado aceita (bloco `no` e `armed`); o secretário recusa e ganha a memória told_by', async () => {
    w.vt = plus(w.vt, HOUR);
    w.choose = () => null;
    const realBefore = Date.now();
    await cycle(w);
    const trig = (await w.pool.query<{ seq: string }>(`SELECT seq FROM political_triggers WHERE source_key = $1`, [`act:${actId}`])).rows[0];
    expect(trig).toBeDefined();
    // Só os convidados avaliam o convite.
    const sel = (await w.pool.query<{ candidates: { citizen_id: string }[] }>(`SELECT candidates FROM political_selections WHERE trigger_seq = $1`, [trig!.seq])).rows[0]!;
    const invited = (await w.pool.query<{ option: DirOption }>(`SELECT option FROM political_acts WHERE id = $1`, [actId])).rows[0]!.option.params.targets as string[];
    expect(sel.candidates.map((x) => x.citizen_id).sort()).toEqual([...invited].sort());
    const evals = (await w.pool.query<{ citizen_id: string; result: string; options: unknown[]; inputs: { invite?: { decision: string; reason: string; act_id: string } } }>(
      `SELECT citizen_id, result, options, inputs FROM political_evaluations WHERE trigger_seq = $1`,
      [trig!.seq],
    )).rows;
    const byId = new Map(evals.map((e) => [e.citizen_id, e]));
    expect(byId.get(member.citizen_id)).toMatchObject({ result: 'noop', options: [] });
    expect(byId.get(member.citizen_id)!.inputs.invite).toMatchObject({ act_id: actId, decision: 'accept', reason: 'accepted' });
    expect(byId.get(secretary.citizen_id)!.inputs.invite).toMatchObject({ act_id: actId, decision: 'refuse', reason: 'distrust_leader' });

    // Membro: linha com o convite; conspiração armada com o líder e ele.
    const members = (await w.pool.query<{ citizen_id: string; role: string; joined_by_act: string; caused_by: string }>(
      `SELECT citizen_id, role, joined_by_act, caused_by FROM conspiracy_members WHERE conspiracy_id = $1 ORDER BY role`,
      [conspiracyId],
    )).rows;
    expect(members.find((m) => m.citizen_id === leader.citizen_id)).toMatchObject({ role: 'leader', joined_by_act: actId });
    expect(members.find((m) => m.citizen_id === member.citizen_id)).toMatchObject({ role: 'member', joined_by_act: actId, caused_by: `dir:${actId}` });
    expect(members.find((m) => m.citizen_id === secretary.citizen_id)).toBeUndefined();
    const k = (await w.pool.query(`SELECT status, armed_at, warnings FROM conspiracies WHERE id = $1`, [conspiracyId])).rows[0];
    expect(k.status).toBe('armed');
    expect(new Date(k.armed_at).getTime()).toBe(w.vt.getTime());
    expect(k.warnings).toBe(1);

    // Bloco de votos: `vote no` do membro ao líder em cada projeto do governador em votação.
    const bloc = (await w.pool.query<{ object: { kind: string; bill_ref: string; position: string }; creditor_ref: string; debtor_ref: string; caused_by: string; idempotency_key: string }>(
      `SELECT object, creditor_ref, debtor_ref, caused_by, idempotency_key FROM commitments WHERE caused_by = $1 ORDER BY idempotency_key`,
      [`dir:${actId}`],
    )).rows;
    expect(bloc.map((b) => b.object.bill_ref).sort()).toEqual(bills.map((b) => String(b.number)).sort());
    for (const b of bloc) {
      expect(b).toMatchObject({ creditor_ref: `citizen:${leader.citizen_id}`, debtor_ref: `citizen:${member.citizen_id}` });
      expect(b.object).toMatchObject({ kind: 'vote', position: 'no' });
      expect(b.idempotency_key).toBe(`dir:${actId}:commitment:${member.citizen_id}:${b.object.bill_ref}`);
    }

    // Aviso de inteligência na transição: do chefe da segurança, sem nome de ninguém, pela outbox.
    const msg = (await w.pool.query<{ npc_citizen_id: string; subject_key: string; text: string; command_key: string; caused_by: string; sent_at: Date }>(
      `SELECT npc_citizen_id, subject_key, text, command_key, caused_by, sent_at FROM npc_proactive_messages WHERE channel = 'gov_security'`,
    )).rows;
    expect(msg).toHaveLength(1);
    expect(msg[0]).toMatchObject({ npc_citizen_id: STAFF_IDS.chief, subject_key: `conspiracy:${conspiracyId}:1`, command_key: `dir:${actId}:warning:1`, caused_by: `dir:${actId}` });
    expect(msg[0]!.text).toBe('Governador, temos informação de que um grupo quer atentar contra o senhor nos próximos dias. Evite sair sem a escolta.');
    for (const h of [leader, member, secretary]) expect(msg[0]!.text).not.toContain(h.name.split(' ')[0]!);
    expect(new Date(msg[0]!.sent_at).getTime()).toBeGreaterThanOrEqual(realBefore - 1000);
    const cmd = (await w.pool.query<{ status: string; payload: { from_number: string; to_number: string; text: string } }>(
      `SELECT status, payload FROM bridge_commands WHERE idempotency_key = $1`,
      [`dir:${actId}:warning:1`],
    )).rows[0];
    expect(cmd).toMatchObject({ status: 'pending', payload: { from_number: CHIEF_PHONE, to_number: GOV_PHONE, text: msg[0]!.text } });

    // Quem recusou: memória told_by do líder, com a causa do convite; nenhum POL_TIP ainda (a resposta não tem opções).
    const mem = (await w.pool.query<{ source: string; subject_ref: string; predicate: string; content: string }>(
      `SELECT source, subject_ref, predicate, content FROM memories WHERE citizen_id = $1 AND caused_by = $2`,
      [secretary.citizen_id, `dir:${actId}`],
    )).rows;
    expect(mem).toHaveLength(1);
    expect(mem[0]).toMatchObject({ source: `told_by:citizen:${leader.citizen_id}`, subject_ref: `citizen:${leader.citizen_id}`, predicate: 'dir_conspiracy' });
    expect(mem[0]!.content).toContain(leader.name);
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_acts WHERE kind = 'POL_TIP'`)).toBe(0);
    const events = (await w.pool.query<{ kind: string; citizen_id: string | null }>(`SELECT kind, citizen_id FROM conspiracy_events WHERE conspiracy_id = $1 ORDER BY seq`, [conspiracyId])).rows;
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(['formed', 'joined', 'refused', 'armed', 'warning']));
    expect(events.find((e) => e.kind === 'refused')?.citizen_id).toBe(secretary.citizen_id);

    // Reprocessar o mesmo gatilho não duplica nada.
    await cycle(w);
    expect(await count(w.pool, `SELECT count(*) AS n FROM conspiracy_members WHERE conspiracy_id = $1`, [conspiracyId])).toBe(members.length);
    expect(await count(w.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'gov_security'`)).toBe(1);
    await effectsTraceToActs(w.pool);
  });

  it('DIR-T18 (2): na avaliação seguinte, o secretário avisa o governador (POL_TIP da conspiração) e vira assunto da assessoria (dir:<ato>)', async () => {
    w.vt = plus(w.vt, HOUR);
    bills.push(await govBill(w, consumption(2000), 'Imposto sobre consumo, terceira alta'));
    w.choose = only('POL_TIP');
    await cycle(w);
    const tips = (await w.pool.query<{ id: string; actor_citizen_id: string; stance: string; text: string; option: DirOption }>(
      `SELECT id, actor_citizen_id, stance, text, option FROM political_acts WHERE kind = 'POL_TIP'`,
    )).rows;
    expect(tips).toHaveLength(1);
    const tip = tips[0]!;
    expect(tip).toMatchObject({ actor_citizen_id: secretary.citizen_id, stance: 'support' });
    expect(tip.option.params).toMatchObject({ variant: 'conspiracy', source_act: actId, lobbyist: leader.citizen_id, conspiracy_id: conspiracyId });
    // O aliado sabe quem é: o boato cita o líder (a inteligência, não).
    expect(tip.text).toContain(leader.name);
    expect(tip.text).toContain('conspiração');
    const topics = await withTransaction(w.pool, (c) => briefingTopics(c, w.vt));
    expect(topics[0]).toMatchObject({ key: 'dir_tip', subject: `dir:${tip.id}`, office: 'state.vice_governor', body: tip.text });
    // Um aviso por convite.
    w.vt = plus(w.vt, 13 * HOUR);
    await cycle(w);
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_acts WHERE kind = 'POL_TIP'`)).toBe(1);
  });

  it('DIR-T15: o N5 só com o aviso ENTREGUE há 60 min reais: (a) expirado não conta e sai outro; (b) entregue há 30 min, não; (c) há 90 min, sim', async () => {
    const k = (await withTransaction(w.pool, (c) => activeConspiracy(c)))!;
    expect(k.status).toBe('armed');
    const ready = (now: Date) => withTransaction(w.pool, (c) => attackWarningReady(c, { conspiracy: k, now, leadMin: w.cfg.warningLeadMin }));
    // Só enfileirado: não conta.
    expect((await ready(new Date())).ready).toBe(false);
    expect((await withTransaction(w.pool, (c) => lastWarningState(c, k.id))).state).toBe('pending');
    // Pendente: nenhum reenvio.
    expect(await withTransaction(w.pool, async (c) => pendingWarning(c, { cfg: w.cfg, contact: await governorContact(c), at: w.vt, now: new Date() }))).toBeNull();

    // (a) O SMS expira na ponte (PROACTIVE_DEADLINE_S): não conta, e a conspiração espera o próximo envio.
    await finishCommand(w.pool, `dir:${k.formed_by_act}:warning:1`, 'failed', new Date(Date.now() - 120 * MIN));
    expect((await ready(new Date())).ready).toBe(false);
    expect((await withTransaction(w.pool, (c) => lastWarningState(c, k.id))).state).toBe('failed');
    const resent = await withTransaction(w.pool, async (c) => {
      const cmd = await pendingWarning(c, { cfg: w.cfg, contact: await governorContact(c), at: w.vt, now: new Date() });
      if (cmd) await enqueueCommand(c, cmd);
      return cmd;
    });
    expect(resent?.idempotencyKey).toBe(`dir:${k.formed_by_act}:warning:2`);
    expect(await count(w.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'gov_security' AND subject_key = $1`, [`conspiracy:${k.id}:2`])).toBe(1);
    expect((await w.pool.query(`SELECT warnings FROM conspiracies WHERE id = $1`, [k.id])).rows[0].warnings).toBe(2);

    // (b) Entregue há 30 min reais: ainda não.
    const now = new Date();
    await finishCommand(w.pool, `dir:${k.formed_by_act}:warning:2`, 'ok', new Date(now.getTime() - 30 * MIN));
    expect((await ready(now)).ready).toBe(false);
    // Entregue: nada de reenvio.
    expect(await withTransaction(w.pool, async (c) => pendingWarning(c, { cfg: w.cfg, contact: await governorContact(c), at: w.vt, now }))).toBeNull();

    // (c) 90 min depois da entrega: o sinal vale.
    const later = await ready(new Date(now.getTime() + 60 * MIN));
    expect(later.ready).toBe(true);
    expect(later.signal).toMatchObject({ channel: 'gov_security', subject: `conspiracy:${k.id}:2` });
    // A escada desta fatia nunca chega ao N5, e nenhum job da DIR-05 existe.
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_acts WHERE kind = 'POL_ORDER_ATTACK'`)).toBe(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind IN ('pol_strike', 'dir_contract_pay')`)).toBe(0);
  });

  it('DIR-T05: o governador retira a posição e o rancor esfria; na sessão do projeto, a campanha do líder desce e a conspiração aborta, sem pol_strike', async () => {
    const first = bills[0]!;
    await withTransaction(w.pool, (c) => setBillPosition(c, { citizenId: w.governor, billId: first.id, position: 0, at: w.vt, causedBy: `event:${randomUUID()}` }));
    await setPair(w.pool, leader.citizen_id, w.governor, 0, w.vt, 0);
    const deadline = new Date((await w.pool.query<{ d: Date }>(`SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1`, [first.id])).rows[0]!.d);
    w.vt = deadline;
    await withTransaction(w.pool, (c) => closeBillSession(c, REL, GOV, first.id, deadline));
    w.choose = () => null;
    await cycle(w);
    const ev = (await w.pool.query<{ net: number; level: number; inputs: { G: number; K: number; campaign_step: string; conspiracy_abort?: { conspiracy_id: string } }; caused_by: string }>(
      `SELECT e.net, e.level, e.inputs, e.caused_by FROM political_evaluations e JOIN political_triggers t ON t.seq = e.trigger_seq
        WHERE e.citizen_id = $1 AND t.bill_id = $2 ORDER BY e.seq DESC LIMIT 1`,
      [leader.citizen_id, first.id],
    )).rows[0]!;
    expect(ev.inputs.G).toBe(0);
    expect(ev.inputs.K).toBe(0);
    expect(ev.net).toBeLessThan(550);
    expect(ev.inputs.campaign_step).toBe('down');
    expect(ev.level).toBe(3);
    expect(ev.inputs.conspiracy_abort?.conspiracy_id).toBe(conspiracyId);
    const k = (await w.pool.query(`SELECT status, ended_reason, ended_virtual FROM conspiracies WHERE id = $1`, [conspiracyId])).rows[0];
    expect(k).toMatchObject({ status: 'aborted', ended_reason: 'motive_dropped' });
    expect(new Date(k.ended_virtual).getTime()).toBe(w.vt.getTime());
    const aborted = (await w.pool.query<{ caused_by: string; detail: { net: number; threshold: number } }>(`SELECT caused_by, detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`, [conspiracyId])).rows;
    expect(aborted).toHaveLength(1);
    expect(aborted[0]!.caused_by).toBe(ev.caused_by);
    expect(aborted[0]!.detail.threshold).toBe(550);
    expect(await count(w.pool, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'pol_strike'`)).toBe(0);
    // Fim sem volta; e o teto de 8 semanas segura uma nova mesmo sem nenhuma ativa.
    await expect(w.pool.query(`UPDATE conspiracies SET status = 'armed' WHERE id = $1`, [conspiracyId])).rejects.toThrow(/já terminou/);
    expect(await withTransaction(w.pool, (c) => conspiracyRoom(c, w.cfg, w.vt))).toBe('gap');
    expect(await withTransaction(w.pool, (c) => conspiracyRoom(c, w.cfg, plus(w.vt, 57 * 24 * HOUR)))).toBe('ok');
    await expect(w.pool.query(`DELETE FROM conspiracy_events WHERE conspiracy_id = $1`, [conspiracyId])).rejects.toThrow();
    await effectsTraceToActs(w.pool);
  });
});

// ---------------------------------------------------------------------------------------------
// Revisão da #131 (R1, R3, R7): membro não-deputado, projeto da oposição, todos recusam, prazo do
// `forming` e sinais anteriores à formação no attackWarningReady.
// ---------------------------------------------------------------------------------------------

interface Scenario {
  w: World;
  leader: Holder;
  member: Holder;
  secretary: Holder;
  bills: { id: string; number: number }[];
  actId: string;
  conspiracyId: string;
}

/**
 * O mundo K até o POL_CONSPIRE (dois fatos, um dia entre eles), com a confiança do membro e do
 * secretário no líder escolhida pelo cenário (`trust` em pontos: ≥ 0 aceita, −60 recusa). O secretário
 * fica tão hostil quanto o líder, para ser convidado e poder aceitar.
 */
async function conspiracyScenario(name: string, trust: { member: number; secretary: number }): Promise<Scenario> {
  const w = await makeWorld(name);
  const holders = await politicalHolders(w.pool);
  const market = holders.filter((h) => h.office_kind === 'deputy' && h.party.code === 'mercado');
  const leader = market[0]!;
  const member = market[1]!;
  const secretary = holders.find((h) => h.office_kind === 'secretary')!;
  for (const h of [leader, member, secretary]) {
    await setInterests(w.pool, h, [{ sector: 'taxes', stance: -1, weight: 1000 }]);
    await setPair(w.pool, h.citizen_id, w.governor, -30, w.vt, 95);
  }
  await setPair(w.pool, member.citizen_id, leader.citizen_id, trust.member, w.vt);
  await setPair(w.pool, secretary.citizen_id, leader.citizen_id, trust.secretary, w.vt);
  await seedCampaign(w, leader.citizen_id, 3, 30);
  const bills = [await govBill(w, consumption(2500), 'Imposto sobre consumo maior')];
  w.choose = () => null;
  await cycle(w);
  w.vt = plus(w.vt, 25 * HOUR);
  bills.push(await govBill(w, consumption(2200), 'Imposto sobre consumo maior, de novo'));
  w.choose = only('POL_CONSPIRE');
  await cycle(w);
  w.choose = () => null;
  const act = (await w.pool.query<{ id: string; option: DirOption }>(`SELECT id, option FROM political_acts WHERE kind = 'POL_CONSPIRE'`)).rows;
  expect(act).toHaveLength(1);
  expect(act[0]!.option.params.targets as string[]).toEqual(expect.arrayContaining([member.citizen_id, secretary.citizen_id]));
  const k = (await w.pool.query<{ id: string; status: string }>(`SELECT id, status FROM conspiracies`)).rows;
  expect(k).toHaveLength(1);
  expect(k[0]!.status).toBe('forming');
  return { w, leader, member, secretary, bills, actId: act[0]!.id, conspiracyId: k[0]!.id };
}

describe('mundo L: membro não-deputado, projeto da oposição fora do bloco e sinais antigos (R1, R7)', () => {
  let s: Scenario;
  let oppo: { id: string; number: number };

  beforeAll(async () => {
    s = await conspiracyScenario('dir04_l', { member: 30, secretary: 30 });
    // Projeto da oposição em votação (de outro deputado), sem gatilho (causa `seed:`): não é do governador.
    const author = (await politicalHolders(s.w.pool)).find(
      (h) => h.office_kind === 'deputy' && ![s.leader.citizen_id, s.member.citizen_id].includes(h.citizen_id),
    )!;
    const r = await withTransaction(s.w.pool, (c) =>
      proposeBillAsDeputy(c, GOV, { citizenId: author.citizen_id, title: 'Projeto da oposição', effects: consumption(1500), at: s.w.vt, causedBy: 'seed:test:oppo' }),
    );
    if (!r.ok) throw new Error(`proposta recusada: ${r.reason}`);
    oppo = { id: r.bill_id, number: r.number };
  });

  afterAll(async () => {
    await s?.w.db.drop();
  });

  it('o secretário aceita: entra na conspiração sem bloco; o deputado só compromete os projetos do governador', async () => {
    const { w } = s;
    // R2: com um aceite que pode armar, o governador e o chefe da segurança entram no passo 2; sem aceite e
    // sem conspiração armada, ninguém.
    const lockIds = (accepting: boolean) => withTransaction(w.pool, async (c) => warningLockIds(c, { contact: await governorContact(c), accepting }));
    expect((await lockIds(true)).sort()).toEqual([w.governor, STAFF_IDS.chief].sort());
    expect(await lockIds(false)).toEqual([]);
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const members = (await w.pool.query<{ citizen_id: string; role: string }>(`SELECT citizen_id, role FROM conspiracy_members WHERE conspiracy_id = $1`, [s.conspiracyId])).rows;
    expect(members.map((m) => m.citizen_id).sort()).toEqual([s.leader.citizen_id, s.member.citizen_id, s.secretary.citizen_id].sort());
    expect((await w.pool.query(`SELECT status FROM conspiracies WHERE id = $1`, [s.conspiracyId])).rows[0].status).toBe('armed');
    // Não-deputado: nenhum compromisso de voto, mesmo com projetos do governador em votação.
    expect(await count(w.pool, `SELECT count(*) AS n FROM commitments WHERE debtor_ref = $1`, [`citizen:${s.secretary.citizen_id}`])).toBe(0);
    const joined = (await w.pool.query<{ detail: { commitments: string[] } }>(
      `SELECT detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'joined' AND citizen_id = $2`,
      [s.conspiracyId, s.secretary.citizen_id],
    )).rows;
    expect(joined).toHaveLength(1);
    expect(joined[0]!.detail.commitments).toEqual([]);
    // Deputado: `vote no` só nos projetos do governador; o da oposição fica de fora.
    const bloc = (await w.pool.query<{ object: { bill_ref: string } }>(`SELECT object FROM commitments WHERE caused_by = $1 AND debtor_ref = $2`, [
      `dir:${s.actId}`,
      `citizen:${s.member.citizen_id}`,
    ])).rows.map((r) => r.object.bill_ref);
    expect(bloc.sort()).toEqual(s.bills.map((b) => String(b.number)).sort());
    expect(bloc).not.toContain(String(oppo.number));
    // Um aviso de inteligência na transição, com o governador e o chefe travados no passo 2 (R2).
    expect(await count(w.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'gov_security'`)).toBe(1);
    // Armada com o aviso pendente: nenhum reenvio possível, nenhuma trava extra; expirado, as duas voltam.
    expect(await lockIds(false)).toEqual([]);
    await finishCommand(w.pool, `dir:${s.actId}:warning:1`, 'failed', new Date());
    expect((await lockIds(false)).sort()).toEqual([w.governor, STAFF_IDS.chief].sort());
  });

  it('R1: ameaça antiga do líder, boato de lobby e aviso de aliado de outra conspiração não liberam o N5; ameaça nova, sim', async () => {
    const { w } = s;
    const k = (await withTransaction(w.pool, (c) => activeConspiracy(c)))!;
    expect(k.status).toBe('armed');
    const created = new Date(k.created_virtual);
    const realNow = new Date();
    const delivered = new Date(realNow.getTime() - 3 * HOUR);
    const later = new Date(realNow.getTime() + 2 * HOUR);
    // Linhas de avaliação sem ato, para pendurar os POL_TIP de teste (evaluation_seq é único).
    const freeSeqs = (await w.pool.query<{ seq: string }>(
      `SELECT e.seq FROM political_evaluations e WHERE NOT EXISTS (SELECT 1 FROM political_acts a WHERE a.evaluation_seq = e.seq) ORDER BY e.seq LIMIT 2`,
    )).rows.map((r) => r.seq);
    expect(freeSeqs).toHaveLength(2);
    const tip = async (seq: string, params: Record<string, unknown>): Promise<string> => {
      const id = randomUUID();
      await w.pool.query(
        `INSERT INTO political_acts (id, idempotency_key, evaluation_seq, actor_citizen_id, kind, stance, tier, target_ref, bill_id, option, text, chosen_by, virtual_time, caused_by)
         VALUES ($1, $2, $3, $4, 'POL_TIP', 'support', 'support', $5, NULL, $6::jsonb, 'boato', 'rules', $7, 'test:r1')`,
        [id, `test:r1:${id}`, seq, s.secretary.citizen_id, `citizen:${w.governor}`, JSON.stringify({ kind: 'POL_TIP', params }), plus(w.vt, -MIN)],
      );
      return id;
    };
    /** Um SMS entregue (ok) há 3 h reais, registrado na hora virtual `vt`. */
    const signal = async (channel: string, npc: string, subject: string, vt: Date): Promise<void> => {
      const key = `test:r1:${channel}:${randomUUID()}`;
      await withTransaction(w.pool, (c) =>
        enqueueCommand(c, {
          type: 'phone.send_message',
          payload: { from_number: '5550000001', to_citizenid: GOV_QBX, to_number: GOV_PHONE, text: 'sinal' },
          causedBy: 'test:r1',
          idempotencyKey: key,
          deadline: plus(realNow, HOUR),
        }),
      );
      await finishCommand(w.pool, key, 'ok', delivered);
      await w.pool.query(
        `INSERT INTO npc_proactive_messages (channel, npc_citizen_id, to_citizen_id, subject_key, text, command_key, virtual_time, sent_at, caused_by)
         VALUES ($1, $2, $3, $4, 'sinal', $5, $6, $7, 'test:r1')`,
        [channel, npc, w.governor, subject, key, vt, delivered],
      );
    };
    const ready = () => withTransaction(w.pool, (c) => attackWarningReady(c, { conspiracy: k, now: later, leadMin: w.cfg.warningLeadMin }));
    // (a) Ameaça do líder registrada antes da formação (CPI, obstrução de meses atrás).
    await signal('pol_threat', s.leader.citizen_id, 'test:old_threat', plus(created, -30 * 24 * HOUR));
    // (b) Boato de lobby da DIR-01 (lobbyist = líder), recente.
    const lobby = await tip(freeSeqs[0]!, { variant: 'lobby', lobbyist: s.leader.citizen_id });
    await signal('gov_briefing', s.secretary.citizen_id, `dir:${lobby}`, plus(w.vt, -MIN));
    // (c) Aviso de aliado da variante conspiracy, mas de outro ato.
    const other = await tip(freeSeqs[1]!, { variant: 'conspiracy', source_act: randomUUID(), lobbyist: s.leader.citizen_id, conspiracy_id: k.id });
    await signal('gov_briefing', s.secretary.citizen_id, `dir:${other}`, plus(w.vt, -MIN));
    expect((await ready()).ready).toBe(false);
    // Controle: uma ameaça do líder DEPOIS da formação, entregue, vale.
    await signal('pol_threat', s.leader.citizen_id, 'test:new_threat', plus(created, MIN));
    const r = await ready();
    expect(r.ready).toBe(true);
    expect(r.signal).toMatchObject({ channel: 'pol_threat', subject: 'test:new_threat' });
  });
});

describe('mundo M: todos os convidados recusam (R3)', () => {
  let s: Scenario;

  beforeAll(async () => {
    s = await conspiracyScenario('dir04_m', { member: -60, secretary: -60 });
  });

  afterAll(async () => {
    await s?.w.db.drop();
  });

  it('a última recusa encerra a conspiração: `aborted`, `no_members`, causa do convite; o N4 do mundo volta a ficar só no teto de 8 semanas', async () => {
    const { w } = s;
    w.vt = plus(w.vt, HOUR);
    await cycle(w);
    const events = (await w.pool.query<{ kind: string; citizen_id: string | null; caused_by: string; detail: { reason?: string; all_refused?: boolean } }>(
      `SELECT kind, citizen_id, caused_by, detail FROM conspiracy_events WHERE conspiracy_id = $1 ORDER BY seq`,
      [s.conspiracyId],
    )).rows;
    expect(events.filter((e) => e.kind === 'refused').map((e) => e.citizen_id).sort()).toEqual([s.member.citizen_id, s.secretary.citizen_id].sort());
    const aborted = events.filter((e) => e.kind === 'aborted');
    expect(aborted).toHaveLength(1);
    expect(aborted[0]).toMatchObject({ caused_by: `dir:${s.actId}`, detail: { reason: 'no_members', all_refused: true } });
    expect(events.at(-1)!.kind).toBe('aborted');
    const k = (await w.pool.query(`SELECT status, ended_reason, ended_virtual FROM conspiracies WHERE id = $1`, [s.conspiracyId])).rows[0];
    expect(k).toMatchObject({ status: 'aborted', ended_reason: 'no_members' });
    expect(new Date(k.ended_virtual).getTime()).toBe(w.vt.getTime());
    expect(await count(w.pool, `SELECT count(*) AS n FROM conspiracy_members WHERE conspiracy_id = $1 AND role <> 'leader'`, [s.conspiracyId])).toBe(0);
    expect(await count(w.pool, `SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'gov_security'`)).toBe(0);
    expect(await withTransaction(w.pool, (c) => activeConspiracy(c))).toBeNull();
    expect(await withTransaction(w.pool, (c) => conspiracyRoom(c, w.cfg, w.vt))).toBe('gap');
    await effectsTraceToActs(w.pool);
  });
});

describe('mundo N: ninguém responde no prazo (R3, LW_DIR_CONSPIRACY_FORMING_TTL_D)', () => {
  let s: Scenario;

  beforeAll(async () => {
    s = await conspiracyScenario('dir04_n', { member: 30, secretary: 30 });
  });

  afterAll(async () => {
    await s?.w.db.drop();
  });

  it('o convite sai da janela sem resposta; vencido o prazo, a próxima avaliação encerra a `forming` (`aborted`, `no_members`)', async () => {
    const { w } = s;
    expect(w.cfg.conspiracyFormingTtlD).toBe(7);
    // Oito dias sem ciclo: o gatilho do convite caducou (janela de coleta) e ninguém respondeu.
    w.vt = plus(w.vt, 8 * 24 * HOUR);
    expect(await withTransaction(w.pool, (c) => conspiracyRoom(c, w.cfg, w.vt))).toBe('active');
    s.bills.push(await govBill(w, consumption(2000), 'Imposto sobre consumo, terceira alta'));
    await cycle(w);
    expect(await count(w.pool, `SELECT count(*) AS n FROM political_triggers WHERE source_key = $1`, [`act:${s.actId}`])).toBe(0);
    const k = (await w.pool.query(`SELECT status, ended_reason, ended_virtual FROM conspiracies WHERE id = $1`, [s.conspiracyId])).rows[0];
    expect(k).toMatchObject({ status: 'aborted', ended_reason: 'no_members' });
    expect(new Date(k.ended_virtual).getTime()).toBe(w.vt.getTime());
    const aborted = (await w.pool.query<{ caused_by: string; detail: { reason: string; ttl_d: number } }>(
      `SELECT caused_by, detail FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'aborted'`,
      [s.conspiracyId],
    )).rows;
    expect(aborted).toHaveLength(1);
    expect(aborted[0]!.detail).toMatchObject({ reason: 'no_members', ttl_d: 7 });
    expect(aborted[0]!.caused_by).toMatch(/^event:/);
    expect(await count(w.pool, `SELECT count(*) AS n FROM conspiracy_members WHERE conspiracy_id = $1 AND role <> 'leader'`, [s.conspiracyId])).toBe(0);
    expect(await withTransaction(w.pool, (c) => activeConspiracy(c))).toBeNull();
  });
});
