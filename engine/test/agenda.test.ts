// Agenda do governador (F5-20, ADR 0018): o governador pede por SMS ou cara a cara ao vice, a um
// secretário ou a um deputado para marcar uma reunião; o NPC decide pelo cargo, pela relação, pelo
// interesse e pela lealdade (aceita, recusa ou propõe outra hora); a reunião aceita entra na agenda
// (aba Agenda do /governo), tem lembrete por SMS e, na hora, o NPC espera no gabinete do palácio. Sem
// comparecimento na tolerância, a falta custa na relação e vira memória com a causa. Sem a capacidade
// gov_agenda da ponte, a reunião sem comparecimento expira sem custo.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { agendaSections, ensureAgendaSupport, GovAgenda, type MeetingStatus } from '../src/domain/government/agenda/service.js';
import { answerOfScore, planMeeting, replyText } from '../src/domain/government/agenda/rules.js';
import { bindPlayerGovernor, defaultGovRegistry, ensureAdvisorPhones, govOptions, seedGovernment } from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { setTemperamentOverride, writeEntry } from '../src/domain/relations/repository.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: process.env.TEST_LOG ?? 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
// Terça, 12/01/2027, 10h.
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXAGND1';
const GOV_PHONE = '5557654399';
const TOKEN = 'token-de-teste-agenda-0123456789abcdef';
const PHONES = { vice: '5550100200', security: '5550100201', health: '5550100202', education: '5550100203', infra: '5550100204' } as const;
const at = (iso: string) => new Date(`${iso}:00.000Z`);

const rel = { ...DEFAULT_REL_CONFIG, enabled: true };
const agenda = new GovAgenda({ cfg: { enabled: true, physical: true, remindMin: 30, toleranceMin: 20 }, rel, logger });
/** Ponte sem gov_agenda: o NPC não aparece e a falta não custa. */
const noBridge = new GovAgenda({ cfg: { enabled: true, physical: false, remindMin: 30, toleranceMin: 20 }, rel, logger });

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let governorId = '';
const npc: Record<keyof typeof PHONES | 'deputy', string> = { vice: '', security: '', health: '', education: '', infra: '', deputy: '' };

type Traits = { temper: number; loyalty: number; warmth: number; grudge: number; trust_baseline: number };
const MEDIAN: Traits = { temper: 50, loyalty: 50, warmth: 50, grudge: 50, trust_baseline: 50 };

async function ingest(type: string, payload: Record<string, unknown>, id = randomUUID()): Promise<string> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id, type, occurred_at: new Date().toISOString(), payload } as never]);
  expect(r.rejected).toEqual([]);
  return id;
}

/** Uma mensagem do governador ao NPC, pelo gancho antes do turno. */
async function ask(npcId: string, text: string, vt: Date, opts: { channel?: 'sms' | 'presencial'; from?: string } = {}) {
  const eventId = randomUUID();
  const reply = await withTransaction(pool, (c) =>
    agenda.handle(c, { eventId, npcId, requesterCitizenid: opts.from ?? GOVERNOR, text, channel: opts.channel ?? 'sms', at: vt }),
  );
  return { eventId, reply };
}

/** Uma passada do tick, com os comandos gravados no fim da transação (como o scheduler). */
async function step(vt: Date, a: GovAgenda = agenda): Promise<number> {
  return withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    const n = await a.step(c, vt, 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
    return n;
  });
}

interface Row {
  id: string;
  status: MeetingStatus;
  starts_virtual: Date | null;
  requested_virtual: Date | null;
  reminded_virtual: Date | null;
  attended_virtual: Date | null;
  closed_virtual: Date | null;
  channel: string;
  caused_by: string;
  decision: { inputs: { role: string; bloc?: string; regard: string }; terms: { role: number; regard: number; interest: number; loyalty: number; score: number }; answer: string; plan: { status: string; counter: boolean; why?: string } };
}

/** A reunião mais recente do governador com o NPC. */
async function meeting(npcId: string): Promise<Row> {
  return (
    await pool.query<Row>(
      `SELECT id, status, starts_virtual, requested_virtual, reminded_virtual, attended_virtual, closed_virtual, channel, caused_by, decision
         FROM gov_meetings WHERE npc_citizen_id = $1 ORDER BY created_at DESC, asked_virtual DESC LIMIT 1`,
      [npcId],
    )
  ).rows[0]!;
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}

async function smsTo(subject: string) {
  return (
    await pool.query<{ idempotency_key: string; caused_by: string; deadline: Date | null; payload: { from_number: string; to_citizenid: string; to_number: string; text: string } }>(
      `SELECT idempotency_key, caused_by, deadline, payload FROM bridge_commands WHERE type = 'phone.send_message' AND idempotency_key = $1`,
      [`gov:agenda:${subject}`],
    )
  ).rows;
}

async function eventsOf(meetingId: string) {
  return (
    await pool.query<{ type: string; caused_by: string; payload: Record<string, unknown> }>(
      `SELECT type, caused_by, payload FROM world_events WHERE type LIKE 'gov.meeting.%' AND payload->>'meeting_id' = $1 ORDER BY ingest_seq NULLS LAST, occurred_at`,
      [meetingId],
    )
  ).rows;
}

beforeAll(async () => {
  db = await createTestDatabase('govagenda');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await ensureAdvisorPhones(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  const outbox = new CommandOutbox({ pool, notifier, logger });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox, ticks: new TickRegistry() });
  const service = new AgentService({ pool, clock, engine, logger, relations: rel, preTurn: agenda, config: { civic: true } });
  worker = new AgentTurnWorker({ pool, agent: service, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governadora Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 });
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
  await pool.query(`UPDATE citizens SET sex = 'f' WHERE id = $1`, [governorId]);
  for (const k of Object.keys(PHONES) as (keyof typeof PHONES)[]) {
    npc[k] = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE phone_number = $1', [PHONES[k]])).rows[0]!.id;
  }
  // Um deputado do partido do governo (base).
  npc.deputy = (
    await pool.query<{ id: string }>(
      `SELECT m.holder_citizen_id AS id FROM mandates m JOIN mandates g ON g.office_code = 'state.governor' AND g.status = 'active'
        WHERE m.office_code LIKE 'state.deputy.%' AND m.status = 'active' AND m.party_code = g.party_code ORDER BY m.office_code LIMIT 1`,
    )
  ).rows[0]!.id;
  // Persona fixa (o seed sorteia por banco): lealdade 50, termo 0.
  for (const id of Object.values(npc)) {
    await withTransaction(pool, (c) => setTemperamentOverride(c, rel, id, MEDIAN, `seed:teste-agenda-${randomUUID()}`, PLAY_VT));
  }
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('capacidade gov_agenda', () => {
  it('sem a capacidade: alerta gov.agenda_unsupported com a causa do boot', async () => {
    expect(await ensureAgendaSupport(pool, ['talk', 'gov_agenda'], 'boot-a')).toBe(true);
    expect(await count(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.agenda_unsupported'`)).toBe(0);
    expect(await ensureAgendaSupport(pool, ['talk'], 'boot-b')).toBe(false);
    const a = await pool.query<{ caused_by: string; detail: Record<string, unknown> }>(`SELECT caused_by, detail FROM system_alerts WHERE kind = 'gov.agenda_unsupported'`);
    expect(a.rows).toEqual([{ caused_by: 'boot:boot-b', detail: { capabilities: ['talk'], required: 'gov_agenda' } }]);
  });
});

describe('o pedido e a decisão do NPC', () => {
  it('o vice aceita a hora pedida: reunião marcada, com a conta da decisão e o evento', async () => {
    const { eventId, reply } = await ask(npc.vice, 'Vamos marcar uma reunião amanhã às 15h?', PLAY_VT);
    expect(reply).toEqual({ text: 'Combinado, governadora. Estarei no gabinete do palácio amanhã às 15h.', tone: 'concordar', by: 'meeting_scheduled' });
    const m = await meeting(npc.vice);
    expect(m).toMatchObject({ status: 'scheduled', starts_virtual: at('2027-01-13T15:00'), requested_virtual: at('2027-01-13T15:00'), channel: 'sms', caused_by: `event:${eventId}` });
    expect(m.decision).toMatchObject({ inputs: { role: 'vice_governor', regard: 'neutral' }, terms: { role: 250, regard: 0, loyalty: 0 }, answer: 'accept', plan: { status: 'scheduled', counter: false } });
    expect((await eventsOf(m.id)).map((e) => [e.type, e.caused_by])).toEqual([['gov.meeting.scheduled', `event:${eventId}`]]);
  });

  it('pedir de novo não duplica: o NPC lembra o horário marcado', async () => {
    const { reply } = await ask(npc.vice, 'podemos fazer uma reunião?', PLAY_VT);
    expect(reply).toMatchObject({ by: 'meeting_existing', text: 'Já estamos marcados amanhã às 15h, governadora, no gabinete do palácio.' });
    expect(await count('SELECT count(*) AS n FROM gov_meetings WHERE npc_citizen_id = $1', [npc.vice])).toBe(1);
  });

  it('outro jogador, mensagem sem pedido ou NPC sem cargo: segue o turno de sempre', async () => {
    expect((await ask(npc.vice, 'vamos marcar uma reunião amanhã às 9h', PLAY_VT, { from: 'OUTRO123' })).reply).toBeNull();
    expect((await ask(npc.education, 'como vão as escolas?', PLAY_VT)).reply).toBeNull();
    expect((await ask(SEED_IDS.citizens.carlos, 'vamos marcar uma reunião amanhã às 9h', PLAY_VT)).reply).toBeNull();
    expect(await count('SELECT count(*) AS n FROM gov_meetings')).toBe(1);
  });

  it('sem hora, a secretária propõe; o sim confirma; desmarcar encerra; desmarcar de novo, nada a desmarcar', async () => {
    let r = await ask(npc.infra, 'podemos ter uma reunião?', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_proposed', tone: 'neutro', text: 'Posso hoje ao meio-dia, no gabinete do palácio. Fica bom para a senhora?' });
    expect(await meeting(npc.infra)).toMatchObject({ status: 'proposed', starts_virtual: at('2027-01-12T12:00'), requested_virtual: null });
    r = await ask(npc.infra, 'pode ser!', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_confirmed', text: 'Fechado. Estarei no gabinete do palácio hoje ao meio-dia.' });
    const m = await meeting(npc.infra);
    expect(m.status).toBe('scheduled');
    r = await ask(npc.infra, 'vou ter que desmarcar a reunião', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_cancelled', text: 'Tudo bem, governadora, reunião desmarcada.' });
    expect(await meeting(npc.infra)).toMatchObject({ id: m.id, status: 'cancelled', closed_virtual: PLAY_VT });
    r = await ask(npc.infra, 'desmarca a reunião', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_nothing_to_cancel' });
    expect((await eventsOf(m.id)).map((e) => e.type)).toEqual(['gov.meeting.proposed', 'gov.meeting.scheduled', 'gov.meeting.cancelled']);
  });

  it('hora fora do expediente: contraproposta; o não desiste; hora em cima de outra reunião: a seguinte livre', async () => {
    let r = await ask(npc.infra, 'vamos marcar uma reunião às 22h', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_counter', text: 'Nesse horário não consigo, governadora. Posso amanhã às 8h, no gabinete do palácio. Pode ser?' });
    expect((await meeting(npc.infra)).decision.plan).toMatchObject({ status: 'proposed', counter: true, why: 'off_hours' });
    r = await ask(npc.infra, 'não, deixa', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_dropped' });
    expect((await meeting(npc.infra)).status).toBe('cancelled');
    // Às 15h de amanhã a governadora já tem o vice: a secretária propõe as 16h.
    r = await ask(npc.infra, 'quero uma reunião amanhã às 15h', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_counter' });
    expect(await meeting(npc.infra)).toMatchObject({ status: 'proposed', starts_virtual: at('2027-01-13T16:00') });
    expect((await meeting(npc.infra)).decision.plan.why).toBe('busy');
    r = await ask(npc.infra, 'fechado', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_confirmed' });
    expect(await meeting(npc.infra)).toMatchObject({ status: 'scheduled', starts_virtual: at('2027-01-13T16:00') });
  });

  it('recusa: secretário desleal e com a relação ruim não marca', async () => {
    await withTransaction(pool, (c) => setTemperamentOverride(c, rel, npc.health, { ...MEDIAN, loyalty: 0 }, `seed:teste-agenda-${randomUUID()}`, PLAY_VT));
    await withTransaction(pool, (c) =>
      writeEntry(c, rel, {
        subject: npc.health,
        object: governorId,
        kind: 'insult',
        source: 'speech',
        idempotencyKey: `teste:agenda:${randomUUID()}`,
        causedBy: `event:${randomUUID()}`,
        at: PLAY_VT,
        delta: () => ({ affection: -60_000, trust: -60_000, anger: 70_000, grudge: 40_000 }),
      }),
    );
    const r = await ask(npc.health, 'vamos marcar uma reunião amanhã às 10h', PLAY_VT);
    expect(r.reply).toEqual({ text: 'Agora não vejo como, governadora. Fica para outra ocasião.', tone: 'recusar', by: 'meeting_refused' });
    const m = await meeting(npc.health);
    expect(m).toMatchObject({ status: 'declined', starts_virtual: null });
    expect(m.decision).toMatchObject({ inputs: { role: 'secretary', regard: 'bad' }, terms: { role: 300, regard: -450, loyalty: -200 }, answer: 'refuse' });
  });

  it('deputado da base: o bloco entra na conta e o desfecho segue a regra', async () => {
    await ask(npc.deputy, 'vamos marcar uma reunião sexta às 10h', PLAY_VT);
    const m = await meeting(npc.deputy);
    expect(m.decision.inputs).toMatchObject({ role: 'deputy', bloc: 'base' });
    expect(m.decision.terms.role).toBe(150);
    const t = m.decision.terms;
    expect(t.score).toBe(t.role + t.regard + t.interest + t.loyalty);
    const want = planMeeting(answerOfScore(t.score), { requested: at('2027-01-15T10:00'), day: null }, PLAY_VT, []);
    expect(m.status).toBe(want.status);
  });
});

describe('o tick: lembrete, chegada, comparecimento e falta', () => {
  let app: FastifyInstance;
  let bare: FastifyInstance;
  let routeVt = at('2027-01-13T15:05');
  const auth = { authorization: `Bearer ${TOKEN}` };

  beforeAll(async () => {
    app = await buildApp({
      config: { LW_BRIDGE_TOKEN: TOKEN },
      pool,
      logger,
      agenda: { pool, agenda, virtualNow: async () => routeVt },
    });
    bare = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger });
  });

  afterAll(async () => {
    await app?.close();
    await bare?.close();
  });

  it('lembrete por SMS uma vez, do número do NPC, no histórico da conversa', async () => {
    const vice = await meeting(npc.vice);
    await step(at('2027-01-13T14:00'));
    expect(await smsTo(`meeting:${vice.id}:reminder`)).toEqual([]);
    await step(at('2027-01-13T14:35'));
    const s = await smsTo(`meeting:${vice.id}:reminder`);
    expect(s).toHaveLength(1);
    expect(s[0]!.payload).toEqual({
      from_number: PHONES.vice,
      to_citizenid: GOVERNOR,
      to_number: GOV_PHONE,
      text: 'Governadora, lembrando: nossa reunião é hoje às 15h, no gabinete do palácio.',
    });
    expect(s[0]!.deadline).not.toBeNull();
    expect((await meeting(npc.vice)).reminded_virtual).toEqual(at('2027-01-13T14:35'));
    expect(await count(`SELECT count(*) AS n FROM npc_proactive_messages WHERE channel = 'gov_agenda' AND npc_citizen_id = $1`, [npc.vice])).toBe(1);
    await step(at('2027-01-13T14:40'));
    expect(await smsTo(`meeting:${vice.id}:reminder`)).toHaveLength(1);
    // A da secretária (16h) ainda não.
    expect(await smsTo(`meeting:${(await meeting(npc.infra)).id}:reminder`)).toEqual([]);
  });

  it('na hora, o NPC espera no gabinete: a ponte vê o visitante; o comparecimento pela ponte conta', async () => {
    await step(at('2027-01-13T15:00'));
    const vice = await meeting(npc.vice);
    expect(vice.status).toBe('waiting');
    const res = await app.inject({ method: 'GET', url: `/v1/bridge/agenda?citizenid=${GOVERNOR}`, headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ governor: true, now_virtual: routeVt.toISOString(), visitor: { meeting_id: vice.id, citizen_id: npc.vice, status: 'waiting' } });
    expect(body.visitor.ped_model).toMatch(/^[a-z0-9_]+$/i);
    expect(body.meetings.map((m: { id: string }) => m.id)).toEqual(expect.arrayContaining([vice.id, (await meeting(npc.infra)).id]));

    const attend = () => app.inject({ method: 'POST', url: '/v1/bridge/agenda/attend', headers: auth, payload: { citizenid: GOVERNOR, meeting_id: vice.id } });
    let a = await attend();
    expect(a.statusCode).toBe(200);
    expect(a.json()).toEqual({ ok: true, status: 'held' });
    expect(await meeting(npc.vice)).toMatchObject({ status: 'held', attended_virtual: routeVt });
    const ev = await eventsOf(vice.id);
    expect(ev.at(-1)).toMatchObject({ type: 'gov.meeting.held', payload: { by: 'bridge' } });
    expect(ev.at(-1)!.caused_by).toMatch(/^bridge_agenda:[0-9a-f-]{36}$/);
    // De novo: nada muda.
    a = await attend();
    expect(a.json()).toEqual({ ok: true, status: 'held' });
    expect((await eventsOf(vice.id)).filter((e) => e.type === 'gov.meeting.held')).toHaveLength(1);
  });

  it('depois da reunião, o NPC vai embora (o visitante some)', async () => {
    await step(at('2027-01-13T15:35'));
    expect((await meeting(npc.vice)).closed_virtual).toEqual(at('2027-01-13T15:35'));
    routeVt = at('2027-01-13T15:40');
    const body = (await app.inject({ method: 'GET', url: `/v1/bridge/agenda?citizenid=${GOVERNOR}`, headers: auth })).json();
    expect(body.visitor).toBeNull();
  });

  it('falta: relação, memória com a causa e SMS, uma vez', async () => {
    const infra = await meeting(npc.infra);
    await step(at('2027-01-13T15:40'));
    expect(await smsTo(`meeting:${infra.id}:reminder`)).toHaveLength(1);
    await step(at('2027-01-13T16:00'));
    expect((await meeting(npc.infra)).status).toBe('waiting');
    await step(at('2027-01-13T16:19'));
    expect((await meeting(npc.infra)).status).toBe('waiting');
    await step(at('2027-01-13T16:20'));
    expect(await meeting(npc.infra)).toMatchObject({ status: 'missed', closed_virtual: at('2027-01-13T16:20') });
    const cause = `meeting:${infra.id}:missed`;
    const entries = await pool.query<{ kind: string; source: string; d_trust: number; d_anger: number; caused_by: string }>(
      `SELECT kind, source, d_trust, d_anger, caused_by FROM relationship_entries WHERE subject_id = $1 AND object_id = $2 AND kind = 'meeting_no_show'`,
      [npc.infra, governorId],
    );
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0]).toMatchObject({ source: 'commitment', caused_by: cause });
    expect(Number(entries.rows[0]!.d_trust)).toBeLessThan(0);
    expect(Number(entries.rows[0]!.d_anger)).toBeGreaterThan(0);
    const mem = await pool.query<{ content: string; source: string; caused_by: string; subject_ref: string }>(
      `SELECT content, source, caused_by, subject_ref FROM memories WHERE citizen_id = $1 AND source LIKE 'witnessed:meeting:%'`,
      [npc.infra],
    );
    expect(mem.rows).toEqual([
      { content: 'A governadora marcou uma reunião comigo no palácio às 16h e não apareceu.', source: `witnessed:meeting:${infra.id}`, caused_by: cause, subject_ref: `citizen:${governorId}` },
    ]);
    const s = await smsTo(`meeting:${infra.id}:missed`);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ caused_by: cause, payload: { from_number: PHONES.infra, text: 'Esperei no gabinete do palácio, governadora, e a senhora não apareceu.' } });
    await step(at('2027-01-13T16:30'));
    expect(await count(`SELECT count(*) AS n FROM relationship_entries WHERE kind = 'meeting_no_show'`)).toBe(1);
    expect(await smsTo(`meeting:${infra.id}:missed`)).toHaveLength(1);
  });

  it('cara a cara com o NPC que espera: comparecimento pela conversa, e o turno segue', async () => {
    let r = await ask(npc.education, 'vamos marcar uma reunião amanhã às 18h', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_scheduled' });
    await step(at('2027-01-13T18:00'));
    const edu = await meeting(npc.education);
    expect(edu.status).toBe('waiting');
    r = await ask(npc.education, 'boa tarde, secretário', at('2027-01-13T18:05'), { channel: 'presencial' });
    expect(r.reply).toBeNull();
    expect(await meeting(npc.education)).toMatchObject({ status: 'held', attended_virtual: at('2027-01-13T18:05') });
    expect((await eventsOf(edu.id)).at(-1)).toMatchObject({ type: 'gov.meeting.held', caused_by: `event:${r.eventId}`, payload: { by: 'talk' } });
  });

  it('sem a capacidade da ponte: o NPC não aparece e a reunião expira sem custo', async () => {
    const r = await ask(npc.security, 'vamos marcar uma reunião amanhã às 19h', PLAY_VT);
    expect(r.reply).toMatchObject({ by: 'meeting_scheduled' });
    await step(at('2027-01-13T19:00'), noBridge);
    expect((await meeting(npc.security)).status).toBe('waiting');
    const state = await withTransaction(pool, (c) => noBridge.bridgeState(c, GOVERNOR, at('2027-01-13T19:05')));
    expect(state.visitor).toBeNull();
    await step(at('2027-01-13T19:20'), noBridge);
    const m = await meeting(npc.security);
    expect(m.status).toBe('expired');
    expect((await eventsOf(m.id)).at(-1)).toMatchObject({ type: 'gov.meeting.expired', payload: { reason: 'no_bridge' } });
    expect(await count(`SELECT count(*) AS n FROM relationship_entries WHERE subject_id = $1 AND kind = 'meeting_no_show'`, [npc.security])).toBe(0);
    expect(await smsTo(`meeting:${m.id}:missed`)).toEqual([]);
  });

  it('proposta sem resposta expira em 6 horas', async () => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO gov_meetings (id, governor_citizen_id, npc_citizen_id, status, starts_virtual, asked_virtual, channel, source_event_id, decision, caused_by)
       VALUES ($1, $2, $3, 'proposed', $4, $5, 'sms', $6, '{}'::jsonb, 'test:agenda')`,
      [id, governorId, npc.health, at('2027-01-14T10:00'), at('2027-01-13T20:00'), randomUUID()],
    );
    await step(at('2027-01-14T01:59'));
    expect((await pool.query('SELECT status FROM gov_meetings WHERE id = $1', [id])).rows[0]).toEqual({ status: 'proposed' });
    await step(at('2027-01-14T02:00'));
    expect((await pool.query('SELECT status FROM gov_meetings WHERE id = $1', [id])).rows[0]).toEqual({ status: 'expired' });
    expect((await eventsOf(id)).at(-1)).toMatchObject({ type: 'gov.meeting.expired', payload: { reason: 'proposal_unanswered' } });
  });

  it('rotas: token, validação, reunião alheia e ponte sem a capacidade', async () => {
    expect((await app.inject({ method: 'GET', url: `/v1/bridge/agenda?citizenid=${GOVERNOR}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/agenda?citizenid=a-b', headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/bridge/agenda/attend', headers: auth, payload: { citizenid: GOVERNOR, meeting_id: 'x' } })).statusCode).toBe(400);
    const unknown = await app.inject({ method: 'POST', url: '/v1/bridge/agenda/attend', headers: auth, payload: { citizenid: GOVERNOR, meeting_id: randomUUID() } });
    expect(unknown.statusCode).toBe(404);
    const other = await app.inject({ method: 'POST', url: '/v1/bridge/agenda/attend', headers: auth, payload: { citizenid: 'OUTRO123', meeting_id: (await meeting(npc.vice)).id } });
    expect(other.statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/agenda?citizenid=OUTRO123', headers: auth })).json()).toEqual({ governor: false, meetings: [], visitor: null });
    expect((await bare.inject({ method: 'GET', url: `/v1/bridge/agenda?citizenid=${GOVERNOR}`, headers: auth })).statusCode).toBe(404);
  });
});

describe('aba Agenda do painel', () => {
  it('as próximas e as últimas encerradas, com o cargo de quem', async () => {
    const { sections } = await withTransaction(pool, async (c) => agendaSections(c, at('2027-01-13T20:00')));
    expect(sections.map((s) => s.title)).toEqual(['Próximas reuniões', 'Últimas encerradas']);
    const past = sections[1]!.rows.map((r) => `${r.label} | ${r.value}`);
    expect(past.some((l) => l.includes('qua 13/01 16:00 · você faltou') && /Infraestrutura/.test(l))).toBe(true);
    expect(past.some((l) => l.includes('qua 13/01 15:00 · realizada'))).toBe(true);
    expect(past.some((l) => l.includes('recusada'))).toBe(true);
  });

  it('a visão entra no painel do governador, só dele, depois das de sempre', () => {
    const reg = defaultGovRegistry().setView('agenda', agenda.view());
    expect(reg.viewNames().at(-1)).toBe('agenda');
    expect(reg.views.get('agenda')).toMatchObject({ title: 'Agenda', public: false });
  });
});

describe('pelo agente: o SMS ao NPC é respondido antes do turno', () => {
  it('sem decisão do agente; marcador pre_turn e a resposta pelo número do NPC', async () => {
    const id = await ingest('phone.message.inbound', { from_citizenid: GOVERNOR, from_number: GOV_PHONE, to_number: PHONES.education, text: 'vamos marcar uma reunião na sexta às 15h', has_embed: false });
    await worker.drain();
    expect(await count('SELECT count(*) AS n FROM agent_decisions WHERE inbound_event_id = $1', [id])).toBe(0);
    const marker = await pool.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${id}`]);
    expect(marker.rows).toEqual([{ payload: { citizen_id: npc.education, reason: 'pre_turn', by: 'meeting_scheduled' } }]);
    const reply = await pool.query<{ payload: { from_number: string; to_number: string; text: string } }>(
      `SELECT payload FROM bridge_commands WHERE type = 'phone.send_message' AND idempotency_key = $1`,
      [`event:${id}:meeting_scheduled`],
    );
    expect(reply.rows).toHaveLength(1);
    expect(reply.rows[0]!.payload).toMatchObject({ from_number: PHONES.education, to_number: GOV_PHONE });
    // O relógio do agente anda (escala 60): a fala usa a hora virtual do turno.
    const vt = (await pool.query<{ v: Date }>(`SELECT virtual_time AS v FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${id}`])).rows[0]!.v;
    expect(reply.rows[0]!.payload.text).toBe(replyText('scheduled', { sex: 'f', at: at('2027-01-15T15:00'), now: vt }));
    expect(await meeting(npc.education)).toMatchObject({ status: 'scheduled', starts_virtual: at('2027-01-15T15:00'), caused_by: `event:${id}` });
  });

  it('mensagem sem pedido: o turno de sempre (com decisão do agente)', async () => {
    const id = await ingest('phone.message.inbound', { from_citizenid: GOVERNOR, from_number: GOV_PHONE, to_number: PHONES.education, text: 'bom dia, tudo bem por aí?', has_embed: false });
    await worker.drain();
    expect(await count('SELECT count(*) AS n FROM agent_decisions WHERE inbound_event_id = $1', [id])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM world_events WHERE type = 'agent.inbound_ignored' AND caused_by = $1`, [`event:${id}`])).toBe(0);
  });
});
