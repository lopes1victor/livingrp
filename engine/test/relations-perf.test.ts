// REL-14, parte de tempo (ADR 0010 §11): o commit do turno com atos sociais fica ≤ 5 ms p95 acima
// do commit sem atos. Mede a transação inteira (BEGIN → SocialActRules.apply → COMMIT), alternando
// turnos com e sem ato entre 20 pares NPC → jogador.
//
// Tempo de parede depende da carga da máquina (como o activity-perf, revisão do #61): por padrão o
// teste só registra os números em [perf]; com LW_PERF_ASSERT=1 ele reprova acima da meta:
//   LW_PERF_ASSERT=1 npx vitest run test/relations-perf.test.ts
// Fora da CI (LW_TEST_EXCLUDE no engine.yml).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction } from '../src/db.js';
import type { Decision, ParsedTurn } from '../src/domain/agent/index.js';
import { DEFAULT_REL_CONFIG, warmRulesVersion, type RelConfig } from '../src/domain/relations/index.js';
import { SocialActRules } from '../src/domain/relations/SocialActRules.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const TARGET_P95_EXTRA_MS = 5;
const ASSERT_TIME = process.env.LW_PERF_ASSERT === '1';
const ROUNDS = 400;
const PAIRS = 20;
const cfg: RelConfig = { ...DEFAULT_REL_CONFIG, upsetDecline: false };
const T0 = new Date('2026-03-02T12:00:00.000Z');

let db: TestDatabase;
const pairs: Array<{ npc: string; player: string; qbox: string }> = [];

beforeAll(async () => {
  db = await createTestDatabase('relations_perf');
  await runMigrations(db.pool);
  await warmRulesVersion(db.pool, cfg.rules);
  for (let i = 0; i < PAIRS; i++) {
    const npc = await insertNpc(db.pool, { first_name: `Perf${i}` });
    const qbox = `PERF${i}`;
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1) RETURNING id`,
      [qbox],
    );
    pairs.push({ npc, player: rows[0]!.id, qbox });
  }
});

afterAll(async () => {
  await db?.drop();
});

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!;

describe('REL-14: tempo do commit com atos', () => {
  it('p95(com atos) − p95(sem atos) ≤ 5 ms', async () => {
    const rules = new SocialActRules(cfg);
    const decision = { outcome: 'reply_only', reasons: [], plan: [], primary_intent: 'smalltalk', reply_facts: {} } as unknown as Decision;
    const turn = (acts: boolean) =>
      ({ parser: 'rules', social_acts: acts ? [{ act: 'insult', intensity: 1 }] : [] }) as unknown as ParsedTurn;
    const run = async (i: number, acts: boolean) => {
      const p = pairs[i % PAIRS]!;
      const t = performance.now();
      await withTransaction(db.pool, (c) =>
        rules.apply(c, {
          eventId: randomUUID(),
          npcId: p.npc,
          speakerId: p.player,
          speakerLabel: 'Ele',
          text: acts ? 'seu idiota' : 'que horas são?',
          turn: turn(acts),
          decision,
          at: new Date(T0.getTime() + i * 60_000),
          ingestSeq: String(i + 1),
          npcPhone: '5550000000',
          speakerQboxId: p.qbox,
        }),
      );
      return performance.now() - t;
    };
    // aquecimento (planos de consulta, conexões do pool)
    for (let i = 0; i < 40; i++) await run(i, i % 2 === 0);
    const withActs: number[] = [];
    const without: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      if (i % 2 === 0) withActs.push(await run(1000 + i, true));
      else without.push(await run(1000 + i, false));
    }
    const extra = p95(withActs) - p95(without);
    console.info(`[perf] relações: p95 com atos ${p95(withActs).toFixed(2)} ms, sem atos ${p95(without).toFixed(2)} ms, diferença ${extra.toFixed(2)} ms (meta ≤ ${TARGET_P95_EXTRA_MS})`);
    const { rows } = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM social_acts WHERE act = 'insult' AND status = 'applied'`);
    expect(rows[0]!.n).toBe(20 + ROUNDS / 2);
    if (ASSERT_TIME) expect(extra).toBeLessThanOrEqual(TARGET_P95_EXTRA_MS);
  });
});
