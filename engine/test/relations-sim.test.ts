// REL-14 completo (ADR 0010 §11): 100 NPCs, 30 dias virtuais, eventos sorteados por semente,
// executados DUAS vezes em bancos novos. Os dois mundos terminam idênticos (pares, livro, carma,
// compromissos) e o replay de TODOS os pares bate com o cache. O tempo do commit fica em
// test/relations-perf.test.ts (fora da CI, como o activity-perf).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import { ACT_RULES, type SocialActKind } from '../src/domain/agent/social/acts.js';
import {
  actDelta,
  createCommitment,
  DEFAULT_REL_CONFIG,
  lockCitizens,
  pruneSubject,
  rebuildPair,
  resolveCommitment,
  setTemperamentOverride,
  warmRulesVersion,
  writeEntry,
  writeKarma,
  type RelConfig,
} from '../src/domain/relations/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-03-02T00:00:00.000Z');
const cfg: RelConfig = DEFAULT_REL_CONFIG;
const SEED = 0x5eed_0010;
const NPCS = 100;
const PLAYERS = 10;
const DAYS = 30;
const ACTS_PER_DAY = 60;
const COMMITMENTS_PER_DAY = 4;
const ACTS: readonly SocialActKind[] = ['insult', 'praise', 'threat', 'apology', 'thanks'];

/** PRNG determinístico (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuidFrom(rng: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rng() * 16).toString(16));
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Roda o mundo sorteado no banco dado e devolve o retrato (sem colunas de tempo real). */
async function simulate(pool: Pool): Promise<Record<string, unknown[]>> {
  const rng = mulberry32(SEED);
  const int = (n: number) => Math.floor(rng() * n);
  const npcs = Array.from({ length: NPCS }, () => uuidFrom(rng));
  const players = Array.from({ length: PLAYERS }, () => uuidFrom(rng));
  for (const [i, id] of npcs.entries()) await insertNpc(pool, { id, first_name: `Sim${i}` });
  for (const [i, id] of players.entries()) {
    await pool.query(`INSERT INTO citizens (id, kind, first_name, qbox_citizenid) VALUES ($1, 'player', 'Jogador', $2)`, [id, `SIM${i}`]);
  }

  for (let day = 0; day < DAYS; day++) {
    const dayStart = T0.getTime() + day * DAY;
    // atos: sujeito NPC, objeto jogador (com carma) ou outro NPC; instantes fora de ordem de propósito
    for (let k = 0; k < ACTS_PER_DAY; k++) {
      const subject = npcs[int(NPCS)]!;
      const toPlayer = rng() < 0.6;
      let object = toPlayer ? players[int(PLAYERS)]! : npcs[int(NPCS)]!;
      if (object === subject) object = npcs[(npcs.indexOf(subject) + 1) % NPCS]!;
      const act = ACTS[int(ACTS.length)]!;
      const intensity = 1 + int(ACT_RULES[act].cap);
      const at = new Date(dayStart + int(DAY));
      const key = `sim:${day}:${k}`;
      await withTransaction(pool, async (c) => {
        await lockCitizens(c, [subject]);
        await writeEntry(c, cfg, {
          subject,
          object,
          kind: act,
          source: 'speech',
          idempotencyKey: `${key}:eff`,
          causedBy: `msg:${key}`,
          at,
          delta: (cur, temp) => actDelta(act, intensity, 1, temp, cur),
        });
        if (toPlayer) await writeKarma(c, cfg, { actor: object, kind: act, weight: ACT_RULES[act].karma, idempotencyKey: `${key}:karma`, causedBy: `msg:${key}`, at });
      });
    }
    // compromissos: credor NPC, devedor jogador; metade cumprida no dia, o resto quebra no prazo
    for (let k = 0; k < COMMITMENTS_PER_DAY; k++) {
      const creditor = npcs[int(NPCS)]!;
      const debtor = players[int(PLAYERS)]!;
      const at = new Date(dayStart + int(12) * HOUR);
      const key = `simc:${day}:${k}`;
      const id = await withTransaction(pool, (c) =>
        createCommitment(c, cfg, {
          creditor,
          debtor,
          object: { kind: 'pay', amount_cents: 100 * (1 + int(50)), to_ref: 'npc', deadline: 'today' },
          idempotencyKey: key,
          causedBy: `msg:${key}`,
          at,
          debtorLabel: 'Ele',
          eventId: key,
        }),
      );
      const kept = rng() < 0.5;
      await withTransaction(pool, (c) =>
        resolveCommitment(c, cfg, {
          commitmentId: id!,
          outcome: kept ? 'kept' : 'broken',
          verifiedBy: kept ? `ledger:${key}` : `deadline:${id}`,
          at: kept ? new Date(at.getTime() + HOUR) : new Date(dayStart + DAY),
        }),
      );
    }
    // toda semana o admin ajusta o temperamento de um NPC (entradas rebase)
    if (day % 7 === 6) {
      const who = npcs[int(NPCS)]!;
      await withTransaction(pool, (c) => setTemperamentOverride(c, cfg, who, { temper: int(100) }, `admin:sim:${day}`, new Date(dayStart + DAY - HOUR)));
    }
  }
  // poda forçada pelo tempo: os 10 primeiros NPCs, muito depois do fim; dois voltam a falar
  const late = new Date(T0.getTime() + (DAYS + cfg.pruneAfterD + 10) * DAY);
  for (const s of npcs.slice(0, 10)) await withTransaction(pool, (c) => pruneSubject(c, cfg, s, late));
  for (const s of npcs.slice(0, 2)) {
    const { rows } = await pool.query<{ object_id: string }>(
      `SELECT object_id FROM relationship_entries WHERE subject_id = $1 ORDER BY seq LIMIT 1`,
      [s],
    );
    if (!rows[0]) continue;
    await withTransaction(pool, async (c) => {
      await lockCitizens(c, [s]);
      await writeEntry(c, cfg, {
        subject: s,
        object: rows[0]!.object_id,
        kind: 'thanks',
        source: 'speech',
        idempotencyKey: `sim:late:${s}`,
        causedBy: `msg:late:${s}`,
        at: new Date(late.getTime() + HOUR),
        delta: (cur, temp) => actDelta('thanks', 1, 1, temp, cur),
      });
    });
  }

  // ids de compromisso vêm do banco (gen_random_uuid): no retrato, viram a chave de idempotência
  const { rows: ids } = await pool.query<{ id: string; idempotency_key: string }>('SELECT id, idempotency_key FROM commitments');
  const byId = new Map(ids.map((r) => [r.id, r.idempotency_key]));
  const norm = (rows: unknown[]) =>
    JSON.parse(JSON.stringify(rows).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (u) => byId.get(u) ?? u)) as unknown[];
  // ordem pelo conteúdo normalizado (a ordem por chave do banco dependeria dos ids sorteados por ele)
  const q = async (sql: string) =>
    norm((await pool.query(sql)).rows)
      .map((r) => [JSON.stringify(r), r] as const)
      .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
      .map(([, r]) => r);
  return {
    state: await q(
      `SELECT subject_id, object_id, affection, trust, anger, grudge, as_of_virtual, last_seq FROM relationship_state ORDER BY subject_id, object_id`,
    ),
    entries: await q(
      `SELECT seq, subject_id, object_id, kind, source, d_affection, d_trust, d_anger, d_grudge, applied_virtual, caused_by, params
         FROM relationship_entries ORDER BY seq`,
    ),
    karma: await q(`SELECT actor_id, kind, weight, caused_by, virtual_time FROM karma_entries ORDER BY idempotency_key`),
    commitments: await q(`SELECT idempotency_key, status, deadline_virtual FROM commitments ORDER BY idempotency_key`),
    events: await q(
      `SELECT c.idempotency_key, e.status, e.virtual_time FROM commitment_events e JOIN commitments c ON c.id = e.commitment_id ORDER BY c.idempotency_key`,
    ),
    memories: await q(`SELECT citizen_id, kind, content, archived, moral_weight, caused_by FROM memories ORDER BY citizen_id, caused_by, kind`),
  };
}

let a: TestDatabase;
let b: TestDatabase;

beforeAll(async () => {
  a = await createTestDatabase('relations_sim_a');
  b = await createTestDatabase('relations_sim_b');
  await runMigrations(a.pool);
  await runMigrations(b.pool);
  await warmRulesVersion(a.pool, cfg.rules);
  await warmRulesVersion(b.pool, cfg.rules);
});

afterAll(async () => {
  await a?.drop();
  await b?.drop();
});

describe('REL-14: simulação de 30 dias com 100 NPCs, por semente', () => {
  it('duas execuções → estados idênticos; replay de todos os pares = cache', async () => {
    // os dois mundos em paralelo (bancos separados): mesma semente, mesma ordem dentro de cada um
    const [first, second] = await Promise.all([simulate(a.pool), simulate(b.pool)]);
    expect(first.entries!.length).toBeGreaterThan(DAYS * ACTS_PER_DAY);
    expect(first.state!.length).toBeGreaterThan(500);
    expect(first.events).toHaveLength(DAYS * COMMITMENTS_PER_DAY);
    expect(first.entries!.some((e) => (e as { kind: string }).kind === 'rebase')).toBe(true);
    expect(first.entries!.some((e) => (e as { kind: string }).kind === 'prune')).toBe(true);
    for (const k of Object.keys(first)) expect(second[k], k).toEqual(first[k]);

    // replay de TODOS os pares (não só a amostra do job de drift)
    for (const st of first.state as Array<{ subject_id: string; object_id: string; affection: number; trust: number; anger: number; grudge: number; as_of_virtual: string }>) {
      const rebuilt = await withTransaction(a.pool, (c) => rebuildPair(c, st.subject_id, st.object_id));
      expect(rebuilt!.axes, `${st.subject_id}→${st.object_id}`).toEqual({ affection: st.affection, trust: st.trust, anger: st.anger, grudge: st.grudge });
      expect(rebuilt!.t0).toBe(Date.parse(String(st.as_of_virtual)));
    }
  });
});
