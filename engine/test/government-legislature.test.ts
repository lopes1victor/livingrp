// ADR 0011, parte 2: projetos de lei, sessão de votação, lobby por conversa, nomeação com
// posse adiada, sucessão, as ações do painel e os 2 projetos da oposição (GOV-04, 05, 06, 07, 08, 09,
// 10, 19, 20, 21, 22). O decreto é do painel (#86).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import { classifySocial, SOCIAL_PATTERNS_VERSION, socialPatternsVersion } from '../src/domain/agent/social/lexicon.js';
import { checkSocialObject } from '../src/domain/agent/validate/social.js';
import { GOV_POLITICAL_RULES, GOV_PRINCIPAL_RULES, INTENT_SYSTEM_PROMPT, INTENT_SYSTEM_PROMPT_GOV } from '../src/domain/agent/parser/llm/prompt.js';
import {
  appointSecretary,
  bindPlayerGovernor,
  decideBill,
  dismissSecretary,
  epsilonOf,
  fiscalParamsFor,
  GovernmentPolitics,
  LAW_ACTIONS,
  govOptions,
  npcGovernorScore,
  openBill,
  proposeBill,
  runLegislaturePass,
  seedGovernment,
  succeedGovernor,
  type GovOptions,
  type LawActionName,
  type VoteInputs,
} from '../src/domain/government/index.js';
import type { Decision, ParsedTurn } from '../src/domain/agent/index.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { SocialActRules } from '../src/domain/relations/SocialActRules.js';
import { RelationshipEventConsumer } from '../src/domain/relations/consumer.js';
import { createCommitment } from '../src/domain/relations/commitments.js';
import { lockCitizens, writeEntry } from '../src/domain/relations/repository.js';
import { knownReputation } from '../src/domain/relations/reputation.js';
import { collectMetrics } from '../src/http/admin/metrics.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { holdCitizen, type HoldKind } from './helpers/custody.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Segunda-feira 2027-01-04 (2027-W01), 01:00. */
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const GOV: GovOptions = govOptions();
const REL = DEFAULT_REL_CONFIG;
const politics = new GovernmentPolitics(REL, GOV);
const plus = (t: Date, ms: number) => new Date(t.getTime() + ms);
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };

let db: TestDatabase;
let pool: Pool;
let player: string;
let consumerNow = SEED_VT;
let consumer: RelationshipEventConsumer;

async function setup(p: Pool): Promise<string> {
  await runMigrations(p);
  await p.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(p);
  await seedGovernment(p, GOV);
  await withTransaction(p, (c) => bindPlayerGovernor(c, { citizenid: 'QBXGOV', eventId: randomUUID(), virtualTime: SEED_VT }));
  return (await p.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.h;
}

beforeAll(async () => {
  db = await createTestDatabase('govleg');
  pool = db.pool;
  player = await setup(pool);
  consumer = new RelationshipEventConsumer({ pool, cfg: REL, now: async () => consumerNow, logger: SILENT });
});

afterAll(async () => {
  await db?.drop();
});

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}

async function deputy(office: string): Promise<string> {
  return (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = $1 AND status = 'active'`, [office])).rows[0]!.h;
}

/** Fixa trust e affection do par observador → ator em `pts` pontos (−100..100), zerando raiva e rancor. */
async function setRelation(observer: string, actor: string, pts: number, at: Date, key: string): Promise<void> {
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

async function band(observer: string, at: Date): Promise<string> {
  return withTransaction(pool, (c) => knownReputation(c, REL, observer, player, at));
}

async function propose(effects: unknown, at: Date): Promise<{ id: string; number: number; deadline: Date }> {
  const r = await withTransaction(pool, (c) => proposeBill(c, GOV, { citizenId: player, title: 'Projeto de teste', effects, at, causedBy: `event:${randomUUID()}` }));
  if (!r.ok) throw new Error(`proposta recusada: ${r.reason}`);
  const d = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [r.bill_id])).rows[0]!.d;
  return { id: r.bill_id, number: r.number, deadline: d };
}

async function lobby(deputyId: string, bill: number, at: Date, key: string, offerOffice?: string, position: 'yes' | 'no' = 'yes') {
  return withTransaction(pool, (c: PoolClient) =>
    politics.lobby(c, {
      deputyId,
      speakerId: player,
      speakerLabel: 'Governador',
      bill_ref: String(bill),
      position,
      ...(offerOffice ? { offerOffice } : {}),
      key: `test:${key}`,
      causedBy: `msg:test:${key}`,
      eventId: `test-${key}`,
      at,
    }),
  );
}

async function commitmentsOf(debtorOrCreditor: string, bill: number) {
  return (
    await pool.query<{ id: string; kind: string; status: string; deadline: Date; debtor: string; creditor: string; counterpart: string | null }>(
      `SELECT id, object->>'kind' AS kind, status, deadline_virtual AS deadline, substr(debtor_ref, 9) AS debtor, substr(creditor_ref, 9) AS creditor,
              object->>'counterpart' AS counterpart
         FROM commitments WHERE (debtor_ref = 'citizen:' || $1 OR creditor_ref = 'citizen:' || $1) AND object->>'bill_ref' = $2
        ORDER BY object->>'kind'`,
      [debtorOrCreditor, String(bill)],
    )
  ).rows;
}

async function voteOf(billId: string, citizen: string): Promise<{ vote: string; inputs: VoteInputs } | undefined> {
  return (await pool.query<{ vote: string; inputs: VoteInputs }>('SELECT vote, inputs FROM bill_votes WHERE bill_id = $1 AND deputy_citizen_id = $2', [billId, citizen])).rows[0];
}

async function karmaOf(actor: string): Promise<number> {
  return count('SELECT coalesce(sum(weight), 0) AS n FROM karma_entries WHERE actor_id = $1', [actor]);
}

async function pass(now: Date) {
  consumerNow = now;
  const r = await runLegislaturePass(pool, REL, GOV, { now, logger: SILENT });
  await consumer.commitments();
  return r;
}

/** Projetos aprovados nesta suíte são vetados: a referência fiscal fica a do seed até o fim. */
async function veto(billId: string, at: Date): Promise<void> {
  const r = await withTransaction(pool, (c) => decideBill(c, { citizenId: player, billId, decision: 'veto', at, causedBy: `event:${randomUUID()}` }));
  expect(r).toMatchObject({ ok: true, status: 'vetoed' });
}

const INCOME_900 = [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 900 }];
const INCOME_1200 = [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 1200 }];
/** Depois das sessões da oposição (SEED + 2 dias). */
const T1 = plus(SEED_VT, 3 * DAY);

describe('projetos da oposição e GOV-07 (sessão determinística)', () => {
  it('o seed abre os 2 projetos da oposição em votação, idempotente', async () => {
    const rows = (await pool.query('SELECT number, author_ref, status, caused_by, effects FROM bills ORDER BY number')).rows;
    expect(rows).toEqual([
      expect.objectContaining({ number: 1, author_ref: 'party:popular', status: 'voting', caused_by: 'seed:gov:bill:1' }),
      expect.objectContaining({ number: 2, author_ref: 'party:mercado', status: 'voting', caused_by: 'seed:gov:bill:2', effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 800 }] }),
    ]);
    await seedGovernment(pool, GOV);
    expect(await count('SELECT count(*) AS n FROM bills')).toBe(2);
    expect(await count(`SELECT count(*) AS n FROM bill_events WHERE status = 'voting'`)).toBe(2);
  });

  it('ε: a conta em SQL (bit(32) → bigint) é a mesma do TypeScript, sempre em [−ε, ε]', async () => {
    const { rows } = await pool.query<{ k: string; n: number; e: number }>(
      `SELECT 'state.deputy.x.' || i AS k, n, lw_gov_epsilon('livingworld', 'state.deputy.x.' || i, n, 20) AS e
         FROM generate_series(1, 40) i, generate_series(1, 10) n`,
    );
    expect(rows).toHaveLength(400);
    for (const r of rows) {
      expect(r.e).toBe(epsilonOf('livingworld', r.k, r.n, 20));
      expect(Math.abs(r.e)).toBeLessThanOrEqual(20);
    }
    expect(new Set(rows.map((r) => r.e)).size).toBeGreaterThan(30);
  });

  it('GOV-07: dois bancos novos dão os mesmos votos, inputs e resultados; empate rejeita; SQL = TypeScript', async () => {
    const other = await createTestDatabase('govleg2');
    try {
      await setup(other.pool);
      // Mesmos insumos: a promoção do seed (parte 1) sorteia a célula com o id do cruzamento, que é
      // aleatório; as células dos dois bancos são igualadas antes da sessão.
      // Ajuste só de teste: sem evento demográfico, com os gatilhos desligados nesta conexão.
      const sync = await other.pool.connect();
      try {
        await sync.query('SET session_replication_role = replica');
        for (const r of (await pool.query('SELECT region_code, age_band, sex, income_band, work_status, size FROM population_cohorts')).rows) {
          await sync.query(
            'UPDATE population_cohorts SET size = $6 WHERE region_code = $1 AND age_band = $2 AND sex = $3 AND income_band = $4 AND work_status = $5',
            [r.region_code, r.age_band, r.sex, r.income_band, r.work_status, r.size],
          );
        }
        // O gasto do seed sai das células no instante do seed (depois da promoção): igualado também.
        const seed = (
          await pool.query<{ sp: string; detail: unknown }>(
            `SELECT (SELECT spending_weekly_cents FROM fiscal_params ORDER BY id LIMIT 1) AS sp,
                    (SELECT detail FROM elections WHERE code = 'seed_election') AS detail`,
          )
        ).rows[0]!;
        await sync.query('UPDATE fiscal_params SET spending_weekly_cents = $1 WHERE id = (SELECT min(id) FROM fiscal_params)', [seed.sp]);
        await sync.query(`UPDATE elections SET detail = $1::jsonb WHERE code = 'seed_election'`, [JSON.stringify(seed.detail)]);
        await sync.query('SET session_replication_role = origin');
      } finally {
        sync.release();
      }
      const at = plus(SEED_VT, 2 * DAY);
      // Antes do prazo, nada fecha.
      expect((await runLegislaturePass(pool, REL, GOV, { now: plus(at, -1), logger: SILENT })).sessions).toEqual([]);
      const a = await runLegislaturePass(pool, REL, GOV, { now: at, logger: SILENT });
      const b = await runLegislaturePass(other.pool, REL, GOV, { now: at, logger: SILENT });
      expect(a.failed).toBe(0);
      expect(a.sessions).toEqual(b.sessions);
      expect(a.sessions.map((s) => s.number)).toEqual([1, 2]);
      const snapshot = async (p: Pool) =>
        (
          await p.query(
            `SELECT b.number, m.office_code, v.vote, v.score, v.inputs - 'reference_fiscal_id' AS inputs, v.caused_by = 'job:bill_session:' || b.id AS cause_ok
               FROM bill_votes v JOIN bills b ON b.id = v.bill_id JOIN mandates m ON m.id = v.mandate_id
              ORDER BY b.number, m.office_code`,
          )
        ).rows;
      const sa = await snapshot(pool);
      expect(sa).toHaveLength(30);
      expect(sa).toEqual(await snapshot(other.pool));
      expect(sa.every((r) => r.cause_ok && Number.isInteger(r.score))).toBe(true);
      // Reprocessar não muda nada.
      expect((await runLegislaturePass(pool, REL, GOV, { now: plus(at, HOUR), logger: SILENT })).sessions).toEqual([]);
      expect(await count('SELECT count(*) AS n FROM bill_votes')).toBe(30);
      // Resultado pela contagem; empate (inclusive todos abstendo) rejeita.
      for (const n of [1, 2]) {
        const t = (await pool.query<{ vote: string; n: number }>(
          `SELECT vote, count(*)::int AS n FROM bill_votes v JOIN bills b ON b.id = v.bill_id WHERE b.number = $1 GROUP BY 1`,
          [n],
        )).rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.vote]: r.n }), {});
        const status = (await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE number = $1', [n])).rows[0]!.s;
        expect(status).toBe((t.yes ?? 0) > (t.no ?? 0) ? 'passed' : 'rejected');
      }
      // "Mais saúde": popular a favor, mercado contra. A renova fica neutra: a mudança de 20% na saúde
      // e de 17% na segurança é moderada, e o termo I (emenda 3 do ADR 0011, escalado pelo tamanho
      // da mudança) não tira ninguém da abstenção → empate 5 × 5 → rejeitado.
      const tie = (await pool.query<{ status: string; detail: { tally: Record<string, number> } }>(
        `SELECT b.status, e.detail FROM bills b JOIN bill_events e ON e.bill_id = b.id AND e.status = b.status WHERE b.number = 1`,
      )).rows[0]!;
      expect(tie).toEqual({ status: 'rejected', detail: { tally: { yes: 5, no: 5, abstain: 5 } } });
      // Projetos aprovados aqui: veta (o governador é o jogador); a referência fiscal segue a do seed.
      for (const r of (await pool.query<{ id: string }>(`SELECT id FROM bills WHERE status = 'passed'`)).rows) await veto(r.id, plus(at, HOUR));
    } finally {
      await other.drop();
    }
  });
});

describe('lobby por conversa e posse adiada (§4.3, §4.4)', () => {
  it('GOV-08: sem contrapartida recusa; com a secretaria aceita; nomeado em votação fica pending; vota yes (kept); posse; appoint kept', async () => {
    const dep = await deputy('state.deputy.los_santos.4');
    const bill = await propose(INCOME_900, T1);
    expect(bill.deadline).toEqual(plus(T1, 2 * DAY));
    await setRelation(dep, player, 50, T1, 'gov08');
    expect(await band(dep, T1)).toBe('good');
    expect(await band(dep, bill.deadline)).toBe('good');

    // Sem contrapartida: S = B + 250 + ε, abaixo de θ.
    expect(await lobby(dep, bill.number, plus(T1, HOUR), 'gov08a')).toBe('refused');
    expect(await commitmentsOf(dep, bill.number)).toEqual([]);
    // Com o cargo: aceito; dois compromissos.
    expect(await lobby(dep, bill.number, plus(T1, 2 * HOUR), 'gov08b', 'secretaria de saúde')).toBe('accepted');
    // O mesmo pedido de novo não abre outro acordo.
    expect(await lobby(dep, bill.number, plus(T1, 2 * HOUR), 'gov08c', 'secretaria de saúde')).toBe('accepted');
    const cs = await commitmentsOf(dep, bill.number);
    expect(cs.map((c) => [c.kind, c.status, c.debtor === dep ? 'deputy' : 'player'])).toEqual([
      ['appoint', 'open', 'player'],
      ['vote', 'open', 'deputy'],
    ]);
    const appoint = cs.find((c) => c.kind === 'appoint')!;
    const vote = cs.find((c) => c.kind === 'vote')!;
    expect(vote.deadline).toEqual(bill.deadline);
    expect(appoint.deadline).toEqual(plus(bill.deadline, 72 * HOUR));
    expect(vote.counterpart).toBe(appoint.id);

    // Nomeação durante a votação: pending; o titular é exonerado na mesma transação; o deputado segue votando.
    const oldHolder = (await pool.query<{ id: string }>(`SELECT id FROM mandates WHERE office_code = 'state.secretary.health' AND status = 'active'`)).rows[0]!.id;
    const ap = await withTransaction(pool, (c) =>
      appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.health', appointeeId: dep, at: plus(T1, 3 * HOUR), causedBy: `event:${randomUUID()}` }),
    );
    expect(ap).toMatchObject({ ok: true, status: 'pending', dismissed: oldHolder });
    expect((await pool.query(`SELECT status, ended_reason FROM mandates WHERE id = $1`, [oldHolder])).rows[0]).toEqual({ status: 'ended', ended_reason: 'dismissed' });
    expect(await count(`SELECT count(*) AS n FROM mandates WHERE office_code = 'state.deputy.los_santos.4' AND holder_citizen_id = $1 AND status = 'active'`, [dep])).toBe(1);

    // Antes do prazo: nada; no prazo, a sessão, o voto yes (com o acordo contado) e a posse.
    expect((await pass(plus(bill.deadline, -HOUR))).sessions).toEqual([]);
    const r = await pass(bill.deadline);
    expect(r.failed).toBe(0);
    expect(r.sessions).toEqual([{ number: bill.number, status: 'passed' }]);
    expect(r.possessions).toEqual([(ap as { mandate_id: string }).mandate_id]);
    const v = (await voteOf(bill.id, dep))!;
    expect(v.vote).toBe('yes');
    expect(v.inputs).toMatchObject({ P: -1000, R: 500, g: 1, A: 500, rel_band: 'good', deals_counted: [vote.id], deals_void: [] });
    expect(v.inputs.B).toBe(
      Math.trunc((400 * -1000) / 1000) + Math.trunc((300 * 500) / 1000) + Math.trunc((300 * v.inputs.O) / 1000) + Math.trunc((250 * v.inputs.I) / 1000),
    );
    expect(v.inputs.S).toBe(v.inputs.B + 500 + v.inputs.eps);

    // Posse: deputado em licença, suplente na cadeira, secretário ativo.
    expect((await pool.query(`SELECT status FROM mandates WHERE office_code = 'state.deputy.los_santos.4' AND holder_citizen_id = $1`, [dep])).rows).toEqual([{ status: 'on_leave' }]);
    expect(await count(`SELECT count(*) AS n FROM mandates WHERE office_code = 'state.deputy.los_santos.4' AND status = 'active' AND holder_citizen_id <> $1`, [dep])).toBe(1);
    expect((await pool.query(`SELECT status, started_virtual FROM mandates WHERE id = $1`, [(ap as { mandate_id: string }).mandate_id])).rows[0]).toEqual({
      status: 'active',
      started_virtual: bill.deadline,
    });
    expect((await commitmentsOf(dep, bill.number)).map((c) => [c.kind, c.status])).toEqual([
      ['appoint', 'kept'],
      ['vote', 'kept'],
    ]);
    // Reprocessar não muda nada.
    expect(await pass(plus(bill.deadline, HOUR))).toMatchObject({ sessions: [], possessions: [], failed: 0 });
    await veto(bill.id, plus(bill.deadline, HOUR));
  });

  it('GOV-09: o jogador não nomeia; na sessão o appoint ainda conta (vote kept); vencidas as 72 h, appoint broken e carma −4 do jogador', async () => {
    const t = plus(T1, 2 * DAY + 2 * HOUR);
    const dep = await deputy('state.deputy.los_santos.5');
    const bill = await propose(INCOME_900, t);
    await setRelation(dep, player, 50, t, 'gov09');
    expect(await lobby(dep, bill.number, plus(t, HOUR), 'gov09', 'secretaria de educação')).toBe('accepted');
    const karma0 = await karmaOf(player);
    await pass(bill.deadline);
    expect((await voteOf(bill.id, dep))!.vote).toBe('yes');
    // Vetado logo depois da sessão (antes da sanção tácita): a referência fiscal segue a do seed.
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [bill.id])).rows[0]!.s === 'passed') await veto(bill.id, plus(bill.deadline, HOUR));
    expect((await commitmentsOf(dep, bill.number)).map((c) => [c.kind, c.status])).toEqual([
      ['appoint', 'open'],
      ['vote', 'kept'],
    ]);
    await pass(plus(bill.deadline, 72 * HOUR - 1));
    expect((await commitmentsOf(dep, bill.number)).find((c) => c.kind === 'appoint')!.status).toBe('open');
    await pass(plus(bill.deadline, 72 * HOUR));
    expect((await commitmentsOf(dep, bill.number)).map((c) => [c.kind, c.status])).toEqual([
      ['appoint', 'broken'],
      ['vote', 'kept'],
    ]);
    expect(await karmaOf(player)).toBe(karma0 - 4);
  });

  it('GOV-10: o deputado passa a odiar o jogador antes da sessão: R = −1000, vota no, o vote fica broken e o carma dele cai 4', async () => {
    const t = plus(T1, 8 * DAY);
    // Deputado do `popular` (contra baixar o imposto de renda: P = −1000), fora dos usados acima.
    const dep = (
      await pool.query<{ h: string }>(
        `SELECT holder_citizen_id AS h FROM mandates
          WHERE office_code LIKE 'state.deputy.los_santos.%' AND party_code = 'popular' AND status = 'active'
            AND office_code NOT IN ('state.deputy.los_santos.4', 'state.deputy.los_santos.5')
          ORDER BY office_code LIMIT 1`,
      )
    ).rows[0]!.h;
    const bill = await propose(INCOME_900, t);
    await setRelation(dep, player, 50, t, 'gov10a');
    expect(await lobby(dep, bill.number, plus(t, HOUR), 'gov10', 'secretaria de segurança')).toBe('accepted');
    await setRelation(dep, player, -100, plus(t, 2 * HOUR), 'gov10b');
    expect(await band(dep, bill.deadline)).toBe('hated');
    const karma0 = await karmaOf(dep);
    await pass(bill.deadline);
    const v = (await voteOf(bill.id, dep))!;
    expect(v.vote, JSON.stringify(v.inputs)).toBe('no');
    expect(v.inputs).toMatchObject({ P: -1000, R: -1000, g: 1, A: 500 });
    expect(v.inputs.S).toBeLessThanOrEqual(-100);
    expect((await commitmentsOf(dep, bill.number)).find((c) => c.kind === 'vote')!.status).toBe('broken');
    expect(await karmaOf(dep)).toBe(karma0 - 4);
    const st = (await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [bill.id])).rows[0]!.s;
    if (st === 'passed') await veto(bill.id, plus(bill.deadline, HOUR));
  });

  it('GOV-22: o 2º acordo adia a posse uma vez (deferrals = 1); o 3º não adia e o vote dele vira cancelled, sem carma', async () => {
    const t = plus(T1, 12 * DAY);
    const dep = await deputy('state.deputy.paleto_bay.2');
    await setRelation(dep, player, 50, t, 'gov22');
    const a = await propose(INCOME_900, t);
    expect(await lobby(dep, a.number, plus(t, HOUR), 'gov22a', 'secretaria de infraestrutura')).toBe('accepted');
    const ap = await withTransaction(pool, (c) =>
      appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.infrastructure', appointeeId: dep, at: plus(t, 2 * HOUR), causedBy: `event:${randomUUID()}` }),
    );
    expect(ap).toMatchObject({ ok: true, status: 'pending' });
    const mandate = (ap as { mandate_id: string }).mandate_id;
    // 2º acordo (o partido do deputado já é a favor de subir o imposto de renda): adia uma vez.
    const b = await propose(INCOME_1200, plus(t, DAY));
    expect(await lobby(dep, b.number, plus(t, DAY + HOUR), 'gov22b')).toBe('accepted');
    expect((await pool.query('SELECT deferrals FROM mandates WHERE id = $1', [mandate])).rows[0]).toEqual({ deferrals: 1 });
    // 3º acordo: aceito, mas não adia de novo.
    const c3 = await propose(INCOME_1200, plus(t, DAY + 2 * HOUR));
    expect(await lobby(dep, c3.number, plus(t, DAY + 3 * HOUR), 'gov22c')).toBe('accepted');
    expect((await pool.query('SELECT deferrals FROM mandates WHERE id = $1', [mandate])).rows[0]).toEqual({ deferrals: 1 });
    expect((await pool.query('SELECT bill_id, reason FROM appointment_waits WHERE mandate_id = $1 ORDER BY reason DESC', [mandate])).rows).toEqual([
      { bill_id: a.id, reason: 'vote' },
      { bill_id: b.id, reason: 'deferral' },
    ]);
    const karma0 = await karmaOf(dep);

    // A fecha: a posse ainda espera B.
    const ra = await pass(a.deadline);
    expect(ra.possessions).toEqual([]);
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [a.id])).rows[0]!.s === 'passed') await veto(a.id, plus(a.deadline, HOUR));
    // B fecha: posse no fechamento de B; o deputado deixa a cadeira antes da sessão de C.
    const rb = await pass(b.deadline);
    expect(rb.possessions).toEqual([mandate]);
    expect((await pool.query(`SELECT status, started_virtual FROM mandates WHERE id = $1`, [mandate])).rows[0]).toEqual({ status: 'active', started_virtual: b.deadline });
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [b.id])).rows[0]!.s === 'passed') await veto(b.id, plus(b.deadline, HOUR));
    await pass(c3.deadline);
    expect(await voteOf(c3.id, dep)).toBeUndefined();
    expect((await commitmentsOf(dep, a.number)).find((c) => c.kind === 'vote')!.status).toBe('kept');
    expect((await commitmentsOf(dep, b.number)).find((c) => c.kind === 'vote')!.status).toBe('kept');
    const third = (await pool.query<{ status: string; verified_by: string }>(
      `SELECT c.status, e.verified_by FROM commitments c JOIN commitment_events e ON e.commitment_id = c.id
        WHERE c.debtor_ref = 'citizen:' || $1 AND c.object->>'bill_ref' = $2`,
      [dep, String(c3.number)],
    )).rows;
    expect(third).toEqual([{ status: 'cancelled', verified_by: expect.stringMatching(/^mandate:.+:left_seat$/) }]);
    expect(await karmaOf(dep)).toBeGreaterThanOrEqual(karma0);
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [c3.id])).rows[0]!.s === 'passed') await veto(c3.id, plus(c3.deadline, HOUR));
  });

  it('lobby no turno: "vota sim no projeto N que eu te nomeio secretário de saúde" → ask_support + offer_appointment pelo padrão, aceite pela S, os 2 compromissos e a resposta', async () => {
    const t = plus(T1, 16 * DAY);
    const dep = (
      await pool.query<{ h: string }>(
        `SELECT holder_citizen_id AS h FROM mandates WHERE office_code LIKE 'state.deputy.sandy_shores.%' AND party_code = 'popular' AND status = 'active'`,
      )
    ).rows[0]!.h;
    const bill = await propose(INCOME_900, t);
    await setRelation(dep, player, 50, t, 'turn');
    const rules = new SocialActRules(REL, undefined, politics);
    const turnOf = (text: string) => ({
      parser: 'rules',
      social_acts: classifySocial(text, { gov: true }).map((a) => ({ act: a.act, intensity: a.intensity, ...(a.object ? { object: a.object } : {}) })),
    }) as unknown as ParsedTurn;
    const decision = { outcome: 'reply_only', reasons: [], plan: [], primary_intent: 'smalltalk', reply_facts: {} } as unknown as Decision;
    const say = (text: string, at: Date) =>
      withTransaction(pool, (c) =>
        rules.apply(c, {
          eventId: randomUUID(),
          npcId: dep,
          speakerId: player,
          speakerLabel: 'Governador',
          text,
          turn: turnOf(text),
          decision,
          at,
          ingestSeq: '1',
          npcPhone: '5550000001',
          speakerQboxId: 'QBXGOV',
        }),
      );
    // Sem contrapartida: o deputado do popular (contra baixar o imposto) recusa; só o ato fica.
    const no = await say(`vota sim no projeto ${bill.number}`, plus(t, HOUR));
    expect(no.reply_facts.social).toEqual({ answer: 'support_refused' });
    expect(await commitmentsOf(dep, bill.number)).toEqual([]);
    // Com o cargo: aceito pela mesma conta, com os dois compromissos.
    const yes = await say(`vota sim no projeto ${bill.number} que eu te nomeio secretário de saúde`, plus(t, 2 * HOUR));
    expect(yes.reply_facts.social).toEqual({ answer: 'support_accepted' });
    expect((await commitmentsOf(dep, bill.number)).map((c) => [c.kind, c.status, c.debtor === dep ? 'deputy' : 'player'])).toEqual([
      ['appoint', 'open', 'player'],
      ['vote', 'open', 'deputy'],
    ]);
    // Na sessão, ele vota como prometeu; o projeto aprovado é vetado (a referência fiscal segue a do seed).
    await pass(bill.deadline);
    expect((await voteOf(bill.id, dep))!.vote).toBe('yes');
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [bill.id])).rows[0]!.s === 'passed') await veto(bill.id, plus(bill.deadline, HOUR));
  });

  it('GOV-22 (exoneração): nomear quem não tem voto prometido exonera o titular e dá posse na mesma transação', async () => {
    const t = plus(T1, 20 * DAY);
    const free = (await pool.query<{ id: string }>(
      `SELECT c.id FROM citizens c WHERE c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive'
          AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id AND m.status IN ('pending', 'active', 'on_leave'))
        ORDER BY c.id LIMIT 1`,
    )).rows[0]!.id;
    const old = (await pool.query<{ id: string }>(`SELECT id FROM mandates WHERE office_code = 'state.secretary.education' AND status = 'active'`)).rows[0]!.id;
    const r = await withTransaction(pool, (c) =>
      appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.education', appointeeId: free, at: t, causedBy: `event:${randomUUID()}` }),
    );
    expect(r).toMatchObject({ ok: true, status: 'active', dismissed: old });
    expect((await pool.query(`SELECT status, ended_reason FROM mandates WHERE id = $1`, [old])).rows[0]).toEqual({ status: 'ended', ended_reason: 'dismissed' });
    expect(await count(`SELECT count(*) AS n FROM mandates WHERE office_code = 'state.secretary.education' AND status = 'active'`)).toBe(1);
  });
});

async function lockOf(citizen: string): Promise<string | null> {
  return (await pool.query<{ r: string | null }>('SELECT demotion_locked_reason AS r FROM citizens WHERE id = $1', [citizen])).rows[0]!.r;
}

async function listOf(office: string, party: string): Promise<Array<{ rank: number; citizen_id: string | null }>> {
  return (
    await pool.query<{ rank: number; citizen_id: string | null }>(
      `SELECT l.rank, l.citizen_id FROM party_lists l JOIN offices o ON o.region_code = l.region_code
        WHERE o.code = $1 AND l.party_code = $2 ORDER BY l.rank`,
      [office, party],
    )
  ).rows;
}

describe('licença, suplência e presidência (§3.3)', () => {
  it('GOV-04 e GOV-20: o presidente nomeado secretário entra em licença, o suplente assume, a presidência passa adiante e não volta; o suplente devolvido volta ao topo; suplente em custódia é pulado', async () => {
    const t = plus(T1, 20 * DAY + 2 * HOUR);
    const pres = (
      await pool.query<{ id: string; h: string; office_code: string; party_code: string }>(
        `SELECT id, holder_citizen_id AS h, office_code, party_code FROM mandates WHERE role = 'assembly_president' AND status = 'active'`,
      )
    ).rows[0]!;
    const ap = await withTransaction(pool, (c) =>
      appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.security', appointeeId: pres.h, at: t, causedBy: `event:${randomUUID()}` }),
    );
    expect(ap).toMatchObject({ ok: true, status: 'active' });
    // Licença: on_leave, sem a função; o suplente na mesma cadeira; a presidência com outro deputado em exercício.
    expect((await pool.query('SELECT status, role FROM mandates WHERE id = $1', [pres.id])).rows[0]).toEqual({ status: 'on_leave', role: null });
    const sub = (await pool.query<{ id: string; h: string }>(`SELECT id, holder_citizen_id AS h FROM mandates WHERE office_code = $1 AND status = 'active'`, [pres.office_code])).rows[0]!;
    expect(sub.h).not.toBe(pres.h);
    const pres2 = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE role = 'assembly_president' AND status = 'active'`)).rows;
    expect(pres2).toHaveLength(1);
    expect(pres2[0]!.h).not.toBe(pres.h);
    // A trava só pelo prefixo (o id do mandato mínimo pode mudar).
    expect(await lockOf(pres.h)).toMatch(/^office:/);
    expect(await lockOf(sub.h)).toMatch(/^office:/);

    // Exonerado, ele volta à cadeira; o suplente sai (replaced), perde a trava e volta ao topo dos suplentes.
    const dis = await withTransaction(pool, (c) =>
      dismissSecretary(c, { citizenId: player, officeCode: 'state.secretary.security', at: plus(t, HOUR), causedBy: `event:${randomUUID()}` }),
    );
    expect(dis).toMatchObject({ ok: true });
    expect((await pool.query('SELECT status, role FROM mandates WHERE id = $1', [pres.id])).rows[0]).toEqual({ status: 'active', role: null });
    expect((await pool.query('SELECT status, ended_reason FROM mandates WHERE id = $1', [sub.id])).rows[0]).toEqual({ status: 'ended', ended_reason: 'replaced' });
    expect(await lockOf(pres.h)).toMatch(/^office:/);
    expect(await lockOf(sub.h)).toBeNull();
    const seated = await count(
      `SELECT count(*) AS n FROM mandates m JOIN offices o ON o.code = m.office_code
        WHERE o.kind = 'deputy' AND o.region_code = (SELECT region_code FROM offices WHERE code = $1) AND m.party_code = $2 AND m.status IN ('active', 'on_leave')`,
      [pres.office_code, pres.party_code],
    );
    const list = await listOf(pres.office_code, pres.party_code);
    expect(list.find((r) => r.citizen_id === sub.h)!.rank).toBe(seated + 1);

    // GOV-20: o suplente do topo em custódia (a de verdade, como o #85 grava) é pulado e fica na mesma posição.
    const release = await holdCitizen(pool, sub.h, 'booking', plus(t, HOUR));
    const ap2 = await withTransaction(pool, (c) =>
      appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.security', appointeeId: pres.h, at: plus(t, 2 * HOUR), causedBy: `event:${randomUUID()}` }),
    );
    expect(ap2).toMatchObject({ ok: true, status: 'active' });
    const sub2 = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code = $1 AND status = 'active'`, [pres.office_code])).rows[0]!.h;
    expect(sub2).not.toBe(sub.h);
    expect((await listOf(pres.office_code, pres.party_code)).find((r) => r.citizen_id === sub.h)!.rank).toBe(seated + 1);
    // Volta ao estado de antes (a sucessão abaixo conta com os 4 secretários em exercício).
    await release();
  });
});

describe('ações do painel, leis na mesma semana e sucessão (§3.4, §5.3, §6.2)', () => {
  it('ações da parte 2 para o painel (#86): parâmetros do formulário, recusas da lista fechada sem efeito, veto', async () => {
    const t = plus(T1, 21 * DAY);
    const act = (name: LawActionName, params: Record<string, unknown>, at: Date = t, who: string = player) =>
      withTransaction(pool, (c) => LAW_ACTIONS[name].run(c, GOV, { citizenId: who, params, at, causedBy: `event:${randomUUID()}` }));
    const bills0 = await count('SELECT count(*) AS n FROM bills');
    // Fora da faixa (LW_GOV_TAX_MAX_BPS = 4000) e efeito inválido: out_of_range, nada gravado.
    expect(await act('bill.propose', { title: 'Imposto alto', kind: 'set_tax_rate', tax: 'income', rate_bps: '4500' })).toEqual({ ok: false, reason: 'out_of_range' });
    expect(await act('bill.propose', { title: 'Nada', kind: 'set_budget_shares', security: 1, health: 1, education: 1, infrastructure: 1 })).toEqual({ ok: false, reason: 'out_of_range' });
    expect(await count('SELECT count(*) AS n FROM bills')).toBe(bills0);
    // Campos soltos do formulário, com números em texto.
    const ok = await act('bill.propose', { title: 'Renda a 9%', kind: 'set_tax_rate', tax: 'income', rate_bps: '900' });
    expect(ok).toMatchObject({ ok: true, text: expect.stringMatching(/em votação/) });
    const n = bills0 + 1;
    expect((await pool.query('SELECT effects, author_ref FROM bills WHERE number = $1', [n])).rows[0]).toEqual({
      effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 900 }],
      author_ref: expect.stringMatching(/^mandate:/),
    });
    expect(await act('bill.position', { bill: String(n), position: '-1' })).toMatchObject({ ok: true });
    expect(await act('bill.position', { bill: 9999, position: 1 })).toEqual({ ok: false, reason: 'out_of_range' });
    // Sanção fora da fase; um NPC qualquer não governa.
    expect(await act('bill.sanction', { bill: n })).toEqual({ ok: false, reason: 'wrong_phase' });
    const npc = await deputy('state.vice_governor');
    expect(await act('bill.veto', { bill: n }, t, npc)).toEqual({ ok: false, reason: 'not_governor' });
    expect(await act('office.appoint', { office: 'state.secretary.health', appointee: 'x' })).toEqual({ ok: false, reason: 'invalid_appointee' });
    expect(await act('office.appoint', { office: 'state.governor', appointee: npc })).toEqual({ ok: false, reason: 'invalid_appointee' });
    // A sessão fecha; aprovado, o veto pelo painel; a posição −1 entrou como g na conta.
    const deadline = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE number = $1', [n])).rows[0]!.d;
    await runLegislaturePass(pool, REL, GOV, { now: deadline, logger: SILENT });
    const g = (await pool.query<{ g: number }>(`SELECT DISTINCT (v.inputs->>'g')::int AS g FROM bill_votes v JOIN bills b ON b.id = v.bill_id WHERE b.number = $1`, [n])).rows;
    expect(g).toEqual([{ g: -1 }]);
    const st = (await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE number = $1', [n])).rows[0]!.s;
    if (st === 'passed') expect(await act('bill.veto', { bill: n }, plus(deadline, HOUR))).toMatchObject({ ok: true });
    expect(await act('bill.veto', { bill: n }, plus(deadline, HOUR))).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('GOV-21 (leis): duas leis sancionadas na mesma semana: duas linhas de fiscal_params com a mesma semana; vale a de maior id, com os efeitos das duas', async () => {
    // Pesos zerados e θ = 0: todos votam yes (S = 0 ≥ θ), e os dois projetos passam.
    const all: GovOptions = { ...GOV, voteWeights: { party: 0, gov: 0, base: 0, interest: 0, deal: 0, theta: 0, epsilon: 0 } };
    const t0 = plus(T1, 23 * DAY);
    const lawA = await withTransaction(pool, (c) =>
      openBill(c, all, { authorRef: 'party:popular', title: 'Consumo a 7%', effects: [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 700 }], at: t0, causedBy: `event:${randomUUID()}` }),
    );
    const shares = { security: 2800, health: 2700, education: 2500, infrastructure: 2000 };
    const lawB = await withTransaction(pool, (c) =>
      openBill(c, all, { authorRef: 'party:popular', title: 'Mais saúde, de novo', effects: [{ kind: 'set_budget_shares', shares_bps: shares }], at: t0, causedBy: `event:${randomUUID()}` }),
    );
    const deadline = plus(t0, 2 * DAY);
    const r = await runLegislaturePass(pool, REL, all, { now: deadline, logger: SILENT });
    expect(r.sessions).toEqual([
      { number: lawA.number, status: 'passed' },
      { number: lawB.number, status: 'passed' },
    ]);
    const at = plus(deadline, HOUR);
    const sanction = (billId: string) => withTransaction(pool, (c) => decideBill(c, { citizenId: player, billId, decision: 'sanction', at, causedBy: `event:${randomUUID()}` }));
    const a = await sanction(lawA.id);
    const b = await sanction(lawB.id);
    expect(a).toMatchObject({ ok: true, status: 'enacted' });
    expect(b).toMatchObject({ ok: true, status: 'enacted' });
    expect(await sanction(lawA.id)).toEqual({ ok: false, reason: 'wrong_phase' });
    const week = (await pool.query<{ w: string }>('SELECT valid_from_week AS w FROM fiscal_params WHERE id = $1', [(b as { fiscal_id: number }).fiscal_id])).rows[0]!.w;
    const rows = (await pool.query<{ caused_by: string }>('SELECT caused_by FROM fiscal_params WHERE valid_from_week = $1 ORDER BY id', [week])).rows;
    expect(rows.map((x) => x.caused_by)).toEqual([`bill:${lawA.id}:enacted`, `bill:${lawB.id}:enacted`]);
    const eff = (await fiscalParamsFor(pool, week))!;
    expect(Number(eff.id)).toBe((b as { fiscal_id: number }).fiscal_id);
    expect(eff).toMatchObject({ consumption_tax_bps: 700, shares_bps: shares });
  });

  it('GOV-20: custódia real (booking, condução, foragido) tira o vice da sucessão e o deputado da nomeação, mesmo com mandato (office:)', async () => {
    const t = plus(T1, 21 * DAY + 12 * HOUR);
    const vice = await deputy('state.vice_governor');
    const president = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE role = 'assembly_president' AND status = 'active'`)).rows[0]!.h;
    // Cada caso numa transação que desfaz tudo no fim (a custódia e a sucessão não vazam para os outros testes).
    const inRollback = async (fn: (c: PoolClient) => Promise<void>) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await fn(c);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    const kinds: HoldKind[] = ['booking', 'transit', 'escaped'];
    for (const kind of kinds) {
      // O vice tem mandato vivo: a trava é office: e nunca custody:, então só a custódia real o enxerga.
      await inRollback(async (c) => {
        expect((await c.query<{ r: string | null }>('SELECT demotion_locked_reason AS r FROM citizens WHERE id = $1', [vice])).rows[0]!.r).toMatch(/^office:/);
        await holdCitizen(c, vice, kind, t);
        expect((await c.query<{ r: string | null }>('SELECT demotion_locked_reason AS r FROM citizens WHERE id = $1', [vice])).rows[0]!.r).toMatch(/^office:/);
        const s = await succeedGovernor(c, { reason: 'criminal_conviction', at: t, causedBy: `event:${randomUUID()}` });
        expect(s).toMatchObject({ successor: president, from: 'president' });
      });
      // Deputado preso (o presidente da assembleia, com office:) não é nomeado secretário.
      await inRollback(async (c) => {
        await holdCitizen(c, president, kind, t);
        const r = await appointSecretary(c, { citizenId: player, officeCode: 'state.secretary.education', appointeeId: president, at: t, causedBy: `event:${randomUUID()}` });
        expect(r).toEqual({ ok: false, reason: 'invalid_appointee' });
      });
    }
    // Controle: solto, o vice sucede.
    await inRollback(async (c) => {
      const s = await succeedGovernor(c, { reason: 'criminal_conviction', at: t, causedBy: `event:${randomUUID()}` });
      expect(s).toMatchObject({ successor: vice, from: 'vice' });
    });
  });

  it('lobby serializa com a sessão: o acordo em curso é contado (a sessão espera); o que chega depois do fechamento é recusado ou vira cancelled, sem carma', async () => {
    const t = plus(T1, 21 * DAY + 18 * HOUR);
    const dep = await deputy('state.deputy.paleto_bay.2');
    await setRelation(dep, player, 50, t, 'serial');
    const bill = await propose(INCOME_900, t);

    // 1) Lobby aberto (transação não confirmada, com FOR SHARE no projeto) × sessão no prazo.
    const a = await pool.connect();
    let session: Promise<unknown> | null = null;
    try {
      await a.query('BEGIN');
      const out = await politics.lobby(a, {
        deputyId: dep, speakerId: player, speakerLabel: 'Governador', bill_ref: String(bill.number), position: 'yes', offerOffice: 'secretaria de segurança',
        key: 'test:serial', causedBy: 'msg:test:serial', eventId: 'test-serial', at: plus(t, HOUR),
      });
      expect(out).toBe('accepted');
      let done = false;
      session = pass(bill.deadline).then((r) => ((done = true), r));
      await new Promise((r) => setTimeout(r, 1500));
      expect(done, 'a sessão deveria esperar o lobby em curso').toBe(false);
      await a.query('COMMIT');
    } catch (err) {
      await a.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      a.release();
    }
    await session;
    const vote = (await voteOf(bill.id, dep))!;
    const deal = (await commitmentsOf(dep, bill.number)).find((c) => c.kind === 'vote')!;
    expect(vote.inputs.deals_counted).toEqual([deal.id]);
    expect(['kept', 'broken']).toContain(deal.status);
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [bill.id])).rows[0]!.s === 'passed') await veto(bill.id, plus(bill.deadline, HOUR));

    // 2) Depois do fechamento, o lobby vê o status novo e recusa.
    expect(await lobby(dep, bill.number, plus(bill.deadline, -1000), 'serial-late')).toBe('refused');

    // 3) Acordo que a sessão nunca considerou (gravado depois, com created_virtual antes do prazo): vira cancelled, sem carma.
    const late = await propose(INCOME_900, plus(t, 3 * DAY));
    await pass(late.deadline);
    expect((await voteOf(late.id, dep))!.inputs.deals_counted).toEqual([]);
    const karma0 = await karmaOf(dep);
    const id = await withTransaction(pool, (c) =>
      createCommitment(c, REL, {
        creditor: player, debtor: dep, object: { kind: 'vote', bill_ref: String(late.number), position: 'yes' },
        stored: { kind: 'vote', bill_ref: String(late.number), position: 'yes', counterpart: null }, deadline: late.deadline,
        idempotencyKey: 'test:serial:late:vote', causedBy: 'msg:test:serial-late', at: plus(late.deadline, -HOUR), debtorLabel: 'Ele', eventId: 'test-serial-late',
      }),
    );
    await consumer.commitments();
    const row = (await pool.query<{ status: string; verified_by: string }>(
      `SELECT c.status, e.verified_by FROM commitments c JOIN commitment_events e ON e.commitment_id = c.id WHERE c.id = $1 LIMIT 1`,
      [id],
    )).rows[0]!;
    expect(row.status).toBe('cancelled');
    expect(row.verified_by).toMatch(/^vote:/);
    expect(await karmaOf(dep)).toBe(karma0);
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [late.id])).rows[0]!.s === 'passed') await veto(late.id, plus(late.deadline, HOUR));
  });

  it('o limite de projetos abertos é contado depois da trava: duas propostas simultâneas no limite, só uma passa', async () => {
    const t = plus(T1, 21 * DAY + 20 * HOUR);
    const openNow = await count(`SELECT count(*) AS n FROM bills WHERE status = 'voting' AND author_ref LIKE 'mandate:%'`);
    const tight: GovOptions = { ...GOV, openBillsMax: openNow + 1 };
    const attempt = (title: string) =>
      withTransaction(pool, async (c) => {
        const r = await proposeBill(c, tight, { citizenId: player, title, effects: INCOME_900, at: t, causedBy: `event:${randomUUID()}` });
        await new Promise((res) => setTimeout(res, 300));
        return r;
      });
    const results = await Promise.all([attempt('Corrida A'), attempt('Corrida B')]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'too_many_bills' }]);
    const made = results.find((r) => r.ok) as { bill_id: string; deadline?: Date };
    const dl = (await pool.query<{ d: Date }>('SELECT voting_deadline_virtual AS d FROM bills WHERE id = $1', [made.bill_id])).rows[0]!.d;
    await pass(dl);
    if ((await pool.query<{ s: string }>('SELECT status AS s FROM bills WHERE id = $1', [made.bill_id])).rows[0]!.s === 'passed') await veto(made.bill_id, plus(dl, HOUR));
  });

  it('GOV-05/06: condenado, o vice assume; o jogador recebe not_governor; o governador NPC sanciona pela regra do §4.2', async () => {
    // Antes do fim do mandato (28 dias do seed): o sucessor assume até a data original.
    const t = plus(T1, 22 * DAY);
    const vice = await deputy('state.vice_governor');
    const s = await withTransaction(pool, (c) => succeedGovernor(c, { reason: 'criminal_conviction', at: t, causedBy: `event:${randomUUID()}` }));
    expect(s).toMatchObject({ successor: vice, from: 'vice' });
    expect((await pool.query(`SELECT holder_citizen_id AS h, ended_reason FROM mandates WHERE office_code = 'state.governor' ORDER BY started_virtual`)).rows).toEqual([
      { h: player, ended_reason: 'criminal_conviction' },
      { h: vice, ended_reason: null },
    ]);
    expect(await count(`SELECT count(*) AS n FROM mandates WHERE office_code LIKE 'state.secretary.%' AND status = 'active'`)).toBe(4);

    // GOV-06: o jogador afastado não age; nada gravado.
    const bills0 = await count('SELECT count(*) AS n FROM bills');
    const r = await withTransaction(pool, (c) => proposeBill(c, GOV, { citizenId: player, title: 'x', effects: INCOME_900, at: t, causedBy: `event:${randomUUID()}` }));
    expect(r).toEqual({ ok: false, reason: 'not_governor' });
    const v = await withTransaction(pool, (c) => LAW_ACTIONS['office.dismiss'].run(c, GOV, { citizenId: player, params: { office: 'state.secretary.health' }, at: t, causedBy: `event:${randomUUID()}` }));
    expect(v).toEqual({ ok: false, reason: 'not_governor' });
    expect(await count('SELECT count(*) AS n FROM bills')).toBe(bills0);

    // Governador NPC: decide por B com o partido dele, R = 0, sem acordos, O do estado inteiro.
    const npcUp = await withTransaction(pool, (c) => npcGovernorScore(c, GOV, 'renova', [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 600 }]));
    const npcDown = await withTransaction(pool, (c) => npcGovernorScore(c, GOV, 'renova', [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 1200 }]));
    expect(npcUp.B).toBeGreaterThanOrEqual(0);
    expect(npcDown.B).toBeLessThan(0);
    // Projeto da oposição que passa (θ = 0 nesta sessão de teste): sancionado no fechamento, sem esperar o prazo.
    const loose: GovOptions = { ...GOV, voteWeights: { ...GOV.voteWeights, theta: 0 } };
    const bill = await withTransaction(pool, (c) =>
      openBill(c, loose, { authorRef: 'party:mercado', title: 'Menos imposto no consumo', effects: [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 600 }], at: t, causedBy: `event:${randomUUID()}` }),
    );
    const deadline = plus(t, 2 * DAY);
    const res = await runLegislaturePass(pool, REL, loose, { now: deadline, logger: SILENT });
    expect(res.failed).toBe(0);
    expect(res.sessions).toEqual([{ number: bill.number, status: 'passed' }]);
    expect(res.settled).toEqual([{ bill_id: bill.id, status: 'enacted' }]);
    const fiscal = (await pool.query(`SELECT f.caused_by, f.consumption_tax_bps FROM bills b JOIN fiscal_params f ON f.id = b.enacted_fiscal_id WHERE b.id = $1`, [bill.id])).rows[0];
    expect(fiscal).toEqual({ caused_by: `bill:${bill.id}:enacted`, consumption_tax_bps: 600 });
    expect((await pool.query(`SELECT caused_by FROM bill_events WHERE bill_id = $1 AND status = 'enacted'`, [bill.id])).rows).toEqual([{ caused_by: `job:bill_session:${bill.id}` }]);
  });
});

describe('fala, métricas', () => {
  it('léxico: pedido de voto com cargo oferecido vira ask_support (vote) + offer_appointment; "seu voto" não é promessa', () => {
    const acts = classifySocial('Vota sim no projeto 3 que eu te nomeio secretário de saúde', { gov: true });
    expect(acts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ act: 'ask_support', object: { kind: 'vote', bill_ref: '3', position: 'yes' } }),
        expect.objectContaining({ act: 'offer_appointment', object: { kind: 'appoint', office: expect.stringMatching(/saude|saúde/) } }),
      ]),
    );
    const ask = classifySocial('preciso do seu voto contra o projeto 2', { gov: true });
    expect(ask).toEqual([expect.objectContaining({ act: 'ask_support', object: { kind: 'vote', bill_ref: '2', position: 'no' } })]);
  });

  it('LW_GOV_ENABLED=false: léxico, validador, prompt e versão dos padrões iguais aos do main; "Conto com seu voto sim no projeto 3" segue ask_support sem objeto e é aplicado', async () => {
    const text = 'Conto com seu voto sim no projeto 3';
    // Léxico: sem a opção gov, é o ask_support genérico (sem objeto vote), como no main.
    // (como no main, "voto sim no projeto 3" também casa a promessa v1; o ask_support não ganha objeto.)
    expect(classifySocial(text).filter((a) => a.act === 'ask_support')).toEqual([{ act: 'ask_support', intensity: 2, via: 'pattern' }]);
    expect(classifySocial('preciso do seu voto sim no projeto 3').map((a) => a.act)).toEqual(['promise']); // v1: a regex antiga
    expect(classifySocial('Vota sim no projeto 3', { gov: true })).toEqual([expect.objectContaining({ act: 'ask_support', object: { kind: 'vote', bill_ref: '3', position: 'yes' } })]);
    // Validador: sem a porta de política não existe projeto, mas o pedido sem governo não é rejeitado.
    const noBills = { target_public_role: null, message_amounts_cents: [], bill: () => null, office: () => null, place_known: () => false, task: () => null, person_known: () => false };
    const vote = { kind: 'vote', bill_ref: '3', position: 'yes' } as const;
    expect(checkSocialObject('ask_support', vote, noBills)).toEqual({ ok: true });
    expect(checkSocialObject('ask_support', vote, { ...noBills, gov: true })).toMatchObject({ ok: false, reason: 'bill_not_found' });
    // Versão dos padrões e prompt.
    expect(SOCIAL_PATTERNS_VERSION).toBe('social_patterns_v1');
    expect(socialPatternsVersion(false)).toBe('social_patterns_v1');
    expect(socialPatternsVersion(true)).toBe('social_patterns_v2');
    expect(INTENT_SYSTEM_PROMPT).not.toMatch(/object_kind vote quando pede o voto/);
    expect(INTENT_SYSTEM_PROMPT_GOV).toMatch(/object_kind vote quando pede o voto/);
    expect(INTENT_SYSTEM_PROMPT_GOV.replace(' (object_kind appoint; office)', '').replace(' (object_kind vote quando pede o voto num projeto: bill_ref, vote_position)', '').replace(GOV_PRINCIPAL_RULES, '').replace(GOV_POLITICAL_RULES, '')).toBe(INTENT_SYSTEM_PROMPT);
    // No motor, sem a porta de política: o ato é gravado e aplicado, sem rejeição, com a versão v1.
    const dep = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code LIKE 'state.deputy.paleto_bay.%' AND status = 'active' ORDER BY office_code LIMIT 1`)).rows[0]!.h;
    const eventId = randomUUID();
    const turn = { parser: 'rules', social_acts: classifySocial(text).filter((a) => a.act === 'ask_support').map((a) => ({ act: a.act, intensity: a.intensity })) } as unknown as ParsedTurn;
    const decision = { outcome: 'reply_only', reasons: [], plan: [], primary_intent: 'smalltalk', reply_facts: {} } as unknown as Decision;
    await withTransaction(pool, (c) =>
      new SocialActRules(REL, undefined, undefined).apply(c, {
        eventId, npcId: dep, speakerId: player, speakerLabel: 'Governador', text, turn, decision, at: plus(T1, 17 * DAY), ingestSeq: '1', npcPhone: '5550000002', speakerQboxId: 'QBXGOV',
      }),
    );
    expect((await pool.query(`SELECT act, status, rejected_reason, object, lexicon_version FROM social_acts WHERE inbound_event_id = $1 AND act = 'ask_support'`, [eventId])).rows).toEqual([
      { act: 'ask_support', status: 'applied', rejected_reason: null, object: null, lexicon_version: 'social_lexicon_v1+social_patterns_v1' },
    ]);
  });

  it('promessa de voto de quem não é deputado (o jogador) é recusada com not_a_deputy e não gera compromisso vote', async () => {
    const t = plus(T1, 40 * DAY);
    const bill = await withTransaction(pool, (c) => openBill(c, GOV, { authorRef: 'party:popular', title: 'Teste not_a_deputy', effects: INCOME_900 as never, at: t, causedBy: `event:${randomUUID()}` }));
    const noDep = { target_public_role: null, message_amounts_cents: [], bill: () => ({ status: 'voting' as const }), office: () => null, place_known: () => false, task: () => null, person_known: () => false, gov: true };
    const vote = { kind: 'vote', bill_ref: String(bill.number), position: 'yes' } as const;
    // Validador puro: promessa de quem não é deputado recusada; de deputado e pedido de voto (ask_support) seguem.
    expect(checkSocialObject('promise', vote, { ...noDep, speaker_is_deputy: false })).toEqual({ ok: false, reason: 'not_a_deputy' });
    expect(checkSocialObject('promise', vote, { ...noDep, speaker_is_deputy: true })).toEqual({ ok: true });
    expect(checkSocialObject('ask_support', vote, { ...noDep, speaker_is_deputy: false })).toEqual({ ok: true });
    // No motor: o jogador diz "voto sim no projeto N" a um NPC.
    const npc = (await pool.query<{ h: string }>(`SELECT holder_citizen_id AS h FROM mandates WHERE office_code LIKE 'state.deputy.los_santos.%' AND status = 'active' ORDER BY office_code LIMIT 1`)).rows[0]!.h;
    const text = `voto sim no projeto ${bill.number}`;
    const eventId = randomUUID();
    const turn = { parser: 'rules', social_acts: classifySocial(text, { gov: true }).map((a) => ({ act: a.act, intensity: a.intensity, ...(a.object ? { object: a.object } : {}) })) } as unknown as ParsedTurn;
    const decision = { outcome: 'reply_only', reasons: [], plan: [], primary_intent: 'smalltalk', reply_facts: {} } as unknown as Decision;
    const before = await count(`SELECT count(*) AS n FROM commitments WHERE debtor_ref = 'citizen:' || $1 AND object->>'kind' = 'vote'`, [player]);
    await withTransaction(pool, (c) =>
      new SocialActRules(REL, undefined, politics).apply(c, { eventId, npcId: npc, speakerId: player, speakerLabel: 'Governador', text, turn, decision, at: plus(t, HOUR), ingestSeq: '1', npcPhone: '5550000003', speakerQboxId: 'QBXGOV' }),
    );
    expect((await pool.query(`SELECT act, status, rejected_reason FROM social_acts WHERE inbound_event_id = $1 AND act = 'promise'`, [eventId])).rows).toEqual([
      { act: 'promise', status: 'registered', rejected_reason: 'not_a_deputy' },
    ]);
    expect(await count(`SELECT count(*) AS n FROM commitments WHERE debtor_ref = 'citizen:' || $1 AND object->>'kind' = 'vote'`, [player])).toBe(before);
  });

  it('GOV-19: /metrics só com contagens globais, sem id, nome, voto nominal nem valor', async () => {
    const m = await collectMetrics(pool, { windowS: 3600, virtualDays: 1 });
    const g = m.government;
    expect(Object.keys(g).sort()).toEqual(['gov_actions_total', 'gov_bills_total', 'gov_cohort_tax_cap_exceeded_total', 'gov_votes_total', 'window_s']);
    expect(Object.keys(g.gov_votes_total).every((k) => ['yes', 'no', 'abstain'].includes(k))).toBe(true);
    expect(Object.keys(g.gov_bills_total).every((k) => ['voting', 'passed', 'rejected', 'enacted', 'vetoed'].includes(k))).toBe(true);
    expect(Object.values(g.gov_votes_total).reduce((a, b) => a + b, 0)).toBe(await count('SELECT count(*) AS n FROM bill_votes'));
    expect(JSON.stringify(g)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});
