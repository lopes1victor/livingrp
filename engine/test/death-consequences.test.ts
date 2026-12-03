// Consequências da morte de NPC, parte 1 (F3-03; pendência do #45): saída do domicílio, vaga de
// emprego, sucessão de negócio, reprocessamento idempotente e corrida com a folha do C5.
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { TickContext } from '../src/clock/scheduler.js';
import { DeferredCommands } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { getCurrentHousehold, markCitizenDead, reprocessDeathConsequences } from '../src/domain/citizens/index.js';
import { confirmJobOffer, createJobOffer, runPayrollTick } from '../src/domain/employment/index.js';
import { computeReconciliation, moveCitizen, openEvent, resolvePopulationRates, runDemographicFlows } from '../src/domain/population/index.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 180_000 });

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T12:00:00.000Z');
const DAY_S = 86_400;
const at = (days: number) => new Date(VT.getTime() + days * DAY_S * 1000);
const { carlos: CARLOS, marta: MARTA, lucas: LUCAS } = SEED_IDS.citizens;
const dbs: TestDatabase[] = [];

afterAll(async () => {
  for (const db of dbs) await db.drop();
}, 180_000);

async function world(name: string): Promise<TestDatabase> {
  const db = await createTestDatabase(name);
  dbs.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
  await seedCarlos(db.pool);
  return db;
}

async function newPlayer(pool: Pool, n: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, last_name, qbox_citizenid, phone_number) VALUES ('player', 'Joana', 'Silva', $1, $2) RETURNING id`,
    [`QBX0000${n}`, `415555000${n}`],
  );
  return rows[0]!.id;
}

/** Carlos contratado por um jogador (C5), com o contrato já vigente. */
async function hireCarlos(pool: Pool, player: string): Promise<string> {
  const { offer } = await createJobOffer(pool, {
    idempotency_key: `hire:${player}`,
    npc_citizen_id: CARLOS,
    employer_citizen_id: player,
    wage_cents: 30_000,
    pay_period: 'daily',
    ttl_minutes: 30,
    caused_by: 'decision:teste',
    virtual_time: VT,
  });
  const hired = await confirmJobOffer(
    pool,
    { offer_id: offer.id, employer_citizen_id: player, caused_by: 'event:hire', virtual_time: at(0.001) },
    { decideHire: () => ({ outcome: 'accept' }) },
  );
  if (hired.outcome !== 'hired') throw new Error(hired.outcome);
  return hired.contract.occupation_id;
}

function payroll(pool: Pool, tickNo: bigint, when: Date, sent: string[] = []) {
  return withTransaction(pool, async (client) => {
    const deferred = new DeferredCommands();
    const ctx: TickContext = {
      client,
      kind: 'slow',
      tickNo,
      virtualTime: when,
      causedBy: `tick:slow:${tickNo}`,
      enqueueCommand: (input) => {
        sent.push(input.type);
        deferred.add(input);
      },
      log: logger,
    };
    const r = await runPayrollTick(ctx);
    await deferred.flush(client);
    return r;
  });
}

async function membership(pool: Pool, citizenId: string) {
  return (
    await pool.query(`SELECT household_id, left_at IS NOT NULL AS left, left_reason, left_caused_by FROM household_members WHERE citizen_id = $1`, [
      citizenId,
    ])
  ).rows;
}

async function ok(pool: Pool) {
  const r = await computeReconciliation(pool);
  expect(r.ok, JSON.stringify({ r2: r.detail.r2, r3: r.detail.r3 })).toBe(true);
}

describe('saída do domicílio', () => {
  it('morte de membro da família: sai no mesmo COMMIT, some da composição e da regra de nascimento', async () => {
    const db = await world('death_family');
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = NULL`); // caminho comum (sem a trava do slice)
    await markCitizenDead(db.pool, { citizenId: CARLOS, causedBy: 'event:acidente', virtualTime: at(1) });
    expect(await membership(db.pool, CARLOS)).toEqual([
      { household_id: SEED_IDS.household, left: true, left_reason: 'death', left_caused_by: 'event:acidente' },
    ]);
    expect(await getCurrentHousehold(db.pool, CARLOS)).toBeNull();
    const home = await getCurrentHousehold(db.pool, MARTA);
    expect(home?.members.map((m) => m.citizen_id).sort()).toEqual([MARTA, LUCAS].sort());
    // Regra de nascimento: sem outro adulto no domicílio, a Marta (fértil) não gera nascimento.
    const rates = resolvePopulationRates({
      fertility: { '15_24': 50, '25_34': 50, '35_44': 50, '45_54': 50 },
      mortality: { '0_4': 0, '5_14': 0, '15_24': 0, '25_34': 0, '35_44': 0, '45_54': 0, '55_64': 0, '65_plus': 0 },
    });
    const tickNo = BigInt(Math.floor(at(2).getTime() / 1000 / DAY_S));
    const r = await withTransaction(db.pool, (client) =>
      runDemographicFlows(
        { client, tickNo, virtualTime: at(2), causedBy: `tick:demographic:${tickNo}`, log: logger },
        { seed: 's', rates, dtYears: 1, protectSlice: false },
      ),
    );
    expect(r.familyBirths).toBe(0);
    await ok(db.pool);
  });
});

describe('vaga de emprego e sucessão', () => {
  it('morte de empregado: contrato e ocupação encerrados, vaga aberta (sem nome) e sucessão do negócio próprio', async () => {
    const db = await world('death_vacancy');
    const player = await newPlayer(db.pool, 1);
    const occ = await hireCarlos(db.pool, player);
    const r = await markCitizenDead(db.pool, { citizenId: CARLOS, causedBy: 'event:acidente', virtualTime: at(1) });
    expect(r.changed).toBe(true);
    const vac = await db.pool.query(
      `SELECT idempotency_key, vacated_occupation_id, previous_citizen_id, title, salary_cents::int AS salary_cents, pay_period,
              employer_citizen_id, region, reason, status, caused_by, virtual_time
         FROM job_vacancies`,
    );
    expect(vac.rows).toEqual([
      {
        idempotency_key: `vacancy:death:${occ}`,
        vacated_occupation_id: occ,
        previous_citizen_id: CARLOS,
        title: expect.any(String),
        salary_cents: 30_000,
        pay_period: 'daily',
        employer_citizen_id: player,
        region: 'los_santos',
        reason: 'death',
        status: 'open',
        caused_by: 'event:acidente',
        virtual_time: at(1),
      },
    ]);
    expect(vac.rows[0].title).not.toMatch(/Carlos|Ramos/);
    const occs = await db.pool.query(`SELECT id, ended_reason, valid_to IS NOT NULL AS ended FROM occupations WHERE citizen_id = $1 ORDER BY id`, [CARLOS]);
    expect(occs.rows.every((o) => o.ended && o.ended_reason === 'death')).toBe(true);
    const succ = await db.pool.query(`SELECT idempotency_key, kind, occupation_id, status, caused_by FROM business_successions`);
    expect(succ.rows).toEqual([
      {
        idempotency_key: `succession:death:${CARLOS}:self_employment:${SEED_IDS.carlosOccupation}`,
        kind: 'self_employment',
        occupation_id: SEED_IDS.carlosOccupation,
        status: 'pending',
        caused_by: 'event:acidente',
      },
    ]);
    // Nada é preenchido automaticamente.
    expect((await db.pool.query(`SELECT 1 FROM occupations WHERE valid_to IS NULL AND title = $1`, [vac.rows[0].title])).rowCount).toBe(0);
    await ok(db.pool);
  });

  it('morte de empregador NPC: sucessão "employer" com as ocupações de quem trabalhava para ele, que seguem abertas', async () => {
    const db = await world('death_employer');
    const boss = await insertNpc(db.pool, { first_name: 'Patrão', last_name: 'Teste', birth_date: '1970-01-01' });
    const worker = await insertNpc(db.pool, { first_name: 'Ajudante', last_name: 'Teste', birth_date: '1995-01-01' });
    const workerOcc = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, pay_period, valid_from, caused_by)
         VALUES ($1, $2, 'Ajudante de oficina', 40000, 'weekly', $3, 'seed:teste') RETURNING id`,
        [worker, boss, at(-30)],
      )
    ).rows[0]!.id;
    await markCitizenDead(db.pool, { citizenId: boss, causedBy: 'event:infarto', virtualTime: at(1) });
    const succ = await db.pool.query(`SELECT idempotency_key, kind, employee_occupation_ids, status FROM business_successions`);
    expect(succ.rows).toEqual([
      { idempotency_key: `succession:death:${boss}:employer`, kind: 'employer', employee_occupation_ids: [workerOcc], status: 'pending' },
    ]);
    expect((await db.pool.query(`SELECT valid_to FROM occupations WHERE id = $1`, [workerOcc])).rows[0].valid_to).toBeNull();
    // Depois morre o ajudante: o posto dele (com o empregador morto) vira vaga.
    await markCitizenDead(db.pool, { citizenId: worker, causedBy: 'event:acidente', virtualTime: at(2) });
    const vac = await db.pool.query(`SELECT vacated_occupation_id, employer_citizen_id, title FROM job_vacancies`);
    expect(vac.rows).toEqual([{ vacated_occupation_id: workerOcc, employer_citizen_id: boss, title: 'Ajudante de oficina' }]);
  });
});

describe('reprocessamento', () => {
  it('reprocessar a morte não duplica vaga, sucessão nem saída; óbito antigo (vínculo aberto) é corrigido', async () => {
    const db = await world('death_reprocess');
    const player = await newPlayer(db.pool, 2);
    await hireCarlos(db.pool, player);
    await markCitizenDead(db.pool, { citizenId: CARLOS, causedBy: 'event:acidente', virtualTime: at(1) });
    const count = async () =>
      (
        await db.pool.query(
          `SELECT (SELECT count(*)::int FROM job_vacancies) AS v, (SELECT count(*)::int FROM business_successions) AS s,
                  (SELECT count(*)::int FROM household_members WHERE left_at IS NOT NULL) AS l`,
        )
      ).rows[0];
    const before = await count();
    const again = await reprocessDeathConsequences(db.pool, { citizenId: CARLOS });
    expect(again).toMatchObject({ contractsEnded: [], occupationsEnded: [], vacanciesOpened: [], successionsOpened: [], householdsLeft: [], chargesCancelled: 0 });
    expect(await count()).toEqual(before);
    // Simula um óbito anterior a esta mudança: o vínculo ficou aberto.
    await db.pool.query(`UPDATE household_members SET left_at = NULL, left_reason = NULL, left_caused_by = NULL WHERE citizen_id = $1`, [CARLOS]);
    const fixed = await reprocessDeathConsequences(db.pool, { citizenId: CARLOS });
    expect(fixed.householdsLeft).toEqual([SEED_IDS.household]);
    expect(await membership(db.pool, CARLOS)).toEqual([
      { household_id: SEED_IDS.household, left: true, left_reason: 'death', left_caused_by: 'event:acidente' },
    ]);
    expect(await count()).toEqual(before);
    await expect(reprocessDeathConsequences(db.pool, { citizenId: MARTA })).rejects.toThrow(/não está morto/);
  });

  it('migração 0024: quem já estava morto sai do domicílio com a causa do óbito', async () => {
    const db = await createTestDatabase('death_mig');
    dbs.push(db);
    const dir = await mkdtemp(join(tmpdir(), 'lw-mig24-'));
    try {
      for (const f of (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql') && n < '0024')) {
        await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
      }
      await runMigrations(db.pool, { dir });
      await seedCarlos(db.pool);
      await withTransaction(db.pool, async (c) => {
        const ev = await openEvent(c, { idempotency_key: `death:${LUCAS}:1`, type: 'death', caused_by: 'event:antigo', virtual_time: VT });
        await moveCitizen(c, ev!, LUCAS, 'los_santos', -1);
        await c.query(`SELECT lw_set_cause('status_cause', 'event:antigo')`);
        await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [LUCAS]);
      });
      expect(await runMigrations(db.pool)).toMatchObject({ applied: expect.arrayContaining(['0024_consequencias_da_morte.sql']) });
      expect(await membership(db.pool, LUCAS)).toEqual([
        { household_id: SEED_IDS.household, left: true, left_reason: 'death', left_caused_by: 'event:antigo' },
      ]);
      expect((await membership(db.pool, CARLOS))[0]).toMatchObject({ left: false, left_reason: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('corrida com a folha do C5', () => {
  it('folha e óbito ao mesmo tempo: sem deadlock, uma vaga só, nenhuma cobrança depois da morte', async () => {
    for (let round = 0; round < 6; round++) {
      const db = await world(`death_payroll_${round}`);
      const player = await newPlayer(db.pool, 3);
      const occ = await hireCarlos(db.pool, player);
      const [, dead] = await Promise.allSettled([
        payroll(db.pool, 1n, at(2.01)),
        markCitizenDead(db.pool, { citizenId: CARLOS, causedBy: 'event:acidente', virtualTime: at(2) }),
      ]);
      expect(dead.status).toBe('fulfilled');
      expect((await db.pool.query(`SELECT ended_reason FROM occupations WHERE id = $1`, [occ])).rows[0].ended_reason).toBe('death');
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM job_vacancies WHERE vacated_occupation_id = $1`, [occ])).rows[0].n).toBe(1);
      // Toda cobrança criada pela folha ou foi cancelada pela morte ou ficou para a ponte; nenhuma nova depois.
      const open = await db.pool.query(
        `SELECT p.status, mr.status AS mr_status FROM contract_pay_periods p JOIN money_requests mr ON mr.id = p.money_request_id
          WHERE p.occupation_id = $1`,
        [occ],
      );
      for (const p of open.rows) expect(['failed', 'requested']).toContain(p.status);
      expect(open.rows.filter((p) => p.status === 'requested')).toEqual([]); // nada foi entregue à ponte
      const sent: string[] = [];
      await payroll(db.pool, 2n, at(6), sent);
      expect(sent.filter((t) => t === 'money.charge_player')).toEqual([]);
      await ok(db.pool);
    }
  });
});
