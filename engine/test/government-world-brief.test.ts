// world_brief com o banco (emenda ao ADR 0004 §4.2): o resumo por cargo lido do mundo real do seed
// (crise fiscal, projetos da oposição em votação, equipe do governador) e o caminho inteiro do turno:
// o parser e o compositor da Paula recebem o momento do governo; o cidadão comum nunca vê o caixa.
// Também: a audiência (terceiro não vê o privado do cargo), a equipe com agenda e segurança reais,
// falha de leitura ou do banco sem derrubar o turno, e o mundo vazio.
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
import { DEFAULT_VALIDATOR_CONFIG, type CivicSelf } from '../src/domain/agent/validate/types.js';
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
  return briefAs(c, npcId, governorId);
}

/** O resumo de `npcId` para `requesterId`; `insider` é o que o motor passa quando a pessoa serve a quem pergunta. */
async function briefAs(c: PoolClient, npcId: string, requesterId: string, insider?: boolean, cap = { maxItems: 50, maxChars: 10_000 }): Promise<string[]> {
  const civic = await readCivic(c, npcId, requesterId, PLAY_VT);
  return readWorldBrief(c, { npcId, requesterId, at: PLAY_VT, civic, cap, ...(insider === undefined ? {} : { insider }) });
}

/**
 * Falha forçada no meio do resumo (a consulta da pauta da Assembleia, que só o resumo faz): 'error'
 * é um erro de leitura (sem SQLSTATE); 'sql' roda `SELECT 1 / 0` de verdade (22012), o que aborta a
 * transação: só o SAVEPOINT deixa o turno seguir.
 */
let breakBrief: null | 'error' | 'sql' = null;
const BRIEF_SQL = /FROM bills\s+WHERE status = 'voting' ORDER BY voting_deadline_virtual, number LIMIT 3/;
function trapPool(real: Pool): Pool {
  const bindAll = <T extends object>(t: T, p: string | symbol) => {
    const v = Reflect.get(t, p) as unknown;
    return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
  };
  return new Proxy(real, {
    get(t, p) {
      if (p !== 'connect') return bindAll(t, p);
      return async () => {
        const client = await t.connect();
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        return new Proxy(client, {
          get(ct, cp) {
            if (cp !== 'query') return bindAll(ct, cp);
            return (sql: unknown, ...rest: unknown[]) => {
              if (breakBrief && typeof sql === 'string' && BRIEF_SQL.test(sql)) {
                return breakBrief === 'error' ? Promise.reject(new Error('leitor do resumo quebrado')) : query('SELECT 1 / 0');
              }
              return query(sql, ...rest);
            };
          },
        });
      };
    },
  });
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
    pool: trapPool(pool),
    clock,
    engine,
    logger,
    parser,
    rulesParser: rules,
    replyComposer: composer,
    config: {
      civic: true,
      memoryTokens: 350,
      briefChars: DEFAULT_BRIEF_CAP.maxChars,
      validator: { ...DEFAULT_VALIDATOR_CONFIG, maxTurnsPerMinute: 100 },
    },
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
    expect(all).toMatch(/em votação/i);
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

  it('equipe pessoal servindo o governador: a corrida, a comitiva e a segurança dele (R1)', async () => {
    const lines = await withTransaction(pool, async (c) => {
      const driver = (
        await c.query<{ id: string }>(
          `SELECT citizen_id AS id FROM gov_staff WHERE principal_office = 'state.governor' AND role = 'motorista' AND valid_to IS NULL`,
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO tasks (type, is_movement, assignee_citizen_id, requester_citizen_id, params, status, caused_by, virtual_created_at, deadline_virtual)
         VALUES ('PICKUP_PLAYER', true, $1, $2, $3, 'pending', 'event:' || gen_random_uuid()::text, $4, $5)`,
        [driver, governorId, { pickup: { label: 'Prefeitura' } }, new Date(PLAY_VT.getTime() - 3_600_000), new Date(PLAY_VT.getTime() + 3_600_000)],
      );
      await c.query(
        `INSERT INTO tasks (type, is_movement, assignee_citizen_id, requester_citizen_id, params, status, caused_by, virtual_created_at, finished_at)
         VALUES ('DRIVE_TO', true, $1, $2, $3, 'completed', 'event:' || gen_random_uuid()::text, $4, now())`,
        [driver, governorId, { destination: { label: 'Palácio <do> Governo' } }, new Date(PLAY_VT.getTime() - 5 * 3_600_000)],
      );
      const thug = (await c.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND id <> $1 ORDER BY id LIMIT 1`, [driver])).rows[0]!.id;
      await c.query(
        `INSERT INTO incidents (idempotency_key, crime, perpetrator_citizen_id, victim_citizen_id, x, y, z, occurred_at_virtual, caused_by)
         VALUES ($1, 'assault', $2, $3, 0, 0, 0, $4, 'event:' || gen_random_uuid()::text)`,
        ['brief-teste-' + randomUUID(), thug, governorId, new Date(PLAY_VT.getTime() - 30 * 3_600_000)],
      );
      const served = await briefAs(c, driver, governorId, true);
      // Um terceiro (outro cidadão) falando com o mesmo motorista não fica sabendo de nada disso.
      const third = await briefAs(c, driver, thug, false);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      return { served, third };
    });
    const all = lines.served.join('\n');
    expect(all).toContain('Agenda do governador: a equipe vai buscar o governador (Prefeitura).');
    expect(all).toContain('Agenda do governador: hoje a equipe já levou o governador');
    expect(all).not.toMatch(/[<>]/);
    expect(all).toContain('Segurança: houve uma agressão contra o governador ontem.');
    expect(lines.third.join('\n')).not.toMatch(/Agenda|comitiva|Segurança|Prefeitura/);
  });

  it('B1: quem pergunta não é o governador nem da casa: nada privado do cargo', async () => {
    await withTransaction(pool, async (c) => {
      const stranger = (
        await c.query<{ id: string }>(
          `SELECT c.id FROM citizens c WHERE c.kind = 'npc'
              AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id AND m.status = 'active')
              AND NOT EXISTS (SELECT 1 FROM gov_staff s WHERE s.citizen_id = c.id)
            ORDER BY c.id LIMIT 1`,
        )
      ).rows[0]!.id;
      // A secretária para um estranho: sem contas, verba nem decreto; a pauta pública continua.
      const sec = (await briefAs(c, paulaId, stranger, false)).join('\n');
      expect(sec).not.toMatch(/Contas:|Atrasos|Nota de crédito|verba d[ao] |decreto/);
      expect(sec).toContain('Em votação na Assembleia');
      // O chefe da segurança para um estranho: nada da agenda nem da segurança do governador.
      expect((await briefAs(c, STAFF_IDS.chief, stranger, false)).join('\n')).not.toMatch(/Agenda|comitiva|Segurança:/);
    });
  });

  it('R12: a linha de compromisso do par não mostra acordo anulado (contrapartida quebrada)', async () => {
    await withTransaction(pool, async (c) => {
      const dep = (
        await c.query<{ id: string }>(
          `SELECT m.holder_citizen_id AS id FROM mandates m JOIN offices o ON o.code = m.office_code
            WHERE o.kind = 'deputy' AND m.status = 'active' ORDER BY m.holder_citizen_id LIMIT 1`,
        )
      ).rows[0]!.id;
      const t0 = new Date(PLAY_VT.getTime() - 3_600_000);
      const due = new Date(PLAY_VT.getTime() + 3 * 86_400_000);
      /** O acordo do par: o deputado vota no PL `bill`; o governador dá a contrapartida (status dela). */
      async function deal(bill: number, counterpart: 'open' | 'kept' | 'broken' | 'cancelled'): Promise<void> {
        const k = (
          await c.query<{ id: string }>(
            `INSERT INTO commitments (idempotency_key, creditor_ref, debtor_ref, object, deadline_virtual, status, caused_by, created_virtual)
             VALUES ($1, 'citizen:' || $2, 'citizen:' || $3, '{"kind":"appoint"}', $4, $5, 'event:' || gen_random_uuid()::text, $6) RETURNING id`,
            ['brief-contra-' + randomUUID(), dep, governorId, due, counterpart, t0],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO commitments (idempotency_key, creditor_ref, debtor_ref, object, deadline_virtual, caused_by, created_virtual)
           VALUES ($1, 'citizen:' || $2, 'citizen:' || $3, $4, $5, 'event:' || gen_random_uuid()::text, $6)`,
          ['brief-par-' + randomUUID(), governorId, dep, { kind: 'vote', bill_ref: String(bill), position: 'yes', counterpart: k }, due, t0],
        );
      }
      await deal(901, 'broken');
      await deal(902, 'cancelled');
      await deal(903, 'kept');
      const all = (await briefAs(c, dep, governorId, true)).join('\n');
      expect(all).not.toContain('PL 901');
      expect(all).not.toContain('PL 902');
      expect(all).toContain('Você prometeu a quem fala votar sim no PL 903');
      await c.query('ROLLBACK');
      await c.query('BEGIN');
    });
  });

  it('B1: o acordo de voto de um deputado só vai à bancada (nunca à oposição nem ao governador)', async () => {
    await withTransaction(pool, async (c) => {
      const deps = (
        await c.query<{ id: string; party: string }>(
          `SELECT m.holder_citizen_id AS id, m.party_code AS party FROM mandates m JOIN offices o ON o.code = m.office_code
            WHERE o.kind = 'deputy' AND m.status = 'active' AND m.party_code IS NOT NULL ORDER BY m.party_code, m.holder_citizen_id`,
        )
      ).rows;
      const dep = deps[0]!;
      const mate = deps.find((d) => d.party === dep.party && d.id !== dep.id);
      const rival = deps.find((d) => d.party !== dep.party)!;
      const bill = (await c.query<{ number: number }>(`SELECT number FROM bills WHERE status = 'voting' ORDER BY voting_deadline_virtual, number LIMIT 1`)).rows[0]!.number;
      const creditor = (await c.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND id NOT IN ($1, $2) ORDER BY id LIMIT 1`, [dep.id, rival.id])).rows[0]!.id;
      await c.query(
        `INSERT INTO commitments (idempotency_key, creditor_ref, debtor_ref, object, deadline_virtual, caused_by, created_virtual)
         VALUES ($1, 'citizen:' || $2, 'citizen:' || $3, $4, $5, 'event:' || gen_random_uuid()::text, $6)`,
        ['brief-acordo-' + randomUUID(), creditor, dep.id, { kind: 'vote', bill_ref: String(bill), position: 'yes' }, new Date(PLAY_VT.getTime() + 3 * 86_400_000), new Date(PLAY_VT.getTime() - 3_600_000)],
      );
      // O motor passa insider=true para o governador (ele é servido); o acordo ainda assim não vai.
      expect((await briefAs(c, dep.id, governorId, true)).join('\n')).not.toContain('acordo');
      expect((await briefAs(c, dep.id, rival.id, false)).join('\n')).not.toContain('acordo');
      expect(mate).toBeDefined();
      expect((await briefAs(c, dep.id, mate!.id, false)).join('\n')).toContain(`Você tem acordo com outra pessoa para votar sim no PL ${bill}.`);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
    });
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
      // R3: no teto padrão, a pauta da Assembleia entra para a secretária (antes da nota e da pesquisa).
      const sec = await briefAs(c, paulaId, governorId, true, DEFAULT_BRIEF_CAP);
      expect(sec.some((l) => l.startsWith('Em votação na Assembleia: o PL '))).toBe(true);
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

describe('falha no resumo não derruba o turno (B2)', () => {
  async function turn(text: string) {
    const before = { ctx: contexts.length, out: composed.length };
    const r = await ingestEvents({ pool, registry: events, logger, clock }, [
      {
        id: randomUUID(),
        type: 'phone.message.inbound',
        occurred_at: new Date().toISOString(),
        payload: { from_citizenid: GOVERNOR, from_number: '5551234', to_number: PAULA_PHONE, text, has_embed: false },
      },
    ]);
    expect(r.rejected).toEqual([]);
    await worker.drain();
    return before;
  }

  it.each(['error', 'sql'] as const)('falha %s: o turno segue com o resumo vazio e chega ao compositor', async (mode) => {
    breakBrief = mode;
    try {
      const before = await turn('Paula, e a obra da ponte, andou?');
      expect(contexts.length).toBe(before.ctx + 1);
      expect(composed.length).toBe(before.out + 1);
      expect(contexts.at(-1)!.world_brief ?? []).toEqual([]);
      expect(composed.at(-1)!.world_brief ?? []).toEqual([]);
    } finally {
      breakBrief = null;
    }
    // E o turno seguinte volta a ter o resumo.
    await turn('Paula, e as contas?');
    expect(contexts.at(-1)!.world_brief?.some((l) => l.startsWith('Contas:'))).toBe(true);
  });
});

describe('mundo vazio (módulo do governo ligado, sem seed do governo)', () => {
  let empty: TestDatabase;
  beforeAll(async () => {
    empty = await createTestDatabase('govbrief0');
    await runMigrations(empty.pool);
    await empty.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
    await seedCarlos(empty.pool);
  });
  afterAll(async () => {
    await empty?.drop();
  });

  it.each(['deputy', 'secretary', 'vice_governor', 'governor', 'mayor', 'staff', 'civil'] as const)('cargo %s: sem erro e sem linha inventada', async (role) => {
    const ids = (await empty.pool.query<{ id: string }>(`SELECT id FROM citizens ORDER BY id LIMIT 2`)).rows.map((r) => r.id);
    const npcId = ids[0]!;
    const requesterId = ids[1] ?? ids[0]!;
    const civic: CivicSelf = { role };
    const lines = await withTransaction(empty.pool, (c) =>
      readWorldBrief(c, { npcId, requesterId, at: PLAY_VT, civic: { civic, requesterIsGovernor: true }, insider: true, cap: DEFAULT_BRIEF_CAP }),
    );
    expect(lines.join('\n')).not.toMatch(/PL \d|Contas:|Agenda|Segurança:|Notícia/);
  });
});
