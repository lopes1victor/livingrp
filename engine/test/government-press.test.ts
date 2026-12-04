// Presença do governador, item (c): a imprensa. A repórter de política nasce no boot (idempotente, com
// número no diretório) e, depois de um fato do governo (projeto aprovado, lei, veto, decreto), manda SMS
// ao governador pedindo declaração: um pedido por fato, o mais antigo primeiro, no máximo um por
// intervalo, só com o governador online e com celular; nada de fato do seed ou velho; nada com a
// flag desligada. Roda no tick rápido, com deadline, e o pedido entra no histórico da conversa.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readRecentDialogue } from '../src/agent/ContextAssembler.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { listNpcNumbers } from '../src/domain/citizens/repository.js';
import {
  bindPlayerGovernor,
  decideBill,
  ensureJournalist,
  GovPress,
  govOptions,
  JOURNALIST,
  PRESS_CHANNEL,
  PRESS_KEY_PREFIX,
  PRESS_TICK,
  pressFacts,
  publicRoleOf,
  PROACTIVE_DEADLINE_S,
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
const GOVERNOR = 'QBXGOVC1';
const GOV_PHONE = '5557654321';
const HOUR = 3_600_000;

let db: TestDatabase;
let pool: Pool;
let clock: VirtualClock;
let events: EventHandlerRegistry;
let governorId = '';
let realNow = Date.now();
const press = new GovPress({ cfg: { enabled: true, intervalS: 600 }, logger, now: () => new Date(realNow) });

async function ingest(type: string, payload: Record<string, unknown>): Promise<void> {
  const r = await ingestEvents({ pool, registry: events, logger, clock }, [{ id: randomUUID(), type, occurred_at: new Date().toISOString(), payload } as never]);
  expect(r.rejected).toEqual([]);
}

async function step(p: GovPress = press) {
  return withTransaction(pool, async (c) => {
    const cmds: EnqueueInput[] = [];
    const out = await p.step(c, await clock.peek(c), 'tick:test', (x) => cmds.push(x));
    for (const x of cmds) await enqueueCommand(c, x);
    return out;
  });
}

async function sent() {
  return (
    await pool.query<{ idempotency_key: string; deadline: Date | null; payload: { from_number: string; to_citizenid: string; to_number: string; text: string } }>(
      `SELECT idempotency_key, deadline, payload FROM bridge_commands WHERE type = 'phone.send_message' AND starts_with(idempotency_key, $1) ORDER BY seq`,
      [PRESS_KEY_PREFIX],
    )
  ).rows;
}

/** O relógio real do intervalo anda (issued_at é imutável). */
function later(): void {
  realNow += 2 * HOUR;
}

/** Um projeto em votação do seed passa na Assembleia `hoursAgo` horas virtuais antes de agora. */
async function pass(hoursAgo: number): Promise<{ id: string; number: number; title: string }> {
  const b = (
    await pool.query<{ id: string; number: number; title: string }>(`SELECT id, number, title FROM bills WHERE status = 'voting' ORDER BY number LIMIT 1`)
  ).rows[0]!;
  const at = new Date(PLAY_VT.getTime() - hoursAgo * HOUR);
  await pool.query(`UPDATE bills SET status = 'passed', sanction_deadline_virtual = $2 WHERE id = $1`, [b.id, new Date(PLAY_VT.getTime() + 72 * HOUR)]);
  await pool.query(`INSERT INTO bill_events (bill_id, status, caused_by, virtual_time) VALUES ($1, 'passed', $2, $3)`, [b.id, `job:bill_session:${b.id}`, at]);
  return b;
}

beforeAll(async () => {
  db = await createTestDatabase('govpress');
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

describe('imprensa (presença do governador, c)', () => {
  it('a repórter nasce uma vez, com o número no diretório e a ocupação de repórter', async () => {
    expect(await ensureJournalist(pool)).toBe(true);
    expect(await ensureJournalist(pool)).toBe(false);
    const dir = await listNpcNumbers(pool);
    expect(dir.map((n) => n.number)).toContain(JOURNALIST.phone);
    const occ = (await pool.query<{ title: string }>(`SELECT title FROM occupations WHERE citizen_id = $1`, [JOURNALIST.id])).rows;
    expect(occ).toEqual([{ title: JOURNALIST.title }]);
  });

  it('governador online sem fato novo (só o seed): nada; offline: nada', async () => {
    expect(await step()).toBeNull();
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 });
    const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
    expect(bound.outcome).toBe('bound');
    governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
    expect(await step()).toBeNull();
    // fato velho (mais de 48 h virtuais): ignorado
    await pass(60);
    expect(await step()).toBeNull();
    expect(await sent()).toEqual([]);
  });

  it('projeto aprovado: a repórter pede declaração tratando-o como governador; logo depois, nada (intervalo)', async () => {
    const b = await pass(2);
    await ingest('player.dropped', { citizenid: GOVERNOR, reason: 'quit' });
    expect(await step()).toBeNull();
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: GOV_PHONE, coords: { x: 0, y: 0, z: 30 }, heading: 0 });
    expect(await step()).not.toBeNull();
    const s = await sent();
    expect(s).toHaveLength(1);
    expect(s[0]!.idempotency_key).toBe(`${PRESS_KEY_PREFIX}${governorId}:bill:${b.id}:passed`);
    expect(s[0]!.payload).toMatchObject({ from_number: JOURNALIST.phone, to_citizenid: GOVERNOR, to_number: GOV_PHONE });
    expect(s[0]!.payload.text).toBe(
      `Governador, aqui é Lívia Prado, do Diário de San Andreas. A Assembleia aprovou o PL ${b.number}, "${b.title}". O senhor vai sancionar ou vetar? Pode me dar uma declaração?`,
    );
    // a ponte tem 5 minutos reais para pegar o SMS; depois ele expira
    expect(s[0]!.deadline!.getTime()).toBe(realNow + PROACTIVE_DEADLINE_S * 1000);
    expect(await step()).toBeNull();
    later();
    // o mesmo fato não é perguntado de novo
    expect(await step()).toBeNull();
    expect(await sent()).toHaveLength(1);
  });

  it('o pedido entra no histórico da conversa da repórter e ela sabe com quem fala', async () => {
    const text = (await sent())[0]!.payload.text;
    const dialogue = await withTransaction(pool, async (c) => readRecentDialogue(c, JOURNALIST.id, governorId, await clock.peek(c)));
    expect(dialogue).toEqual([expect.objectContaining({ from: 'npc', text })]);
    const rows = (await pool.query<{ channel: string; npc: string }>(`SELECT channel, npc_citizen_id::text AS npc FROM npc_proactive_messages WHERE channel = $1`, [PRESS_CHANNEL])).rows;
    expect(rows).toEqual([{ channel: PRESS_CHANNEL, npc: JOURNALIST.id }]);
    // quando o governador responde por SMS, ela sabe com quem fala (papel público via contato)
    expect(await withTransaction(pool, (c) => publicRoleOf(c, { npcId: JOURNALIST.id, requesterId: governorId, at: PLAY_VT, channel: 'sms' }))).toEqual({
      title: 'governador',
      opinion: 'neutra',
      via: 'contato',
    });
  });

  it('sanção e decreto: um pedido por fato, o mais antigo primeiro', async () => {
    const passed = (await pool.query<{ id: string; number: number; title: string }>(
      `SELECT b.id, b.number, b.title FROM bills b JOIN bill_events e ON e.bill_id = b.id AND e.status = 'passed'
        WHERE b.status = 'passed' ORDER BY e.virtual_time DESC LIMIT 1`,
    )).rows[0]!;
    const r = await withTransaction(pool, (c) =>
      decideBill(c, { citizenId: governorId, billId: passed.id, decision: 'sanction', at: new Date(PLAY_VT.getTime() - HOUR), causedBy: 'test:sancao' }),
    );
    expect(r.ok).toBe(true);
    // decreto meia hora depois da sanção (o evento do painel e a linha de fiscal_params)
    const decreeId = randomUUID();
    await pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'gov.action', '{}'::jsonb, now(), $2, 'bridge:gov')`,
      [decreeId, new Date(PLAY_VT.getTime() - HOUR / 2)],
    );
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT '2027-W03', income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, $1 FROM fiscal_params ORDER BY id DESC LIMIT 1`,
      [`decree:${decreeId}`],
    );
    const facts = await withTransaction(pool, (c) => pressFacts(c, new Date(PLAY_VT.getTime() - 48 * HOUR), 'o senhor'));
    expect(facts.map((f) => f.key).slice(-2)).toEqual([`bill:${passed.id}:enacted`, `decree:${decreeId}`]);

    later();
    expect(await step()).not.toBeNull();
    later();
    expect(await step()).not.toBeNull();
    later();
    expect(await step()).toBeNull();
    const s = await sent();
    expect(s.map((x) => x.idempotency_key.slice(PRESS_KEY_PREFIX.length + governorId.length + 1))).toEqual([
      `bill:${passed.id}:passed`,
      `bill:${passed.id}:enacted`,
      `decree:${decreeId}`,
    ]);
    expect(s[1]!.payload.text).toContain(`O PL ${passed.number}, "${passed.title}" virou lei. Qual a sua declaração para os leitores?`);
    expect(s[2]!.payload.text).toContain('O senhor assinou um decreto mudando a verba das áreas a partir da semana 2027-W03. Por que a mudança?');
    for (const x of s) expect(x.payload.text.startsWith('Governador, aqui é Lívia Prado, do Diário de San Andreas. ')).toBe(true);
  });

  it('flag desligada: nada, mesmo com fato novo pendente', async () => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'gov.action', '{}'::jsonb, now(), $2, 'bridge:gov')`,
      [id, new Date(PLAY_VT.getTime() - HOUR / 4)],
    );
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT '2027-W04', income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, $1 FROM fiscal_params ORDER BY id DESC LIMIT 1`,
      [`decree:${id}`],
    );
    later();
    const off = new GovPress({ cfg: { enabled: false, intervalS: 600 }, logger, now: () => new Date(realNow) });
    expect(await step(off)).toBeNull();
    expect(await step()).not.toBeNull();
  });

  it('projeto já sancionado ou vetado antes do pedido: nada de "vai sancionar ou vetar?", só o veto', async () => {
    later();
    // Os projetos em votação do seed acabaram: um novo, copiado do último.
    await pool.query(
      `INSERT INTO bills (number, author_ref, title, effects, status, voting_deadline_virtual, caused_by, created_virtual)
       SELECT number + 100, author_ref, title || ' (2)', effects, 'voting', $1, 'test:pl', $2 FROM bills ORDER BY number DESC LIMIT 1`,
      [new Date(PLAY_VT.getTime() + 24 * HOUR), new Date(PLAY_VT.getTime() - 3 * HOUR)],
    );
    const b = await pass(1);
    const r = await withTransaction(pool, (c) =>
      decideBill(c, { citizenId: governorId, billId: b.id, decision: 'veto', at: new Date(PLAY_VT.getTime() - HOUR / 8), causedBy: 'test:veto' }),
    );
    expect(r.ok).toBe(true);
    const facts = await withTransaction(pool, (c) => pressFacts(c, new Date(PLAY_VT.getTime() - 48 * HOUR), 'o senhor'));
    expect(facts.map((f) => f.key)).not.toContain(`bill:${b.id}:passed`);
    expect(facts.map((f) => f.key)).toContain(`bill:${b.id}:vetoed`);
    later();
    expect(await step()).not.toBeNull();
    const last = (await sent()).at(-1)!;
    expect(last.idempotency_key.endsWith(`:bill:${b.id}:vetoed`)).toBe(true);
    expect(last.payload.text).toContain('foi vetado. O que o senhor tem a dizer sobre o veto?');
  });

  it('roda no tick rápido, num savepoint', () => {
    const ticks = new TickRegistry();
    press.register(ticks);
    expect(ticks.handlersFor('fast').map((h) => h.name)).toContain(PRESS_TICK);
    expect(ticks.handlersFor('slow').map((h) => h.name)).not.toContain(PRESS_TICK);
  });

  it('número da repórter com outro cidadão: o boot avisa no log e a imprensa fica muda', async () => {
    const other = (await pool.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND phone_number IS NULL AND id <> $1 LIMIT 1`, [JOURNALIST.id])).rows[0]!;
    await pool.query('UPDATE citizens SET phone_number = NULL WHERE id = $1', [JOURNALIST.id]);
    await pool.query('UPDATE citizens SET phone_number = $2 WHERE id = $1', [other.id, JOURNALIST.phone]);
    try {
      const warns: unknown[] = [];
      expect(await ensureJournalist(pool, { warn: (o: unknown) => warns.push(o) } as never)).toBe(false);
      expect(warns).toEqual([expect.objectContaining({ phone: JOURNALIST.phone })]);
      const id = randomUUID();
      await pool.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, 'gov.action', '{}'::jsonb, now(), $2, 'bridge:gov')`,
        [id, new Date(PLAY_VT.getTime() - HOUR / 16)],
      );
      await pool.query(
        `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
         SELECT '2027-W05', income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, $1 FROM fiscal_params ORDER BY id DESC LIMIT 1`,
        [`decree:${id}`],
      );
      later();
      expect(await step()).toBeNull();
    } finally {
      await pool.query('UPDATE citizens SET phone_number = NULL WHERE id = $1', [other.id]);
      await pool.query('UPDATE citizens SET phone_number = $2 WHERE id = $1', [JOURNALIST.id, JOURNALIST.phone]);
    }
  });
});
