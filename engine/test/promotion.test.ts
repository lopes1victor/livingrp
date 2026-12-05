// Promoção por importância e rebaixamento (ADR 0006 §7, §8, §10; F3-06): testes PRO e DEM do §11,
// guarda de camada endurecido, tolerância a NPC sem casa e API admin da população.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { IntentResolver } from '../src/agent/IntentResolver.js';
import type { TickContext } from '../src/clock/scheduler.js';
import { withTransaction, type Pool } from '../src/db.js';
import { PgSelfStateReader } from '../src/domain/memory/readers.js';
import {
  computeReconciliation,
  configurePopulation,
  POPULATION_ADR_DEFAULTS,
  demote,
  demotionsTickHandler,
  ensureCell,
  generateIndividuals,
  moveCell,
  moveCitizen,
  openEvent,
  populationTotals,
  processPendingPromotions,
  processPromotion,
  promotionsTickHandler,
  requestPromotion,
  seedPopulationMvp,
  worldVirtualTime,
} from '../src/domain/population/index.js';
import { stableUuid } from '../src/domain/population/random.js';
import { deriveTemperament } from '../src/domain/relations/temperament.js';
import { runRoutineTick } from '../src/domain/routine/index.js';
import { configFields } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, createTestDatabaseFrom, type TestDatabase } from './helpers/db.js';

// Arquivo pesado: roda na fase "mundo" do vitest.config.ts (prazo de 180 s, hook de 300 s); cada
// teste clona o mundo de um banco-modelo (createTestDatabaseFrom) e o afterAll apaga 4 por vez.

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T06:45:00.000Z');
const CARLOS = SEED_IDS.citizens.carlos;
const dbs: TestDatabase[] = [];

afterAll(async () => {
  // Dezenas de mundos: apaga 4 por vez (um a um estourava o prazo do hook sob carga).
  for (let i = 0; i < dbs.length; i += 4) await Promise.all(dbs.slice(i, i + 4).map((db) => db.drop()));
});

/** Carlos e família + coortes até 1.000 (sem o gerador: 3 individualizados, bem abaixo da meta). */
async function world(name: string): Promise<TestDatabase> {
  // Clonado de um modelo montado uma vez por execução (migração + seed de 1.000): cada teste
  // ganha a cópia em dezenas de ms em vez de refazer o mundo (o que sobrecarregava o Postgres).
  const db = await createTestDatabaseFrom(name, {
    key: 'promotion_mvp',
    build: async (pool) => {
      await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
      await seedCarlos(pool);
      await seedPopulationMvp(pool);
    },
  });
  dbs.push(db);
  return db;
}

const advanceDays = (pool: Pool, days: number) =>
  pool.query(`UPDATE world_clock SET virtual_time = virtual_time + make_interval(days => $1) WHERE id`, [days]);

async function hire(pool: Pool, subject: string, extra: { age_bands?: string[] } = {}) {
  return requestPromotion(pool, {
    subject_key: subject,
    trigger_kind: 'hire',
    region: 'los_santos',
    cell_filter: { age_bands: (extra.age_bands ?? ['25_34', '35_44', '45_54', '55_64']) as never, work_statuses: ['employed', 'unemployed'] },
    caused_by: `contract:${randomUUID()}`,
    virtual_time: await worldVirtualTime(pool),
  });
}

async function citizen(pool: Pool, id: string) {
  return (
    await pool.query<{ id: string; population_tier: string; aggregated_in_cohort: string | null; status: string; region: string }>(
      'SELECT id, population_tier, aggregated_in_cohort, status, region FROM citizens WHERE id = $1',
      [id],
    )
  ).rows[0]!;
}

async function ok(pool: Pool) {
  const r = await computeReconciliation(pool);
  expect(r.ok, JSON.stringify({ r2: r.detail.r2, r3: r.detail.r3 })).toBe(true);
}

function tick(client: TickContext['client'], at: Date, n = 1n): TickContext {
  return { client, kind: 'demographic', tickNo: n, virtualTime: at, causedBy: `tick:demographic:${n}`, enqueueCommand: () => undefined, log: logger };
}

// ---------------------------------------------------------------------------
// Promoção (PRO)
// ---------------------------------------------------------------------------

describe('promoção por importância (PRO)', () => {
  it('PRO-01: contrato (hire, 100) promove um cidadão novo, sem casa, com a causa do contrato', async () => {
    const db = await world('pro01');
    const contract = randomUUID();
    const req = await requestPromotion(db.pool, {
      subject_key: `hire:${contract}`,
      trigger_kind: 'hire',
      region: 'los_santos',
      cell_filter: { age_bands: ['25_34', '35_44', '45_54', '55_64'], work_statuses: ['unemployed', 'employed'] },
      caused_by: `contract:${contract}`,
      virtual_time: VT,
    });
    const [out] = await processPendingPromotions(db.pool, logger);
    expect(out).toMatchObject({ outcome: 'promoted', subject_key: `hire:${contract}` });
    const cid = (out as { citizen_id: string }).citizen_id;
    expect(await citizen(db.pool, cid)).toMatchObject({ population_tier: 'individual', region: 'los_santos', status: 'alive' });
    const ev = await db.pool.query(`SELECT type, caused_by FROM demographic_events WHERE idempotency_key = $1`, [`promote:hire:${contract}:${req.id}`]);
    expect(ev.rows).toEqual([{ type: 'promotion', caused_by: `contract:${contract}` }]);
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
    const r = await db.pool.query(`SELECT status, citizen_id FROM promotion_requests WHERE id = $1`, [req.id]);
    expect(r.rows[0]).toEqual({ status: 'promoted', citizen_id: cid });
    const home = await db.pool.query(`SELECT 1 FROM household_members WHERE citizen_id = $1`, [cid]);
    expect(home.rowCount).toBe(0);
    await ok(db.pool);
  });

  it('PRO-02: role (20 por dia virtual distinto): 40 não promove, a terceira (60) promove; repetir no mesmo dia não soma', async () => {
    const db = await world('pro02');
    const subject = `role:${randomUUID()}:atendente`;
    const interact = async () =>
      requestPromotion(db.pool, {
        subject_key: subject,
        trigger_kind: 'role',
        region: 'los_santos',
        caused_by: `event:${randomUUID()}`,
        virtual_time: await worldVirtualTime(db.pool),
      });
    await interact();
    expect((await interact()).created).toBe(false); // mesmo dia virtual
    expect(await processPromotion(db.pool, subject)).toMatchObject({ outcome: 'below_threshold' });
    await advanceDays(db.pool, 1);
    await interact();
    expect(await processPromotion(db.pool, subject)).toMatchObject({ outcome: 'below_threshold', detail: '40 < 50' });
    await advanceDays(db.pool, 1);
    await interact();
    expect(await processPromotion(db.pool, subject)).toMatchObject({ outcome: 'promoted' });
    await ok(db.pool);
  });

  it('PRO-03: 60 pontos acima da meta → deferred; o tick reabre e, abaixo da meta, promove', async () => {
    const db = await world('pro03');
    const subject = `witness:${randomUUID()}:1`;
    await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'witness', region: 'los_santos', caused_by: `event:${randomUUID()}`, virtual_time: VT });
    expect(await processPromotion(db.pool, subject, { ratio: 0.001 })).toMatchObject({ outcome: 'deferred', detail: 'acima da meta' });
    expect((await db.pool.query(`SELECT status FROM promotion_requests`)).rows).toEqual([{ status: 'deferred' }]);
    expect(await processPendingPromotions(db.pool, logger)).toEqual([]); // deferred não é reavaliado fora do tick
    await withTransaction(db.pool, (c) => promotionsTickHandler()(tick(c, VT)));
    const [out] = await processPendingPromotions(db.pool, logger);
    expect(out).toMatchObject({ outcome: 'promoted' });
  });

  it('PRO-03b: cota diária por região vale para pedidos não obrigatórios', async () => {
    const db = await world('pro03b');
    const outs = [];
    for (let i = 0; i < 3; i++) {
      const subject = `witness:${randomUUID()}:1`;
      await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'witness', region: 'los_santos', caused_by: `event:${randomUUID()}`, virtual_time: VT });
      outs.push((await processPromotion(db.pool, subject, { perDay: 2 })).outcome);
    }
    expect(outs).toEqual(['promoted', 'promoted', 'deferred']);
    // Obrigatório (≥ 100) ignora a cota.
    await hire(db.pool, `hire:${randomUUID()}`);
    expect((await processPendingPromotions(db.pool, logger, { perDay: 2 }))[0]).toMatchObject({ outcome: 'promoted' });
  });

  it('PRO-04: filtro sem célula com gente → failed no_cohort_member, alerta e nada criado', async () => {
    const db = await world('pro04');
    const subject = `story:${randomUUID()}`;
    const before = (await db.pool.query(`SELECT count(*)::int AS n FROM citizens`)).rows[0].n;
    await requestPromotion(db.pool, {
      subject_key: subject,
      trigger_kind: 'story',
      region: 'sandy_shores',
      cell_filter: { age_bands: ['65_plus'], work_statuses: ['student'] },
      caused_by: `event:${randomUUID()}`,
      virtual_time: VT,
    });
    expect(await processPromotion(db.pool, subject)).toEqual({ outcome: 'failed', subject_key: subject, reason: 'no_cohort_member' });
    expect((await db.pool.query(`SELECT status, failure_reason FROM promotion_requests`)).rows).toEqual([
      { status: 'failed', failure_reason: 'no_cohort_member' },
    ]);
    expect((await db.pool.query(`SELECT severity FROM system_alerts WHERE kind = 'population.promotion_failed'`)).rows).toEqual([{ severity: 'warning' }]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM citizens`)).rows[0].n).toBe(before);
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE type = 'promotion' AND idempotency_key LIKE 'promote:%'`)).rowCount).toBe(0);
  });

  it('PRO-05: dois workers no mesmo subject_key ao mesmo tempo → um único cidadão', async () => {
    const db = await world('pro05');
    const subject = `hire:${randomUUID()}`;
    await hire(db.pool, subject);
    const outs = await Promise.all([processPromotion(db.pool, subject), processPromotion(db.pool, subject), processPromotion(db.pool, subject)]);
    const ids = new Set(outs.filter((o) => 'citizen_id' in o).map((o) => (o as { citizen_id: string }).citizen_id));
    expect(outs.filter((o) => o.outcome === 'promoted')).toHaveLength(1);
    expect(ids.size).toBe(1);
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE idempotency_key LIKE $1`, [`promote:${subject}:%`])).rowCount).toBe(1);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE kind = 'npc' AND population_tier = 'individual'`)).rows[0].n).toBe(4);
    await ok(db.pool);
  });

  it('PRO-06: INSERT de npc individual sem evento é recusado no COMMIT (R3)', async () => {
    const db = await world('pro06');
    await expect(
      db.pool.query(`INSERT INTO citizens (kind, first_name, sex, region) VALUES ('npc', 'Órfão', 'f', 'los_santos')`),
    ).rejects.toThrow(/R3/);
  });

  it('PRO-07: re-promoção por episódio: mesma Ana, evento novo com o id do pedido novo; repetir não cria nada', async () => {
    const db = await world('pro07');
    const subject = `hire:${randomUUID()}`;
    await hire(db.pool, subject);
    const first = await processPromotion(db.pool, subject);
    expect(first.outcome).toBe('promoted');
    const ana = (first as { citizen_id: string }).citizen_id;
    await advanceDays(db.pool, 31);
    const d = await demote(db.pool, { citizenId: ana, source: `admin:${randomUUID()}`, causedBy: 'admin:auditor', reason: 'teste', virtualTime: await worldVirtualTime(db.pool) });
    expect(d.outcome).toBe('demoted');
    expect(await citizen(db.pool, ana)).toMatchObject({ population_tier: 'aggregated' });
    const req2 = await hire(db.pool, subject);
    const second = await processPromotion(db.pool, subject);
    expect(second).toMatchObject({ outcome: 'repromoted', citizen_id: ana });
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE idempotency_key = $1`, [`promote:${subject}:${req2.id}`])).rowCount).toBe(1);
    expect(await citizen(db.pool, ana)).toMatchObject({ population_tier: 'individual', aggregated_in_cohort: null });
    expect((await db.pool.query(`SELECT DISTINCT status, citizen_id FROM promotion_requests WHERE subject_key = $1`, [subject])).rows).toEqual([
      { status: 'promoted', citizen_id: ana },
    ]);
    expect(await processPromotion(db.pool, subject)).toMatchObject({ outcome: 'nothing' });
    await ok(db.pool);
  });

  it('PRO-09: o promovido segue a LW_POP_SEED: mesmo id, nome e temperamento em dois bancos; outra semente, outra pessoa', async () => {
    // Pedido com causa estável (como os do seed do governo): a chave do pedido é a mesma nos dois bancos.
    const subject = 'office:state.secretary.infrastructure';
    const req = { subject_key: subject, trigger_kind: 'office' as const, region: 'los_santos', caused_by: 'seed:governo', virtual_time: VT };
    async function promoteIn(name: string, seed: string) {
      const db = await world(name);
      await requestPromotion(db.pool, req);
      const out = await processPromotion(db.pool, subject, { seed });
      expect(out.outcome).toBe('promoted');
      const id = (out as { citizen_id: string }).citizen_id;
      const row = (await db.pool.query<{ first_name: string; last_name: string; birth_date: string }>('SELECT first_name, last_name, birth_date::text FROM citizens WHERE id = $1', [id])).rows[0]!;
      await ok(db.pool);
      return { id, ...row };
    }
    const a = await promoteIn('pro09a', 'mvp');
    const b = await promoteIn('pro09b', 'mvp');
    const c = await promoteIn('pro09c', 'outra');
    expect(b).toEqual(a);
    expect(a.id).toBe(stableUuid(`promote|mvp|${subject}|req:seed:governo:${subject}|citizen`));
    expect(deriveTemperament(b.id, 1)).toEqual(deriveTemperament(a.id, 1));
    expect(c.id).not.toBe(a.id);
  });

  it('PRO-10: chave sem colisão: cargos diferentes com a mesma causa dão pessoas diferentes; a re-promoção mantém o id', async () => {
    const db = await world('pro10');
    const ids: string[] = [];
    for (const office of ['state.secretary.health', 'state.secretary.education']) {
      const subject = `office:${office}`;
      await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'office', region: 'los_santos', caused_by: 'seed:governo', virtual_time: VT });
      const out = await processPromotion(db.pool, subject);
      expect(out.outcome).toBe('promoted');
      ids.push((out as { citizen_id: string }).citizen_id);
    }
    expect(new Set(ids).size).toBe(2);
    // A mesma pessoa promovida duas vezes (rebaixada e promovida de novo) continua com o mesmo id.
    await advanceDays(db.pool, 31);
    const d = await demote(db.pool, { citizenId: ids[0]!, source: `admin:${randomUUID()}`, causedBy: 'admin:auditor', reason: 'teste', virtualTime: await worldVirtualTime(db.pool) });
    expect(d.outcome).toBe('demoted');
    await requestPromotion(db.pool, {
      subject_key: 'office:state.secretary.health',
      trigger_kind: 'office',
      region: 'los_santos',
      caused_by: 'seed:governo-2',
      virtual_time: await worldVirtualTime(db.pool),
    });
    expect(await processPromotion(db.pool, 'office:state.secretary.health')).toMatchObject({ outcome: 'repromoted', citizen_id: ids[0] });
    await ok(db.pool);
  });

  it('PRO-11: banco antigo com o id estável já tomado: a promoção não quebra; o promovido nasce com id aleatório', async () => {
    const db = await world('pro11');
    const subject = 'office:state.secretary.security';
    const taken = stableUuid(`promote|mvp|${subject}|req:seed:governo:${subject}|citizen`);
    // Um cidadão com esse id já existe (aqui, um individual criado por ajuste, com o evento que R3 exige).
    await withTransaction(db.pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: `adjust:${randomUUID()}`, type: 'adjustment', caused_by: 'admin:auditor', reason: 'cidadão de banco antigo', virtual_time: VT });
      await c.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier, traits)
         VALUES ($1, 'npc', 'Já', 'Existia', '1990-01-01', 'f', 'los_santos', 'individual', '{}'::jsonb)`,
        [taken],
      );
      const cell = await ensureCell(c, { region_code: 'los_santos', age_band: '35_44', sex: 'f', income_band: 'mid', work_status: 'employed' } as never);
      await moveCell(c, ev!, cell, -1);
      await moveCitizen(c, ev!, taken, 'los_santos', 1);
    });
    await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'office', region: 'los_santos', caused_by: 'seed:governo', virtual_time: VT });
    const out = await processPromotion(db.pool, subject);
    expect(out.outcome).toBe('promoted');
    const id = (out as { citizen_id: string }).citizen_id;
    expect(id).not.toBe(taken);
    expect(await citizen(db.pool, id)).toMatchObject({ population_tier: 'individual', status: 'alive' });
    expect(await citizen(db.pool, taken)).toMatchObject({ population_tier: 'individual' });
    await ok(db.pool);
  });

  it('PRO-08: pedido atrasado com virtual_time anterior, concorrente com os workers → um cidadão só', async () => {
    const db = await world('pro08');
    const subject = `witness:${randomUUID()}:2`;
    const vt = await worldVirtualTime(db.pool);
    await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'role', region: 'los_santos', caused_by: 'event:a', virtual_time: vt, idempotency_key: 'a' });
    await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'role', region: 'los_santos', caused_by: 'event:b', virtual_time: new Date(vt.getTime() - 3600_000), idempotency_key: 'b' });
    await requestPromotion(db.pool, { subject_key: subject, trigger_kind: 'witness', region: 'los_santos', caused_by: 'event:c', virtual_time: new Date(vt.getTime() - 7200_000), idempotency_key: 'c' });
    const late = () =>
      requestPromotion(db.pool, {
        subject_key: subject,
        trigger_kind: 'witness',
        region: 'los_santos',
        caused_by: 'event:late',
        virtual_time: new Date(vt.getTime() - 86_400_000),
        idempotency_key: 'late',
      });
    const outs = await Promise.all([processPromotion(db.pool, subject), late(), processPromotion(db.pool, subject), processPromotion(db.pool, subject)]);
    await processPromotion(db.pool, subject);
    const promoted = outs.filter((o) => (o as { outcome?: string }).outcome === 'promoted');
    expect(promoted).toHaveLength(1);
    const events = await db.pool.query(`SELECT idempotency_key FROM demographic_events WHERE idempotency_key LIKE $1`, [`promote:${subject}:%`]);
    expect(events.rowCount).toBe(1);
    const cids = await db.pool.query(`SELECT DISTINCT citizen_id FROM promotion_requests WHERE subject_key = $1 AND status = 'promoted'`, [subject]);
    expect(cids.rowCount).toBe(1);
    await ok(db.pool);
  });
});

// ---------------------------------------------------------------------------
// Rebaixamento (DEM)
// ---------------------------------------------------------------------------

async function generated(db: TestDatabase, maxHouseholds = 10) {
  await generateIndividuals(db.pool, { seed: 'dem', region: 'los_santos', virtualTime: VT, maxHouseholds });
  const { rows } = await db.pool.query<{ household_id: string; members: string[] }>(
    `SELECT m.household_id, array_agg(m.citizen_id::text ORDER BY m.citizen_id) AS members
       FROM household_members m JOIN households h ON h.id = m.household_id
      WHERE m.left_at IS NULL AND h.place_id IN (SELECT id FROM places WHERE code LIKE 'res:%')
      GROUP BY m.household_id ORDER BY count(*) DESC, m.household_id`,
  );
  return rows;
}

describe('rebaixamento (DEM)', () => {
  it('DEM-01: domicílio sem proteções → aggregated, célula atual +1, total igual, memórias intactas; nunca apaga', async () => {
    const db = await world('dem01');
    const [hh] = await generated(db);
    const x = hh!.members[0]!;
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, 'viu o pôr do sol', 'witnessed', 3, $2)`, [x, VT]);
    const r = await demote(db.pool, { householdId: hh!.household_id, source: 'tick:7', causedBy: 'tick:demographic:7', virtualTime: VT });
    expect(r).toMatchObject({ outcome: 'demoted', key: `demote:${hh!.household_id}:tick:7` });
    for (const m of hh!.members) {
      const c = await citizen(db.pool, m);
      expect(c.population_tier).toBe('aggregated');
      expect(c.aggregated_in_cohort).not.toBeNull();
    }
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM memories WHERE citizen_id = $1`, [x])).rows[0].n).toBe(1);
    expect((await db.pool.query(`SELECT 1 FROM household_members WHERE household_id = $1 AND left_at IS NULL`, [hh!.household_id])).rowCount).toBe(hh!.members.length);
    // Mesma chave de novo: nada.
    expect((await demote(db.pool, { householdId: hh!.household_id, source: 'tick:7', causedBy: 'tick:demographic:7', virtualTime: VT })).outcome).toBe('already');
    await expect(db.pool.query(`DELETE FROM citizens WHERE id = $1`, [x])).rejects.toThrow(/nunca é apagado/);
    await ok(db.pool);
  });

  it('DEM-01b: tick demographic rebaixa até 5 domicílios por região acima da meta + margem, sem derrubar o tick', async () => {
    const db = await world('dem01b');
    await generated(db, 40);
    const before = (await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE population_tier = 'individual' AND region = 'los_santos'`)).rows[0].n;
    await withTransaction(db.pool, (c) => demotionsTickHandler({ ratio: 0.02 })(tick(c, VT, 9n)));
    const evs = await db.pool.query(`SELECT idempotency_key, caused_by FROM demographic_events WHERE type = 'demotion'`);
    expect(evs.rowCount).toBeGreaterThan(0);
    expect(evs.rowCount).toBeLessThanOrEqual(5);
    for (const e of evs.rows) {
      expect(e.idempotency_key).toMatch(/^demote:[0-9a-f-]{36}:tick:9$/);
      expect(e.caused_by).toBe('tick:demographic:9');
    }
    const after = (await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE population_tier = 'individual' AND region = 'los_santos'`)).rows[0].n;
    expect(after).toBeLessThan(before);
    // Reexecutar o mesmo tick não rebaixa de novo os mesmos domicílios (chaves por tick).
    await withTransaction(db.pool, (c) => demotionsTickHandler({ ratio: 0.02, perDay: 0 })(tick(c, VT, 9n)));
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE type = 'demotion'`)).rowCount).toBe(evs.rowCount);
    await ok(db.pool);
  });

  it('DEM-02/03: contratado por jogador e tarefa em andamento travam o rebaixamento', async () => {
    const db = await world('dem02');
    const [hh] = await generated(db);
    const x = hh!.members[0]!;
    const player = (
      await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'J', 'DEM00001') RETURNING id`)
    ).rows[0]!.id;
    await db.pool.query(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, pay_period, valid_from, caused_by)
       VALUES ($1, $2, 'Motorista', 50000, 'weekly', $3, 'contract:x')`,
      [x, player, new Date(VT.getTime() - 86_400_000)],
    );
    const r = await demote(db.pool, { householdId: hh!.household_id, source: 'tick:1', causedBy: 'tick:demographic:1', virtualTime: VT });
    expect(r.outcome).toBe('locked');
    expect((r as { locks: Record<string, string[]> }).locks[x]).toContain('player_employment');
    const y = hh!.members.length > 1 ? hh!.members[1]! : x;
    await db.pool.query(`INSERT INTO tasks (type, assignee_citizen_id, status, caused_by) VALUES ('CHAT', $1, 'in_progress', 'test:dem03')`, [y]);
    const r2 = await demote(db.pool, { householdId: hh!.household_id, source: 'tick:2', causedBy: 'tick:demographic:2', virtualTime: VT });
    expect((r2 as { locks: Record<string, string[]> }).locks[y]).toContain('active_task');
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE type = 'demotion'`)).rowCount).toBe(0);
  });

  it('DEM-02b: saldo, memória importante, citação e trava manual também protegem', async () => {
    const db = await world('dem02b');
    const rows = await generated(db, 20);
    const singles = rows.filter((r) => r.members.length === 1).slice(0, 3);
    expect(singles.length).toBe(3);
    const [a, b, c] = singles.map((s) => s.members[0]!) as [string, string, string];
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, 'assalto', 'witnessed', 9, $2)`, [a, VT]);
    const bName = (await db.pool.query(`SELECT first_name || ' ' || last_name AS n FROM citizens WHERE id = $1`, [b])).rows[0].n;
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, $2, 'witnessed', 2, $3)`, [
      CARLOS,
      `encontrei ${bName} no mercado`,
      VT,
    ]);
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = 'personagem da história' WHERE id = $1`, [c]);
    const locks = await Promise.all(
      [a, b, c].map(async (id) => {
        const r = await demote(db.pool, { citizenId: id, source: 'tick:3', causedBy: 'tick:demographic:3', virtualTime: VT });
        return (r as { locks?: Record<string, string[]> }).locks?.[id];
      }),
    );
    expect(locks).toEqual([['important_memory'], ['cited_in_memory'], ['locked_reason']]);
  });

  it('DEM-04: rebaixar só o pai é recusado; o domicílio inteiro num evento passa', async () => {
    const db = await world('dem04');
    const [hh] = await generated(db);
    expect(hh!.members.length).toBeGreaterThan(1);
    const r = await demote(db.pool, { citizenId: hh!.members[0]!, source: 'admin:1', causedBy: 'admin:x', reason: 'r', virtualTime: VT });
    expect(r).toMatchObject({ outcome: 'locked', locks: { [hh!.members[0]!]: ['household_has_other_members'] } });
    const ok2 = await demote(db.pool, { householdId: hh!.household_id, source: 'admin:2', causedBy: 'admin:x', reason: 'r', virtualTime: VT });
    expect(ok2).toMatchObject({ outcome: 'demoted', citizens: hh!.members });
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE type = 'demotion'`)).rowCount).toBe(1);
    await ok(db.pool);
  });

  it('DEM-05: rebaixado aos 34; o aging leva a contagem para 35_44; a re-promoção sai de 35_44', async () => {
    const db = await world('dem05');
    const subject = `hire:${randomUUID()}`;
    await hire(db.pool, subject, { age_bands: ['25_34'] });
    const p = (await processPromotion(db.pool, subject)) as { citizen_id: string };
    await advanceDays(db.pool, 31);
    const vt = await worldVirtualTime(db.pool);
    // 34 anos agora; faz 35 daqui a 10 dias.
    const birth = new Date(Date.UTC(vt.getUTCFullYear() - 35, vt.getUTCMonth(), vt.getUTCDate() + 10)).toISOString().slice(0, 10);
    await db.pool.query(`UPDATE citizens SET birth_date = $2 WHERE id = $1`, [p.citizen_id, birth]);
    await demote(db.pool, { citizenId: p.citizen_id, source: 'tick:5', causedBy: 'tick:demographic:5', virtualTime: vt });
    const agg = await citizen(db.pool, p.citizen_id);
    const from = (await db.pool.query(`SELECT * FROM population_cohorts WHERE id = $1`, [agg.aggregated_in_cohort])).rows[0];
    expect(from.age_band).toBe('25_34');
    await advanceDays(db.pool, 20);
    const vt2 = await worldVirtualTime(db.pool);
    const to = await withTransaction(db.pool, async (c) => {
      const toId = await ensureCell(c, { ...from, age_band: '35_44' });
      const ev = await openEvent(c, { idempotency_key: 'aging:dem05', type: 'aging', caused_by: 'tick:demographic:99', virtual_time: vt2 });
      await moveCell(c, ev!, from.id, -1);
      await moveCell(c, ev!, toId, 1);
      return toId;
    });
    const req = await hire(db.pool, subject);
    expect(await processPromotion(db.pool, subject)).toMatchObject({ outcome: 'repromoted', citizen_id: p.citizen_id });
    const mv = await db.pool.query(
      `SELECT m.cohort_id FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id WHERE e.idempotency_key = $1 AND m.cohort_id IS NOT NULL`,
      [`promote:${subject}:${req.id}`],
    );
    expect(mv.rows).toEqual([{ cohort_id: to }]);
    await ok(db.pool);
  });

  it('DEM-06: promover de novo quem já é individual é recusado por R3', async () => {
    const db = await world('dem06');
    const cell = (await db.pool.query(`SELECT id FROM population_cohorts WHERE region_code = 'los_santos' AND size > 0 LIMIT 1`)).rows[0].id;
    await expect(
      withTransaction(db.pool, async (c) => {
        const ev = await openEvent(c, { idempotency_key: 'dup', type: 'promotion', caused_by: 'test:dup', virtual_time: VT });
        await moveCell(c, ev!, cell, -1);
        await moveCitizen(c, ev!, CARLOS, 'los_santos', 1);
      }),
    ).rejects.toThrow(/R3/);
  });

  it('DEM-07: rebaixamento e re-promoção concorrentes: um vence e R1–R3 valem', async () => {
    const db = await world('dem07');
    const subject = `hire:${randomUUID()}`;
    await hire(db.pool, subject);
    const x = ((await processPromotion(db.pool, subject)) as { citizen_id: string }).citizen_id;
    await advanceDays(db.pool, 31);
    const vt = await worldVirtualTime(db.pool);
    await demote(db.pool, { citizenId: x, source: 'tick:1', causedBy: 'tick:demographic:1', virtualTime: vt });
    await advanceDays(db.pool, 31);
    const vt2 = await worldVirtualTime(db.pool);
    const [, , d] = await Promise.all([
      hire(db.pool, subject).then(() => processPromotion(db.pool, subject)),
      processPromotion(db.pool, subject),
      demote(db.pool, { citizenId: x, source: 'tick:2', causedBy: 'tick:demographic:2', virtualTime: vt2 }),
    ]);
    expect(['nothing', 'locked', 'already']).toContain(d.outcome); // já agregado (nothing) ou travado pelo pedido aberto
    expect((await citizen(db.pool, x)).population_tier).toBe('individual');
    await ok(db.pool);
  });

  it('DEM-08: rebaixado e re-promovido não pode ser apagado; memórias e domicílio intactos', async () => {
    const db = await world('dem08');
    const [hh] = await generated(db);
    const x = hh!.members[0]!;
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, 'algo', 'witnessed', 2, $2)`, [x, VT]);
    await demote(db.pool, { householdId: hh!.household_id, source: 'tick:1', causedBy: 'tick:demographic:1', virtualTime: VT });
    await expect(db.pool.query(`DELETE FROM citizens WHERE id = $1`, [x])).rejects.toThrow(/nunca é apagado/);
    expect((await db.pool.query(`SELECT 1 FROM memories WHERE citizen_id = $1`, [x])).rowCount).toBe(1);
    expect((await db.pool.query(`SELECT 1 FROM household_members WHERE citizen_id = $1 AND left_at IS NULL`, [x])).rowCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Guarda de camada (observação 1 do #41)
// ---------------------------------------------------------------------------

describe('guarda de camada com tipo de evento', () => {
  it('individual → aggregated só com demotion/adjustment; aggregated → individual só com promotion/adjustment', async () => {
    const db = await world('guard');
    const [hh] = await generated(db);
    const x = hh!.members[0]!;
    const cell = await withTransaction(db.pool, (c) =>
      ensureCell(c, { region_code: 'los_santos', age_band: '25_34', sex: 'f', income_band: 'low', work_status: 'employed' }),
    );
    await expect(
      withTransaction(db.pool, async (c) => {
        const ev = await openEvent(c, { idempotency_key: 'g1', type: 'promotion', caused_by: 'test:g', virtual_time: VT });
        await moveCitizen(c, ev!, x, 'los_santos', -1);
        await moveCell(c, ev!, cell, 1);
        await c.query(`UPDATE citizens SET population_tier = 'aggregated', aggregated_in_cohort = $2 WHERE id = $1`, [x, cell]);
      }),
    ).rejects.toThrow(/só vira aggregated com evento demotion ou adjustment \(veio promotion\)/);
    await demote(db.pool, { householdId: hh!.household_id, source: 'tick:1', causedBy: 'tick:demographic:1', virtualTime: VT });
    const agg = await citizen(db.pool, x);
    await expect(
      withTransaction(db.pool, async (c) => {
        const ev = await openEvent(c, { idempotency_key: 'g2', type: 'demotion', caused_by: 'test:g', virtual_time: VT });
        await moveCell(c, ev!, agg.aggregated_in_cohort!, -1);
        await moveCitizen(c, ev!, x, 'los_santos', 1);
        await c.query(`UPDATE citizens SET population_tier = 'individual', aggregated_in_cohort = NULL WHERE id = $1`, [x]);
      }),
    ).rejects.toThrow(/só volta a individual com evento promotion ou adjustment \(veio demotion\)/);
  });
});

// ---------------------------------------------------------------------------
// NPC sem casa (observação 2 do #41) e rebaixado fora das camadas de atividade
// ---------------------------------------------------------------------------

describe('rotina e agente com NPC sem casa', () => {
  it('Carlos sem domicílio: leitor do agente, resolvedor de "casa" e rotina seguem sem erro', async () => {
    const db = await world('homeless');
    await db.pool.query(`UPDATE household_members SET left_at = greatest(now(), joined_at) WHERE citizen_id = $1`, [CARLOS]);
    const self = await new PgSelfStateReader(db.pool, CARLOS, () => ({ activity: 'livre', on_shift: false })).read(VT.toISOString());
    expect(self.display_name).toBe('Carlos');
    const resolved = await withTransaction(db.pool, (c) =>
      new IntentResolver({ positionMaxAgeS: 30 }).resolve(c, [{ kind: 'DRIVE_TO', destination: { kind: 'npc_place', which: 'home' } } as never], {
        npc_citizen_id: CARLOS,
        requester_citizen_id: CARLOS,
        requester_qbox_citizenid: null,
      }),
    );
    expect(resolved[0]).toMatchObject({ location: null });
    const stats = await withTransaction(db.pool, (c) =>
      runRoutineTick({ client: c, kind: 'medium', tickNo: 1n, virtualTime: VT, causedBy: 'tick:medium:1', enqueueCommand: () => undefined, log: logger }),
    );
    expect(stats.failed).toBe(0);
    expect(stats.considered).toBeGreaterThan(0);
  });

  it('npc promovido sem posição e sem casa não quebra a rotina; agregado sai da rotina', async () => {
    const db = await world('homeless2');
    const subject = `hire:${randomUUID()}`;
    await hire(db.pool, subject);
    const x = ((await processPromotion(db.pool, subject)) as { citizen_id: string }).citizen_id;
    await db.pool.query(`UPDATE citizens SET schedule = (SELECT schedule FROM citizens WHERE id = $2) WHERE id = $1`, [x, CARLOS]);
    const run = () =>
      withTransaction(db.pool, (c) =>
        runRoutineTick({ client: c, kind: 'medium', tickNo: 2n, virtualTime: VT, causedBy: 'tick:medium:2', enqueueCommand: () => undefined, log: logger }),
      );
    const s1 = await run();
    expect(s1.failed).toBe(0);
    // Carlos vira agregado (ajuste do admin) e deixa de ser considerado.
    await withTransaction(db.pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: 'agg:carlos', type: 'adjustment', caused_by: 'admin:x', reason: 'teste', virtual_time: VT });
      const cell = await ensureCell(c, { region_code: 'los_santos', age_band: '45_54', sex: 'm', income_band: 'mid', work_status: 'employed' });
      await moveCitizen(c, ev!, CARLOS, 'los_santos', -1);
      await moveCell(c, ev!, cell, 1);
      await c.query(`UPDATE citizens SET population_tier = 'aggregated', aggregated_in_cohort = $2 WHERE id = $1`, [CARLOS, cell]);
    });
    const s2 = await withTransaction(db.pool, (c) =>
      runRoutineTick({ client: c, kind: 'medium', tickNo: 3n, virtualTime: VT, causedBy: 'tick:medium:3', enqueueCommand: () => undefined, log: logger }),
    );
    expect(s2.considered).toBe(s1.considered - 1);
  });
});

// ---------------------------------------------------------------------------
// API admin (§10) e DEM-09
// ---------------------------------------------------------------------------

describe('API admin da população (§10)', () => {
  const ADMIN = 'token-do-admin-de-teste-com-mais-de-32-caracteres-pop';
  const auth = { authorization: `Bearer ${ADMIN}` };
  let app: FastifyInstance;
  let db: TestDatabase;

  async function boot(name: string) {
    db = await world(name);
    app = await buildApp({
      config: { LW_BRIDGE_TOKEN: 'token-da-ponte-de-teste-com-mais-de-32-caracteres', LW_ADMIN_TOKEN: ADMIN },
      pool: db.pool,
      logger,
      adminRateLimit: { windowMs: 60_000, maxRequests: 10_000, maxAuthFailures: 10_000 },
    });
    await app.ready();
  }

  afterAll(async () => {
    await app?.close();
  });

  it('summary, ajustes idempotentes e auditoria; DEM-09: rebaixamento por admin com request_id', async () => {
    await boot('popadmin');
    expect((await app.inject({ method: 'GET', url: '/v1/admin/population/summary' })).statusCode).toBe(401);
    const s = await app.inject({ method: 'GET', url: '/v1/admin/population/summary', headers: auth });
    expect(s.statusCode).toBe(200);
    expect(s.json().regions).toEqual([
      expect.objectContaining({ region: 'los_santos', total: 803, cohorts: 800, individuals: 3, aggregated: 0 }),
      expect.objectContaining({ region: 'sandy_shores', total: 197, cohorts: 197, individuals: 0 }),
    ]);
    expect(JSON.stringify(s.json())).not.toMatch(/Carlos|Ramos/);

    const rid = randomUUID();
    const move = { region: 'sandy_shores', age_band: '25_34', sex: 'f', income_band: 'low', work_status: 'employed', delta: 2 };
    const adj = (body: object) => app.inject({ method: 'POST', url: '/v1/admin/population/adjustments', headers: auth, payload: body });
    const a1 = await adj({ request_id: rid, operator: 'auditor', note: 'recenseamento', moves: [move] });
    expect(a1.statusCode).toBe(200);
    expect(a1.json()).toMatchObject({ changed: true, key: `adjust:admin:${rid}`, caused_by: 'admin:auditor' });
    expect((await adj({ request_id: rid, operator: 'auditor', note: 'recenseamento', moves: [move] })).json()).toMatchObject({ changed: false });
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 199 });
    expect((await adj({ request_id: randomUUID(), operator: 'auditor', note: 'x', moves: [{ ...move, delta: -100000 }] })).statusCode).toBe(400);
    expect((await adj({ request_id: randomUUID(), operator: 'auditor', note: 'x', moves: [{ ...move, delta: -5000 }] })).statusCode).toBe(409);
    expect((await adj({ request_id: randomUUID(), operator: 'auditor', note: 'x', moves: [{ ...move, age_band: '0_4' }] })).statusCode).toBe(400);
    const acts = await db.pool.query(`SELECT action, changed, target_id FROM admin_actions WHERE action = 'population.adjustment' ORDER BY id`);
    expect(acts.rows).toEqual([
      { action: 'population.adjustment', changed: true, target_id: null },
      { action: 'population.adjustment', changed: false, target_id: null },
    ]);
    await ok(db.pool);

    // DEM-09: cidadão promovido (sem domicílio), rebaixado por admin duas vezes com o mesmo request_id.
    const subject = `hire:${randomUUID()}`;
    await hire(db.pool, subject);
    const x = ((await processPromotion(db.pool, subject)) as { citizen_id: string }).citizen_id;
    const dem = (body: object) => app.inject({ method: 'POST', url: '/v1/admin/population/demotions', headers: auth, payload: body });
    const r1 = randomUUID();
    const locked = await dem({ request_id: r1, citizen_id: x, operator: 'auditor', note: 'excesso' });
    expect(locked.statusCode).toBe(409);
    expect(locked.json()).toMatchObject({ error: 'demotion_locked', locks: { [x]: ['recent_promotion'] } });
    await advanceDays(db.pool, 31);
    const d1 = await dem({ request_id: r1, citizen_id: x, operator: 'auditor', note: 'excesso' });
    expect(d1.statusCode).toBe(200);
    expect(d1.json()).toMatchObject({ changed: true, key: `demote:citizen:${x}:admin:${r1}` });
    expect((await dem({ request_id: r1, citizen_id: x, operator: 'auditor', note: 'excesso' })).json()).toMatchObject({ changed: false, outcome: 'already' });
    const ev = await db.pool.query(`SELECT caused_by, reason FROM demographic_events WHERE type = 'demotion'`);
    expect(ev.rows).toEqual([{ caused_by: 'admin:auditor', reason: 'excesso' }]);
    await hire(db.pool, subject);
    expect(await processPromotion(db.pool, subject)).toMatchObject({ outcome: 'repromoted', citizen_id: x });
    await advanceDays(db.pool, 31);
    const r2 = randomUUID();
    expect((await dem({ request_id: r2, citizen_id: x, operator: 'auditor', note: 'de novo' })).json()).toMatchObject({ changed: true });
    expect((await db.pool.query(`SELECT idempotency_key FROM demographic_events WHERE type = 'demotion' ORDER BY created_at`)).rows.map((r) => r.idempotency_key)).toEqual([
      `demote:citizen:${x}:admin:${r1}`,
      `demote:citizen:${x}:admin:${r2}`,
    ]);
    expect((await dem({ request_id: randomUUID(), household_id: randomUUID(), operator: 'auditor', note: 'x' })).statusCode).toBe(404);
    expect((await dem({ request_id: randomUUID(), operator: 'auditor', note: 'x' })).statusCode).toBe(400);
    const audit = await db.pool.query(`SELECT changed FROM admin_actions WHERE action = 'population.demotion' AND target_id = $1 ORDER BY id`, [x]);
    expect(audit.rows.map((r) => r.changed)).toEqual([false, true, false, true]);
    await ok(db.pool);
  });

  it('domicílio com jogador: 409 sem expor o id do jogador', async () => {
    await app.close();
    await boot('popadmin2');
    const player = (
      await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Joana', 'POP00001') RETURNING id`)
    ).rows[0]!.id;
    const hh = (await db.pool.query(`SELECT household_id FROM household_members WHERE citizen_id = $1`, [CARLOS])).rows[0].household_id;
    await db.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'relative')`, [hh, player]);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/population/demotions',
      headers: auth,
      payload: { request_id: randomUUID(), household_id: hh, operator: 'auditor', note: 'x' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().locks).toEqual({ household: ['player_in_household'] });
    expect(res.body).not.toContain(player);
    expect(res.body).not.toContain('Joana');
  });
});

// ---------------------------------------------------------------------------
// Revisão do #44
// ---------------------------------------------------------------------------

describe('revisão do #44', () => {
  it('família do slice nasce travada (slice_protagonist): admin e tick não a rebaixam', async () => {
    const db = await world('slice');
    const locks = await db.pool.query(`SELECT DISTINCT demotion_locked_reason FROM citizens WHERE id = ANY($1::uuid[])`, [
      Object.values(SEED_IDS.citizens),
    ]);
    expect(locks.rows).toEqual([{ demotion_locked_reason: 'slice_protagonist' }]);
    const hh = (await db.pool.query(`SELECT household_id FROM household_members WHERE citizen_id = $1`, [CARLOS])).rows[0].household_id;
    const r = await demote(db.pool, { householdId: hh, source: 'admin:x', causedBy: 'admin:x', reason: 'r', virtualTime: VT });
    expect(r.outcome).toBe('locked');
    expect((r as { locks: Record<string, string[]> }).locks[CARLOS]).toContain('locked_reason');
    // Tick com meta quase zero: candidatos sem memória primeiro, e os Ramos continuam individuais.
    await withTransaction(db.pool, (c) => demotionsTickHandler({ ratio: 0.0001, perDay: 50 })(tick(c, VT, 3n)));
    expect((await citizen(db.pool, CARLOS)).population_tier).toBe('individual');
    // Seed de novo num banco já semeado mantém a trava (e não sobrescreve outra).
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = 'outra' WHERE id = $1`, [SEED_IDS.citizens.lucas]);
    await seedCarlos(db.pool);
    expect((await db.pool.query(`SELECT demotion_locked_reason FROM citizens WHERE id = $1`, [SEED_IDS.citizens.lucas])).rows[0]).toEqual({
      demotion_locked_reason: 'outra',
    });
  });

  it('contrato vigente (empregado ou empregador) e conversa recente com jogador bloqueiam; conversa antiga não', async () => {
    const db = await world('protect44');
    const rows = await generated(db, 20);
    const singles = rows.filter((r) => r.members.length === 1).map((r) => r.members[0]!);
    expect(singles.length).toBeGreaterThanOrEqual(5);
    const [emp, boss, talk, old] = singles as [string, string, string, string];
    await db.pool.query(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, pay_period, valid_from, caused_by)
       VALUES ($1, $2, 'Ajudante', 40000, 'weekly', $3, 'contract:y')`,
      [emp, boss, new Date(VT.getTime() - 86_400_000)],
    );
    const player = (
      await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'P', 'PRT00001') RETURNING id`)
    ).rows[0]!.id;
    const inboundId = randomUUID();
    await db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'phone.message.inbound', $2::jsonb, now())`,
      [inboundId, JSON.stringify({ from_citizenid: 'PRT00001', from_number: '5551234', to_number: '5550000001', text: 'oi', has_embed: false })],
    );
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, 'pediu corrida', $2, 3, $3)`, [
      talk,
      `conversation:${inboundId}`,
      new Date(VT.getTime() - 5 * 86_400_000),
    ]);
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, 'pediu corrida', $2, 3, $3)`, [
      old,
      `told_by:${player}`,
      new Date(VT.getTime() - 45 * 86_400_000),
    ]);
    const lockOf = async (id: string) => {
      const r = await demote(db.pool, { citizenId: id, source: 'tick:44', causedBy: 'tick:demographic:44', virtualTime: VT });
      return r.outcome === 'locked' ? (r as { locks: Record<string, string[]> }).locks[id] : r.outcome;
    };
    expect(await lockOf(emp)).toEqual(['active_contract']);
    expect(await lockOf(boss)).toEqual(['active_contract']);
    expect(await lockOf(talk)).toEqual(['player_conversation']);
    const told = singles[4]!;
    await db.pool.query(`INSERT INTO memories (citizen_id, content, source, importance, virtual_time) VALUES ($1, 'fato', $2, 3, $3)`, [
      told,
      `told_by:${player}`,
      VT,
    ]);
    expect(await lockOf(told)).toEqual(['player_conversation']);
    expect(await lockOf(old)).toBe('demoted');
    await ok(db.pool);
  });

  it('cota diária com 12 pedidos não obrigatórios em paralelo: exatamente 10 promovidos', async () => {
    const db = await world('quota12');
    const subjects = Array.from({ length: 12 }, () => `story:${randomUUID()}`);
    for (const s of subjects) {
      await requestPromotion(db.pool, { subject_key: s, trigger_kind: 'story', region: 'los_santos', caused_by: `event:${randomUUID()}`, virtual_time: VT });
    }
    const outs = await Promise.all(subjects.map((s) => processPromotion(db.pool, s)));
    expect(outs.filter((o) => o.outcome === 'promoted')).toHaveLength(10);
    expect(outs.filter((o) => o.outcome === 'deferred')).toHaveLength(2);
    await ok(db.pool);
  });

  it('parâmetros LW_POP_* (configurePopulation) valem na hora da chamada', async () => {
    const db = await world('popcfg');
    configurePopulation({ promotionsPerDay: 1 });
    try {
      const outs = [];
      for (let i = 0; i < 2; i++) {
        const s = `story:${randomUUID()}`;
        await requestPromotion(db.pool, { subject_key: s, trigger_kind: 'story', region: 'los_santos', caused_by: `event:${randomUUID()}`, virtual_time: VT });
        outs.push((await processPromotion(db.pool, s)).outcome);
      }
      expect(outs).toEqual(['promoted', 'deferred']);
      // O gerador (e o seed) seguem LW_POP_INDIVIDUAL_RATIO.
      configurePopulation({ ratio: 0.05 });
      await generateIndividuals(db.pool, { seed: 'cfg', region: 'los_santos', virtualTime: VT });
      const n = (
        await db.pool.query(
          `SELECT count(*)::int AS n FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND region = 'los_santos'`,
        )
      ).rows[0].n;
      expect(n).toBe(Math.round(0.05 * 803));
    } finally {
      configurePopulation(POPULATION_ADR_DEFAULTS);
    }
    const popKeys = Object.fromEntries(Object.keys(configFields.shape).filter((k) => k.startsWith('LW_POP_')).map((k) => [k, true as const]));
    // 8 do F3-06 + 3 dos fluxos do F3-03 (LW_POP_SEED, LW_POP_RATES, LW_POP_PROTECT_SLICE)
    // + 1 da migração do F3-04 (LW_POP_MIGRATION_RATES).
    expect(Object.keys(popKeys)).toHaveLength(12);
    expect(configFields.pick(popKeys as never).parse({})).toEqual({
      LW_POP_INDIVIDUAL_RATIO: 0.1,
      LW_POP_RATIO_MARGIN: 0.2,
      LW_POP_PROMOTION_THRESHOLD: 50,
      LW_POP_PROMOTION_MANDATORY: 100,
      LW_POP_PROMOTION_WINDOW_DAYS: 14,
      LW_POP_PROMOTIONS_PER_DAY: 10,
      LW_POP_DEMOTIONS_PER_DAY: 5,
      LW_POP_DEMOTION_RECENT_DAYS: 30,
      LW_POP_SEED: 'mvp',
      LW_POP_RATES: {},
      LW_POP_MIGRATION_RATES: {},
      LW_POP_PROTECT_SLICE: true,
    });
  });
});
