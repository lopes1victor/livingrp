// Etapa 3 da frente de IA (emenda 3 do ADR 0011, migração 0053): interesses dos personagens
// políticos, o termo I no voto (paridade SQL ↔ TypeScript, GOV-07) e as medidas do governo nas
// relações (fonte politics do ADR 0010 §4.4).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import {
  applyEffects,
  appointSecretary,
  baseScore,
  governorAt,
  CRISIS_CONSUMPTION_TAX_BPS,
  CRISIS_INCOME_TAX_BPS,
  CRISIS_SHARES_BPS,
  epsilonOf,
  interestsOf,
  latestFiscal,
  partyPrefs,
  partyTerm,
  RELATION_TERM,
  voteOf,
  bindPlayerGovernor,
  decideBill,
  deriveInterests,
  ensureNpcInterests,
  GovPolicyReactions,
  govOptions,
  interestTerm,
  interestTermStates,
  proposeBill,
  runLegislaturePass,
  seedGovernment,
  SEED_CONSUMPTION_TAX_BPS,
  SEED_INCOME_TAX_BPS,
  SEED_SHARES_BPS,
  sqlInterestTerm,
  voteScore,
  withFreeze,
  freezeCompensationCap,
  NO_FREEZE,
  type BillEffect,
  type FiscalState,
  type GovOptions,
  type Interest,
  type PartyPrefs,
} from '../src/domain/government/index.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { policyPairEvents, POLICY_MIN_IMPACT, RelationshipEventConsumer } from '../src/domain/relations/consumer.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { nextWeek, weekByPeriod, weekOf } from '../src/domain/economy/weeks.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Segunda-feira 2027-01-04 (2027-W01), 01:00. */
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const GOV: GovOptions = govOptions();
const REL = DEFAULT_REL_CONFIG;
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
/** Pesos zerados e θ = 0: todos votam yes (S = 0 ≥ θ); para testar só a vigência e o veto. */
const ALL_YES: GovOptions = { ...GOV, voteWeights: { party: 0, gov: 0, base: 0, interest: 0, deal: 0, theta: 0, epsilon: 0 } };
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);

const POPULAR: PartyPrefs = { code: 'popular', tax_pref: 1, spend_pref: 1, preferred_areas: ['health', 'education'] };
const MERCADO: PartyPrefs = { code: 'mercado', tax_pref: -1, spend_pref: -1, preferred_areas: ['security'] };
const RENOVA: PartyPrefs = { code: 'renova', tax_pref: 0, spend_pref: 0, preferred_areas: ['infrastructure'] };
const BASE: FiscalState = {
  income_tax_bps: SEED_INCOME_TAX_BPS,
  consumption_tax_bps: SEED_CONSUMPTION_TAX_BPS,
  spending_weekly_cents: 1_000_000,
  shares_bps: { ...SEED_SHARES_BPS },
};

describe('interesses (puro)', () => {
  it('derivação pelo partido, pela pasta e pela região; ambição determinística em [300, 800]', () => {
    const dep = deriveInterests({ citizen_id: 'c1', office_code: 'state.deputy.paleto_bay.1', office_kind: 'deputy', region_code: 'paleto_bay', party: POPULAR }, 'w');
    expect(dep.map(({ sector, stance, weight, region_code }) => ({ sector, stance, weight, region_code }))).toEqual([
      { sector: 'security', stance: 1, weight: 200, region_code: 'paleto_bay' },
      { sector: 'health', stance: 1, weight: 600, region_code: 'paleto_bay' },
      { sector: 'education', stance: 1, weight: 600, region_code: 'paleto_bay' },
      { sector: 'infrastructure', stance: 1, weight: 200, region_code: 'paleto_bay' },
      { sector: 'taxes', stance: 1, weight: 500, region_code: 'paleto_bay' },
    ]);
    const sec = deriveInterests({ citizen_id: 'c2', office_code: 'state.secretary.infrastructure', office_kind: 'secretary', region_code: null, party: RENOVA }, 'w');
    expect(sec.map(({ sector, stance, weight, region_code }) => ({ sector, stance, weight, region_code }))).toEqual([
      { sector: 'infrastructure', stance: 1, weight: 900, region_code: null },
    ]);
    const merc = deriveInterests({ citizen_id: 'c3', office_code: 'city.los_santos.mayor', office_kind: 'mayor', region_code: 'los_santos', party: MERCADO }, 'w');
    expect(merc.map(({ sector, stance, weight }) => [sector, stance, weight])).toEqual([
      ['security', 1, 600],
      ['health', -1, 200],
      ['education', -1, 200],
      ['infrastructure', -1, 200],
      ['taxes', -1, 500],
    ]);
    for (const r of [...dep, ...sec, ...merc]) expect(r.ambition).toBeGreaterThanOrEqual(300);
    // A pasta e a região ganham +100 de ambição.
    expect(sec[0]!.ambition).toBe(Math.min(1000, deriveInterests({ ...{ citizen_id: 'c2', office_code: 'state.vice_governor', office_kind: 'vice_governor', region_code: null, party: RENOVA } }, 'w')[0]!.ambition + 100));
    expect(deriveInterests({ citizen_id: 'c1', office_code: 'x', office_kind: 'deputy', region_code: 'paleto_bay', party: POPULAR }, 'w')).toEqual(dep);
  });

  it('I: média ponderada das direções escaladas, truncada; sem interesses, 0; o voto soma trunc(w_interest·I/1000)', () => {
    const health: Interest[] = [{ sector: 'health', stance: 1, weight: 600 }];
    const moreHealth: BillEffect[] = [{ kind: 'set_budget_shares', shares_bps: { security: 2500, health: 3000, education: 2500, infrastructure: 2000 } }];
    // Saúde +20% (d = 2000 bps): 2000 × 2000 × 1000 / 5000² = 160. Segurança −16,67% (d = −1666): −111.
    expect(interestTerm(moreHealth, BASE, health)).toBe(160);
    expect(interestTerm(moreHealth, BASE, [{ sector: 'security', stance: 1, weight: 600 }])).toBe(-111);
    expect(interestTerm(moreHealth, BASE, [])).toBe(0);
    // 600 a favor (160), 300 contra (−111), 200 parado: (96000 − 33300) / 1100 = 57 (truncado).
    const mixed: Interest[] = [
      { sector: 'health', stance: 1, weight: 600 },
      { sector: 'security', stance: 1, weight: 300 },
      { sector: 'infrastructure', stance: 1, weight: 200 },
    ];
    expect(interestTerm(moreHealth, BASE, mixed)).toBe(57);
    // Gasto total dobrado: toda área com fatia igual cresce 100% (satura); impostos: alíquotas somadas,
    // linear: 1800 → 1600 bps é −11,11% (d = −1111), −1111 × 1000 / 5000 = −222.
    expect(interestTerm([{ kind: 'set_spending_total', weekly_cents: 2_000_000 }], BASE, mixed)).toBe(1000);
    expect(interestTerm([{ kind: 'set_tax_rate', tax: 'income', rate_bps: 800 }], BASE, [{ sector: 'taxes', stance: -1, weight: 500 }])).toBe(222);
    // Fatia menor com gasto maior: o gasto da área é o produto (3000 × 1M → 1600 × 2M, +6,66%: 17).
    const after = applyEffects(BASE, [
      { kind: 'set_spending_total', weekly_cents: 2_000_000 },
      { kind: 'set_budget_shares', shares_bps: { security: 1600, health: 3400, education: 3000, infrastructure: 2000 } },
    ]);
    expect(interestTermStates(BASE, after, [{ sector: 'security', stance: 1, weight: 1 }])).toBe(17);
    const w = { ...GOV.voteWeights, interest: 250 };
    expect(baseScore({ P: 0, R: 0, g: 0, O: 0, I: 272 }, w)).toBe(68);
    expect(voteScore({ P: 0, R: 0, g: 0, O: 0, I: -999, A: 0, eps: 0 }, w)).toBe(-249);
  });

  it('B2: o I cresce com o tamanho da mudança; abaixo de 2% não conta', () => {
    const infra: Interest[] = [{ sector: 'infrastructure', stance: 1, weight: 600 }];
    const total = (weekly_cents: number) => interestTerm([{ kind: 'set_spending_total', weekly_cents }], BASE, infra);
    // $1 a menos no gasto semanal (o menor passo): nada. 1%: nada (piso de 2%).
    expect(total(1_000_000 - 100)).toBe(0);
    expect(total(990_000)).toBe(0);
    // Área quadrática: 10% vale 40, 20% vale 160, 30% vale 360, 50% satura.
    expect([total(900_000), total(800_000), total(700_000), total(500_000), total(100_000)]).toEqual([-40, -160, -360, -1000, -1000]);
    // Imposto linear: 10% das alíquotas somadas (1800 → 1620) vale 200; 50% satura.
    const taxes: Interest[] = [{ sector: 'taxes', stance: 1, weight: 500 }];
    expect(interestTerm([{ kind: 'set_tax_rate', tax: 'income', rate_bps: 820 }], BASE, taxes)).toBe(-200);
    expect(interestTerm([{ kind: 'set_tax_rate', tax: 'income', rate_bps: 0 }, { kind: 'set_tax_rate', tax: 'consumption', rate_bps: 0 }], BASE, taxes)).toBe(-1000);
    // Um corte grande na área de alguém pesa nessa pessoa, não em todos (decreto: educação −40%).
    const decree: BillEffect[] = [{ kind: 'set_budget_shares', shares_bps: { security: 4000, health: 2500, education: 1500, infrastructure: 2000 } }];
    const sec = (area: string) =>
      interestTerm(decree, BASE, deriveInterests({ citizen_id: 's', office_code: `state.secretary.${area}`, office_kind: 'secretary', region_code: null, party: RENOVA }, 'w'));
    expect([sec('education'), sec('health'), sec('infrastructure'), sec('security')]).toEqual([-384, 0, 0, 266]);
  });

  it('B1: o corte de imposto do estado quebrado tira a receita das pastas; secretários, vice e Renova sentem', () => {
    const crisis: FiscalState = {
      income_tax_bps: CRISIS_INCOME_TAX_BPS,
      consumption_tax_bps: CRISIS_CONSUMPTION_TAX_BPS,
      spending_weekly_cents: 1_000_000,
      shares_bps: { ...CRISIS_SHARES_BPS },
    };
    // "Alívio no imposto de renda": 14% → 8%; as alíquotas somadas caem 23% (2600 → 2000).
    const relief: BillEffect[] = [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 800 }];
    const I = (office_code: string, office_kind: 'deputy' | 'secretary' | 'vice_governor' | 'mayor', region_code: string | null, party: PartyPrefs) =>
      interestTerm(relief, crisis, deriveInterests({ citizen_id: 'x', office_code, office_kind, region_code, party }, 'w'));
    // Área: d = −2307 bps (a receita que paga a pasta) → −2307 × 2307 × 1000 / 5000² = −212.
    expect(I('state.secretary.infrastructure', 'secretary', null, RENOVA)).toBe(-212);
    for (const area of ['security', 'health', 'education']) expect(I(`state.secretary.${area}`, 'secretary', null, RENOVA)).toBeLessThanOrEqual(-POLICY_MIN_IMPACT);
    expect(I('state.vice_governor', 'vice_governor', null, RENOVA)).toBeLessThanOrEqual(-POLICY_MIN_IMPACT);
    for (const region of ['los_santos', 'sandy_shores', 'paleto_bay']) {
      expect(I(`state.deputy.${region}.1`, 'deputy', region, RENOVA), region).toBeLessThanOrEqual(-POLICY_MIN_IMPACT);
      expect(I(`city.${region}.mayor`, 'mayor', region, RENOVA), region).toBeLessThanOrEqual(-POLICY_MIN_IMPACT);
    }
    // O Popular perde imposto e pastas: −271. O Mercado ganha no imposto (−461 × −1) e as áreas se anulam: +135.
    expect(I('state.deputy.paleto_bay.1', 'deputy', 'paleto_bay', POPULAR)).toBe(-271);
    expect(I('state.deputy.los_santos.1', 'deputy', 'los_santos', MERCADO)).toBe(135);
  });

  it('medida no par: benefit e harm proporcionais ao impacto; pequeno, sem governador ou velho não grava', () => {
    const at = new Date('2027-01-20T00:00:00Z');
    const base = { cause: 'fiscal:9', measure: 'law' as const, object: 'gov', at };
    const { events, marks } = policyPairEvents(
      [
        { ...base, subject: 'a', impact: 1000 },
        { ...base, subject: 'b', impact: -500 },
        { ...base, subject: 'c', impact: POLICY_MIN_IMPACT - 1 },
        { ...base, subject: 'd', impact: 800, object: null },
        { ...base, subject: 'e', impact: 800, at: plus(at, -8 * DAY) },
      ],
      at,
    );
    expect(marks.map((m) => [m.subject, m.effect])).toEqual([
      ['a', 'benefit'],
      ['b', 'harm'],
      ['c', 'none'],
      ['d', 'no_object'],
      ['e', 'stale'],
    ]);
    expect(events).toEqual([
      { subject: 'a', object: 'gov', kind: 'policy_benefit', source: 'politics', causedBy: 'fiscal:9', points: { trust: 6, affection: 4 } },
      { subject: 'b', object: 'gov', kind: 'policy_harm', source: 'politics', causedBy: 'fiscal:9', points: { trust: -2.5, anger: 5 } },
    ]);
  });
});

let db: TestDatabase;
let pool: Pool;
let player: string;

beforeAll(async () => {
  db = await createTestDatabase('govint');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV);
  await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: 'QBXGOV', eventId: randomUUID(), virtualTime: SEED_VT }));
  player = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
});

afterAll(async () => {
  await db?.drop();
});

async function holder(office: string): Promise<string> {
  return (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = $1 AND status = 'active'`, [office])).rows[0]!.h;
}

describe('migração 0053 e seed', () => {
  it('cada deputado, secretário, vice e prefeito NPC tem interesses coerentes com o partido; o seed é idempotente', async () => {
    const { rows } = await pool.query<{ office_code: string; kind: string; party_code: string; n: number; region_ok: boolean }>(
      `SELECT m.office_code, o.kind, m.party_code, count(i.*)::int AS n,
              bool_and(i.region_code IS NOT DISTINCT FROM (CASE WHEN o.kind IN ('deputy', 'mayor') THEN o.region_code END)) AS region_ok
         FROM mandates m JOIN offices o ON o.code = m.office_code LEFT JOIN npc_interests i ON i.citizen_id = m.holder_citizen_id
        WHERE m.status = 'active' AND o.kind IN ('deputy', 'secretary', 'vice_governor', 'mayor')
        GROUP BY 1, 2, 3 ORDER BY 1`,
    );
    expect(rows.length).toBe(15 + 4 + 1 + 3);
    for (const r of rows) {
      expect(r.n, r.office_code).toBeGreaterThan(0);
      expect(r.region_ok, r.office_code).toBe(true);
    }
    // Partido: o imposto segue o tax_pref; a área preferida tem peso ≥ 600.
    const taxes = await pool.query<{ party_code: string; stance: number }>(
      `SELECT DISTINCT m.party_code, i.stance FROM npc_interests i JOIN mandates m ON m.holder_citizen_id = i.citizen_id AND m.status = 'active'
        WHERE i.sector = 'taxes' ORDER BY 1`,
    );
    expect(taxes.rows).toEqual([
      { party_code: 'mercado', stance: -1 },
      { party_code: 'popular', stance: 1 },
    ]);
    const sec = await holder('state.secretary.health');
    expect((await pool.query(`SELECT sector, stance, weight FROM npc_interests WHERE citizen_id = $1 ORDER BY sector`, [sec])).rows).toEqual([
      { sector: 'health', stance: 1, weight: 900 },
      { sector: 'infrastructure', stance: 1, weight: 600 },
    ]);
    const before = Number((await pool.query('SELECT count(*) AS n FROM npc_interests')).rows[0].n);
    await seedGovernment(pool, GOV);
    expect(await withTransaction(pool, (c) => ensureNpcInterests(c, GOV.worldSeed))).toBe(0);
    expect(Number((await pool.query('SELECT count(*) AS n FROM npc_interests')).rows[0].n)).toBe(before);
  });

  it('a fonte politics entra no CHECK do livro dos pares; as outras continuam; a reação é só de acréscimo', async () => {
    const def = (await pool.query<{ d: string }>(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'relationship_entries_source_check'`,
    )).rows[0]!.d;
    for (const s of ['speech', 'economy', 'task', 'commitment', 'prune', 'rebase', 'politics']) expect(def).toContain(`'${s}'`);
    const sec = await holder('state.secretary.health');
    await pool.query(
      `INSERT INTO gov_policy_reactions (cause, subject_id, measure, object_id, impact, effect, virtual_time) VALUES ('fiscal:test', $1, 'fiscal', NULL, 0, 'no_object', $2)`,
      [sec, SEED_VT],
    );
    await expect(pool.query(`DELETE FROM gov_policy_reactions WHERE cause = 'fiscal:test'`)).rejects.toThrow(/só acréscimo/);
    await expect(
      pool.query(`INSERT INTO npc_interests (citizen_id, sector, stance, weight, ambition, caused_by) VALUES ($1, 'culture', 1, 10, 10, 'seed:x')`, [sec]),
    ).rejects.toThrow(/npc_interests_sector_check/);
  });

  it('paridade: lw_gov_interest_term = I do TypeScript e a S de 8 argumentos = voteScore, em muitos casos', async () => {
    const effectsList: BillEffect[][] = [
      [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 800 }],
      [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 900 }],
      [{ kind: 'set_spending_total', weekly_cents: 500_000 }],
      [{ kind: 'set_budget_shares', shares_bps: { security: 2500, health: 3000, education: 2500, infrastructure: 2000 } }],
      [
        { kind: 'set_spending_total', weekly_cents: 999_999_999_900 },
        { kind: 'set_budget_shares', shares_bps: { security: 100, health: 100, education: 9700, infrastructure: 100 } },
        { kind: 'set_tax_rate', tax: 'income', rate_bps: 1000 },
      ],
    ];
    const sets: Interest[][] = [[]];
    for (const party of [POPULAR, MERCADO, RENOVA]) {
      for (const [office, kind, region] of [
        ['state.deputy.los_santos.1', 'deputy', 'los_santos'],
        ['state.deputy.sandy_shores.1', 'deputy', 'sandy_shores'],
        ['state.secretary.education', 'secretary', null],
        ['state.vice_governor', 'vice_governor', null],
      ] as const) {
        sets.push(deriveInterests({ citizen_id: `${office}:${party.code}`, office_code: office, office_kind: kind, region_code: region, party }, 'w'));
      }
    }
    let n = 0;
    for (const effects of effectsList) {
      for (const interests of sets) {
        const ts = interestTerm(effects, BASE, interests);
        expect(await withTransaction(pool, (c) => sqlInterestTerm(c, effects, BASE, interests))).toBe(ts);
        const t = { P: 333, R: -500, g: 1, O: -77, I: ts, A: 250, eps: -7 };
        const s = (
          await pool.query<{ s: number }>(`SELECT lw_gov_vote_score($1, $2, $3, $4, $5, $6, $7, $8::jsonb) AS s`, [
            t.P, t.R, t.g, t.O, t.I, t.A, t.eps, JSON.stringify(GOV.voteWeights),
          ])
        ).rows[0]!.s;
        expect(s).toBe(voteScore(t, GOV.voteWeights));
        n++;
      }
    }
    expect(n).toBe(effectsList.length * sets.length);
    // A S de 7 argumentos (0036) continua igual: sem I.
    const old = (await pool.query<{ s: number }>(`SELECT lw_gov_vote_score(333, -500, 1, -77, 250, -7, $1::jsonb) AS s`, [JSON.stringify(GOV.voteWeights)])).rows[0]!.s;
    expect(old).toBe(voteScore({ P: 333, R: -500, g: 1, O: -77, I: 0, A: 250, eps: -7 }, GOV.voteWeights));
  });

  it('GOV-07: a sessão grava I em inputs e confere SQL = TypeScript para cada deputado', async () => {
    const at = plus(SEED_VT, 2 * DAY);
    const r = await runLegislaturePass(pool, REL, GOV, { now: at, logger: SILENT });
    expect(r.failed).toBe(0);
    expect(r.sessions.map((s) => s.number)).toEqual([1, 2]);
    const { rows } = await pool.query<{ inputs: { I: number; S: number; B: number; P: number; R: number; g: number; O: number } }>(
      `SELECT inputs FROM bill_votes`,
    );
    expect(rows).toHaveLength(30);
    for (const { inputs } of rows) {
      expect(Number.isInteger(inputs.I)).toBe(true);
      expect(inputs.B).toBe(baseScore(inputs, GOV.voteWeights));
    }
    // "Mais saúde" (projeto 1): o popular ganha com saúde e educação (I > 0); o mercado perde (I < 0).
    const byParty = await pool.query<{ party_code: string; min: number; max: number }>(
      `SELECT m.party_code, min((v.inputs->>'I')::int) AS min, max((v.inputs->>'I')::int) AS max
         FROM bill_votes v JOIN bills b ON b.id = v.bill_id JOIN mandates m ON m.id = v.mandate_id WHERE b.number = 1 GROUP BY 1 ORDER BY 1`,
    );
    const p = Object.fromEntries(byParty.rows.map((x) => [x.party_code, x]));
    expect(p.popular!.min).toBeGreaterThan(0);
    expect(p.mercado!.max).toBeLessThan(0);
    for (const s of await pool.query<{ id: string }>(`SELECT id FROM bills WHERE status = 'passed'`).then((x) => x.rows)) {
      const v = await withTransaction(pool, (c) => decideBill(c, { citizenId: player, billId: s.id, decision: 'veto', at: plus(at, HOUR), causedBy: `event:${randomUUID()}` }));
      expect(v).toMatchObject({ ok: true, status: 'vetoed' });
    }
  });
});

describe('calibração do corte de gasto do governador (revisão do PR 120, B3)', () => {
  type Band = 'neutral' | 'good' | 'admired';
  type Tally = { yes: number; no: number; abstain: number; passed: boolean };
  /** Os 15 deputados do seed votando um corte do gasto total com o governador a favor (g = +1), O = 0. */
  async function table(cutPct: number, withEps: boolean): Promise<Record<Band, Tally>> {
    return withTransaction(pool, async (c) => {
      const ref = await latestFiscal(c);
      const effects: BillEffect[] = [{ kind: 'set_spending_total', weekly_cents: Math.floor((ref.spending_weekly_cents * (100 - cutPct)) / 100 / 100) * 100 }];
      const { rows } = await c.query<{ citizen_id: string; office_code: string; party_code: string }>(
        `SELECT holder_citizen_id AS citizen_id, office_code, party_code FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active' ORDER BY office_code`,
      );
      expect(rows.length).toBe(15);
      const out = {} as Record<Band, Tally>;
      for (const band of ['neutral', 'good', 'admired'] as const) {
        const t: Tally = { yes: 0, no: 0, abstain: 0, passed: false };
        for (const d of rows) {
          const P = partyTerm(effects, ref, await partyPrefs(c, d.party_code));
          const I = interestTerm(effects, ref, await interestsOf(c, d.citizen_id));
          const eps = withEps ? epsilonOf(GOV.worldSeed, d.office_code, 99, GOV.voteWeights.epsilon) : 0;
          t[voteOf(voteScore({ P, R: RELATION_TERM[band], g: 1, O: 0, I, A: 0, eps }, GOV.voteWeights), GOV.voteWeights.theta)]++;
        }
        t.passed = t.yes > t.no;
        out[band] = t;
      }
      return out;
    });
  }

  it('15 deputados: corte moderado passa com reputação boa e o partido alinhado; corte grande só com o governador admirado', async () => {
    // (sim / não / abstenção), ε = 0, como na revisão. Renova (o partido do governador) não tem
    // preferência de gasto: o que pesa é o I das áreas dela. Popular é contra cortar; Mercado, a favor.
    // Corte moderado (10%): o I da Renova é −40 (−10 no voto); a reputação boa (+150) leva a Renova ao sim.
    expect(await table(10, false)).toEqual({
      neutral: { yes: 5, no: 5, abstain: 5, passed: false },
      good: { yes: 10, no: 5, abstain: 0, passed: true },
      admired: { yes: 10, no: 5, abstain: 0, passed: true },
    });
    // Corte grande (40%): o I da Renova é −640 (−160 no voto). Neutra: a Renova vota contra; boa: se
    // abstém e o projeto cai no empate; admirado: passa.
    expect(await table(40, false)).toEqual({
      neutral: { yes: 5, no: 10, abstain: 0, passed: false },
      good: { yes: 5, no: 5, abstain: 5, passed: false },
      admired: { yes: 10, no: 5, abstain: 0, passed: true },
    });
    // Com o ε de verdade (±20), o resultado de cada faixa não muda.
    for (const pct of [10, 40]) {
      const a = await table(pct, false);
      const b = await table(pct, true);
      expect([b.neutral.passed, b.good.passed, b.admired.passed]).toEqual([a.neutral.passed, a.good.passed, a.admired.passed]);
    }
  });
});

describe('medidas do governo nas relações (fonte politics)', () => {
  let now = SEED_VT;
  let consumer: RelationshipEventConsumer;
  beforeAll(() => {
    consumer = new RelationshipEventConsumer({ pool, cfg: REL, now: async () => now, logger: SILENT, policy: new GovPolicyReactions(GOV) });
  });

  async function entries(cause: string) {
    return (
      await pool.query<{ subject_id: string; object_id: string; kind: string; d_trust: number; d_affection: number; d_anger: number }>(
        `SELECT subject_id, object_id, kind, d_trust, d_affection, d_anger FROM relationship_entries WHERE caused_by = $1 AND source = 'politics'`,
        [cause],
      )
    ).rows;
  }

  async function reactions(cause: string) {
    return (await pool.query<{ subject_id: string; measure: string; impact: number; effect: string }>(
      `SELECT subject_id, measure, impact, effect FROM gov_policy_reactions WHERE cause = $1`,
      [cause],
    )).rows;
  }

  it('veto: quem ganharia com o projeto perde (rancor do governador); quem perderia agradece', async () => {
    now = plus(SEED_VT, 3 * DAY);
    const r = await withTransaction(pool, (c) =>
      proposeBill(c, GOV, {
        citizenId: player,
        title: 'Mais segurança',
        effects: [{ kind: 'set_budget_shares', shares_bps: { security: 4000, health: 1500, education: 2500, infrastructure: 2000 } }],
        at: now,
        causedBy: `event:${randomUUID()}`,
      }),
    );
    if (!r.ok) throw new Error(r.reason);
    const deadline = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [r.bill_id])).rows[0]!.d;
    await runLegislaturePass(pool, REL, ALL_YES, { now: deadline, logger: SILENT });
    const v = await withTransaction(pool, (c) => decideBill(c, { citizenId: player, billId: r.bill_id, decision: 'veto', at: plus(deadline, HOUR), causedBy: `event:${randomUUID()}` }));
    expect(v).toMatchObject({ ok: true, status: 'vetoed' });
    now = plus(deadline, 2 * HOUR);
    await consumer.drain({ prune: false });
    const vetoed = (await pool.query<{ id: string; number: number }>(`SELECT id, number FROM bills WHERE status = 'vetoed' ORDER BY number`)).rows;
    expect(vetoed.map((b) => b.id)).toContain(r.bill_id);
    const security = await holder('state.secretary.security');
    const health = await holder('state.secretary.health');
    const rv = await reactions(`bill:${r.bill_id}:vetoed`);
    // O veto tira da segurança o que o projeto daria (+33%: 444, pasta 900 e infraestrutura 600 parada:
    // 266): o secretário dela sente rancor. A saúde perderia 40% (−640 → −384): o secretário agradece.
    expect(rv.find((x) => x.subject_id === security)).toMatchObject({ measure: 'veto', impact: -266, effect: 'harm' });
    expect(rv.find((x) => x.subject_id === health)).toMatchObject({ measure: 'veto', impact: 384, effect: 'benefit' });
    for (const b of vetoed) {
      const rs = await reactions(`bill:${b.id}:vetoed`);
      expect(rs.length).toBe(23);
      expect(rs.every((r) => r.measure === 'veto')).toBe(true);
      const es = await entries(`bill:${b.id}:vetoed`);
      expect(es.length).toBe(rs.filter((r) => r.effect === 'benefit' || r.effect === 'harm').length);
      for (const e of es) {
        expect(e.object_id).toBe(player);
        const r = rs.find((x) => x.subject_id === e.subject_id)!;
        if (r.effect === 'harm') expect([e.kind, e.d_anger > 0, e.d_trust < 0]).toEqual(['policy_harm', true, true]);
        else expect([e.kind, e.d_trust > 0, e.d_affection > 0]).toEqual(['policy_benefit', true, true]);
      }
    }
  });

  it('decreto que tira de segurança e põe em saúde: vale na semana seguinte; gratidão e rancor proporcionais; idempotente', async () => {
    const cause = `decree:${randomUUID()}`;
    const week = nextWeek(weekOf(now));
    const shares = { security: 1500, health: 4000, education: 2500, infrastructure: 2000 };
    const f = await withTransaction(pool, async (c) => {
      const ref = (await c.query(`SELECT income_tax_bps, consumption_tax_bps, spending_weekly_cents FROM fiscal_params ORDER BY id DESC LIMIT 1`)).rows[0];
      return (
        await c.query<{ id: string }>(
          `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
          [week.period, ref.income_tax_bps, ref.consumption_tax_bps, ref.spending_weekly_cents, JSON.stringify(shares), cause],
        )
      ).rows[0]!.id;
    });
    const fcause = `fiscal:${f}`;
    // Antes de valer, nada.
    now = plus(week.start, -1);
    await consumer.drain({ prune: false });
    expect(await reactions(fcause)).toEqual([]);
    now = plus(week.start, HOUR);
    const first = await consumer.drain({ prune: false });
    expect(first.applied).toBeGreaterThan(0);
    const rs = await reactions(fcause);
    expect(rs.length).toBe(23);
    expect(rs.every((r) => r.measure === 'decree')).toBe(true);
    // Secretário da saúde: a pasta (900) cresce 60% (satura em 1000) e infraestrutura (600) parada → I = 600: gratidão.
    const health = await holder('state.secretary.health');
    expect(rs.find((r) => r.subject_id === health)).toMatchObject({ impact: 600, effect: 'benefit' });
    // Secretário da segurança: a pasta (900) perde 50% (−1000) e infraestrutura (600) parada → I = −600: rancor.
    const security = await holder('state.secretary.security');
    expect(rs.find((r) => r.subject_id === security)).toMatchObject({ impact: -600, effect: 'harm' });
    const es = await entries(fcause);
    const eh = es.find((e) => e.subject_id === health)!;
    const esec = es.find((e) => e.subject_id === security)!;
    expect(eh).toMatchObject({ kind: 'policy_benefit', object_id: player });
    expect(esec).toMatchObject({ kind: 'policy_harm', object_id: player });
    // Proporcional: 600 dá 60% dos pontos de |I| = 1000 (confiança +6 → +3,6; −5 → −3).
    expect(eh.d_trust).toBe(3600);
    expect(esec.d_trust).toBe(-3000);
    // Reprocessar não grava de novo.
    const again = await consumer.drain({ prune: false });
    expect(again.applied).toBe(0);
    expect((await entries(fcause)).length).toBe(es.length);
  });

  it('medida velha demais (mais de 7 dias virtuais) é registrada como stale, sem efeito no par', async () => {
    const week = nextWeek(weekOf(now));
    const cause = `contingency:${randomUUID()}`;
    const f = (
      await pool.query<{ id: string }>(
        `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
         SELECT $1, income_tax_bps, consumption_tax_bps, spending_weekly_cents / 200 * 100, shares_bps, $2 FROM fiscal_params ORDER BY id DESC LIMIT 1
         RETURNING id`,
        [week.period, cause],
      )
    ).rows[0]!.id;
    now = plus(week.start, 9 * DAY);
    await consumer.drain({ prune: false });
    const rs = await reactions(`fiscal:${f}`);
    expect(rs.length).toBe(23);
    expect(rs.every((r) => r.effect === 'stale' && r.measure === 'fiscal')).toBe(true);
    expect(await entries(`fiscal:${f}`)).toEqual([]);
  });

  it('R1: o objeto da medida é o governador em exercício no instante dela, não o de agora', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const t = plus(now, 10 * DAY);
      // O vice assume em t (sucessão feita à mão, desfeita no fim).
      const npc = (
        await c.query<{ id: string }>(
          `UPDATE mandates SET status = 'ended', ended_reason = 'resignation', ended_virtual = $1
            WHERE office_code = 'state.vice_governor' AND status = 'active' RETURNING holder_citizen_id AS id`,
          [t],
        )
      ).rows[0]!.id;
      await c.query(`UPDATE mandates SET status = 'ended', ended_reason = 'resignation', ended_virtual = $1 WHERE office_code = 'state.governor' AND status = 'active'`, [t]);
      await c.query(
        `INSERT INTO mandates (office_code, holder_citizen_id, party_code, status, started_virtual, caused_by) VALUES ('state.governor', $1, 'renova', 'active', $2, 'test:r1')`,
        [npc, t],
      );
      expect(await governorAt(c, plus(t, -HOUR))).toBe(player);
      expect(await governorAt(c, plus(t, HOUR))).toBe(npc);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('R5: o deputado nomeado secretário ganha a pasta; o suplente que assume a cadeira, os interesses de deputado', async () => {
    const dep = (await pool.query<{ h: string; office_code: string }>(
      `SELECT holder_citizen_id AS h, office_code FROM mandates WHERE status = 'active' AND party_code = 'popular' AND office_code LIKE 'state.deputy.los_santos.%' ORDER BY office_code LIMIT 1`,
    )).rows[0]!;
    const before = (await pool.query(`SELECT sector, region_code FROM npc_interests WHERE citizen_id = $1 ORDER BY sector`, [dep.h])).rows;
    expect(before.every((r) => r.region_code === 'los_santos')).toBe(true);
    const r = await withTransaction(pool, (c) =>
      appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.education', appointeeId: dep.h, at: now, causedBy: `event:${randomUUID()}` }),
    );
    expect(r).toMatchObject({ ok: true, status: 'active' });
    await runLegislaturePass(pool, REL, GOV, { now, logger: SILENT });
    const after = await pool.query<{ sector: string; stance: number; weight: number; region_code: string | null; caused_by: string }>(
      `SELECT sector, stance, weight, region_code, caused_by FROM npc_interests WHERE citizen_id = $1
        ORDER BY array_position(ARRAY['security', 'health', 'education', 'infrastructure', 'taxes'], sector)`,
      [dep.h],
    );
    expect(after.rows.map(({ sector, stance, weight, region_code }) => ({ sector, stance, weight, region_code }))).toEqual([
      { sector: 'security', stance: 1, weight: 200, region_code: null },
      { sector: 'health', stance: 1, weight: 600, region_code: null },
      { sector: 'education', stance: 1, weight: 900, region_code: null },
      { sector: 'infrastructure', stance: 1, weight: 200, region_code: null },
      { sector: 'taxes', stance: 1, weight: 500, region_code: null },
    ]);
    expect(after.rows.every((x) => x.caused_by === 'gov:interests:state.secretary.education')).toBe(true);
    const sub = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = $1 AND status = 'active'`, [dep.office_code])).rows[0]!.h;
    expect(sub).not.toBe(dep.h);
    const subRows = (await pool.query<{ region_code: string | null; caused_by: string }>(`SELECT region_code, caused_by FROM npc_interests WHERE citizen_id = $1`, [sub])).rows;
    expect(subRows.length).toBeGreaterThan(0);
    expect(subRows.every((x) => x.region_code === 'los_santos' && x.caused_by.endsWith(`:${dep.office_code}`))).toBe(true);
    // Idempotente: a próxima passada não mexe em ninguém.
    expect(await withTransaction(pool, (c) => ensureNpcInterests(c, GOV.worldSeed))).toBe(0);
  });

  it('sem a porta do governo, a fonte politics não roda', async () => {
    const plain = new RelationshipEventConsumer({ pool, cfg: REL, now: async () => now, logger: SILENT });
    expect(await plain.policies()).toBe(0);
  });

  it('lei sancionada pelo governador entra como law: o deputado do popular agradece o aumento de imposto que o partido quer', async () => {
    const at = now;
    const r = await withTransaction(pool, (c) =>
      proposeBill(c, GOV, { citizenId: player, title: 'Renda a 15%', effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 1500 }], at, causedBy: `event:${randomUUID()}` }),
    );
    if (!r.ok) throw new Error(r.reason);
    const deadline = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [r.bill_id])).rows[0]!.d;
    await runLegislaturePass(pool, REL, ALL_YES, { now: deadline, logger: SILENT });
    const s = await withTransaction(pool, (c) => decideBill(c, { citizenId: player, billId: r.bill_id, decision: 'sanction', at: plus(deadline, HOUR), causedBy: `event:${randomUUID()}` }));
    expect(s).toMatchObject({ ok: true, status: 'enacted' });
    const fid = (await pool.query<{ f: string }>('SELECT enacted_fiscal_id AS f FROM bills WHERE id = $1', [r.bill_id])).rows[0]!.f;
    const week = (await pool.query<{ w: string }>('SELECT valid_from_week AS w FROM fiscal_params WHERE id = $1', [fid])).rows[0]!.w;
    now = plus(weekByPeriod(week).start, HOUR);
    await consumer.drain({ prune: false });
    const rs = await reactions(`fiscal:${fid}`);
    expect(rs.every((x) => x.measure === 'law')).toBe(true);
    const popularDeputy = (await pool.query<{ h: string }>(
      `SELECT holder_citizen_id AS h FROM mandates WHERE status = 'active' AND party_code = 'popular' AND office_code LIKE 'state.deputy.%' ORDER BY office_code LIMIT 1`,
    )).rows[0]!.h;
    const mercadoDeputy = (await pool.query<{ h: string }>(
      `SELECT holder_citizen_id AS h FROM mandates WHERE status = 'active' AND party_code = 'mercado' AND office_code LIKE 'state.deputy.%' ORDER BY office_code LIMIT 1`,
    )).rows[0]!.h;
    // Alíquotas somadas +27,7% (1800 → 2300): imposto 555 e a receita das áreas 308. O Popular quer
    // as duas coisas: 361. O Mercado perde no imposto e nas áreas que quer menores: −163.
    expect(rs.find((x) => x.subject_id === popularDeputy)).toMatchObject({ impact: 361, effect: 'benefit' });
    expect(rs.find((x) => x.subject_id === mercadoDeputy)).toMatchObject({ impact: -163, effect: 'harm' });
  });

  async function freezeDecree(week: string, frozen: Record<string, number>): Promise<string> {
    return (
      await pool.query<{ id: string }>(
        `INSERT INTO gov_budget_freezes (valid_from_week, frozen_bps, detail, event_id, created_virtual, caused_by)
         VALUES ($1, $2::jsonb, '{}'::jsonb, $3, $4, $5) RETURNING id`,
        [week, JSON.stringify({ security: 0, health: 0, education: 0, infrastructure: 0, ...frozen }), randomUUID(), now, `decree:${randomUUID()}`],
      )
    ).rows[0]!.id;
  }

  it('B4: contingenciamento entra como decreto; o corte é dano, o descongelamento só compensa (ciclo com confiança ≤ 0 e raiva residual)', async () => {
    const w1 = nextWeek(weekOf(now));
    const w2 = nextWeek(w1);
    const frozen = await freezeDecree(w1.period, { health: 3000 });
    // Antes de valer, nada.
    now = plus(w1.start, -1);
    await consumer.drain({ prune: false });
    expect(await reactions(`freeze:${frozen}`)).toEqual([]);
    now = plus(w1.start, HOUR);
    await consumer.drain({ prune: false });
    const rf = await reactions(`freeze:${frozen}`);
    // Um por personagem político (24: o suplente do R5 entrou).
    expect(rf.length).toBe(24);
    expect(rf.every((r) => r.measure === 'decree')).toBe(true);
    const health = await holder('state.secretary.health');
    const security = await holder('state.secretary.security');
    const base = (await withTransaction(pool, (c) => latestFiscal(c)))!;
    const hi = await interestsOf(pool, health);
    // A saúde perde 30%: d = −3000, quadrática −360 na pasta (peso 900) e infraestrutura (600) parada:
    // I = trunc(−360 × 900 / 1500) = −216.
    const cut = interestTermStates(withFreeze(base, NO_FREEZE), withFreeze(base, { ...NO_FREEZE, health: 3000 }), hi);
    expect(cut).toBe(-216);
    expect(rf.find((r) => r.subject_id === health)).toMatchObject({ impact: cut, effect: 'harm' });
    // A segurança não muda: nada.
    expect(rf.find((r) => r.subject_id === security)).toMatchObject({ impact: 0, effect: 'none' });
    const ef = (await entries(`freeze:${frozen}`)).find((e) => e.subject_id === health)!;
    expect(ef).toMatchObject({ kind: 'policy_harm', object_id: player });
    expect([ef.d_trust < 0, ef.d_anger > 0]).toEqual([true, true]);

    // Descongela na semana seguinte. A volta é medida contra o gasto da lei, como o corte: +30%, +360 na
    // pasta, I = +216. Mas descongelar só compensa: o teto é o dano em confiança (5 × 216 = 1080), já
    // esfriado por uma semana (meia-vida de 90 dias: 1023), em impacto de benefit (÷ 6): 170. A
    // confiança volta 6 × 170 = 1020, menos do que ainda faltava.
    const thawed = await freezeDecree(w2.period, {});
    now = plus(w2.start, HOUR);
    await consumer.drain({ prune: false });
    const rt = await reactions(`freeze:${thawed}`);
    expect(rt.length).toBe(rf.length);
    expect(interestTermStates(withFreeze(base, NO_FREEZE), withFreeze(base, { ...NO_FREEZE, health: -3000 }), hi)).toBe(216);
    expect(freezeCompensationCap([{ harm: true, impact: 216, t: 0 }], 0, 90)).toBe(180);
    expect(freezeCompensationCap([{ harm: true, impact: 216, t: 0 }], 7 * DAY, 90)).toBe(170);
    expect(rt.find((r) => r.subject_id === health)).toMatchObject({ measure: 'decree', impact: 170, effect: 'benefit' });
    expect((await entries(`freeze:${thawed}`)).find((e) => e.subject_id === health)).toMatchObject({ kind: 'policy_benefit', object_id: player });

    // O ciclo fecha com a confiança em 0 ou abaixo e a raiva do corte ainda lá.
    const cycle = async () =>
      (
        await pool.query<{ trust: string; anger: string }>(
          `SELECT coalesce(sum(d_trust), 0) AS trust, coalesce(sum(d_anger), 0) AS anger FROM relationship_entries
            WHERE source = 'politics' AND caused_by LIKE 'freeze:%' AND subject_id = $1 AND object_id = $2`,
          [health, player],
        )
      ).rows[0]!;
    const c1 = await cycle();
    expect(Number(c1.trust)).toBeLessThanOrEqual(0);
    expect(Number(c1.anger)).toBeGreaterThan(0);

    // Em passos abaixo do mínimo (15% e mais 15%: I = −54 cada, nada no par) e descongelando de uma vez
    // (+216 pela lei): sem dano a compensar, a volta não dá nada. Nada de ganhar confiança no vaivém.
    const w3 = nextWeek(w2);
    const w4 = nextWeek(w3);
    const w5 = nextWeek(w4);
    const steps: string[] = [];
    for (const [w, bps] of [[w3, 1500], [w4, 3000], [w5, 0]] as const) {
      steps.push(await freezeDecree(w.period, bps ? { health: bps } : {}));
      now = plus(w.start, HOUR);
      await consumer.drain({ prune: false });
    }
    const hs = await Promise.all(steps.map(async (id) => (await reactions(`freeze:${id}`)).find((r) => r.subject_id === health)!));
    expect(hs.map((r) => [r.impact, r.effect])).toEqual([[-54, 'none'], [-54, 'none'], [0, 'none']]);
    const c2 = await cycle();
    expect(Number(c2.trust)).toBe(Number(c1.trust));
    expect(Number(c2.trust)).toBeLessThanOrEqual(0);
    // Reprocessar não grava de novo.
    expect((await consumer.drain({ prune: false })).applied).toBe(0);
  });

  it('R12: esperar semanas para descongelar não deixa a confiança acima do repouso (o teto usa o dano esfriado)', () => {
    const H = 90;
    // A confiança que sobra do corte depois de k semanas, mais a que volta com o teto: nunca acima de 0.
    for (const k of [0, 1, 4, 13, 26, 52]) {
      const t = k * 7 * DAY;
      const cap = freezeCompensationCap([{ harm: true, impact: 216, t: 0 }], t, H);
      const left = -5 * 216 * Math.pow(2, -t / (H * DAY));
      expect(left + 6 * Math.min(216, cap)).toBeLessThanOrEqual(0);
    }
    expect(freezeCompensationCap([{ harm: true, impact: 216, t: 0 }], 13 * 7 * DAY, H)).toBe(89);
    // O que já voltou também esfria, e conta contra o teto.
    expect(freezeCompensationCap([{ harm: true, impact: 216, t: 0 }, { harm: false, impact: 170, t: 7 * DAY }], 7 * DAY, H)).toBe(0);
  });

  it('R11: congelamento velho demais (stale) no mesmo lote não paga o descongelamento novo', async () => {
    const education = await holder('state.secretary.education');
    const w6 = nextWeek(weekOf(now));
    const w7 = nextWeek(w6);
    const w8 = nextWeek(w7);
    const old = await freezeDecree(w6.period, { education: 3000 });
    const thaw = await freezeDecree(w8.period, {});
    // O consumidor só passa duas semanas depois: os dois no mesmo lote, o congelamento com 14 dias.
    now = plus(w8.start, HOUR);
    await consumer.drain({ prune: false });
    const fo = (await reactions(`freeze:${old}`)).find((r) => r.subject_id === education)!;
    expect(fo.impact).toBeLessThanOrEqual(-100);
    expect(fo.effect).toBe('stale');
    // Sem dano gravado, nada a compensar: a volta da verba sai com impacto 0.
    expect((await reactions(`freeze:${thaw}`)).find((r) => r.subject_id === education)).toMatchObject({ impact: 0, effect: 'none' });
    expect((await entries(`freeze:${thaw}`)).filter((e) => e.subject_id === education)).toEqual([]);
  });

  it('R8: medida cujo antes e depois não se reconstrói (contingenciamento sem linha fiscal vigente) sai com impacto 0', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const id = (
        await c.query<{ id: string }>(
          `INSERT INTO gov_budget_freezes (valid_from_week, frozen_bps, detail, event_id, created_virtual, caused_by)
           VALUES ('2020-W01', '{"security":0,"health":3000,"education":0,"infrastructure":0}'::jsonb, '{}'::jsonb, $1, $2, $3) RETURNING id`,
          [randomUUID(), now, `decree:${randomUUID()}`],
        )
      ).rows[0]!.id;
      const { causes, reactions: rs } = await new GovPolicyReactions(GOV).pending(c, now, 10);
      expect(causes).toBe(1);
      const mine = rs.filter((r) => r.cause === `freeze:${id}`);
      expect(mine.length).toBe(24);
      expect(mine.every((r) => r.impact === 0 && r.measure === 'decree')).toBe(true);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
