// ADR 0010 §3–§4, §8.3: temperamento, livro dos pares (entradas append-only + cache), esfriamento
// preguiçoso, replay, poda (normal e forçada), override com 'rebase' e a ordem global de travas
// (REL-20) entre o turno, o consumidor pós-COMMIT, a folha (C5) e o ledger.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, withTransaction, type Pool, type PoolClient } from '../src/db.js';
import { lockNpcForEmployment } from '../src/domain/employment/contracts.js';
import { ensureCitizenAccount, issueFromWorld, postTransaction } from '../src/domain/ledger/index.js';
import {
  applyPairEvents,
  checkDrift,
  DEFAULT_REL_CONFIG,
  actDelta,
  applyDelta,
  decay,
  deriveTemperament,
  halfLifeMs,
  toPoints,
  ZERO,
  effectiveTemperament,
  eventDelta,
  lockCitizens,
  MILLI,
  pruneSubject,
  readPair,
  rebuildPair,
  RelationshipEventConsumer,
  restAxes,
  setTemperamentOverride,
  SOURCE_EFFECTS,
  warmRulesVersion,
  writeEntry,
  type PairEvent,
  type RelConfig,
} from '../src/domain/relations/index.js';
import { toneOf } from '../src/domain/agent/index.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-03-02T12:00:00.000Z');
const cfg: RelConfig = DEFAULT_REL_CONFIG;

let db: TestDatabase;
let wide: Pool;

async function npc(cols: Record<string, unknown> = {}): Promise<string> {
  return insertNpc(db.pool, { first_name: 'Rel', ...cols });
}

async function player(): Promise<string> {
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1) RETURNING id`,
    [`P${randomUUID().slice(0, 8)}`],
  );
  return rows[0]!.id;
}

/** Escrita como o turno faz: trava o cidadão sujeito, depois o par. */
function speak(subject: string, object: string, points: { anger?: number; affection?: number; trust?: number }, at: Date, key = randomUUID(), pool: Pool = db.pool) {
  return withTransaction(pool, async (client) => {
    await lockCitizens(client, [subject]);
    return writeEntry(client, cfg, {
      subject,
      object,
      kind: 'insult',
      source: 'speech',
      idempotencyKey: `test:${key}`,
      causedBy: `msg:${key}`,
      at,
      delta: (_c, temp) => eventDelta(points, temp),
    });
  });
}

async function stateOf(s: string, o: string) {
  const { rows } = await db.pool.query('SELECT affection, trust, anger, grudge, as_of_virtual, last_seq FROM relationship_state WHERE subject_id = $1 AND object_id = $2', [s, o]);
  return rows[0];
}

async function entries(s: string, o: string) {
  const { rows } = await db.pool.query<{ kind: string; params: Record<string, unknown> | null; source: string }>(
    'SELECT kind, source, params FROM relationship_entries WHERE subject_id = $1 AND object_id = $2 ORDER BY seq',
    [s, o],
  );
  return rows;
}

async function deadlocks(): Promise<number> {
  await db.pool.query('SELECT pg_stat_clear_snapshot()');
  const { rows } = await db.pool.query<{ d: string }>('SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()');
  return Number(rows[0]!.d);
}

beforeAll(async () => {
  db = await createTestDatabase('relations');
  await runMigrations(db.pool);
  await warmRulesVersion(db.pool, cfg.rules);
  wide = createPool(db.url, 16);
});

afterAll(async () => {
  await wide?.end();
  await db?.drop();
});

describe('temperamento (§3)', () => {
  it('REL-01: função pura do citizen_id; rebaixar e repromover não muda nada; override só nos traços dados', async () => {
    const id = await npc();
    const a = deriveTemperament(id, 1);
    expect(deriveTemperament(id, 1)).toEqual(a);
    for (const k of ['temper', 'grudge', 'loyalty', 'warmth', 'trust_baseline'] as const) expect(a[k]).toBeGreaterThanOrEqual(0);
    await db.pool.query(`UPDATE citizens SET population_tier = 'aggregate' WHERE id = $1`, [id]).catch(() => undefined);
    await db.pool.query(`UPDATE citizens SET population_tier = 'individual' WHERE id = $1`, [id]).catch(() => undefined);
    const { rows } = await db.pool.query('SELECT traits FROM citizens WHERE id = $1', [id]);
    expect(effectiveTemperament(id, 1, rows[0].traits)).toEqual(a);
    expect(effectiveTemperament(id, 1, { temperament: { v: 1, temper: 99 } })).toEqual({ ...a, temper: 99 });
    // versão diferente = outra derivação
    expect(deriveTemperament(id, 2)).not.toEqual(a);
  });
});

describe('esfriamento por temperamento (§3.3, puro)', () => {
  const base = deriveTemperament('00000000-0000-4000-8000-000000000001', 1);
  it('REL-02: o mesmo insulto 2 deixa o explosivo (temper 90) com mais raiva, que cai mais rápido', () => {
    const calm = { ...base, temper: 10 };
    const hot = { ...base, temper: 90 };
    const a = actDelta('insult', 2, 1, calm, ZERO).anger;
    const b = actDelta('insult', 2, 1, hot, ZERO).anger;
    expect(b).toBeGreaterThan(a);
    expect(halfLifeMs('anger', hot, cfg.rules)).toBeLessThan(halfLifeMs('anger', calm, cfg.rules));
  });

  it('REL-04: três insultos (intensidade 3) e 30 dias: o rancoroso fica resentful; o que esquece rápido, none', () => {
    const grudgeAfter = (grudge: number) => {
      const temp = { ...base, temper: 90, grudge };
      let v = ZERO;
      for (let i = 0; i < 3; i++) v = applyDelta(v, actDelta('insult', 3, 1, temp, v));
      return toneOf(toPoints(decay(v, temp, cfg.rules, 0, 30 * DAY))).grudge;
    };
    expect(grudgeAfter(95)).toBe('resentful');
    expect(grudgeAfter(5)).toBe('none');
  });
});

describe('livro dos pares (§4)', () => {
  it('REL-03: raiva lida em t0 + 1 meia-vida = metade, sem gravar; 1ª entrada grava os traços em params', async () => {
    const s = await npc();
    const o = await player();
    await speak(s, o, { anger: 40 }, T0);
    const [first] = await entries(s, o);
    expect(first!.params).toMatchObject({ temperament: { v: 1 } });
    const temp = deriveTemperament(s, 1);
    const h = cfg.rules.angerHalfLifeH * HOUR * (1.5 - temp.temper / 100);
    const r = await withTransaction(db.pool, (c) => readPair(c, cfg, s, o, new Date(T0.getTime() + h)));
    expect(Math.abs(r.axes.anger - eventDelta({ anger: 40 }, temp).anger / 2)).toBeLessThanOrEqual(1);
  });

  it('REL-03: ler não grava nada (nem entrada nem cache)', async () => {
    const s = await npc();
    const o = await player();
    await speak(s, o, { anger: 30, affection: -5 }, T0);
    const before = await stateOf(s, o);
    const n = (await entries(s, o)).length;
    await withTransaction(db.pool, (c) => readPair(c, cfg, s, o, new Date(T0.getTime() + 5 * DAY)));
    expect(await stateOf(s, o)).toEqual(before);
    expect(await entries(s, o)).toHaveLength(n);
    // par inexistente: o repouso do sujeito, sem criar linha
    const none = await withTransaction(db.pool, (c) => readPair(c, cfg, s, randomUUID(), T0));
    expect(none).toEqual({ axes: restAxes(deriveTemperament(s, 1)), exists: false });
  });

  it('REL-14: replay das entradas = cache, com entrada fora de ordem aplicada em max(t0, t); mesma chave não duplica', async () => {
    const s = await npc();
    const o = await player();
    const key = randomUUID();
    await speak(s, o, { anger: 20 }, T0, key);
    await speak(s, o, { anger: 20 }, T0, key); // idempotente
    await speak(s, o, { affection: 6, trust: 3 }, new Date(T0.getTime() + 3 * HOUR));
    await speak(s, o, { anger: 10 }, new Date(T0.getTime() + 1 * HOUR)); // atrasada: aplica em t0 do par
    expect(await entries(s, o)).toHaveLength(3);
    const st = await stateOf(s, o);
    const rebuilt = await withTransaction(db.pool, (c) => rebuildPair(c, s, o));
    expect(rebuilt!.axes).toEqual({ affection: st.affection, trust: st.trust, anger: st.anger, grudge: st.grudge });
    expect(rebuilt!.t0).toBe(new Date(T0.getTime() + 3 * HOUR).getTime());
    expect((await withTransaction(db.pool, (c) => checkDrift(c, 1000))).drift).toBe(0);
  });

  it('entradas são append-only (UPDATE/DELETE recusados pelo banco)', async () => {
    const s = await npc();
    const o = await player();
    await speak(s, o, { anger: 5 }, T0);
    await expect(db.pool.query('UPDATE relationship_entries SET d_anger = 0 WHERE subject_id = $1', [s])).rejects.toThrow();
    await expect(db.pool.query('DELETE FROM relationship_entries WHERE subject_id = $1', [s])).rejects.toThrow();
  });
});

describe('poda (§4.6)', () => {
  it('REL-15: par apagado e antigo é podado (entrada prune com resíduo, cache apagado); quem voltar retoma do resíduo', async () => {
    const s = await npc();
    const o = await player();
    await speak(s, o, { affection: 3 }, T0);
    const later = new Date(T0.getTime() + (cfg.pruneAfterD + 400) * DAY);
    const n = await withTransaction(db.pool, (c) => pruneSubject(c, cfg, s, later));
    expect(n).toBe(1);
    expect(await stateOf(s, o)).toBeUndefined();
    const all = await entries(s, o);
    expect(all.at(-1)).toMatchObject({ kind: 'prune', source: 'prune', params: { forced: false } });
    // volta a interagir: começa do resíduo (≈ repouso), não do zero absoluto nem do valor antigo
    await speak(s, o, { anger: 10 }, new Date(later.getTime() + HOUR));
    const st = await stateOf(s, o);
    expect(st.anger).toBe(eventDelta({ anger: 10 }, deriveTemperament(s, 1)).anger);
    expect(Math.abs(st.affection)).toBeLessThan(cfg.pruneEpsilon * MILLI);
    expect((await withTransaction(db.pool, (c) => checkDrift(c, 1000))).drift).toBe(0);
  });

  it('par com raiva recente não é podado', async () => {
    const s = await npc();
    const o = await player();
    await speak(s, o, { anger: 50 }, T0);
    expect(await withTransaction(db.pool, (c) => pruneSubject(c, cfg, s, new Date(T0.getTime() + DAY)))).toBe(0);
  });

  it('REL-31: teto de pares por sujeito → poda forçada do mais apagado, com resíduo retomado (grudge preservado)', async () => {
    const small: RelConfig = { ...cfg, maxPairsPerSubject: 2 };
    const s = await npc();
    const [a, b, c] = [await player(), await player(), await player()];
    const write = (o: string, points: object, at: Date) =>
      withTransaction(db.pool, async (cl) => {
        await lockCitizens(cl, [s]);
        return writeEntry(cl, small, { subject: s, object: o, kind: 'x', source: 'speech', idempotencyKey: randomUUID(), causedBy: 'msg:x', at, delta: () => ({ affection: 0, trust: 0, anger: 0, grudge: 0, ...points }) });
      });
    await write(a, { grudge: 30 * MILLI, anger: 1 * MILLI }, T0); // marcante: rancor
    await write(b, { affection: 1 * MILLI }, T0); // apagado
    await write(c, { anger: 20 * MILLI }, new Date(T0.getTime() + HOUR)); // 3º par: força a poda
    expect(await stateOf(s, b)).toBeUndefined();
    expect((await entries(s, b)).at(-1)).toMatchObject({ kind: 'prune', params: { forced: true } });
    expect(await stateOf(s, a)).toBeDefined();
    // o podado volta: retoma do resíduo
    await write(b, { trust: 1 * MILLI }, new Date(T0.getTime() + 2 * HOUR));
    const st = await stateOf(s, b);
    expect(st.affection).toBeGreaterThan(0);
  });
});

describe('override de temperamento (§3.4)', () => {
  it('REL-28: override com causa seed:/admin: grava rebase em cada par; replay = cache; outra causa é recusada', async () => {
    const s = await npc();
    const o = await player();
    await speak(s, o, { anger: 40 }, T0);
    await expect(withTransaction(db.pool, (c) => setTemperamentOverride(c, cfg, s, { temper: 90 }, 'job:x', T0))).rejects.toThrow(/seed: ou admin:/);
    const r = await withTransaction(db.pool, (c) => setTemperamentOverride(c, cfg, s, { temper: 90 }, 'admin:teste', new Date(T0.getTime() + HOUR)));
    expect(r).toEqual({ rebased: 1 });
    expect((await entries(s, o)).at(-1)).toMatchObject({ kind: 'rebase', source: 'rebase', params: { temperament: { temper: 90 } } });
    await speak(s, o, { anger: 5 }, new Date(T0.getTime() + 2 * HOUR));
    const st = await stateOf(s, o);
    const rebuilt = await withTransaction(db.pool, (c) => rebuildPair(c, s, o));
    expect(rebuilt!.axes).toEqual({ affection: st.affection, trust: st.trust, anger: st.anger, grudge: st.grudge });
    expect(rebuilt!.temp.temper).toBe(90);
    // o mesmo override de novo não grava outro rebase
    expect(await withTransaction(db.pool, (c) => setTemperamentOverride(c, cfg, s, { temper: 90 }, 'admin:teste', new Date(T0.getTime() + 3 * HOUR)))).toEqual({ rebased: 0 });
    // esfriamento depois do rebase usa os traços novos
    const temp = rebuilt!.temp;
    const d = decay(rebuilt!.axes, temp, cfg.rules, rebuilt!.t0, rebuilt!.t0 + HOUR);
    expect(d.anger).toBeLessThan(rebuilt!.axes.anger);
  });
});

describe('consumidor pós-COMMIT (§4.4)', () => {
  it('aplica fatos uma vez só (chave por causa e par), na ordem cidadãos → pares', async () => {
    const s1 = await npc();
    const s2 = await npc();
    const boss = await player();
    const evs: PairEvent[] = [
      { subject: s2, object: boss, kind: 'period_paid', source: 'economy', causedBy: `contract:${randomUUID()}:period:1`, points: SOURCE_EFFECTS.period_paid },
      { subject: s1, object: boss, kind: 'period_failed', source: 'economy', causedBy: `contract:${randomUUID()}:period:1`, points: SOURCE_EFFECTS.period_failed },
    ];
    expect(await withTransaction(db.pool, (c) => applyPairEvents(c, cfg, evs, T0))).toBe(2);
    expect(await withTransaction(db.pool, (c) => applyPairEvents(c, cfg, evs, T0))).toBe(0);
    expect((await stateOf(s1, boss)).anger).toBe(eventDelta({ anger: 5 }, deriveTemperament(s1, 1)).anger);
    expect((await stateOf(s2, boss)).affection).toBe(eventDelta({ affection: 2 }, deriveTemperament(s2, 1)).affection);
  });

  it('drain sem fatos pendentes não grava nada; drift sem divergência não alerta', async () => {
    const consumer = new RelationshipEventConsumer({ pool: db.pool, cfg, now: async () => T0, logger });
    const r = await consumer.drain({ prune: false, drift: true });
    expect(r).toEqual({ applied: 0, pruned: 0, drift: 0 });
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM world_events WHERE type = 'relationship.drift'`);
    expect(rows[0].n).toBe(0);
  });
});

describe('REL-20: ordem global de travas (cidadãos → pares → contas)', () => {
  it('turnos, consumidor, folha (lockNpcForEmployment + contas) e ledger cruzados: 0 deadlocks, nenhuma falha', async () => {
    const npcs = [await npc(), await npc(), await npc(), await npc()];
    const players = [await player(), await player(), await player()];
    const accounts = new Map<string, string>();
    for (const id of [...npcs, ...players]) {
      const acc = await ensureCitizenAccount(db.pool, id);
      accounts.set(id, acc.id);
      await issueFromWorld(db.pool, {
        idempotency_key: `rel20:fund:${id}`,
        description: 'fundo',
        caused_by: 'seed:teste',
        virtual_time: T0.toISOString(),
        account: { account_id: acc.id },
        amount_cents: 10_000_000,
      });
    }
    const before = await deadlocks();
    const pick = <T,>(xs: readonly T[], i: number) => xs[i % xs.length]!;
    const ROUNDS = 25;
    const turn = (i: number) => speak(pick(npcs, i), pick(players, i * 7), { anger: 1 }, new Date(T0.getTime() + i * 1000), randomUUID(), wide);
    const consumer = (i: number) =>
      withTransaction(wide, (c) =>
        applyPairEvents(
          c,
          cfg,
          [3, 1, 2, 0].map((k) => ({
            subject: pick(npcs, i + k),
            object: pick(players, i + k),
            kind: 'period_paid',
            source: 'economy' as const,
            causedBy: `contract:${randomUUID()}:period:${i}`,
            points: SOURCE_EFFECTS.period_paid,
          })),
          new Date(T0.getTime() + i * 1000),
        ),
      );
    // Folha: trava o NPC (cidadão) e lança nas contas, na mesma transação. Nunca toca par.
    const payroll = (i: number) =>
      withTransaction(wide, async (c) => {
        const n = pick(npcs, i * 3);
        await lockNpcForEmployment(c, n);
        await postTransaction(c, {
          idempotency_key: `rel20:pay:${randomUUID()}`,
          description: 'salário',
          caused_by: 'test:payroll',
          virtual_time: T0.toISOString(),
          entries: [
            { account_id: accounts.get(pick(players, i))!, amount_cents: -100 },
            { account_id: accounts.get(n)!, amount_cents: 100 },
          ],
        });
      });
    const ledger = (i: number) =>
      postTransaction(wide, {
        idempotency_key: `rel20:tx:${randomUUID()}`,
        description: 'transferência',
        caused_by: 'test:ledger',
        virtual_time: T0.toISOString(),
        entries: [
          { account_id: accounts.get(pick(npcs, i + 1))!, amount_cents: -50 },
          { account_id: accounts.get(pick(players, i + 2))!, amount_cents: 50 },
        ],
      });
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < ROUNDS; i++) jobs.push(turn(i), consumer(i), payroll(i), ledger(i));
    const results = await Promise.allSettled(jobs);
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => String(r.reason?.code ?? r.reason));
    expect(failures).toEqual([]);
    expect(await deadlocks()).toBe(before);
    expect((await withTransaction(db.pool, (c) => checkDrift(c, 1000))).drift).toBe(0);
  });

  it('a transação da folha/ledger não segura trava de relationship_state; a do turno não segura conta', async () => {
    const n = await npc();
    const p = await player();
    const accN = (await ensureCitizenAccount(db.pool, n)).id;
    const accP = (await ensureCitizenAccount(db.pool, p)).id;
    await issueFromWorld(db.pool, { idempotency_key: `rel20b:${p}`, description: 'fundo', caused_by: 'seed:teste', virtual_time: T0.toISOString(), account: { account_id: accP }, amount_cents: 100_000 });
    const relLocks = async (pid: number) => {
      const { rows } = await db.pool.query<{ rel: string }>(
        `SELECT DISTINCT c.relname AS rel FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = $1`,
        [pid],
      );
      return rows.map((r) => r.rel);
    };
    const holdOpen = async (fn: (c: PoolClient) => Promise<void>) => {
      const client = await wide.connect();
      try {
        await client.query('BEGIN');
        await fn(client);
        const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        const rels = await relLocks(pid);
        await client.query('ROLLBACK');
        return rels;
      } finally {
        client.release();
      }
    };
    const payrollRels = await holdOpen(async (c) => {
      await lockNpcForEmployment(c, n);
      await postTransaction(c, {
        idempotency_key: `rel20b:pay:${randomUUID()}`,
        description: 'salário',
        caused_by: 'test:payroll',
        virtual_time: T0.toISOString(),
        entries: [
          { account_id: accP, amount_cents: -100 },
          { account_id: accN, amount_cents: 100 },
        ],
      });
    });
    expect(payrollRels.filter((r) => r.startsWith('relationship_'))).toEqual([]);
    const turnRels = await holdOpen(async (c) => {
      await lockCitizens(c, [n]);
      await writeEntry(c, cfg, { subject: n, object: p, kind: 'insult', source: 'speech', idempotencyKey: randomUUID(), causedBy: 'msg:x', at: T0, delta: () => ({ affection: 0, trust: 0, anger: MILLI, grudge: 0 }) });
    });
    expect(turnRels).toContain('relationship_state');
    expect(turnRels.filter((r) => r.startsWith('ledger_') || r === 'accounts')).toEqual([]);
  });
});
