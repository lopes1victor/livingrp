// Desempenho das camadas (follow-up do #46, ADR 0007): relevância de 1000 NPCs com um jogador
// mandando posição a cada 1 s. Mede o recálculo por NPC e confere a meta (< 5 ms por NPC).
// Fica no grupo "mundo" (HEAVY): monta um banco com ~90 mil eventos.
//
// Os tempos são de relógio de parede e dependem da carga da máquina (revisão do #61): por padrão o
// teste só registra os números em [perf] e confere o que é determinístico (1 leitura de posições
// por passada, todos os jobs feitos). Com LW_PERF_ASSERT=1 ele também reprova acima da meta:
//   LW_PERF_ASSERT=1 npx vitest run test/activity-perf.test.ts
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ActivityWorker, PassCache, loadActivityConfig, readSignals, type ActivityConfig } from '../src/activity/index.js';
import { withTransaction } from '../src/db.js';
import { openEvent } from '../src/domain/population/ledger.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const logger = pino({ level: 'silent' });
const VT0 = new Date('2026-03-02T08:00:00.000Z');
const NPCS = 1000;
/** Um dia de posições do jogador, uma por segundo (virtual = real neste teste). */
const POSITIONS = 86_400;
/** Meta da revisão do #46. */
const TARGET_MS_PER_NPC = 5;
/** Asserções de tempo só com LW_PERF_ASSERT=1 (opt-in). */
const ASSERT_TIME = process.env.LW_PERF_ASSERT === '1';
function expectUnderTarget(ms: number): void {
  if (ASSERT_TIME) expect(ms).toBeLessThan(TARGET_MS_PER_NPC);
}

let db: TestDatabase;
let ids: string[] = [];
const clock = { t: VT0, now() { return this.t; } };
let cfg: ActivityConfig;

beforeAll(async () => {
  db = await createTestDatabase('actperf');
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
  await seedCarlos(db.pool);
  cfg = { ...loadActivityConfig({}), instanceId: 'perf', workers: { A: 0, B: 0, C: 4 } };

  // 1000 NPCs individualizados, espalhados num quadrado de 8 km, com posição lógica em coords.
  ids = await withTransaction(db.pool, async (c) => {
    const evId = await openEvent(c, { idempotency_key: 'perf:imm', type: 'immigration', caused_by: 'test:perf', virtual_time: VT0 });
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, last_name, sex, region, logical_position, position_caused_by, position_updated_at)
       SELECT 'npc', 'Npc', 'P' || g, 'm', 'los_santos',
              jsonb_build_object('kind', 'coords', 'x', ((g * 7919) % 8000) - 4000, 'y', ((g * 104729) % 8000) - 4000, 'z', 30),
              'test:perf', now()
         FROM generate_series(1, $1) g
       RETURNING id`,
      [NPCS],
    );
    const created = rows.map((r) => r.id);
    await c.query(
      `INSERT INTO demographic_moves (event_id, region_code, citizen_id, delta) SELECT $1, 'los_santos', id, 1 FROM unnest($2::uuid[]) id`,
      [evId, created],
    );
    return created;
  });

  // Um jogador mandando player.position a cada 1 s nas últimas 24 h (virtual e recebido).
  await db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at, caused_by)
     SELECT gen_random_uuid(), 'player.position',
            jsonb_build_object('citizenid', 'QBXPERF1', 'coords', jsonb_build_object('x', (s % 600) - 300, 'y', 120, 'z', 30), 'heading', 0),
            $1::timestamptz - make_interval(secs => $2 - s), $1::timestamptz - make_interval(secs => $2 - s),
            $1::timestamptz - make_interval(secs => $2 - s), NULL
       FROM generate_series(1, $2) s`,
    [VT0, POSITIONS],
  );
  await db.pool.query('ANALYZE');
});

afterAll(async () => {
  await db?.drop();
});

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

function report(label: string, data: object): void {
  process.stdout.write(`[perf] ${label} ${JSON.stringify(data)}
`);
}

async function timeSignals(pass?: PassCache): Promise<{ mean: number; data: object }> {
  const times: number[] = [];
  const client = await db.pool.connect();
  try {
    for (const id of ids) {
      const t0 = performance.now();
      await readSignals(client, id, VT0, cfg, pass);
      times.push(performance.now() - t0);
    }
  } finally {
    client.release();
  }
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const r = (v: number) => +v.toFixed(3);
  return {
    mean,
    data: { npcs: ids.length, positions: POSITIONS, mean_ms: r(mean), p50_ms: r(pct(times, 50)), p95_ms: r(pct(times, 95)), max_ms: r(Math.max(...times)) },
  };
}

describe('desempenho da relevância (follow-up do #46)', () => {
  it(`readSignals sem cache: < ${TARGET_MS_PER_NPC} ms por NPC (1000 NPCs, 1 jogador a 1 Hz por 24 h)`, async () => {
    const { mean, data } = await timeSignals();
    report('readSignals sem cache', data);
    expectUnderTarget(mean);
  });

  it(`readSignals com o cache da passada: posições lidas uma vez para os 1000`, async () => {
    const pass = new PassCache();
    const { mean, data } = await timeSignals(pass);
    report('readSignals com cache', { ...data, player_position_reads: pass.reads });
    expect(pass.reads).toBe(1);
    expectUnderTarget(mean);
  });

  it(`passada do worker: 1000 jobs relevance, < ${TARGET_MS_PER_NPC} ms por NPC`, async () => {
    await db.pool.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
       SELECT 'r:' || id || ':perf', id, 'relevance', $1, 'test:perf' FROM unnest($2::uuid[]) id`,
      [VT0, ids],
    );
    const worker = new ActivityWorker({ pool: db.pool, clock, cfg, logger });
    const t0 = performance.now();
    const stats = await worker.drain(1000);
    const total = performance.now() - t0;
    const perNpc = total / ids.length;
    report('worker', { jobs: stats.done, total_ms: Math.round(total), ms_per_npc: +perNpc.toFixed(3), workers_c: cfg.workers.C, assert: ASSERT_TIME });
    expect(stats.done).toBe(ids.length);
    expectUnderTarget(perNpc);
  });
});
