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
import { loadConfig } from '../src/config.js';
import { startEngine } from '../src/runtime.js';
import {
  DEATH_REPROCESS_TICK_HANDLER,
  DEATH_REPROCESSED_EVENT,
  findDeathsPendingConsequences,
  getCurrentHousehold,
  markCitizenDead,
  reprocessDeathConsequences,
  reprocessDeathsInTick,
  reprocessPendingDeaths,
} from '../src/domain/citizens/index.js';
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
    // Hora virtual do óbito na saída (0030; revisão do #52): o mesmo relógio da vaga e da sucessão.
    const lv = await db.pool.query(`SELECT left_virtual_at FROM household_members WHERE citizen_id = $1`, [CARLOS]);
    expect(lv.rows).toEqual([{ left_virtual_at: at(1) }]);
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
    await db.pool.query(`UPDATE household_members SET left_at = NULL, left_virtual_at = NULL, left_reason = NULL, left_caused_by = NULL WHERE citizen_id = $1`, [CARLOS]);
    const fixed = await reprocessDeathConsequences(db.pool, { citizenId: CARLOS });
    expect(fixed.householdsLeft).toEqual([SEED_IDS.household]);
    expect(await membership(db.pool, CARLOS)).toEqual([
      { household_id: SEED_IDS.household, left: true, left_reason: 'death', left_caused_by: 'event:acidente' },
    ]);
    expect(await count()).toEqual(before);
    await expect(reprocessDeathConsequences(db.pool, { citizenId: MARTA })).rejects.toThrow(/não está morto/);
  });

  /** Óbito como era antes do #52: status dead e evento demográfico, sem nenhuma consequência. */
  async function oldDeath(pool: Pool, citizenId: string, cause: string, vt: Date): Promise<void> {
    await withTransaction(pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: `death:${citizenId}:1`, type: 'death', caused_by: cause, virtual_time: vt });
      await moveCitizen(c, ev!, citizenId, 'los_santos', -1);
      await c.query(`SELECT lw_set_cause('status_cause', $1)`, [cause]);
      await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [citizenId]);
    });
  }

  /** Tudo o que o reprocessamento pode criar ou mudar. */
  async function snapshot(pool: Pool) {
    const q = async (sql: string) => (await pool.query(sql)).rows;
    return {
      vacancies: await q(`SELECT id, vacated_occupation_id, caused_by FROM job_vacancies ORDER BY id`),
      successions: await q(`SELECT id, kind, deceased_citizen_id, occupation_id, employee_occupation_ids FROM business_successions ORDER BY id`),
      occupations: await q(`SELECT id, valid_to, ended_reason, ended_caused_by, available_for_hire FROM occupations ORDER BY id`),
      households: await q(`SELECT citizen_id, household_id, left_at, left_virtual_at, left_reason, left_caused_by FROM household_members ORDER BY citizen_id`),
      audit: await q(`SELECT id, payload, caused_by FROM world_events WHERE type = '${DEATH_REPROCESSED_EVENT}' ORDER BY id`),
      events: await q(`SELECT count(*)::int AS n FROM world_events`),
    };
  }

  it('boot: mortes anteriores ao #52 são reprocessadas com auditoria; rodar duas vezes não cria nada', async () => {
    const db = await world('death_boot');
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = NULL`);
    const player = await newPlayer(db.pool, 4);
    const contract = await hireCarlos(db.pool, player);
    const boss = await insertNpc(db.pool, { first_name: 'Patrão', last_name: 'Antigo', birth_date: '1970-01-01' });
    const helper = await insertNpc(db.pool, { first_name: 'Ajudante', last_name: 'Vivo', birth_date: '1995-01-01' });
    const helperOcc = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, pay_period, valid_from, caused_by)
         VALUES ($1, $2, 'Ajudante de oficina', 40000, 'weekly', $3, 'seed:teste') RETURNING id`,
        [helper, boss, at(-30)],
      )
    ).rows[0]!.id;
    // Antes do #52: Carlos e o patrão morreram sem consequência nenhuma.
    await oldDeath(db.pool, CARLOS, 'event:antigo', at(1));
    await oldDeath(db.pool, boss, 'event:infarto_antigo', at(1));
    // Já com o #52: a Marta morre com as consequências no mesmo COMMIT (nada pendente).
    await markCitizenDead(db.pool, { citizenId: MARTA, causedBy: 'event:novo', virtualTime: at(2) });
    expect((await findDeathsPendingConsequences(db.pool)).sort()).toEqual([CARLOS, boss].sort());

    // O boot acontece bem depois dos óbitos: as consequências levam a hora do óbito, não a do boot.
    await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [at(10)]);
    const first = await reprocessPendingDeaths(db.pool, { logger });
    expect(first).toMatchObject({ found: 2, failed: [] });
    expect(first.reprocessed.sort()).toEqual([CARLOS, boss].sort());
    // Carlos: contrato e negócio próprio encerrados com a causa do óbito, vaga, sucessão, domicílio.
    const occs = await db.pool.query(`SELECT ended_reason, ended_caused_by FROM occupations WHERE citizen_id = $1`, [CARLOS]);
    expect(occs.rows.length).toBeGreaterThan(1);
    for (const o of occs.rows) expect(o).toEqual({ ended_reason: 'death', ended_caused_by: 'event:antigo' });
    expect((await db.pool.query(`SELECT vacated_occupation_id FROM job_vacancies`)).rows).toEqual([{ vacated_occupation_id: contract }]);
    const succ = await db.pool.query(`SELECT kind, deceased_citizen_id, employee_occupation_ids FROM business_successions ORDER BY kind`);
    expect(succ.rows).toEqual([
      { kind: 'employer', deceased_citizen_id: boss, employee_occupation_ids: [helperOcc] },
      { kind: 'self_employment', deceased_citizen_id: CARLOS, employee_occupation_ids: [] },
    ]);
    expect(await membership(db.pool, CARLOS)).toEqual([
      { household_id: SEED_IDS.household, left: true, left_reason: 'death', left_caused_by: 'event:antigo' },
    ]);
    // Auditoria: um evento por morto reprocessado, sem nome, com a causa do passo.
    const audit = await db.pool.query<{ payload: Record<string, unknown>; caused_by: string }>(
      `SELECT payload, caused_by FROM world_events WHERE type = $1`,
      [DEATH_REPROCESSED_EVENT],
    );
    expect(audit.rows).toHaveLength(2);
    const carlosAudit = audit.rows.find((r) => r.payload.citizen_id === CARLOS)!;
    expect(carlosAudit.caused_by).toBe('boot:death_reprocess');
    expect(carlosAudit.payload).toMatchObject({
      contracts_ended: [contract],
      occupations_ended: [SEED_IDS.carlosOccupation],
      households_left: [SEED_IDS.household],
      vacancies_opened: [expect.any(String)],
      successions_opened: [expect.any(String)],
    });
    expect(JSON.stringify(audit.rows)).not.toMatch(/Carlos|Ramos|Patrão|Antigo/);
    // Hora: a do evento 'death' (at(1)), nas ocupações, na vaga, nas sucessões e na saída do domicílio.
    // Só a auditoria leva a hora do boot (at(10)).
    for (const r of (await db.pool.query(`SELECT valid_to FROM occupations WHERE citizen_id = $1`, [CARLOS])).rows) expect(r.valid_to).toEqual(at(1));
    expect((await db.pool.query(`SELECT virtual_time FROM job_vacancies`)).rows).toEqual([{ virtual_time: at(1) }]);
    expect((await db.pool.query(`SELECT virtual_time FROM business_successions`)).rows).toEqual([{ virtual_time: at(1) }, { virtual_time: at(1) }]);
    expect((await db.pool.query(`SELECT left_virtual_at FROM household_members WHERE citizen_id = $1`, [CARLOS])).rows).toEqual([
      { left_virtual_at: at(1) },
    ]);
    expect((await db.pool.query(`SELECT DISTINCT virtual_time FROM world_events WHERE type = $1`, [DEATH_REPROCESSED_EVENT])).rows).toEqual([
      { virtual_time: at(10) },
    ]);
    // O ajudante segue com a ocupação aberta até a herança.
    expect((await db.pool.query(`SELECT valid_to FROM occupations WHERE id = $1`, [helperOcc])).rows[0].valid_to).toBeNull();

    // Segunda execução (outro boot): nada pendente, nada criado nem mudado.
    const before = await snapshot(db.pool);
    const second = await reprocessPendingDeaths(db.pool, { logger });
    expect(second).toEqual({ found: 0, reprocessed: [], failed: [] });
    expect(await snapshot(db.pool)).toEqual(before);
    // Nem chamando o reprocessamento à força para cada morto.
    for (const id of [CARLOS, boss, MARTA]) await reprocessDeathConsequences(db.pool, { citizenId: id });
    expect(await snapshot(db.pool)).toEqual(before);
    await ok(db.pool);
  });

  it('teto por boot: o excedente segue no tick lento, com a causa do tick; depois nada mais', async () => {
    const db = await world('death_cap');
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = NULL`);
    await oldDeath(db.pool, CARLOS, 'event:antigo', at(1));
    await oldDeath(db.pool, LUCAS, 'event:antigo2', at(2));
    await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [at(5)]);
    const boot = await reprocessPendingDeaths(db.pool, { logger, maxPerBoot: 1 });
    expect(boot).toMatchObject({ found: 1, reprocessed: [CARLOS], failed: [], capped: true });
    expect(await findDeathsPendingConsequences(db.pool)).toEqual([LUCAS]);

    const tick = (n: bigint) =>
      withTransaction(db.pool, (client) =>
        reprocessDeathsInTick(
          { client, kind: 'slow', tickNo: n, virtualTime: at(6), causedBy: `tick:slow:${n}`, enqueueCommand: () => undefined, log: logger },
          20,
        ),
      );
    expect(await tick(1n)).toBe(1);
    expect(await findDeathsPendingConsequences(db.pool)).toEqual([]);
    const audit = await db.pool.query(`SELECT payload->>'citizen_id' AS id, caused_by, virtual_time FROM world_events WHERE type = $1 ORDER BY id`, [
      DEATH_REPROCESSED_EVENT,
    ]);
    expect(audit.rows.find((r) => r.id === LUCAS)).toEqual({ id: LUCAS, caused_by: 'tick:slow:1', virtual_time: at(6) });
    // Hora das consequências: a do óbito de cada um.
    expect((await db.pool.query(`SELECT left_virtual_at FROM household_members WHERE citizen_id = $1`, [LUCAS])).rows).toEqual([
      { left_virtual_at: at(2) },
    ]);
    const before = await snapshot(db.pool);
    expect(await tick(2n)).toBe(0);
    expect(await snapshot(db.pool)).toEqual(before);
    // Sem pendência, o boot não loga teto.
    expect(await reprocessPendingDeaths(db.pool, { logger, maxPerBoot: 1 })).toEqual({ found: 0, reprocessed: [], failed: [] });
  });

  it('startEngine roda o passo antes do agendador e registra o tick lento', async () => {
    const db = await world('death_engine');
    await db.pool.query(`UPDATE citizens SET demotion_locked_reason = NULL`);
    await oldDeath(db.pool, LUCAS, 'event:antigo', at(1));
    const engine = await startEngine(
      loadConfig({
        LW_DATABASE_URL: db.url,
        LW_REDIS_URL: 'redis://127.0.0.1:1/0',
        LW_BRIDGE_TOKEN: 'token-de-teste-com-mais-de-32-caracteres-0123456789',
      }),
      logger,
      { listen: false },
    );
    try {
      expect(engine.tickRegistry.handlersFor('slow').map((h) => h.name)).toContain(DEATH_REPROCESS_TICK_HANDLER);
      const audit = await db.pool.query(`SELECT payload->>'citizen_id' AS id, caused_by FROM world_events WHERE type = $1`, [DEATH_REPROCESSED_EVENT]);
      expect(audit.rows).toEqual([{ id: LUCAS, caused_by: 'boot:death_reprocess' }]);
      expect(await membership(db.pool, LUCAS)).toEqual([
        { household_id: SEED_IDS.household, left: true, left_reason: 'death', left_caused_by: 'event:antigo' },
      ]);
    } finally {
      await engine.stop();
    }
  });

  it('migração 0030: a saída por morte já gravada ganha a hora virtual do óbito; sem evento death e as outras ficam sem', async () => {
    const db = await createTestDatabase('death_mig30');
    dbs.push(db);
    const dir = await mkdtemp(join(tmpdir(), 'lw-mig30-'));
    try {
      for (const f of (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql') && n < '0030')) {
        await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
      }
      await runMigrations(db.pool, { dir });
      await seedCarlos(db.pool);
      await oldDeath(db.pool, LUCAS, 'event:antigo', VT);
      await db.pool.query(
        `UPDATE household_members SET left_at = now(), left_reason = 'death', left_caused_by = 'event:antigo' WHERE citizen_id = $1`,
        [LUCAS],
      );
      await db.pool.query(`UPDATE household_members SET left_at = now() WHERE citizen_id = $1`, [MARTA]); // saída sem motivo
      // Morto fora do livro demográfico (jogador, sem evento 'death'): a saída por morte fica sem hora virtual.
      const outside = (
        await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Fora', 'OUT0030') RETURNING id`)
      ).rows[0]!.id;
      const hh = (await db.pool.query<{ id: string }>(`INSERT INTO households (address, region) VALUES ('Rua Teste', 'los_santos') RETURNING id`)).rows[0]!.id;
      await db.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [hh, outside]);
      await withTransaction(db.pool, async (c) => {
        await c.query(`SELECT lw_set_cause('status_cause', 'event:sem_livro')`);
        await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [outside]);
      });
      await db.pool.query(
        `UPDATE household_members SET left_at = now(), left_reason = 'death', left_caused_by = 'event:sem_livro' WHERE citizen_id = $1`,
        [outside],
      );
      expect(await runMigrations(db.pool)).toMatchObject({ applied: expect.arrayContaining(['0030_saida_domicilio_tempo_virtual.sql']) });
      const rows = await db.pool.query(
        `SELECT citizen_id, left_virtual_at FROM household_members WHERE citizen_id = ANY($1::uuid[]) ORDER BY citizen_id`,
        [[LUCAS, MARTA, CARLOS]],
      );
      const by = Object.fromEntries(rows.rows.map((r) => [r.citizen_id, r.left_virtual_at]));
      expect(by[LUCAS]).toEqual(VT);
      expect(by[MARTA]).toBeNull();
      expect(by[CARLOS]).toBeNull();
      expect((await db.pool.query(`SELECT left_virtual_at FROM household_members WHERE citizen_id = $1`, [outside])).rows).toEqual([
        { left_virtual_at: null },
      ]);
      await expect(db.pool.query(`UPDATE household_members SET left_virtual_at = now() WHERE citizen_id = $1`, [CARLOS])).rejects.toThrow(/left_virtual_needs_left/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('migração 0032: a entrada no domicílio ganha a hora virtual do evento do livro gravado junto; sem evento fica sem', async () => {
    const db = await createTestDatabase('join_mig32');
    dbs.push(db);
    const dir = await mkdtemp(join(tmpdir(), 'lw-mig32-'));
    try {
      for (const f of (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql') && n < '0032')) {
        await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
      }
      await runMigrations(db.pool, { dir });
      // Seed num esquema sem a 0032: o vínculo é gravado sem joined_virtual_at, na mesma transação dos eventos seed:carlos.
      await seedCarlos(db.pool);
      const seedVt = (
        await db.pool.query<{ t: Date }>(`SELECT e.virtual_time AS t FROM demographic_events e WHERE e.idempotency_key = $1`, [`seed:carlos:${CARLOS}`])
      ).rows[0]!.t;
      // Vínculo gravado fora do livro (jogador, sem movimento): fica sem hora virtual de entrada.
      const outside = (
        await db.pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Fora', 'OUT0032') RETURNING id`)
      ).rows[0]!.id;
      const hh = (await db.pool.query<{ id: string }>(`INSERT INTO households (address, region) VALUES ('Rua Teste', 'los_santos') RETURNING id`)).rows[0]!.id;
      await db.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [hh, outside]);

      expect(await runMigrations(db.pool)).toMatchObject({ applied: expect.arrayContaining(['0032_entrada_domicilio_tempo_virtual.sql']) });
      const rows = await db.pool.query<{ citizen_id: string; joined_virtual_at: Date | null }>(
        `SELECT citizen_id, joined_virtual_at FROM household_members WHERE citizen_id = ANY($1::uuid[])`,
        [[CARLOS, MARTA, LUCAS, outside]],
      );
      const by = Object.fromEntries(rows.rows.map((r) => [r.citizen_id, r.joined_virtual_at]));
      expect(by[CARLOS]).toEqual(seedVt);
      expect(by[MARTA]).toEqual(seedVt);
      expect(by[LUCAS]).toEqual(seedVt);
      expect(by[outside]).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
  /** Deadlocks detectados no banco (pg_stat_database; a estatística sai com atraso de até ~1 s). */
  const deadlocks = async (pool: Pool) =>
    (await pool.query<{ n: string }>(`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)).rows[0]!.n;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('folha e óbito ao mesmo tempo, com atrasos variados: os dois terminam, sem deadlock, uma vaga só, nenhuma cobrança depois da morte', async () => {
    // Revisão do #52: conferir a folha também (não só o óbito) e variar o atraso entre as rodadas,
    // ora o óbito depois, ora a folha depois. O withTransaction repete 40P01 em silêncio, então o
    // contador de deadlocks do banco é conferido no fim.
    const rounds: Array<{ deathDelayMs: number; payrollDelayMs: number }> = [
      { deathDelayMs: 0, payrollDelayMs: 0 },
      { deathDelayMs: 1, payrollDelayMs: 0 },
      { deathDelayMs: 3, payrollDelayMs: 0 },
      { deathDelayMs: 6, payrollDelayMs: 0 },
      { deathDelayMs: 10, payrollDelayMs: 0 },
      { deathDelayMs: 0, payrollDelayMs: 1 },
      { deathDelayMs: 0, payrollDelayMs: 3 },
      { deathDelayMs: 0, payrollDelayMs: 6 },
    ];
    const watched: Array<{ pool: Pool; before: string }> = [];
    for (const [round, d] of rounds.entries()) {
      const db = await world(`death_payroll_${round}`);
      const player = await newPlayer(db.pool, 3);
      const occ = await hireCarlos(db.pool, player);
      watched.push({ pool: db.pool, before: await deadlocks(db.pool) });
      const [pr, dead] = await Promise.allSettled([
        sleep(d.payrollDelayMs).then(() => payroll(db.pool, 1n, at(2.01))),
        sleep(d.deathDelayMs).then(() => markCitizenDead(db.pool, { citizenId: CARLOS, causedBy: 'event:acidente', virtualTime: at(2) })),
      ]);
      const label = JSON.stringify({ round, ...d });
      expect(dead.status, label).toBe('fulfilled');
      expect(pr.status, `${label} ${pr.status === 'rejected' ? String(pr.reason) : ''}`).toBe('fulfilled');
      expect((await db.pool.query(`SELECT ended_reason FROM occupations WHERE id = $1`, [occ])).rows[0].ended_reason, label).toBe('death');
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM job_vacancies WHERE vacated_occupation_id = $1`, [occ])).rows[0].n, label).toBe(1);
      // A folha: todo período que ela criou foi cancelado pela morte (nada chegou à ponte), e
      // nenhuma cobrança ficou aberta no ledger.
      const periods = await db.pool.query(
        `SELECT p.status, mr.status AS mr_status FROM contract_pay_periods p JOIN money_requests mr ON mr.id = p.money_request_id
          WHERE p.occupation_id = $1`,
        [occ],
      );
      for (const p of periods.rows) expect(p, label).toEqual({ status: 'failed', mr_status: 'failed' });
      const pending = await db.pool.query(
        `SELECT count(*)::int AS n FROM bridge_commands WHERE type = 'money.charge_player' AND status = 'pending'`,
      );
      expect(pending.rows[0].n, label).toBe(0);
      // A folha seguinte não cobra nada do morto.
      const sent: string[] = [];
      await payroll(db.pool, 2n, at(6), sent);
      expect(sent.filter((t) => t === 'money.charge_player'), label).toEqual([]);
      await ok(db.pool);
    }
    await sleep(1500);
    for (const [round, w] of watched.entries()) expect(await deadlocks(w.pool), `rodada ${round}`).toBe(w.before);
  });
});
