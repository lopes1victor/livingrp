// Escolta também na chamada direta ao motorista: o motorista do governador sempre vem com 1 a 2
// viaturas, conforme a verba de segurança. O governador falando direto com o Carlos (SMS ou presencial)
// monta a mesma comitiva do pedido pelo chefe (escortCars, mesmos estados); pelo chefe continua uma
// comitiva por pedido (nunca duas); outro patrão do Carlos não leva escolta; sem verba, sem viaturas.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import {
  bindPlayerGovernor,
  CHIEF_PHONE,
  ESCORT_ACTIVE,
  GovEscort,
  govOptions,
  securityBudget,
  seedGovernment,
  seedGovernorStaff,
  STAFF_IDS,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
/** Terça da W02, 10 h: expediente do Carlos e verba de segurança da lei do seed. */
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXGOVD1';
const OTHER = 'QBXOUTD1';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let engine: TaskEngine;
let escort: GovEscort;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;

async function online(citizenid: string): Promise<void> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid, name: 'Jogador Teste', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  expect(r.rejected).toEqual([]);
}

/** Mensagem do jogador para o número do NPC: SMS ou, com `presencial`, falando ao lado dele. */
async function message(from: string, to: string, text: string, presencial = false) {
  const id = randomUUID();
  const payload = { from_citizenid: from, from_number: '5551234', to_number: to, text, has_embed: false, ...(presencial ? { channel: 'presencial' } : {}) };
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id, type: 'phone.message.inbound', occurred_at: new Date().toISOString(), payload }]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  return (await pool.query<{ id: string; outcome: string; citizen_id: string; reasons: string[] }>(
    'SELECT id, outcome, citizen_id, reasons FROM agent_decisions WHERE inbound_event_id = $1',
    [id],
  )).rows[0]!;
}

async function motorcadesOf(decisionId: string) {
  return (await pool.query('SELECT * FROM motorcades WHERE decision_id = $1', [decisionId])).rows;
}

async function countMotorcades(): Promise<number> {
  return Number((await pool.query('SELECT count(*) AS n FROM motorcades')).rows[0].n);
}

async function carlosOpenTasks(): Promise<string[]> {
  return (
    await pool.query<{ id: string }>(`SELECT id FROM tasks WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')`, [CARLOS])
  ).rows.map((r) => r.id);
}

/** Uma passada do tick da escolta, com os comandos gravados no fim da transação (como o scheduler). */
async function tick(): Promise<void> {
  await withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    await escort.advanceAll(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
  });
}

/** Encerra a corrida em aberto do Carlos: a comitiva sai de cena (dissolving ou cancelled) no tick da escolta. */
async function endRide(): Promise<void> {
  await withTransaction(pool, async (c) => engine.cancelTasks(c, await carlosOpenTasks(), 'requester_cancel', 'decision:teste'));
  await tick();
  expect(Number((await pool.query(`SELECT count(*) AS n FROM motorcades WHERE state = ANY($1::text[])`, [ESCORT_ACTIVE])).rows[0].n)).toBe(0);
}

/** A corrida cancelada deixa o Carlos no meio do caminho: volta ao ponto de táxi para o próximo caso. */
async function park(): Promise<void> {
  await withTransaction(pool, async (c) => {
    const at = JSON.stringify({ kind: 'at_place', place_id: SEED_IDS.places.taxiStand });
    await c.query(`SELECT lw_set_cause('position_cause', 'test:park')`);
    await c.query('UPDATE citizens SET logical_position = $2 WHERE id = $1', [CARLOS, at]);
    for (const v of (await c.query<{ id: string }>('SELECT id FROM vehicles WHERE owner_citizen_id = $1', [CARLOS])).rows) {
      await c.query(`SELECT lw_set_cause('position_cause', 'test:park')`);
      await c.query('UPDATE vehicles SET logical_position = $2 WHERE id = $1', [v.id, at]);
    }
  });
}

beforeAll(async () => {
  db = await createTestDatabase('govescortdirect');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await seedGovernorStaff(pool, RULES);

  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  const outbox = new CommandOutbox({ pool, notifier, logger });
  engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
  escort = new GovEscort({ clock, logger, capabilities: ['escort'] });
  escort.register({ ticks, outbox, tasks: engine });
  const agent = new AgentService({ pool, clock, engine, logger, delegation: escort, config: { talkEnabled: true } });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  await online(GOVERNOR);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  // Como no servidor: o jogador que é governador também contratou o Carlos (sem contrato, o Carlos
  // recusa a chamada direta com R02, como sempre; o vínculo pelo cargo é o do chefe).
  const govId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
  await pool.query(
    `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
     VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
    [CARLOS, govId],
  );
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('escolta na chamada direta ao motorista', () => {
  it('SMS do governador direto ao Carlos: aceita e a comitiva sai como pelo chefe (2 viaturas pela verba)', async () => {
    const budget = await securityBudget(pool, PLAY_VT);
    const d = await message(GOVERNOR, SEED_PHONES.carlos, 'me busca na prefeitura');
    expect(d).toMatchObject({ outcome: 'accept', citizen_id: CARLOS });
    const chain = await carlosOpenTasks();
    expect(chain).toHaveLength(1);
    const ms = await motorcadesOf(d.id);
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ leader_citizen_id: CARLOS, chief_citizen_id: STAFF_IDS.chief, state: 'planned', cars: 2, chain_task_ids: chain });
    expect(Number(ms[0].budget_cents)).toBe(budget.weekly_cents);
    const mem = (await pool.query('SELECT citizen_id FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot', [ms[0].id])).rows.map((r) => r.citizen_id);
    expect(mem).toEqual([STAFF_IDS.guard1, STAFF_IDS.guard2]);
    // as viaturas nascem logo que o carro do motorista está no jogo, escondidas perto dele (com a
    // prontidão, o motorista materializa no turno do aceite: as viaturas vêm no mesmo teto)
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
    const cars = (
      await pool.query<{ payload: { citizen_id: string; relevant_citizenid: string; coords: unknown } }>(
        `SELECT b.payload FROM motorcade_members m JOIN bridge_commands b ON b.idempotency_key = m.cmd_key WHERE m.motorcade_id = $1 ORDER BY m.slot`,
        [ms[0].id],
      )
    ).rows.map((x) => x.payload);
    expect(cars).toMatchObject([
      // atrás do Carlos (heading 90): o 1º a 35 m, o 2º a 70 m
      { citizen_id: STAFF_IDS.guard1, relevant_citizenid: GOVERNOR, coords: { x: -165.5, y: -900.25, z: 30 } },
      { citizen_id: STAFF_IDS.guard2, relevant_citizenid: GOVERNOR, coords: { x: -130.5, y: -900.25, z: 30 } },
    ]);
  });

  it('pedido de novo ao chefe com a comitiva ativa: nenhuma comitiva nova, só estende a cadeia', async () => {
    const before = await countMotorcades();
    const d = await message(GOVERNOR, CHIEF_PHONE, 'agora me leva pro aeroporto');
    expect(await motorcadesOf(d.id)).toEqual([]);
    expect(await countMotorcades()).toBe(before);
    await endRide();
    await park();
  });

  it('pelo chefe: uma comitiva só para o pedido (o turno delegado não monta outra pelo motorista)', async () => {
    const before = await countMotorcades();
    const d = await message(GOVERNOR, CHIEF_PHONE, 'me busca na prefeitura');
    expect(d).toMatchObject({ outcome: 'accept', citizen_id: STAFF_IDS.chief });
    const ms = await motorcadesOf(d.id);
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ state: 'planned', cars: 2 });
    expect(await countMotorcades()).toBe(before + 1);
    await endRide();
    await park();
  });

  it('presencial (falando com o Carlos ao lado): mesma comitiva', async () => {
    const d = await message(GOVERNOR, SEED_PHONES.carlos, 'me leva pra prefeitura', true);
    expect(d).toMatchObject({ outcome: 'accept', citizen_id: CARLOS });
    expect(await motorcadesOf(d.id)).toHaveLength(1);
    await endRide();
    await park();
  });

  it('outro patrão do Carlos (não o governador): corrida sem escolta', async () => {
    const otherId = (
      await pool.query<{ id: string }>(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Outro Patrão', $1) RETURNING id`, [OTHER])
    ).rows[0]!.id;
    await online(OTHER);
    await pool.query(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
       VALUES ($1, $2, 'Motorista particular', 'employee', 90000, '2000-01-01', 'contract:teste')`,
      [CARLOS, otherId],
    );
    const before = await countMotorcades();
    const d = await message(OTHER, SEED_PHONES.carlos, 'me busca na prefeitura');
    expect(d.outcome).toBe('accept');
    expect(await motorcadesOf(d.id)).toEqual([]);
    expect(await countMotorcades()).toBe(before);
    await withTransaction(pool, async (c) => engine.cancelTasks(c, await carlosOpenTasks(), 'requester_cancel', 'decision:teste'));
    await park();
  });

  it('sem verba de segurança: a corrida sai, a comitiva nasce cancelled (no_budget) e sem viaturas', async () => {
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT '2027-W02', income_tax_bps, consumption_tax_bps, 0, shares_bps, 'admin:teste' FROM fiscal_params ORDER BY id DESC LIMIT 1`,
    );
    expect((await securityBudget(pool, PLAY_VT)).weekly_cents).toBe(0);
    const d = await message(GOVERNOR, SEED_PHONES.carlos, 'me busca na prefeitura');
    expect(d.outcome).toBe('accept');
    const ms = await motorcadesOf(d.id);
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ state: 'cancelled', cars: 0, end_reason: 'no_budget' });
    expect((await pool.query('SELECT 1 FROM motorcade_members WHERE motorcade_id = $1', [ms[0].id])).rows).toEqual([]);
  });
});
