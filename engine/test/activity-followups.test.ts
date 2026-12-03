// Follow-ups de desempenho e robustez das camadas (revisão do #46, ADR 0007 §7c):
// - posições dos jogadores: última de cada um, da janela, lida uma vez por passada;
// - presença física "desconhecida" (sem sinal da ponte, sem tarefa e sem indício de entidade perto de
//   jogador) com evento e alerta;
// - ordem de travas cidadão → camada entre a T2 do plano da camada B e o gatilho de posição.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ActivityService,
  ActivityWorker,
  PassCache,
  latestPlayerPositions,
  loadActivityConfig,
  planDueEventId,
  readSignals,
  type ActivityConfig,
} from '../src/activity/index.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { withTransaction } from '../src/db.js';
import { moveCitizen } from '../src/domain/citizens/repository.js';
import { routineStep, runRoutineTick } from '../src/domain/routine/handler.js';
import { createPgRoutineGuards, readPresence } from '../src/domain/routine/guards.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 180_000 });

const logger = pino({ level: 'silent' });
const VT0 = new Date('2026-03-02T08:00:00.000Z'); // segunda-feira
const MIN = 60_000;
const CARLOS = SEED_IDS.citizens.carlos;
const MARTA = SEED_IDS.citizens.marta;

interface World {
  db: TestDatabase;
  clock: { t: Date; now(): Date };
  cfg: ActivityConfig;
  svc: ActivityService;
}

const worlds: TestDatabase[] = [];
afterEach(async () => {
  for (const db of worlds.splice(0)) await db.drop();
});

async function makeWorld(over: Partial<ActivityConfig> = {}): Promise<World> {
  const db = await createTestDatabase('actfu');
  worlds.push(db);
  await runMigrations(db.pool);
  await db.pool.query('UPDATE world_clock SET virtual_time = $1', [VT0]);
  await seedCarlos(db.pool);
  const clock = { t: VT0, now() { return this.t; } };
  const cfg: ActivityConfig = { ...loadActivityConfig({}), instanceId: 'inst-fu', bEnabled: true, workers: { A: 4, B: 2, C: 4 }, ...over };
  const svc = new ActivityService({ pool: db.pool, clock, cfg, logger });
  svc.register(new TickRegistry(), new EventHandlerRegistry());
  return { db, clock, cfg, svc };
}

/** player.position direto no banco (id, recebido e hora virtual escolhidos pelo teste). */
async function position(w: World, citizenid: string, x: number, y: number, vt: Date): Promise<void> {
  await w.db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at)
     VALUES ($1, 'player.position', $2, $3, $3, $3)`,
    [randomUUID(), JSON.stringify({ citizenid, coords: { x, y, z: 30 }, heading: 0 }), vt],
  );
}

/** npc.entity.state direto no banco, recebido há `agoMin` minutos reais, nas coords dadas. */
async function entityState(w: World, citizenId: string, state: string, agoMin: number, coords = { x: 0, y: 0, z: 0 }): Promise<string> {
  const id = randomUUID();
  await w.db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at)
     VALUES ($1, 'npc.entity.state', $2, now() - make_interval(mins => $3), $4, now() - make_interval(mins => $3))`,
    [id, JSON.stringify({ citizen_id: citizenId, task_id: randomUUID(), state, coords, heading: 0 }), agoMin, w.clock.t],
  );
  return id;
}

/** player.position recebido há `agoMin` minutos reais (a presença olha a hora de recebimento). */
async function positionAgo(w: World, citizenid: string, coords: { x: number; y: number; z: number }, agoMin: number): Promise<void> {
  await w.db.pool.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at)
     VALUES ($1, 'player.position', $2, now() - make_interval(mins => $3), $4, now() - make_interval(mins => $3))`,
    [randomUUID(), JSON.stringify({ citizenid, coords, heading: 0 }), agoMin, w.clock.t],
  );
}

async function count(w: World, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await w.db.pool.query<{ n: string }>(sql, params);
  return Number(rows[0]!.n);
}

// ===========================================================================
// Posições dos jogadores
// ===========================================================================

describe('posições dos jogadores: última de cada um, da janela, uma leitura por passada', () => {
  it('varredura solta: dois jogadores, só a posição mais recente de cada; fora da janela não conta', async () => {
    const w = await makeWorld();
    const window = new Date(VT0.getTime() - 10 * MIN);
    // A: muitas posições, a última em (100, 0). B: última posição antes da janela.
    for (let i = 0; i < 50; i++) await position(w, 'QBXA', 5000 + i, 0, new Date(VT0.getTime() - (50 - i) * 1000));
    await position(w, 'QBXA', 100, 0, VT0);
    await position(w, 'QBXB', -100, 0, new Date(VT0.getTime() - 30 * MIN));
    expect(await latestPlayerPositions(w.db.pool, window)).toEqual([{ x: 100, y: 0 }]);

    // B volta: posição nova, dentro da janela.
    await position(w, 'QBXB', -200, 50, new Date(VT0.getTime() - MIN));
    const got = await latestPlayerPositions(w.db.pool, window);
    expect(got).toHaveLength(2);
    expect(got).toEqual(expect.arrayContaining([{ x: 100, y: 0 }, { x: -200, y: 50 }]));
  });

  it('a consulta usa o índice da 0009 (Index Scan), sem varrer as posições', async () => {
    const w = await makeWorld();
    await w.db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, received_at)
       SELECT gen_random_uuid(), 'player.position',
              jsonb_build_object('citizenid', 'QBXA', 'coords', jsonb_build_object('x', s, 'y', 0, 'z', 0), 'heading', 0),
              $1::timestamptz - make_interval(secs => 5000 - s), $1::timestamptz - make_interval(secs => 5000 - s),
              $1::timestamptz - make_interval(secs => 5000 - s)
         FROM generate_series(1, 5000) s`,
      [VT0],
    );
    await w.db.pool.query('ANALYZE world_events');
    const client = await w.db.pool.connect();
    try {
      // Captura o plano da consulta real (EXPLAIN do texto que latestPlayerPositions manda).
      const orig = client.query.bind(client);
      let plan = '';
      (client as unknown as { query: unknown }).query = async (text: string, params: unknown[]) => {
        const r = await orig(`EXPLAIN (ANALYZE, BUFFERS) ${text}`, params);
        plan = r.rows.map((x: Record<string, string>) => x['QUERY PLAN']).join('\n');
        return orig(text, params);
      };
      const got = await latestPlayerPositions(client, new Date(VT0.getTime() - 10 * MIN));
      expect(got).toEqual([{ x: 5000, y: 0 }]);
      expect(plan).toContain('world_events_player_position_idx');
      expect(plan).not.toMatch(/Seq Scan on world_events/);
      // Lê poucas páginas: o custo não cresce com as 5000 posições.
      const hit = Number(/shared hit=(\d+)/.exec(plan)?.[1] ?? '0');
      expect(hit).toBeLessThan(50);
    } finally {
      client.release();
    }
  });

  it('PassCache: uma leitura por passada mesmo com o relógio andando; cada job filtra pela própria janela', async () => {
    const w = await makeWorld();
    await position(w, 'QBXA', 0, 0, VT0);
    const pass = new PassCache(w.db.pool);
    const client = await w.db.pool.connect();
    try {
      // Relógio de produção: cada job lê um `now` diferente (revisão do #61).
      let i = 0;
      for (const id of [CARLOS, MARTA, SEED_IDS.citizens.lucas]) {
        const s = await readSignals(client, id, new Date(VT0.getTime() + ++i * 137), w.cfg, pass);
        expect(s.nearestPlayerM).not.toBeNull();
      }
      expect(pass.reads).toBe(1);
      // Mais tarde que a janela do chat: a mesma leitura serve, e a posição de VT0 já não conta.
      const late = await readSignals(client, CARLOS, new Date(VT0.getTime() + w.cfg.chatWindowMs + MIN), w.cfg, pass);
      expect(late.nearestPlayerM).toBeNull();
      expect(pass.reads).toBe(1);
      // Passada nova: lê de novo.
      const next = new PassCache(w.db.pool);
      await readSignals(client, CARLOS, VT0, w.cfg, next);
      expect(next.reads).toBe(1);
    } finally {
      client.release();
    }
  });
});

// ===========================================================================
// Presença física desconhecida
// ===========================================================================

describe('presença sem sinal: "desconhecida" depois do timeout, nunca com tarefa ativa', () => {
  const TIMEOUT = 30 * MIN;
  const PRES = { timeoutMs: TIMEOUT, nearRadiusM: 300 };

  it('materializado há 31 min sem tarefa ⇒ unknown; com sinal recente ou tarefa ativa ⇒ materialized', async () => {
    const w = await makeWorld();
    await entityState(w, CARLOS, 'materialized', 31);
    await entityState(w, MARTA, 'materialized', 5);
    const p = await readPresence(w.db.pool, [CARLOS, MARTA, SEED_IDS.citizens.lucas], PRES);
    expect(p.get(CARLOS)!.presence).toBe('unknown');
    expect(p.get(MARTA)!.presence).toBe('materialized');
    expect(p.get(SEED_IDS.citizens.lucas)!.presence).toBe('none');

    // Tarefa ativa (mesmo pendente): nunca vira desconhecido.
    await w.db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, status, deadline_virtual)
       VALUES ('DRIVE_TO', true, $1, 'test:act', 'pending', '2026-03-03T00:00:00Z')`,
      [CARLOS],
    );
    expect((await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS)!.presence).toBe('materialized');

    // Último sinal "dematerialized", por mais velho que seja: dematerialized.
    await entityState(w, MARTA, 'dematerialized', 600);
    expect((await readPresence(w.db.pool, [MARTA], PRES)).get(MARTA)!.presence).toBe('dematerialized');
  });

  it('a rotina volta a agir sobre o desconhecido e continua parada para o materializado com sinal', async () => {
    const w = await makeWorld();
    const guards = createPgRoutineGuards(PRES);
    const step = (id: string) =>
      withTransaction(w.db.pool, (c) => routineStep(c, id, { virtualTime: VT0, causedBy: `test:${randomUUID()}`, log: logger }, { guards }));
    await entityState(w, CARLOS, 'materialized', 31);
    await entityState(w, MARTA, 'materialized', 1);
    expect((await step(CARLOS)).skippedMaterialized).toBe(0);
    expect((await step(MARTA)).skippedMaterialized).toBe(1);
  });

  it('layer_a: um evento npc.presence_unknown e um alerta por episódio; job repetido não duplica', async () => {
    const w = await makeWorld();
    const last = await entityState(w, CARLOS, 'materialized', 45);
    const job = async (n: number) => {
      await w.db.pool.query(
        `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', $3, 'test:act')`,
        [`a:${CARLOS}:fu:${n}`, CARLOS, w.clock.t],
      );
      await w.svc.worker.drain();
    };
    await job(1);
    await job(2);
    const ev = await w.db.pool.query(`SELECT payload, caused_by FROM world_events WHERE type = 'npc.presence_unknown'`);
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].payload).toEqual({ citizen_id: CARLOS, last_event_id: last, timeout_min: 30 });
    expect(ev.rows[0].caused_by).toMatch(/^job:/);
    expect(await count(w, `SELECT count(*) AS n FROM system_alerts WHERE kind = 'physical.presence_unknown'`)).toBe(1);

    // Sinal novo e depois outro silêncio: novo episódio, novo evento.
    await entityState(w, CARLOS, 'materialized', 40);
    await job(3);
    expect(await count(w, `SELECT count(*) AS n FROM world_events WHERE type = 'npc.presence_unknown'`)).toBe(2);
  });

  it('NPC com tarefa ativa: sem evento, sem alerta, a rotina não mexe', async () => {
    const w = await makeWorld();
    await entityState(w, CARLOS, 'materialized', 120);
    await w.db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, status, deadline_virtual)
       VALUES ('PICKUP_PLAYER', true, $1, 'test:act', 'en_route', '2026-03-03T00:00:00Z')`,
      [CARLOS],
    );
    await w.db.pool.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', $3, 'test:act')`,
      [`a:${CARLOS}:fu:task`, CARLOS, w.clock.t],
    );
    await w.svc.worker.drain();
    expect(await count(w, `SELECT count(*) AS n FROM world_events WHERE type = 'npc.presence_unknown'`)).toBe(0);
    expect(await count(w, `SELECT count(*) AS n FROM system_alerts WHERE kind = 'physical.presence_unknown'`)).toBe(0);
  });

  it('B1 (revisão do #61): jogador perto das últimas coords da entidade segura a presença; longe ou velho, não', async () => {
    const w = await makeWorld();
    const at = { x: 1000, y: 2000, z: 30 };
    await entityState(w, CARLOS, 'arrived', 45, at);
    const pres = async () => (await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS)!;
    expect(await pres()).toMatchObject({ presence: 'unknown', reason: null });

    // Jogador longe (500 m): continua desconhecido.
    await positionAgo(w, 'QBXLONGE', { x: at.x + 500, y: at.y, z: 30 }, 1);
    expect((await pres()).presence).toBe('unknown');
    // Jogador perto, mas a última posição dele é velha (40 min): não conta.
    await positionAgo(w, 'QBXPERTO', { x: at.x + 20, y: at.y, z: 30 }, 40);
    expect((await pres()).presence).toBe('unknown');
    // A última posição recente do mesmo jogador, a 120 m: materializado, motivo player_near.
    await positionAgo(w, 'QBXPERTO', { x: at.x + 120, y: at.y, z: 30 }, 2);
    expect(await pres()).toMatchObject({ presence: 'materialized', reason: 'player_near' });

    // A rotina não mexe e o layer_a não avisa.
    const guards = createPgRoutineGuards(PRES);
    const step = await withTransaction(w.db.pool, (c) => routineStep(c, CARLOS, { virtualTime: VT0, causedBy: 'test:b1', log: logger }, { guards }));
    expect(step.skippedMaterialized).toBe(1);
    await w.db.pool.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', $3, 'test:act')`,
      [`a:${CARLOS}:b1`, CARLOS, w.clock.t],
    );
    await w.svc.worker.drain();
    expect(await count(w, `SELECT count(*) AS n FROM world_events WHERE type = 'npc.presence_unknown'`)).toBe(0);
    // O jogador foi embora (posição nova longe): volta a ser desconhecido.
    await positionAgo(w, 'QBXPERTO', { x: at.x + 2000, y: at.y, z: 30 }, 0);
    expect((await pres()).presence).toBe('unknown');
  });

  it('B1: estado terminal ou jogador no carro segura a presença, por mais velho que seja', async () => {
    const w = await makeWorld();
    for (const state of ['ped_dead', 'vehicle_destroyed', 'stuck', 'player_entered_vehicle']) {
      await entityState(w, CARLOS, state, 240);
      expect((await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS), state).toMatchObject({ presence: 'materialized', reason: 'holding_state' });
    }
    // Saiu do carro e a entidade ficou sem sinal: desconhecido.
    await entityState(w, CARLOS, 'player_left_vehicle', 240);
    expect((await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS)!.presence).toBe('unknown');
  });

  it('B1: dematerialize sem ok na última tarefa física, com o jogador no carro: presente, sem evento, rotina parada', async () => {
    const w = await makeWorld();
    await entityState(w, CARLOS, 'arrived', 50, { x: 10, y: 10, z: 30 });
    // Última tarefa física encerrada com o apagar recusado (passenger_aboard): é o que o
    // TaskEngine grava (ver physical-chain.test.ts). Sem player.position recente: o jogador está
    // sentado no carro e a posição dele pode não chegar.
    const old = { materialized_at_virtual: VT0.toISOString(), physical: 'none' };
    await w.db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, status, deadline_virtual, params, created_at, finished_at)
       VALUES ('PICKUP_PLAYER', true, $1, 'test:act', 'completed', '2026-03-03T00:00:00Z', $2, now() - interval '3 hours', now() - interval '3 hours'),
              ('PICKUP_PLAYER', true, $1, 'test:act', 'completed', '2026-03-03T00:00:00Z', $3, now() - interval '1 hour', now() - interval '55 minutes')`,
      [CARLOS, JSON.stringify(old), JSON.stringify({ ...old, dematerialize_failed: { detail: 'passenger_aboard', at: new Date().toISOString() } })],
    );
    expect((await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS)).toMatchObject({ presence: 'materialized', reason: 'dematerialize_failed' });

    const guards = createPgRoutineGuards(PRES);
    const step = await withTransaction(w.db.pool, (c) => routineStep(c, CARLOS, { virtualTime: VT0, causedBy: 'test:b1d', log: logger }, { guards }));
    expect(step.skippedMaterialized).toBe(1);
    await w.db.pool.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_a', $3, 'test:act')`,
      [`a:${CARLOS}:b1d`, CARLOS, w.clock.t],
    );
    await w.svc.worker.drain();
    expect(await count(w, `SELECT count(*) AS n FROM world_events WHERE type = 'npc.presence_unknown'`)).toBe(0);
    expect(await count(w, `SELECT count(*) AS n FROM system_alerts WHERE kind = 'physical.presence_unknown'`)).toBe(0);
    const client = await w.db.pool.connect();
    try {
      expect((await readSignals(client, CARLOS, VT0, w.cfg)).materialized).toBe(true);
    } finally {
      client.release();
    }

    // Tarefa física mais nova, que apagou bem: a marca antiga não segura mais.
    await w.db.pool.query(
      `INSERT INTO tasks (type, is_movement, assignee_citizen_id, caused_by, status, deadline_virtual, params, created_at, finished_at)
       VALUES ('PICKUP_PLAYER', true, $1, 'test:act', 'completed', '2026-03-03T00:00:00Z', $2, now() - interval '50 minutes', now() - interval '45 minutes')`,
      [CARLOS, JSON.stringify(old)],
    );
    expect((await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS)!.presence).toBe('unknown');
    // E o dematerialized que chega depois encerra o episódio de vez.
    await entityState(w, CARLOS, 'dematerialized', 0);
    expect((await readPresence(w.db.pool, [CARLOS], PRES)).get(CARLOS)!.presence).toBe('dematerialized');
  });

  it('camadas desligadas: o tick da rotina usa o timeout configurado e avisa uma vez', async () => {
    const w = await makeWorld();
    await entityState(w, CARLOS, 'materialized', 20);
    // Timeout de 15 min: 20 min sem sinal já é desconhecido (o padrão de 30 ainda seguraria).
    const guards = createPgRoutineGuards({ timeoutMs: 15 * MIN, nearRadiusM: 300 });
    const tick = (n: number) =>
      withTransaction(w.db.pool, (client) =>
        runRoutineTick({ client, kind: 'medium', tickNo: BigInt(n), virtualTime: VT0, causedBy: `tick:medium:${n}`, enqueueCommand: () => {}, log: logger }, { guards }),
      );
    await tick(1);
    await tick(2);
    const ev = await w.db.pool.query(`SELECT caused_by FROM world_events WHERE type = 'npc.presence_unknown'`);
    expect(ev.rows).toEqual([{ caused_by: 'tick:medium:1' }]);
    expect(await count(w, `SELECT count(*) AS n FROM system_alerts WHERE kind = 'physical.presence_unknown'`)).toBe(1);
  });

  it('relevância: presença desconhecida não conta como materializado', async () => {
    const w = await makeWorld();
    await entityState(w, CARLOS, 'materialized', 31);
    const client = await w.db.pool.connect();
    try {
      expect((await readSignals(client, CARLOS, VT0, w.cfg)).materialized).toBe(false);
      await entityState(w, CARLOS, 'materialized', 0);
      expect((await readSignals(client, CARLOS, VT0, w.cfg)).materialized).toBe(true);
    } finally {
      client.release();
    }
  });
});

// ===========================================================================
// Ordem de travas: camada B (T2) × gatilho de posição
// ===========================================================================

describe('ordem de travas cidadão → camada (camada B ligada só neste teste)', () => {
  /** Espera até alguma conexão deste banco estar parada esperando trava. */
  async function waitForLockWait(w: World, timeoutMs = 15_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const n = await count(
        w,
        `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (n > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('ninguém ficou esperando trava');
  }

  /** Deadlocks detectados neste banco (pg_stat_database; a estatística sai com atraso de até ~1 s). */
  const deadlocks = (w: World) =>
    count(w, `SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`);

  /** Muda a posição lógica da Marta por causa que não é job: (dispara o gatilho das camadas). */
  const moveMarta = (w: World) =>
    moveCitizen(w.db.pool, {
      citizenId: MARTA,
      to: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
      causedBy: 'admin:teste_travas',
      directJump: { authorizedBy: 'teste', logger },
    });

  it('T2 do plano segura o cidadão; o gatilho espera e passa depois, sem deadlock nem retentativa', async () => {
    const w = await makeWorld({ workers: { A: 0, B: 1, C: 0 } });
    // next_a_at no futuro: o gatilho de posição ATUALIZA a linha de camada (precisa da trava dela).
    await w.db.pool.query(
      `UPDATE citizen_activity SET layer = 'B', next_b_at = $2, next_a_at = $3 WHERE citizen_id = $1`,
      [MARTA, VT0, new Date(VT0.getTime() + 24 * 60 * MIN)],
    );
    const key = `b:${MARTA}:${Math.floor(VT0.getTime() / 1000)}`;
    await w.db.pool.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by) VALUES ($1, $2, 'layer_b_plan', $3, 'tick:slow:1')`,
      [key, MARTA, VT0],
    );

    const deadlocksBefore = await deadlocks(w);
    let calls = 0;
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => (locked = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const worker = new ActivityWorker({
      pool: w.db.pool,
      clock: w.clock,
      cfg: w.cfg,
      logger,
      planHooks: {
        betweenT2Locks: async () => {
          calls++;
          locked();
          await releaseP;
        },
      },
    });

    const run = worker.runOnce();
    await lockedP; // T2 já tem o cidadão; ainda não tem a linha de camada
    const mover = moveMarta(w); // trava o cidadão (espera a T2) e, no gatilho, a linha de camada
    await waitForLockWait(w);
    release();
    const [stats] = await Promise.all([run, mover]);

    expect(stats).toMatchObject({ done: 1, failed: 0, dead: 0 });
    expect(calls).toBe(1); // um deadlock (40P01) faria o withTransaction repetir a T2
    expect(await count(w, `SELECT count(*) AS n FROM agent_decisions WHERE inbound_event_id = $1`, [planDueEventId(key)])).toBe(1);
    // O gatilho rodou depois da T2: next_a_at puxado para agora.
    const { rows } = await w.db.pool.query(`SELECT next_a_at FROM citizen_activity WHERE citizen_id = $1`, [MARTA]);
    expect(rows[0].next_a_at).toEqual(VT0);
    // O mover também não caiu em deadlock (o withTransaction dele repetiria em silêncio).
    await new Promise((r) => setTimeout(r, 1500));
    expect(await deadlocks(w)).toBe(deadlocksBefore);
  });

  it('controle: a ordem antiga (camada → cidadão) com o mesmo gatilho fecha um ciclo (40P01)', async () => {
    const w = await makeWorld();
    await w.db.pool.query(`UPDATE citizen_activity SET next_a_at = $2 WHERE citizen_id = $1`, [MARTA, new Date(VT0.getTime() + 24 * 60 * MIN)]);
    const before = await deadlocks(w);
    const client = await w.db.pool.connect();
    let error: unknown;
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM citizen_activity WHERE citizen_id = $1 FOR UPDATE', [MARTA]); // camada primeiro
      const mover = moveMarta(w).catch((e: unknown) => e);
      await waitForLockWait(w);
      try {
        await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [MARTA]); // depois o cidadão
      } catch (e) {
        error = e;
      }
      await client.query('ROLLBACK');
      await mover; // vítima do deadlock, o mover repete a transação (withTransaction) e passa
      // O Postgres detectou o ciclo (40P01 numa das duas transações).
      const code = (error as { code?: string } | undefined)?.code;
      let after = await deadlocks(w);
      for (let i = 0; i < 40 && after === before; i++) {
        await new Promise((r) => setTimeout(r, 100));
        after = await deadlocks(w);
      }
      expect(code === '40P01' || after > before).toBe(true);
    } finally {
      client.release();
    }
  });
});
