// Governo jogável, parte 1 (ADR 0011): seed da eleição fictícia, vínculo do jogador, trava office:,
// job do tesouro (gov:cohort_tax / gov:spend) e as conferências E1, E5 e E6.
// GOV-01, 02, 03, 04 (trava), 14 (tesouro, sem a retenção do domicílio), 15, 16, 17, 20 (leitura de
// mandates no rebaixamento) e 21 (linha vigente). Os demais ficam para as partes seguintes.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configFields } from '../src/config.js';
import { withTransaction, type Pool } from '../src/db.js';
import { closeCohortWeek, computeEconomyCheck, economyOptions, weekByPeriod } from '../src/domain/economy/index.js';
import {
  applyBps,
  approvalOf,
  baseApproval,
  bindPlayerGovernor,
  closeTreasuryWeek,
  cohortBases,
  cohortTaxOf,
  computeTreasuryCheck,
  dhondt,
  fiscalParamsFor,
  GOVERNOR_VOTE_BPS,
  nextTreasuryWeek,
  PALETO_BAY_RESIDENCES,
  govOptions,
  LEGISLATIVE_VOTE_BPS,
  opinionFiscalMilli,
  PALETO_BAY_POPULATION,
  recomputeOfficeLock,
  runTreasuryChecks,
  seedGovernment,
  spendFor,
  spendOf,
  splitVotes,
  treasuryAccountId,
  treasuryWeeksToCheck,
  type FiscalSnapshot,
  type GovOptions,
} from '../src/domain/government/index.js';
import { ensureCitizenAccount, getBalance, issueFromWorld, LedgerValidationError, postTransaction, sinkToWorld } from '../src/domain/ledger/index.js';
import { demotionLocks, REGIONS, seedPopulationMvp } from '../src/domain/population/index.js';
import { DEFAULT_ECONOMY_PRICES } from '../src/domain/economy/prices.js';
import { registerReplayableHandlers } from '../src/events/replay-check.js';
import { defaultRegionOf, regionOfFor } from '../src/tasks/density.js';
import { EventHandlerRegistry, type StoredEvent } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Segunda-feira, início da semana ISO 2027-W01. */
const W0 = new Date('2027-01-04T00:00:00.000Z');
const SEED_VT = new Date(W0.getTime() + 3_600_000);
const P = (n: number) => `2027-W${String(n + 1).padStart(2, '0')}`;
const at = (weeks: number) => new Date(W0.getTime() + weeks * WEEK);
const ECON = economyOptions();
const GOV: GovOptions = govOptions();

let db: TestDatabase;
let pool: Pool;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}

beforeAll(async () => {
  db = await createTestDatabase('gov');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, GOV);
});

afterAll(async () => {
  await db?.drop();
});

describe('contas inteiras (§3.5, §7)', () => {
  it("GOV-03: D'Hondt sobre os votos legislativos do seed dá 3/3/3, 1/1/1 e 1/1/1", () => {
    for (const [region, seats, expected] of [
      ['los_santos', 9, { renova: 3, popular: 3, mercado: 3 }],
      ['sandy_shores', 3, { renova: 1, popular: 1, mercado: 1 }],
      ['paleto_bay', 3, { renova: 1, popular: 1, mercado: 1 }],
    ] as const) {
      const votes = splitVotes(10_000, LEGISLATIVE_VOTE_BPS[region]);
      expect(dhondt(votes, seats)).toEqual(expected);
    }
    // Empate exato: a ordem dos partidos (renova, popular, mercado).
    expect(dhondt({ renova: 100, popular: 100, mercado: 100 }, 1)).toEqual({ renova: 1, popular: 0, mercado: 0 });
  });

  it('votos repartidos pelo maior resto somam o total; empate de restos pela ordem dos partidos', () => {
    const v = splitVotes(7, { renova: 3334, popular: 3333, mercado: 3333 });
    expect(v.renova + v.popular + v.mercado).toBe(7);
    expect(v).toEqual({ renova: 3, popular: 2, mercado: 2 });
  });

  it('aprovação inicial: +9 em Los Santos, +15 em Sandy Shores e Paleto Bay; região perdida simétrica e limitada', () => {
    expect(baseApproval('renova', GOVERNOR_VOTE_BPS.los_santos).base).toBe(9);
    expect(baseApproval('renova', GOVERNOR_VOTE_BPS.sandy_shores).base).toBe(15);
    expect(baseApproval('renova', GOVERNOR_VOTE_BPS.paleto_bay).base).toBe(15);
    expect(baseApproval('popular', GOVERNOR_VOTE_BPS.los_santos)).toMatchObject({ base: -9, winner_bps: 4000, margin: 4 });
    expect(baseApproval('mercado', GOVERNOR_VOTE_BPS.paleto_bay).base).toBe(-10);
  });

  it('GOV-16: a opinião é determinística; +100 bps no consumo dá −2 (low), −1 (mid) e 0 (high)', () => {
    const spend = { security: 300_000, health: 250_000, education: 250_000, infrastructure: 200_000 };
    const seed: FiscalSnapshot = { income_tax_bps: 1000, consumption_tax_bps: 800, spend, population: 1150 };
    const now: FiscalSnapshot = { ...seed, consumption_tax_bps: 900 };
    const run = () => (['low', 'mid', 'high'] as const).map((b) => opinionFiscalMilli(b, now, seed));
    expect(run()).toEqual(run());
    expect(run().map((f) => approvalOf(0, f.fiscal))).toEqual([-2, -1, 0]);
    expect(run().map((f) => f.fiscal)).toEqual([-2000, -1200, -600]);
    // Gasto per capita: +10% em saúde, mesma população → r = 100 milésimos; k_spend 20 × 100 × pref.
    const more = opinionFiscalMilli('low', { ...seed, spend: { ...spend, health: 275_000 } }, seed);
    expect(more.parts.health).toBe(Math.trunc((20 * 100 * 350) / 1000));
  });

  it('GOV-15 (teto): renda acima do teto emite só até o teto; a alíquota não abre folga; o consumo não é afetado', () => {
    const caps = { consumptionPerCapita: 100_000, wagePerWorker: 150_000 };
    const bases = { consumption: 5_000_000, income: 100 * 160_000, people: 100, workers: 100 };
    const t1 = cohortTaxOf(bases, { consumption_tax_bps: 800, income_tax_bps: 1000 }, caps);
    expect(t1.part_income).toBe(1_600_000);
    expect(t1.cap_income_cents).toBe(1_500_000);
    expect(t1.exceeded).toEqual(['income']);
    expect(t1.amount_cents).toBe(applyBps(5_000_000, 800) + 1_500_000);
    const t2 = cohortTaxOf(bases, { consumption_tax_bps: 800, income_tax_bps: 2000 }, caps);
    expect([t2.part_income, t2.cap_income_cents, t2.exceeded]).toEqual([3_200_000, 3_000_000, ['income']]);
  });

  it('o teto de consumo por pessoa fica acima do consumo per capita máximo das coortes (LW_ECON_PRICES padrão)', () => {
    const p = ECON.prices;
    const worstRent = Math.max(...Object.values(p.rent).map((r) => r[1] / 2));
    const perCapita = Math.max(p.food.adult, p.food.elder) + worstRent + 5 * p.transportPerDay + Math.max(...Object.values(p.cohortOther));
    expect(perCapita).toBeLessThan(GOV.capConsumptionPerCapita);
    expect(Math.max(...Object.values(GOV.cohortWage))).toBeLessThan(GOV.capWagePerWorker);
  });

  it('LW_GOV_ENABLED é desligado por padrão', () => {
    expect(configFields.shape.LW_GOV_ENABLED.parse(undefined)).toBe(false);
    expect(configFields.shape.LW_GOV_ENABLED.parse('true')).toBe(true);
  });
});

describe('seed do governo (§3.5)', () => {
  it('GOV-01 (antes do login): mandato reservado, 23 NPCs com trava office:, câmaras agregadas, votos ≤ eleitorado, tesouro 0, pesquisa positiva', async () => {
    const gov = await pool.query<{ holder_citizen_id: string | null; reserved_for: string; party_code: string; status: string }>(
      `SELECT holder_citizen_id, reserved_for, party_code, status FROM mandates WHERE office_code = 'state.governor'`,
    );
    expect(gov.rows).toEqual([{ holder_citizen_id: null, reserved_for: 'player', party_code: 'renova', status: 'active' }]);

    const npcs = await pool.query<{ office_code: string; lock: string; kind: string; tier: string; party: string; titles: string[] }>(
      `SELECT m.office_code, c.demotion_locked_reason AS lock, c.kind, c.population_tier AS tier, a.party_code AS party,
              array(SELECT o.title FROM occupations o WHERE o.citizen_id = c.id AND o.valid_to IS NULL ORDER BY o.title) AS titles
         FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
         JOIN party_affiliations a ON a.citizen_id = c.id AND a.valid_to IS NULL
        WHERE m.status = 'active' ORDER BY m.office_code`,
    );
    expect(npcs.rows).toHaveLength(23);
    for (const r of npcs.rows) {
      expect(r.kind).toBe('npc');
      expect(r.tier).toBe('individual');
      expect(r.lock).toMatch(/^office:[0-9a-f-]{36}$/);
    }
    const byKind = (re: RegExp) => npcs.rows.filter((r) => re.test(r.office_code));
    expect(byKind(/^state\.vice_governor$/)).toHaveLength(1);
    expect(byKind(/^city\..+\.mayor$/)).toHaveLength(3);
    expect(byKind(/^state\.secretary\./)).toHaveLength(4);
    const deputies = byKind(/^state\.deputy\./);
    expect(deputies).toHaveLength(15);
    const perParty = deputies.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.party]: (acc[r.party] ?? 0) + 1 }), {});
    expect(perParty).toEqual({ renova: 5, popular: 5, mercado: 5 });
    expect(deputies.every((d) => d.titles.includes('Deputado estadual'))).toBe(true);
    // Presidência: função de um mandato de deputado do partido do governador (empate 5 × 5 × 5).
    const pres = await pool.query<{ office_code: string; party_code: string }>(
      `SELECT office_code, party_code FROM mandates WHERE role = 'assembly_president' AND status = 'active'`,
    );
    expect(pres.rows).toEqual([{ office_code: 'state.deputy.los_santos.1', party_code: 'renova' }]);

    // Câmaras: só números; nenhum mandato de vereador.
    const seats = await pool.query<{ region_code: string; total: number }>(
      `SELECT region_code, sum(seats)::int AS total FROM council_seats GROUP BY 1 ORDER BY 1`,
    );
    expect(seats.rows).toEqual([
      { region_code: 'los_santos', total: 9 },
      { region_code: 'paleto_bay', total: 5 },
      { region_code: 'sandy_shores', total: 5 },
    ]);
    const lists = await pool.query<{ region_code: string; elected: number; subs: number }>(
      `SELECT region_code, count(citizen_id)::int AS elected, count(*) FILTER (WHERE citizen_id IS NULL)::int AS subs
         FROM party_lists GROUP BY 1 ORDER BY 1`,
    );
    expect(lists.rows).toEqual([
      { region_code: 'los_santos', elected: 9, subs: 6 },
      { region_code: 'paleto_bay', elected: 3, subs: 6 },
      { region_code: 'sandy_shores', elected: 3, subs: 6 },
    ]);

    // Votos ≤ eleitorado em cada região, para governador e para o legislativo.
    const el = (await pool.query<{ detail: { electorate: Record<string, number>; valid: Record<string, number> } }>(`SELECT detail FROM elections WHERE code = 'seed_election'`)).rows[0]!.detail;
    const votes = await pool.query<{ office_code: string; region_code: string; v: number }>(
      `SELECT office_code, region_code, sum(votes)::int AS v FROM election_results GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    expect(votes.rows.length).toBe(9);
    for (const r of votes.rows) {
      expect(r.v).toBe(el.valid[r.region_code]);
      expect(r.v).toBeLessThanOrEqual(el.electorate[r.region_code]!);
      expect(r.v).toBeGreaterThan(0);
    }
    // O resultado do governador aponta para o mandato, não para um cidadão.
    expect(await count(`SELECT count(*) AS n FROM election_results WHERE office_code = 'state.governor' AND candidate_ref LIKE 'mandate:%'`)).toBe(3);

    // Tesouro com saldo 0 e nenhuma linha; primeira linha de fiscal_params com gasto_seed, valendo da
    // semana SEGUINTE à do seed (B1 da revisão do #80: a semana do seed não tem receita nem gasto).
    const treasury = await treasuryAccountId(pool);
    expect(await getBalance(pool, { account_id: treasury })).toMatchObject({ balance_cents: 0 });
    expect(await count('SELECT count(*) AS n FROM ledger_entries WHERE account_id = $1', [treasury])).toBe(0);
    const fiscal = await pool.query(`SELECT valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents::bigint AS s, caused_by FROM fiscal_params`);
    let spendingSeed = 0;
    for (const region of ['los_santos', 'sandy_shores', 'paleto_bay']) {
      const cells = (
        await pool.query<{ age_band: string; income_band: string; work_status: string; size: number }>(
          `SELECT age_band, income_band, work_status, sum(size)::int AS size FROM population_cohorts WHERE region_code = $1 AND size > 0 GROUP BY 1, 2, 3`,
          [region],
        )
      ).rows;
      const b = cohortBases(region, cells, GOV);
      spendingSeed += applyBps(b.consumption, 800) + applyBps(b.income, 1000);
    }
    expect(fiscal.rows).toEqual([{ valid_from_week: P(1), income_tax_bps: 1000, consumption_tax_bps: 800, s: String(spendingSeed), caused_by: 'seed:gov:fiscal' }]);
    expect(spendingSeed).toBeGreaterThan(0);

    // Pesquisa da semana 0: ≥ 5 em todas as regiões e faixas (LS +9, SS +15, PB +15).
    const poll = await pool.query<{ region_code: string; approval: number }>(
      `SELECT region_code, min(approval)::int AS approval FROM opinion_snapshots WHERE week = $1 GROUP BY 1 ORDER BY 1`,
      [P(0)],
    );
    expect(poll.rows).toEqual([
      { region_code: 'los_santos', approval: 9 },
      { region_code: 'paleto_bay', approval: 15 },
      { region_code: 'sandy_shores', approval: 15 },
    ]);
    expect(await count('SELECT count(*) AS n FROM opinion_snapshots')).toBe(9);

    // Paleto Bay: região nova com coortes pelo livro demográfico (menos os eleitos promovidos de lá).
    const pb = await pool.query<{ total: string }>(`SELECT total FROM population_totals WHERE region_code = 'paleto_bay'`);
    expect(Number(pb.rows[0]!.total)).toBe(PALETO_BAY_POPULATION);
  });

  it('Paleto Bay integrada: lista de regiões, residências e chegada, região do mapa e aluguel próprio', async () => {
    expect(REGIONS).toContain('paleto_bay');
    expect(await count(`SELECT count(*) AS n FROM places WHERE region = 'paleto_bay' AND kind = 'residence'`)).toBe(PALETO_BAY_RESIDENCES);
    expect(await count(`SELECT count(*) AS n FROM places WHERE code = 'arrival:paleto_bay' AND kind = 'landmark'`)).toBe(1);
    // Densidade: com a região no mundo, o norte do mapa é Paleto Bay; sem ela, continua Sandy Shores.
    const regions = new Set((await pool.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code));
    expect(regionOfFor(regions)({ x: -150, y: 6400 })).toBe('paleto_bay');
    expect(regionOfFor(regions)({ x: 1850, y: 3700 })).toBe('sandy_shores');
    expect(regionOfFor(regions)({ x: -265, y: -963 })).toBe('los_santos');
    expect(regionOfFor(new Set(['los_santos', 'sandy_shores']))({ x: -150, y: 6400 })).toBe('sandy_shores');
    expect(defaultRegionOf({ x: -150, y: 6400 })).toBe('sandy_shores');
    // Aluguel próprio, mais barato que o de Los Santos em todo tamanho de domicílio.
    const pbRent = DEFAULT_ECONOMY_PRICES.rent.paleto_bay!;
    expect(pbRent).toHaveLength(4);
    pbRent.forEach((v, i) => expect(v).toBeLessThan(DEFAULT_ECONOMY_PRICES.rent.los_santos![i]!));
  });

  it('GOV-01 (idempotência): rodar o seed de novo não muda nada', async () => {
    const snap = async () => [
      await count('SELECT count(*) AS n FROM citizens'),
      await count('SELECT count(*) AS n FROM mandates'),
      await count('SELECT count(*) AS n FROM demographic_events'),
      await count('SELECT count(*) AS n FROM fiscal_params'),
      await count('SELECT count(*) AS n FROM election_results'),
      await count('SELECT count(*) AS n FROM opinion_snapshots'),
    ];
    const before = await snap();
    const again = await seedGovernment(pool, GOV);
    expect(again.already).toBe(true);
    expect(again.npc_mandates).toBe(23);
    expect(await snap()).toEqual(before);
  });

  it('GOV-01/02 (login): o primeiro player.loaded vincula; reprocessar e o 2º personagem não mudam nada', async () => {
    const vt = SEED_VT;
    // Com LW_GOV_PLAYER_CITIZENID, outro citizenid não vincula.
    const denied = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: 'QBXOUTRO', eventId: 'e0', virtualTime: vt }, { playerCitizenId: 'QBXGOV' }));
    expect(denied.outcome).toBe('not_allowed');
    expect(await count(`SELECT count(*) AS n FROM mandates WHERE office_code = 'state.governor' AND holder_citizen_id IS NOT NULL`)).toBe(0);

    // Pelo handler registrado em registerReplayableHandlers (o runtime e o npm run replay chamam a mesma
    // função): sem LW_GOV_ENABLED não registra; com ele, roda também no replay.
    const off = new EventHandlerRegistry();
    registerReplayableHandlers(off);
    registerReplayableHandlers(off, { gov: { enabled: false } });
    expect(off.handlersFor('player.loaded', 'replay').map((h) => h.name)).toEqual([]);
    const registry = new EventHandlerRegistry();
    registerReplayableHandlers(registry, { gov: { enabled: true, playerCitizenId: 'QBXGOV' } });
    expect(registry.handlersFor('player.loaded', 'replay').map((h) => h.name)).toEqual(['government.bind_player']);
    const dispatch = (id: string, citizenid: string) =>
      withTransaction(pool, (client) =>
        registry.dispatch(
          { id, type: 'player.loaded', occurred_at: vt.toISOString(), payload: { citizenid, name: 'Governador Teste', phone_number: null }, ingest_seq: 1n, virtual_time: vt } as unknown as StoredEvent,
          { client, causedBy: `event:${id}`, replay: false, enqueueCommand: () => undefined, afterCommit: () => undefined, log: console },
        ),
      );
    const first = '00000000-0000-4000-8000-000000000001';
    await dispatch(first, 'QBXGOV');
    const bound = await pool.query<{ holder: string; lock: string; kind: string; mid: string; first_name: string }>(
      `SELECT m.holder_citizen_id AS holder, c.demotion_locked_reason AS lock, c.kind, m.id AS mid, c.first_name
         FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id WHERE m.office_code = 'state.governor'`,
    );
    expect(bound.rows).toHaveLength(1);
    expect(bound.rows[0]!.kind).toBe('player');
    // O nome do personagem do payload não é gravado (privacidade): o mesmo 'Jogador' do DecisionCommitter.
    expect(bound.rows[0]!.first_name).toBe('Jogador');
    expect(bound.rows[0]!.lock).toMatch(/^office:/);
    const ev = await pool.query(`SELECT kind, caused_by FROM mandate_events WHERE mandate_id = $1 AND kind = 'holder_bound'`, [bound.rows[0]!.mid]);
    expect(ev.rows).toEqual([{ kind: 'holder_bound', caused_by: `event:${first}` }]);

    // Reprocessar o mesmo evento e um 2º personagem (sem a restrição de citizenid) não mudam nada.
    await dispatch(first, 'QBXGOV');
    const second = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: 'QBXSEGUNDO', eventId: 'e2', virtualTime: vt }));
    expect(second.outcome).toBe('already_bound');
    const after = await pool.query(`SELECT holder_citizen_id AS holder FROM mandates WHERE office_code = 'state.governor'`);
    expect(after.rows).toEqual([{ holder: bound.rows[0]!.holder }]);
    expect(await count(`SELECT count(*) AS n FROM mandate_events WHERE kind = 'holder_bound'`)).toBe(1);
  });
});

describe('esquema (0033)', () => {
  it('índices únicos de mandatos, divisão do gasto e tabelas só de acréscimo', async () => {
    const dep = (await pool.query<{ office_code: string; holder: string; party: string }>(
      `SELECT office_code, holder_citizen_id AS holder, party_code AS party FROM mandates WHERE office_code = 'state.deputy.sandy_shores.1'`,
    )).rows[0]!;
    // Um titular em exercício por cargo.
    await expect(
      pool.query(`INSERT INTO mandates (office_code, reserved_for, status, caused_by) VALUES ($1, 'player', 'active', 'admin:t')`, [dep.office_code]),
    ).rejects.toThrow(/mandates_office_current_idx/);
    // Sem cumulação: um mandato ativo por cidadão.
    await expect(
      pool.query(`INSERT INTO mandates (office_code, holder_citizen_id, status, caused_by) VALUES ('state.deputy.paleto_bay.3', $1, 'active', 'admin:t')`, [dep.holder]),
    ).rejects.toThrow(/mandates_(office_current|holder_active)_idx/);
    await expect(
      pool.query(`INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
                  VALUES ('2027-W01', 0, 0, 0, '{"security":5000,"health":5000,"education":0,"infrastructure":1}', 'admin:t')`),
    ).rejects.toThrow(/fiscal_params_shares_bps_check/);
    await expect(pool.query(`UPDATE fiscal_params SET income_tax_bps = 0`)).rejects.toThrow(/só acréscimo/);
    await expect(pool.query(`DELETE FROM mandate_events`)).rejects.toThrow(/só acréscimo/);
  });

  it('GOV-15: gov:spend: com causa tick: como emissão é recusado no serviço e no COMMIT', async () => {
    const treasury = await treasuryAccountId(pool);
    await expect(
      issueFromWorld(pool, { idempotency_key: 'gov:spend:x', description: 'x', caused_by: 'tick:gov:x', virtual_time: SEED_VT, account: { account_id: treasury }, amount_cents: 100 }),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time) VALUES ('gov:spend:x', 'raw', 'tick:gov:x', now()) RETURNING id`,
      );
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, amount_cents)
         SELECT $1, id, CASE WHEN code = 'sys:world' THEN -100 ELSE 100 END FROM accounts WHERE code = 'sys:world' OR id = $2`,
        [rows[0]!.id, treasury],
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/gov:spend:x/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});

describe('tesouro: gov_treasury e conferências (§6.3, §6.4)', () => {
  const now = at(3);
  const closeCohorts = async () => {
    for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) {
      while (await withTransaction(pool, (c) => closeCohortWeek(c, r, now, ECON)));
    }
  };

  it('espera as coortes; fecha as semanas em ordem com cohort_tax por região e spend por área; reprocessar não duplica', async () => {
    // B1: o tesouro começa na semana seguinte ao seed, como as coortes (W0 é parcial): W0 não fecha,
    // não tem linha nenhuma e o governo não nasce endividado. W1 espera as coortes.
    expect((await nextTreasuryWeek(pool))!.period).toBe(P(1));
    expect(await withTransaction(pool, (c) => closeTreasuryWeek(c, now, GOV))).toBeNull();
    const treasury0 = await treasuryAccountId(pool);
    expect(await count(`SELECT count(*) AS n FROM ledger_transactions WHERE idempotency_key LIKE $1`, [`gov:%:${P(0)}:%`])).toBe(0);
    expect(await getBalance(pool, { account_id: treasury0 })).toMatchObject({ balance_cents: 0 });
    expect(await count(`SELECT count(*) AS n FROM gov_treasury_weeks WHERE week = $1`, [P(0)])).toBe(0);
    await closeCohorts();
    const w1 = await withTransaction(pool, (c) => closeTreasuryWeek(c, now, GOV));
    expect(w1!.week).toBe(P(1));
    expect(Object.keys(w1!.cohort_tax)).toEqual(['los_santos', 'paleto_bay', 'sandy_shores']);
    expect(w1!.cap_exceeded).toEqual([]);
    // Primeira semana com receita: o tesouro não fica negativo (gasto_seed = receita do seed).
    expect(Number((await getBalance(pool, { account_id: treasury0 })).balance_cents)).toBeGreaterThanOrEqual(0);

    // Valor recalculado: consumo das coortes de W1 e células no fim de W1, alíquotas do seed.
    const treasury = await treasuryAccountId(pool);
    const fiscal = (await fiscalParamsFor(pool, P(1)))!;
    for (const [region, amount] of Object.entries(w1!.cohort_tax)) {
      const cons = await count(`SELECT sum(amount_cents) AS n FROM cohort_consumption WHERE region_code = $1 AND period = $2`, [region, P(1)]);
      const base = await pool.query(`SELECT * FROM gov_cohort_tax_bases WHERE region_code = $1 AND week = $2`, [region, P(1)]);
      const b = base.rows[0];
      expect(Number(b.consumption_cents)).toBe(cons);
      const t = cohortTaxOf({ consumption: cons, income: Number(b.income_cents), people: b.people, workers: b.workers }, fiscal, {
        consumptionPerCapita: GOV.capConsumptionPerCapita,
        wagePerWorker: GOV.capWagePerWorker,
      });
      expect(amount).toBe(t.amount_cents);
      expect(amount).toBeGreaterThan(0);
      const led = await count(
        `SELECT sum(e.amount_cents) AS n FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
          WHERE e.account_id = $1 AND x.idempotency_key = $2 AND x.caused_by = $3`,
        [treasury, `gov:cohort_tax:${P(1)}:${region}`, `tick:gov:${P(1)}`],
      );
      expect(led).toBe(amount);
    }
    // Gasto: um por área, floor100(gasto × fatia / 10000); virtual_time = último ms da semana.
    const spend = await pool.query<{ key: string; amount: string; vt: Date }>(
      `SELECT x.idempotency_key AS key, -e.amount_cents AS amount, x.virtual_time AS vt FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
        WHERE e.account_id = $1 AND x.idempotency_key LIKE $2 ORDER BY 1`,
      [treasury, `gov:spend:${P(1)}:%`],
    );
    expect(spend.rows.map((r) => [r.key.split(':')[3], Number(r.amount)])).toEqual(
      ['education', 'health', 'infrastructure', 'security'].map((a) => [a, applyBps(fiscal.spending_weekly_cents, fiscal.shares_bps[a as 'health'])]),
    );
    expect(spend.rows.every((r) => r.vt.getTime() === weekByPeriod(P(1)).end.getTime() - 1)).toBe(true);
    // Reprocessar: nada de novo (W1 já fechada; a próxima é W2).
    const before = await count('SELECT count(*) AS n FROM ledger_transactions');
    const w2 = await withTransaction(pool, (c) => closeTreasuryWeek(c, now, GOV));
    expect(w2!.week).toBe(P(2));
    expect(await withTransaction(pool, (c) => closeTreasuryWeek(c, now, GOV))).toBeNull();
    expect(await count('SELECT count(*) AS n FROM ledger_transactions')).toBe(before + 3 + 4);
  });

  it('E1 aceita gov:cohort_tax:; E5 fecha exata sem a cohort_tax nem o gasto do estado', async () => {
    const check = await withTransaction(pool, (c) => computeEconomyCheck(c, P(1), ECON));
    expect(check.detail.e1).toEqual([]);
    expect(check.detail.e5).toMatchObject({ issued: 0, sunk: 0, taxes: 0, other: 0 });
    expect(check.ok).toBe(true);
  });

  it('GOV-14 (E6): só roda depois que todas as unidades fecharam W; fecha exata; lançamento atrasado reabre; linha admin: quebra', async () => {
    expect(await treasuryWeeksToCheck(pool)).toEqual([]);
    for (const w of [0, 1, 2]) await pool.query(`INSERT INTO economy_checks (period, ok, detail) VALUES ($1, true, '{}')`, [P(w)]);
    // W0 não é semana do tesouro (B1): só W1 e W2.
    expect(await treasuryWeeksToCheck(pool)).toEqual([P(1), P(2)]);
    expect(await runTreasuryChecks(pool)).toBe(2);
    const oks = await pool.query(`SELECT week, seq, ok FROM gov_treasury_checks ORDER BY week`);
    expect(oks.rows).toEqual([P(1), P(2)].map((week) => ({ week, seq: 1, ok: true })));
    expect(await runTreasuryChecks(pool)).toBe(0);

    // Um lançamento atribuído a W1 gravado depois da E6 reabre a E6 de W1 (e aqui ela falha: gasto fora da conta).
    const treasury = await treasuryAccountId(pool);
    await sinkToWorld(pool, { idempotency_key: `gov:spend:${P(1)}:extra`, description: 'x', caused_by: 'task:x', virtual_time: at(1), account: { account_id: treasury }, amount_cents: 100 });
    expect(await treasuryWeeksToCheck(pool)).toEqual([P(1)]);
    expect(await runTreasuryChecks(pool)).toBe(1);
    const w1 = await pool.query(`SELECT seq, ok, detail->'spend' AS spend FROM gov_treasury_checks WHERE week = $1 ORDER BY seq`, [P(1)]);
    expect(w1.rows.map((r) => [r.seq, r.ok])).toEqual([[1, true], [2, false]]);
    expect(w1.rows[1].spend).toEqual([{ key: `gov:spend:${P(1)}:extra`, expected: 0, ledger: 100 }]);
    expect(await count(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.treasury_check_failed'`)).toBe(1);

    // Uma linha admin: no tesouro quebra a E6 (famílias fechadas).
    await issueFromWorld(pool, { idempotency_key: 'admin:ajuste:1', description: 'x', caused_by: 'admin:t', virtual_time: at(2), account: { account_id: treasury }, amount_cents: 500 });
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, P(2)));
    expect(e6.ok).toBe(false);
    expect(e6.detail.bad_family).toEqual(['admin:ajuste:1']);
    expect(e6.detail.cohort_tax).toEqual([]);
    expect(e6.detail.spend).toEqual([]);
  });

  it('GOV-15 (no job): média de renda das coortes acima do teto emite só até o teto e grava o alerta com a parte', async () => {
    await closeCohortsUntil(at(4));
    const high = govOptions({ cohortWage: { ...GOV.cohortWage, high: 2_000_000 } });
    const w3 = await withTransaction(pool, (c) => closeTreasuryWeek(c, at(4), high));
    expect(w3!.week).toBe(P(3));
    expect(w3!.cap_exceeded.length).toBeGreaterThan(0);
    expect(w3!.cap_exceeded.every((x) => x.part === 'income')).toBe(true);
    const bases = await pool.query(`SELECT * FROM gov_cohort_tax_bases WHERE week = $1 AND workers > 0`, [P(3)]);
    for (const b of bases.rows) expect(Number(b.amount_cents)).toBeLessThanOrEqual(Number(b.cap_consumption_cents) + Number(b.cap_income_cents));
    const alerts = await pool.query(`SELECT detail FROM system_alerts WHERE kind = 'gov.cohort_tax_cap_exceeded'`);
    expect(alerts.rows.map((r) => r.detail.part)).toEqual(w3!.cap_exceeded.map(() => 'income'));
    // A E6 recalcula com as constantes de teto GRAVADAS na semana (M2), sem a config atual: a
    // cohort_tax e o gasto batem (só a linha admin: do teste anterior diverge).
    const stored = await pool.query(`SELECT DISTINCT cap_consumption_per_capita_cents::bigint AS c, cap_wage_per_worker_cents::bigint AS w FROM gov_cohort_tax_bases WHERE week = $1`, [P(3)]);
    expect(stored.rows).toEqual([{ c: String(high.capConsumptionPerCapita), w: String(high.capWagePerWorker) }]);
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, P(3)));
    expect(e6.detail).toMatchObject({ cohort_tax: [], spend: [], bad_family: ['admin:ajuste:1'] });
  });

  it('E5 com o termo dos impostos pagos ao governo; a E6 recusa gov:tax: enquanto a retenção não existe', async () => {
    const someone = (await pool.query<{ id: string }>(`SELECT holder_citizen_id AS id FROM mandates WHERE office_code = 'city.paleto_bay.mayor'`)).rows[0]!.id;
    const acc = await ensureCitizenAccount(pool, someone);
    const treasury = await treasuryAccountId(pool);
    const vt = new Date(at(5).getTime() + DAY);
    await issueFromWorld(pool, { idempotency_key: 'seed:teste:gov:1', description: 'x', caused_by: 'seed:teste', virtual_time: vt, account: { account_id: acc.id }, amount_cents: 10_000 });
    await postTransaction(pool, {
      idempotency_key: `gov:tax:income:${P(5)}:teste:0`,
      description: 'imposto',
      caused_by: 'tick:gov:teste',
      virtual_time: vt,
      entries: [
        { account_id: acc.id, amount_cents: -1_000 },
        { account_id: treasury, amount_cents: 1_000 },
      ],
    });
    const e5 = (await withTransaction(pool, (c) => computeEconomyCheck(c, P(5), ECON))).detail.e5;
    expect(e5).toMatchObject({ issued: 10_000, taxes: 1_000, delta: 9_000, other: 0 });
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, P(5)));
    expect(e6.detail.tax_unsupported).toEqual([`gov:tax:income:${P(5)}:teste:0`]);
  });

  it('spendFor: só a semana inicial sem receita não gasta; fora dela, o gasto da lei', () => {
    const f = { spending_weekly_cents: 100_000, shares_bps: { security: 3000, health: 2500, education: 2500, infrastructure: 2000 } };
    const zero = { security: 0, health: 0, education: 0, infrastructure: 0 };
    const law = { security: 30_000, health: 25_000, education: 25_000, infrastructure: 20_000 };
    expect(spendFor(f, 0, true)).toEqual(zero);
    expect(spendFor(f, 0, false)).toEqual(law);
    expect(spendFor(f, 1, true)).toEqual(law);
  });

  it('decisão do guardião (parte 2): lei que zera as alíquotas a partir de W6 não zera o gasto; o tesouro pode ficar negativo, e a E6 espera o gasto da lei', async () => {
    await closeCohortsUntil(at(7));
    const closed: Array<{ week: string; spend: Record<string, number>; tax: number }> = [];
    while (await withTransaction(pool, (c) => closeTreasuryWeek(c, at(6), GOV)));
    const treasury = await treasuryAccountId(pool);
    const before = Number((await getBalance(pool, { account_id: treasury })).balance_cents);
    // Força o déficit: o gasto da lei passa do saldo (a calibração da economia muda o saldo de partida,
    // então o teste não depende dele). A conta do tesouro tem de aceitar o saldo negativo.
    const spending = Math.ceil(Math.max(before, 0) / 100) * 100 + 1_000_000;
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT $1, 0, 0, greatest(spending_weekly_cents, $2::bigint), shares_bps, 'decree:teste_zero' FROM fiscal_params ORDER BY id LIMIT 1`,
      [P(6), spending],
    );
    for (;;) {
      const s = await withTransaction(pool, (c) => closeTreasuryWeek(c, at(7), GOV));
      if (!s) break;
      closed.push({ week: s.week, spend: s.spend, tax: Object.values(s.cohort_tax).reduce((a, b) => a + b, 0) });
    }
    expect(closed.map((x) => x.week)).toEqual([P(6)]);
    const law = (await fiscalParamsFor(pool, P(6)))!;
    expect(closed[0]).toEqual({ week: P(6), tax: 0, spend: spendOf(law) });
    expect(Object.values(closed[0]!.spend).every((v) => v > 0)).toBe(true);
    expect(await count(`SELECT count(*) AS n FROM ledger_transactions WHERE idempotency_key LIKE $1`, [`gov:spend:${P(6)}:%`])).toBe(4);
    expect(await count(`SELECT count(*) AS n FROM gov_treasury_weeks WHERE week = $1`, [P(6)])).toBe(1);
    // Sem receita, o gasto sai do saldo (com a economia calibrada do #87 o saldo anterior pode ser alto, então
    // o teste confere a baixa exata e não o sinal; a dívida pública aparece quando o saldo é menor que o gasto).
    const after = Number((await getBalance(pool, { account_id: treasury })).balance_cents);
    expect(after).toBe(before - Object.values(spendOf(law)).reduce((a, b) => a + b, 0));
    expect(after).toBeLessThan(0);
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, P(6)));
    expect(e6.detail, JSON.stringify(e6.detail)).toMatchObject({ cohort_tax: [], spend: [] });
  });

  async function closeCohortsUntil(t: Date): Promise<void> {
    for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) {
      while (await withTransaction(pool, (c) => closeCohortWeek(c, r, t, ECON)));
    }
  }
});

describe('trava office: (§3.3)', () => {
  it('GOV-04/20: recalculada (só o prefixo), nunca sobrescreve custody:, e o rebaixamento lê mandates', async () => {
    const m = (await pool.query<{ id: string; holder: string }>(`SELECT id, holder_citizen_id AS holder FROM mandates WHERE office_code = 'state.deputy.paleto_bay.1'`)).rows[0]!;
    const lockOf = async () => (await pool.query<{ l: string | null }>('SELECT demotion_locked_reason AS l FROM citizens WHERE id = $1', [m.holder])).rows[0]!.l;
    expect(await lockOf()).toMatch(/^office:/);

    // custody: (ADR 0009) nunca é sobrescrita.
    await pool.query(`UPDATE citizens SET demotion_locked_reason = 'custody:abc' WHERE id = $1`, [m.holder]);
    expect(await withTransaction(pool, (c) => recomputeOfficeLock(c, m.holder))).toBe('custody:abc');
    expect(await lockOf()).toBe('custody:abc');

    // Trava nula à força: o rebaixamento ainda recusa o titular (lê mandates).
    await pool.query(`UPDATE citizens SET demotion_locked_reason = NULL WHERE id = $1`, [m.holder]);
    const locks = await demotionLocks(pool, [m.holder], at(6));
    expect(locks[m.holder]).toContain('office_mandate');
    expect(locks[m.holder]).not.toContain('locked_reason');
    // Soltura: recomputeOfficeLock grava office: de novo.
    expect(await withTransaction(pool, (c) => recomputeOfficeLock(c, m.holder))).toMatch(/^office:/);

    // Licença (on_leave) mantém a trava; fim do mandato a limpa.
    await pool.query(`UPDATE mandates SET status = 'on_leave' WHERE id = $1`, [m.id]);
    expect(await withTransaction(pool, (c) => recomputeOfficeLock(c, m.holder))).toMatch(/^office:/);
    await pool.query(`UPDATE mandates SET status = 'ended', ended_reason = 'resignation', ended_virtual = $2 WHERE id = $1`, [m.id, at(6)]);
    expect(await withTransaction(pool, (c) => recomputeOfficeLock(c, m.holder))).toBeNull();
    expect(await lockOf()).toBeNull();
    expect((await demotionLocks(pool, [m.holder], at(6)))[m.holder]).not.toContain('office_mandate');
  });
});

describe('fiscal_params (§6.2)', () => {
  it('GOV-21 (linha vigente): várias linhas na mesma semana, vale a de maior id', async () => {
    const shares = JSON.stringify({ security: 2500, health: 3000, education: 2500, infrastructure: 2000 });
    for (const [inc, cause] of [[900, 'bill:a:enacted'], [800, 'bill:b:enacted'], [800, 'decree:c']] as const) {
      await pool.query(
        `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
         VALUES ($1, $2, 800, 100000, $3::jsonb, $4)`,
        [P(9), inc, shares, cause],
      );
    }
    expect((await fiscalParamsFor(pool, P(5)))!.caused_by).toBe('seed:gov:fiscal');
    expect((await fiscalParamsFor(pool, P(8)))!.caused_by).toBe('decree:teste_zero');
    expect(await fiscalParamsFor(pool, P(0))).toBeNull();
    expect(await fiscalParamsFor(pool, P(9))).toMatchObject({ caused_by: 'decree:c', income_tax_bps: 800 });
    expect(await fiscalParamsFor(pool, P(12))).toMatchObject({ caused_by: 'decree:c' });
  });
});

describe('GOV-17: REL-27 no governo', () => {
  it('nenhum módulo do governo lê carma', () => {
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/domain/government');
    // Recursivo: subpastas (agenda/, F5-20) também são do governo.
    for (const f of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/karma/i);
    }
  });
});
