// world_brief com o banco (emenda ao ADR 0004 §4.2): o resumo por cargo lido do mundo real do seed
// (crise fiscal, projetos da oposição em votação, equipe do governador) e o caminho inteiro do turno:
// o parser e o compositor da Paula recebem o momento do governo; o cidadão comum nunca vê o caixa.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readCivic } from '../src/agent/civic.js';
import { AgentService } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { readWorldBrief } from '../src/agent/worldBrief.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import type { AgentContext, ReplyCandidate, ReplyComposeInput, ReplyTextComposer } from '../src/domain/agent/index.js';
import { DEFAULT_BRIEF_CAP } from '../src/domain/agent/perception/brief.js';
import type { IntentParser } from '../src/domain/agent/parser/IntentParser.js';
import { RuleBasedIntentParser } from '../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import { renderIntentPrompt } from '../src/domain/agent/parser/llm/prompt.js';
import { renderReplyPrompt } from '../src/domain/agent/reply/llm/prompt.js';
import {
  bindPlayerGovernor,
  ensureAdvisorPhones,
  govOptions,
  seedFiscalCrisis,
  seedGovernment,
  seedGovernorStaff,
  STAFF_IDS,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'SK10YLWN';
const PAULA_PHONE = '5550100204';
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
/** Nada de dentro do governo, da Assembleia ou da agenda do governador. */
const INSIDE_RE = /caixa|Atrasos|Nota de crédito|verba d[ao] |acordo|Seu partido|seu partido|Você votou|Agenda|comitiva|Segurança:/;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let notifier: PgCommandNotifier;
let events: EventHandlerRegistry;
let worker: AgentTurnWorker;
let governorId = '';
let paulaId = '';

const contexts: AgentContext[] = [];
const rules = new RuleBasedIntentParser({ gov: true });
const parser: IntentParser = {
  name: 'rules',
  parse: async (input) => {
    contexts.push(input.context);
    return rules.parse(input);
  },
};
const composed: ReplyComposeInput[] = [];
const composer: ReplyTextComposer = {
  name: 'llm',
  compose: async (input): Promise<ReplyCandidate> => {
    composed.push(input);
    return { ok: false, reason: 'budget_exhausted' };
  },
};

async function brief(c: PoolClient, npcId: string): Promise<string[]> {
  const civic = await readCivic(c, npcId, governorId, PLAY_VT);
  return readWorldBrief(c, { npcId, requesterId: governorId, at: PLAY_VT, civic, cap: { maxItems: 50, maxChars: 10_000 } });
}

beforeAll(async () => {
  db = await createTestDatabase('govbrief');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await seedGovernorStaff(pool, RULES);
  await seedFiscalCrisis(pool, govOptions());
  await ensureAdvisorPhones(pool);
  paulaId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE phone_number = $1', [PAULA_PHONE])).rows[0]!.id;
  await pool.query(`UPDATE citizens SET first_name = 'Paula', last_name = 'Gomes', sex = 'f' WHERE id = $1`, [paulaId]);

  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  notifier = new PgCommandNotifier(pool, logger);
  const outbox = new CommandOutbox({ pool, notifier, logger });
  const engine = new TaskEngine({ clock, logger });
  events = new EventHandlerRegistry();
  engine.register({ events, outbox, ticks: new TickRegistry() });
  const agent = new AgentService({
    pool,
    clock,
    engine,
    logger,
    parser,
    rulesParser: rules,
    replyComposer: composer,
    config: { civic: true, memoryTokens: 350, briefChars: DEFAULT_BRIEF_CAP.maxChars },
  });
  worker = new AgentTurnWorker({ pool, agent, logger }, { pollMs: 60_000, concurrency: 1 });
  worker.register(events);

  const r = await ingestEvents({ pool, registry: events, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid: GOVERNOR, name: 'Jogador Teste', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  expect(r.rejected).toEqual([]);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
});

afterAll(async () => {
  await worker?.stop();
  await notifier?.close();
  await db?.drop();
});

describe('resumo por cargo, lido do mundo', () => {
  it('secretária: contas da crise em faixas, a verba da área e os projetos em votação, sem número de caixa', async () => {
    const lines = await withTransaction(pool, (c) => brief(c, paulaId));
    const all = lines.join('\n');
    expect(all).toContain('Contas:');
    expect(all).toMatch(/caixa do estado está (no vermelho|apertado|não cobre|folgado)/);
    expect(all).toContain('verba da Infraestrutura');
    expect(all).toContain('em votação');
    // Nenhum valor em dinheiro nem percentual: só o número público do projeto pode aparecer.
    expect(all.replace(/PL \d+/g, '')).not.toMatch(/\d/);
  });

  it('deputado: projetos em votação com a posição do partido e do governador', async () => {
    const dep = (
      await pool.query<{ id: string }>(
        `SELECT m.holder_citizen_id AS id FROM mandates m JOIN offices o ON o.code = m.office_code
          WHERE o.kind = 'deputy' AND m.status = 'active' ORDER BY m.holder_citizen_id LIMIT 1`,
      )
    ).rows[0]!.id;
    const all = (await withTransaction(pool, (c) => brief(c, dep))).join('\n');
    expect(all).toMatch(/Em votação: o PL \d+/);
    expect(all).toMatch(/seu partido (tende a apoiar|tende a rejeitar|está dividido)/);
    expect(all).toMatch(/o governador (apoia|é contra|não se posicionou)/);
    expect(all).toMatch(/\((fecha (hoje|amanhã|nesta semana|mais adiante)|já deveria ter fechado)\)/);
    expect(all).not.toContain('caixa');
  });

  it('equipe pessoal: nada das contas nem da Assembleia por dentro', async () => {
    const all = (await withTransaction(pool, (c) => brief(c, STAFF_IDS.chief))).join('\n');
    expect(all).not.toMatch(/caixa|Atrasos|acordo|Seu partido/);
  });

  it('cidadão comum: nunca vê dado interno do governo', async () => {
    const civilians = (
      await pool.query<{ id: string }>(
        `SELECT c.id FROM citizens c WHERE c.kind = 'npc'
            AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id AND m.status = 'active')
            AND NOT EXISTS (SELECT 1 FROM gov_staff s WHERE s.citizen_id = c.id)
          ORDER BY c.id LIMIT 5`,
      )
    ).rows;
    expect(civilians.length).toBeGreaterThan(0);
    // Uma manchete real: o PL 1 aprovado ontem (fato público).
    await pool.query(
      `INSERT INTO bill_events (bill_id, status, caused_by, virtual_time)
       SELECT id, 'passed', 'event:' || gen_random_uuid()::text, $1 FROM bills WHERE number = 1`,
      [new Date(PLAY_VT.getTime() - 20 * 3_600_000)],
    );
    for (const { id } of civilians) {
      const all = (await withTransaction(pool, (c) => brief(c, id))).join('\n');
      expect(all).toContain('Notícia');
      expect(all).toContain('PL 1');
      expect(all).not.toMatch(INSIDE_RE);
    }
  });

  it('o teto padrão vale para todo cargo', async () => {
    await withTransaction(pool, async (c) => {
      for (const id of [paulaId, STAFF_IDS.chief]) {
        const civic = await readCivic(c, id, governorId, PLAY_VT);
        const lines = await readWorldBrief(c, { npcId: id, requesterId: governorId, at: PLAY_VT, civic, cap: DEFAULT_BRIEF_CAP });
        expect(lines.length).toBeLessThanOrEqual(DEFAULT_BRIEF_CAP.maxItems);
        expect(lines.join('').length).toBeLessThanOrEqual(DEFAULT_BRIEF_CAP.maxChars);
      }
    });
  });
});

describe('o turno da Paula recebe o momento do governo', () => {
  it('parser e compositor recebem o resumo; o prompt leva o "mundo"', async () => {
    contexts.length = 0;
    composed.length = 0;
    const id = randomUUID();
    const r = await ingestEvents({ pool, registry: events, logger, clock }, [
      {
        id,
        type: 'phone.message.inbound',
        occurred_at: new Date().toISOString(),
        payload: { from_citizenid: GOVERNOR, from_number: '5551234', to_number: PAULA_PHONE, text: 'Paula, como estão as coisas aí na secretaria?', has_embed: false },
      },
    ]);
    expect(r.rejected).toEqual([]);
    await worker.drain();
    const ctx = contexts.at(-1)!;
    expect(ctx.world_brief?.some((l) => l.startsWith('Contas:'))).toBe(true);
    expect(renderIntentPrompt(ctx, { gov: true }).user).toContain('"mundo"');
    const input = composed.at(-1)!;
    expect(input.world_brief?.some((l) => l.includes('verba da Infraestrutura'))).toBe(true);
    expect(renderReplyPrompt(input).user).toContain('"mundo"');
  });
});
