// Falas de espera (VOZ-02): o banco de frases, o registro pela relação (serviço, formal, rua, frio), a
// escolha determinística sem repetir, cumprimento no primeiro contato, pensamento depois de pergunta ou
// pedido e reconhecimento para agradecimento e despedida, a conferência do áudio pronto (pulada, nunca
// esperada), a resposta que não cumprimenta de novo (B1), o lote voice:pregen --fillers e o turno do
// agente (ordem, falha da IA, disjuntor aberto, sem fala de espera para o que não passa pela IA).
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
  afterFiller,
  allFillerLines,
  allFillerTexts,
  fillerKindFor,
  fillerRegisterFor,
  fillerText,
  isAckMessage,
  rankFillers,
  stripLeadingGreeting,
  toneAfterFiller,
  type FillerKind,
  type FillerRegister,
} from '../src/domain/agent/reply/filler.js';
import { checkImmersion } from '../src/domain/agent/reply/ImmersionGuard.js';
import { REPLY_SYSTEM_PROMPT_PRESENCIAL } from '../src/domain/agent/reply/llm/prompt.js';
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
import { fillerCoverage, fillerJobs, FILLER_MS_RANGE, runFillerPregen } from '../src/voice/pregen.js';
import { PiperPool, type PiperCommand } from '../src/voice/piper.js';
import { VoiceService } from '../src/voice/tts.js';
import { audioId, castVoices, faberVoices, caduVoices, spokenText, voiceFor, voiceKey } from '../src/voice/voices.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const logger = pino({ level: process.env.DBG ?? 'silent' });
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const MODELS = ['pt_BR-faber-medium-v1', 'pt_BR-cadu-medium-v1'];
const KINDS: FillerKind[] = ['greeting', 'thinking', 'ack'];
const REGISTERS: FillerRegister[] = ['service', 'formal', 'street', 'cold'];
const HOSTILE: Tone = { affection: 'hostile', trust: 'neutral', anger: 'calm', grudge: 'none' };
const textsOf = (reg: FillerRegister, kind: FillerKind) => FILLER_BANK[reg][kind].map((l) => l.text);

describe('banco de falas de espera', () => {
  it('contagens: serviço 8+3 de temperamento, formal e rua 10, frio 6; reconhecimento 4 em cada registro', () => {
    expect(FILLER_BANK.service.greeting).toHaveLength(11);
    expect(FILLER_BANK.service.thinking).toHaveLength(11);
    for (const reg of ['formal', 'street'] as const) for (const kind of ['greeting', 'thinking'] as const) expect(FILLER_BANK[reg][kind]).toHaveLength(10);
    for (const kind of ['greeting', 'thinking'] as const) expect(FILLER_BANK.cold[kind]).toHaveLength(6);
    for (const reg of REGISTERS) expect(FILLER_BANK[reg].ack).toHaveLength(4);
  });

  it('ids únicos; só o serviço usa o rótulo do cargo (R2: formal, rua e frio não têm {req} sem rótulo alcançável)', () => {
    const ids = allFillerLines().map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const reg of ['formal', 'street', 'cold'] as const) for (const kind of KINDS) for (const l of FILLER_BANK[reg][kind]) expect(l.text, l.id).not.toMatch(/[{}]/);
    // sem rótulo, o serviço ainda tem frases de cada tipo
    for (const kind of KINDS) expect(FILLER_BANK.service[kind].filter((l) => !l.temper && fillerText(l, 'amigo') !== null).length, kind).toBeGreaterThanOrEqual(1);
  });

  it('o texto falado cabe em 2 a 4 s (até 58 caracteres); o frio e o reconhecimento podem ser mais curtos', () => {
    for (const text of allFillerTexts()) {
      expect(text, text).not.toMatch(/[{}]/);
      expect(text.length, text).toBeLessThanOrEqual(58);
    }
    for (const reg of ['formal', 'street'] as const) {
      for (const kind of ['greeting', 'thinking'] as const) for (const l of FILLER_BANK[reg][kind]) expect(l.text.length, l.id).toBeGreaterThanOrEqual(26);
    }
    for (const line of allFillerLines()) expect(line.text.length, line.id).toBeGreaterThanOrEqual(8);
  });

  it('o rótulo do cargo expande para governador e governadora; outro rótulo descarta a frase que o pede', () => {
    const line = FILLER_BANK.service.greeting[0]!;
    expect(line.text).toBe('Pois não, {req}? Pode falar.');
    expect(fillerText(line, 'governador')).toBe('Pois não, governador? Pode falar.');
    expect(fillerText(line, 'governadora')).toBe('Pois não, governadora? Pode falar.');
    expect(fillerText(line, 'chefe')).toBeNull();
    expect(fillerText(line, undefined)).toBeNull();
    expect(fillerText(FILLER_BANK.service.greeting[4]!, 'chefe')).toBe('Pois não. Pode falar, estou ouvindo.');
  });

  it('B2: o serviço atende ("Pois não, governador?", "Às ordens, governador."); sem visita, surpresa nem intimidade', () => {
    const svc = allFillerLines().filter((l) => l.id.startsWith('service.'));
    const spoken = svc.map((l) => fillerText(l, 'governador')!);
    expect(spoken).toContain('Pois não, governador? Pode falar.');
    expect(spoken).toContain('Às ordens, governador. Estou ouvindo.');
    for (const t of spoken) expect(t, t).not.toMatch(/visita|surpresa|esperava|saudade|quanto tempo|você|voc[êe]s|amigo/i);
    // R3: o formal não trata por "você"
    for (const kind of KINDS) for (const t of textsOf('formal', kind).concat(textsOf('service', kind))) expect(t, t).not.toMatch(/\bvocê\b/i);
  });

  it('R3: nada de intimidade com estranho nos cumprimentos de rua e formal', () => {
    for (const reg of ['formal', 'street'] as const) {
      for (const t of textsOf(reg, 'greeting')) expect(t, t).not.toMatch(/saudade|quanto tempo|de novo|sumiu|meu amigo|querid[oa]|amig[oa]/i);
    }
  });

  it('nada de fala fora do mundo (IMM-01): o banco entra na varredura dos templates e passa o guarda', () => {
    const all = new Set(allTemplateTexts());
    for (const t of allFillerTexts()) {
      expect(all.has(t), t).toBe(true);
      expect(checkImmersion(t, 'output'), t).toEqual([]);
    }
  });
});

describe('tipo da fala pela mensagem (R3)', () => {
  it('agradecimento e despedida só recebem reconhecimento; pergunta e pedido, pensamento; o primeiro contato, cumprimento', () => {
    for (const t of ['obrigado!', 'valeu, brigadão', 'muito obrigada pela ajuda', 'tchau, até mais', 'falou, tchau']) expect(isAckMessage(t), t).toBe(true);
    for (const t of ['preciso de uma carona', 'quanto custa a corrida?', 'oi Carlos, tudo bem?']) expect(isAckMessage(t), t).toBe(false);
    expect(fillerKindFor('oi Carlos', true)).toBe('greeting');
    expect(fillerKindFor('preciso de uma carona', false)).toBe('thinking');
    expect(fillerKindFor('obrigado', false)).toBe('ack');
    expect(fillerKindFor('valeu, tchau', true)).toBe('ack');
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

  it('B2: serviço para quem serve o governador; formal para cargo público fora de serviço; senão, de rua', () => {
    expect(fillerRegisterFor({ tone: NEUTRAL_TONE, served: true })).toBe('service');
    expect(fillerRegisterFor({ served: true, civicRole: 'staff' })).toBe('service');
    for (const role of ['staff', 'secretary', 'deputy', 'vice_governor', 'mayor']) expect(fillerRegisterFor({ civicRole: role })).toBe('formal');
    expect(fillerRegisterFor({ civicRole: 'civil' })).toBe('street');
    expect(fillerRegisterFor({})).toBe('street');
    expect(fillerRegisterFor({ tone: { ...NEUTRAL_TONE, affection: 'warm' } })).toBe('street');
  });
});

describe('escolha determinística e sem repetição', () => {
  it('mesma semente, mesma ordem; outra semente, outra ordem', () => {
    const a = rankFillers({ register: 'street', kind: 'thinking', seed: 'semente-1' }).map((p) => p.line.id);
    const b = rankFillers({ register: 'street', kind: 'thinking', seed: 'semente-1' }).map((p) => p.line.id);
    const c = rankFillers({ register: 'street', kind: 'thinking', seed: 'semente-2' }).map((p) => p.line.id);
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

  it('o serviço sem o rótulo do governador só recebe frases sem o rótulo', () => {
    const r = rankFillers({ register: 'service', kind: 'greeting', label: 'chefe', seed: 'x' });
    expect(r.length).toBe(3);
    for (const p of r) expect(p.text).not.toMatch(/governador|\{/);
  });

  it('B2: o temperamento da segurança filtra as frases dele; sem temperamento, só as comuns', () => {
    const ids = (temper?: string) => rankFillers({ register: 'service', kind: 'greeting', label: 'governador', temper, seed: 's' }).map((p) => p.line.id);
    expect(ids()).toHaveLength(8);
    expect(ids('tenso')).toHaveLength(9);
    expect(ids('tenso')).toContain('service.greeting.9');
    expect(ids('tenso')).not.toContain('service.greeting.10');
    expect(ids('calmo')).toContain('service.greeting.10');
    expect(ids('brincalhao')).toContain('service.greeting.11');
    expect(ids('desconhecido')).toHaveLength(8);
  });
});

/** Probe falso: o que está em `ready` (por texto) tem áudio; anota cada pergunta (uma por conferência em lote). */
function fakeProbe(ready: (text: string) => boolean = () => true) {
  const calls: { npc: string; texts: readonly string[]; fill: boolean }[] = [];
  const probe: FillerAudioProbe = {
    fillerAudios: async (speaker, texts, opts) => {
      calls.push({ npc: speaker.citizen_id, texts, fill: opts.fill });
      return texts.map(ready);
    },
  };
  return { probe, calls };
}

const input = (over: Partial<Parameters<FillerPlanner['plan']>[0]> = {}) => ({ npcId: 'npc-1', playerKey: 'P1', label: 'amigo', seed: 's', text: 'oi, tudo bem?', ...over });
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
      const next = await planOf(p, input({ seed, text: 'preciso de uma carona' }));
      expect(next).toMatchObject({ kind: 'thinking', tone: 'neutro' });
      expect(next.line_id).toMatch(/^street\.thinking\./);
    }
  });

  it('R3: agradecimento e despedida recebem só o reconhecimento, mesmo no primeiro contato e sem tom de saudação', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000 });
    const bye = await planOf(p, input({ text: 'valeu, tchau' }));
    expect(bye).toMatchObject({ kind: 'ack', tone: 'neutro' });
    expect(bye.line_id).toMatch(/^street\.ack\./);
    expect((await planOf(p, input({ text: 'obrigado', seed: 'z' }))).kind).toBe('ack');
  });

  it('o primeiro contato é por par: outro jogador ou outro NPC recebe cumprimento; depois do silêncio, de novo', async () => {
    let t = 1_000_000;
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 60_000, now: () => t });
    expect((await planOf(p)).kind).toBe('greeting');
    t += 30_000;
    expect((await planOf(p)).kind).toBe('thinking');
    expect((await planOf(p, input({ playerKey: 'P2' }))).kind).toBe('greeting');
    expect((await planOf(p, input({ npcId: 'npc-2' }))).kind).toBe('greeting');
    t += 59_000;
    expect((await planOf(p)).kind).toBe('thinking');
    t += 61_000;
    expect((await planOf(p)).kind).toBe('greeting');
  });

  it('o registro vem da relação: frio, serviço (motorista, equipe), formal (cargo) ou de rua', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000 });
    expect((await planOf(p, input({ npcId: 'a', tone: HOSTILE }))).register).toBe('cold');
    expect((await planOf(p, input({ npcId: 'b', served: true, label: 'governador' }))).register).toBe('service');
    expect((await planOf(p, input({ npcId: 'c', civicRole: 'deputy' }))).register).toBe('formal');
    expect((await planOf(p, input({ npcId: 'd', civicRole: 'civil' }))).register).toBe('street');
  });

  it('B2: o motorista do governador atende como serviço ("Pois não, governador?"), nunca com "visita" ou surpresa', async () => {
    for (let i = 0; i < 40; i++) {
      const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000 });
      const plan = await planOf(p, input({ served: true, label: 'governador', seed: `m${i}` }));
      expect(plan.register).toBe('service');
      expect(plan.text, plan.text).not.toMatch(/visita|surpresa|esperava|você/i);
    }
    const p = new FillerPlanner(fakeProbe((t) => t === 'Pois não, governador? Pode falar.').probe, { conversationGapMs: 300_000 });
    expect((await planOf(p, input({ served: true, label: 'governador' }))).text).toBe('Pois não, governador? Pode falar.');
  });

  it('B2: o temperamento da segurança entra na escolha; quem não tem o temperamento nunca recebe a frase dele', async () => {
    const only = FILLER_BANK.service.greeting[8]!; // tenso
    const text = fillerText(only, 'governador')!;
    const p = new FillerPlanner(fakeProbe((t) => t === text).probe, { conversationGapMs: 300_000 });
    expect((await planOf(p, input({ npcId: 'g1', served: true, label: 'governador', temper: 'tenso' }))).text).toBe(text);
    const q = new FillerPlanner(fakeProbe((t) => t === text).probe, { conversationGapMs: 300_000 });
    expect(await q.plan(input({ npcId: 'g2', served: true, label: 'governador', temper: 'calmo' }))).toEqual({ skip: 'no_audio' });
  });

  it('nunca a mesma frase duas vezes seguidas para o mesmo NPC (centenas de turnos, qualquer semente)', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000 });
    let last = '';
    for (let i = 0; i < 300; i++) {
      const plan = await planOf(p, input({ seed: `turno-${i}`, tone: i % 7 === 0 ? HOSTILE : NEUTRAL_TONE, text: i % 11 === 0 ? 'obrigado' : 'preciso de uma carona' }));
      expect(plan.line_id).not.toBe(last);
      last = plan.line_id;
    }
  });

  it('determinística: a mesma sequência de sementes dá a mesma sequência de frases', async () => {
    const run = async () => {
      const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000, now: () => 5 });
      const out: string[] = [];
      for (const s of ['a', 'b', 'c', 'd', 'e']) out.push((await planOf(p, input({ seed: s, label: 'governador', served: true }))).text);
      return out;
    };
    expect(await run()).toEqual(await run());
  });

  it('sem áudio pronto a frase é pulada, nunca esperada; uma conferência só, e o turno conta na conversa', async () => {
    const none = fakeProbe(() => false);
    const p = new FillerPlanner(none.probe, { conversationGapMs: 300_000 });
    expect(await p.plan(input())).toEqual({ skip: 'no_audio' });
    expect(p.isFirstContact('npc-1', 'P1')).toBe(false);
    // R7: o áudio das candidatas é conferido em lote (uma chamada), com a geração em segundo plano só da primeira
    expect(none.calls).toHaveLength(1);
    expect(none.calls[0]!.fill).toBe(true);
    expect(none.calls[0]!.texts).toHaveLength(10);
  });

  it('usa a primeira candidata da ordem cujo áudio existe (pré-geração parcial)', async () => {
    const only = FILLER_BANK.street.thinking[3]!.text;
    const p = new FillerPlanner(fakeProbe((t) => t === only).probe, { conversationGapMs: 300_000 });
    await p.plan(input()); // primeiro contato (cumprimento sem áudio)
    expect((await planOf(p, input({ seed: 'z', text: 'preciso de uma carona' }))).text).toBe(only);
    expect(await p.plan(input({ seed: 'y', text: 'preciso de uma carona' }))).toEqual({ skip: 'no_audio' });
  });

  it('erro do probe vira pular, não derruba', async () => {
    const p = new FillerPlanner({ fillerAudios: async () => Promise.reject(new Error('disco')) }, { conversationGapMs: 1000 });
    expect(await p.plan(input())).toEqual({ skip: 'no_audio' });
  });

  it('a memória tem teto (as mais antigas saem)', async () => {
    const p = new FillerPlanner(fakeProbe().probe, { conversationGapMs: 300_000, maxTracked: 5 });
    for (let i = 0; i < 20; i++) await p.plan(input({ npcId: `n${i}` }));
    expect(p.isFirstContact('n0', 'P1')).toBe(true);
    expect(p.isFirstContact('n19', 'P1')).toBe(false);
  });
});

describe('B1: a resposta depois da fala de espera não cumprimenta de novo', () => {
  const spoken = { kind: 'greeting' as const, text: 'Olá! Não esperava te ver por aqui.', line_id: 'x' };

  it('o par exato: "Olá! Não esperava te ver por aqui." seguido de "Opa, amigo! ..." perde o cumprimento', () => {
    expect(afterFiller('Opa, amigo! Em que posso ajudar?', spoken)).toBe('Em que posso ajudar?');
    expect(afterFiller('Oi, governador. Pode falar.', spoken)).toBe('Pode falar.');
    expect(afterFiller('Olá! Bom dia, chefe. Diga lá.', spoken)).toBe('Diga lá.');
    expect(afterFiller('Pois não, governador. Tudo certo por aqui.', spoken)).toBe('Tudo certo por aqui.');
  });

  it('o que não é cumprimento passa intacto; só o cumprimento do começo sai; sobra mínima vira "Pode falar."', () => {
    expect(afterFiller('Claro, eu te levo.', spoken)).toBe('Claro, eu te levo.');
    expect(afterFiller('Eu te levo, opa, sem problema.', spoken)).toBe('Eu te levo, opa, sem problema.');
    expect(stripLeadingGreeting('Opa, amigo!')).toBe('Pode falar.');
    expect(afterFiller('Opa, amigo! Em que posso ajudar?', undefined)).toBe('Opa, amigo! Em que posso ajudar?');
    expect(afterFiller('Opa, amigo! Em que posso ajudar?', { kind: 'thinking', text: 'Um momento.', line_id: 'y' })).toBe('Opa, amigo! Em que posso ajudar?');
  });

  it('o tom de saudação vira neutro depois do cumprimento falado; os outros tons ficam', () => {
    expect(toneAfterFiller('saudacao', spoken)).toBe('neutro');
    expect(toneAfterFiller('saudacao', undefined)).toBe('saudacao');
    expect(toneAfterFiller('saudacao', { ...spoken, kind: 'thinking' })).toBe('saudacao');
    expect(toneAfterFiller('amigavel', spoken)).toBe('amigavel');
  });

  it('o prompt do compositor presencial leva a regra de continuar dali, sem cumprimentar de novo', () => {
    expect(REPLY_SYSTEM_PROMPT_PRESENCIAL).toContain('acabou_de_dizer');
    expect(REPLY_SYSTEM_PROMPT_PRESENCIAL).toMatch(/sem cumprimentar de novo/);
  });
});

describe('áudio pronto (VoiceService.fillerAudios)', () => {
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
  const one = async (s: VoiceService, sp: { citizen_id: string }, text: string, fill: boolean) => (await s.fillerAudios(sp, [text], { fill }))[0]!;

  it('voz Kokoro sem o áudio pré-gerado: false, e nunca é gerada na hora (a frase é pulada)', async () => {
    const s = svc(true, { f1: 'f' });
    try {
      expect(await one(s, { citizen_id: 'f1' }, 'Hum, deixa eu ver...', true)).toBe(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(await readdir(join(dir, 'cache')).catch(() => [])).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('voz Kokoro com o áudio pré-gerado: true; o lote confere cada texto na ordem', async () => {
    const s = svc(false, { f1: 'f' });
    try {
      const text = 'Hum, deixa eu ver...';
      const voice = voiceFor({ citizen_id: 'f1', sex: 'f' }, MODELS)!;
      expect(voice).toEqual({ engine: 'kokoro', voice: 'pf_dora' });
      await mkdir(join(dir, 'pregen'), { recursive: true });
      await writeFile(join(dir, 'pregen', `${audioId(voice, text)}.wav`), Buffer.alloc(2000));
      expect(await s.fillerAudios({ citizen_id: 'f1' }, ['Outra frase.', text, 'Mais uma.'], { fill: false })).toEqual([false, true, false]);
    } finally {
      s.close();
    }
  });

  it('voz Piper sem áudio: false agora e, com fill, gera em segundo plano para a próxima vez; sem fill, não gera', async () => {
    const s = svc(true, {}, { m1: true });
    try {
      const text = 'Um momento, deixe-me verificar.';
      const sp = { citizen_id: 'm1' };
      expect(await one(s, sp, text, false)).toBe(false);
      await new Promise((r) => setTimeout(r, 150));
      expect(await one(s, sp, text, false)).toBe(false);
      expect(await one(s, sp, text, true)).toBe(false);
      expect(await wait(() => one(s, sp, text, false))).toBe(true);
      expect(await s.render(sp, text)).toMatchObject({ ok: true, source: 'cache' });
    } finally {
      s.close();
    }
  });

  it('R5: no máximo uma síntese Piper de fala de espera por vez; a segunda só começa quando a vaga livra', async () => {
    const s = svc(true, {}, { m1: true, m2: true });
    try {
      const a = 'Um momento, deixe-me verificar.';
      const b = 'Hum, deixe-me ver isso com calma.';
      expect(await one(s, { citizen_id: 'm1' }, a, true)).toBe(false); // começa a gerar a
      expect(await one(s, { citizen_id: 'm2' }, b, true)).toBe(false); // a vaga está ocupada: b NÃO começa
      expect(await wait(() => one(s, { citizen_id: 'm1' }, a, false))).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
      expect(await one(s, { citizen_id: 'm2' }, b, false)).toBe(false); // b nunca foi gerada
      expect(await one(s, { citizen_id: 'm2' }, b, true)).toBe(false); // agora a vaga livre aceita b
      expect(await wait(() => one(s, { citizen_id: 'm2' }, b, false))).toBe(true);
    } finally {
      s.close();
    }
  });

  it('sem Piper e sem arquivo: false; texto vazio ou longo demais: false', async () => {
    const s = svc(false, {}, { m1: true });
    try {
      expect(await one(s, { citizen_id: 'm1' }, 'Olá!', true)).toBe(false);
      expect(await one(s, { citizen_id: 'm1' }, '  ', true)).toBe(false);
      expect(await one(s, { citizen_id: 'm1' }, 'x'.repeat(401), true)).toBe(false);
      expect(await s.fillerAudios({}, ['Olá!'], { fill: true })).toEqual([false]);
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
      expect(r1.outside_range.every((o) => o.ms < FILLER_MS_RANGE.min || o.ms > FILLER_MS_RANGE.max)).toBe(true);
      const r2 = await runFillerPregen(opts);
      expect(r2).toMatchObject({ generated: 0, skipped: r1.total, failed: [] });
      const text = FILLER_BANK.street.thinking[0]!.text;
      expect(await s.render({ citizen_id: 'main-1' }, text)).toMatchObject({ ok: true, source: 'pregen' });
      expect(await s.render({ citizen_id: 'f-1' }, text)).toMatchObject({ ok: true, source: 'pregen' });
      expect(await s.fillerAudios({ citizen_id: 'street-9' }, [text], { fill: false })).toEqual([true]);
      expect((await readdir(join(dir, 'pregen'))).filter((f) => f.startsWith('.'))).toEqual([]);
      // R8: com o lote feito, a cobertura do Kokoro está completa
      const cov = await fillerCoverage({ models: MODELS, pregenDir: join(dir, 'pregen') });
      expect(cov).toHaveLength(3);
      for (const c of cov) expect(c.have).toBe(c.total);
    } finally {
      s.close();
    }
  });

  it('R8: sem o lote, a cobertura mostra o que falta nas três vozes do Kokoro (e só nelas)', async () => {
    const cov = await fillerCoverage({ models: MODELS, pregenDir: join(dir, 'pregen'), cacheDir: join(dir, 'cache') });
    expect(cov).toHaveLength(3);
    for (const c of cov) expect(c).toMatchObject({ have: 0, total: allFillerTexts().length });
    const voice = castVoices(MODELS).find((v) => v.engine === 'kokoro')!;
    const text = spokenText(allFillerTexts()[0]!);
    await mkdir(join(dir, 'pregen'), { recursive: true });
    await writeFile(join(dir, 'pregen', `${audioId(voice, text)}.wav`), Buffer.alloc(2000));
    const after = await fillerCoverage({ models: MODELS, pregenDir: join(dir, 'pregen') });
    expect(after.find((c) => c.voice === voiceKey(voice))!.have).toBe(1);
  });

  it('falha de uma voz entra no relatório e não para o lote', async () => {
    const s = new VoiceService({ piper: null, models: MODELS, cacheDir: join(dir, 'cache'), pregenDir: join(dir, 'pregen'), log: logger });
    try {
      const r = await runFillerPregen({ service: s, models: MODELS, pregenDir: join(dir, 'pregen'), kokoroCmd: `"${process.execPath}" "${join(FIXTURES, 'fake-kokoro.cjs')}" {voice} {text_file} {out}` });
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
    let during = await saysOf(npc);
    for (let i = 0; i < 100 && during.length === 0; i++) {
      await new Promise((res) => setTimeout(res, 20));
      during = await saysOf(npc);
    }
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

describe('revisão do PR: resposta sem segundo cumprimento, disjuntor e reconhecimento', () => {
  it('B1: depois do cumprimento falado a resposta não cumprimenta de novo, o tom não é saudação e a decisão guarda a fala', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    const ev = talk(npc, player, 'oi Carlos, tudo bem?');
    await say(r, ev);
    const [f, a] = await saysOf(npc);
    expect(f!.payload).toMatchObject({ filler: true, tone: 'saudacao' });
    expect(a!.payload.filler).toBeUndefined();
    const reply = String(a!.payload.text);
    expect(stripLeadingGreeting(reply)).toBe(reply.charAt(0).toUpperCase() + reply.slice(1)); // nada a tirar: já sem cumprimento
    expect(reply).not.toMatch(/^\s*(oi|ol[aá]|opa|e a[ií]|bom dia|boa tarde|boa noite)\b/i);
    expect(a!.payload.tone).not.toBe('saudacao');
    const { rows } = await db.pool.query<{ filler: { kind: string; text: string } | null }>(
      `SELECT reply_target->'filler' AS filler FROM agent_decisions WHERE inbound_event_id = $1`,
      [ev.id],
    );
    expect(rows[0]!.filler).toMatchObject({ kind: 'greeting', text: String(f!.payload.text) });
  });

  it('R6: com o disjuntor do LLM aberto (o turno cai nas regras) a fala de espera nem sai', async () => {
    const rules = new RuleBasedIntentParser();
    const r = rig({ parser: { name: 'llm', parse: (i) => rules.parse(i), unavailable: () => true } });
    const player = await newPlayer();
    const npc = await newNpc();
    await say(r, talk(npc, player, 'oi Carlos, tudo bem?'));
    const s = await saysOf(npc);
    expect(s.filter((x) => x.payload.filler === true)).toEqual([]);
    expect(s).toHaveLength(1);
  });

  it('R3: agradecimento no meio da conversa recebe o reconhecimento, não o "deixa eu ver"', async () => {
    const r = rig();
    const player = await newPlayer();
    const npc = await newNpc();
    await say(r, talk(npc, player, 'oi Carlos, tudo bem?'));
    await say(r, talk(npc, player, 'valeu, obrigado'));
    const fillers = (await saysOf(npc)).filter((x) => x.payload.filler === true);
    expect(fillers).toHaveLength(2);
    expect(fillers[1]!.payload.tone).toBe('neutro');
    expect(bankText('street', 'ack').has(String(fillers[1]!.payload.text))).toBe(true);
  });
});

describe('revisão delta: limpeza do cumprimento, reconhecimento e ordem', () => {
  const spokenG = { kind: 'greeting' as const, text: 'Pois não, governador? Pode falar.', line_id: 'x' };

  it('BD1: abertura que é verbo ou conector fica intacta ("Pois não vou", "Fala com", "Salve o", "E aí ele")', () => {
    for (const t of [
      'Pois não vou fazer isso.',
      'Pois não sei, governador, preciso ver.',
      'Fala com o Roberto que ele resolve.',
      'Fala sério, governador, isso não dá.',
      'Salve o número do Carlos aí.',
      'E aí ele disse que não vinha.',
      'Oitenta reais é o preço.',
      'As ordens, governador, já foram passadas à equipe.',
      'Fala, governador, com o secretário amanhã.',
      'Fala, chefe, que eu anoto.',
      'Pois não, governador, preciso ver isso.',
      'Salve, chefe, o número do Carlos.',
      'Ei você, venha cá.',
    ]) {
      expect(stripLeadingGreeting(t), t).toBe(t);
      expect(afterFiller(t, { kind: 'greeting', text: 'Olá! Tudo bem?', line_id: 'x' }), t).toBe(t);
    }
  });

  it('BD1: abertura seguida de pontuação, do fim ou de vocativo com pontuação sai', () => {
    expect(stripLeadingGreeting('Fala, governador. O que precisa?')).toBe('O que precisa?');
    expect(stripLeadingGreeting('Pois não, governador. Eu levo.')).toBe('Eu levo.');
    expect(stripLeadingGreeting('Olá! Ótimo te ver.')).toBe('Ótimo te ver.');
    expect(stripLeadingGreeting('Às ordens, governadora. Àquela hora não dá.')).toBe('Àquela hora não dá.');
    expect(stripLeadingGreeting('Opa! Ônibus só às oito.')).toBe('Ônibus só às oito.');
    expect(stripLeadingGreeting('Olá, sobre o seu pedido, já resolvi.')).toBe('Sobre o seu pedido, já resolvi.');
    expect(stripLeadingGreeting('Opa, amigo! Em que posso ajudar?')).toBe('Em que posso ajudar?');
    expect(stripLeadingGreeting('Bom dia. Pode entrar.')).toBe('Pode entrar.');
  });

  it('RD3: vocativo composto sai inteiro ("senhor governador")', () => {
    expect(stripLeadingGreeting('Oi, senhor governador, tudo certo.')).toBe('Tudo certo.');
    expect(stripLeadingGreeting('Olá, meu caro chefe! Eu levo você.')).toBe('Eu levo você.');
  });

  it('RD2: a sobra mínima não repete o que a fala de espera acabou de dizer', () => {
    expect(afterFiller('Oi, governador!', spokenG)).not.toMatch(/pode falar/i);
    expect(afterFiller('Às ordens, governador.', spokenG)).toBe('Diga.');
    expect(afterFiller('Opa, amigo!', { kind: 'greeting', text: 'Olá! Não esperava te ver por aqui.', line_id: 'x' })).toBe('Pode falar.');
    expect(afterFiller('Oi!', { kind: 'greeting', text: 'Diga, governador. Pode falar, estou ouvindo.', line_id: 'x' })).toBe('Em que posso ajudar?');
  });

  it('BD2: só é reconhecimento quando a mensagem inteira é agradecimento ou despedida curta', () => {
    for (const t of ['O Carlos falou que você me leva', 'eu fui ao palácio ontem, o que houve?', 'não sou obrigado a aceitar isso', 'agradeço se puder me levar ao palácio', 'valeu, mas me leva ao palácio']) {
      expect(isAckMessage(t), t).toBe(false);
      expect(fillerKindFor(t, false), t).toBe('thinking');
    }
    for (const t of ['até amanhã', 'Até amanhã!', 'falou', 'fui', 'valeu!', 'Muito obrigado, governador.', 'obrigada pela ajuda', 'tchau']) {
      expect(isAckMessage(t), t).toBe(true);
      expect(fillerKindFor(t, false), t).toBe('ack');
    }
    expect(isAckMessage('')).toBe(false);
    for (const x of ['até já', 'valeu pela carona']) expect(isAckMessage(x), x).toBe(true);
    for (const x of ['fui governador', 'fui ao palácio']) expect(isAckMessage(x), x).toBe(false);
    // aberturas esticadas e variantes
    for (const [i, o] of [['Fala aí, governador. O que precisa?', 'O que precisa?'], ['Oiê! Tudo certo?', 'Tudo certo?'], ['Opaa, amigo! Diga.', 'Diga.'], ['Olááá! Pode entrar.', 'Pode entrar.'], ['Eaí, chefe! Quer carona?', 'Quer carona?']] as const) expect(stripLeadingGreeting(i), i).toBe(o);
  });

  it('BD2: as frases de reconhecimento não soam como concordância com o que vem depois', () => {
    for (const reg of REGISTERS) for (const t of textsOf(reg, 'ack')) expect(t, t).not.toMatch(/beleza|tranquilo|tudo bem|t[aá] bom|t[aá] certo|muito bem|ent[aã]o t[aá]|pois bem/i);
  });

  it('RD1: a fala de espera presa e o parse instantâneo: a resposta espera, e a fala de espera tem seq menor', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const probe: FillerAudioProbe = { fillerAudios: async (_s, texts) => (await gate, texts.map(() => true)) };
    const r = rig({ probe });
    const player = await newPlayer();
    const npc = await newNpc();
    const done = say(r, talk(npc, player, 'oi Carlos, tudo bem?'));
    await new Promise((res) => setTimeout(res, 1500)); // o parse (instantâneo) já terminou há muito
    expect(await saysOf(npc)).toEqual([]); // nem a resposta sai antes da fala de espera
    release();
    await done;
    const s = await saysOf(npc);
    expect(s).toHaveLength(2);
    expect(s[0]!.payload.filler).toBe(true);
    expect(s[1]!.payload.filler).toBeUndefined();
    expect(BigInt(s[0]!.seq)).toBeLessThan(BigInt(s[1]!.seq));
  });

  it('RD1: o planejador que lança, ou o envio da fala que falha, não derruba o turno: a resposta sai sem a fala', async () => {
    const player = await newPlayer();
    const cases: Record<string, FillerPlanner> = {
      'planejador lança': { plan: async () => { throw new Error('boom'); } } as unknown as FillerPlanner,
      'envio rejeitado': {
        plan: async () => ({ plan: { text: 'Hum, certo.', tone: 'invalido', kind: 'thinking', register: 'street', line_id: 'street.thinking.1' } }),
      } as unknown as FillerPlanner,
    };
    for (const [name, planner] of Object.entries(cases)) {
      const r = rig({ planner });
      const npc = await newNpc();
      await say(r, talk(npc, player, 'oi Carlos, tudo bem?'));
      const s = await saysOf(npc);
      expect(s, name).toHaveLength(1);
      expect(s[0]!.payload.filler, name).toBeUndefined();
    }
  });
});
