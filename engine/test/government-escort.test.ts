// Escolta do governador (F5-18, etapa 2): regra de carros (limiares e verba zero), delegação do
// turno do chefe da segurança para o motorista (o Carlos, fluxo de corrida de sempre), nenhum
// lançamento no ledger (E5/E6 ok), o ciclo de vida da comitiva (planned → forming → following →
// dissolving → dissolved) e as correções da revisão do #90 (reprocessamento, dissolving, reconciliação
// tardia, teto físico, prazo renovado, travas, seed com a flag desligada).
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService, delegatedSnapshot } from '../src/agent/DecisionCommitter.js';
import type { NpcSnapshot } from '../src/domain/agent/index.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { closeCohortWeek, computeEconomyCheck, economyOptions } from '../src/domain/economy/index.js';
import { nextWeek, weekByPeriod, weekInstant } from '../src/domain/economy/weeks.js';
import {
  CHIEF_PHONE,
  ESCORT_ALIVE,
  ESCORT_CAPABILITY,
  DENSITY_RELEASED,
  ESCORT_DEMATERIALIZE_TIMEOUT_S,
  ESCORT_PASSENGER_RETRIES,
  ESCORT_FOLLOW_RETRIES,
  ESCORT_REJOIN_MAX,
  rejoinDelayS,
  EscortOccupants,
  escortOccupantPriority,
  escortRequestPriority,
  GUARD_PED_MODEL,
  GovEscort,
  STAFF_IDS,
  bindPlayerGovernor,
  closeTreasuryWeek,
  computeTreasuryCheck,
  ensureEscortSupport,
  escortCars,
  govOptions,
  securityBudget,
  seedGovernment,
  seedGovernorStaff,
  spendOf,
  fiscalParamsFor,
  initialTreasuryWeek,
  treasuryAccountId,
} from '../src/domain/government/index.js';
import { getBalance } from '../src/domain/ledger/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { stableUuid } from '../src/domain/population/random.js';
import { seedWorld } from '../src/seed/world.js';
import { PhysicalDensity, comparePriority, defaultRegionOf, type AdmitResult } from '../src/tasks/density.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
/** Seed na segunda-feira de 2027-W01; a lei fiscal do seed vale da W02 (o tesouro pula a semana parcial). */
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
/** Terça da W02, 10 h: há verba de segurança da lei do seed. */
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXGOV18';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let outbox: CommandOutbox;
let engine: TaskEngine;
let escort: GovEscort;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
/**
 * Teto físico do GovEscort registrado na outbox (o que avança a comitiva no próprio resultado). null =
 * sem teto (admite tudo); um teste que mede o teto real liga o PhysicalDensity aqui.
 */
let densityHook: { admit(client: import('pg').PoolClient, req: never, causedBy: string): Promise<AdmitResult> } | null = null;

const RULE = { threshold_a_cents: 200_000, threshold_b_cents: 800_000 };

async function online(citizenid: string): Promise<void> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid, name: 'Governador Teste', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  expect(r.rejected).toEqual([]);
}

async function sms(from: string, text: string): Promise<string> {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id,
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: from, from_number: '5551234', to_number: CHIEF_PHONE, text, has_embed: false },
    },
  ]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  return id;
}

/** Uma passada do tick da escolta, com os comandos gravados no fim da transação (como o scheduler). */
async function tick(e: GovEscort = escort): Promise<void> {
  await withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    await e.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
  });
}

async function motorcade(id: string) {
  return (await pool.query('SELECT * FROM motorcades WHERE id = $1', [id])).rows[0];
}
async function members(id: string) {
  return (
    await pool.query<{ id: string; slot: number; citizen_id: string; status: string; cmd_key: string | null }>(
      'SELECT id, slot, citizen_id, status, cmd_key FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot',
      [id],
    )
  ).rows;
}
/** Comando corrente de cada membro (pela chave). */
async function currentCommands(id: string) {
  return (
    await pool.query<{ id: string; type: string; payload: Record<string, unknown>; caused_by: string; task_id: string | null; slot: number }>(
      `SELECT b.id, b.type, b.payload, b.caused_by, b.task_id, m.slot FROM motorcade_members m
         JOIN bridge_commands b ON b.idempotency_key = m.cmd_key
        WHERE m.motorcade_id = $1 ORDER BY m.slot`,
      [id],
    )
  ).rows;
}

beforeAll(async () => {
  db = await createTestDatabase('govescort');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  const staff = await seedGovernorStaff(pool, RULES);
  expect(staff.inserted).toEqual({ citizens: 10, vehicles: 3, occupations: 10, staff: 11 });
  expect(staff.rules_inserted).toBe(true);
  // de novo: nada duplica e a regra igual não ganha linha nova
  const again = await seedGovernorStaff(pool, RULES);
  expect(again.inserted).toEqual({ citizens: 0, vehicles: 0, occupations: 0, staff: 0 });
  expect(again.rules_inserted).toBe(false);

  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  outbox = new CommandOutbox({ pool, notifier, logger });
  engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
  escort = new GovEscort({
    clock,
    logger,
    capabilities: ['escort'],
    density: { admit: async (c, req, by) => (densityHook ? densityHook.admit(c, req as never, by) : { admitted: true, region: 'los_santos' }) },
  });
  escort.register({ ticks, outbox, tasks: engine });
  const agent = new AgentService({ pool, clock, engine, logger, delegation: escort });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 2 });
  worker.register(events);

  await online(GOVERNOR);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('turno delegado: passageiro a bordo (#91)', () => {
  it('o snapshot do turno delegado mostra quem está a bordo do carro do executor, não do NPC chamado', () => {
    const base = { display_name: 'x', activity: { name: 'idle', interruptible: true }, on_shift: false, employer_citizen_id: null, reservation_wage_cents_per_day: 0 };
    const exec = { ...base, display_name: 'Motorista', aboard: { task_id: 't-exec', requester_citizen_id: 'gov' } } as unknown as NpcSnapshot;
    const addressed = { ...base, display_name: 'Chefe', aboard: { task_id: 't-outro', requester_citizen_id: 'outro' } } as unknown as NpcSnapshot;
    const self = delegatedSnapshot(exec, addressed);
    // o DecisionCommitter lê self.aboard para o passageiro_a_bordo do turno
    expect(self.aboard).toEqual({ task_id: 't-exec', requester_citizen_id: 'gov' });
    expect(self.display_name).toBe('Chefe');
  });
});

describe('regra de carros (escortCars)', () => {
  it('limiares A e B, inteiros: abaixo de A → 0, de A até antes de B → 1, a partir de B → 2', () => {
    expect(escortCars(RULE, 199_999)).toBe(0);
    expect(escortCars(RULE, 200_000)).toBe(1);
    expect(escortCars(RULE, 799_999)).toBe(1);
    expect(escortCars(RULE, 800_000)).toBe(2);
    expect(escortCars(RULE, 50_000_000)).toBe(2);
  });

  it('verba zero (ou negativa) → 0, mesmo com limiar A = 0', () => {
    expect(escortCars(RULE, 0)).toBe(0);
    expect(escortCars(RULE, -10)).toBe(0);
    expect(escortCars({ ...RULE, threshold_a_cents: 0, threshold_b_cents: 0 }, 0)).toBe(0);
    // sem custo por carro: a verba só escolhe a faixa
    expect(escortCars({ ...RULE, threshold_a_cents: 0, threshold_b_cents: 0 }, 1)).toBe(2);
  });

  it('o seed --gov dá verba de segurança na W02 (semana inicial do tesouro, ainda aberta: vale a lei)', async () => {
    const w2 = await securityBudget(pool, PLAY_VT);
    const fiscal = (await fiscalParamsFor(pool, '2027-W02'))!;
    expect(w2).toEqual({ week: '2027-W02', weekly_cents: spendOf(fiscal).security, initial_week: true, revenue_cents: null });
    expect(w2.weekly_cents).toBeGreaterThan(0);
  });

  it('semana do seed, antes da 1ª lei (W01): vale a lei da semana inicial e a escolta sai com carros', async () => {
    // O seed grava a 1ª linha de fiscal_params para a semana SEGUINTE (W02); a W01 não tem lei.
    expect(await fiscalParamsFor(pool, '2027-W01')).toBeNull();
    const first = (await fiscalParamsFor(pool, '2027-W02'))!;
    const w1 = await securityBudget(pool, SEED_VT);
    expect(w1).toEqual({ week: '2027-W01', weekly_cents: spendOf(first).security, initial_week: false, revenue_cents: null });
    expect(escortCars(RULE, w1.weekly_cents)).toBeGreaterThan(0);
    // o fechamento do tesouro não muda: nenhuma semana fechada antes da inicial
    expect(Number((await pool.query(`SELECT count(*) AS n FROM gov_treasury_weeks WHERE week < '2027-W02'`)).rows[0].n)).toBe(0);
  });

  it('ponte: a escolta depende da capacidade `escort` por nome, não do número do contrato', () => {
    expect(ESCORT_CAPABILITY).toBe('escort');
  });
});

describe('delegação e comitiva', () => {
  let motorcadeId = '';
  let chain: string[] = [];

  it('quem não é o governador: o chefe recusa (R02), nenhuma tarefa e nenhuma comitiva', async () => {
    await online('QBXOUTRO');
    const ev = await sms('QBXOUTRO', 'me busca na prefeitura');
    const d = (await pool.query('SELECT outcome, reasons, citizen_id FROM agent_decisions WHERE inbound_event_id = $1', [ev])).rows[0];
    expect(d).toMatchObject({ outcome: 'decline', reasons: ['R02_NO_ACTIVE_CONTRACT'], citizen_id: STAFF_IDS.chief });
    expect(Number((await pool.query(`SELECT count(*) AS n FROM tasks WHERE assignee_citizen_id = $1`, [CARLOS])).rows[0].n)).toBe(0);
    expect(Number((await pool.query('SELECT count(*) AS n FROM motorcades')).rows[0].n)).toBe(0);
  });

  it('o governador pede carro ao chefe: o Carlos recebe o PICKUP, o chefe responde, a comitiva sai com 2 carros e nada no ledger', async () => {
    const budget = await securityBudget(pool, PLAY_VT);
    const before = (await getBalance(pool, { account_id: await treasuryAccountId(pool) })).balance_cents;
    const ev = await sms(GOVERNOR, 'me busca na prefeitura');
    const d = (await pool.query(`SELECT id, outcome, citizen_id, reply_target->>'requester_label' AS label FROM agent_decisions WHERE inbound_event_id = $1`, [ev])).rows[0];
    // o chefe chama o governador pelo cargo (B2), não de 'chefe'
    expect(d).toMatchObject({ outcome: 'accept', citizen_id: STAFF_IDS.chief, label: 'governador' });
    const tasks = (await pool.query(`SELECT id, type, requester_citizen_id FROM tasks WHERE assignee_citizen_id = $1 ORDER BY created_at`, [CARLOS])).rows;
    expect(tasks.map((t) => t.type)).toEqual(['PICKUP_PLAYER']);
    chain = tasks.map((t) => t.id);
    // a resposta sai do número do chefe, para o governador
    const reply = (await pool.query(`SELECT payload FROM bridge_commands WHERE type = 'phone.send_message' AND payload->>'from_number' = $1`, [CHIEF_PHONE])).rows;
    expect(reply).toHaveLength(2); // a recusa ao outro jogador e esta
    expect(reply[1]!.payload).toMatchObject({ to_citizenid: GOVERNOR });

    const m = (await pool.query('SELECT * FROM motorcades WHERE decision_id = $1', [d.id])).rows[0];
    expect(m).toMatchObject({ leader_citizen_id: CARLOS, chief_citizen_id: STAFF_IDS.chief, state: 'planned', week: '2027-W02', cars: 2, chain_task_ids: chain });
    expect(Number(m.budget_cents)).toBe(budget.weekly_cents);
    expect(m.charged_cents).toBeUndefined(); // a coluna não existe mais
    // id determinístico (B4): deriva da decisão; membros, da comitiva e do slot
    expect(m.id).toBe(stableUuid(`motorcade:${d.id}`));
    motorcadeId = m.id;
    expect((await members(m.id)).map((x) => [x.slot, x.id, x.citizen_id, x.status])).toEqual([
      [1, stableUuid(`motorcade:${m.id}:slot:1`), STAFF_IDS.guard1, 'pending'],
      [2, stableUuid(`motorcade:${m.id}:slot:2`), STAFF_IDS.guard2, 'pending'],
    ]);
    // A2: nenhum lançamento da escolta; o tesouro não muda
    expect(Number((await pool.query(`SELECT count(*) AS n FROM ledger_transactions WHERE idempotency_key LIKE 'gov:escort%' OR caused_by LIKE 'motorcade:%'`)).rows[0].n)).toBe(0);
    const after = (await getBalance(pool, { account_id: await treasuryAccountId(pool) })).balance_cents;
    expect(after).toBe(before);

    // B4: reprocessar a mesma decisão (afterPlan de novo) não cria comitiva nem estende a cadeia
    const requester = (await pool.query<{ id: string }>(`SELECT id FROM citizens WHERE qbox_citizenid = $1`, [GOVERNOR])).rows[0]!.id;
    const transBefore = Number((await pool.query('SELECT count(*) AS n FROM motorcade_transitions')).rows[0].n);
    await withTransaction(pool, (c) =>
      escort.afterPlan(c, { npcId: STAFF_IDS.chief, executorId: CARLOS, requesterId: requester, decisionId: d.id, taskIds: chain, causedBy: `decision:${d.id}`, at: PLAY_VT }),
    );
    expect(Number((await pool.query('SELECT count(*) AS n FROM motorcades')).rows[0].n)).toBe(1);
    expect((await motorcade(m.id)).chain_task_ids).toEqual(chain);
    expect(Number((await pool.query('SELECT count(*) AS n FROM motorcade_transitions')).rows[0].n)).toBe(transBefore);
    // ... nem com outra decisão que traga as MESMAS tarefas (estende só o que é novo)
    const other = randomUUID();
    await withTransaction(pool, (c) =>
      escort.afterPlan(c, { npcId: STAFF_IDS.chief, executorId: CARLOS, requesterId: requester, decisionId: other, taskIds: chain, causedBy: `decision:${other}`, at: PLAY_VT }),
    );
    expect((await motorcade(m.id)).chain_task_ids).toEqual(chain);
    expect(Number((await pool.query('SELECT count(*) AS n FROM motorcade_transitions')).rows[0].n)).toBe(transBefore);
  });

  it('planned espera o carro do motorista existir no jogo; então materializa a escolta escondida perto dele', async () => {
    await tick();
    expect((await motorcade(motorcadeId)).state).toBe('planned');
    expect(await currentCommands(motorcadeId)).toEqual([]);

    // O motorista materializou (o motor de tarefas grava physical; a ponte avisa a posição).
    await pool.query(`UPDATE tasks SET params = params || '{"physical":"materialized"}'::jsonb WHERE id = $1`, [chain[0]]);
    const r = await ingestEvents({ pool, registry: events, logger, clock }, [
      {
        id: randomUUID(),
        type: 'npc.entity.state',
        occurred_at: new Date().toISOString(),
        payload: { citizen_id: CARLOS, task_id: chain[0]!, state: 'en_route', coords: { x: -200.5, y: -900.25, z: 30 }, heading: 90 },
      },
    ]);
    expect(r.rejected).toEqual([]);
    await tick();
    expect((await motorcade(motorcadeId)).state).toBe('forming');
    const cmds = await currentCommands(motorcadeId);
    expect(cmds.map((c) => c.type)).toEqual(['npc.materialize', 'npc.materialize']);
    const ms = await members(motorcadeId);
    expect(cmds[0]!.payload).toMatchObject({
      citizen_id: STAFF_IDS.guard1,
      task_id: ms[0]!.id,
      ped_model: GUARD_PED_MODEL,
      relevant_citizenid: GOVERNOR,
      // atrás do Carlos (heading 90 = virado para oeste): o 1º a 35 m, o 2º a 70 m, na direção dele
      coords: { x: -165.5, y: -900.25, z: 30 },
      heading: 90,
      vehicle: { model: 'baller', plate: 'SEG 0001' },
    });
    expect(cmds[1]!.payload).toMatchObject({ citizen_id: STAFF_IDS.guard2, coords: { x: -130.5, y: -900.25, z: 30 }, vehicle: { plate: 'SEG 0002' } });
    // fora do motor de tarefas: sem bridge_commands.task_id; causa = a comitiva
    expect(cmds.every((c) => c.task_id === null && c.caused_by === `motorcade:${motorcadeId}`)).toBe(true);
    expect(ms.map((x) => x.status)).toEqual(['materialize_sent', 'materialize_sent']);
    // mesmo tick de novo: nada duplicado
    await tick();
    expect(Number((await pool.query(`SELECT count(*) AS n FROM bridge_commands WHERE idempotency_key LIKE 'escort:%'`)).rows[0].n)).toBe(2);
  });

  it('materializados seguem em comboio no próprio resultado: o 1º atrás do Carlos, o 2º atrás do 1º (npc.escort_follow) → following', async () => {
    const [m1, m2] = await currentCommands(motorcadeId);
    // o 2º nasce primeiro: espera o resultado do 1º para não furar a fila (seguiria o Carlos)
    expect((await outbox.report(m2!.id, { status: 'ok', data: { ped_net_id: 3, vehicle_net_id: 4 } })).outcome).toBe('recorded');
    expect((await members(motorcadeId)).map((x) => x.status)).toEqual(['materialize_sent', 'materialized']);
    expect((await motorcade(motorcadeId)).state).toBe('forming');
    // o 1º nasce: os dois recebem o follow no mesmo resultado, sem esperar o tick
    expect((await outbox.report(m1!.id, { status: 'ok', data: { ped_net_id: 1, vehicle_net_id: 2 } })).outcome).toBe('recorded');
    expect((await members(motorcadeId)).map((x) => x.status)).toEqual(['follow_sent', 'follow_sent']);
    expect((await motorcade(motorcadeId)).state).toBe('following');
    // npc.entity.state de um carro de escolta não vira task.signal_ignored
    const ms = await members(motorcadeId);
    await ingestEvents({ pool, registry: events, logger, clock }, [
      {
        id: randomUUID(),
        type: 'npc.entity.state',
        occurred_at: new Date().toISOString(),
        payload: { citizen_id: STAFF_IDS.guard1, task_id: ms[0]!.id, state: 'materialized', coords: { x: -190, y: -890, z: 30 }, heading: 0 },
      },
    ]);
    expect(Number((await pool.query(`SELECT count(*) AS n FROM world_events WHERE type = 'task.signal_ignored' AND payload->>'task_id' = $1`, [ms[0]!.id])).rows[0].n)).toBe(0);

    await tick();
    expect((await motorcade(motorcadeId)).state).toBe('following');
    const cmds = await currentCommands(motorcadeId);
    expect(cmds.map((c) => c.type)).toEqual(['npc.escort_follow', 'npc.escort_follow']);
    expect(cmds[0]!.payload).toMatchObject({ citizen_id: STAFF_IDS.guard1, leader_citizen_id: CARLOS, follow_citizen_id: CARLOS, distance_m: 12, timeout_s: 3600 });
    expect(cmds[1]!.payload).toMatchObject({ citizen_id: STAFF_IDS.guard2, leader_citizen_id: CARLOS, follow_citizen_id: STAFF_IDS.guard1 });
  });

  it('a cadeia do motorista acaba → dissolving: a escolta some fora da vista (when_hidden) → dissolved', async () => {
    const follows = await currentCommands(motorcadeId);
    await withTransaction(pool, (c) => engine.cancelTasks(c, chain, 'requester_cancel', 'decision:teste'));
    await tick();
    expect((await motorcade(motorcadeId)).state).toBe('dissolving');
    const cmds = await currentCommands(motorcadeId);
    expect(cmds.map((c) => c.type)).toEqual(['npc.dematerialize', 'npc.dematerialize']);
    expect(cmds[0]!.payload).toMatchObject({ citizen_id: STAFF_IDS.guard1, mode: 'when_hidden' });
    // o escort_follow antigo volta superseded: ignorado (chave antiga)
    for (const f of follows) await outbox.report(f.id, { status: 'failed', detail: 'superseded' });
    expect((await members(motorcadeId)).map((x) => x.status)).toEqual(['dematerialize_sent', 'dematerialize_sent']);
    await tick(); // ainda esperando a ponte
    expect((await motorcade(motorcadeId)).state).toBe('dissolving');
    for (const c of cmds) await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
    await tick();
    const m = await motorcade(motorcadeId);
    expect(m.state).toBe('dissolved');
    expect(m.ended_virtual).not.toBeNull();
    expect((await members(motorcadeId)).map((x) => x.status)).toEqual(['gone', 'gone']);
    const steps = (
      await pool.query(`SELECT to_state FROM motorcade_transitions WHERE motorcade_id = $1 AND member_id IS NULL ORDER BY id`, [motorcadeId])
    ).rows.map((r) => r.to_state);
    expect(steps).toEqual(['planned', 'forming', 'following', 'dissolving', 'dissolved']);
  });

  it('com a corrida viva a escolta não se perde: líder sumido com o Carlos no jogo recebe o follow de novo; ficou para trás sai da vista e nasce de novo atrás dele', async () => {
    const ev = await sms(GOVERNOR, 'me busca na prefeitura');
    const d = (await pool.query('SELECT id, outcome FROM agent_decisions WHERE inbound_event_id = $1', [ev])).rows[0];
    expect(d.outcome).toBe('accept');
    const m = (await pool.query('SELECT id, cars, chain_task_ids FROM motorcades WHERE decision_id = $1', [d.id])).rows[0];
    expect(m.cars).toBe(2);
    // sem npc.entity.state desta cadeia: a âncora é o materialize_anchor da tarefa (sem direção: a própria posição)
    const leaderIn = (on: boolean) =>
      pool.query(
        `UPDATE tasks SET params = params || jsonb_build_object('physical', $2::text, 'materialize_anchor', '{"x":-250,"y":-950,"z":31}'::jsonb) WHERE id = ANY($1::uuid[])`,
        [m.chain_task_ids, on ? 'materialized' : 'dematerialized'],
      );
    await leaderIn(true);
    await tick();
    expect((await currentCommands(m.id)).map((c) => c.payload.coords)).toEqual([{ x: -250, y: -950, z: 31 }, { x: -250, y: -950, z: 31 }]);
    for (const c of await currentCommands(m.id)) await outbox.report(c.id, { status: 'ok', data: { ped_net_id: 1 } });
    const [f1, f2] = await currentCommands(m.id);
    expect([f1!.type, f2!.type]).toEqual(['npc.escort_follow', 'npc.escort_follow']);

    // 1) troca de comando do Carlos: a ponte não achou o líder por um instante, mas ele está no jogo →
    //    o follow vai de novo na hora, preso ao mesmo carro
    await outbox.report(f1!.id, { status: 'ok', detail: 'leader_gone', data: { distance_m: 30 } });
    const [r1] = await currentCommands(m.id);
    expect(r1).toMatchObject({ type: 'npc.escort_follow', payload: { citizen_id: STAFF_IDS.guard1, leader_citizen_id: CARLOS, follow_citizen_id: CARLOS } });
    expect(r1!.id).not.toBe(f1!.id);

    // 2) ficou para trás: sai da vista (when_hidden), volta pendente e nasce de novo atrás do líder
    await outbox.report(f2!.id, { status: 'failed', detail: 'escort_lost' });
    const [, d2] = await currentCommands(m.id);
    expect(d2).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard2, mode: 'when_hidden' } });
    expect((await motorcade(m.id)).state).toBe('following');
    await outbox.report(d2!.id, { status: 'ok', data: { hidden: true } });
    // revisão da fase A: a volta espera 10 s (1ª) antes de nascer de novo; nem o resultado nem o tick a gastam
    const wait2 = (
      await pool.query<{ status: string; s: number }>(
        `SELECT status, extract(epoch FROM retry_at - now())::float AS s FROM motorcade_members WHERE motorcade_id = $1 AND citizen_id = $2`,
        [m.id, STAFF_IDS.guard2],
      )
    ).rows[0]!;
    expect(wait2.status).toBe('pending');
    expect(wait2.s).toBeGreaterThan(8);
    expect(wait2.s).toBeLessThanOrEqual(10);
    await tick();
    expect((await currentCommands(m.id))[1]!.id).toBe(d2!.id);
    await pool.query(`UPDATE motorcade_members SET retry_at = now() - interval '1 second' WHERE motorcade_id = $1 AND citizen_id = $2`, [m.id, STAFF_IDS.guard2]);
    await tick();
    const [, n2] = await currentCommands(m.id);
    expect(n2).toMatchObject({ type: 'npc.materialize', payload: { citizen_id: STAFF_IDS.guard2, coords: { x: -250, y: -950, z: 31 } } });
    await outbox.report(n2!.id, { status: 'ok', data: { ped_net_id: 5 } });
    const [, g2] = await currentCommands(m.id);
    expect(g2).toMatchObject({ type: 'npc.escort_follow', payload: { follow_citizen_id: STAFF_IDS.guard1 } });
    const rejoins = (await pool.query(`SELECT count(*)::int AS n FROM motorcade_transitions WHERE motorcade_id = $1 AND detail = 'rejoin'`, [m.id])).rows[0].n;
    expect(rejoins).toBe(1);

    // 3) o líder saiu do mundo (viagem abstrata): os carros saem da vista e esperam ele voltar, sem sair da comitiva
    await leaderIn(false);
    await outbox.report(r1!.id, { status: 'ok', detail: 'leader_gone' });
    const [d1] = await currentCommands(m.id);
    expect(d1).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard1, mode: 'when_hidden' } });
    await outbox.report(d1!.id, { status: 'ok', data: { hidden: true } });
    await tick();
    expect((await members(m.id))[0]!.status).toBe('pending');
    expect(Number((await pool.query(`SELECT count(*) AS n FROM bridge_commands WHERE idempotency_key LIKE $1 AND status = 'pending'`, [`escort:${(await members(m.id))[0]!.id}:%:npc.materialize`])).rows[0].n)).toBe(0);
    // o Carlos volta ao jogo: passada a espera da volta, o carro nasce de novo atrás dele
    await pool.query(`UPDATE motorcade_members SET retry_at = now() - interval '1 second' WHERE motorcade_id = $1`, [m.id]);
    await leaderIn(true);
    await tick();
    expect((await currentCommands(m.id))[0]).toMatchObject({ type: 'npc.materialize', payload: { citizen_id: STAFF_IDS.guard1 } });
    expect((await motorcade(m.id)).state).toBe('following'); // a cadeia do Carlos ainda está viva

    // só o fim da corrida desfaz a escolta
    await withTransaction(pool, (c) => engine.cancelTasks(c, m.chain_task_ids, 'requester_cancel', 'decision:teste'));
    await tick();
    expect((await motorcade(m.id)).state).toBe('dissolving');
    for (const c of await currentCommands(m.id)) if (c.type === 'npc.dematerialize') await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
    await tick();
    expect((await motorcade(m.id)).state).toBe('dissolved');
  });

  it('esgotamento (revisão da fase A): ESCORT_FOLLOW_RETRIES reenvios do follow e depois reagrupa; ESCORT_REJOIN_MAX voltas e depois sai da comitiva', async () => {
    const ev = await sms(GOVERNOR, 'me busca na prefeitura');
    const d = (await pool.query('SELECT id, outcome FROM agent_decisions WHERE inbound_event_id = $1', [ev])).rows[0];
    expect(d.outcome).toBe('accept');
    const m = (await pool.query('SELECT id, cars, chain_task_ids FROM motorcades WHERE decision_id = $1', [d.id])).rows[0];
    expect(m.cars).toBe(2);
    await pool.query(
      `UPDATE tasks SET params = params || '{"physical":"materialized","materialize_anchor":{"x":-250,"y":-950,"z":31}}'::jsonb WHERE id = ANY($1::uuid[])`,
      [m.chain_task_ids],
    );
    await tick();
    for (const c of await currentCommands(m.id)) await outbox.report(c.id, { status: 'ok', data: { ped_net_id: 1 } });
    const count = async (memberCitizen: string, detail: string) =>
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM motorcade_transitions t JOIN motorcade_members mm ON mm.id = t.member_id
            WHERE mm.motorcade_id = $1 AND mm.citizen_id = $2 AND t.detail = $3`,
          [m.id, memberCitizen, detail],
        )
      ).rows[0]!.n;
    const clearWait = (citizen: string) =>
      pool.query(`UPDATE motorcade_members SET retry_at = now() - interval '1 second' WHERE motorcade_id = $1 AND citizen_id = $2`, [m.id, citizen]);

    // 1) líder sumido com o Carlos no jogo: o follow vai de novo ESCORT_FOLLOW_RETRIES vezes...
    for (let i = 0; i < ESCORT_FOLLOW_RETRIES; i++) {
      const [f1] = await currentCommands(m.id);
      expect(f1!.type).toBe('npc.escort_follow');
      await outbox.report(f1!.id, { status: 'ok', detail: 'leader_gone', data: { distance_m: 30 } });
      const [r1] = await currentCommands(m.id);
      expect(r1).toMatchObject({ type: 'npc.escort_follow', payload: { citizen_id: STAFF_IDS.guard1 } });
      expect(r1!.id).not.toBe(f1!.id);
    }
    expect(await count(STAFF_IDS.guard1, 'follow_retry')).toBe(ESCORT_FOLLOW_RETRIES);
    // ...e na seguinte, esgotado, o carro sai da vista para reagrupar (não fica reenviando para sempre)
    const [last1] = await currentCommands(m.id);
    await outbox.report(last1!.id, { status: 'ok', detail: 'leader_gone', data: { distance_m: 30 } });
    const [dm1] = await currentCommands(m.id);
    expect(dm1).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard1, mode: 'when_hidden' } });
    expect(await count(STAFF_IDS.guard1, 'follow_retry')).toBe(ESCORT_FOLLOW_RETRIES);
    await outbox.report(dm1!.id, { status: 'ok', data: { hidden: true } });
    expect((await members(m.id))[0]!.status).toBe('pending');

    // 2) o 2º carro fica para trás ESCORT_REJOIN_MAX vezes: cada volta espera rejoinDelayS (10, 20, 30, 30... s)
    for (let i = 0; i < ESCORT_REJOIN_MAX; i++) {
      const [, f2] = await currentCommands(m.id);
      expect(f2!.type).toBe('npc.escort_follow');
      await outbox.report(f2!.id, { status: 'failed', detail: 'escort_lost' });
      const [, d2] = await currentCommands(m.id);
      expect(d2).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard2, mode: 'when_hidden' } });
      await outbox.report(d2!.id, { status: 'ok', data: { hidden: true } });
      const w = (
        await pool.query<{ status: string; s: number }>(
          `SELECT status, extract(epoch FROM retry_at - now())::float AS s FROM motorcade_members WHERE motorcade_id = $1 AND citizen_id = $2`,
          [m.id, STAFF_IDS.guard2],
        )
      ).rows[0]!;
      expect(w.status).toBe('pending');
      expect(w.s).toBeGreaterThan(rejoinDelayS(i) - 2);
      expect(w.s).toBeLessThanOrEqual(rejoinDelayS(i));
      await tick();
      expect((await currentCommands(m.id))[1]!.id).toBe(d2!.id); // ainda esperando
      await clearWait(STAFF_IDS.guard2);
      await tick();
      const [, n2] = await currentCommands(m.id);
      expect(n2).toMatchObject({ type: 'npc.materialize', payload: { citizen_id: STAFF_IDS.guard2 } });
      await outbox.report(n2!.id, { status: 'ok', data: { ped_net_id: 10 + i } });
    }
    expect([10, 20, 30, 30].map((_, i) => rejoinDelayS(i))).toEqual([10, 20, 30, 30]);
    expect(await count(STAFF_IDS.guard2, 'rejoin')).toBe(ESCORT_REJOIN_MAX);
    // esgotado: a próxima perda tira o carro da comitiva (sai da vista e não volta)
    const [, f2] = await currentCommands(m.id);
    expect(f2!.type).toBe('npc.escort_follow');
    await outbox.report(f2!.id, { status: 'failed', detail: 'escort_lost' });
    const [, d2] = await currentCommands(m.id);
    expect(d2).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard2, mode: 'when_hidden' } });
    await outbox.report(d2!.id, { status: 'ok', data: { hidden: true } });
    expect((await members(m.id))[1]!.status).toBe('gone');
    await clearWait(STAFF_IDS.guard2);
    await tick();
    expect((await currentCommands(m.id))[1]!.id).toBe(d2!.id);
    expect(await count(STAFF_IDS.guard2, 'rejoin')).toBe(ESCORT_REJOIN_MAX);
    expect((await motorcade(m.id)).state).toBe('following'); // o 1º carro segue na comitiva

    await withTransaction(pool, (c) => engine.cancelTasks(c, m.chain_task_ids, 'requester_cancel', 'decision:teste'));
    for (let i = 0; i < 4 && !['dissolved', 'cancelled'].includes((await motorcade(m.id)).state); i++) {
      await tick();
      for (const c of await currentCommands(m.id)) if (c.type === 'npc.dematerialize') await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
    }
    expect(['dissolved', 'cancelled']).toContain((await motorcade(m.id)).state);
  });

  it('verba de segurança zero → comitiva cancelled no_budget, sem carros', async () => {
    // Lei nova da W02 com gasto 0: a verba da semana vira 0.
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT '2027-W02', income_tax_bps, consumption_tax_bps, 0, shares_bps, 'admin:teste' FROM fiscal_params ORDER BY id DESC LIMIT 1`,
    );
    expect((await securityBudget(pool, PLAY_VT)).weekly_cents).toBe(0);
    const ev = await sms(GOVERNOR, 'me busca na prefeitura');
    const d = (await pool.query('SELECT id, outcome FROM agent_decisions WHERE inbound_event_id = $1', [ev])).rows[0];
    expect(d.outcome).toBe('accept'); // o motorista vai do mesmo jeito
    const m = (await pool.query('SELECT * FROM motorcades WHERE decision_id = $1', [d.id])).rows[0];
    expect(m).toMatchObject({ state: 'cancelled', cars: 0, end_reason: 'no_budget' });
    expect(Number(m.budget_cents)).toBe(0);
    expect(await members(m.id)).toEqual([]);
    await withTransaction(pool, async (c) => {
      const ids = (await c.query<{ id: string }>(`SELECT id FROM tasks WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')`, [CARLOS])).rows.map((r) => r.id);
      await engine.cancelTasks(c, ids, 'requester_cancel', 'decision:teste');
    });
    expect(Number((await pool.query(`SELECT count(*) AS n FROM motorcades WHERE state = ANY($1::text[])`, [ESCORT_ALIVE])).rows[0].n)).toBe(0);
  });

  it('ponte sem a capacidade escort: o motorista vai sem escolta (bridge_unsupported) e o boot grava um alerta', async () => {
    expect(await ensureEscortSupport(pool, ['rush', 'escort'], randomUUID())).toBe(true);
    expect(await ensureEscortSupport(pool, ['rush'], randomUUID())).toBe(false);
    expect(Number((await pool.query(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.escort_unsupported'`)).rows[0].n)).toBe(1);
    // verba de volta (lei nova), mas a ponte antiga
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT '2027-W02', income_tax_bps, consumption_tax_bps, 100000000, shares_bps, 'admin:teste' FROM fiscal_params ORDER BY id DESC LIMIT 1`,
    );
    const old = new GovEscort({ clock, logger, capabilities: [] });
    const out = await withTransaction(pool, async (c) => {
      const t = await c.query<{ id: string }>(`SELECT id FROM tasks WHERE assignee_citizen_id = $1 AND is_movement ORDER BY created_at DESC LIMIT 1`, [CARLOS]);
      const requester = (await c.query<{ id: string }>(`SELECT id FROM citizens WHERE qbox_citizenid = $1`, [GOVERNOR])).rows[0]!.id;
      const decisionId = randomUUID();
      await old.afterPlan(c, { npcId: STAFF_IDS.chief, executorId: CARLOS, requesterId: requester, decisionId, taskIds: [t.rows[0]!.id], causedBy: `decision:${decisionId}`, at: PLAY_VT });
      return (await c.query('SELECT state, cars, end_reason FROM motorcades WHERE decision_id = $1', [decisionId])).rows[0];
    });
    expect(out).toMatchObject({ state: 'cancelled', cars: 0, end_reason: 'bridge_unsupported' });
  });
});

describe('correções da revisão do #90', () => {
  /** SMS do governador ao chefe; devolve a decisão, a comitiva nova (se houver) e a cadeia do Carlos. */
  async function request(): Promise<{ decisionId: string; id: string; chain: string[] }> {
    // R11 (turnos por minuto real): os pedidos anteriores deste arquivo ficam fora da janela.
    await pool.query(`UPDATE agent_decisions SET created_at = created_at - interval '2 minutes'`);
    const ev = await sms(GOVERNOR, 'me busca na prefeitura');
    const d = (await pool.query('SELECT id, outcome, reasons, decision FROM agent_decisions WHERE inbound_event_id = $1', [ev])).rows[0];
    expect(d.outcome, JSON.stringify({ reasons: d.reasons, decision: d.decision })).toBe('accept');
    const m = (await pool.query('SELECT id, chain_task_ids FROM motorcades WHERE decision_id = $1', [d.id])).rows[0];
    return { decisionId: d.id, id: m?.id ?? '', chain: m?.chain_task_ids ?? [] };
  }
  /** O carro do motorista existe no jogo (âncora da materialização). */
  async function leaderInGame(chain: string[]): Promise<void> {
    await pool.query(
      `UPDATE tasks SET params = params || '{"physical":"materialized","materialize_anchor":{"x":-250,"y":-950,"z":31}}'::jsonb WHERE id = ANY($1::uuid[])`,
      [chain],
    );
  }
  async function cancelCarlos(): Promise<void> {
    await withTransaction(pool, async (c) => {
      const ids = (await c.query<{ id: string }>(`SELECT id FROM tasks WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')`, [CARLOS])).rows.map((r) => r.id);
      if (ids.length > 0) await engine.cancelTasks(c, ids, 'requester_cancel', 'decision:teste');
    });
  }
  /** Encerra a cadeia e leva a comitiva até dissolved (dematerialize ok para quem estiver no mundo). */
  async function finish(id: string): Promise<void> {
    await cancelCarlos();
    for (let i = 0; i < 4 && (await motorcade(id)).state !== 'dissolved' && (await motorcade(id)).state !== 'cancelled'; i++) {
      await tick();
      for (const c of await currentCommands(id)) if (c.type === 'npc.dematerialize') await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
    }
    expect(['dissolved', 'cancelled']).toContain((await motorcade(id)).state);
  }
  async function toFollowing(id: string, chain: string[]): Promise<void> {
    await leaderInGame(chain);
    await tick();
    for (const c of await currentCommands(id)) await outbox.report(c.id, { status: 'ok', data: { ped_net_id: 1 } });
    await tick();
    expect((await motorcade(id)).state).toBe('following');
  }

  it('M3: pedido novo durante o dissolving abre outra comitiva; os seguranças entram quando a anterior some', async () => {
    const a = await request();
    expect((await motorcade(a.id)).cars).toBe(2);
    await toFollowing(a.id, a.chain);
    await cancelCarlos();
    await tick();
    expect((await motorcade(a.id)).state).toBe('dissolving');

    const b = await request();
    expect(b.id).not.toBe(a.id);
    expect(await motorcade(b.id)).toMatchObject({ state: 'planned', cars: 2 });
    expect(await members(b.id)).toEqual([]); // os dois seguranças ainda saem da comitiva anterior
    expect((await motorcade(a.id)).chain_task_ids).toEqual(a.chain); // a anterior não foi estendida

    for (const c of await currentCommands(a.id)) await outbox.report(c.id, { status: 'ok', data: { hidden: true } });
    await tick();
    expect((await motorcade(a.id)).state).toBe('dissolved');
    expect((await members(b.id)).map((x) => [x.slot, x.citizen_id, x.status])).toEqual([
      [1, STAFF_IDS.guard1, 'pending'],
      [2, STAFF_IDS.guard2, 'pending'],
    ]);
    await leaderInGame(b.chain);
    await tick();
    expect((await currentCommands(b.id)).map((c) => c.type)).toEqual(['npc.materialize', 'npc.materialize']);
    await finish(b.id);
  });

  it('M4: reconciliação tardia de um materialize reabre a comitiva encerrada, apaga o carro e libera o segurança', async () => {
    const r = await request();
    await leaderInGame(r.chain);
    await tick();
    const [c1, c2] = await currentCommands(r.id);
    await outbox.report(c1!.id, { status: 'ok', data: { ped_net_id: 1 } });
    // final incerto do slot 2 (ex.: teto de execução do motor): o membro vai para gone
    await outbox.report(c2!.id, { status: 'failed', detail: 'execution_timeout', data: { uncertain: true } });
    expect((await members(r.id)).map((x) => x.status)).toEqual(['follow_sent', 'gone']);
    await finish(r.id);
    expect((await motorcade(r.id)).state).toBe('dissolved');

    // a ponte diz depois que o carro do slot 2 nasceu
    expect((await outbox.report(c2!.id, { status: 'ok', data: { ped_net_id: 9 } })).outcome).toBe('reconciled');
    expect((await motorcade(r.id)).state).toBe('dissolving');
    expect((await members(r.id))[1]!.status).toBe('follow_ended');
    await tick();
    const [, d2] = await currentCommands(r.id);
    expect(d2).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard2, mode: 'when_hidden' } });
    await outbox.report(d2!.id, { status: 'ok', data: { hidden: true } });
    await tick();
    expect((await motorcade(r.id)).state).toBe('dissolved');
    // o segurança está livre: nenhum membro ativo dele
    expect(Number((await pool.query(`SELECT count(*) AS n FROM motorcade_members WHERE citizen_id = $1 AND status NOT IN ('gone', 'skipped', 'lost')`, [STAFF_IDS.guard2])).rows[0].n)).toBe(0);
  });

  /** Alertas gov.escort_lost desta comitiva. */
  async function lostAlerts(id: string): Promise<number> {
    return Number((await pool.query(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.escort_lost' AND detail->>'motorcade_id' = $1`, [id])).rows[0].n);
  }

  it('O1: o dematerialize da escolta vai com prazo de 300 s (a ponte só apaga à vista aos 600 s)', async () => {
    expect(ESCORT_DEMATERIALIZE_TIMEOUT_S).toBe(300);
    const r = await request();
    await toFollowing(r.id, r.chain);
    await cancelCarlos();
    await tick();
    const cmds = await currentCommands(r.id);
    expect(cmds.map((c) => c.payload)).toEqual([
      expect.objectContaining({ citizen_id: STAFF_IDS.guard1, mode: 'when_hidden', timeout_s: 300 }),
      expect.objectContaining({ citizen_id: STAFF_IDS.guard2, mode: 'when_hidden', timeout_s: 300 }),
    ]);
    await finish(r.id);
  });

  it('O2: failed passenger_aboard volta a follow_ended e o tick reenvia o dematerialize; passado o limite, lost com alerta', async () => {
    const r = await request();
    await toFollowing(r.id, r.chain);
    await cancelCarlos();
    await tick();
    let [d1, d2] = await currentCommands(r.id);
    await outbox.report(d2!.id, { status: 'ok', data: { hidden: true } });
    for (let i = 0; i < ESCORT_PASSENGER_RETRIES; i++) {
      await outbox.report(d1!.id, { status: 'failed', detail: 'passenger_aboard' });
      // o próximo dematerialize sai no próprio resultado (follow_ended → dematerialize_sent)
      const [m1] = await members(r.id);
      expect(m1!.status).toBe('dematerialize_sent');
      expect(await lostAlerts(r.id)).toBe(0);
      await tick();
      const next = (await currentCommands(r.id))[0]!;
      expect(next.id).not.toBe(d1!.id);
      expect(next).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard1, mode: 'when_hidden', timeout_s: 300 } });
      expect((await motorcade(r.id)).state).toBe('dissolving'); // o segurança segue ocupado
      d1 = next;
    }
    const tr = (await pool.query(`SELECT count(*)::int AS n FROM motorcade_transitions WHERE member_id = $1 AND detail = 'passenger_aboard'`, [(await members(r.id))[0]!.id])).rows[0].n;
    expect(tr).toBe(ESCORT_PASSENGER_RETRIES);
    await outbox.report(d1!.id, { status: 'failed', detail: 'passenger_aboard' });
    expect((await members(r.id)).map((x) => x.status)).toEqual(['lost', 'gone']);
    expect(await lostAlerts(r.id)).toBe(1);
    await tick();
    expect((await motorcade(r.id)).state).toBe('dissolved');
  });

  it('O2: o reenvio também vale com a comitiva ainda seguindo (carro liberado ou que perdeu o líder); outra falha continua lost', async () => {
    const r = await request();
    await toFollowing(r.id, r.chain);
    const [f1, f2] = await currentCommands(r.id);
    // os dois ficaram para trás: saem da vista para reagrupar
    await outbox.report(f1!.id, { status: 'failed', detail: 'escort_lost' });
    await outbox.report(f2!.id, { status: 'failed', detail: 'escort_lost' });
    const [d1, d2] = await currentCommands(r.id);
    expect([d1!.type, d2!.type]).toEqual(['npc.dematerialize', 'npc.dematerialize']);
    await outbox.report(d1!.id, { status: 'failed', detail: 'passenger_aboard' });
    await outbox.report(d2!.id, { status: 'failed', detail: 'deadline' });
    // passenger_aboard: outro dematerialize no próprio resultado; deadline: lost com alerta
    expect((await members(r.id)).map((x) => x.status)).toEqual(['dematerialize_sent', 'lost']);
    expect(await lostAlerts(r.id)).toBe(1);
    await tick();
    expect((await motorcade(r.id)).state).toBe('following');
    const [again] = await currentCommands(r.id);
    expect(again).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard1 } });
    expect(again!.id).not.toBe(d1!.id);
    await finish(r.id);
  });

  it('M5: teto físico do motor adia o carro (sem sumir da comitiva); rejected capacity espera e tenta de novo; o teto conta a escolta', async () => {
    let allow = false;
    const full: AdmitResult = { admitted: false, region: 'los_santos', code: 'region_density_cap', reason: 'cap', occupants: 15, ahead: 0, releaseCandidate: null };
    const gated = new GovEscort({ clock, logger, capabilities: ['escort'], density: { admit: async () => (allow ? { admitted: true, region: 'los_santos' } : full) } });
    const r = await request();
    await leaderInGame(r.chain);
    await tick(gated);
    expect((await motorcade(r.id)).state).toBe('forming');
    expect(await currentCommands(r.id)).toEqual([]);
    const ms = (await pool.query('SELECT status, last_detail FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot', [r.id])).rows;
    expect(ms).toEqual([
      { status: 'pending', last_detail: 'region_density_cap' },
      { status: 'pending', last_detail: 'region_density_cap' },
    ]);
    const n = Number((await pool.query('SELECT count(*) AS n FROM motorcade_transitions WHERE motorcade_id = $1', [r.id])).rows[0].n);
    await tick(gated); // ainda cheio: nada novo (sem transição repetida)
    expect(Number((await pool.query('SELECT count(*) AS n FROM motorcade_transitions WHERE motorcade_id = $1', [r.id])).rows[0].n)).toBe(n);

    allow = true;
    await tick(gated);
    const [c1, c2] = await currentCommands(r.id);
    expect([c1!.type, c2!.type]).toEqual(['npc.materialize', 'npc.materialize']);
    await outbox.report(c1!.id, { status: 'ok', data: { ped_net_id: 1 } });
    await outbox.report(c2!.id, { status: 'rejected', detail: 'capacity' });
    const m2 = (await pool.query('SELECT status, last_detail, retry_at > now() AS waiting FROM motorcade_members WHERE motorcade_id = $1 AND slot = 2', [r.id])).rows[0];
    expect(m2).toEqual({ status: 'pending', last_detail: 'bridge_capacity', waiting: true });
    await tick(gated);
    expect((await members(r.id))[1]!.status).toBe('pending'); // ainda esperando
    await pool.query(`UPDATE motorcade_members SET retry_at = now() - interval '1 second' WHERE motorcade_id = $1 AND slot = 2`, [r.id]);
    await tick(gated);
    const again = (await currentCommands(r.id))[1]!;
    expect(again.type).toBe('npc.materialize');
    expect(again.id).not.toBe(c2!.id);

    // a escolta ocupa vaga no teto da região (ponto de extensão do F3-08)
    const occ = await new EscortOccupants(defaultRegionOf).occupants(pool, null);
    expect(occ.map((o) => [o.citizen_id, o.region])).toEqual([
      [STAFF_IDS.guard1, 'los_santos'],
      [STAFF_IDS.guard2, 'los_santos'],
    ]);
    const density = new PhysicalDensity({ maxPerRegion: 15 }, new EscortOccupants(defaultRegionOf));
    const total = (await density.occupancy(pool)).get('los_santos') ?? 0;
    const without = (await new PhysicalDensity({ maxPerRegion: 15 }).occupancy(pool)).get('los_santos') ?? 0;
    expect(total - without).toBe(2);
    await finish(r.id);
  });

  it('N1: o teto libera um carro da escolta: ele sai fora da vista (when_hidden), não volta nesta comitiva; liberar é idempotente', async () => {
    const r = await request();
    await toFollowing(r.id, r.chain);
    const [f1, f2] = await currentCommands(r.id);
    const occ = new EscortOccupants(defaultRegionOf);
    const release = async (citizenId: string) => {
      const c = await pool.connect();
      try {
        await occ.release(c, citizenId);
      } finally {
        c.release();
      }
    };
    await release(STAFF_IDS.guard1);
    await release(STAFF_IDS.guard1); // de novo: nada muda
    const marks = (await pool.query('SELECT slot, released_at IS NOT NULL AS released FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot', [r.id])).rows;
    expect(marks).toEqual([
      { slot: 1, released: true },
      { slot: 2, released: false },
    ]);

    await tick();
    const [d1, s2] = await currentCommands(r.id);
    expect(d1).toMatchObject({ type: 'npc.dematerialize', payload: { citizen_id: STAFF_IDS.guard1, mode: 'when_hidden' } });
    expect(s2!.id).toBe(f2!.id); // o outro carro segue
    const tr = (
      await pool.query(
        `SELECT t.from_state, t.to_state, t.detail FROM motorcade_transitions t JOIN motorcade_members m ON m.id = t.member_id
          WHERE m.motorcade_id = $1 AND m.slot = 1 ORDER BY t.id DESC LIMIT 1`,
        [r.id],
      )
    ).rows[0];
    expect(tr).toEqual({ from_state: 'follow_sent', to_state: 'dematerialize_sent', detail: DENSITY_RELEASED });
    // resultado atrasado do follow antigo: ignorado (chave substituída)
    await outbox.report(f1!.id, { status: 'failed', detail: 'superseded' });
    expect((await members(r.id))[0]!.status).toBe('dematerialize_sent');

    await outbox.report(d1!.id, { status: 'ok', data: { hidden: true } });
    await tick();
    expect((await members(r.id)).map((x) => x.status)).toEqual(['gone', 'follow_sent']);
    expect((await motorcade(r.id)).state).toBe('following');
    expect((await currentCommands(r.id))[0]!.id).toBe(d1!.id); // nenhum comando novo para o slot 1
    await release(STAFF_IDS.guard1); // já saiu: nada muda
    expect((await occ.occupants(pool, null)).map((o) => o.citizen_id)).toEqual([STAFF_IDS.guard2]);
    await finish(r.id);
  });

  it('N1: com o PhysicalDensity real e o teto cheio pelo 1º carro, o 2º espera e nunca tira o 1º (nem de outra comitiva)', async () => {
    const r = await request();
    await leaderInGame(r.chain);
    const occ = new EscortOccupants(defaultRegionOf);
    const base = (await new PhysicalDensity({}, occ).occupancy(pool)).get('los_santos') ?? 0;
    const realDensity = new PhysicalDensity({ maxPerRegion: base + 1 }, occ);
    const real = new GovEscort({ clock, logger, capabilities: ['escort'], density: realDensity });
    // o resultado avança a comitiva pelo GovEscort registrado: com o mesmo teto
    densityHook = realDensity as never;
    await tick(real);
    const ms = await members(r.id);
    expect(ms.map((x) => x.status)).toEqual(['materialize_sent', 'pending']);
    await outbox.report((await currentCommands(r.id))[0]!.id, { status: 'ok', data: { ped_net_id: 1 } });
    for (let i = 0; i < 3; i++) await tick(real);
    const after = (
      await pool.query('SELECT status, last_detail, released_at IS NOT NULL AS released FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot', [r.id])
    ).rows;
    expect(after).toEqual([
      { status: 'follow_sent', last_detail: null, released: false },
      { status: 'pending', last_detail: 'region_density_cap', released: false },
    ]);
    densityHook = null;
    await finish(r.id);
  });

  it('N1: o pedido de um carro nunca vence um carro vivo, qualquer que seja o citizenId (sem depender da ordem dos ids)', () => {
    const low = '00000000-0000-4000-8000-000000000000';
    const high = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    // o density só libera um ocupante quando comparePriority(pedido, ocupante) < 0
    expect(comparePriority(escortRequestPriority(low), escortOccupantPriority(high))).toBeGreaterThan(0);
    expect(comparePriority(escortRequestPriority(high), escortOccupantPriority(low))).toBeGreaterThan(0);
    // ainda é tarefa de jogador: vence ambientação (ex.: viatura de patrulha, distância 0)
    expect(comparePriority(escortRequestPriority(high), { playerTask: false, sliceProtagonist: false, distanceM: 0, citizenId: low })).toBeLessThan(0);
  });

  it('N1: carro liberado enquanto nascia e devolvido pela ponte (rejected capacity) não tenta de novo', async () => {
    const r = await request();
    await leaderInGame(r.chain);
    await tick();
    const [c1, c2] = await currentCommands(r.id);
    const c = await pool.connect();
    try {
      await new EscortOccupants(defaultRegionOf).release(c, STAFF_IDS.guard2);
    } finally {
      c.release();
    }
    // a ponte devolve o 2º (capacity) antes de o 1º nascer: liberado, ele sai da comitiva no próprio resultado
    await outbox.report(c2!.id, { status: 'rejected', detail: 'capacity' });
    await outbox.report(c1!.id, { status: 'ok', data: { ped_net_id: 1 } });
    await tick();
    const ms = (await pool.query('SELECT status, last_detail FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot', [r.id])).rows;
    expect(ms[1]).toEqual({ status: 'skipped', last_detail: DENSITY_RELEASED });
    expect(ms[0]!.status).toBe('follow_sent');
    await finish(r.id);
  });

  it('B5: escort_follow que acaba por prazo com a cadeia viva é renovado (corrida longa)', async () => {
    const r = await request();
    await toFollowing(r.id, r.chain);
    const [f1] = await currentCommands(r.id);
    await outbox.report(f1!.id, { status: 'failed', detail: 'deadline' });
    expect((await pool.query('SELECT status, last_detail FROM motorcade_members WHERE motorcade_id = $1 AND slot = 1', [r.id])).rows[0]).toEqual({
      status: 'follow_sent',
      last_detail: 'follow_renewed',
    });
    // renovado no próprio resultado, sem esperar o tick
    const [n1] = await currentCommands(r.id);
    expect(n1).toMatchObject({ type: 'npc.escort_follow', payload: { citizen_id: STAFF_IDS.guard1, follow_citizen_id: CARLOS } });
    expect(n1!.id).not.toBe(f1!.id);
    await finish(r.id);
  });

  it('B3: citizenid do Qbox inválido no solicitante cancela a comitiva (requester_invalid), sem ficar em planned', async () => {
    const r = await request();
    const bad = (await pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Inválido', 'BAD-ID!') RETURNING id`)).rows[0]!.id;
    await pool.query('UPDATE motorcades SET requester_citizen_id = $2 WHERE id = $1', [r.id, bad]);
    await leaderInGame(r.chain);
    await tick();
    expect(await motorcade(r.id)).toMatchObject({ state: 'cancelled', end_reason: 'requester_invalid' });
    expect((await members(r.id)).map((x) => x.status)).toEqual(['skipped', 'skipped']);
    await cancelCarlos();
  });

  it('M2: resultado e tick intercalados não se travam (comitiva antes do membro nos dois)', async () => {
    const r = await request();
    await leaderInGame(r.chain);
    await tick();
    const [c1] = await currentCommands(r.id);
    // Como no outbox: os comandos do handler de resultado só são gravados no fim (flushA).
    const deferredA: EnqueueInput[] = [];
    const flushA = async (client: import('pg').PoolClient) => {
      for (const x of deferredA.splice(0)) await enqueueCommand(client, x);
    };
    const ctxFor = (client: import('pg').PoolClient) => ({
      client,
      command: { id: c1!.id, seq: 0n, type: 'npc.materialize' as const, payload: c1!.payload, caused_by: c1!.caused_by, issued_at: new Date() },
      result: { status: 'ok' as const, detail: null, data: {}, reported_at: new Date().toISOString(), source: 'bridge' as const },
      resultClass: 'final' as never,
      reconciliation: false,
      log: logger,
      enqueueCommand: (x: EnqueueInput) => void deferredA.push(x),
    });
    // 1) o resultado segura a comitiva e o membro; o tick espera e termina depois
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query('BEGIN');
      await escort.onResult(ctxFor(a));
      await b.query('BEGIN');
      const cmds: EnqueueInput[] = [];
      const t = escort.advanceAll(b, PLAY_VT, 'tick:test', (x) => cmds.push(x));
      await new Promise((res) => setTimeout(res, 300));
      await flushA(a);
      await a.query('COMMIT');
      await t;
      for (const x of cmds) await enqueueCommand(b, x);
      await b.query('COMMIT');
      // o follow do 1º já saiu no próprio resultado; o tick (depois dele) não tem o que mandar
      expect(cmds.map((x) => x.type)).toEqual([]);
      // 2) o tick segura tudo; o resultado do outro carro espera e termina depois
      const [, c2] = await currentCommands(r.id);
      await b.query('BEGIN');
      await escort.advanceAll(b, PLAY_VT, 'tick:test', () => undefined);
      await a.query('BEGIN');
      const ctx2 = ctxFor(a);
      ctx2.command.id = c2!.id;
      const p = escort.onResult(ctx2);
      await new Promise((res) => setTimeout(res, 300));
      await b.query('ROLLBACK');
      await p;
      await flushA(a);
      await a.query('COMMIT');
    } finally {
      a.release();
      b.release();
    }
    expect((await members(r.id)).map((x) => x.status)).toEqual(['follow_sent', 'follow_sent']);
    await finish(r.id);
  });

  it('A1/A2: E6 e E5 ok na semana com comitivas (W02): nenhuma chave fora das famílias do tesouro', async () => {
    expect(Number((await pool.query(`SELECT count(*) AS n FROM motorcades WHERE week = '2027-W02' AND cars > 0`)).rows[0].n)).toBeGreaterThan(0);
    const econ = economyOptions();
    const after = new Date('2027-01-19T00:30:00.000Z'); // W03: W02 já terminou
    const regions = (await pool.query<{ code: string }>('SELECT code FROM regions ORDER BY code')).rows.map((r) => r.code);
    for (const r of regions) while (await withTransaction(pool, (c) => closeCohortWeek(c, r, after, econ)));
    const w = await withTransaction(pool, (c) => closeTreasuryWeek(c, after, govOptions()));
    expect(w?.week).toBe('2027-W02');
    const e6 = await withTransaction(pool, (c) => computeTreasuryCheck(c, '2027-W02'));
    expect(e6.detail.bad_family).toEqual([]);
    expect(e6.ok).toBe(true);
    const e5 = await withTransaction(pool, (c) => computeEconomyCheck(c, '2027-W02', econ));
    expect(e5.detail.e5).toMatchObject({ other: 0 });
    expect(e5.ok).toBe(true);
  });

  it('B1: a verba é o spendFor do tesouro (#88): a semana inicial fechada com receita e as seguintes ficam com a lei', async () => {
    const fiscal = (await fiscalParamsFor(pool, '2027-W02'))!;
    const w2 = await securityBudget(pool, PLAY_VT);
    expect(w2).toMatchObject({ week: '2027-W02', initial_week: true, weekly_cents: spendOf(fiscal).security });
    expect(w2.revenue_cents).toBeGreaterThan(0);
    // W03 não é a inicial: a lei vale com ou sem receita (receita ainda desconhecida)
    const w3 = await securityBudget(pool, new Date('2027-01-19T10:00:00.000Z'));
    expect(w3).toEqual({ week: '2027-W03', weekly_cents: spendOf((await fiscalParamsFor(pool, '2027-W03'))!).security, initial_week: false, revenue_cents: null });
  });
});

describe('M1: seed com a escolta desligada', () => {
  it('seedWorld com o governo e sem govStaff não cria a equipe; com govStaff cria só ela (idempotente)', async () => {
    const db2 = await createTestDatabase('govescortseed');
    try {
      await runMigrations(db2.pool);
      const staffIds = [STAFF_IDS.chief, STAFF_IDS.guard1, STAFF_IDS.guard2];
      const snap = async () =>
        (
          await db2.pool.query(
            `SELECT (SELECT count(*) FROM citizens)::int AS citizens, (SELECT count(*) FROM vehicles)::int AS vehicles,
                    (SELECT count(*) FROM occupations)::int AS occupations, (SELECT count(*) FROM gov_staff)::int AS staff,
                    (SELECT count(*) FROM gov_escort_rules)::int AS rules,
                    (SELECT count(*) FROM citizens WHERE id = ANY($1::uuid[]) OR phone_number = $2)::int AS team`,
            [staffIds, CHIEF_PHONE],
          )
        ).rows[0];
      await seedWorld(db2.pool, { gov: true });
      const off = await snap();
      expect(off).toMatchObject({ staff: 0, rules: 0, team: 0 });
      await seedWorld(db2.pool, { gov: true, govStaff: RULES });
      const on = await snap();
      expect(on).toEqual({ ...off, citizens: off.citizens + 10, vehicles: off.vehicles + 3, occupations: off.occupations + 10, staff: 11, rules: 1, team: 3 });
      await seedWorld(db2.pool, { gov: true, govStaff: RULES });
      expect(await snap()).toEqual(on);
      // B1 com a regra do #88: a semana inicial do tesouro fechada SEM receita → verba 0 (o tesouro
      // não gastou nada); a semana seguinte volta à lei.
      const w0 = (await initialTreasuryWeek(db2.pool))!;
      await db2.pool.query(
        `INSERT INTO gov_treasury_weeks (week, fiscal_id, closed_virtual, caused_by)
         SELECT $1::text, id, now(), 'tick:gov:' || $1::text FROM fiscal_params ORDER BY id LIMIT 1`,
        [w0],
      );
      expect(await securityBudget(db2.pool, weekInstant(weekByPeriod(w0)))).toEqual({ week: w0, weekly_cents: 0, initial_week: true, revenue_cents: 0 });
      const after = nextWeek(weekByPeriod(w0));
      const next = await securityBudget(db2.pool, weekInstant(after));
      expect(next).toMatchObject({ week: after.period, initial_week: false, revenue_cents: null });
      expect(next.weekly_cents).toBeGreaterThan(0);
    } finally {
      await db2.drop();
    }
  });
});
