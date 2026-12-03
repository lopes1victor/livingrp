// Migração interna e posição lógica (correção do #41, visto no F3-04): quem migra parte numa
// viagem abstrata até a casa nova, com a causa do evento de migração, e chega no ETA pela camada
// A (ADR 0007) ou, sem camadas, pelas chegadas do tick rápido. Nunca salto.
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityService, loadActivityConfig, type ActivityConfig } from '../src/activity/index.js';
import type { TickContext, TickKind } from '../src/clock/scheduler.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { withTransaction, type Pool } from '../src/db.js';
import {
  computeReconciliation,
  generateIndividuals,
  migrateIndividuals,
  resolveMigrationRates,
  runMigrationFlows,
  seedPopulationMvp,
  type MigrationFlowOptions,
} from '../src/domain/population/index.js';
import { runRoutineArrivals } from '../src/domain/routine/handler.js';
import { DEFAULT_TRAVEL, travelSeconds, type Xyz } from '../src/domain/routine/plan.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const VT = new Date('2026-12-03T12:00:00.000Z');
const DAY_S = 86_400;
const dbs: TestDatabase[] = [];
afterEach(async () => {
  while (dbs.length > 0) await dbs.pop()!.drop();
}, 180_000);

async function mvpDb(name: string): Promise<TestDatabase> {
  const db = await createTestDatabase(name);
  dbs.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
  await seedCarlos(db.pool);
  await seedPopulationMvp(db.pool);
  for (const region of ['los_santos', 'sandy_shores']) await generateIndividuals(db.pool, { seed: 's1', region, virtualTime: VT });
  return db;
}

const TICK1 = BigInt(Math.floor(VT.getTime() / 1000 / DAY_S)) + 1n;
const tickTime = (n: bigint) => new Date(Number(n) * DAY_S * 1000);
const ALL = (v: number) =>
  ({ '0_4': v, '5_14': v, '15_24': v, '25_34': v, '35_44': v, '45_54': v, '55_64': v, '65_plus': v }) as const;
const TO_SS = resolveMigrationRates({ emigration: ALL(0), immigration: ALL(0), internal: { los_santos: { sandy_shores: 50 }, sandy_shores: {} } });

function migrationAt(pool: Pool, tickNo: bigint, opts: MigrationFlowOptions) {
  return withTransaction(pool, (client) =>
    runMigrationFlows({ client, tickNo, virtualTime: tickTime(tickNo), causedBy: `tick:demographic:${tickNo}`, log: logger }, opts),
  );
}

function fastTick(pool: Pool, n: number, vt: Date) {
  return withTransaction(pool, async (client) => {
    await client.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [vt]);
    const ctx: TickContext = {
      client,
      kind: 'fast',
      tickNo: BigInt(n),
      virtualTime: vt,
      causedBy: `tick:fast:${n}`,
      enqueueCommand: () => {
        throw new Error('sem comandos');
      },
      log: logger,
    };
    return runRoutineArrivals(ctx);
  });
}

/** Domicílio gerado em Los Santos, com todos os outros individualizados travados e sem emprego. */
async function soleCandidate(pool: Pool, minMembers = 2): Promise<{ id: string; members: string[]; place: string }> {
  const { rows } = await pool.query<{ id: string; members: string[]; place: string }>(
    `SELECT h.id, h.place_id AS place, array_agg(m.citizen_id::text ORDER BY m.citizen_id) AS members
       FROM households h JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL
      WHERE h.region = 'los_santos' AND h.id <> $1 AND h.place_id IS NOT NULL
      GROUP BY h.id HAVING count(*) >= $2 ORDER BY h.id LIMIT 1`,
    [SEED_IDS.household, minMembers],
  );
  const hh = rows[0]!;
  await pool.query(
    `UPDATE citizens SET demotion_locked_reason = 'test:fora' WHERE kind = 'npc' AND demotion_locked_reason IS NULL AND NOT (id = ANY($1::uuid[]))`,
    [hh.members],
  );
  await pool.query(`UPDATE occupations SET valid_to = valid_from + interval '1 millisecond' WHERE citizen_id = ANY($1::uuid[])`, [hh.members]);
  return hh;
}

async function positions(pool: Pool, ids: string[]) {
  const { rows } = await pool.query<{ id: string; region: string; logical_position: Record<string, unknown>; position_caused_by: string }>(
    `SELECT id, region, logical_position, position_caused_by FROM citizens WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [ids],
  );
  return rows;
}

async function xyz(pool: Pool, placeId: string): Promise<Xyz> {
  return (await pool.query<Xyz>('SELECT x, y, z FROM places WHERE id = $1', [placeId])).rows[0]!;
}

async function positionLogCount(pool: Pool, ids: string[]): Promise<number> {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM citizen_position_log WHERE citizen_id = ANY($1::uuid[])', [ids]);
  return Number(rows[0]!.n);
}

describe('migração interna: viagem abstrata até a casa nova', () => {
  it('família migrada pelo fluxo parte junto, com a causa do evento, e termina na casa nova, na região nova (sem camadas)', async () => {
    const db = await mvpDb('migtravel_flow');
    const hh = await soleCandidate(db.pool);
    const r = await migrationAt(db.pool, TICK1, { seed: 'i', rates: TO_SS, dtYears: 1 });
    expect(r).toMatchObject({ householdsMoved: 1, individualsMoved: hh.members.length, failures: 0 });

    const ev = (
      await db.pool.query<{ id: string }>(`SELECT id FROM demographic_events WHERE idempotency_key = $1`, [
        `tick:demographic:${TICK1}:internal_migration:hh:${hh.id}`,
      ])
    ).rows[0]!.id;
    const house = (await db.pool.query<{ place_id: string; region: string }>(`SELECT place_id, region FROM households WHERE id = $1`, [hh.id]))
      .rows[0]!;
    expect(house.region).toBe('sandy_shores');
    expect(house.place_id).not.toBe(hh.place);

    // Todos em deslocamento da casa velha para a nova, mesma partida e mesmo ETA, causa do evento.
    const depart = tickTime(TICK1);
    const seconds = travelSeconds(await xyz(db.pool, hh.place), await xyz(db.pool, house.place_id), 'car', DEFAULT_TRAVEL);
    expect(seconds).toBeGreaterThan(DEFAULT_TRAVEL.minTravelS); // outra região: viagem de verdade
    const eta = new Date(depart.getTime() + seconds * 1000);
    for (const p of await positions(db.pool, hh.members)) {
      expect(p.region).toBe('sandy_shores');
      expect(p.position_caused_by).toBe(`demographic:${ev}`);
      expect(p.logical_position).toMatchObject({
        kind: 'in_transit',
        from: hh.place,
        to: house.place_id,
        departed_at_virtual: depart.toISOString(),
        eta_virtual: eta.toISOString(),
      });
    }
    const log = await db.pool.query(`SELECT DISTINCT caused_by FROM citizen_position_log WHERE citizen_id = ANY($1::uuid[]) AND caused_by LIKE 'demographic:%'`, [
      hh.members,
    ]);
    expect(log.rows).toEqual([{ caused_by: `demographic:${ev}` }]);

    // Antes do ETA ninguém chega; no ETA, todos chegam (tick rápido, sem agenda nem tarefa).
    expect(await fastTick(db.pool, 1, new Date(eta.getTime() - 1000))).toBe(0);
    expect(await fastTick(db.pool, 2, eta)).toBe(hh.members.length);
    for (const p of await positions(db.pool, hh.members)) {
      expect(p.logical_position).toEqual({ kind: 'at_place', place_id: house.place_id });
      expect(p.region).toBe('sandy_shores');
    }
    const placeRegion = await db.pool.query(`SELECT region FROM places WHERE id = $1`, [house.place_id]);
    expect(placeRegion.rows[0]).toEqual({ region: 'sandy_shores' });
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });

  it('reprocesso idempotente: mesmo tick ou mesma chave não abre evento nem mexe na posição', async () => {
    const db = await mvpDb('migtravel_idem');
    const hh = await soleCandidate(db.pool);
    await migrationAt(db.pool, TICK1, { seed: 'i', rates: TO_SS, dtYears: 1 });
    const before = await positions(db.pool, hh.members);
    const logBefore = await positionLogCount(db.pool, hh.members);
    const events = async () => Number((await db.pool.query<{ n: string }>(`SELECT count(*) AS n FROM demographic_events WHERE type = 'internal_migration'`)).rows[0]!.n);
    const evBefore = await events();

    const again = await migrationAt(db.pool, TICK1, { seed: 'i', rates: TO_SS, dtYears: 1 });
    expect(again.individualsMoved).toBe(0);
    const direct = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, {
        citizenIds: hh.members,
        toRegion: 'los_santos',
        idempotencyKey: `tick:demographic:${TICK1}:internal_migration:hh:${hh.id}`,
        causedBy: `tick:demographic:${TICK1}`,
        virtualTime: tickTime(TICK1),
      }),
    );
    // Mesma chave: reprocesso, nada a fazer.
    expect(direct).toMatchObject({ eventId: null, travelers: [] });
    // Chave nova com a família ainda na estrada: recusa antes de abrir evento (sem salto por cima do trajeto).
    const other = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: hh.members, toRegion: 'los_santos', idempotencyKey: 'mig:volta', causedBy: 'test:mig', virtualTime: tickTime(TICK1) }),
    ).catch((e: Error) => e);
    expect(other).toBeInstanceOf(Error);
    expect(String(other)).toMatch(/em deslocamento/);
    expect(await positions(db.pool, hh.members)).toEqual(before);
    expect(await positionLogCount(db.pool, hh.members)).toBe(logBefore);
    expect(await events()).toBe(evBefore);
  });

  it('quem sai sozinho (sem casa nova) viaja até o ponto de chegada da região; sem posição, é posto direto no destino', async () => {
    const db = await mvpDb('migtravel_alone');
    const { lucas: LUCAS, marta: MARTA } = SEED_IDS.citizens;
    const r = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: [LUCAS], toRegion: 'sandy_shores', idempotencyKey: 'mig:lucas', causedBy: 'test:mig', virtualTime: VT }),
    );
    expect(r).toMatchObject({ membersLeft: [LUCAS], travelers: [LUCAS], unplaced: [] });
    // Saída do domicílio com a hora virtual da migração (0030); left_at segue em hora real.
    const left = await db.pool.query(`SELECT left_virtual_at, left_at IS NOT NULL AS left FROM household_members WHERE citizen_id = $1`, [LUCAS]);
    expect(left.rows).toEqual([{ left_virtual_at: VT, left: true }]);
    const arrival = (
      await db.pool.query<{ id: string; kind: string }>(
        `SELECT id, kind FROM places WHERE code = 'arrival:sandy_shores' AND region = 'sandy_shores'`,
      )
    ).rows[0]!;
    // Ponto público de chegada do catálogo (seed da população), nunca uma casa.
    expect(arrival.kind).toBe('landmark');
    const [lucas] = await positions(db.pool, [LUCAS]);
    expect(lucas!.logical_position).toMatchObject({ kind: 'in_transit', to: arrival.id });
    expect(lucas!.position_caused_by).toBe(`demographic:${r.eventId}`);

    // Sem posição lógica: não há o que atravessar.
    await withTransaction(db.pool, async (c) => {
      await c.query(`SELECT lw_set_cause('position_cause', 'admin:teste')`);
      await c.query(`UPDATE citizens SET logical_position = '{}'::jsonb WHERE id = $1`, [MARTA]);
    });
    const r2 = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: [MARTA], toRegion: 'sandy_shores', idempotencyKey: 'mig:marta', causedBy: 'test:mig', virtualTime: VT }),
    );
    expect(r2.travelers).toEqual([MARTA]);
    const [marta] = await positions(db.pool, [MARTA]);
    expect(marta!.logical_position).toEqual({ kind: 'at_place', place_id: arrival.id });
  });
});

describe('convivência com as camadas do #46', () => {
  async function tick(pool: Pool, ticks: TickRegistry, kind: TickKind, n: number, vt: Date): Promise<void> {
    await withTransaction(pool, async (client) => {
      await client.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [vt]);
      const ctx: TickContext = {
        client,
        kind,
        tickNo: BigInt(n),
        virtualTime: vt,
        causedBy: `tick:${kind}:${n}`,
        enqueueCommand: () => {
          throw new Error('sem comandos');
        },
        log: logger,
      };
      for (const h of ticks.handlersFor(kind)) await h.fn(ctx);
    });
  }

  it('NPC gerado sem agenda: a migração agenda o layer_a; antes do ETA ele segue em trânsito, no ETA chega à casa nova', async () => {
    const db = await mvpDb('migtravel_layers');
    const clock = { t: VT, now() { return this.t; } };
    const cfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'inst-1', workers: { A: 50, B: 10, C: 50 } };
    const svc = new ActivityService({ pool: db.pool, clock, cfg, logger });
    const ticks = new TickRegistry();
    svc.register(ticks, new EventHandlerRegistry());
    const hh = await soleCandidate(db.pool);
    const sched = await db.pool.query(`SELECT count(*)::int AS n FROM citizens WHERE id = ANY($1::uuid[]) AND schedule <> '{}'::jsonb`, [hh.members]);
    expect(sched.rows[0].n).toBe(0); // gerados não têm agenda
    // Linhas das camadas sem nada vencido (como depois de rodar um tempo em A).
    await db.pool.query(`UPDATE citizen_activity SET next_a_at = NULL WHERE citizen_id = ANY($1::uuid[])`, [hh.members]);

    const r = await withTransaction(db.pool, (c) =>
      migrateIndividuals(c, { citizenIds: hh.members, toRegion: 'sandy_shores', idempotencyKey: 'mig:layers', causedBy: 'test:mig', virtualTime: VT }),
    );
    expect(r.travelers.sort()).toEqual([...hh.members].sort());
    const house = (await db.pool.query<{ place_id: string }>(`SELECT place_id FROM households WHERE id = $1`, [hh.id])).rows[0]!.place_id;
    const act = await db.pool.query<{ layer: string; next_a_at: Date | null }>(
      `SELECT layer, next_a_at FROM citizen_activity WHERE citizen_id = ANY($1::uuid[])`,
      [hh.members],
    );
    expect(act.rows).toHaveLength(hh.members.length);
    for (const a of act.rows) expect(a.next_a_at!.getTime()).toBeLessThanOrEqual(VT.getTime()); // o trigger de posição agendou

    // layer_a agora: ainda em trânsito, próximo passo no ETA.
    await tick(db.pool, ticks, 'medium', 1, VT);
    await svc.worker.drain();
    const [first] = await positions(db.pool, hh.members);
    expect(first!.logical_position.kind).toBe('in_transit');
    const eta = new Date(String(first!.logical_position.eta_virtual));
    const after = await db.pool.query<{ next_a_at: Date }>(`SELECT next_a_at FROM citizen_activity WHERE citizen_id = ANY($1::uuid[])`, [hh.members]);
    for (const a of after.rows) expect(a.next_a_at.getTime()).toBe(eta.getTime());

    // No ETA, a camada A fecha a chegada (sem agenda, sem tarefa, sem a rotina do tick médio).
    clock.t = eta;
    await tick(db.pool, ticks, 'fast', 2, eta);
    await tick(db.pool, ticks, 'medium', 2, eta);
    await svc.worker.drain();
    for (const p of await positions(db.pool, hh.members)) {
      expect(p.logical_position).toEqual({ kind: 'at_place', place_id: house });
      expect(p.region).toBe('sandy_shores');
    }
    expect((await computeReconciliation(db.pool)).ok).toBe(true);
  });
});
