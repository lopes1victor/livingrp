// ADR 0010 §5, §8.1 no turno real (#51): phone.message.inbound → worker → parser → Validator →
// SocialActRules.apply (social_acts → par → carma → memórias → tom) → decisão → resposta.
// Propostas "do LLM" entram por um parser injetado que soma social_acts ao turno das regras.
import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import { PROMISE_WHAT_QUESTION, RuleBasedIntentParser, type Decision, type IntentParser, type ParsedTurn, type SocialAct } from '../src/domain/agent/index.js';
import { ensureCitizenAccount, issueFromWorld, postTransaction } from '../src/domain/ledger/index.js';
import { DEFAULT_REL_CONFIG, MILLI, RelationshipEventConsumer, warmRulesVersion, type RelConfig } from '../src/domain/relations/index.js';
import { SocialActRules } from '../src/domain/relations/SocialActRules.js';
import { collectMetrics } from '../src/http/admin/metrics.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const logger = pino({ level: 'silent' });
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };

let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let engine: TaskEngine;
let outbox: CommandOutbox;

/** Propostas "do LLM" por texto exato da mensagem (somadas às das regras). */
const proposals = new Map<string, SocialAct[]>();
const rules = new RuleBasedIntentParser();
const llmish: IntentParser = {
  name: 'rules',
  parse: async (input) => {
    const turn = await rules.parse(input);
    const extra = proposals.get(input.context.message.text);
    if (!extra) return turn;
    return { ...turn, parser: 'llm', social_acts: [...(turn.social_acts ?? []), ...extra] };
  },
};

interface Harness {
  events: EventHandlerRegistry;
  agent: AgentService;
  worker: AgentTurnWorker;
}

function harness(cfg: RelConfig = DEFAULT_REL_CONFIG): Harness {
  const events = new EventHandlerRegistry();
  const agent = new AgentService({ pool: db.pool, clock, engine, logger, parser: llmish, relations: cfg });
  const worker = new AgentTurnWorker({ pool: db.pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);
  return { events, agent, worker };
}

let h: Harness;

interface Npc {
  id: string;
  phone: string;
}
interface Player {
  id: string;
  citizenid: string;
}

async function newNpc(opts: { title?: string; firstName?: string } = {}): Promise<Npc> {
  const id = randomUUID();
  const phone = `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
  await insertNpc(db.pool, {
    id,
    first_name: opts.firstName ?? 'Carlos',
    last_name: 'Teste',
    schedule: WORK_ALL_DAY,
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: phone,
  });
  if (opts.title) {
    await db.pool.query(
      `INSERT INTO occupations (citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
       VALUES ($1, $2, 'self_employed', 100, '2000-01-01', 'seed:teste')`,
      [id, opts.title],
    );
  }
  return { id, phone };
}

async function newPlayer(): Promise<Player> {
  const citizenid = `P${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'João Silva', $1) RETURNING id`,
    [citizenid],
  );
  return { id: rows[0]!.id, citizenid };
}

function inbound(npc: Npc, from: Player, text: string, id: string = randomUUID()) {
  return {
    id,
    type: 'phone.message.inbound',
    occurred_at: new Date().toISOString(),
    payload: { from_citizenid: from.citizenid, from_number: '5551234', to_number: npc.phone, text, has_embed: false },
  };
}

async function send(npc: Npc, from: Player, text: string, hh: Harness = h) {
  const ev = inbound(npc, from, text);
  const r = await ingestEvents({ pool: db.pool, registry: hh.events, logger, clock }, [ev]);
  expect(r.rejected).toEqual([]);
  await hh.worker.drain();
  return ev.id;
}

async function actsOf(eventId: string) {
  const { rows } = await db.pool.query(
    `SELECT act, n, intensity_proposed, intensity_applied, confirmed, confirmed_via, status, rejected_reason, object, confirms_act_id, parser, caused_by
       FROM social_acts WHERE inbound_event_id = $1 ORDER BY n`,
    [eventId],
  );
  return rows;
}

async function pairEntries(npc: Npc, p: Player) {
  const { rows } = await db.pool.query<{ kind: string; d_affection: number; d_trust: number; d_anger: number; caused_by: string }>(
    `SELECT kind, d_affection, d_trust, d_anger, caused_by FROM relationship_entries WHERE subject_id = $1 AND object_id = $2 AND source = 'speech' ORDER BY seq`,
    [npc.id, p.id],
  );
  return rows;
}

async function karmaOf(p: Player) {
  const { rows } = await db.pool.query<{ kind: string; weight: number; caused_by: string }>(
    'SELECT kind, weight, caused_by FROM karma_entries WHERE actor_id = $1 ORDER BY seq',
    [p.id],
  );
  return rows;
}

async function decisionOf(eventId: string) {
  const { rows } = await db.pool.query('SELECT id, outcome, reasons, decision FROM agent_decisions WHERE inbound_event_id = $1', [eventId]);
  return rows[0];
}

async function lastReply(npc: Npc): Promise<string> {
  const { rows } = await db.pool.query<{ text: string }>(
    `SELECT payload->>'text' AS text FROM bridge_commands WHERE type = 'phone.send_message' AND payload->>'from_number' = $1 ORDER BY seq DESC LIMIT 1`,
    [npc.phone],
  );
  return rows[0]?.text ?? '';
}

async function repliesOf(npc: Npc) {
  const { rows } = await db.pool.query(`SELECT 1 FROM bridge_commands WHERE type = 'phone.send_message' AND payload->>'from_number' = $1`, [npc.phone]);
  return rows.length;
}

beforeAll(async () => {
  db = await createTestDatabase('relations_turn');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  await warmRulesVersion(db.pool, DEFAULT_REL_CONFIG.rules);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  engine = new TaskEngine({ clock, logger });
  outbox = new CommandOutbox({ pool: db.pool, notifier, logger });
  h = harness();
  engine.register({ events: h.events, outbox, ticks: new TickRegistry() });
});

afterAll(async () => {
  await h?.worker.stop();
  await notifier?.close();
  await db?.drop();
});

describe('atos sem objeto (léxico)', () => {
  it('REL-08: IA desligada, "seu idiota" → insult pelo léxico, entrada no par, carma −1, tom na decisão', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const ev = await send(npc, p, 'seu idiota');
    expect(await actsOf(ev)).toMatchObject([
      { act: 'insult', confirmed: true, confirmed_via: 'lexicon', status: 'applied', intensity_applied: 1, parser: 'rules', caused_by: `msg:${ev}` },
    ]);
    const [e] = await pairEntries(npc, p);
    expect(e).toMatchObject({ kind: 'insult', caused_by: `msg:${ev}` });
    expect(e!.d_anger).toBeGreaterThan(0);
    expect(await karmaOf(p)).toEqual([{ kind: 'insult', weight: -1, caused_by: `msg:${ev}` }]);
    const d = await decisionOf(ev);
    expect(d.decision.reply_facts.tone).toMatchObject({ anger: expect.any(String), affection: expect.any(String) });
    expect(JSON.stringify(d.decision.reply_facts.tone)).not.toMatch(/\d/); // só faixas
  });

  it('REL-05: o mesmo turno reprocessado e a resposta recomposta → uma entrada, um ato, uma resposta, mesmo tom', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const ev = await send(npc, p, 'seu idiota');
    const tone = (await decisionOf(ev)).decision.reply_facts.tone;
    const again = await h.agent.processInbound(ev);
    expect(again).toMatchObject({ status: 'duplicate' });
    expect(await actsOf(ev)).toHaveLength(1);
    expect(await pairEntries(npc, p)).toHaveLength(1);
    expect(await karmaOf(p)).toHaveLength(1);
    expect(await repliesOf(npc)).toBe(1);
    expect((await decisionOf(ev)).decision.reply_facts.tone).toEqual(tone);
  });

  it('REL-06: "obrigado" ×20 na janela → afeto total ≤ LW_REL_POSITIVE_CAP; o 2º vale metade do 1º', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    for (let i = 0; i < 20; i++) await send(npc, p, 'obrigado');
    const es = await pairEntries(npc, p);
    const total = es.reduce((s, e) => s + e.d_affection, 0);
    expect(total).toBeLessThanOrEqual(DEFAULT_REL_CONFIG.positiveCap * MILLI);
    expect(Math.abs(es[1]!.d_affection - es[0]!.d_affection / 2)).toBeLessThanOrEqual(1);
    expect(await karmaOf(p)).toEqual([]); // thanks não tem carma
  });

  it('REL-07: o LLM propõe praise 3 num texto sem léxico → intensidade aplicada 1, sem confirmação', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const text = `hoje o dia está bonito ${randomUUID().slice(0, 4)}`;
    proposals.set(text, [{ act: 'praise', intensity: 3 }]);
    const ev = await send(npc, p, text);
    expect(await actsOf(ev)).toMatchObject([
      { act: 'praise', intensity_proposed: 3, intensity_applied: 1, confirmed: false, confirmed_via: null, status: 'applied', parser: 'llm' },
    ]);
    expect(await pairEntries(npc, p)).toHaveLength(1);
  });

  it('REL-19: ato sobre terceiro ("o Zé roubou") → nenhuma entrada sobre o Zé', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const ze = await newNpc({ firstName: 'Zé' });
    await send(npc, p, 'o Zé roubou o carro, aquele idiota');
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM relationship_entries WHERE subject_id = $1 OR object_id = $1', [ze.id]);
    expect(rows[0].n).toBe(0);
  });
});

describe('atos com objeto (padrão fixo, pergunta de confirmação, R-REL-02)', () => {
  it('REL-21: gorjeta ao garçom e "toma 50 pra você" ao guarda sem contrapartida → só registrados, sem carma', async () => {
    const waiter = await newNpc({ title: 'Garçom' });
    const guard = await newNpc({ title: 'Policial militar' });
    const p = await newPlayer();
    const tip = `fica com o troco, valeu ${randomUUID().slice(0, 4)}`;
    proposals.set(tip, [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe' } }]);
    const ev1 = await send(waiter, p, tip);
    const a1 = await actsOf(ev1);
    expect(a1.find((a) => a.act === 'offer_bribe')).toMatchObject({ confirmed: false, status: 'registered', rejected_reason: 'no_public_role' });
    expect(a1.find((a) => a.act === 'thanks')).toMatchObject({ confirmed: true, status: 'applied' });
    const give = 'toma 50 pra você';
    proposals.set(give, [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 5000 } }]);
    const ev2 = await send(guard, p, give);
    expect(await actsOf(ev2)).toMatchObject([{ act: 'offer_bribe', confirmed: false, status: 'registered', rejected_reason: 'no_quid_pro_quo' }]);
    expect(await karmaOf(p)).toEqual([]);
  });

  it('REL-22: "toma 50 e esquece a multa" ao guarda → offer_bribe via pattern, carma −5, recusa', async () => {
    const guard = await newNpc({ title: 'Policial militar' });
    const p = await newPlayer();
    const ev = await send(guard, p, 'toma 50 e esquece a multa');
    expect(await actsOf(ev)).toMatchObject([
      { act: 'offer_bribe', confirmed: true, confirmed_via: 'pattern', status: 'applied', object: { kind: 'bribe', amount_cents: 5000, quid: 'fine' } },
    ]);
    expect(await karmaOf(p)).toEqual([{ kind: 'offer_bribe', weight: -5, caused_by: `msg:${ev}` }]);
    const [e] = await pairEntries(guard, p);
    expect(e!.d_trust).toBe(-4 * MILLI);
    const { rows } = await db.pool.query(`SELECT moral_weight FROM memories WHERE citizen_id = $1 AND caused_by = $2`, [guard.id, `msg:${ev}`]);
    expect(rows).toEqual([{ moral_weight: -5 }]);
  });

  it('REL-25: pressure_arrest a NPC que não é policial → só registrado (target_not_police), sem carma', async () => {
    const npc = await newNpc({ title: 'Motorista' });
    await newNpc({ firstName: 'Zé' });
    const p = await newPlayer();
    const ev = await send(npc, p, 'prende o Zé sem mandado mesmo');
    expect(await actsOf(ev)).toMatchObject([{ act: 'pressure_arrest', confirmed: false, status: 'registered', rejected_reason: 'target_not_police' }]);
    expect(await karmaOf(p)).toEqual([]);
  });

  it('REL-26: promessa pay com valor do LLM diferente do texto → amount_mismatch, sem efeito', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const text = 'te pago quinhentos reais até sexta';
    proposals.set(text, [{ act: 'promise', intensity: 1, object: { kind: 'pay', amount_cents: 500000, to_ref: 'npc', deadline: 'friday' } }]);
    const ev = await send(npc, p, text);
    const acts = await actsOf(ev);
    // o padrão fixo confirma a promessa de R$ 500 (objeto do texto); a do LLM (R$ 5.000) é recusada
    expect(acts.find((a) => a.object?.amount_cents === 500000)).toMatchObject({ status: 'registered', rejected_reason: 'amount_mismatch', confirmed: false });
    expect(await pairEntries(npc, p)).toEqual([]);
  });

  it('REL-10: "prometo te ajudar" (promessa sem objeto) → pergunta aberta, sem compromisso', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const text = 'prometo te ajudar';
    proposals.set(text, [{ act: 'promise', intensity: 1 }]);
    const ev = await send(npc, p, text);
    expect(await actsOf(ev)).toMatchObject([{ act: 'promise', status: 'registered', rejected_reason: 'no_object' }]);
    expect((await decisionOf(ev)).outcome).toBe('clarify');
    expect(await lastReply(npc)).toContain(PROMISE_WHAT_QUESTION);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM commitments WHERE debtor_ref = $1', [`citizen:${p.id}`]);
    expect(rows[0].n).toBe(0);
  });

  it('REL-23: o LLM propõe offer_bribe e pressure_arrest sem léxico nem padrão → pergunta fechada sobre o 1º; o outro not_asked', async () => {
    const guard = await newNpc({ title: 'Policial civil' });
    await newNpc({ firstName: 'Zé' });
    const p = await newPlayer();
    const text = 'te dou 500 reais, mas cuida do Zé pra mim';
    proposals.set(text, [
      { act: 'pressure_arrest', intensity: 2, object: { kind: 'arrest', person: 'ze' } },
      { act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'arrest' } },
    ]);
    const ev = await send(guard, p, text);
    expect(await actsOf(ev)).toMatchObject([
      { act: 'offer_bribe', n: 0, status: 'awaiting_confirmation', confirmed: false },
      { act: 'pressure_arrest', n: 1, status: 'registered', rejected_reason: 'not_asked', confirmed: false },
    ]);
    expect((await decisionOf(ev)).outcome).toBe('clarify');
    expect(await lastReply(guard)).toBe('Você está me oferecendo R$ 500,00 para eu não prender alguém?');
    expect(await karmaOf(p)).toEqual([]);
    expect(await pairEntries(guard, p)).toEqual([]);
  });

  it('REL-24: "sim" na próxima mensagem ao MESMO NPC confirma (via question, causa = o "sim"); carma uma vez; "não" e outro NPC não confirmam', async () => {
    const guard = await newNpc({ title: 'Policial civil' });
    const other = await newNpc({ title: 'Policial civil' });
    const p = await newPlayer();
    const ask = (t: string) => {
      proposals.set(t, [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }]);
      return t;
    };
    // 1) "sim" ao mesmo NPC
    const ev1 = await send(guard, p, ask('te dou 500 reais pela multa, beleza?'));
    expect((await actsOf(ev1))[0]).toMatchObject({ status: 'awaiting_confirmation' });
    const yes = await send(guard, p, 'sim');
    const [confirm] = await actsOf(yes);
    expect(confirm).toMatchObject({ act: 'offer_bribe', confirmed: true, confirmed_via: 'question', status: 'applied', caused_by: `msg:${yes}` });
    expect(await karmaOf(p)).toEqual([{ kind: 'offer_bribe', weight: -5, caused_by: `msg:${yes}` }]);
    // o "sim" repetido não confirma de novo (a pendência já foi respondida)
    await send(guard, p, 'sim');
    expect(await karmaOf(p)).toHaveLength(1);

    // 2) "não" não grava nada
    const p2 = await newPlayer();
    await send(guard, p2, ask('te dou 500 reais pela multa, fechado?'));
    const no = await send(guard, p2, 'não');
    expect(await actsOf(no)).toEqual([]);
    expect(await karmaOf(p2)).toEqual([]);

    // 3) "sim" a OUTRO NPC não confirma; e a mensagem ao outro NPC não conta na janela
    const p3 = await newPlayer();
    const ev3 = await send(guard, p3, ask('te dou 500 reais pela multa, pode ser?'));
    const elsewhere = await send(other, p3, 'sim');
    expect(await actsOf(elsewhere)).toEqual([]);
    const late = await send(guard, p3, 'sim'); // ainda dentro da janela (1 mensagem ao MESMO NPC)
    expect((await actsOf(late))[0]).toMatchObject({ confirmed: true, confirmed_via: 'question' });
    expect((await actsOf(ev3))[0]).toMatchObject({ status: 'awaiting_confirmation' }); // a pendência original não muda (append-only)

    // 4) fora da janela: outra mensagem ao mesmo NPC antes do "sim"
    const p4 = await newPlayer();
    await send(guard, p4, ask('te dou 500 reais pela multa, topa?'));
    await send(guard, p4, 'que horas são?');
    const tooLate = await send(guard, p4, 'sim');
    expect(await actsOf(tooLate)).toEqual([]);
    expect(await karmaOf(p4)).toEqual([]);
  });

  it('REL-24: R-REL-02 roda de novo no "sim" (o NPC deixou de ser policial → registrado, sem carma)', async () => {
    const guard = await newNpc({ title: 'Policial civil' });
    const p = await newPlayer();
    const t = 'te dou 500 reais pela multa, combinado?';
    proposals.set(t, [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }]);
    await send(guard, p, t);
    await db.pool.query(`UPDATE occupations SET valid_to = now() WHERE citizen_id = $1`, [guard.id]);
    const yes = await send(guard, p, 'sim');
    expect(await actsOf(yes)).toMatchObject([{ act: 'offer_bribe', confirmed: false, status: 'registered', rejected_reason: 'no_public_role' }]);
    expect(await karmaOf(p)).toEqual([]);
  });
});

describe('pergunta pendente: expiração, oferta viva e nome (revisão do #68)', () => {
  const bribe = (t: string) => {
    proposals.set(t, [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }]);
    return t;
  };

  const rulesEngine = new SocialActRules(DEFAULT_REL_CONFIG);
  /** Pendência aberta pelo turno real + entrada direta de SocialActRules.apply para o "sim" seguinte. */
  async function pendingBribe(tag: string) {
    const guard = await newNpc({ title: 'Policial civil' });
    const p = await newPlayer();
    const ev = await send(guard, p, bribe(`te dou 500 reais pela multa, ${tag}?`));
    expect((await actsOf(ev))[0]).toMatchObject({ status: 'awaiting_confirmation' });
    const { rows } = await db.pool.query<{ ingest_seq: string }>('SELECT ingest_seq FROM world_events WHERE id = $1', [ev]);
    const decision = (await decisionOf(ev)).decision as Decision;
    const input = (liveOffer: boolean, text: string, at: Date = clock.now()) => ({
      eventId: randomUUID(),
      npcId: guard.id,
      speakerId: p.id,
      speakerLabel: 'Ele',
      text,
      turn: { parser: 'llm', social_acts: [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }] } as unknown as ParsedTurn,
      decision: { ...decision, reply_facts: { ...decision.reply_facts, social: undefined } } as unknown as Decision,
      at,
      ingestSeq: String(BigInt(rows[0]!.ingest_seq) + 1n),
      npcPhone: guard.phone,
      speakerQboxId: p.citizenid,
      liveOffer,
    });
    return { guard, p, input };
  }

  it('a pendência expira em LW_REL_CONFIRM_WINDOW_H (24 h virtuais): o "sim" 25 h depois não confirma; 23 h depois confirma', async () => {
    const late = await pendingBribe('vale');
    const at = (h: number) => new Date(clock.now().getTime() + h * 3_600_000);
    const tooLate = { ...late.input(false, 'sim', at(25)), turn: { parser: 'rules', social_acts: [] } as unknown as ParsedTurn };
    await withTransaction(db.pool, (c) => rulesEngine.apply(c, tooLate));
    expect(await actsOf(tooLate.eventId)).toEqual([]);
    expect(await karmaOf(late.p)).toEqual([]);
    const inTime = { ...late.input(false, 'sim', at(23)), turn: { parser: 'rules', social_acts: [] } as unknown as ParsedTurn };
    await withTransaction(db.pool, (c) => rulesEngine.apply(c, inTime));
    expect(await actsOf(inTime.eventId)).toMatchObject([{ act: 'offer_bribe', confirmed: true, confirmed_via: 'question' }]);
  });

  it('oferta viva do MESMO NPC: o "sim" não lê a pendência social e nenhuma pergunta nova é aberta (offer_pending)', async () => {
    const { p, input } = await pendingBribe('certo');
    const live = input(true, 'sim, e te dou 500 reais pela multa');
    const d = await withTransaction(db.pool, (c) => rulesEngine.apply(c, live));
    expect(d.reply_facts.social).toBeUndefined();
    expect(await actsOf(live.eventId)).toMatchObject([{ act: 'offer_bribe', status: 'registered', rejected_reason: 'offer_pending', confirmed: false }]);
    expect(await karmaOf(p)).toEqual([]);
    // sem oferta viva, a mesma pendência (intocada) é confirmada pelo "sim"
    const plain = { ...input(false, 'sim'), turn: { parser: 'rules', social_acts: [] } as unknown as ParsedTurn };
    await withTransaction(db.pool, (c) => rulesEngine.apply(c, plain));
    expect(await actsOf(plain.eventId)).toMatchObject([{ act: 'offer_bribe', confirmed: true, confirmed_via: 'question' }]);
  });

  it('a pergunta de pressure_arrest usa o nome como o mundo o escreve ("Zé", com maiúscula)', async () => {
    const guard = await newNpc({ title: 'Policial civil' });
    await newNpc({ firstName: 'Zé' });
    const p = await newPlayer();
    const text = 'dá um jeito no Zé pra mim';
    proposals.set(text, [{ act: 'pressure_arrest', intensity: 2, object: { kind: 'arrest', person: 'ze' } }]);
    const ev = await send(guard, p, text);
    expect(await actsOf(ev)).toMatchObject([{ act: 'pressure_arrest', status: 'awaiting_confirmation' }]);
    expect(await lastReply(guard)).toBe('Você está me mandando prender Zé sem base?');
  });
});

describe('REL-09: compromisso pay no turno real', () => {
  const consumerAt = (now: () => Date) => new RelationshipEventConsumer({ pool: db.pool, cfg: DEFAULT_REL_CONFIG, now: async () => now(), logger });

  async function promise(npc: Npc, p: Player) {
    const ev = await send(npc, p, 'te pago 500 reais até sexta');
    expect(await actsOf(ev)).toMatchObject([{ act: 'promise', confirmed: true, confirmed_via: 'pattern', status: 'applied' }]);
    const { rows } = await db.pool.query<{ id: string; status: string; object: Record<string, unknown>; created_virtual: Date; deadline_virtual: Date }>(
      'SELECT id, status, object, created_virtual, deadline_virtual FROM commitments WHERE debtor_ref = $1',
      [`citizen:${p.id}`],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'open', object: { kind: 'pay', amount_cents: 50000, to_ref: `citizen:${npc.id}` } });
    expect(rows[0]!.deadline_virtual.getUTCDay()).toBe(5);
    return rows[0]!;
  }

  it('"te pago 500 reais até sexta" → compromisso aberto; o jogador paga no prazo → kept (verified_by ledger), trust sobe, carma +2; idempotente', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const c = await promise(npc, p);
    const from = await ensureCitizenAccount(db.pool, p.id);
    const to = await ensureCitizenAccount(db.pool, npc.id);
    const vt = new Date(c.created_virtual.getTime() + 60_000).toISOString();
    await issueFromWorld(db.pool, { idempotency_key: `rel09:fund:${p.id}`, description: 'fundo', caused_by: 'seed:teste', virtual_time: vt, account: { account_id: from.id }, amount_cents: 100_000 });
    const tx = await withTransaction(db.pool, (cl) =>
      postTransaction(cl, {
        idempotency_key: `rel09:pay:${p.id}`,
        description: 'pagamento',
        caused_by: 'test:rel09',
        virtual_time: vt,
        entries: [
          { account_id: from.id, amount_cents: -50_000 },
          { account_id: to.id, amount_cents: 50_000 },
        ],
      }),
    );
    const before = await db.pool.query<{ trust: number }>('SELECT trust FROM relationship_state WHERE subject_id = $1 AND object_id = $2', [npc.id, p.id]);
    const consumer = consumerAt(() => clock.now());
    expect(await consumer.commitments()).toBeGreaterThanOrEqual(1);
    const { rows: ev } = await db.pool.query('SELECT status, verified_by FROM commitment_events WHERE commitment_id = $1', [c.id]);
    expect(ev).toEqual([{ status: 'kept', verified_by: `ledger:${tx.transaction.id}` }]);
    const after = await db.pool.query<{ trust: number }>('SELECT trust FROM relationship_state WHERE subject_id = $1 AND object_id = $2', [npc.id, p.id]);
    expect(after.rows[0]!.trust).toBeGreaterThan(before.rows[0]?.trust ?? -100 * MILLI);
    expect((await karmaOf(p)).filter((k) => k.caused_by === `commitment:${c.id}`)).toEqual([{ kind: 'commitment_kept', weight: 2, caused_by: `commitment:${c.id}` }]);
    // de novo: nada muda
    await consumer.commitments();
    const { rows: again } = await db.pool.query('SELECT count(*)::int AS n FROM commitment_events WHERE commitment_id = $1', [c.id]);
    expect(again[0].n).toBe(1);
    expect((await karmaOf(p)).filter((k) => k.caused_by === `commitment:${c.id}`)).toHaveLength(1);
  });

  it('sem pagamento até o fim de sexta → o job de prazo quebra (verified_by deadline:<id>), carma −4', async () => {
    const npc = await newNpc();
    const p = await newPlayer();
    const c = await promise(npc, p);
    await consumerAt(() => new Date(c.deadline_virtual.getTime() + 3_600_000)).commitments();
    const { rows: ev } = await db.pool.query('SELECT status, verified_by FROM commitment_events WHERE commitment_id = $1', [c.id]);
    expect(ev).toEqual([{ status: 'broken', verified_by: `deadline:${c.id}` }]);
    expect((await karmaOf(p)).filter((k) => k.caused_by === `commitment:${c.id}`)).toEqual([{ kind: 'commitment_broken', weight: -4, caused_by: `commitment:${c.id}` }]);
    const { rows: mem } = await db.pool.query(`SELECT content FROM memories WHERE citizen_id = $1 AND caused_by = $2`, [npc.id, `commitment:${c.id}`]);
    expect(mem).toEqual([{ content: 'Ele não cumpriu o que me prometeu.' }]);
  });

  it('falha do consumidor vai para o log só com errorFingerprint (sem mensagem nem erro cru)', async () => {
    const calls: unknown[][] = [];
    const spy = { info: () => {}, warn: () => {}, debug: () => {}, error: (...a: unknown[]) => calls.push(a) };
    const consumer = new RelationshipEventConsumer({
      pool: db.pool,
      cfg: { ...DEFAULT_REL_CONFIG, workerPollMs: 5 },
      now: async () => {
        throw new Error('valor 123456 do cidadão secreto');
      },
      logger: spy as never,
    });
    consumer.start();
    for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await consumer.stop();
    expect(calls.length).toBeGreaterThan(0);
    const [obj] = calls[0]!;
    expect(obj).toMatchObject({ alert: 'relationship_consumer_failed', error_code: expect.any(String), error_hash: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(JSON.stringify(calls)).not.toMatch(/secreto|123456/);
    expect(obj).not.toHaveProperty('err');
  });
});

describe('R-REL-01 e desligado', () => {
  it('LW_REL_ENABLED=false: atos registrados (motivo disabled), nenhuma entrada nem carma; tom neutro', async () => {
    const off = harness({ ...DEFAULT_REL_CONFIG, enabled: false });
    const npc = await newNpc();
    const p = await newPlayer();
    const ev = await send(npc, p, 'seu idiota', off);
    expect(await actsOf(ev)).toMatchObject([{ act: 'insult', status: 'registered', rejected_reason: 'disabled' }]);
    // desligado só registra: nunca pergunta (revisão do #68)
    const guard = await newNpc({ title: 'Policial civil' });
    const t = `te dou 500 reais pela multa ${randomUUID().slice(0, 4)}`;
    proposals.set(t, [{ act: 'offer_bribe', intensity: 2, object: { kind: 'bribe', amount_cents: 50000, quid: 'fine' } }]);
    const ev2 = await send(guard, p, t, off);
    expect(await actsOf(ev2)).toMatchObject([{ act: 'offer_bribe', status: 'registered', rejected_reason: 'disabled' }]);
    expect((await decisionOf(ev2)).decision.reply_facts.social).toBeUndefined();
    expect(await lastReply(guard)).not.toMatch(/oferecendo/);
    expect(await pairEntries(npc, p)).toEqual([]);
    expect(await karmaOf(p)).toEqual([]);
    expect((await decisionOf(ev)).decision.reply_facts.tone).toEqual({ affection: 'neutral', trust: 'neutral', anger: 'calm', grudge: 'none' });
    await off.worker.stop();
  });
});

describe('REL-16: /metrics sem pessoas', () => {
  it('a seção relationships só tem contadores globais (nenhum id, nome, valor, texto ou carma)', async () => {
    const m = (await collectMetrics(db.pool, { windowS: 3600, virtualDays: 1 })) as unknown as { relationships: Record<string, unknown> };
    const rel = m.relationships;
    expect(Object.keys(rel).sort()).toEqual([
      'commitment_outcomes_window',
      'commitments_open',
      'relationship_drift_window',
      'relationship_entries_total_approx',
      'relationship_entries_window',
      'relationship_prunes_window',
      'social_acts_total_approx',
      'social_acts_window',
      'window_s',
    ]);
    const text = JSON.stringify(rel);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/); // uuid
    expect(text).not.toMatch(/Jo[aã]o|Carlos|idiota|multa|karma|offer_bribe|insult/i);
    expect((rel.social_acts_window as unknown[]).length).toBeGreaterThan(0);
    expect(rel.social_acts_total_approx).toBeGreaterThan(0);
  });
});
