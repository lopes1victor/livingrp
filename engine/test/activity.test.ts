// Testes ACT do ADR 0007 (camadas de atividade A/B/C, F3-07). Relógio virtual controlado pelo
// teste, handlers de tick chamados numa transação que imita a do tick, worker chamado à mão.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ActivityService,
  ActivityWorker,
  desiredLayer,
  loadActivityConfig,
  nextScheduleChange,
  planDueEventId,
  withLocalTimeouts,
  type ActivityConfig,
  type Planner,
  type PlanProposal,
} from '../src/activity/index.js';
import type { TickContext, TickKind } from '../src/clock/scheduler.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { withTransaction, type PoolClient } from '../src/db.js';
import { moveCitizen } from '../src/domain/citizens/repository.js';
import { PgAiBudget, type PgAiBudgetOptions } from '../src/domain/ai/PgAiBudget.js';
import {
  demote as demotePopulation,
  processPromotion,
  requestPromotion,
  seedPopulationMvp,
  worldVirtualTime,
} from '../src/domain/population/index.js';
import { ensureCell, moveCell, moveCitizen as moveCitizenLedger, openEvent } from '../src/domain/population/ledger.js';
import { runRoutineArrivals, runRoutineTick } from '../src/domain/routine/handler.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { replayEvents } from '../src/events/replay.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// Cada teste monta um mundo (migração + seed); sob carga do Postgres compartilhado, 30 s não bastam.
vi.setConfig({ testTimeout: 180_000 });

const logger = pino({ level: 'silent' });
const VT0 = new Date('2026-03-02T08:00:00.000Z'); // segunda-feira
const MIN = 60_000;
const CARLOS = SEED_IDS.citizens.carlos;
const MARTA = SEED_IDS.citizens.marta;
const LUCAS = SEED_IDS.citizens.lucas;

interface World {
  db: TestDatabase;
  clock: { t: Date; now(): Date };
  cfg: ActivityConfig;
  svc: ActivityService;
  ticks: TickRegistry;
  events: EventHandlerRegistry;
  worker: ActivityWorker;
}

const worlds: TestDatabase[] = [];
afterEach(async () => {
  for (const db of worlds.splice(0)) await db.drop();
});

async function makeWorld(over: Partial<ActivityConfig> = {}, extra: { budget?: PgAiBudget; llmPlanner?: Planner } = {}): Promise<World> {
  const db = await createTestDatabase('act');
  worlds.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
  await seedCarlos(db.pool);
  const clock = { t: VT0, now() { return this.t; } };
  const cfg: ActivityConfig = {
    ...loadActivityConfig({}),
    instanceId: 'inst-1',
    bEnabled: true,
    workers: { A: 50, B: 10, C: 50 },
    ...over,
  };
  const svc = new ActivityService({ pool: db.pool, clock, cfg, logger, ...extra });
  const ticks = new TickRegistry();
  const events = new EventHandlerRegistry();
  svc.register(ticks, events);
  return { db, clock, cfg, svc, ticks, events, worker: svc.worker };
}

/** Roda os handlers de um tick numa transação, como o TickScheduler. */
async function tick(w: World, kind: TickKind, n: number, vt: Date, extra?: (ctx: TickContext) => Promise<void>): Promise<void> {
  await withTransaction(w.db.pool, async (client) => {
    const ctx: TickContext = {
      client,
      kind,
      tickNo: BigInt(n),
      virtualTime: vt,
      causedBy: `tick:${kind}:${n}`,
      enqueueCommand: () => {
        throw new Error('tick das camadas não enfileira comando');
      },
      log: logger,
    };
    for (const h of w.ticks.handlersFor(kind)) await h.fn(ctx);
    if (extra) await extra(ctx);
  });
}

async function count(w: World, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await w.db.pool.query<{ n: string }>(sql, params);
  return Number(rows[0]!.n);
}

async function layerOf(w: World, id: string) {
  const { rows } = await w.db.pool.query('SELECT layer, layer_caused_by, next_a_at, next_b_at FROM citizen_activity WHERE citizen_id = $1', [id]);
  return rows[0] ?? null;
}

/** Carimbo de hora virtual dos eventos = relógio do teste. */
const fakeStamp = (w: World) => ({ peek: async () => w.clock.t, stamp: async () => w.clock.t });

const ev = (type: string, payload: object) => ({ id: randomUUID(), type, occurred_at: new Date().toISOString(), payload });

async function message(w: World, toNumber: string): Promise<string> {
  const e = ev('phone.message.inbound', { from_citizenid: 'QBXACT1', from_number: '4155550001', to_number: toNumber, text: 'oi' });
  const r = await ingestEvents({ pool: w.db.pool, registry: w.events, logger, clock: fakeStamp(w) }, [e]);
  expect(r.accepted).toEqual([e.id]);
  return e.id;
}

async function entityState(w: World, citizenId: string, state: 'materialized' | 'dematerialized'): Promise<string> {
  const e = ev('npc.entity.state', { citizen_id: citizenId, task_id: randomUUID(), state, coords: { x: 0, y: 0, z: 0 }, heading: 0 });
  await ingestEvents({ pool: w.db.pool, registry: w.events, logger, clock: fakeStamp(w) }, [e]);
  return e.id;
}

/** NPCs novos (individualizados), com evento demográfico de imigração e o movimento do livro. */
async function createNpcs(w: World, n: number, opts: { phonePrefix?: string } = {}): Promise<string[]> {
  return withTransaction(w.db.pool, async (c) => {
    const evId = await openEvent(c, { idempotency_key: `act:imm:${randomUUID()}`, type: 'immigration', caused_by: 'test:act', virtual_time: VT0 });
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const phone = opts.phonePrefix ? `${opts.phonePrefix}${String(i).padStart(4, '0')}` : null;
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name, last_name, sex, region, phone_number)
         VALUES ('npc', 'Npc', $1, 'm', 'los_santos', $2) RETURNING id`,
        [`N${i}`, phone],
      );
      await moveCitizenLedger(c, evId!, rows[0]!.id, 'los_santos', 1);
      ids.push(rows[0]!.id);
    }
    return ids;
  });
}

const CELL = { region_code: 'los_santos', age_band: '35_44', sex: 'm', income_band: 'mid', work_status: 'employed' } as const;

async function demote(w: World, id: string): Promise<string> {
  return withTransaction(w.db.pool, async (c) => {
    const evId = (await openEvent(c, { idempotency_key: `act:dem:${randomUUID()}`, type: 'demotion', caused_by: 'test:act', virtual_time: VT0 }))!;
    const cell = await ensureCell(c, CELL);
    await c.query(`UPDATE citizens SET population_tier = 'aggregated', aggregated_in_cohort = $2 WHERE id = $1`, [id, cell]);
    await moveCitizenLedger(c, evId, id, 'los_santos', -1);
    await moveCell(c, evId, cell, 1);
    return evId;
  });
}

async function promote(w: World, id: string): Promise<string> {
  return withTransaction(w.db.pool, async (c) => {
    const evId = (await openEvent(c, { idempotency_key: `act:pro:${randomUUID()}`, type: 'promotion', caused_by: 'test:act', virtual_time: VT0 }))!;
    const cell = await ensureCell(c, CELL);
    await c.query(`UPDATE citizens SET population_tier = 'individual', aggregated_in_cohort = NULL WHERE id = $1`, [id]);
    await moveCitizenLedger(c, evId, id, 'los_santos', 1);
    await moveCell(c, evId, cell, -1);
    return evId;
  });
}

/** Cria jobs relevance pendentes (atalho para os testes de camada). */
async function relevanceJob(w: World, id: string, key: string = randomUUID()): Promise<void> {
  await w.db.pool.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'relevance', $3, 'test:act')
     ON CONFLICT DO NOTHING`,
    [`r:${id}:test:${key}`, id, w.clock.t],
  );
}

// ===========================================================================
// Linhas, migração, formato (ACT-28, ACT-42, ACT-27, ACT-29)
// ===========================================================================

describe('linhas de camada: só NPC individualizado (ACT-28, ACT-42)', () => {
  it('seed: NPCs em A; jogador sem linha e recusado; NPC novo ganha linha; backfill da migração', async () => {
    const w = await makeWorld();
    for (const id of [CARLOS, MARTA, LUCAS]) expect(await layerOf(w, id)).toMatchObject({ layer: 'A' });
    const player = await w.db.pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'J', 'QBXACT9') RETURNING id`,
    );
    expect(await layerOf(w, player.rows[0]!.id)).toBeNull();
    await expect(
      w.db.pool.query(`INSERT INTO citizen_activity (citizen_id, layer, layer_caused_by, layer_since) VALUES ($1, 'A', 'admin:ana', now())`, [
        player.rows[0]!.id,
      ]),
    ).rejects.toThrow(/não é NPC individualizado/);
    const [novo] = await createNpcs(w, 1);
    expect(await layerOf(w, novo!)).toMatchObject({ layer: 'A', next_a_at: VT0 });

    // Backfill: refaz a 0022 sobre o banco com o seed (NPCs já existentes).
    await w.db.pool.query(`
      DROP TRIGGER citizens_activity_sync ON citizens;
      DROP TRIGGER citizens_activity_position_changed ON citizens;
      DROP TRIGGER tasks_activity_movement_ended ON tasks;
      DROP FUNCTION lw_activity_position_changed(), lw_activity_movement_task_ended();
      DROP INDEX world_events_phone_to_number_idx; -- o índice de posição da 0022 é o da 0029 (o nome da 0022 é o da 0009)
      DROP TABLE activity_jobs, citizen_activity_log, citizen_activity;
      DROP FUNCTION lw_citizens_activity_sync(), lw_activity_add(uuid, text), lw_activity_remove(uuid, text),
                    lw_activity_population_cause(uuid), lw_activity_now(), lw_citizen_activity_npc_only(), lw_activity_cause_ok(text);
      ALTER TABLE agent_decisions DROP CONSTRAINT agent_decisions_channel_values, DROP COLUMN channel;
      DELETE FROM schema_migrations WHERE version = 22;
    `);
    expect((await runMigrations(w.db.pool)).applied).toEqual(['0022_camadas_atividade.sql']);
    for (const id of [CARLOS, MARTA, LUCAS]) {
      expect(await layerOf(w, id)).toMatchObject({ layer: 'A', layer_caused_by: 'migration:0022_camadas_atividade', next_a_at: VT0 });
    }
    expect(await layerOf(w, player.rows[0]!.id)).toBeNull();
    // O primeiro tick médio enfileira layer_a para o Carlos.
    await tick(w, 'medium', 1, VT0);
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND kind = 'layer_a'`, [CARLOS])).toBe(1);
  });

  it('ACT-42: CHECK de causa nas três tabelas e to_layer válido', async () => {
    const w = await makeWorld();
    const bad = ['tick', 'Event:x', 'event: x', ''];
    for (const c of bad) {
      await expect(w.db.pool.query('UPDATE citizen_activity SET layer_caused_by = $2 WHERE citizen_id = $1', [CARLOS, c])).rejects.toThrow(/check/i);
      await expect(
        w.db.pool.query(
          `INSERT INTO citizen_activity_log (citizen_id, to_layer, relevance, caused_by, virtual_time) VALUES ($1, 'A', 0, $2, now())`,
          [CARLOS, c],
        ),
      ).rejects.toThrow(/check/i);
      await expect(
        w.db.pool.query(
          `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', now(), $3)`,
          [randomUUID(), CARLOS, c],
        ),
      ).rejects.toThrow(/check/i);
    }
    for (const c of ['tick:medium:12', 'job:42', 'admin:ana']) {
      await w.db.pool.query('UPDATE citizen_activity SET layer_caused_by = $2 WHERE citizen_id = $1', [CARLOS, c]);
    }
    await expect(
      w.db.pool.query(
        `INSERT INTO citizen_activity_log (citizen_id, to_layer, relevance, caused_by, virtual_time) VALUES ($1, 'D', 0, 'admin:ana', now())`,
        [CARLOS],
      ),
    ).rejects.toThrow(/check/i);
  });

  it('ACT-27/ACT-29: rebaixado perde a linha e os pendentes; re-promovido volta em A com a mesma identidade', async () => {
    const w = await makeWorld();
    const memBefore = await count(w, 'SELECT count(*) AS n FROM memories WHERE citizen_id = $1', [CARLOS]);
    await message(w, SEED_PHONES.carlos); // → C
    w.clock.t = new Date(VT0.getTime() + 30 * MIN);
    await relevanceJob(w, CARLOS);
    await w.worker.drain(); // → B (sem sinais, desmaterializado)
    w.clock.t = new Date(VT0.getTime() + 100 * MIN);
    await relevanceJob(w, CARLOS);
    await w.worker.drain(); // → A
    expect((await layerOf(w, CARLOS))!.layer).toBe('A');

    await tick(w, 'medium', 1, w.clock.t); // pendente layer_a do Carlos
    const demEv = await demote(w, CARLOS);
    expect(await layerOf(w, CARLOS)).toBeNull();
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND status = 'pending'`, [CARLOS])).toBe(0);
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND status = 'skipped'`, [CARLOS])).toBeGreaterThan(0);
    await tick(w, 'medium', 2, w.clock.t);
    await tick(w, 'fast', 2, w.clock.t);
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND status = 'pending'`, [CARLOS])).toBe(0);

    await promote(w, CARLOS);
    expect((await layerOf(w, CARLOS))!.layer).toBe('A');
    const log = await w.db.pool.query<{ from_layer: string | null; to_layer: string; caused_by: string }>(
      'SELECT from_layer, to_layer, caused_by FROM citizen_activity_log WHERE citizen_id = $1 ORDER BY id',
      [CARLOS],
    );
    expect(log.rows.map((r) => `${r.from_layer ?? '∅'}→${r.to_layer}`)).toEqual(['∅→A', 'A→C', 'C→B', 'B→A', 'A→none', '∅→A']);
    expect(log.rows[4]!.caused_by).toBe(`demographic:${demEv}`);
    expect(await count(w, 'SELECT count(*) AS n FROM citizens WHERE id = $1', [CARLOS])).toBe(1);
    expect(await count(w, 'SELECT count(*) AS n FROM memories WHERE citizen_id = $1', [CARLOS])).toBe(memBefore);
  });
});

describe('rotina do Carlos: camadas (padrão) x rotina no tick do main', () => {
  /**
   * Dois mundos com o mesmo seed: "main" (rotina no tick médio + chegadas no rápido, como no main)
   * e "camadas" (ticks que enfileiram + worker). A cada 5 min virtuais compara a posição dos NPCs
   * e do carro do Carlos. `interventions` mexe nos dois mundos no mesmo instante (ex.: o fim de
   * uma tarefa deixando o Carlos na prefeitura).
   */
  async function parity(startIso: string, hours: number, interventions: { at: string; fn: (w: World) => Promise<void> }[] = []) {
    const main = await makeWorld();
    const layers = await makeWorld();
    const FAST = 5 * MIN;
    const start = new Date(startIso).getTime();
    const snap = async (w: World) =>
      (
        await w.db.pool.query(
          `SELECT c.id, c.logical_position, v.logical_position AS vehicle FROM citizens c
             LEFT JOIN vehicles v ON v.owner_citizen_id = c.id WHERE c.kind = 'npc' ORDER BY c.id, v.id`,
        )
      ).rows;
    for (const w of [main, layers]) {
      w.clock.t = new Date(start);
      await w.db.pool.query('UPDATE world_clock SET virtual_time = $1', [new Date(start)]);
    }
    // As linhas nasceram com next_a_at = hora do seed; o trecho do teste começa em \`start\`.
    await layers.db.pool.query('UPDATE citizen_activity SET next_a_at = $1', [new Date(start)]);
    let moves = 0;
    let last = JSON.stringify(await snap(main));
    for (let t = start; t <= start + hours * 60 * MIN; t += FAST) {
      const vt = new Date(t);
      for (const w of [main, layers]) {
        w.clock.t = vt;
        await w.db.pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1)', [vt]);
      }
      for (const i of interventions) {
        if (new Date(i.at).getTime() === t) for (const w of [main, layers]) await i.fn(w);
      }
      const fastNo = Math.floor(t / MIN);
      const mediumNo = Math.floor(t / (15 * MIN));
      const isMedium = t % (15 * MIN) === 0;
      await tick(main, 'fast', fastNo, vt, async (ctx) => {
        await runRoutineArrivals(ctx);
      });
      if (isMedium) await tick(main, 'medium', mediumNo, vt, async (ctx) => {
        await runRoutineTick(ctx);
      });
      await tick(layers, 'fast', fastNo, vt);
      if (isMedium) await tick(layers, 'medium', mediumNo, vt);
      await layers.worker.drain();
      const a = JSON.stringify(await snap(main));
      expect(JSON.stringify(await snap(layers)), vt.toISOString()).toBe(a);
      if (a !== last) moves++;
      last = a;
    }
    return moves;
  }

  /** Fim de tarefa: o Carlos fica onde o jogador o deixou (causa que não é a rotina; o salto exige admin:). */
  const dropAtCityHall = async (w: World) => {
    await moveCitizen(w.db.pool, {
      citizenId: CARLOS,
      to: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
      causedBy: "admin:fim_de_tarefa",
      directJump: { authorizedBy: 'teste', logger },
    });
  };

  it('dia útil inteiro sem interrupção: mesmas posições e veículo', async () => {
    expect(await parity('2026-03-02T05:00:00.000Z', 21)).toBeGreaterThan(1);
  });

  it('sábado 10:00, deixado na prefeitura (lazer em casa): volta para casa como no main', async () => {
    expect(await parity('2026-03-07T09:00:00.000Z', 4, [{ at: '2026-03-07T10:00:00.000Z', fn: dropAtCityHall }])).toBeGreaterThan(1);
  });

  it('segunda 18:30, deixado na prefeitura (casa 18:15–22:30): volta para casa como no main', async () => {
    expect(await parity('2026-03-02T18:00:00.000Z', 4, [{ at: '2026-03-02T18:30:00.000Z', fn: dropAtCityHall }])).toBeGreaterThan(1);
  });

  it('tarefa de deslocamento que termina antecipa a rotina do responsável', async () => {
    const w = await makeWorld();
    await w.db.pool.query(`UPDATE citizen_activity SET next_a_at = '2026-03-02T22:30:00Z' WHERE citizen_id = $1`, [CARLOS]);
    const { rows } = await w.db.pool.query<{ id: string }>(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, status, deadline_virtual)
       VALUES ('DRIVE_TO', true, $1, 'test:act', 'in_progress', '2026-03-03T00:00:00Z') RETURNING id`,
      [CARLOS],
    );
    expect((await layerOf(w, CARLOS))!.next_a_at).toEqual(new Date('2026-03-02T22:30:00Z'));
    await w.db.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now() WHERE id = $1`, [rows[0]!.id]);
    expect((await layerOf(w, CARLOS))!.next_a_at).toEqual(VT0);
  });
});

describe('promoção e rebaixamento reais (#44)', () => {
  it('promoção da coorte cria a linha em A; rebaixamento remove; re-promoção (mesmo cidadão) volta em A', async () => {
    const w = await makeWorld();
    await seedPopulationMvp(w.db.pool);
    const subject = `hire:${randomUUID()}`;
    const hire = async () =>
      requestPromotion(w.db.pool, {
        subject_key: subject,
        trigger_kind: 'hire',
        region: 'los_santos',
        cell_filter: { age_bands: ['25_34', '35_44', '45_54', '55_64'], work_statuses: ['employed', 'unemployed'] },
        caused_by: `contract:${randomUUID()}`,
        virtual_time: await worldVirtualTime(w.db.pool),
      });
    await hire();
    const first = await processPromotion(w.db.pool, subject);
    expect(first.outcome).toBe('promoted');
    const ana = (first as { citizen_id: string }).citizen_id;
    const row = await layerOf(w, ana);
    expect(row).toMatchObject({ layer: 'A' });
    expect(row!.layer_caused_by).toMatch(/^demographic:[0-9a-f-]{36}$/);

    await tick(w, 'medium', 1, VT0); // pendente layer_a da Ana
    await w.db.pool.query(`UPDATE world_clock SET virtual_time = virtual_time + interval '31 days' WHERE id`);
    const d = await demotePopulation(w.db.pool, {
      citizenId: ana,
      source: `admin:${randomUUID()}`,
      causedBy: 'admin:auditor',
      reason: 'teste',
      virtualTime: await worldVirtualTime(w.db.pool),
    });
    expect(d.outcome).toBe('demoted');
    expect(await layerOf(w, ana)).toBeNull();
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND status = 'pending'`, [ana])).toBe(0);
    const demLog = await w.db.pool.query('SELECT to_layer, caused_by FROM citizen_activity_log WHERE citizen_id = $1 ORDER BY id DESC LIMIT 1', [ana]);
    expect(demLog.rows[0]).toEqual({ to_layer: 'none', caused_by: `demographic:${(d as { event_id: string }).event_id}` });

    await hire();
    const second = await processPromotion(w.db.pool, subject);
    expect(second).toMatchObject({ outcome: 'repromoted', citizen_id: ana });
    expect(await layerOf(w, ana)).toMatchObject({ layer: 'A' });
    const all = await w.db.pool.query<{ to_layer: string }>('SELECT to_layer FROM citizen_activity_log WHERE citizen_id = $1 ORDER BY id', [ana]);
    expect(all.rows.map((r) => r.to_layer)).toEqual(['A', 'none', 'A']);
  });
});

// ===========================================================================
// Agendamento, fila e idempotência (ACT-01..09)
// ===========================================================================

describe('ticks só enfileiram; jobs idempotentes e coalescidos', () => {
  it('ACT-01/02/03: um tick médio enfileira layer_a para todos; reexecução e atraso não duplicam', async () => {
    const w = await makeWorld();
    await createNpcs(w, 97); // + 3 do seed = 100
    await tick(w, 'medium', 10, new Date(VT0.getTime() + MIN));
    const q = `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'layer_a' AND status = 'pending'`;
    expect(await count(w, q)).toBe(100);
    await tick(w, 'medium', 10, new Date(VT0.getTime() + MIN)); // retry do mesmo tick
    expect(await count(w, q)).toBe(100);
    for (let n = 11; n < 51; n++) await tick(w, 'medium', n, new Date(VT0.getTime() + n * 15 * MIN)); // 40 ticks atrasados
    expect(await count(w, q)).toBe(100);
    expect(
      await count(w, `SELECT count(*) AS n FROM (SELECT citizen_id FROM activity_jobs WHERE status = 'pending' AND kind = 'layer_a' GROUP BY 1 HAVING count(*) > 1) d`),
    ).toBe(0);
    // Roda pela hora ATUAL: next_a_at fica no futuro de agora, não no do tick antigo.
    w.clock.t = new Date(VT0.getTime() + 10 * 60 * MIN);
    await w.worker.drain();
    expect(await count(w, `SELECT count(*) AS n FROM citizen_activity WHERE next_a_at IS NOT NULL AND next_a_at <= $1`, [w.clock.t])).toBe(0);
  });

  it('ACT-04: job que sempre falha vira dead com activity.job_dead; os ticks seguem', async () => {
    const w = await makeWorld({ jobMaxAttempts: 5 });
    const worker = new ActivityWorker({
      pool: w.db.pool,
      clock: w.clock,
      cfg: w.cfg,
      logger,
      overrideRunners: { layer_a: async () => { throw new Error('quebrado'); } },
    });
    await tick(w, 'medium', 1, VT0);
    for (let i = 0; i < 6; i++) {
      await worker.runOnce();
      await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE status = 'pending'`);
    }
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'layer_a' AND status = 'dead' AND attempts = 5`)).toBe(3);
    expect(await count(w, `SELECT count(*) AS n FROM world_events WHERE type = 'activity.job_dead'`)).toBe(3);
    await tick(w, 'medium', 2, new Date(VT0.getTime() + 15 * MIN));
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE status = 'pending'`)).toBeGreaterThan(0);
  });

  it('ACT-05: handler que falha desfaz o tick inteiro (nenhum job daquele tick)', async () => {
    const w = await makeWorld();
    await expect(
      tick(w, 'medium', 1, VT0, async () => {
        throw new Error('outro handler falhou');
      }),
    ).rejects.toThrow(/outro handler/);
    expect(await count(w, 'SELECT count(*) AS n FROM activity_jobs')).toBe(0);
  });

  it('ACT-06: tick não espera um job running travado; cria um pendente novo que espera o primeiro', async () => {
    const w = await makeWorld();
    await tick(w, 'medium', 1, VT0);
    const [job] = await w.worker.claim(['layer_a'], 1);
    const holder: PoolClient = await w.db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM activity_jobs WHERE id = $1 FOR UPDATE', [job!.id]);
      const t0 = Date.now();
      await tick(w, 'medium', 2, new Date(VT0.getTime() + 15 * MIN));
      expect(Date.now() - t0).toBeLessThan(w.cfg.tickStatementTimeoutMs);
      const st = await w.db.pool.query(`SELECT status FROM activity_jobs WHERE id = $1`, [job!.id]);
      expect(st.rows[0].status).toBe('running');
      expect(
        await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND kind = 'layer_a' AND status = 'pending'`, [job!.citizen_id]),
      ).toBe(1);
      // O pendente novo não é pego enquanto o primeiro roda.
      expect((await w.worker.claim(['layer_a'], 100)).some((j) => j.citizen_id === job!.citizen_id)).toBe(false);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('ACT-07: seleção que duplicaria o cidadão não derruba o tick (DISTINCT ON)', async () => {
    const w = await makeWorld();
    // Duas linhas de "sinal" para o mesmo cidadão num JOIN: a forma do handler tem DISTINCT ON.
    await withTransaction(w.db.pool, async (client) => {
      const r = await client.query(
        `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
         SELECT DISTINCT ON (ca.citizen_id) 'a:' || ca.citizen_id || ':medium:7', ca.citizen_id, 'layer_a', ca.next_a_at, 'tick:medium:7'
           FROM citizen_activity ca CROSS JOIN generate_series(1, 2)
          ORDER BY ca.citizen_id
         ON CONFLICT DO NOTHING`,
      );
      expect(r.rowCount).toBe(3);
    });
  });

  it('ACT-08: INSERT concorrente não confirmado: o tick falha rápido, os timeouts voltam, e passa depois', async () => {
    const w = await makeWorld();
    const blocker = await w.db.pool.connect();
    const tickClient = await w.db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', now(), 'test:act')`,
        [`a:${CARLOS}:medium:1`, CARLOS],
      );
      const before = (await tickClient.query(`SELECT current_setting('lock_timeout') AS l, current_setting('statement_timeout') AS s`)).rows[0];
      await tickClient.query('BEGIN');
      const t0 = Date.now();
      const ctx: TickContext = {
        client: tickClient,
        kind: 'medium',
        tickNo: 1n,
        virtualTime: VT0,
        causedBy: 'tick:medium:1',
        enqueueCommand: () => undefined,
        log: logger,
      };
      await expect((async () => { for (const h of w.ticks.handlersFor('medium')) await h.fn(ctx); })()).rejects.toThrow(/lock timeout/i);
      expect(Date.now() - t0).toBeLessThan(w.cfg.tickLockTimeoutMs + 1500);
      await tickClient.query('ROLLBACK');
      const after = (await tickClient.query(`SELECT current_setting('lock_timeout') AS l, current_setting('statement_timeout') AS s`)).rows[0];
      expect(after).toEqual(before);
      await blocker.query('ROLLBACK');
      await tick(w, 'medium', 1, VT0);
      expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE dedupe_key = $1`, [`a:${CARLOS}:medium:1`])).toBe(1);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      tickClient.release();
    }
  });

  it('withLocalTimeouts restaura os valores anteriores na mesma transação', async () => {
    const w = await makeWorld();
    await withTransaction(w.db.pool, async (c) => {
      await c.query(`SELECT set_config('lock_timeout', '7s', true)`);
      await withLocalTimeouts(c, { lockMs: 200, statementMs: 2000 }, async () => {
        expect((await c.query(`SELECT current_setting('lock_timeout') AS v`)).rows[0].v).toBe('200ms');
      });
      expect((await c.query(`SELECT current_setting('lock_timeout') AS v`)).rows[0].v).toBe('7s');
    });
  });

  it('ACT-09: duas instâncias: cada job uma vez; lease vencido volta pelo reaper; gravação tardia faz rollback', async () => {
    const w = await makeWorld();
    const ids = await createNpcs(w, 97);
    for (const id of [...ids, CARLOS, MARTA, LUCAS]) {
      await relevanceJob(w, id, 'a');
    }
    await tick(w, 'medium', 1, VT0); // + 100 layer_a
    const w2 = new ActivityWorker({ pool: w.db.pool, clock: w.clock, cfg: { ...w.cfg, instanceId: 'inst-2' }, logger });
    const [s1, s2] = await Promise.all([w.worker.drain(), w2.drain()]);
    expect(s1.done + s2.done).toBe(200);
    expect(s1.failed + s2.failed + s1.dead + s2.dead).toBe(0);
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE status <> 'done'`)).toBe(0);

    // Instância 1 "morre" com um job em mãos.
    await relevanceJob(w, CARLOS, 'b');
    const [job] = await w.worker.claim(['relevance'], 1);
    expect(await w2.reap()).toBe(0); // lease ainda vale: ninguém toca
    await w.db.pool.query(`UPDATE activity_jobs SET locked_until = now() - interval '1 second' WHERE id = $1`, [job!.id]);
    expect(await w2.reap()).toBe(1);
    await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE id = $1`, [job!.id]);
    expect((await w2.drain()).done).toBe(1);
    await expect(withTransaction(w.db.pool, (c) => w.worker.finish(c, job!.id, 'done'))).rejects.toThrow(/lease/);
  });
});

// ===========================================================================
// Camada A pelo tempo (ACT-10..13)
// ===========================================================================

describe('camada A: tempo, não contagem', () => {
  const HOME = SEED_IDS.places.ramosHome;
  const HALL = SEED_IDS.places.cityHall;

  async function inTransit(w: World, id: string, etaMin: number): Promise<void> {
    await moveCitizen(w.db.pool, {
      citizenId: id,
      to: { kind: 'at_place', place_id: HOME },
      causedBy: 'admin:test',
      directJump: { authorizedBy: 'test', logger },
    });
    await moveCitizen(w.db.pool, {
      citizenId: id,
      to: {
        kind: 'in_transit',
        from: HOME,
        to: HALL,
        departed_at_virtual: VT0.toISOString(),
        eta_virtual: new Date(VT0.getTime() + etaMin * MIN).toISOString(),
      },
      causedBy: 'admin:test',
    });
  }

  it('ACT-10/11/13: chega pelo ETA na hora do job; 1 ou 4 passadas dão o mesmo estado; um job por cidadão', async () => {
    const w = await makeWorld();
    const [a, b, c] = await createNpcs(w, 3);
    for (const id of [a!, b!, c!]) await inTransit(w, id, 20);
    // a: um job às 09:00; b: quatro jobs (08:15, 08:30, 08:45, 09:00); c: um às 08:30.
    const runAt = async (id: string, min: number) => {
      w.clock.t = new Date(VT0.getTime() + min * MIN);
      // O relógio persistido do mundo acompanha (a posição não aceita instante além dele).
      await w.db.pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1)', [w.clock.t]);
      await w.db.pool.query(
        `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', $3, 'test:act')`,
        [`a:${id}:t:${min}`, id, w.clock.t],
      );
      const st = await w.worker.drain();
      if (st.failed + st.dead > 0) throw new Error(JSON.stringify((await w.db.pool.query('SELECT kind, status, last_error FROM activity_jobs WHERE citizen_id = $1', [id])).rows));
    };
    await runAt(a!, 60);
    for (const m of [15, 30, 45, 60]) await runAt(b!, m);
    await runAt(c!, 30);
    const pos = await w.db.pool.query<{ id: string; logical_position: unknown; position_caused_by: string }>(
      'SELECT id, logical_position, position_caused_by FROM citizens WHERE id = ANY($1::uuid[])',
      [[a, b, c]],
    );
    for (const r of pos.rows) {
      expect(r.logical_position).toEqual({ kind: 'at_place', place_id: HALL });
      expect(r.position_caused_by).toMatch(/^job:\d+$/);
    }
    expect(new Set(pos.rows.map((r) => r.position_caused_by)).size).toBe(3);
  });

  it('ACT-12: dormindo até 06:30 ⇒ next_a_at 06:30 e nenhum job antes disso', async () => {
    const sched = {
      entries: [
        { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '06:30', activity: 'sleep', place_id: SEED_IDS.places.ramosHome },
        { days: [0, 1, 2, 3, 4, 5, 6], start: '06:30', end: '23:00', activity: 'home', place_id: SEED_IDS.places.ramosHome },
        { days: [0, 1, 2, 3, 4, 5, 6], start: '23:00', end: '23:59', activity: 'sleep', place_id: SEED_IDS.places.ramosHome },
      ],
    } as never;
    expect(nextScheduleChange(sched, new Date('2026-03-02T01:00:00Z'))).toEqual(new Date('2026-03-02T06:30:00Z'));
    expect(nextScheduleChange(sched, new Date('2026-03-02T23:10:00Z'))).toEqual(new Date('2026-03-02T23:59:00Z'));
    const w = await makeWorld();
    const night = new Date('2026-03-02T23:59:00Z');
    await w.db.pool.query(`UPDATE citizen_activity SET next_a_at = '2026-03-03T06:30:00Z' WHERE citizen_id = $1`, [LUCAS]);
    for (let i = 0; i < 26; i++) {
      await tick(w, 'medium', 1000 + i, new Date(night.getTime() + i * 15 * MIN)); // 23:59 → 06:14
    }
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND kind = 'layer_a'`, [LUCAS])).toBe(0);
    await tick(w, 'medium', 2000, new Date('2026-03-03T06:30:00Z'));
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE citizen_id = $1 AND kind = 'layer_a'`, [LUCAS])).toBe(1);
  });
});

// ===========================================================================
// Relevância e camadas (ACT-20..26)
// ===========================================================================

describe('relevância e camadas', () => {
  it('ACT-20/21/22/23: mensagem sobe para C; dwell e materialização seguram; depois B e A', async () => {
    const w = await makeWorld();
    const evId = await message(w, SEED_PHONES.carlos);
    expect(await layerOf(w, CARLOS)).toMatchObject({ layer: 'C', layer_caused_by: `event:${evId}` });
    expect(await count(w, `SELECT count(*) AS n FROM citizen_activity_log WHERE citizen_id = $1 AND to_layer = 'C'`, [CARLOS])).toBe(1);

    // 5 min depois (ainda dentro da janela de conversa e do dwell): continua em C.
    w.clock.t = new Date(VT0.getTime() + 5 * MIN);
    await relevanceJob(w, CARLOS);
    await w.worker.drain();
    expect((await layerOf(w, CARLOS))!.layer).toBe('C');

    // Materializado, 30 min sem conversa: continua em C.
    await entityState(w, CARLOS, 'materialized');
    w.clock.t = new Date(VT0.getTime() + 30 * MIN);
    await relevanceJob(w, CARLOS);
    await w.worker.drain();
    expect((await layerOf(w, CARLOS))!.layer).toBe('C');

    // Desmaterializado e sem sinais: desce para B (o evento enfileira relevance) ...
    await entityState(w, CARLOS, 'dematerialized');
    w.clock.t = new Date(VT0.getTime() + 60 * MIN);
    await w.worker.drain();
    expect((await layerOf(w, CARLOS))!.layer).toBe('B');
    // ... e, 60 min em B sem sinais, para A.
    w.clock.t = new Date(VT0.getTime() + 125 * MIN);
    await relevanceJob(w, CARLOS);
    await w.worker.drain();
    expect((await layerOf(w, CARLOS))!.layer).toBe('A');
  });

  it('ACT-24/25: C_MAX=2: o de menor escore não materializado desce; todos materializados ⇒ over_cap', async () => {
    const w = await makeWorld({ cMax: 2 });
    const [x, y, z] = await createNpcs(w, 3, { phonePrefix: '555020' });
    await message(w, '5550200000');
    await message(w, '5550200001');
    await message(w, '5550200002');
    const layers = await Promise.all([x!, y!, z!].map(async (id) => (await layerOf(w, id))!.layer));
    expect(layers.filter((l) => l === 'C')).toHaveLength(2);
    expect(layers[2]).toBe('C');
    expect(w.svc.metrics.cOverCap).toBe(0);

    // Agora os dois em C materializados: um quarto entra mesmo assim e conta over_cap.
    for (const id of [x!, y!, z!]) if ((await layerOf(w, id))!.layer === 'C') await entityState(w, id, 'materialized');
    await message(w, SEED_PHONES.carlos);
    expect((await layerOf(w, CARLOS))!.layer).toBe('C');
    expect(w.svc.metrics.cOverCap).toBe(1);
    expect(await count(w, `SELECT count(*) AS n FROM citizen_activity WHERE layer = 'C'`)).toBe(3);
  });

  it('ACT-24b: C_MAX=1 e duas mensagens simultâneas: nunca dois por vaga sem a métrica', async () => {
    const w = await makeWorld({ cMax: 1 });
    const [x, y] = await createNpcs(w, 2, { phonePrefix: '555021' });
    await Promise.all([message(w, '5550210000'), message(w, '5550210001')]);
    const inC = await count(w, `SELECT count(*) AS n FROM citizen_activity WHERE layer = 'C' AND citizen_id = ANY($1::uuid[])`, [[x, y]]);
    expect(inC + 0).toBe(1 + w.svc.metrics.cOverCap);
  });

  it('ACT-26: escore oscilando entre 55 e 62 não troca de camada a cada tick', () => {
    const cfg = { cMinDwellMs: 10 * MIN, bMinDwellMs: 60 * MIN };
    let st = { layer: 'B' as 'A' | 'B' | 'C', layerSince: VT0, pinned: null };
    let changes = 0;
    for (let i = 0; i < 12; i++) {
      const now = new Date(VT0.getTime() + i * 15 * MIN);
      const score = i % 2 === 0 ? 62 : 55;
      const next = desiredLayer(st, score, { materialized: false, decisionPoint: false }, now, cfg);
      if (next !== st.layer) {
        changes++;
        st = { layer: next, layerSince: now, pinned: null };
      }
    }
    expect(changes).toBe(1); // sobe para C uma vez e fica (55 >= 40)
  });
});

// ===========================================================================
// Camada B (ACT-30..35) e camada C (ACT-36)
// ===========================================================================

const BUDGET: Omit<PgAiBudgetOptions, 'now' | 'logger'> = {
  tokensPerNpcPerDay: 0,
  monthlyTokens: 0,
  monthlyMicroUsd: 10_000_000,
  planMonthlyMicroUsd: 30_000, // cabe 2 planos de 12.000 µUSD
  planMonthlyTokens: 0,
  voiceMonthlyMicroUsd: 0,
  voicePlayerDailyMicroUsd: 0,
  prices: { inputPerMTokUsd: 3, outputPerMTokUsd: 15, cacheReadPerMTokUsd: 0 },
  voicePrices: { ttsPerKCharUsd: 0, sttPerMinUsd: 0 },
};

class FakeLlmPlanner implements Planner {
  readonly name = 'llm' as const;
  calls = 0;
  constructor(private readonly propose: PlanProposal['intents'] = [{ kind: 'NOOP' }]) {}
  async plan(): Promise<PlanProposal> {
    this.calls++;
    return { intents: this.propose, parser: 'llm', usage: { input_tokens: 2000, output_tokens: 400 } };
  }
}

async function dueInB(w: World, ids: string[], relevance = (i: number) => i): Promise<void> {
  for (const [i, id] of ids.entries()) {
    await w.db.pool.query(`UPDATE citizen_activity SET layer = 'B', next_b_at = $2, relevance = $3 WHERE citizen_id = $1`, [
      id,
      VT0,
      relevance(i),
    ]);
  }
}

async function planJob(w: World, id: string): Promise<string> {
  const key = `b:${id}:${Math.floor(VT0.getTime() / 1000)}`;
  await w.db.pool.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_b_plan', $3, 'tick:slow:1')
     ON CONFLICT DO NOTHING`,
    [key, id, VT0],
  );
  return planDueEventId(key);
}

describe('camada B: plano por regras, orçamento plan:global', () => {
  it('ACT-30: 30 devidos e B_MAX_PER_SLOW_TICK=10 ⇒ 10 jobs, os de maior relevância', async () => {
    const w = await makeWorld({ bMaxPerSlowTick: 10 });
    const ids = await createNpcs(w, 30);
    await dueInB(w, ids);
    await tick(w, 'slow', 1, new Date(VT0.getTime() + MIN));
    const { rows } = await w.db.pool.query<{ citizen_id: string }>(`SELECT citizen_id FROM activity_jobs WHERE kind = 'layer_b_plan'`);
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((r) => r.citizen_id))).toEqual(new Set(ids.slice(20)));
  });

  it('B desligada por padrão: sem handler no tick lento', () => {
    const cfg = loadActivityConfig({});
    expect(cfg.bEnabled).toBe(false);
    const ticks = new TickRegistry();
    new ActivityService({ pool: {} as never, clock: { now: () => VT0 }, cfg, logger }).register(ticks, new EventHandlerRegistry());
    expect(ticks.handlersFor('slow').map((h) => h.name)).not.toContain('activity.b.enqueue');
  });

  it('ACT-32: job repetido para a mesma vaga ⇒ um agent.plan_due e uma decisão (channel plan, sem resposta)', async () => {
    const w = await makeWorld();
    await dueInB(w, [MARTA]);
    const evId = await planJob(w, MARTA);
    await w.worker.drain();
    await w.db.pool.query(`UPDATE activity_jobs SET dedupe_key = dedupe_key || ':old'`);
    await planJob(w, MARTA);
    await w.worker.drain();
    expect(await count(w, `SELECT count(*) AS n FROM world_events WHERE id = $1 AND type = 'agent.plan_due'`, [evId])).toBe(1);
    const d = await w.db.pool.query('SELECT channel, requester_citizen_id, parser FROM agent_decisions WHERE inbound_event_id = $1', [evId]);
    expect(d.rows).toEqual([{ channel: 'plan', requester_citizen_id: null, parser: 'rules' }]);
    expect(await count(w, `SELECT count(*) AS n FROM bridge_commands WHERE type = 'phone.send_message'`)).toBe(0);
    expect((await layerOf(w, MARTA))!.next_b_at.getTime()).toBeGreaterThan(VT0.getTime());
  });

  it('agent.plan_due não é tipo da ponte: POST de eventos o recusa', async () => {
    const w = await makeWorld();
    const r = await ingestEvents({ pool: w.db.pool, registry: w.events, logger, clock: fakeStamp(w) }, [
      ev('agent.plan_due', { citizen_id: CARLOS, due_virtual_time: VT0.toISOString(), channel: 'plan' }),
    ]);
    expect(r.rejected[0]!.reason).toMatch(/^unknown_type/);
  });

  it('ACT-35: plano que propõe PICKUP_PLAYER ou pergunta ⇒ decline R16_NO_REQUESTER, sem tarefa nem mensagem', async () => {
    for (const proposal of [[{ kind: 'PICKUP_PLAYER' }], [{ kind: 'ASK_CLARIFICATION', missing: ['intent'] }]]) {
      const llm = new FakeLlmPlanner(proposal);
      const w = await makeWorld({ bUseLlm: true });
      const real = new PgAiBudget(w.db.pool, BUDGET);
      const worker = new ActivityWorker({ pool: w.db.pool, clock: w.clock, cfg: w.cfg, logger, budget: real, llmPlanner: llm });
      await dueInB(w, [MARTA]);
      const evId = await planJob(w, MARTA);
      await worker.drain();
      const d = await w.db.pool.query('SELECT outcome, reasons FROM agent_decisions WHERE inbound_event_id = $1', [evId]);
      expect(d.rows).toEqual([{ outcome: 'decline', reasons: ['R16_NO_REQUESTER'] }]);
      expect(await count(w, 'SELECT count(*) AS n FROM tasks')).toBe(0);
      expect(await count(w, `SELECT count(*) AS n FROM bridge_commands`)).toBe(0);
    }
  });

  it('ACT-31/34: plan:global esgotado ⇒ regras (budget_exhausted); intent ainda reserva no global', async () => {
    const llm = new FakeLlmPlanner([{ kind: 'NOOP' }]);
    const w = await makeWorld({ bUseLlm: true });
    const budget = new PgAiBudget(w.db.pool, BUDGET);
    const worker = new ActivityWorker({ pool: w.db.pool, clock: w.clock, cfg: w.cfg, logger, budget, llmPlanner: llm });
    const [p1, p2, p3] = await createNpcs(w, 3);
    await dueInB(w, [p1!, p2!, p3!]);
    const evs = [await planJob(w, p1!), await planJob(w, p2!), await planJob(w, p3!)];
    await worker.drain();
    const parsers = await Promise.all(
      evs.map(async (e) => (await w.db.pool.query('SELECT parser, fallback_reason FROM agent_decisions WHERE inbound_event_id = $1', [e])).rows[0]),
    );
    expect(parsers.filter((p) => p.parser === 'llm')).toHaveLength(2);
    expect(parsers.filter((p) => p.parser === 'rules' && p.fallback_reason === 'budget_exhausted')).toHaveLength(1);
    expect(llm.calls).toBe(2);
    const intent = await budget.tryReserve({ citizenId: CARLOS, purpose: 'intent', estimatedInput: 2000, maxOutput: 400 });
    expect(intent).not.toBeNull();
  });

  it('ACT-33: cai depois da reserva e do LLM, antes da T2 ⇒ mesma reserva reusada, uma decisão, gasto contado uma vez', async () => {
    const llm = new FakeLlmPlanner([{ kind: 'NOOP' }]);
    const w = await makeWorld({ bUseLlm: true });
    const budget = new PgAiBudget(w.db.pool, BUDGET);
    let crashes = 1;
    const worker = new ActivityWorker({
      pool: w.db.pool,
      clock: w.clock,
      cfg: w.cfg,
      logger,
      budget,
      llmPlanner: llm,
      planHooks: {
        beforeCommit: () => {
          if (crashes-- > 0) throw new Error('caiu antes da T2');
        },
      },
    });
    await dueInB(w, [MARTA]);
    const evId = await planJob(w, MARTA);
    await worker.runOnce();
    expect(await count(w, `SELECT count(*) AS n FROM ai_usage WHERE inbound_event_id = $1 AND status = 'reserved'`, [evId])).toBe(1);
    await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE status = 'pending'`);
    await worker.drain();
    const usage = await w.db.pool.query(`SELECT status, cost_micro_usd FROM ai_usage WHERE inbound_event_id = $1`, [evId]);
    expect(usage.rows).toEqual([{ status: 'committed', cost_micro_usd: '12000' }]);
    const plan = await w.db.pool.query(`SELECT used_micro_usd FROM ai_budget_counters WHERE scope LIKE 'plan:global:%'`);
    expect(plan.rows.map((r) => Number(r.used_micro_usd))).toEqual([12000]);
    expect(await count(w, `SELECT count(*) AS n FROM agent_decisions WHERE inbound_event_id = $1 AND channel = 'plan'`, [evId])).toBe(1);
  });

  it('plano que vira dead libera a reserva de IA da vaga', async () => {
    const w = await makeWorld({ bUseLlm: true, jobMaxAttempts: 2 });
    const budget = new PgAiBudget(w.db.pool, BUDGET);
    const llm = new FakeLlmPlanner();
    const worker = new ActivityWorker({
      pool: w.db.pool,
      clock: w.clock,
      cfg: w.cfg,
      logger,
      budget,
      llmPlanner: llm,
      planHooks: { beforeCommit: () => { throw new Error('sempre cai'); } },
    });
    await dueInB(w, [MARTA]);
    const evId = await planJob(w, MARTA);
    for (let i = 0; i < 3; i++) {
      await worker.runOnce();
      await w.db.pool.query(`UPDATE activity_jobs SET not_before = now() WHERE status = 'pending'`);
    }
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'layer_b_plan' AND status = 'dead'`)).toBe(1);
    const u = await w.db.pool.query(`SELECT status FROM ai_usage WHERE inbound_event_id = $1`, [evId]);
    expect(u.rows).toEqual([{ status: 'released' }]);
    const plan = await w.db.pool.query(`SELECT used_micro_usd FROM ai_budget_counters WHERE scope LIKE 'plan:global:%'`);
    expect(Number(plan.rows[0].used_micro_usd)).toBe(0);
    // A vaga seguinte tem chave nova (next_b_at avançou).
    expect((await layerOf(w, MARTA))!.next_b_at.getTime()).toBeGreaterThan(VT0.getTime());
  });
});

describe('camada C e replay', () => {
  it('ACT-36: 20 NPCs em C e 60 ticks rápidos: zero uso de IA', async () => {
    const w = await makeWorld();
    const ids = await createNpcs(w, 20);
    await w.db.pool.query(`UPDATE citizen_activity SET layer = 'C' WHERE citizen_id = ANY($1::uuid[])`, [ids]);
    for (let n = 1; n <= 60; n++) {
      await tick(w, 'fast', n, new Date(VT0.getTime() + n * MIN));
      await w.worker.drain();
    }
    expect(await count(w, `SELECT count(*) AS n FROM activity_jobs WHERE kind = 'layer_c_step' AND status = 'done'`)).toBe(1200);
    expect(await count(w, 'SELECT count(*) AS n FROM ai_usage')).toBe(0);
  });

  it('passos de C em rodízio: acima do limite por tick, todos recebem passo', async () => {
    const w = await makeWorld({ cMax: 2 }); // limite do tick rápido = cMax × 2 = 4
    const ids = await createNpcs(w, 6);
    await w.db.pool.query(`UPDATE citizen_activity SET layer = 'C' WHERE citizen_id = ANY($1::uuid[])`, [ids]);
    for (let n = 1; n <= 2; n++) {
      await tick(w, 'fast', n, new Date(VT0.getTime() + n * MIN));
      await w.worker.drain();
    }
    const { rows } = await w.db.pool.query<{ citizen_id: string }>(
      `SELECT DISTINCT citizen_id FROM activity_jobs WHERE kind = 'layer_c_step' AND status = 'done'`,
    );
    expect(new Set(rows.map((r) => r.citizen_id))).toEqual(new Set(ids));
  });

  it('ACT-41: replay de eventos não mexe nas camadas', async () => {
    const w = await makeWorld();
    await message(w, SEED_PHONES.carlos);
    await entityState(w, CARLOS, 'dematerialized');
    const snap = async () =>
      JSON.stringify([
        (await w.db.pool.query('SELECT * FROM citizen_activity ORDER BY citizen_id')).rows,
        (await w.db.pool.query('SELECT id, citizen_id, from_layer, to_layer, caused_by FROM citizen_activity_log ORDER BY id')).rows,
        (await w.db.pool.query('SELECT id, dedupe_key, status FROM activity_jobs ORDER BY id')).rows,
      ]);
    const before = await snap();
    await replayEvents(w.db.pool, w.events, { logger });
    expect(await snap()).toBe(before);
  });
});
