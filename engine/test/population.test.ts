// População híbrida (ADR 0006; F3-01, F3-02, F3-05): testes MIG, COH, REC, GEN e TCK do §11.
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry, TickScheduler } from '../src/clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import {
  AGE_BANDS,
  computeReconciliation,
  ensureCell,
  generateIndividuals,
  migrateIndividuals,
  moveCell,
  moveCitizen,
  openEvent,
  populationTotals,
  pyramid,
  registerPopulation,
  runPendingReconciliations,
  seedPopulationMvp,
  worldVirtualTime,
  type AgeBand,
} from '../src/domain/population/index.js';
import { markCitizenDead } from '../src/domain/citizens/repository.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, createTestDatabaseFrom, type TestDatabase } from './helpers/db.js';

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T12:00:00.000Z');
const dbs: TestDatabase[] = [];

async function freshDb(name: string): Promise<TestDatabase> {
  const db = await createTestDatabase(name);
  dbs.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
  return db;
}

/** Mundo do MVP: Carlos e família + coortes até 1.000 + residências. */
async function mvpDb(name: string): Promise<TestDatabase> {
  // Clonado de um modelo montado uma vez por execução (ver createTestDatabaseFrom).
  const db = await createTestDatabaseFrom(name, {
    key: 'population_mvp',
    build: async (pool) => {
      await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
      await seedCarlos(pool);
      await seedPopulationMvp(pool);
    },
  });
  dbs.push(db);
  return db;
}

async function generateMvp(pool: Pool, seed = 's1', extra: { maxHouseholds?: number } = {}) {
  const out = [];
  for (const region of ['los_santos', 'sandy_shores']) out.push(await generateIndividuals(pool, { seed, region, virtualTime: VT, ...extra }));
  return out;
}

async function counts(pool: Pool) {
  const { rows } = await pool.query<{ region: string; individuals: string; cells: string }>(
    `SELECT r.code AS region,
            (SELECT count(*) FROM citizens c WHERE c.kind = 'npc' AND c.population_tier = 'individual' AND c.status IN ('alive','missing') AND c.region = r.code) AS individuals,
            coalesce((SELECT sum(size) FROM population_cohorts p WHERE p.region_code = r.code), 0) AS cells
       FROM regions r ORDER BY r.code`,
  );
  return Object.fromEntries(rows.map((r) => [r.region, { individuals: Number(r.individuals), cells: Number(r.cells) }]));
}

async function anyCell(pool: Pool, region: string, minSize = 1): Promise<{ id: string; age_band: AgeBand; sex: string; income_band: string; work_status: string }> {
  const { rows } = await pool.query(
    `SELECT id, age_band, sex, income_band, work_status FROM population_cohorts WHERE region_code = $1 AND size >= $2
      ORDER BY age_band, sex, income_band, work_status LIMIT 1`,
    [region, minSize],
  );
  return rows[0];
}

afterAll(async () => {
  for (const db of dbs) await db.drop();
});

// ---------------------------------------------------------------------------
// Migração (MIG)
// ---------------------------------------------------------------------------

describe('migração 0017 (MIG)', () => {
  async function legacyDb(name: string): Promise<{ db: TestDatabase; dir: string }> {
    const db = await createTestDatabase(name);
    dbs.push(db);
    const dir = await mkdtemp(join(tmpdir(), 'lw-mig17-'));
    for (const f of (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql') && n < '0017')) {
      await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    }
    await runMigrations(db.pool, { dir });
    // Retrato do seed do Carlos antes da 0017 (sem sex).
    for (const [id, first] of [
      [SEED_IDS.citizens.carlos, 'Carlos'],
      [SEED_IDS.citizens.marta, 'Marta'],
      [SEED_IDS.citizens.lucas, 'Lucas'],
    ] as const) {
      await db.pool.query(`INSERT INTO citizens (id, kind, first_name, last_name, region) VALUES ($1, 'npc', $2, 'Ramos', 'los_santos')`, [id, first]);
    }
    await db.pool.query(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', 'MIG00001')`);
    return { db, dir };
  }

  it('MIG-01: backfill do seed do Carlos (sexo, camada, eventos seed:backfill) e seed de novo não duplica', async () => {
    const { db, dir } = await legacyDb('mig01');
    try {
      const r = await runMigrations(db.pool);
      expect(r.applied).toContain('0017_populacao_hibrida.sql');
      const cit = await db.pool.query(`SELECT id, kind, sex, population_tier FROM citizens ORDER BY kind, id`);
      const byId = Object.fromEntries(cit.rows.map((c) => [c.id, c]));
      expect(byId[SEED_IDS.citizens.carlos]).toMatchObject({ sex: 'm', population_tier: 'individual' });
      expect(byId[SEED_IDS.citizens.marta]).toMatchObject({ sex: 'f', population_tier: 'individual' });
      expect(byId[SEED_IDS.citizens.lucas]).toMatchObject({ sex: 'm', population_tier: 'individual' });
      expect(cit.rows.find((c) => c.kind === 'player')).toMatchObject({ population_tier: null });
      const ev = await db.pool.query(`SELECT idempotency_key FROM demographic_events WHERE type = 'seed' ORDER BY 1`);
      expect(ev.rows.map((e) => e.idempotency_key)).toEqual(
        [SEED_IDS.citizens.carlos, SEED_IDS.citizens.marta, SEED_IDS.citizens.lucas].map((i) => `seed:backfill:${i}`).sort(),
      );
      expect(await populationTotals(db.pool)).toEqual({ los_santos: 3 });
      expect((await computeReconciliation(db.pool)).ok).toBe(true);
      const before = await db.pool.query(`SELECT (SELECT count(*) FROM citizens) c, (SELECT count(*) FROM demographic_events) e, (SELECT count(*) FROM demographic_moves) m`);
      await seedCarlos(db.pool);
      const after = await db.pool.query(`SELECT (SELECT count(*) FROM citizens) c, (SELECT count(*) FROM demographic_events) e, (SELECT count(*) FROM demographic_moves) m`);
      expect(after.rows[0]).toEqual(before.rows[0]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('MIG-02: npc sem sex faz a migração falhar com mensagem clara e nada da 0017 fica', async () => {
    const { db, dir } = await legacyDb('mig02');
    try {
      const { rows } = await db.pool.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name, last_name, region) VALUES ('npc', 'Extra', 'Sem Sexo', 'los_santos') RETURNING id`,
      );
      await expect(runMigrations(db.pool)).rejects.toThrow(new RegExp(`npc sem sex ou sem region: ${rows[0]!.id} \\(Extra Sem Sexo\\)`));
      const applied = await db.pool.query(`SELECT 1 FROM schema_migrations WHERE version = 17`);
      expect(applied.rowCount).toBe(0);
      const t = await db.pool.query(`SELECT to_regclass('public.regions') AS r`);
      expect(t.rows[0].r).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Coortes e livro (COH)
// ---------------------------------------------------------------------------

describe('coortes e livro (COH)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await mvpDb('coh');
  });

  it('COH-01: 997 nas células + Carlos e família = 1.000; R1–R3 valem', async () => {
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
    expect(await counts(db.pool)).toEqual({ los_santos: { individuals: 3, cells: 800 }, sandy_shores: { individuals: 0, cells: 197 } });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
    // seed de novo não duplica
    await seedPopulationMvp(db.pool);
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
  });

  it('COH-02: UPDATE de size sem evento é recusado na hora', async () => {
    const c = await anyCell(db.pool, 'los_santos');
    await expect(db.pool.query('UPDATE population_cohorts SET size = size + 1 WHERE id = $1', [c.id])).rejects.toThrow(/sem evento demográfico/);
  });

  it('COH-03: célula 0_4 empregada é recusada pela CHECK', async () => {
    await expect(
      db.pool.query(`INSERT INTO population_cohorts (region_code, age_band, sex, income_band, work_status) VALUES ('los_santos', '0_4', 'f', 'low', 'employed')`),
    ).rejects.toThrow(/population_cohorts_child_bands|population_cohorts_child_status/);
  });

  it('COH-04: evento promotion que soma +1 no estado é recusado no COMMIT', async () => {
    const c = await anyCell(db.pool, 'los_santos');
    await expect(
      withTransaction(db.pool, async (client) => {
        const ev = await openEvent(client, { idempotency_key: 'coh04', type: 'promotion', caused_by: 'test:coh04', virtual_time: VT });
        await moveCell(client, ev!, c.id, 1);
      }),
    ).rejects.toThrow(/não fecha/);
  });

  it('COH-05: livro só de inserção', async () => {
    await expect(db.pool.query(`UPDATE demographic_events SET reason = 'x'`)).rejects.toThrow(/só de inserção/);
    await expect(db.pool.query(`DELETE FROM demographic_moves`)).rejects.toThrow(/só de inserção/);
    await expect(db.pool.query(`TRUNCATE demographic_events CASCADE`)).rejects.toThrow(/só de inserção/);
  });

  it('COH-06: movimento num evento de outra transação é recusado', async () => {
    const c = await anyCell(db.pool, 'los_santos');
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM demographic_events ORDER BY created_at LIMIT 1`);
    await expect(
      db.pool.query('INSERT INTO demographic_moves (event_id, cohort_id, delta) VALUES ($1, $2, 1)', [rows[0]!.id, c.id]),
    ).rejects.toThrow(/de outra transação/);
  });

  it('COH-07: movimento com célula de Sandy Shores e region_code los_santos é recusado', async () => {
    const c = await anyCell(db.pool, 'sandy_shores');
    await expect(
      withTransaction(db.pool, async (client) => {
        const ev = await openEvent(client, { idempotency_key: 'coh07', type: 'adjustment', caused_by: 'admin:teste', reason: 'teste', virtual_time: VT });
        await client.query(`INSERT INTO demographic_moves (event_id, region_code, cohort_id, delta) VALUES ($1, 'los_santos', $2, 1)`, [ev, c.id]);
      }),
    ).rejects.toThrow(/region_code los_santos/);
  });

  it('COH-08: evento antigo na variável não libera size; evento novo sem movimento cai no R2 do COMMIT', async () => {
    const c = await anyCell(db.pool, 'los_santos');
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM demographic_events ORDER BY created_at LIMIT 1`);
    await expect(
      withTransaction(db.pool, async (client) => {
        await client.query(`SELECT set_config('lw.demographic_event', $1, true)`, [rows[0]!.id]);
        await client.query('UPDATE population_cohorts SET size = size + 1 WHERE id = $1', [c.id]);
      }),
    ).rejects.toThrow(/sem evento demográfico/);
    await expect(
      withTransaction(db.pool, async (client) => {
        await openEvent(client, { idempotency_key: 'coh08', type: 'adjustment', caused_by: 'admin:teste', reason: 'teste', virtual_time: VT });
        await client.query('UPDATE population_cohorts SET size = size + 1 WHERE id = $1', [c.id]);
      }),
    ).rejects.toThrow(/R2/);
  });

  it('COH-09: adjustment exige admin: e motivo; caused_by sem ":" é recusado', async () => {
    const ins = (type: string, cause: string, reason: string | null) =>
      db.pool.query(`INSERT INTO demographic_events (idempotency_key, type, caused_by, reason, virtual_time) VALUES (gen_random_uuid()::text, $1, $2, $3, now())`, [
        type,
        cause,
        reason,
      ]);
    await expect(ins('adjustment', 'seed:x', 'motivo')).rejects.toThrow(/demographic_events_adjustment_admin/);
    await expect(ins('adjustment', 'admin:x', null)).rejects.toThrow(/demographic_events_adjustment_admin/);
    await expect(ins('birth', 'foo', null)).rejects.toThrow(/check constraint/);
  });
});

// ---------------------------------------------------------------------------
// Reconciliação (REC)
// ---------------------------------------------------------------------------

describe('reconciliação (REC)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await mvpDb('rec');
    await generateMvp(db.pool);
  });

  it('REC-01: gerador até 10% → 1.000 = 100 individuais + 900 em coortes, por região e no estado', async () => {
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
    expect(await counts(db.pool)).toEqual({ los_santos: { individuals: 80, cells: 723 }, sandy_shores: { individuals: 20, cells: 177 } });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('REC-09: jogador não conta em nada e tem camada NULL', async () => {
    const { rows } = await db.pool.query<{ id: string; population_tier: string | null }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid, region) VALUES ('player', 'J', 'REC00009', 'los_santos') RETURNING id, population_tier`,
    );
    expect(rows[0]!.population_tier).toBeNull();
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('REC-02: morte sem evento é recusada; com evento death (−1) passa e o total cai 1', async () => {
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND region = 'los_santos' AND id::text NOT LIKE '10000000%' ORDER BY id LIMIT 1`,
    );
    const x = rows[0]!.id;
    await expect(
      withTransaction(db.pool, async (c) => {
        await c.query(`SELECT lw_set_cause('status_cause', 'event:rec02')`);
        await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [x]);
      }),
    ).rejects.toThrow(/sem evento demográfico/);
    await withTransaction(db.pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: `death:${x}`, type: 'death', caused_by: 'event:rec02', virtual_time: VT });
      await moveCitizen(c, ev!, x, 'los_santos', -1);
      await c.query(`SELECT lw_set_cause('status_cause', 'event:rec02')`);
      await c.query(`UPDATE citizens SET status = 'dead' WHERE id = $1`, [x]);
    });
    expect((await populationTotals(db.pool)).los_santos).toBe(802);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('REC-03: internal_migration de 3 de Sandy Shores para Los Santos mantém o total do estado', async () => {
    const sandy = await anyCell(db.pool, 'sandy_shores', 3);
    const before = await populationTotals(db.pool);
    await withTransaction(db.pool, async (c) => {
      const ls = await ensureCell(c, { ...sandy, region_code: 'los_santos' } as never);
      const ev = await openEvent(c, { idempotency_key: 'rec03', type: 'internal_migration', caused_by: 'test:rec03', virtual_time: VT });
      await moveCell(c, ev!, sandy.id, -3);
      await moveCell(c, ev!, ls, 3);
    });
    const after = await populationTotals(db.pool);
    expect(after.sandy_shores).toBe(before.sandy_shores! - 3);
    expect(after.los_santos).toBe(before.los_santos! + 3);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('REC-04: adjustment +2 por admin com motivo: job ok e lista o ajuste', async () => {
    const c = await anyCell(db.pool, 'los_santos');
    await withTransaction(db.pool, async (client) => {
      const ev = await openEvent(client, { idempotency_key: 'rec04', type: 'adjustment', caused_by: 'admin:auditor', reason: 'recenseamento', virtual_time: VT });
      await moveCell(client, ev!, c.id, 2);
    });
    const r = await computeReconciliation(db.pool);
    expect(r.ok).toBe(true);
    expect(r.detail.adjustments).toEqual([expect.objectContaining({ caused_by: 'admin:auditor', reason: 'recenseamento', total: 2 })]);
  });

  it('REC-07: Carlos migra de Los Santos para Sandy Shores (−1/+1 e region) e mantém família', async () => {
    const before = await populationTotals(db.pool);
    await withTransaction(db.pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: 'rec07', type: 'internal_migration', caused_by: 'test:rec07', virtual_time: VT });
      await moveCitizen(c, ev!, SEED_IDS.citizens.carlos, 'los_santos', -1);
      await moveCitizen(c, ev!, SEED_IDS.citizens.carlos, 'sandy_shores', 1);
      await c.query(`UPDATE citizens SET region = 'sandy_shores' WHERE id = $1`, [SEED_IDS.citizens.carlos]);
    });
    const after = await populationTotals(db.pool);
    expect(after.los_santos).toBe(before.los_santos! - 1);
    expect(after.sandy_shores).toBe(before.sandy_shores! + 1);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
    const fam = await db.pool.query(`SELECT count(*)::int AS n FROM household_members WHERE citizen_id = $1 AND left_at IS NULL`, [SEED_IDS.citizens.carlos]);
    expect(fam.rows[0].n).toBe(1);
  });

  it('REC-08: só mudar a região (com evento, sem movimentos) é recusado por R3', async () => {
    await expect(
      withTransaction(db.pool, async (c) => {
        await openEvent(c, { idempotency_key: 'rec08', type: 'internal_migration', caused_by: 'test:rec08', virtual_time: VT });
        await c.query(`UPDATE citizens SET region = 'los_santos' WHERE id = $1`, [SEED_IDS.citizens.carlos]);
      }),
    ).rejects.toThrow(/R3/);
  });

  it('REC-10: região nova com só o +1 (sem o −1 na antiga) é recusado por R3 na região antiga', async () => {
    await expect(
      withTransaction(db.pool, async (c) => {
        const ev = await openEvent(c, { idempotency_key: 'rec10', type: 'adjustment', caused_by: 'admin:x', reason: 'teste', virtual_time: VT });
        await moveCitizen(c, ev!, SEED_IDS.citizens.carlos, 'los_santos', 1);
        await c.query(`UPDATE citizens SET region = 'los_santos' WHERE id = $1`, [SEED_IDS.citizens.carlos]);
      }),
    ).rejects.toThrow(/R3\): cidadão .* na região sandy_shores/);
  });

  it('REC-05 (propriedade): sequência aleatória de eventos válidos mantém R1–R3 após cada COMMIT', async () => {
    let x = 12345;
    const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const cells = (await db.pool.query<{ id: string; region_code: string; age_band: string; sex: string; income_band: string; work_status: string }>(
      `SELECT id, region_code, age_band, sex, income_band, work_status FROM population_cohorts ORDER BY region_code, age_band, sex, income_band, work_status`,
    )).rows;
    for (let i = 0; i < 60; i++) {
      const kind = Math.floor(rnd() * 4);
      await withTransaction(db.pool, async (c) => {
        const cell = cells[Math.floor(rnd() * cells.length)]!;
        const size = (await c.query<{ size: number }>('SELECT size FROM population_cohorts WHERE id = $1 FOR UPDATE', [cell.id])).rows[0]!.size;
        if (kind === 0) {
          const ev = await openEvent(c, { idempotency_key: `prop:${i}`, type: 'birth', caused_by: 'test:prop', virtual_time: VT });
          await moveCell(c, ev!, cell.id, 1);
        } else if (kind === 1 && size > 0) {
          const ev = await openEvent(c, { idempotency_key: `prop:${i}`, type: 'death', caused_by: 'test:prop', virtual_time: VT });
          await moveCell(c, ev!, cell.id, -1);
        } else if (kind === 2 && size > 0) {
          const other = cell.region_code === 'los_santos' ? 'sandy_shores' : 'los_santos';
          const dest = await ensureCell(c, { ...cell, region_code: other } as never);
          const ev = await openEvent(c, { idempotency_key: `prop:${i}`, type: 'internal_migration', caused_by: 'test:prop', virtual_time: VT });
          await moveCell(c, ev!, cell.id, -1);
          await moveCell(c, ev!, dest, 1);
        } else {
          const ind = (await c.query<{ id: string; region: string }>(
            `SELECT id, region FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND status = 'alive' ORDER BY id OFFSET $1 LIMIT 1 FOR UPDATE`,
            [Math.floor(rnd() * 50)],
          )).rows[0];
          if (!ind) return;
          const other = ind.region === 'los_santos' ? 'sandy_shores' : 'los_santos';
          const ev = await openEvent(c, { idempotency_key: `prop:${i}`, type: 'internal_migration', caused_by: 'test:prop', virtual_time: VT });
          await moveCitizen(c, ev!, ind.id, ind.region, -1);
          await moveCitizen(c, ev!, ind.id, other, 1);
          await c.query('UPDATE citizens SET region = $2 WHERE id = $1', [ind.id, other]);
        }
      });
      expect((await computeReconciliation(db.pool)).ok, `passo ${i}`).toBe(true);
    }
  });

  it('REC-06: divergência injetada por superusuário: job registra ok=false e alerta, sem corrigir', async () => {
    const c = await anyCell(db.pool, 'los_santos');
    const client = await db.pool.connect();
    try {
      await client.query(`SET session_replication_role = replica`); // desliga os triggers (só superusuário)
      await client.query('UPDATE population_cohorts SET size = size + 7 WHERE id = $1', [c.id]);
      await client.query(`SET session_replication_role = origin`);
    } finally {
      client.release();
    }
    await db.pool.query(`INSERT INTO population_reconciliations (requested_by, virtual_time) VALUES ('admin:rec06', now())`);
    expect(await runPendingReconciliations(db.pool, logger)).toBe(1);
    const r = await db.pool.query(`SELECT status, ok, detail FROM population_reconciliations WHERE requested_by = 'admin:rec06'`);
    expect(r.rows[0]).toMatchObject({ status: 'done', ok: false });
    expect(r.rows[0].detail.r2).toEqual([expect.objectContaining({ cohort_id: c.id })]);
    const a = await db.pool.query(`SELECT severity FROM system_alerts WHERE kind = 'population.reconciliation_failed' AND caused_by = 'admin:rec06'`);
    expect(a.rows).toEqual([{ severity: 'critical' }]);
    // sem correção: a divergência continua
    expect((await computeReconciliation(db.pool)).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Gerador (GEN)
// ---------------------------------------------------------------------------

const AGE_LO: Record<AgeBand, number> = { '0_4': 0, '5_14': 5, '15_24': 15, '25_34': 25, '35_44': 35, '45_54': 45, '55_64': 55, '65_plus': 65 };
const AGE_HI: Record<AgeBand, number> = { '0_4': 4, '5_14': 14, '15_24': 24, '25_34': 34, '35_44': 44, '45_54': 54, '55_64': 64, '65_plus': 120 };
const ageAt = (birth: string) => {
  const b = new Date(`${birth}T00:00:00Z`);
  let a = VT.getUTCFullYear() - b.getUTCFullYear();
  if (VT.getUTCMonth() < b.getUTCMonth() || (VT.getUTCMonth() === b.getUTCMonth() && VT.getUTCDate() < b.getUTCDate())) a--;
  return a;
};

async function generatedPeople(pool: Pool) {
  const { rows } = await pool.query<{ first_name: string; last_name: string; birth_date: string; sex: string; region: string }>(
    `SELECT first_name, last_name, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, sex, region FROM citizens
      WHERE kind = 'npc' AND position_caused_by LIKE 'gen:%' ORDER BY region, last_name, first_name, birth_date, sex`,
  );
  return rows;
}

describe('gerador (GEN)', () => {
  it('GEN-01/02: 97 promovidos com casa, região, sexo e idade da célula de origem; rodar de novo não cria ninguém', async () => {
    const db = await mvpDb('gen01');
    const reports = await generateMvp(db.pool);
    expect(reports.reduce((a, r) => a + r.citizens, 0)).toBe(97);
    expect(reports.every((r) => r.stopped === 'target_reached')).toBe(true);
    // Pares (célula −1, cidadão +1) na ordem dos movimentos de cada evento gen:.
    const moves = await db.pool.query<{ event_id: string; cohort_id: string | null; citizen_id: string | null }>(
      `SELECT m.event_id, m.cohort_id, m.citizen_id FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
        WHERE e.idempotency_key LIKE 'gen:%' ORDER BY m.id`,
    );
    for (let i = 0; i < moves.rows.length; i += 2) {
      const cell = (await db.pool.query(`SELECT * FROM population_cohorts WHERE id = $1`, [moves.rows[i]!.cohort_id])).rows[0];
      const cit = (await db.pool.query(
        `SELECT c.sex, c.region, to_char(c.birth_date, 'YYYY-MM-DD') AS birth_date, h.place_id
           FROM citizens c JOIN household_members m ON m.citizen_id = c.id AND m.left_at IS NULL JOIN households h ON h.id = m.household_id
          WHERE c.id = $1`,
        [moves.rows[i + 1]!.citizen_id],
      )).rows[0];
      expect(cit.sex).toBe(cell.sex);
      expect(cit.region).toBe(cell.region_code);
      expect(cit.place_id).not.toBeNull();
      const age = ageAt(cit.birth_date);
      expect(age).toBeGreaterThanOrEqual(AGE_LO[cell.age_band as AgeBand]);
      expect(age).toBeLessThanOrEqual(AGE_HI[cell.age_band as AgeBand]);
    }
    const again = await generateMvp(db.pool);
    expect(again.reduce((a, r) => a + r.citizens, 0)).toBe(0);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('GEN-03 e GEN-07: mesma semente em dois bancos → mesmos domicílios; 3 × 10 domicílios = 1 × 30', async () => {
    const a = await mvpDb('gen03a');
    const b = await mvpDb('gen03b');
    for (let i = 0; i < 3; i++) await generateIndividuals(a.pool, { seed: 's7', region: 'los_santos', virtualTime: VT, maxHouseholds: 10 });
    await generateIndividuals(b.pool, { seed: 's7', region: 'los_santos', virtualTime: VT, maxHouseholds: 30 });
    const pa = await generatedPeople(a.pool);
    expect(pa.length).toBeGreaterThan(30);
    expect(await generatedPeople(b.pool)).toEqual(pa);
  });

  it('GEN-04: 10.000 em coortes, gerar 1.000: distribuição por faixa difere < 5 p.p.', async () => {
    const db = await freshDb('gen04');
    await seedPopulationMvp(db.pool, { cells: { los_santos: 10_000 }, residences: { los_santos: 700 }, key: 'gen04' });
    const before = (await db.pool.query<{ age_band: AgeBand; n: string }>(`SELECT age_band, sum(size) AS n FROM population_cohorts GROUP BY age_band`)).rows;
    const r = await generateIndividuals(db.pool, { seed: 'g4', region: 'los_santos', virtualTime: VT });
    expect(r).toMatchObject({ citizens: 1000, stopped: 'target_reached' });
    const gen = (await db.pool.query<{ age_band: AgeBand; n: string }>(
      `SELECT c.age_band, count(*) AS n FROM demographic_moves m JOIN population_cohorts c ON c.id = m.cohort_id
         JOIN demographic_events e ON e.id = m.event_id WHERE e.idempotency_key LIKE 'gen:g4:%' GROUP BY c.age_band`,
    )).rows;
    const share = (rows: Array<{ age_band: AgeBand; n: string }>, band: AgeBand) => {
      const total = rows.reduce((a, x) => a + Number(x.n), 0);
      return Number(rows.find((x) => x.age_band === band)?.n ?? 0) / total;
    };
    for (const band of AGE_BANDS) {
      expect(Math.abs(share(before, band) - share(gen, band)), band).toBeLessThan(0.05);
    }
  }, 300_000);

  it('GEN-05: sem casa livre, nada é gravado (nem o evento)', async () => {
    const db = await freshDb('gen05');
    await seedPopulationMvp(db.pool, { cells: { sandy_shores: 300 }, residences: {}, key: 'gen05' });
    const r = await generateIndividuals(db.pool, { seed: 'g5', region: 'sandy_shores', virtualTime: VT });
    expect(r).toMatchObject({ households: 0, citizens: 0, stopped: 'no_free_residence' });
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE idempotency_key LIKE 'gen:%'`)).rowCount).toBe(0);
    expect((await db.pool.query(`SELECT 1 FROM citizens WHERE kind = 'npc'`)).rowCount).toBe(0);
  });

  it('GEN-06: só células adultas vazias: nada gravado e motivo no relatório', async () => {
    const db = await freshDb('gen06');
    await seedPopulationMvp(db.pool, { cells: {}, residences: { los_santos: 5 }, key: 'gen06' });
    await withTransaction(db.pool, async (c) => {
      const kid = await ensureCell(c, { region_code: 'los_santos', age_band: '5_14', sex: 'f', income_band: 'none', work_status: 'student' });
      const ev = await openEvent(c, { idempotency_key: 'seed:gen06:kids', type: 'seed', caused_by: 'seed:gen06', virtual_time: VT });
      await moveCell(c, ev!, kid, 50);
    });
    const r = await generateIndividuals(db.pool, { seed: 'g6', region: 'los_santos', virtualTime: VT });
    expect(r).toMatchObject({ households: 0, citizens: 0, stopped: 'no_cohort_member' });
    expect(r.detail).toMatch(/sem pessoa na coorte/);
    expect((await db.pool.query(`SELECT 1 FROM demographic_events WHERE idempotency_key LIKE 'gen:%'`)).rowCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Tick demographic (TCK)
// ---------------------------------------------------------------------------

describe('tick demographic (TCK)', () => {
  it('TCK-01/02: o tick enfileira a reconciliação uma vez por tick; divergência vira alerta sem travar o tick seguinte', async () => {
    const db = await mvpDb('tck');
    let t = 0;
    const clock = await VirtualClock.resume(db.pool, { scale: 86_400, realNow: () => t });
    const registry = new TickRegistry();
    registerPopulation(registry);
    const scheduler = new TickScheduler({
      pool: db.pool,
      clock,
      registry,
      logger,
      intervals: { fast: 86_400, medium: 86_400, slow: 86_400, demographic: 86_400 },
    });
    const first = (await scheduler.runDue()).find((r) => r.kind === 'demographic')!;
    // Reexecução do mesmo tick (retry): não duplica.
    await withTransaction(db.pool, (c) =>
      c.query(`INSERT INTO population_reconciliations (requested_by, virtual_time) VALUES ($1, now()) ON CONFLICT DO NOTHING`, [
        `tick:demographic:${first.tickNo}`,
      ]),
    );
    const pend = await db.pool.query(`SELECT requested_by FROM population_reconciliations`);
    expect(pend.rows).toEqual([{ requested_by: `tick:demographic:${first.tickNo}` }]);
    await runPendingReconciliations(db.pool, logger);
    expect((await db.pool.query(`SELECT ok FROM population_reconciliations`)).rows).toEqual([{ ok: true }]);

    // Divergência injetada; tick N+1 termina; o job registra ok=false e alerta; o N+2 roda.
    const c = await anyCell(db.pool, 'los_santos');
    const cl: PoolClient = await db.pool.connect();
    try {
      await cl.query(`SET session_replication_role = replica`);
      await cl.query('UPDATE population_cohorts SET size = size + 1 WHERE id = $1', [c.id]);
      await cl.query(`SET session_replication_role = origin`);
    } finally {
      cl.release();
    }
    t += 1000;
    const ran = (await scheduler.runDue()).filter((r) => r.kind === 'demographic');
    expect(ran).toHaveLength(1);
    const wt = await db.pool.query(`SELECT last_tick_no FROM world_ticks WHERE kind = 'demographic'`);
    expect(BigInt(wt.rows[0].last_tick_no)).toBe(first.tickNo + 1n);
    await runPendingReconciliations(db.pool, logger);
    const last = await db.pool.query(`SELECT ok FROM population_reconciliations WHERE requested_by = $1`, [`tick:demographic:${first.tickNo + 1n}`]);
    expect(last.rows).toEqual([{ ok: false }]);
    expect((await db.pool.query(`SELECT 1 FROM system_alerts WHERE kind = 'population.reconciliation_failed'`)).rowCount).toBe(1);
    t += 1000;
    expect((await scheduler.runDue()).filter((r) => r.kind === 'demographic')).toHaveLength(1);
    expect(await worldVirtualTime(db.pool)).toBeInstanceOf(Date);
  });
});

it('pirâmide do MVP soma exatamente o total pedido por região', () => {
  expect(pyramid('los_santos', 800).reduce((a, c) => a + c.size, 0)).toBe(800);
  expect(pyramid('sandy_shores', 197).reduce((a, c) => a + c.size, 0)).toBe(197);
});

// ---------------------------------------------------------------------------
// Revisão do #41
// ---------------------------------------------------------------------------

describe('revisão do #41', () => {
  it('GEN-08: 3 geradores em paralelo na mesma região → uma família por casa e R1–R3 ok', async () => {
    const db = await mvpDb('gen08');
    const reports = await Promise.all(
      ['a', 'b', 'a'].map((seed) => generateIndividuals(db.pool, { seed, region: 'los_santos', virtualTime: VT, maxHouseholds: 15 })),
    );
    expect(reports.reduce((a, r) => a + r.households, 0)).toBeGreaterThan(15);
    const dup = await db.pool.query(
      `SELECT h.place_id, count(DISTINCT h.id)::int AS n FROM households h
         JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL
        WHERE h.place_id IS NOT NULL GROUP BY h.place_id HAVING count(DISTINCT h.id) > 1`,
    );
    expect(dup.rows).toEqual([]);
    const keys = await db.pool.query(
      `SELECT idempotency_key FROM demographic_events WHERE idempotency_key LIKE 'gen:%' GROUP BY 1 HAVING count(*) > 1`,
    );
    expect(keys.rows).toEqual([]);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('morte por episódio: morre, volta por imigração e morre de novo', async () => {
    const db = await mvpDb('death2');
    const marta = SEED_IDS.citizens.marta;
    await markCitizenDead(db.pool, { citizenId: marta, causedBy: 'event:morte1' });
    await withTransaction(db.pool, async (c) => {
      const ev = await openEvent(c, { idempotency_key: `imm:${marta}`, type: 'immigration', caused_by: 'admin:teste', reason: 'volta', virtual_time: VT });
      await moveCitizen(c, ev!, marta, 'los_santos', 1);
      await c.query(`SELECT lw_set_cause('status_cause', 'admin:teste')`);
      await c.query(`UPDATE citizens SET status = 'alive' WHERE id = $1`, [marta]);
    });
    await markCitizenDead(db.pool, { citizenId: marta, causedBy: 'event:morte2' });
    const keys = await db.pool.query(`SELECT idempotency_key FROM demographic_events WHERE type = 'death' ORDER BY 1`);
    expect(keys.rows.map((r) => r.idempotency_key)).toEqual([`death:${marta}:1`, `death:${marta}:2`]);
    expect((await populationTotals(db.pool)).los_santos).toBe(802);
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('npc agregado só entra com evento demotion/adjustment desta transação', async () => {
    const db = await mvpDb('agg');
    const cell = await anyCell(db.pool, 'los_santos');
    const insert = (c: Pick<PoolClient, 'query'>) =>
      c.query(
        `INSERT INTO citizens (kind, first_name, sex, region, population_tier, aggregated_in_cohort) VALUES ('npc', 'Nome', $2, 'los_santos', 'aggregated', $1)`,
        [cell.id, cell.sex],
      );
    await expect(insert(db.pool)).rejects.toThrow(/agregado .* só entra com evento demotion ou adjustment/);
    await expect(
      withTransaction(db.pool, async (c) => {
        await openEvent(c, { idempotency_key: 'agg:birth', type: 'birth', caused_by: 'test:agg', virtual_time: VT });
        await insert(c);
      }),
    ).rejects.toThrow(/veio birth/);
    await withTransaction(db.pool, async (c) => {
      await openEvent(c, { idempotency_key: 'agg:adj', type: 'adjustment', caused_by: 'admin:teste', reason: 'nome', virtual_time: VT });
      await insert(c);
    });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('migração de região: família inteira leva o domicílio; um membro sozinho sai do domicílio', async () => {
    const db = await mvpDb('hhmig');
    const fam = [SEED_IDS.citizens.carlos, SEED_IDS.citizens.marta, SEED_IDS.citizens.lucas];
    const hhOf = async (id: string) =>
      (await db.pool.query(
        `SELECT h.id, h.region, p.region AS place_region FROM household_members m JOIN households h ON h.id = m.household_id
           LEFT JOIN places p ON p.id = h.place_id WHERE m.citizen_id = $1 AND m.left_at IS NULL`,
        [id],
      )).rows[0];
    const before = await hhOf(fam[0]!);
    // Só o Lucas vai para Sandy Shores: sai do domicílio, os pais ficam.
    const r1 = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: [fam[2]!], toRegion: 'sandy_shores', idempotencyKey: 'mig:lucas', causedBy: 'test:mig', virtualTime: VT }),
    );
    expect(r1).toMatchObject({ householdsMoved: [], membersLeft: [fam[2]] });
    expect(await hhOf(fam[2]!)).toBeUndefined();
    expect(await hhOf(fam[0]!)).toMatchObject({ id: before.id, region: 'los_santos' });
    // Carlos e Marta (o domicílio inteiro agora) vão juntos: o domicílio vai junto, com casa em SS.
    const r2 = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: [fam[0]!, fam[1]!], toRegion: 'sandy_shores', idempotencyKey: 'mig:pais', causedBy: 'test:mig', virtualTime: VT }),
    );
    expect(r2.householdsMoved).toEqual([before.id]);
    expect(await hhOf(fam[1]!)).toMatchObject({ id: before.id, region: 'sandy_shores', place_region: 'sandy_shores' });
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 800, sandy_shores: 200 });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
    // Idempotente pela chave.
    const again = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: [fam[2]!], toRegion: 'los_santos', idempotencyKey: 'mig:lucas', causedBy: 'test:mig', virtualTime: VT }),
    );
    expect(again.eventId).toBeNull();
  });

  it('seed do MVP fecha em 1.000 a partir dos vivos (Lucas morto antes do seed)', async () => {
    const db = await freshDb('seedlive');
    await seedCarlos(db.pool);
    await markCitizenDead(db.pool, { citizenId: SEED_IDS.citizens.lucas, causedBy: 'event:antes_do_seed' });
    await seedPopulationMvp(db.pool);
    expect(await populationTotals(db.pool)).toEqual({ los_santos: 803, sandy_shores: 197 });
    await seedPopulationMvp(db.pool);
    await generateMvp(db.pool);
    expect(await counts(db.pool)).toEqual({ los_santos: { individuals: 80, cells: 723 }, sandy_shores: { individuals: 20, cells: 177 } });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });
});
