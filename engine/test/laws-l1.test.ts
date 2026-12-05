// ADR 0014, Leva 1 (F5-30): catálogo de leis com `set_policy_param`, `policy_params`, P do partido,
// afinidade na pesquisa e os testes LEI-01, 03, 04, 05, 06 e 10. LEI-02 e LEI-07 estão em
// justice-custody.test.ts, LEI-08 em economy.test.ts e LEI-09 em population-migration.test.ts
// (usam os ajudantes de cada domínio).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { withTransaction, type Pool } from '../src/db.js';
import { weekOf, nextWeek } from '../src/domain/economy/weeks.js';
import {
  AFF_CAP,
  affinityByRegion,
  affinityMilli,
  affinityTerm,
  approvalPenalty,
  bandSizes,
  bindPlayerGovernor,
  catalogConfig,
  decideBill,
  DEFAULT_LAW_SEEDS,
  describePolicyEffect,
  enactPolicyRows,
  govOptions,
  LAW_CATALOG,
  latestFiscal,
  openBill,
  partyPrefs,
  partyTerm,
  PARTIES,
  policyAt,
  policyBillOptions,
  policyCurrents,
  policyEffectOk,
  policySnapshot,
  policySpec,
  proposeBill,
  runLegislaturePass,
  scopeOfIndex,
  seedGovernment,
  seedValues,
  sqlPartyTerm,
  tdiv,
  type BillEffect,
  type GovOptions,
  type PolicyEffect,
  type VoteInputs,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** Segunda-feira 2027-01-04 (2027-W01), 01:00. */
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const atWeek = (n: number, ms = 0) => new Date(SEED_VT.getTime() + (n - 1) * WEEK + ms);
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
const SEEDS = seedValues(DEFAULT_LAW_SEEDS);
const GOV: GovOptions = govOptions({ laws: { seeds: SEEDS } });
/** Pesos zerados e θ = 0: todos votam yes e o projeto passa (o teste confere a vigência, não o voto). */
const ALL: GovOptions = { ...GOV, voteWeights: { party: 0, gov: 0, base: 0, interest: 0, deal: 0, theta: 0, epsilon: 0 } };
const REL = DEFAULT_REL_CONFIG;
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const pol = (param: string, scope: string, value: number): PolicyEffect => ({ kind: 'set_policy_param', param, scope, value });

let db: TestDatabase;
let pool: Pool;
let player: string;

beforeAll(async () => {
  db = await createTestDatabase('laws_l1');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV);
  await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: 'QBXLEI', eventId: randomUUID(), virtualTime: SEED_VT }));
  player = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
});

afterAll(async () => {
  await db?.drop();
});

const count = async (sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

/** Projeto do partido, votado no prazo e sancionado pelo governador (jogador). */
async function enactedBill(effects: BillEffect[], at: Date, title: string): Promise<{ id: string; at: Date; result: Awaited<ReturnType<typeof decideBill>> }> {
  const b = await withTransaction(pool, (c) => openBill(c, ALL, { authorRef: 'party:popular', title, effects, at, causedBy: `event:${randomUUID()}` }));
  const deadline = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [b.id])).rows[0]!.d;
  await runLegislaturePass(pool, REL, ALL, { now: deadline, logger: SILENT });
  expect((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [b.id])).rows[0]!.s).toBe('passed');
  const when = plus(deadline, HOUR);
  const result = await withTransaction(pool, (c) => decideBill(c, { citizenId: player, billId: b.id, decision: 'sanction', at: when, causedBy: `event:${randomUUID()}` }));
  return { id: b.id, at: when, result };
}

describe('catálogo da Leva 1 (puro)', () => {
  it('oito parâmetros (L1-01 a L1-06, L1-08, L1-09), sem o porte de armas; seeds da configuração', () => {
    expect(LAW_CATALOG.map((s) => s.ref)).toEqual(['L1-01', 'L1-02', 'L1-03', 'L1-04', 'L1-05', 'L1-06', 'L1-08', 'L1-09']);
    expect(LAW_CATALOG.some((s) => s.key.includes('weapon') || s.key.includes('arma'))).toBe(false);
    expect(SEEDS).toEqual({
      'justice.sentence_scale_bps': 10_000,
      'justice.remand_level': 1,
      'justice.booking_hours': 24,
      'justice.warrant_ttl_days': 30,
      'police.officers_per_operation': 3,
      'police.capture_max_attempts': 5,
      'econ.eviction_weeks': 4,
      'population.immigration_bps': 10_000,
    });
    expect((catalogConfig(SEEDS).params as unknown[]).length).toBe(8);
    expect(catalogConfig(SEEDS)).toMatchObject({ aff_cap: AFF_CAP });
  });

  it('a flag LW_LAWS_L1_ENABLED vem desligada', () => {
    const env = { LW_BRIDGE_TOKEN: 'k7Qm2Zp9Xw4Rt8Ln3Vb6Hy1Jc5Fd0Gs2', LW_ADMIN_TOKEN: undefined, LW_DATABASE_URL: 'postgres://u:p@127.0.0.1:1/d', LW_REDIS_URL: 'redis://127.0.0.1:1' };
    expect(loadConfig(env as NodeJS.ProcessEnv).LW_LAWS_L1_ENABLED).toBe(false);
    expect(loadConfig({ ...env, LW_LAWS_L1_ENABLED: 'true' } as NodeJS.ProcessEnv).LW_LAWS_L1_ENABLED).toBe(true);
  });

  it('painel: uma opção por parâmetro, com a faixa na entrada; região por índice (0 = estado)', () => {
    const snap = Object.fromEntries(LAW_CATALOG.map((s) => [s.key, { value: SEEDS[s.key]!, scope: 'seed' }]));
    const opts = policyBillOptions(snap);
    expect(opts).toHaveLength(8);
    for (const [i, o] of opts.entries()) {
      const s = LAW_CATALOG[i]!;
      expect(o).toMatchObject({ action: 'bill.propose', params: { kind: 'set_policy_param', param: s.key } });
      expect(o.inputs!.find((x) => x.name === 'value')).toMatchObject({ min: s.min, max: s.max, default: SEEDS[s.key] });
      expect(o.inputs!.some((x) => x.name === 'region')).toBe(s.scopes.includes('region'));
    }
    expect([0, 1, 2, 3, 4].map(scopeOfIndex)).toEqual(['state', 'los_santos', 'sandy_shores', 'paleto_bay', null]);
    expect(describePolicyEffect(pol('justice.sentence_scale_bps', 'state', 15_000))).toBe('Escala das penas para 150% em todo o estado');
  });
});

describe('LEI-01: proposta fora da faixa', () => {
  const BAD: Array<[string, PolicyEffect]> = [
    ['acima da faixa', pol('justice.sentence_scale_bps', 'state', 25_000)],
    ['passo errado', pol('justice.sentence_scale_bps', 'state', 12_300)],
    ['chave fora do catálogo', pol('justice.bail_level', 'state', 1)],
    ['porte de armas (L1-07, fora da Leva 1)', pol('weapons.license_level', 'state', 1)],
    ['escopo regional num parâmetro só estadual', pol('justice.booking_hours', 'sandy_shores', 36)],
    ['escopo estadual num parâmetro só regional', pol('population.immigration_bps', 'state', 12_000)],
    ['região que não existe', pol('police.officers_per_operation', 'vinewood', 4)],
  ];

  for (const [name, e] of BAD) {
    it(`${name}: recusa out_of_range, nada gravado`, async () => {
      expect(policyEffectOk(e)).toBe(false);
      const before = await count('SELECT count(*) AS n FROM bills');
      const r = await withTransaction(pool, (c) => proposeBill(c, GOV, { citizenId: player, title: 'Projeto', effects: [e], at: SEED_VT, causedBy: `event:${randomUUID()}` }));
      expect(r).toEqual({ ok: false, reason: 'out_of_range' });
      expect(await count('SELECT count(*) AS n FROM bills')).toBe(before);
    });
  }

  it('com a Leva 1 desligada, até o efeito válido é recusado; ligada, passa', async () => {
    const e = pol('justice.booking_hours', 'state', 36);
    const off = await withTransaction(pool, (c) => proposeBill(c, govOptions(), { citizenId: player, title: 'Triagem', effects: [e], at: SEED_VT, causedBy: `event:${randomUUID()}` }));
    expect(off).toEqual({ ok: false, reason: 'out_of_range' });
    const on = await withTransaction(pool, (c) => proposeBill(c, GOV, { citizenId: player, title: 'Triagem', effects: [e], at: SEED_VT, causedBy: `event:${randomUUID()}` }));
    expect(on).toMatchObject({ ok: true });
  });

  it('o INSERT direto com forma errada falha no CHECK (bills e policy_params)', async () => {
    const insertBill = (n: number, effects: unknown) =>
      pool.query(
        `INSERT INTO bills (number, author_ref, title, effects, status, voting_deadline_virtual, caused_by, created_virtual)
         VALUES ($1, 'party:popular', 'Direto', $2::jsonb, 'voting', $3, 'seed:teste', $3)`,
        [n, JSON.stringify(effects), SEED_VT],
      );
    await expect(insertBill(9001, [{ kind: 'set_policy_param', param: 'Justiça', scope: 'state', value: 1 }])).rejects.toThrow(/check/i);
    await expect(insertBill(9002, [{ kind: 'set_policy_param', param: 'justice.remand_level', scope: 'state', value: 1.5 }])).rejects.toThrow(/check/i);
    await expect(insertBill(9003, [{ kind: 'set_policy_param', param: 'justice.remand_level', scope: 'state', value: 1, extra: true }])).rejects.toThrow(/check/i);
    await expect(insertBill(9004, [{ kind: 'set_policy_param', param: 'justice.remand_level', scope: 'Estado', value: 1 }])).rejects.toThrow(/check/i);
    await expect(insertBill(9005, [{ kind: 'set_policy_param', param: 'justice.remand_level', value: 1 }])).rejects.toThrow(/check/i);
    const insertParam = (param: string, week: string) =>
      pool.query(`INSERT INTO policy_params (param, scope, value, valid_from_week, caused_by, created_virtual) VALUES ($1, 'state', 1, $2, 'seed:teste', $3)`, [param, week, SEED_VT]);
    await expect(insertParam('Justiça', '2027-W02')).rejects.toThrow(/check/i);
    await expect(insertParam('justice.remand_level', '2027-2')).rejects.toThrow(/check/i);
    expect(await count('SELECT count(*) AS n FROM bills WHERE number > 9000')).toBe(0);
  });
});

describe('LEI-03: vigência de lei só de política e de lei mista', () => {
  it('só política: enacted sem fiscal_params e com a linha de policy_params; misto: as duas', async () => {
    const onlyPolicy = await enactedBill([pol('justice.warrant_ttl_days', 'state', 60)], atWeek(2), 'Mandado de 60 dias');
    expect(onlyPolicy.result).toEqual({ ok: true, status: 'enacted' });
    const from = nextWeek(weekOf(onlyPolicy.at)).period;
    expect((await pool.query('SELECT status, enacted_fiscal_id FROM bills WHERE id = $1', [onlyPolicy.id])).rows[0]).toEqual({ status: 'enacted', enacted_fiscal_id: null });
    expect((await pool.query('SELECT param, scope, value::int AS value, valid_from_week FROM policy_params WHERE caused_by = $1', [`bill:${onlyPolicy.id}:enacted`])).rows).toEqual([
      { param: 'justice.warrant_ttl_days', scope: 'state', value: 60, valid_from_week: from },
    ]);
    expect((await pool.query(`SELECT detail FROM bill_events WHERE bill_id = $1 AND status = 'enacted'`, [onlyPolicy.id])).rows[0]!.detail).toEqual({ policy_params: 1, valid_from_week: from });
    expect(await count('SELECT count(*) AS n FROM fiscal_params WHERE caused_by = $1', [`bill:${onlyPolicy.id}:enacted`])).toBe(0);

    const mixed = await enactedBill(
      [
        { kind: 'set_tax_rate', tax: 'consumption', rate_bps: 700 },
        pol('police.capture_max_attempts', 'state', 8),
      ],
      atWeek(2, 3 * DAY),
      'Consumo e busca',
    );
    expect(mixed.result).toMatchObject({ ok: true, status: 'enacted', fiscal_id: expect.any(Number) });
    const row = (await pool.query<{ enacted_fiscal_id: string }>('SELECT enacted_fiscal_id FROM bills WHERE id = $1', [mixed.id])).rows[0]!;
    expect(Number(row.enacted_fiscal_id)).toBe((mixed.result as { fiscal_id: number }).fiscal_id);
    expect(await count('SELECT count(*) AS n FROM fiscal_params WHERE caused_by = $1', [`bill:${mixed.id}:enacted`])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM policy_params WHERE caused_by = $1', [`bill:${mixed.id}:enacted`])).toBe(1);
    // O CHECK novo: enacted_fiscal_id só com status enacted.
    await expect(
      pool.query(
        `INSERT INTO bills (number, author_ref, title, effects, status, voting_deadline_virtual, enacted_fiscal_id, caused_by, created_virtual)
         VALUES (9100, 'party:popular', 'Direto', '[{"kind":"set_tax_rate","tax":"income","rate_bps":900}]', 'voting', $1, $2, 'seed:teste', $1)`,
        [SEED_VT, row.enacted_fiscal_id],
      ),
    ).rejects.toThrow(/bills_enacted_fiscal_only_ck/);
  });
});

describe('LEI-04: leitura do vigente', () => {
  const P = 'police.officers_per_operation';
  it('duas leis na mesma semana (estadual e regional): vale a de maior id no escopo; região sem linha lê a estadual; sem nenhuma, o seed', async () => {
    const t = atWeek(5, DAY);
    const w = weekOf(t);
    const next = nextWeek(w);
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await withTransaction(pool, async (cl) => {
      expect(await enactPolicyRows(cl, a, [pol(P, 'state', 5)], t)).toBe(1);
      expect(await enactPolicyRows(cl, b, [pol(P, 'sandy_shores', 2)], t)).toBe(1);
      expect(await enactPolicyRows(cl, c, [pol(P, 'state', 4)], t)).toBe(1);
      // Reprocessar não duplica.
      expect(await enactPolicyRows(cl, a, [pol(P, 'state', 5)], t)).toBe(1);
    });
    expect(await count('SELECT count(*) AS n FROM policy_params WHERE caused_by = ANY($1::text[])', [[a, b, c].map((x) => `bill:${x}:enacted`)])).toBe(3);
    expect((await policySnapshot(pool, next.period, null, SEEDS))[P]).toEqual({ value: 4, scope: 'state' });
    expect((await policySnapshot(pool, next.period, 'sandy_shores', SEEDS))[P]).toEqual({ value: 2, scope: 'sandy_shores' });
    expect((await policySnapshot(pool, next.period, 'los_santos', SEEDS))[P]).toEqual({ value: 4, scope: 'state' });
    expect(await policyAt(pool, P, 'paleto_bay', plus(next.start, HOUR), SEEDS)).toEqual({ value: 4, scope: 'state' });
    // Na própria semana da sanção, ainda o seed.
    expect((await policySnapshot(pool, w.period, 'sandy_shores', SEEDS))[P]).toEqual({ value: 3, scope: 'seed' });
    // A lei anterior (LEI-03) vale; os outros parâmetros ficam no seed.
    const snap = await policySnapshot(pool, next.period, null, SEEDS);
    expect(snap['justice.warrant_ttl_days']).toEqual({ value: 60, scope: 'state' });
    expect(snap['justice.remand_level']).toEqual({ value: 1, scope: 'seed' });
  });
});

describe('LEI-05: voto (P, O e a conta em SQL)', () => {
  it('lei que sobe a escala das penas: P = +1000 no mercado e −1000 no popular; O = variação da afinidade da região', async () => {
    const t0 = atWeek(8);
    const effects: BillEffect[] = [pol('justice.sentence_scale_bps', 'state', 15_000)];
    const b = await withTransaction(pool, (c) => openBill(c, GOV, { authorRef: 'party:mercado', title: 'Penas mais duras', effects, at: t0, causedBy: `event:${randomUUID()}` }));
    const deadline = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [b.id])).rows[0]!.d;
    // A sessão confere P, S e o voto em SQL contra o TypeScript (lança se divergir).
    await runLegislaturePass(pool, REL, GOV, { now: deadline, logger: SILENT });
    const votes = (
      await pool.query<{ party: string; region: string; inputs: VoteInputs }>(
        `SELECT m.party_code AS party, o.region_code AS region, v.inputs
           FROM bill_votes v JOIN mandates m ON m.id = v.mandate_id JOIN offices o ON o.code = m.office_code WHERE v.bill_id = $1`,
        [b.id],
      )
    ).rows;
    expect(new Set(votes.map((v) => v.party))).toEqual(new Set(['mercado', 'popular', 'renova']));
    for (const v of votes) {
      expect(v.inputs.P).toBe({ mercado: 1000, popular: -1000, renova: 0 }[v.party]);
      const aff = v.inputs.policy!.affinity;
      // L1-01 de 10.000 para 15.000: termo da faixa high = trunc(1.500 × 5.000 / 10.000) = 750.
      expect({ low: aff.after.low - aff.now.low, mid: aff.after.mid - aff.now.mid, high: aff.after.high - aff.now.high }).toEqual({ low: -750, mid: 0, high: 750 });
      expect(v.inputs.policy!.p_policy).toEqual([{ dir: { mercado: 1, popular: -1, renova: 0 }[v.party], cur: 10_000 }]);
      const sizes = await bandSizes(pool, [v.region]);
      const total = sizes.low + sizes.mid + sizes.high;
      const expected = total === 0 ? 0 : Math.max(-1000, Math.min(1000, tdiv(tdiv(sizes.low * -750 + sizes.high * 750, total), 10)));
      expect(v.inputs.O).toBe(expected);
    }
    expect(votes.some((v) => v.inputs.O !== 0)).toBe(true);
  });

  it('projeto misto (set_tax_rate + set_policy_param + set_budget_shares): o mesmo P em SQL e em TypeScript; kind desconhecido levanta exceção', async () => {
    const t = atWeek(8);
    const effects: BillEffect[] = [
      { kind: 'set_tax_rate', tax: 'income', rate_bps: 1200 },
      pol('econ.eviction_weeks', 'state', 8),
      { kind: 'set_budget_shares', shares_bps: { security: 3000, health: 2500, education: 2500, infrastructure: 2000 } },
    ];
    const ref = await latestFiscal(pool);
    const cur = await policyCurrents(pool, effects, t, SEEDS);
    expect(cur).toEqual([null, 4, null]);
    for (const party of PARTIES) {
      const prefs = await partyPrefs(pool, party);
      expect(await sqlPartyTerm(pool, effects, ref, prefs, cur)).toBe(partyTerm(effects, ref, prefs, cur));
    }
    // Política sozinha: o termo do efeito inteiro (média de um efeito).
    expect(partyTerm([pol('econ.eviction_weeks', 'state', 8)], ref, await partyPrefs(pool, 'mercado'), [4])).toBe(-1000);
    await expect(
      pool.query(`SELECT lw_gov_party_term('[{"kind":"set_unknown"}]'::jsonb, 1000, 500, 1000, '{}'::jsonb, 0, 0, '{}'::text[], '[null]'::jsonb)`),
    ).rejects.toThrow(/kind desconhecido/);
    // Efeito de política sem o vigente no p_policy também levanta.
    await expect(
      pool.query(`SELECT lw_gov_party_term($1::jsonb, 1000, 500, 1000, '{}'::jsonb, 0, 0, '{}'::text[], '[null]'::jsonb)`, [JSON.stringify([pol('econ.eviction_weeks', 'state', 8)])]),
    ).rejects.toThrow();
  });
});

describe('LEI-06: afinidade na pesquisa', () => {
  it('(a) só o L1-01 no máximo: +1.500 na faixa high e −1.500 na low, exatos', () => {
    const s = policySpec('justice.sentence_scale_bps')!;
    expect(affinityTerm(s, 'high', 20_000, 10_000)).toBe(1500);
    expect(affinityTerm(s, 'low', 20_000, 10_000)).toBe(-1500);
    expect(affinityTerm(s, 'mid', 20_000, 10_000)).toBe(0);
    expect(affinityMilli('high', { ...SEEDS, 'justice.sentence_scale_bps': 20_000 }, SEEDS)).toEqual({ total: 1500, sum: 1500, parts: { 'justice.sentence_scale_bps': 1500 } });
  });

  it('(b) tudo no extremo a favor da faixa high: soma 7.500, gravada 5.000 (AFF_CAP); a pesquisa soma os pontos inteiros', async () => {
    const t = atWeek(29, DAY);
    const w = nextWeek(weekOf(t)).period;
    // Em Sandy Shores (a linha regional de policiais do LEI-04 venceria uma estadual): regional onde o
    // catálogo aceita, estadual no resto.
    const extreme = LAW_CATALOG.map((s) => pol(s.key, s.scopes.includes('region') ? 'sandy_shores' : 'state', s.affinity.high >= 0 ? s.max : s.min));
    expect(extreme.find((e) => e.param === 'econ.eviction_weeks')!.value).toBe(2);
    await withTransaction(pool, (c) => enactPolicyRows(c, randomUUID(), extreme, t));
    const aff = await affinityByRegion(pool, w, SEEDS);
    const ss = aff.sandy_shores!.high;
    expect(ss.sum).toBe(7500);
    expect(ss.total).toBe(AFF_CAP);
    expect(ss.parts).toEqual({
      'justice.sentence_scale_bps': 1500,
      'justice.remand_level': 1000,
      'justice.booking_hours': 500,
      'justice.warrant_ttl_days': 500,
      'police.officers_per_operation': 1000,
      'police.capture_max_attempts': 500,
      'econ.eviction_weeks': 2000,
      'population.immigration_bps': 500,
    });
    // Los Santos fica sem a imigração e com os 4 policiais do LEI-04: acima do teto também.
    expect(aff.los_santos!.high.sum).toBe(7500 - 500 - 1000 + 333);
    expect(aff.los_santos!.high.total).toBe(AFF_CAP);

    const prev = async (region: string, band: string) =>
      (await pool.query<{ a: number }>(`SELECT approval AS a FROM opinion_snapshots WHERE region_code = $1 AND income_band = $2 AND week < $3 ORDER BY week DESC LIMIT 1`, [region, band, w])).rows[0]!.a;
    const before = { high: await prev('sandy_shores', 'high'), low: await prev('sandy_shores', 'low') };
    await withTransaction(pool, (c) => approvalPenalty(c, { week: w, vt: weekOf(t).end, penalties: [], affinity: aff }));
    const snap = async (band: string) =>
      (await pool.query<{ approval: number; inputs: Record<string, unknown> }>(`SELECT approval, inputs FROM opinion_snapshots WHERE region_code = 'sandy_shores' AND income_band = $1 AND week = $2`, [band, w])).rows[0]!;
    const high = await snap('high');
    expect(high.inputs).toMatchObject({ affinity: 5000, affinity_points: 5, affinity_sum: 7500 });
    expect(high.approval).toBe(Math.min(100, before.high + 5));
    const low = await snap('low');
    expect(low.inputs).toMatchObject({ affinity: -5000, affinity_points: -5 });
    expect(low.approval).toBe(Math.max(-100, before.low - 5));
  });
});

describe('LEI-10: o código das leis só grava em policy_params', () => {
  const MODULES = ['lawCatalog.ts', 'lawPanel.ts', 'policy.ts', 'policyReaders.ts'];
  for (const m of MODULES) {
    it(m, () => {
      const src = readFileSync(fileURLToPath(new URL(`../src/domain/government/${m}`, import.meta.url)), 'utf8');
      const writes = [...src.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/gi)].map((x) => x[1]!.toLowerCase());
      expect(writes.filter((t) => t !== 'policy_params')).toEqual([]);
      expect(src).not.toMatch(/opinion_snapshots|behavior_tallies|indicator/);
    });
  }
});
