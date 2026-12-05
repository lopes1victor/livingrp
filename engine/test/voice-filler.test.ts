// Falas de espera (VOZ-02): o banco de frases, o registro pela relação, a escolha determinística sem
// repetir, cumprimento no primeiro contato e pensamento depois, a conferência do áudio pronto (pulada,
// nunca esperada), o lote voice:pregen --fillers e o turno do agente (ordem, falha da IA, sem fala de
// espera para o que não passa pela IA).
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FillerPlanner, type FillerAudioProbe } from '../src/agent/filler.js';
import { AgentService, TURN_FAILED_REPLY } from '../src/agent/DecisionCommitter.js';
import { AgentTurnWorker } from '../src/agent/TurnWorker.js';
import { commandPayloadSchemas } from '../src/bridge/contract.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox } from '../src/commands/outbox.js';
import { withTransaction } from '../src/db.js';
import { RuleBasedIntentParser, type IntentParser } from '../src/domain/agent/index.js';
import {
  FILLER_BANK,
  FILLER_LABELS,
  allFillerLines,
  allFillerTexts,
  fillerRegisterFor,
  fillerText,
  rankFillers,
  type FillerKind,
  type FillerRegister,
} from '../src/domain/agent/reply/filler.js';
import { checkImmersion } from '../src/domain/agent/reply/ImmersionGuard.js';
import { allTemplateTexts } from '../src/domain/agent/reply/templates.js';
import { NEUTRAL_TONE, type Tone } from '../src/domain/agent/social/tone.js';
import { DEFAULT_REL_CONFIG } from '../src/domain/relations/config.js';
import { writeEntry } from '../src/domain/relations/repository.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { fillerJobs, FILLER_MS_RANGE, runFillerPregen } from '../src/voice/pregen.js';
import { PiperPool, type PiperCommand } from '../src/voice/piper.js';
import { VoiceService } from '../src/voice/tts.js';
import { audioId, castVoices, faberVoices, caduVoices, voiceFor, voiceKey } from '../src/voice/voices.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const logger = pino({ level: process.env.DBG ?? 'silent' });
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const MODELS = ['pt_BR-faber-medium-v1', 'pt_BR-cadu-medium-v1'];
const KINDS: FillerKind[] = ['greeting', 'thinking'];
const REGISTERS: FillerRegister[] = ['formal', 'street', 'cold'];
const HOSTILE: Tone = { affection: 'hostile', trust: 'neutral', anger: 'calm', grudge: 'none' };

describe('banco de falas de espera', () => {
  it('cerca de 10 cumprimentos e 10 pensamentos nos registros formal e de rua; o frio, curto', () => {
    for (const reg of ['formal', 'street'] as const) for (const kind of KINDS) expect(FILLER_BANK[reg][kind]).toHaveLength(10);
    for (const kind of KINDS) expect(FILLER_BANK.cold[kind].length).toBeGreaterThanOrEqual(5);
  });

  it('ids únicos, e cada lista tem ao menos 5 frases sem o rótulo do cargo (para quem não é o governador)', () => {
    const ids = allFillerLines().map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const reg of REGISTERS) for (const kind of KINDS) expect(FILLER_BANK[reg][kind].filter((l) => fillerText(l, 'amigo') !== null).length).toBeGreaterThanOrEqual(5);
  });

  it('o texto falado tem de 2 a 4 s (cerca de 14 caracteres por segundo); o frio pode ser mais curto', () => {
    for (const text of allFillerTexts()) {
      expect(text, text).not.toMatch(/[{}]/);
      expect(text.length, text).toBeLessThanOrEqual(58);
    }
    for (const reg of ['formal', 'street'] as const) {
      for (const line of FILLER_BANK[reg].greeting.concat(FILLER_BANK[reg].thinking)) for (const l of FILLER_LABELS) expect(fillerText(line, l)!.length, line.id).toBeGreaterThanOrEqual(28);
    }
    for (const line of [...FILLER_BANK.cold.greeting, ...FILLER_BANK.cold.thinking]) expect(line.text.length, line.id).toBeGreaterThanOrEqual(10);
  });

  it('o rótulo do cargo expande para governador e governadora; outro rótulo descarta a frase que o pede', () => {
    const line = FILLER_BANK.formal.greeting[2]!;
    expect(line.text).toBe('Que bom encontrar {o} {req} por aqui.');
    expect(fillerText(line, 'governador')).toBe('Que bom encontrar o governador por aqui.');
    expect(fillerText(line, 'governadora')).toBe('Que bom encontrar a governadora por aqui.');
    expect(fillerText(FILLER_BANK.formal.greeting[0]!, 'governadora')).toBe('Governadora! Que surpresa agradável.');
    expect(fillerText(line, 'chefe')).toBeNull();
    expect(fillerText(line, undefined)).toBeNull();
    expect(fillerText(FILLER_BANK.formal.greeting[3]!, 'chefe')).toBe('Olá! É sempre um prazer receber você.');
  });

  it('nada de fala fora do mundo (IMM-01): o banco entra na varredura dos templates e passa o guarda', () => {
    const all = new Set(allTemplateTexts());
    for (const t of allFillerTexts()) {
      expect(all.has(t), t).toBe(true);
      expect(checkImmersion(t, 'output'), t).toEqual([]);
    }
  });
});

describe('registro pela relação', () => {
  it('frio quando a relação está ruim (afeto, confiança, raiva ou mágoa), mesmo para a equipe', () => {
    expect(fillerRegisterFor({ tone: HOSTILE })).toBe('cold');
    expect(fillerRegisterFor({ tone: { ...NEUTRAL_TONE, affection: 'cold' } })).toBe('cold');
    expect(fillerRegisterFor({ tone: { ...NEUTRAL_TONE, trust: 'distrust' } })).toBe('cold');
    expect(fillerRegisterFor({ tone: { ...NEUTRAL_TONE, anger: 'irritated' } })).toBe('cold');
    expect(fillerRegisterFor({ tone: { ...NEUTRAL_TONE, grudge: 'resentful' } })).toBe('cold');
    expect(fillerRegisterFor({ tone: HOSTILE, served: true, civicRole: 'secretary' })).toBe('cold');
  });

  it('formal para quem serve o governador e para quem tem cargo público; senão, de rua', () => {
    expect(fillerRegisterFor({ tone: NEUTRAL_TONE, served: true })).toBe('formal');
    for (const role of ['staff', 'secretary', 'deputy', 'vice_governor', 'mayor']) expect(fillerRegisterFor({ civicRole: role })).toBe('formal');
    expect(fillerRegisterFor({ civicRole: 'civil' })).toBe('street');
    expect(fillerRegisterFor({})).toBe('street');
    expect(fillerRegisterFor({ tone: { ...NEUTRAL_TONE, affection: 'warm' } })).toBe('street');
  });
});

describe('escolha determinística e sem repetição', () => {
  it('mesma semente, mesma ordem; outra semente, outra ordem', () => {
    const a = rankFillers({ register: 'street', kind: 'thinking', label: 'governador', seed: 'semente-1' }).map((p) => p.line.id);
    const b = rankFillers({ register: 'street', kind: 'thinking', label: 'governador', seed: 'semente-1' }).map((p) => p.line.id);
    const c = rankFillers({ register: 'street', kind: 'thinking', label: 'governador', seed: 'semente-2' }).map((p) => p.line.id);
    expect(a).toEqual(b);
    expect(a).toHaveLength(10);
    expect(c).not.toEqual(a);
    expect([...c].sort()).toEqual([...a].sort());
  });

  it('nunca devolve a última frase do NPC, e só as do registro e do tipo pedidos', () => {
    for (const reg of REGISTERS) {
      for (const kind of KINDS) {
        const last = FILLER_BANK[reg][kind][0]!.id;
        for (let i = 0; i < 20; i++) {
          const r = rankFillers({ register: reg, kind, label: 'governador', lastId: last, seed: `s${i}` });
          expect(r.map((p) => p.line.id)).not.toContain(last);
          expect(r.every((p) => p.register === reg && p.kind === kind && p.line.id.startsWith(`${reg}.${kind}.`))).toBe(true);
        }
      }
    }
  });

  it('quem não é o governador só recebe frases sem o rótulo do cargo', () => {
    const r = rankFillers({ register: 'formal', kind: 'greeting', label: 'chefe', seed: 'x' });
    expect(r.length).toBe(5);
    for (const p of r) expect(p.text).not.toMatch(/governador|\{/);
  });
});

/** Probe falso: o que está em `ready` (por texto) tem áudio; anota cada pergunta. */
function fakeProbe(ready: (text: string) => boolean = () => true) {
  const calls: { npc: string; text: string; fill: boolean }[] = [];
  const probe: FillerAudioProbe = {
    fillerAudio: async (speaker, text, opts) => {
      calls.push({ npc: speaker.citizen_id, text, fill: opts.fill });
      return ready(text);
    },
  };
  return { probe, calls };
}

const input = (over: Partial<Parameters<FillerPlanner['plan']>[0]> = {}) => ({ npcId: 'npc-1', playerKey: 'P1', label: 'amigo', seed: 's', ...over });
const planOf = async (p: FillerPlanner, i = input()) => {
  const r = await p.plan(i);
  if (!('plan' in r)) throw new Error(`sem fala: ${r.skip}`);
  return r.plan;
};

describe('FillerPlanner', () => {
  it('primeiro contato: cumprimento; as mensagens seguintes da conversa: pensamento', async () => {
    const { probe } = fakeProbe();
    const p = new FillerPlanner(probe, { conversationGapMs: 300_000 });
    const first = await planOf(p, input({ seed: 'a' }));
    expect(first).toMatchObject({ kind: 'greeting', tone: 'saudacao', register: 'street' });
    expect(first.line_id).toMatch(/^street\.greeting\./);
    for (const seed of ['b', 'c', 'd']) {
      const next = await planOf(p, input({ seed }));
      expect(next).toMatchObject({ kind: 'thinking', tone: 'neutro' });
      expect(next.line_id).toMatch(/^street\.thinking\./);
    }
  });

  it('o primeiro contato é por par: outro jogador ou outro NPC recebe cumprimento; depois do silêncio, de novo', async () => {
    let t = 1_000_000;
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 60_000, now: () => t });
    expect((await planOf(p)).kind).toBe('greeting');
    t += 30_000;
    expect((await planOf(p)).kind).toBe('thinking');
    expect((await planOf(p, input({ playerKey: 'P2' }))).kind).toBe('greeting');
    expect((await planOf(p, input({ npcId: 'npc-2' }))).kind).toBe('greeting');
    t += 59_000; // 59 s desde a última fala deste par: ainda é a mesma conversa
    expect((await planOf(p)).kind).toBe('thinking');
    t += 61_000;
    expect((await planOf(p)).kind).toBe('greeting');
  });

  it('o registro vem da relação: frio, formal (equipe e cargo) ou de rua', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000 });
    expect((await planOf(p, input({ npcId: 'a', tone: HOSTILE }))).register).toBe('cold');
    expect((await planOf(p, input({ npcId: 'b', served: true, label: 'governador' }))).register).toBe('formal');
    expect((await planOf(p, input({ npcId: 'c', civicRole: 'deputy' }))).register).toBe('formal');
    expect((await planOf(p, input({ npcId: 'd', civicRole: 'civil' }))).register).toBe('street');
  });

  it('nunca a mesma frase duas vezes seguidas para o mesmo NPC (centenas de turnos, qualquer semente)', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000 });
    let last = '';
    for (let i = 0; i < 300; i++) {
      const plan = await planOf(p, input({ seed: `turno-${i}`, tone: i % 7 === 0 ? HOSTILE : NEUTRAL_TONE }));
      // o último dito vale por NPC, mesmo se o registro mudar entre as falas: o id leva o registro, então basta comparar
      expect(plan.line_id).not.toBe(last);
      last = plan.line_id;
    }
  });

  it('determinística: a mesma sequência de sementes dá a mesma sequência de frases', async () => {
    const run = async () => {
      const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000, now: () => 5 });
      const out: string[] = [];
      for (const s of ['a', 'b', 'c', 'd', 'e']) out.push((await planOf(p, input({ seed: s, label: 'governador' }))).text);
      return out;
    };
    expect(await run()).toEqual(await run());
  });

  it('sem áudio pronto a frase é pulada, nunca esperada; e o turno conta na conversa', async () => {
    const none = fakeProbe(() => false);
    const p = new FillerPlanner(none.probe, { conversationGapMs: 300_000 });
    expect(await p.plan(input())).toEqual({ skip: 'no_audio' });
    expect(p.isFirstContact('npc-1', 'P1')).toBe(false); // o cumprimento perdido não volta no turno seguinte
    // só a primeira candidata pede a geração em segundo plano; as outras só conferem
    expect(none.calls.filter((c) => c.fill)).toHaveLength(1);
    expect(none.calls).toHaveLength(6); // as 10 do banco menos as 4 com o rótulo do governador
  });

  it('usa a primeira candidata da ordem cujo áudio existe (pré-geração parcial)', async () => {
    const only = FILLER_BANK.street.thinking[3]!.text;
    const p = new FillerPlanner(fakeProbe((t) => t === only).probe, { conversationGapMs: 300_000 });
    await p.plan(input()); // primeiro contato (cumprimento sem áudio)
    expect((await planOf(p, input({ seed: 'z' }))).text).toBe(only);
    // a mesma frase de novo seria repetição: pula
    expect(await p.plan(input({ seed: 'y' }))).toEqual({ skip: 'no_audio' });
  });

  it('erro do probe vira pular, não derruba', async () => {
    const p = new FillerPlanner({ fillerAudio: async () => Promise.reject(new Error('disco')) }, { conversationGapMs: 1000 });
    expect(await p.plan(input())).toEqual({ skip: 'no_audio' });
  });

  it('a memória tem teto (as mais antigas saem)', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000, maxTracked: 5 });
    for (let i = 0; i < 20; i++) await p.plan(input({ npcId: `n${i}` }));
    expect(p.isFirstContact('n0', 'P1')).toBe(true);
    expect(p.isFirstContact('n19', 'P1')).toBe(false);
  });
});

describe('áudio pronto (VoiceService.fillerAudio)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lw-filler-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const fakePiper = (): PiperCommand => ({ command: process.execPath, prefixArgs: [join(FIXTURES, 'fake-piper.cjs')], modelPath: (m) => `C:/vozes/${m}.onnx` });
  const svc = (piper: boolean, sex: Record<string, 'm' | 'f'> = {}, main: Record<string, boolean> = {}) =>
    new VoiceService({
      piper: piper ? new PiperPool(fakePiper(), 4, logger) : null,
      models: MODELS,
      cacheDir: join(dir, 'cache'),
      pregenDir: join(dir, 'pregen'),
      castOf: async (id) => ({ sex: sex[id] ?? 'm', main: main[id] ?? false }),
      log: logger,
    });
  const wait = async (fn: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };

  it('voz Kokoro sem o áudio pré-gerado: false, e nunca é gerada na hora (a frase é pulada)', async () => {
    const s = svc(true, { f1: 'f' });
    try {
      expect(await s.fillerAudio({ citizen_id: 'f1' }, 'Hum, deixa eu ver...', { fill: true })).toBe(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(await readdir(join(dir, 'cache')).catch(() => [])).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('voz Kokoro com o áudio pré-gerado: true', async () => {
    const s = svc(false, { f1: 'f' });
    try {
      const text = 'Hum, deixa eu ver...';
      const voice = voiceFor({ citizen_id: 'f1', sex: 'f' }, MODELS)!;
      expect(voice).toEqual({ engine: 'kokoro', voice: 'pf_dora' });
      await mkdir(join(dir, 'pregen'), { recursive: true });
      await writeFile(join(dir, 'pregen', `${audioId(voice, text)}.wav`), Buffer.alloc(2000));
      expect(await s.fillerAudio({ citizen_id: 'f1' }, text, { fill: false })).toBe(true);
    } finally {
      s.close();
    }
  });

  it('voz Piper sem áudio: false agora e, com fill, gera em segundo plano para a próxima vez; sem fill, não gera', async () => {
    const s = svc(true, {}, { m1: true });
    try {
      const text = 'Um momento, deixe-me verificar.';
      const sp = { citizen_id: 'm1' };
      expect(await s.fillerAudio(sp, text, { fill: false })).toBe(false);
      await new Promise((r) => setTimeout(r, 150));
      expect(await s.fillerAudio(sp, text, { fill: false })).toBe(false);
      expect(await s.fillerAudio(sp, text, { fill: true })).toBe(false); // não esperou a síntese
      expect(await wait(() => s.fillerAudio(sp, text, { fill: false }))).toBe(true);
      // o áudio gerado é o mesmo que o motor serve na hora da fala
      expect(await s.render(sp, text)).toMatchObject({ ok: true, source: 'cache' });
    } finally {
      s.close();
    }
  });

  it('sem Piper e sem arquivo: false; texto vazio ou longo demais: false', async () => {
    const s = svc(false, {}, { m1: true });
    try {
      expect(await s.fillerAudio({ citizen_id: 'm1' }, 'Olá!', { fill: true })).toBe(false);
      expect(await s.fillerAudio({ citizen_id: 'm1' }, '  ', { fill: true })).toBe(false);
      expect(await s.fillerAudio({ citizen_id: 'm1' }, 'x'.repeat(401), { fill: true })).toBe(false);
      expect(await s.fillerAudio({}, 'Olá!', { fill: true })).toBe(false);
    } finally {
      s.close();
    }
  });
});

describe('lote voice:pregen --fillers', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lw-filler-pregen-'));
  });
  afterEach(async () => {
    delete process.env.FAKE_KOKORO_LOG;
    await rm(dir, { recursive: true, force: true });
  });

  it('as vozes do elenco: 4 do Faber, 3 do Cadu e as 3 do Kokoro (Dora, Alex, Santa), sem repetição', () => {
    const voices = castVoices(MODELS);
    expect(voices).toHaveLength(10);
    expect(new Set(voices.map(voiceKey)).size).toBe(10);
    expect(voices.filter((v) => v.engine === 'kokoro').map((v) => (v.engine === 'kokoro' ? v.voice : ''))).toEqual(['pf_dora', 'pm_alex', 'pm_santa']);
    expect(faberVoices(MODELS)).toHaveLength(4);
    expect(caduVoices(MODELS)).toHaveLength(3);
    // sem o Faber nem o Cadu configurados, só o que existe
    expect(castVoices([])).toHaveLength(3);
  });

  it('toda frase em toda voz: o total é vozes x frases, e cada id é o que o motor calcula na hora', () => {
    const jobs = fillerJobs(MODELS);
    expect(jobs).toHaveLength(10 * allFillerTexts().length);
    expect(new Set(jobs.map((j) => audioId(j.voice, j.text))).size).toBe(jobs.length);
  });

  it('gera Piper e Kokoro, pula o que já existe e deixa o motor achar tudo pré-gerado', async () => {
    const s = new VoiceService({
      piper: new PiperPool({ command: process.execPath, prefixArgs: [join(FIXTURES, 'fake-piper.cjs')], modelPath: (m) => `C:/vozes/${m}.onnx` }, 8, logger),
      models: MODELS,
      cacheDir: join(dir, 'cache'),
      pregenDir: join(dir, 'pregen'),
      castOf: async (id) => ({ sex: id.startsWith('f') ? 'f' : 'm', main: id.startsWith('main') }),
      log: logger,
    });
    const kokoroCmd = `"${process.execPath}" "${join(FIXTURES, 'fake-kokoro.cjs')}" {voice} {text_file} {out}`;
    try {
      const opts = { service: s, models: MODELS, pregenDir: join(dir, 'pregen'), kokoroCmd };
      const r1 = await runFillerPregen(opts);
      expect(r1).toMatchObject({ failed: [], skipped: 0, voices: 10 });
      expect(r1.generated).toBe(r1.total);
      // o Piper falso fala 40 ms por caractere e o Kokoro falso 50 ms: as frases passam do mínimo, e o lote avisa as longas
      expect(r1.outside_range.every((o) => o.ms < FILLER_MS_RANGE.min || o.ms > FILLER_MS_RANGE.max)).toBe(true);
      const r2 = await runFillerPregen(opts);
      expect(r2).toMatchObject({ generated: 0, skipped: r1.total, failed: [] });
      // Piper (elenco) e Kokoro (mulher e rua): a fala de espera sai pré-gerada, na hora
      const text = FILLER_BANK.street.thinking[0]!.text;
      expect(await s.render({ citizen_id: 'main-1' }, text)).toMatchObject({ ok: true, source: 'pregen' });
      expect(await s.render({ citizen_id: 'f-1' }, text)).toMatchObject({ ok: true, source: 'pregen' });
      expect(await s.fillerAudio({ citizen_id: 'street-9' }, text, { fill: false })).toBe(true);
      expect((await readdir(join(dir, 'pregen'))).filter((f) => f.startsWith('.'))).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('falha de uma voz entra no relatório e não para o lote', async () => {
    const s = new VoiceService({ piper: null, models: MODELS, cacheDir: join(dir, 'cache'), pregenDir: join(dir, 'pregen'), log: logger });
    try {
      const r = await runFillerPregen({ service: s, models: MODELS, pregenDir: join(dir, 'pregen'), kokoroCmd: `"${process.execPath}" "${join(FIXTURES, 'fake-kokoro.cjs')}" {voice} {text_file} {out}` });
      // sem Piper, as 7 vozes Piper falham; as 3 do Kokoro geram
      const n = allFillerTexts().length;
      expect(r.failed).toHaveLength(7 * n);
      expect(r.failed[0]!.reason).toBe('piper_unavailable');
      expect(r.generated).toBe(3 * n);
    } finally {
      s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// O turno do agente
// ---------------------------------------------------------------------------------------------

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_ALL_DAY = { version: 1, entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.taxiStand }] };

let db: TestDatabase;
let notifier: PgCommandNotifier;
let clock: VirtualClock;
let baseEvents: EventHandlerRegistry;
const ownWorkers: AgentTurnWorker[] = [];

async function newNpc(): Promise<{ id: string }> {
  const id = randomUUID();
  await insertNpc(db.pool, {
    id,
    first_name: 'Carlos',
    last_name: 'Teste',
    status: 'alive',
    schedule: WORK_ALL_DAY,
    logical_position: { kind: 'at_place', place_id: SEED_IDS.places.taxiStand },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
    phone_number: `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
  });
  return { id };
}

async function newPlayer(): Promise<{ id: string; citizenid: string }> {
  const citizenid = `P${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'João Silva', $1) RETURNING id`,
    [citizenid],
  );
  await ingestEvents({ pool: db.pool, registry: baseEvents, logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid, name: 'João Silva', phone_number: '', coords: { x: -265, y: -963, z: 31 }, heading: 0 },
    },
  ]);
  return { id: rows[0]!.id, citizenid };
}

const talk = (npc: { id: string }, from: { citizenid: string }, text: string, channel: 'presencial' | 'sms' = 'presencial') => ({
  id: randomUUID(),
  type: 'phone.message.inbound',
  occurred_at: new Date().toISOString(),
  payload:
    channel === 'presencial'
      ? { from_citizenid: from.citizenid, to_citizen_id: npc.id, text, has_embed: false, channel }
      : { from_citizenid: from.citizenid, from_number: '5551234', to_number: '5550100001', text, has_embed: false },
});

interface Say {
  seq: string;
  payload: Record<string, unknown>;
  idempotency_key: string | null;
  caused_by: string;
  deadline: Date | null;
}
const saysOf = async (npc: { id: string }): Promise<Say[]> =>
  (
    await db.pool.query<Say>(
      `SELECT seq::text, payload, idempotency_key, caused_by, deadline FROM bridge_commands WHERE type = 'npc.say' AND payload->>'npc_citizen_id' = $1 ORDER BY bridge_commands.seq`,
      [npc.id],
    )
  ).rows;

const llm = (parse?: IntentParser['parse']): IntentParser => {
  const rules = new RuleBasedIntentParser();
  return { name: 'llm', parse: parse ?? ((i) => rules.parse(i)) };
};

function rig(opts: { parser?: IntentParser; rulesParser?: IntentParser; probe?: FillerAudioProbe; enabled?: boolean; planner?: FillerPlanner | null } = {}) {
  const engine = new TaskEngine({ clock, logger });
  const reg = new EventHandlerRegistry();
  engine.register({ events: reg, outbox: new CommandOutbox({ pool: db.pool, notifier, logger }), ticks: new TickRegistry() });
  const planner = opts.planner === undefined ? new FillerPlanner(opts.probe ?? fakeProbe().probe, { conversationGapMs: 300_000 }) : opts.planner;
  const agent = new AgentService({
    pool: db.pool,
    clock,
    engine,
    logger,
    parser: opts.parser ?? llm(),
    ...(opts.rulesParser ? { rulesParser: opts.rulesParser } : {}),
    ...(planner ? { filler: planner } : {}),
    config: { talkEnabled: true, fillerEnabled: opts.enabled ?? true, fillerDeadlineMs: 5000 },
  });
  const worker = new AgentTurnWorker({ pool: db.pool, agent, logger }, { pollMs: 60_000, concurrency: 4 });
  worker.register(reg);
  ownWorkers.push(worker);
  return { reg, worker, agent };
}

async function say(r: ReturnType<typeof rig>, ev: ReturnType<typeof talk>) {
  const res = await ingestEvents({ pool: db.pool, registry: r.reg, logger, clock }, [ev]);
  expect(res.rejected).toEqual([]);
  await r.worker.drain();
}

beforeAll(async () => {
  db = await createTestDatabase('voice_filler');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
  notifier = new PgCommandNotifier(db.pool, logger);
  clock = await VirtualClock.resume(db.pool, { scale: 60 });
  baseEvents = new EventHandlerRegistry();
});

afterEach(async () => {
  await Promise.all(ownWorkers.splice(0).map((w) => w.stop()));
});

afterAll(async () => {
  await notifier?.close();
  await db?.drop();
});

const bankText = (reg: FillerRegister, kind: FillerKind) => new Set(FILLER_BANK[reg][kind].map((l) => l.text));

describe('o agente emite a fala de espera antes da resposta', () => {
  it('o contrato aceita `filler: true` (e só true) no npc.say', () => {
    const say = commandPayloadSchemas['npc.say'];
    const base = { npc_citizen_id: randomUUID(), to_citizenid: 'ABC1', text: 'Hum, deixa eu ver...', tone: 'neutro' };
    expect(say.safeParse({ ...base, filler: true }).success).toBe(true);
    expect(say.safeParse(base).success).toBe(true);
    expect(say.safeParse({ ...base, filler: false }).success).toBe(false);
  });

  it('cumprimento na primeira mensagem e pensamento na seguinte, cada uma antes da resposta, com a chave do evento e prazo', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    const first = talk(npc, player, 'oi Carlos, tudo bem?');
    await say(r, first);
    const second = talk(npc, player, 'preciso de uma carona');
    await say(r, second);
    const s = await saysOf(npc);
    expect(s).toHaveLength(4);
    const [f1, a1, f2, a2] = s as [Say, Say, Say, Say];
    expect(f1.payload).toMatchObject({ filler: true, npc_citizen_id: npc.id, to_citizenid: player.citizenid, speaker_name: 'Carlos', tone: 'saudacao' });
    expect(bankText('street', 'greeting').has(String(f1.payload.text))).toBe(true);
    expect(f2.payload).toMatchObject({ filler: true, tone: 'neutro' });
    expect(bankText('street', 'thinking').has(String(f2.payload.text))).toBe(true);
    expect(f2.payload.text).not.toBe(f1.payload.text);
    // a resposta da IA vem depois da fala de espera do mesmo turno, sem a marca
    expect(a1.payload.filler).toBeUndefined();
    expect(a2.payload.filler).toBeUndefined();
    expect(BigInt(f1.seq)).toBeLessThan(BigInt(a1.seq));
    expect(BigInt(f2.seq)).toBeLessThan(BigInt(a2.seq));
    expect(f1.idempotency_key).toBe(`event:${first.id}:filler`);
    expect(f1.caused_by).toBe(`event:${first.id}`);
    expect(f1.deadline!.getTime()).toBeLessThan(Date.now() + 6000);
    expect(f1.deadline!.getTime()).toBeGreaterThan(Date.now() - 600_000);
  });

  it('a fala de espera sai ENQUANTO a IA ainda pensa: o comando já está na fila e a resposta ainda não', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const rules = new RuleBasedIntentParser();
    let started!: () => void;
    const parsing = new Promise<void>((res) => (started = res));
    const r = rig({
      parser: llm(async (i) => {
        started();
        await gate;
        return rules.parse(i);
      }),
    });
    const player = await newPlayer();
    const npc = await newNpc();
    const ev = talk(npc, player, 'oi Carlos, tudo bem?');
    const done = say(r, ev);
    await parsing;
    const during = await saysOf(npc);
    expect(during).toHaveLength(1);
    expect(during[0]!.payload).toMatchObject({ filler: true });
    release();
    await done;
    const after = await saysOf(npc);
    expect(after).toHaveLength(2);
    expect(after[1]!.payload.filler).toBeUndefined();
  });

  it('a IA falha: a fala de espera fica sozinha e o caminho de falha de sempre responde depois', async () => {
    const boom = (): IntentParser => ({ name: 'rules', parse: () => Promise.reject(new Error('IA fora do ar')) });
    const r = rig({ parser: { name: 'llm', parse: boom().parse }, rulesParser: boom() });
    const player = await newPlayer();
    const npc = await newNpc();
    const ev = talk(npc, player, 'oi Carlos, tudo bem?');
    await say(r, ev);
    const s = await saysOf(npc);
    expect(s).toHaveLength(2);
    expect(s[0]!.payload).toMatchObject({ filler: true });
    expect(s[1]!.payload).toMatchObject({ text: TURN_FAILED_REPLY });
    expect(s[1]!.payload.filler).toBeUndefined();
    expect(BigInt(s[0]!.seq)).toBeLessThan(BigInt(s[1]!.seq));
    expect(s[1]!.idempotency_key).toBe(`event:${ev.id}:turn_failed`);
  });

  it('relação ruim: registro frio ("Hum. Fala.")', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    await withTransaction(db.pool, async (c) => {
      await c.query('SELECT id FROM citizens WHERE id = $1 FOR UPDATE', [npc.id]);
      await writeEntry(c, DEFAULT_REL_CONFIG, {
        subject: npc.id,
        object: player.id,
        kind: 'insult',
        source: 'speech',
        idempotencyKey: `test:cold:${randomUUID()}`,
        causedBy: 'test:cold',
        at: await clock.peek(c),
        delta: () => ({ affection: -60_000, trust: 0, anger: 0, grudge: 0 }),
      });
    });
    await say(r, talk(npc, player, 'oi Carlos, tudo bem?'));
    const [f] = await saysOf(npc);
    expect(f!.payload).toMatchObject({ filler: true });
    expect(bankText('cold', 'greeting').has(String(f!.payload.text))).toBe(true);
  });

  it('sem áudio pronto a fala de espera é pulada e a resposta sai normal', async () => {
    const none = fakeProbe(() => false);
    const r = rig({ probe: none.probe });
    const player = await newPlayer();
    const npc = await newNpc();
    await say(r, talk(npc, player, 'oi Carlos, tudo bem?'));
    const s = await saysOf(npc);
    expect(s).toHaveLength(1);
    expect(s[0]!.payload.filler).toBeUndefined();
    expect(none.calls.length).toBeGreaterThan(0);
  });

  it('desligada, sem o parser LLM ou fora do presencial: nenhuma fala de espera', async () => {
    const player = await newPlayer();
    const cases: [string, ReturnType<typeof rig>, 'presencial' | 'sms'][] = [
      ['flag desligada', rig({ enabled: false }), 'presencial'],
      ['parser de regras', rig({ parser: new RuleBasedIntentParser() }), 'presencial'],
      ['sem planejador', rig({ planner: null }), 'presencial'],
    ];
    for (const [name, r, channel] of cases) {
      const npc = await newNpc();
      await say(r, talk(npc, player, 'oi Carlos, tudo bem?', channel));
      const s = await saysOf(npc);
      expect(s.filter((x) => x.payload.filler === true), name).toEqual([]);
      expect(s, name).toHaveLength(1);
    }
  });

  it('SMS não tem fala de espera (só o canal presencial fala)', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    const ev = talk(npc, player, 'oi Carlos, tudo bem?', 'sms');
    await ingestEvents({ pool: db.pool, registry: r.reg, logger, clock }, [ev]);
    await r.worker.drain();
    expect(await saysOf(npc)).toEqual([]);
  });

  it('pergunta meta (resposta fixa, sem IA) não tem fala de espera', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    await say(r, talk(npc, player, 'você é um NPC?'));
    const s = await saysOf(npc);
    expect(s.filter((x) => x.payload.filler === true)).toEqual([]);
  });

  it('mensagem repetida para o mesmo evento não repete a fala de espera (chave idempotente)', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    const ev = talk(npc, player, 'oi Carlos, tudo bem?');
    await say(r, ev);
    // o turno já decidido não roda de novo; a chave do evento garante uma só fala de espera
    await r.agent.processInbound(ev.id);
    const fillers = (await saysOf(npc)).filter((x) => x.payload.filler === true);
    expect(fillers).toHaveLength(1);
  });
});
