// F2-12: orçamento de IA persistente (ADR 0004 §10; voz ADR 0005 §4; plano ADR 0007 §4.5),
// contra o Postgres (banco descartável). Nenhuma chamada de rede: o LLM é um cliente falso.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiReservationRequest } from '../src/domain/agent/budget/AiBudget.js';
import { CircuitBreaker } from '../src/domain/agent/parser/llm/CircuitBreaker.js';
import { LlmIntentParser, type LlmMessagesClient } from '../src/domain/agent/parser/llm/LlmIntentParser.js';
import { RuleBasedIntentParser } from '../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { loadAiBudgetEnv, uncappedPurposes } from '../src/domain/ai/config.js';
import { PgAiBudget, type PgAiBudgetOptions } from '../src/domain/ai/PgAiBudget.js';
import { runMigrations } from '../src/migrate.js';
import { CARLOS, makeContext } from './agent/fixtures.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const PRICES = { inputPerMTokUsd: 1, outputPerMTokUsd: 5, cacheReadPerMTokUsd: 0.1 };
let db: TestDatabase;

/** Relógio controlável (real, injetado): define dia/mês dos escopos. */
function clock(iso: string) {
  let t = new Date(iso);
  return { now: () => t, set: (v: string) => (t = new Date(v)) };
}

/** Teto "infinito" mas EFETIVO (a reserva recusa purpose sem teto efetivo). */
const HUGE = 1_000_000_000_000;

function budget(over: Partial<PgAiBudgetOptions> = {}): PgAiBudget {
  return new PgAiBudget(db.pool, {
    tokensPerNpcPerDay: 0,
    monthlyTokens: 0,
    monthlyMicroUsd: HUGE,
    planMonthlyMicroUsd: HUGE,
    planMonthlyTokens: 0,
    voiceMonthlyMicroUsd: HUGE,
    voicePlayerDailyMicroUsd: 0,
    prices: PRICES,
    voicePrices: { ttsPerKCharUsd: 0.03, sttPerMinUsd: 0.006 },
    ...over,
  });
}

async function newNpc(id: string = randomUUID()): Promise<string> {
  await db.pool.query(`INSERT INTO citizens (id, kind, first_name) VALUES ($1, 'npc', 'NPC de teste')`, [id]);
  return id;
}

async function counter(scope: string) {
  const { rows } = await db.pool.query('SELECT * FROM ai_budget_counters WHERE scope = $1', [scope]);
  const r = rows[0];
  return r && { cap_tokens: Number(r.cap_tokens), cap_micro_usd: Number(r.cap_micro_usd), used_tokens: Number(r.used_tokens), used_micro_usd: Number(r.used_micro_usd) };
}

async function usage(id: string) {
  const { rows } = await db.pool.query('SELECT * FROM ai_usage WHERE id = $1', [id]);
  return rows[0];
}

const intent = (citizenId: string, over: Partial<AiReservationRequest> = {}): AiReservationRequest => ({
  citizenId,
  purpose: 'intent',
  estimatedInput: 500,
  maxOutput: 500,
  model: 'modelo-ficticio-de-teste',
  ...over,
});

beforeAll(async () => {
  db = await createTestDatabase('ai_budget');
  await runMigrations(db.pool);
  await newNpc(CARLOS);
});

afterAll(async () => {
  await db?.drop();
});

describe('reserva atômica', () => {
  it('BUD-04: primeiro uso do período cria as linhas dos dois escopos com o teto do env e passa', async () => {
    const c = clock('2030-01-15T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ tokensPerNpcPerDay: 5000, monthlyMicroUsd: 10_000_000, now: c.now });
    const r = await b.tryReserve(intent(npc));
    expect(r).not.toBeNull();
    expect(r!.scopes).toEqual(['global:2030-01', `npc:${npc}:2030-01-15`]);
    expect(await counter(`npc:${npc}:2030-01-15`)).toEqual({ cap_tokens: 5000, cap_micro_usd: 0, used_tokens: 1000, used_micro_usd: 3000 });
    expect(await counter('global:2030-01')).toMatchObject({ cap_tokens: 0, cap_micro_usd: 10_000_000 });
    expect(await usage(r!.id)).toMatchObject({ status: 'reserved', purpose: 'intent', reserved_tokens: '1000', real_day: expect.any(Date) });
  });

  it('N reservas paralelas nunca passam do teto (e o que não coube não fica reservado)', async () => {
    const c = clock('2030-02-01T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ tokensPerNpcPerDay: 10_000, now: c.now }); // cabem 10 de 1000
    const results = await Promise.all(Array.from({ length: 25 }, () => b.tryReserve(intent(npc))));
    const ok = results.filter((r) => r !== null);
    expect(ok).toHaveLength(10);
    expect(await counter(`npc:${npc}:2030-02-01`)).toMatchObject({ used_tokens: 10_000 });
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM ai_usage WHERE citizen_id = $1`, [npc]);
    expect(rows[0].n).toBe(10);
  });

  it('reserva paralela em vários NPCs respeita o teto GLOBAL mensal (dinheiro)', async () => {
    const c = clock('2031-03-10T10:00:00Z');
    const npcs = await Promise.all(Array.from({ length: 6 }, () => newNpc()));
    const b = budget({ monthlyMicroUsd: 3000 * 7, now: c.now }); // cada reserva custa 3000 micro-USD
    const results = await Promise.all(npcs.flatMap((n) => [b.tryReserve(intent(n)), b.tryReserve(intent(n))]));
    expect(results.filter((r) => r !== null)).toHaveLength(7);
    expect(await counter('global:2031-03')).toMatchObject({ used_micro_usd: 21_000 });
  });
});

describe('BUD-01..03', () => {
  it('BUD-01: NPC com o dia consumido → o cliente LLM não é chamado e o parser cai nas regras', async () => {
    const c = clock('2030-04-01T10:00:00Z');
    const b = budget({ tokensPerNpcPerDay: 1000, now: c.now });
    expect(await b.tryReserve(intent(CARLOS, { estimatedInput: 600, maxOutput: 400 }))).not.toBeNull(); // consome o dia
    const parse = vi.fn(async () => {
      throw new Error('não devia chamar o LLM');
    });
    const parser = new LlmIntentParser(
      { messages: { parse } } as unknown as LlmMessagesClient,
      { model: 'modelo-ficticio-de-teste', maxTokens: 512, timeoutMs: 1000, maxRetries: 0 },
      new RuleBasedIntentParser(),
      b,
      new CircuitBreaker({ failureThreshold: 5, openMs: 1000 }),
    );
    const turn = await parser.parse({ context: makeContext('vem me buscar na prefeitura'), inbound_event_id: randomUUID() });
    expect(parse).not.toHaveBeenCalled();
    expect(turn).toMatchObject({ parser: 'rules', fallback_reason: 'budget_exhausted' });
  });

  it('BUD-02: commit troca o estimado pelo uso real (600/80) em ai_usage e nos contadores', async () => {
    const c = clock('2030-05-01T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ now: c.now });
    const r = (await b.tryReserve(intent(npc, { estimatedInput: 1000, maxOutput: 512 })))!;
    await b.commit(r, { input_tokens: 600, output_tokens: 80, cache_read_input_tokens: null, cache_creation_input_tokens: null });
    expect(await usage(r.id)).toMatchObject({
      status: 'committed',
      input_tokens: '600',
      output_tokens: '80',
      cost_micro_usd: String(600 * 1 + 80 * 5),
      resolved_at: expect.any(Date),
    });
    expect(await counter(`npc:${npc}:2030-05-01`)).toMatchObject({ used_tokens: 680, used_micro_usd: 1000 });
    // idempotente: segundo commit não muda nada
    await b.commit(r, { input_tokens: 9999, output_tokens: 9999 });
    expect(await counter(`npc:${npc}:2030-05-01`)).toMatchObject({ used_tokens: 680 });
  });

  it('BUD-03: teto mensal global atingido por OUTRO NPC → qualquer NPC cai nas regras', async () => {
    const c = clock('2030-06-01T10:00:00Z');
    const [a, other] = [await newNpc(), await newNpc()];
    const b = budget({ monthlyTokens: 3000, now: c.now });
    expect(await b.tryReserve(intent(other, { estimatedInput: 1500, maxOutput: 1000 }))).not.toBeNull();
    expect(await b.tryReserve(intent(a))).toBeNull();
    // nada ficou reservado no escopo do NPC que falhou (rollback leva até a linha recém-criada)
    expect((await counter(`npc:${a}:2030-06-01`))?.used_tokens ?? 0).toBe(0);
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM ai_usage WHERE citizen_id = $1`, [a]);
    expect(rows[0].n).toBe(0);
  });
});

describe('release, commit estimado e persistência', () => {
  it('release (erro HTTP sem geração) devolve a reserva; é idempotente; não mexe em committed', async () => {
    const c = clock('2030-07-01T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ tokensPerNpcPerDay: 1000, now: c.now });
    const r = (await b.tryReserve(intent(npc)))!;
    expect(await b.tryReserve(intent(npc))).toBeNull(); // dia cheio
    await b.release(r);
    await b.release(r);
    expect(await usage(r.id)).toMatchObject({ status: 'released' });
    expect(await counter(`npc:${npc}:2030-07-01`)).toMatchObject({ used_tokens: 0, used_micro_usd: 0 });
    const r2 = (await b.tryReserve(intent(npc)))!; // cabe de novo
    await b.commitEstimated(r2);
    await b.release(r2); // já committed: não devolve
    expect(await usage(r2.id)).toMatchObject({ status: 'committed', cost_micro_usd: '3000' });
    expect(await counter(`npc:${npc}:2030-07-01`)).toMatchObject({ used_tokens: 1000 });
  });

  it('PER-03: contadores sobrevivem a reinício (instância nova não ganha orçamento novo)', async () => {
    const c = clock('2030-08-01T10:00:00Z');
    const npc = await newNpc();
    const first = budget({ tokensPerNpcPerDay: 1000, now: c.now });
    expect(await first.tryReserve(intent(npc))).not.toBeNull();
    const second = budget({ tokensPerNpcPerDay: 1000, now: c.now });
    expect(await second.tryReserve(intent(npc))).toBeNull();
  });
});

describe('virada de dia e de mês (relógio injetado)', () => {
  it('teto por NPC/dia renova à meia-noite UTC; teto mensal renova na virada do mês', async () => {
    const c = clock('2030-09-30T23:59:00Z');
    const npc = await newNpc();
    const b = budget({ tokensPerNpcPerDay: 1000, monthlyTokens: 2000, now: c.now });
    expect(await b.tryReserve(intent(npc))).not.toBeNull();
    expect(await b.tryReserve(intent(npc))).toBeNull(); // dia cheio
    c.set('2030-10-01T00:00:01Z'); // novo dia E novo mês
    const r = await b.tryReserve(intent(npc));
    expect(r!.scopes).toEqual(['global:2030-10', `npc:${npc}:2030-10-01`]);
    expect(await counter('global:2030-09')).toMatchObject({ used_tokens: 1000 });
    // mesmo mês, dia seguinte: o NPC tem dia novo, mas o mensal (2000) segura
    c.set('2030-10-02T08:00:00Z');
    expect(await b.tryReserve(intent(npc))).not.toBeNull();
    c.set('2030-10-03T08:00:00Z');
    expect(await b.tryReserve(intent(npc))).toBeNull();
  });

  it('virtual_day vem da hora virtual do parâmetro; o período do teto é o REAL', async () => {
    const c = clock('2030-11-05T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ tokensPerNpcPerDay: 1000, now: c.now });
    const r = (await b.tryReserve(intent(npc, { virtualAt: '2031-02-20T22:00:00-03:00' })))!;
    expect(r.scopes).toContain(`npc:${npc}:2030-11-05`);
    const row = await usage(r.id);
    expect(row.real_day.toISOString().slice(0, 10)).toBe('2030-11-05');
    expect(row.virtual_day.toISOString().slice(0, 10)).toBe('2031-02-21'); // UTC
    // dia virtual "novo" não dá orçamento novo no mesmo dia real (LW_TIME_SCALE > 1)
    expect(await b.tryReserve(intent(npc, { virtualAt: '2031-02-22T10:00:00Z' }))).toBeNull();
  });
});

describe('subteto plan:global (ADR 0007) e voz (ADR 0005)', () => {
  it('ACT-34: plan esgotado não bloqueia intent (o global ainda tem saldo)', async () => {
    const c = clock('2030-12-01T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ monthlyMicroUsd: 100_000, planMonthlyMicroUsd: 6000, now: c.now });
    const plan = (ev = randomUUID()) => intent(npc, { purpose: 'plan', inboundEventId: ev });
    const p1 = (await b.tryReserve(plan()))!;
    expect(p1.scopes).toEqual(['global:2030-12', 'plan:global:2030-12', `npc:${npc}:2030-12-01`]);
    expect(await b.tryReserve(plan())).not.toBeNull();
    expect(await b.tryReserve(plan())).toBeNull(); // plan:global cheio (2 × 3000)
    expect(await b.tryReserve(intent(npc))).not.toBeNull(); // conversa segue
  });

  it('ACT-33: retentativa do mesmo plano reusa a reserva aberta (não debita de novo); depois de committed ⇒ null', async () => {
    const c = clock('2031-01-01T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ planMonthlyMicroUsd: 1_000_000, now: c.now });
    const ev = randomUUID();
    const req = intent(npc, { purpose: 'plan', inboundEventId: ev });
    const [a, bb] = await Promise.all([b.tryReserve(req), b.tryReserve(req)]);
    const first = (a ?? bb)!;
    const again = (await b.tryReserve(req))!;
    expect(again.id).toBe(first.id);
    expect(await counter('plan:global:2031-01')).toMatchObject({ used_micro_usd: 3000 });
    await b.commit(again, { input_tokens: 100, output_tokens: 10 });
    expect(await b.tryReserve(req)).toBeNull();
  });

  it('voz: TTS em caracteres e STT em ms de áudio, escopos voice:global e voice:player', async () => {
    const c = clock('2031-02-01T10:00:00Z');
    const npc = await newNpc();
    const b = budget({ voiceMonthlyMicroUsd: 1_000_000, voicePlayerDailyMicroUsd: 5000, now: c.now });
    const tts = (await b.tryReserve({
      citizenId: npc,
      purpose: 'tts',
      estimatedInput: 0,
      maxOutput: 0,
      units: 100, // caracteres: 100 × 0,03/1000 USD = 3000 micro-USD
      playerCitizenid: 'ABC123',
      voiceSessionId: randomUUID(),
    }))!;
    expect(tts.scopes).toEqual(['global:2031-02', 'voice:global:2031-02', 'voice:player:ABC123:2031-02-01', `npc:${npc}:2031-02-01`]);
    expect(await usage(tts.id)).toMatchObject({ unit: 'chars', units_reserved: '100', est_cost_micro_usd: '3000' });
    await b.commit(tts, { input_tokens: 0, output_tokens: 0, units_used: 80 });
    expect(await usage(tts.id)).toMatchObject({ status: 'committed', units_used: '80', cost_micro_usd: '2400' });
    // STT: 30 s de áudio = 30000 ms × 0,006 USD/min = 3000 micro-USD → passa do teto diário do jogador (5000 - 2400)
    const stt = await b.tryReserve({ citizenId: npc, purpose: 'stt', estimatedInput: 0, maxOutput: 0, units: 30_000, playerCitizenid: 'ABC123' });
    expect(stt).toBeNull();
    expect(await counter('voice:player:ABC123:2031-02-01')).toMatchObject({ cap_micro_usd: 5000, used_micro_usd: 2400 });
  });
});

describe('config por env', () => {
  it('converte USD para micro-USD e aplica os padrões do ADR', () => {
    const cfg = loadAiBudgetEnv({ LW_AI_MONTHLY_BUDGET_USD: '10', LW_LLM_PRICE_IN_PER_MTOK_USD: '1' });
    expect(cfg).toMatchObject({
      tokensPerNpcPerDay: 20_000,
      monthlyMicroUsd: 10_000_000,
      planMonthlyMicroUsd: 2_000_000,
      voiceMonthlyMicroUsd: 3_000_000,
      voicePlayerDailyMicroUsd: 250_000,
      prices: { inputPerMTokUsd: 1 },
    });
  });
});

describe('B1: sem teto efetivo a reserva falha fechada (revisão do #27)', () => {
  const tts = (npc: string) => ({ citizenId: npc, purpose: 'tts' as const, estimatedInput: 0, maxOutput: 0, units: 1_000_000 });

  it('P1: env padrão (preços 0, sem teto em tokens) → intent, plan, TTS e STT recusados', async () => {
    const npc = await newNpc();
    const warns: string[] = [];
    const b = new PgAiBudget(db.pool, { ...loadAiBudgetEnv({}), logger: { warn: (o) => warns.push(String((o as { purpose: string }).purpose)) } });
    expect(await b.tryReserve(intent(npc, { estimatedInput: 2_000_000 }))).toBeNull();
    expect(await b.tryReserve(intent(npc, { purpose: 'plan', inboundEventId: randomUUID() }))).toBeNull();
    expect(await b.tryReserve(tts(npc))).toBeNull();
    expect(await b.tryReserve({ citizenId: npc, purpose: 'stt', estimatedInput: 0, maxOutput: 0, units: 60_000 })).toBeNull();
    expect(await b.tryReserve(intent(npc))).toBeNull(); // log só uma vez por purpose
    expect(warns.sort()).toEqual(['intent', 'plan', 'stt', 'tts']);
    expect(uncappedPurposes(loadAiBudgetEnv({}))).toEqual(['intent', 'reply', 'summary', 'plan', 'tts', 'stt']);
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM ai_usage WHERE citizen_id = $1`, [npc]);
    expect(rows[0].n).toBe(0);
  });

  it('P2: com preço mas teto global zerado (dinheiro 0 e tokens 0) → recusado para qualquer NPC', async () => {
    const npcs = await Promise.all(Array.from({ length: 5 }, () => newNpc()));
    const b = budget({ monthlyMicroUsd: 0, monthlyTokens: 0, tokensPerNpcPerDay: 1_000_000 });
    const results = await Promise.all(npcs.map((n) => b.tryReserve(intent(n))));
    expect(results.every((r) => r === null)).toBe(true);
  });

  it('teto só em tokens vale para LLM mesmo sem preço; plan exige também o subteto plan:global', async () => {
    const npc = await newNpc();
    const free = { inputPerMTokUsd: 0, outputPerMTokUsd: 0, cacheReadPerMTokUsd: 0 };
    const b = budget({ prices: free, monthlyMicroUsd: 0, monthlyTokens: 1_000_000, planMonthlyMicroUsd: 0, planMonthlyTokens: 0 });
    expect(await b.tryReserve(intent(npc))).not.toBeNull();
    expect(await b.tryReserve(intent(npc, { purpose: 'plan', inboundEventId: randomUUID() }))).toBeNull();
    const withPlan = budget({ prices: free, monthlyMicroUsd: 0, monthlyTokens: 1_000_000, planMonthlyTokens: 100_000 });
    expect(await withPlan.tryReserve(intent(npc, { purpose: 'plan', inboundEventId: randomUUID() }))).not.toBeNull();
  });

  it('voz exige preço da unidade > 0 e teto mensal de voz > 0', async () => {
    const npc = await newNpc();
    expect(await budget({ voicePrices: { ttsPerKCharUsd: 0, sttPerMinUsd: 0.006 } }).tryReserve(tts(npc))).toBeNull();
    expect(await budget({ voiceMonthlyMicroUsd: 0 }).tryReserve(tts(npc))).toBeNull();
    expect(await budget().tryReserve({ ...tts(npc), units: 1000 })).not.toBeNull();
  });
});

describe('N2: conta da voz em inteiros', () => {
  it('STT de 90 s a US$ 0,006/min = 9000 µUSD exatos; TTS de 1000 caracteres a US$ 0,03/k = 30000', async () => {
    const npc = await newNpc();
    const b = budget();
    const stt = (await b.tryReserve({ citizenId: npc, purpose: 'stt', estimatedInput: 0, maxOutput: 0, units: 90_000 }))!;
    expect(await usage(stt.id)).toMatchObject({ est_cost_micro_usd: '9000' });
    const t = (await b.tryReserve({ citizenId: npc, purpose: 'tts', estimatedInput: 0, maxOutput: 0, units: 1000 }))!;
    expect(await usage(t.id)).toMatchObject({ est_cost_micro_usd: '30000' });
  });
});

describe('N1: reservas órfãs', () => {
  it('expireStale fecha pelo estimado só as reservadas mais velhas que o TTL; contadores não mudam', async () => {
    const npc = await newNpc();
    const b = budget({ tokensPerNpcPerDay: 10_000 });
    const old = (await b.tryReserve(intent(npc)))!;
    const fresh = (await b.tryReserve(intent(npc)))!;
    const done = (await b.tryReserve(intent(npc)))!;
    await b.commit(done, { input_tokens: 10, output_tokens: 10 });
    await db.pool.query(`UPDATE ai_usage SET created_at = now() - interval '2 hours' WHERE id = ANY($1::uuid[])`, [[old.id, done.id]]);
    const day = new Date().toISOString().slice(0, 10);
    const before = await counter(`npc:${npc}:${day}`);
    expect(await b.expireStale(60 * 60 * 1000)).toBeGreaterThanOrEqual(1);
    expect(await usage(old.id)).toMatchObject({ status: 'committed', cost_micro_usd: '3000', resolved_at: expect.any(Date) });
    expect(await usage(fresh.id)).toMatchObject({ status: 'reserved' });
    expect(await usage(done.id)).toMatchObject({ status: 'committed', cost_micro_usd: String(10 * 1 + 10 * 5) });
    expect(await counter(`npc:${npc}:${day}`)).toEqual(before);
    // idempotente; commit/release depois do fechamento não fazem nada
    await b.release(old);
    expect(await usage(old.id)).toMatchObject({ status: 'committed' });
  });

  it('registerTicks liga a varredura no tick lento', () => {
    const ticks = new TickRegistry();
    budget().registerTicks(ticks, 60_000);
    expect(ticks.handlersFor('slow').map((h) => h.name)).toEqual(['ai_budget:expire_stale']);
  });
});

describe('revisão final do #27', () => {
  it('preço de voz que arredonda para 0 µUSD não conta como teto efetivo', async () => {
    const npc = await newNpc();
    const tiny = budget({ voicePrices: { ttsPerKCharUsd: 0.0000001, sttPerMinUsd: 0.0000004 } });
    expect(await tiny.tryReserve({ citizenId: npc, purpose: 'tts', estimatedInput: 0, maxOutput: 0, units: 1000 })).toBeNull();
    expect(await tiny.tryReserve({ citizenId: npc, purpose: 'stt', estimatedInput: 0, maxOutput: 0, units: 60_000 })).toBeNull();
  });

  it('expireStale usa o now() do banco, não o relógio do app', async () => {
    const npc = await newNpc();
    // relógio do app muito no futuro: não pode fazer uma reserva recém-criada parecer velha
    const b = budget({ tokensPerNpcPerDay: 10_000, now: () => new Date('2099-01-01T00:00:00Z') });
    const r = (await b.tryReserve(intent(npc)))!;
    await b.expireStale(60 * 60 * 1000);
    expect(await usage(r.id)).toMatchObject({ status: 'reserved' });
    await db.pool.query(`UPDATE ai_usage SET created_at = now() - interval '2 hours' WHERE id = $1`, [r.id]);
    await b.expireStale(60 * 60 * 1000);
    expect(await usage(r.id)).toMatchObject({ status: 'committed' });
  });
});
