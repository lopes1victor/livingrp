// Presença do governador, item (a): assessoria ativa. O vice e os secretários ganham número no diretório
// (fixo por cargo, idempotente) e, com o governador jogador online e com celular, mandam um SMS com
// assunto real do estado (projeto em votação, pedido de deputado, pesquisa, verba de área...), tratando o
// destinatário como governador; no máximo um a cada intervalo, em rodízio de assuntos; nada offline,
// sem celular ou com a flag desligada.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { VirtualClock } from '../src/clock/clock.js';
import { enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { listNpcNumbers } from '../src/domain/citizens/repository.js';
import {
  ADVISOR_PHONES,
  advisors,
  bindPlayerGovernor,
  BRIEFING_KEY_PREFIX,
  briefingTopics,
  ensureAdvisorPhones,
  GovBriefing,
  governorContact,
  govOptions,
  openBill,
  seedGovernment,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const GOVERNOR = 'QBXGOVB1';
const GOV_PHONE = '5557654321';

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let events: EventHandlerRegistry;
let governorId = '';
let realNow = Date.now();
const briefing = new GovBriefing({ cfg: { enabled: true, intervalS: 600 }, logger, now: () => new Date(realNow) });

async function ingest(type: string, payload: Record<string, unknown>): Promise<void> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id: randomUUID(), type, occurred_at: new Date().toISOString(), payload } as never]);
  expect(r.rejected).toEqual([]);
}

/** Uma passada da assessoria, com o comando gravado no fim da transação (como o scheduler). */
async function step(b: GovBriefing = briefing) {
  return withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    const out = await b.step(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
    return out;
  });
}

async function sent() {
  return (
    await pool.query<{ idempotency_key: string; payload: { from_number: string; to_citizenid: string; to_number: string; text: string } }>(
      `SELECT idempotency_key, payload FROM bridge_commands WHERE type = 'phone.send_message' AND starts_with(idempotency_key, $1) ORDER BY seq`,
      [BRIEFING_KEY_PREFIX],
    )
  ).rows;
}

/** O relógio real do limite anda além do intervalo (issued_at é imutável). */
async function age(): Promise<void> {
  realNow += 2 * 3_600_000;
}

beforeAll(async () => {
  db = await createTestDatabase('govbriefing');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  clock = await VirtualClock.resume(pool, { scale: 60 });
  events = new EventHandlerRegistry();
});

afterAll(async () => {
  await db?.drop();
});

describe('assessoria ativa (presença do governador, a)', () => {
  it('o vice e os secretários ganham o número fixo do cargo (idempotente) e entram no diretório da ponte', async () => {
    expect(await ensureAdvisorPhones(pool)).toBe(5);
    expect(await ensureAdvisorPhones(pool)).toBe(0);
    const team = await withTransaction(pool, (c) => advisors(c));
    expect([...team.keys()].sort()).toEqual(Object.keys(ADVISOR_PHONES).sort());
    expect(team.get('state.vice_governor')).toMatchObject({ phone: '5550100200', role: 'vice-governador' });
    expect(team.get('state.secretary.health')!.role).toBe('secretário estadual de Saúde');
    const dir = (await listNpcNumbers(pool)).map((n) => n.number);
    for (const p of Object.values(ADVISOR_PHONES)) expect(dir).toContain(p);
  });

  it('governador sem jogador, offline ou sem celular: nenhum aviso', async () => {
    expect(await step()).toBeNull();
    // jogador vinculado, mas sem número no Qbox
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: '', coords: { x: 0, y: 0, z: 30 }, heading: 0 });
    const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
    expect(bound.outcome).toBe('bound');
    governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
    expect(await withTransaction(pool, (c) => governorContact(c))).toBeNull();
    expect(await step()).toBeNull();
    // com celular, mas saiu do jogo
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 });
    await ingest('player.dropped', { citizenid: GOVERNOR, reason: 'quit' });
    expect(await step()).toBeNull();
    expect(await sent()).toEqual([]);
  });

  it('online e com celular: o vice manda um assunto real tratando-o como governador; logo depois, nada (intervalo)', async () => {
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 });
    expect(await withTransaction(pool, (c) => governorContact(c))).toEqual({ citizen_id: governorId, citizenid: GOVERNOR, phone: GOV_PHONE });
    const topics = await withTransaction(pool, async (c) => briefingTopics(c, await clock.peek(c)));
    // o seed tem projetos da oposição em votação, a pesquisa e a lei fiscal
    expect(topics.map((t) => t.key)).toEqual(expect.arrayContaining(['bill_voting', 'approval', 'area_budget:security']));
    const first = await step();
    expect(first).not.toBeNull();
    const s = await sent();
    expect(s).toHaveLength(1);
    expect(s[0]!.idempotency_key).toBe(`${BRIEFING_KEY_PREFIX}${governorId}:1`);
    expect(s[0]!.payload).toMatchObject({ from_number: '5550100200', to_citizenid: GOVERNOR, to_number: GOV_PHONE });
    const vice = (await withTransaction(pool, (c) => advisors(c))).get('state.vice_governor')!;
    expect(s[0]!.payload.text.startsWith(`Governador, aqui é ${vice.name}, vice-governador. `)).toBe(true);
    // o assunto é o projeto que fecha primeiro, com número e título reais
    const bill = (await pool.query<{ number: number; title: string }>(`SELECT number, title FROM bills WHERE status = 'voting' ORDER BY voting_deadline_virtual, number LIMIT 1`)).rows[0]!;
    expect(s[0]!.payload.text).toContain(`PL ${bill.number}, "${bill.title}", está em votação`);
    // intervalo (segundos reais): nada de novo
    expect(await step()).toBeNull();
    expect(await sent()).toHaveLength(1);
  });

  it('passado o intervalo: o próximo assunto do rodízio (sem repetir o anterior), um por vez', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      await age();
      expect(await step()).not.toBeNull();
    }
    const s = await sent();
    expect(s).toHaveLength(5);
    for (let i = 1; i < s.length; i++) expect(s[i]!.payload.text).not.toBe(s[i - 1]!.payload.text);
    for (const x of s) seen.add(x.payload.from_number);
    expect(s.map((x) => x.idempotency_key)).toEqual([1, 2, 3, 4, 5].map((n) => `${BRIEFING_KEY_PREFIX}${governorId}:${n}`));
    // a pesquisa vem do vice; a verba de área, do secretário da área (outro número)
    expect(s.some((x) => /saldo de aprovação de [+-]?\d+ para o governo/.test(x.payload.text))).toBe(true);
    expect(seen.size).toBeGreaterThan(1);
    // nunca dado de jogador: só o destinatário aparece no comando
    for (const x of s) expect(JSON.stringify(x.payload)).not.toMatch(/QBX(?!GOVB1)/);
  });

  it('pedido de deputado: o autor de um projeto em votação pede apoio, pelo vice', async () => {
    const dep = (
      await pool.query<{ id: string; name: string }>(
        `SELECT m.id, btrim(c.first_name || ' ' || c.last_name) AS name FROM mandates m JOIN offices o ON o.code = m.office_code
           JOIN citizens c ON c.id = m.holder_citizen_id WHERE o.kind = 'deputy' AND m.status = 'active' ORDER BY m.office_code LIMIT 1`,
      )
    ).rows[0]!;
    await withTransaction(pool, (c) =>
      openBill(c, govOptions(), {
        authorRef: `mandate:${dep.id}`,
        title: 'Ponte nova em Sandy',
        effects: [{ kind: 'set_tax_rate', tax: 'consumption', rate_bps: 900 }],
        at: new Date(PLAY_VT.getTime() - 6 * 86_400_000),
        causedBy: 'test:deputado',
      }),
    );
    const topics = await withTransaction(pool, async (c) => briefingTopics(c, await clock.peek(c)));
    const ask = topics.find((t) => t.key === 'deputy_request')!;
    expect(ask.office).toBe('state.vice_governor');
    expect(ask.body).toContain(`O deputado ${dep.name}`);
    expect(ask.body).toContain('"Ponte nova em Sandy"');
  });

  it('flag desligada: nada', async () => {
    await age();
    const off = new GovBriefing({ cfg: { enabled: false, intervalS: 600 }, logger });
    expect(await step(off)).toBeNull();
  });
});
