// A equipe do governo reconhece o governador em exercício sem vínculo de emprego: o Roberto (chefe da
// segurança, ocupação paga pelo Estado, employer_citizen_id nulo) sabe que quem escreve é o
// governador. Vale no contexto da resposta (speaker 'governor'), no snapshot do solicitante
// (relation 'governor' e rótulo do cargo) e no contexto do parser (relationship). Com a escolta ligada
// e os seguranças DESLIGADOS (o chefe sem voz, caso do bug), e sem tocar em salário nem cobrança.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { readReplyContext } from '../src/agent/ReplyContext.js';
import { readNpcSnapshot, readRequesterSnapshot } from '../src/agent/snapshot.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import type { AgentContext, ReplyCandidate, ReplyComposeInput, ReplyTextComposer } from '../src/domain/agent/index.js';
import { createIntentParser } from '../src/domain/agent/parser/factory.js';
import type { IntentParser } from '../src/domain/agent/parser/IntentParser.js';
import { renderIntentPrompt, INTENT_SYSTEM_PROMPT_GOV } from '../src/domain/agent/parser/llm/prompt.js';
import { renderReplyPrompt } from '../src/domain/agent/reply/llm/prompt.js';
import {
  bindPlayerGovernor,
  CHIEF_PHONE,
  GovEscort,
  govOptions,
  seedGovernment,
  seedGovernorStaff,
  servedPrincipal,
  STAFF_IDS,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'SK10YLWN';
const OTHER = 'QBXOUTRS1';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;
const ROBERTO = STAFF_IDS.chief;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let governorId = '';
let otherId = '';

/** Compositor falso: grava cada entrada; sem verba, o template sai. */
const composed: ReplyComposeInput[] = [];
const composer: ReplyTextComposer = {
  name: 'llm',
  compose: async (input): Promise<ReplyCandidate> => {
    composed.push(input);
    return { ok: false, reason: 'budget_exhausted' };
  },
};

/** Parser de regras que guarda o contexto que recebeu (o mesmo que o LLM veria). */
const contexts: AgentContext[] = [];
const rules = createIntentParser({ env: { LW_LLM_ENABLED: 'false' }, gov: true });
const spyParser: IntentParser = {
  name: 'rules',
  parse: async (input) => {
    contexts.push(input.context);
    return rules.parse(input);
  },
};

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

async function sms(from: string, text: string) {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id,
      type: 'phone.message.inbound',
      occurred_at: new Date().toISOString(),
      payload: { from_citizenid: from, from_number: from === GOVERNOR ? '5551234' : '5554321', to_number: CHIEF_PHONE, text, has_embed: false },
    },
  ]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  return (
    await pool.query<{ id: string; outcome: string; reasons: string[]; citizen_id: string; reply_target: Record<string, unknown> }>(
      'SELECT id, outcome, reasons, citizen_id, reply_target FROM agent_decisions WHERE inbound_event_id = $1',
      [id],
    )
  ).rows[0]!;
}

async function recognition(c: PoolClient, npcId: string, requesterId: string) {
  const npc = (await readNpcSnapshot(c, npcId, PLAY_VT, { defaultReservationWageCents: 10_000, lock: false })).snapshot;
  const req = await readRequesterSnapshot(c, npc, requesterId, PLAY_VT);
  const rc = await readReplyContext(c, { npcId, requesterId, decisionId: randomUUID(), virtualTime: PLAY_VT, label: req.label });
  return { req, speaker: rc.speaker };
}

/** Roda `fn` numa transação desfeita no fim (o mundo do teste não muda). */
async function rolledBack<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

beforeAll(async () => {
  db = await createTestDatabase('govstaffrec');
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
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  engine.register({ events, outbox, ticks });
  // Escolta ligada, seguranças desligados (LW_GOV_GUARDS_ENABLED=false): o chefe não tem voz.
  const escort = new GovEscort({ clock, logger, capabilities: ['escort'] });
  escort.register({ ticks, outbox, tasks: engine });
  const agent = new AgentService({ pool, clock, engine, logger, delegation: escort, replyComposer: composer, parser: spyParser, rulesParser: rules });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  await online(GOVERNOR);
  await online(OTHER);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
  // O jogador comum ganha cadastro na 1ª mensagem.
  await sms(OTHER, 'boa tarde');
  otherId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [OTHER])).rows[0]!.id;
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('o Roberto reconhece o governador sem vínculo de emprego', () => {
  it('a ocupação do Roberto continua sem patrão (o Estado paga; nada é cobrado do jogador)', async () => {
    const occ = (await pool.query('SELECT employer_citizen_id, salary_cents FROM occupations WHERE citizen_id = $1', [ROBERTO])).rows;
    expect(occ).toEqual([{ employer_citizen_id: null, salary_cents: '0' }]);
  });

  it('snapshot e contexto da resposta: o governador é o "governador" que ele serve; outro jogador não', async () => {
    await withTransaction(pool, async (c) => {
      const gov = await recognition(c, ROBERTO, governorId);
      expect(gov.req).toMatchObject({ label: 'governador', relation: 'governor', has_active_contract: false });
      expect(gov.speaker).toEqual({ relation: 'governor', label: 'governador' });
      const other = await recognition(c, ROBERTO, otherId);
      expect(other.req.relation).toBeUndefined();
      expect(other.req.label).toBe('amigo');
      expect(['stranger', 'known']).toContain(other.speaker.relation);
    });
  });

  it('"opa, preciso de seguranca": o parser e o compositor recebem o governador como o chefe que ele serve', async () => {
    contexts.length = 0;
    composed.length = 0;
    const d = await sms(GOVERNOR, 'opa, preciso de seguranca');
    expect(d.citizen_id).toBe(ROBERTO);
    expect(d.reply_target).toMatchObject({ requester_label: 'governador' });
    const ctx = contexts.at(-1)!;
    expect(ctx.requester).toEqual({ known_as: 'governador', relationship: expect.stringContaining('governador em exercício, a quem a pessoa serve') });
    const intentPrompt = renderIntentPrompt(ctx, { gov: true });
    expect(intentPrompt.system).toBe(INTENT_SYSTEM_PROMPT_GOV);
    expect(intentPrompt.system).toContain('nunca use ASK_CLARIFICATION para perguntar quem ele é');
    expect(intentPrompt.user).toContain('a quem a pessoa serve no trabalho');
    const input = composed.at(-1)!;
    expect(input.speaker).toMatchObject({ relation: 'governor', label: 'governador' });
    const replyPrompt = renderReplyPrompt(input).user;
    expect(replyPrompt).toContain('o governador em exercício, a quem a pessoa serve no trabalho: o chefe dela');
    expect(replyPrompt).toContain('"como_chama_o_contato": "governador"');
  });

  it('outro jogador escrevendo ao Roberto continua desconhecido (sem relationship, speaker não é governor)', async () => {
    contexts.length = 0;
    composed.length = 0;
    const d = await sms(OTHER, 'oi, tudo bem?');
    expect(d.citizen_id).toBe(ROBERTO);
    expect(contexts.at(-1)!.requester.relationship).toBeUndefined();
    expect(contexts.at(-1)!.requester.known_as).not.toBe('governador');
    if (composed.length) expect(composed.at(-1)!.speaker.relation).not.toBe('governor');
    const ride = await sms(OTHER, 'me busca na prefeitura');
    expect(ride).toMatchObject({ outcome: 'decline', reasons: ['R02_NO_ACTIVE_CONTRACT'] });
  });

  it('"me busca aqui e me leva pra prefeitura": o Roberto delega ao Carlos (F5-18) e a comitiva sai', async () => {
    const d = await sms(GOVERNOR, 'me busca aqui e me leva pra prefeitura');
    expect(d).toMatchObject({ outcome: 'accept', citizen_id: ROBERTO });
    expect(d.reply_target).toMatchObject({ requester_label: 'governador' });
    const tasks = (await pool.query<{ type: string; requester_citizen_id: string }>(
      `SELECT type, requester_citizen_id FROM tasks WHERE assignee_citizen_id = $1 ORDER BY created_at`,
      [CARLOS],
    )).rows;
    expect(tasks[0]).toMatchObject({ type: 'PICKUP_PLAYER', requester_citizen_id: governorId });
    expect(Number((await pool.query(`SELECT count(*) AS n FROM tasks WHERE assignee_citizen_id = $1`, [ROBERTO])).rows[0].n)).toBe(0);
    expect((await pool.query('SELECT chief_citizen_id FROM motorcades WHERE decision_id = $1', [d.id])).rows[0]).toMatchObject({ chief_citizen_id: ROBERTO });
  });

  it('novo mandato: o governador antigo deixa de ser reconhecido e o novo passa a ser', async () => {
    await rolledBack(async (c) => {
      await c.query(
        `UPDATE mandates SET status = 'ended', ended_reason = 'term_end', ended_virtual = $1
          WHERE office_code = 'state.governor' AND status = 'active'`,
        [PLAY_VT],
      );
      await c.query(
        `INSERT INTO mandates (office_code, holder_citizen_id, status, started_virtual, caused_by)
         VALUES ('state.governor', $1, 'active', $2, 'test:new_mandate')`,
        [otherId, PLAY_VT],
      );
      const old = await recognition(c, ROBERTO, governorId);
      expect(old.req.relation).toBeUndefined();
      expect(old.req.label).toBe('amigo');
      expect(old.speaker.relation).not.toBe('governor');
      const now = await recognition(c, ROBERTO, otherId);
      expect(now.req).toMatchObject({ label: 'governador', relation: 'governor' });
      expect(now.speaker).toMatchObject({ relation: 'governor', label: 'governador' });
    });
  });

  it('governadora: rótulo e concordância pelo sexo do cadastro', async () => {
    await rolledBack(async (c) => {
      await c.query(`UPDATE citizens SET sex = 'f' WHERE id = $1`, [governorId]);
      const r = await recognition(c, ROBERTO, governorId);
      expect(r.req.label).toBe('governadora');
      expect(r.speaker).toEqual({ relation: 'governor', label: 'governadora', sex: 'f' });
    });
  });

  it('secretário e vice nomeados também reconhecem o governador; seguranças e motorista da equipe também', async () => {
    await withTransaction(pool, async (c) => {
      const appointees = (
        await c.query<{ holder: string; kind: string }>(
          `SELECT m.holder_citizen_id AS holder, o.kind FROM mandates m JOIN offices o ON o.code = m.office_code
            WHERE m.status = 'active' AND o.kind IN ('secretary', 'vice_governor') AND m.holder_citizen_id IS NOT NULL`,
        )
      ).rows;
      expect(appointees.length).toBeGreaterThan(0);
      for (const a of appointees) {
        expect(await servedPrincipal(c, a.holder, governorId)).toMatchObject({ office: 'state.governor', role: a.kind, label: 'governador' });
        expect(await servedPrincipal(c, a.holder, otherId)).toBeNull();
      }
      for (const id of [STAFF_IDS.guard1, STAFF_IDS.guard2, CARLOS]) {
        expect(await servedPrincipal(c, id, governorId)).toMatchObject({ office: 'state.governor' });
      }
      // quem não é do governo não reconhece ninguém como governador
      expect(await servedPrincipal(c, SEED_IDS.citizens.marta, governorId)).toBeNull();
    });
  });
});
