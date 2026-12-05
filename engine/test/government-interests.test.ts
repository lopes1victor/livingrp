// Etapa 3 da frente de IA (emenda 3 do ADR 0011, migração 0053): interesses dos personagens
// políticos, o termo I no voto (paridade SQL ↔ TypeScript, GOV-07) e as medidas do governo nas
// relações (fonte politics do ADR 0010 §4.4).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import {
  applyEffects,
  baseScore,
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

  it('I: média ponderada das direções, truncada; sem interesses, 0; o voto soma trunc(w_interest·I/1000)', () => {
    const health: Interest[] = [{ sector: 'health', stance: 1, weight: 600 }];
    const moreHealth: BillEffect[] = [{ kind: 'set_budget_shares', shares_bps: { security: 2500, health: 3000, education: 2500, infrastructure: 2000 } }];
    expect(interestTerm(moreHealth, BASE, health)).toBe(1000);
    expect(interestTerm(moreHealth, BASE, [{ sector: 'security', stance: 1, weight: 600 }])).toBe(-1000);
    expect(interestTerm(moreHealth, BASE, [])).toBe(0);
    // 600 a favor, 300 contra, 200 parado: (600 − 300) × 1000 / 1100 = 272 (truncado).
    const mixed: Interest[] = [
      { sector: 'health', stance: 1, weight: 600 },
      { sector: 'security', stance: 1, weight: 300 },
      { sector: 'infrastructure', stance: 1, weight: 200 },
    ];
    expect(interestTerm(moreHealth, BASE, mixed)).toBe(272);
    // Gasto total maior: toda área com fatia igual cresce; impostos: alíquotas somadas.
    expect(interestTerm([{ kind: 'set_spending_total', weekly_cents: 2_000_000 }], BASE, mixed)).toBe(1000);
    expect(interestTerm([{ kind: 'set_tax_rate', tax: 'income', rate_bps: 800 }], BASE, [{ sector: 'taxes', stance: -1, weight: 500 }])).toBe(1000);
    // Fatia menor com gasto maior: o gasto da área é o produto (sem arredondamento).
    const after = applyEffects(BASE, [
      { kind: 'set_spending_total', weekly_cents: 2_000_000 },
      { kind: 'set_budget_shares', shares_bps: { security: 1600, health: 3400, education: 3000, infrastructure: 2000 } },
    ]);
    expect(interestTermStates(BASE, after, [{ sector: 'security', stance: 1, weight: 1 }])).toBe(1000);
    const w = { ...GOV.voteWeights, interest: 250 };
    expect(baseScore({ P: 0, R: 0, g: 0, O: 0, I: 272 }, w)).toBe(68);
    expect(voteScore({ P: 0, R: 0, g: 0, O: 0, I: -999, A: 0, eps: 0 }, w)).toBe(-249);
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
        effects: [{ kind: 'set_budget_shares', shares_bps: { security: 3500, health: 2000, education: 2500, infrastructure: 2000 } }],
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
    // O veto tira da segurança o que o projeto daria: o secretário dela sente rancor; o da saúde, gratidão.
    expect(rv.find((x) => x.subject_id === security)).toMatchObject({ measure: 'veto', impact: -600, effect: 'harm' });
    expect(rv.find((x) => x.subject_id === health)).toMatchObject({ measure: 'veto', impact: 600, effect: 'benefit' });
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
    const shares = { security: 2500, health: 3000, education: 2500, infrastructure: 2000 };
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
    // Secretário da saúde: pasta +900 e infraestrutura parada → I = 900·1000/1500 = 600: gratidão.
    const health = await holder('state.secretary.health');
    expect(rs.find((r) => r.subject_id === health)).toMatchObject({ impact: 600, effect: 'benefit' });
    // Secretário da segurança: a pasta (900) perde e infraestrutura (600) parada → I = −600: rancor.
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

  it('sem a porta do governo, a fonte politics não roda', async () => {
    const plain = new RelationshipEventConsumer({ pool, cfg: REL, now: async () => now, logger: SILENT });
    expect(await plain.policies()).toBe(0);
  });

  it('lei sancionada pelo governador entra como law: o deputado do popular agradece o aumento de imposto que o partido quer', async () => {
    const at = now;
    const r = await withTransaction(pool, (c) =>
      proposeBill(c, GOV, { citizenId: player, title: 'Renda a 12%', effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 1200 }], at, causedBy: `event:${randomUUID()}` }),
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
    expect(rs.find((x) => x.subject_id === popularDeputy)).toMatchObject({ effect: 'benefit' });
    expect(rs.find((x) => x.subject_id === mercadoDeputy)).toMatchObject({ effect: 'harm' });
  });
});
