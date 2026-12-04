// Presença do governador, item (b): cara a cara, o cidadão comum reconhece o governador pela fama (a
// regra do reconhecimento na rua, por NPC e governador, sempre a mesma resposta) e responde com a
// opinião da coorte dele sobre o governo. Só no presencial, só sem vínculo, nunca quem tem mandato,
// e nada com a flag desligada (sem a porta publicRole no agente).
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import type { ReplyCandidate, ReplyComposeInput, ReplyTextComposer } from '../src/domain/agent/index.js';
import { renderReplyPrompt } from '../src/domain/agent/reply/llm/prompt.js';
import {
  approvalOfCitizen,
  bindPlayerGovernor,
  chanceBps,
  govOptions,
  knowsGovernor,
  opinionOf,
  publicRoleOf,
  seedGovernment,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXGOVF1';
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let governorId = '';
let week = 0;

const composed: ReplyComposeInput[] = [];
const composer: ReplyTextComposer = {
  name: 'llm',
  compose: async (input): Promise<ReplyCandidate> => {
    composed.push(input);
    return { ok: false, reason: 'budget_exhausted' };
  },
};

/** Pesquisa nova (semana posterior) com a mesma aprovação em todas as células. */
async function poll(approval: number): Promise<void> {
  week++;
  const w = `2099-W${String(week).padStart(2, '0')}`;
  await pool.query(
    `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
     SELECT r.code, b.band, $1, $2, '{}'::jsonb, (SELECT max(version) FROM gov_rules_versions), 'test:fama'
       FROM regions r CROSS JOIN (VALUES ('low'), ('mid'), ('high')) AS b(band)`,
    [w, approval],
  );
}

/** NPC comum (sem vínculo) cujo sorteio de fama dá `knows` com a aprovação dada. */
async function npcThat(knows: boolean, approval: number): Promise<{ id: string; phone: string }> {
  let id = randomUUID();
  while (knowsGovernor(id, governorId, approval) !== knows) id = randomUUID();
  const phone = `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
  await insertNpc(pool, {
    id,
    first_name: 'Rita',
    last_name: 'Teste',
    sex: 'f',
    status: 'alive',
    schedule: WORK_ALL_DAY,
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: phone,
  });
  return { id, phone };
}

async function say(npc: { id: string; phone: string }, text: string, channel: 'presencial' | 'sms'): Promise<ReplyComposeInput | undefined> {
  composed.length = 0;
  const payload =
    channel === 'presencial'
      ? { from_citizenid: GOVERNOR, to_citizen_id: npc.id, text, has_embed: false, channel }
      : { from_citizenid: GOVERNOR, from_number: '5557654321', to_number: npc.phone, text, has_embed: false };
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    { id: randomUUID(), type: 'phone.message.inbound', occurred_at: new Date().toISOString(), payload } as never,
  ]);
  expect(r.rejected).toEqual([]);
  await worker.drain();
  return composed.at(-1);
}

beforeAll(async () => {
  db = await createTestDatabase('govfame');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  const outbox = new CommandOutbox({ pool, notifier, logger });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox, ticks: new TickRegistry() });
  const agent = new AgentService({ pool, clock, engine, logger, replyComposer: composer, publicRole: publicRoleOf, config: { talkEnabled: true } });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 2 });
  worker.register(events);

  await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: '5557654321', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    } as never,
  ]);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('regra da fama (pura)', () => {
  it('a mesma pessoa reconhece (ou não) sempre; a proporção segue a chance do reconhecimento na rua', () => {
    const gov = randomUUID();
    const npc = randomUUID();
    expect(knowsGovernor(npc, gov, 10)).toBe(knowsGovernor(npc, gov, 10));
    const ids = Array.from({ length: 4000 }, () => randomUUID());
    for (const a of [0, 60, -90]) {
      const share = ids.filter((id) => knowsGovernor(id, gov, a)).length / ids.length;
      expect(Math.abs(share - chanceBps(a) / 10_000)).toBeLessThan(0.04);
    }
    // mais polarizado, mais gente reconhece: quem reconhece com 0 reconhece com ±60
    for (const id of ids.filter((x) => knowsGovernor(x, gov, 0))) {
      expect(knowsGovernor(id, gov, 60)).toBe(true);
      expect(knowsGovernor(id, gov, -60)).toBe(true);
    }
  });

  it('opinião pela faixa da aprovação', () => {
    expect([opinionOf(30), opinionOf(29), opinionOf(-29), opinionOf(-30)]).toEqual(['apoia', 'neutra', 'neutra', 'critica']);
  });
});

describe('quem reconhece (banco)', () => {
  it('aprovação da coorte do NPC; reconhece com opinião; quem tem mandato e quem não é governador ficam de fora', async () => {
    await poll(60);
    const fan = await npcThat(true, 60);
    const other = await npcThat(false, 60);
    await withTransaction(pool, async (c) => {
      expect(await approvalOfCitizen(c, fan.id, PLAY_VT)).toBe(60);
      expect(await publicRoleOf(c, { npcId: fan.id, requesterId: governorId, at: PLAY_VT })).toEqual({ title: 'governador', opinion: 'apoia' });
      expect(await publicRoleOf(c, { npcId: other.id, requesterId: governorId, at: PLAY_VT })).toBeNull();
      // quem fala não é o governador
      expect(await publicRoleOf(c, { npcId: fan.id, requesterId: SEED_IDS.citizens.carlos, at: PLAY_VT })).toBeNull();
      // deputado: conhece pelo cargo, não pela fama
      const dep = (
        await c.query<{ id: string }>(
          `SELECT m.holder_citizen_id AS id FROM mandates m JOIN offices o ON o.code = m.office_code WHERE o.kind = 'deputy' AND m.status = 'active' LIMIT 1`,
        )
      ).rows[0]!;
      expect(await publicRoleOf(c, { npcId: dep.id, requesterId: governorId, at: PLAY_VT })).toBeNull();
    });
  });
});

describe('conversa cara a cara com o governador', () => {
  it('quem reconhece: o contato é o governador e a opinião vai para a resposta (aprova)', async () => {
    await poll(60);
    const npc = await npcThat(true, 60);
    const input = (await say(npc, 'oi, tudo bem?', 'presencial'))!;
    expect(input.channel).toBe('presencial');
    expect(input.speaker).toMatchObject({ relation: 'stranger', public_role: { title: 'governador', opinion: 'apoia' } });
    const prompt = renderReplyPrompt(input).user;
    expect(prompt).toContain('"quem": "o governador do estado: a pessoa reconhece o rosto, mas não é próxima"');
    expect(prompt).toContain('"como_chama_o_contato": "governador"');
    expect(prompt).toContain('aprova o governo');
    expect(prompt).not.toContain('desconhecido');
  });

  it('aprovação baixa: reconhece e critica; de novo, já conhecido, continua reconhecendo', async () => {
    await poll(-70);
    const npc = await npcThat(true, -70);
    const first = (await say(npc, 'oi, tudo bem?', 'presencial'))!;
    expect(first.speaker.public_role).toEqual({ title: 'governador', opinion: 'critica' });
    expect(renderReplyPrompt(first).user).toContain('desaprova o governo');
    const again = (await say(npc, 'bom dia', 'presencial'))!;
    expect(again.speaker).toMatchObject({ relation: 'known', public_role: { opinion: 'critica' } });
    expect(renderReplyPrompt(again).user).toContain('já conversaram antes');
  });

  it('quem não reconhece: continua desconhecido; por SMS, ninguém reconhece pelo número', async () => {
    await poll(60);
    const stranger = await npcThat(false, 60);
    const a = (await say(stranger, 'oi, tudo bem?', 'presencial'))!;
    expect(a.speaker.relation).toBe('stranger');
    expect(a.speaker.public_role).toBeUndefined();
    expect(renderReplyPrompt(a).user).toContain('desconhecido');
    const fan = await npcThat(true, 60);
    const b = (await say(fan, 'oi, tudo bem?', 'sms'))!;
    expect(b.speaker.public_role).toBeUndefined();
  });
});
