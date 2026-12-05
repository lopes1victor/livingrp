import { mkdtemp, readFile, readdir, rm, utimes, writeFile, mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandOutbox } from '../src/commands/outbox.js';
import type { Pool } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { confirmLine, interpretUtterance, sttPrompt, type VoiceDeps } from '../src/http/routes/bridge-voice.js';
import {
  classifyConfirm,
  correctionOrdinal,
  cancelThenNew,
  hasNegation,
  isCancel,
  matchOption,
  matchRules,
  normalize,
  ordinalChoice,
  ordinalOf,
  spokenLabel,
  withoutCancel,
  withoutLeadingNo,
  type OptionJudge,
} from '../src/voice/match.js';
import { PiperPool, type PiperCommand } from '../src/voice/piper.js';
import { KOKORO_EST_MS, KOKORO_FAIL_TTL_MS, KOKORO_WAIT_MAX_MS, KokoroLive, KokoroProcess, pendingWaitMs, workerArgv } from '../src/voice/kokoro.js';
import { kokoroArgv, parseManifest, runPregen } from '../src/voice/pregen.js';
import { VoiceService, type CastInfo } from '../src/voice/tts.js';
import { PROLOGUE_PREGEN_LINES } from '../src/domain/story/prologue.js';
import { audioId, FABER_VARIANTS, faberVoices, PIPER_VARIANTS, piperVoiceFor, sexOf, speakerKey, voiceFor, type PiperVoice } from '../src/voice/voices.js';
import { silenceWav, wavInfo } from '../src/voice/wav.js';
import { WhisperClient, cleanTranscript } from '../src/voice/whisper.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const MODELS = ['pt_BR-faber-medium-v1', 'pt_BR-cadu-medium-v1'];
const log = pino({ level: 'silent' });
const TOKEN = 'token-da-ponte-de-teste-voz';

const PB = [
  { id: 'sim', label: 'Sim. (o Porto Livre vira prioridade; a União do Interior cobra a contrapartida)' },
  { id: 'duvida', label: 'Vamos ver. (o sindicato do porto fica em alerta)' },
  { id: 'silencio', label: 'Ficar em silêncio. (a Lívia fica com a palavra)' },
];
const PC = [
  { id: 'obras', label: 'Vamos construir obras nas três regiões. (+2 em Sandy Shores; a pressão das obras cresce)' },
  { id: 'seguranca', label: 'A segurança do cidadão vem primeiro. (+2 em Paleto Bay; a conta da polícia cresce)' },
  { id: 'contas', label: 'Primeiro, arrumar as contas do estado. (o mercado gosta; as ruas esperam)' },
];
/** Decisão do gabinete (revisão do PR 118, B2). */
const PD = [
  { id: 'aprovar', label: 'Aprovar. (a obra começa)' },
  { id: 'adiar', label: 'Adiar. (a decisão volta na semana que vem)' },
  { id: 'vetar', label: 'Vetar. (a Assembleia reage)' },
];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lw-voz-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fakePiper(env: Record<string, string> = {}): PiperCommand {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  return { command: process.execPath, prefixArgs: [join(FIXTURES, 'fake-piper.cjs')], modelPath: (m) => `C:/vozes/${m}.onnx` };
}
afterEach(() => {
  delete process.env.FAKE_PIPER_MODE;
  delete process.env.FAKE_PIPER_LOG;
  delete process.env.FAKE_KOKORO_LOG;
  delete process.env.FAKE_KOKORO_LOAD_MS;
  delete process.env.FAKE_KOKORO_GEN_MS;
  delete process.env.FAKE_KOKORO_MODE;
});

/** O worker do Kokoro falso (protocolo de tools/kokoro/kokoro.mjs --serve). */
function fakeKokoroWorker(env: Record<string, string> = {}, opts: ConstructorParameters<typeof KokoroProcess>[2] = {}): KokoroProcess {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  return new KokoroProcess([process.execPath, join(FIXTURES, 'fake-kokoro-worker.cjs')], log, opts);
}

const logLines = async (f: string) => (await readFile(f, 'utf8').catch(() => '')).split('\n').filter((l) => l !== '');

/** Espera uma linha no log do processo falso (ele subiu e leu a fala), sem tempo fixo. */
async function waitLog(f: string, line: string, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await logLines(f)).includes(line)) {
    if (Date.now() > end) throw new Error(`sem "${line}" em ${f}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('wav', () => {
  it('lê a duração pelo cabeçalho e tolera o tamanho de stream', () => {
    const w = silenceWav(500);
    expect(wavInfo(w)).toMatchObject({ sampleRate: 22050, channels: 1, bitsPerSample: 16, ms: 500 });
    const stream = Buffer.from(w);
    stream.writeUInt32LE(0xffffffff, 40);
    expect(wavInfo(stream)?.ms).toBe(500);
    stream.writeUInt32LE(0, 40);
    expect(wavInfo(stream)?.ms).toBe(500);
    expect(wavInfo(Buffer.from('nada disso é um wav, só texto comprido o bastante para o cabeçalho'))).toBeNull();
  });
});

describe('vozes', () => {
  it('voz fixa por NPC, Dora para mulher, id pelo texto normalizado', () => {
    const a = voiceFor({ citizen_id: '10000000-0000-4000-8000-000000000001', sex: 'm' }, MODELS);
    const b = voiceFor({ citizen_id: '10000000-0000-4000-8000-000000000001', sex: 'm' }, MODELS);
    expect(a).toEqual(b);
    expect(a).not.toBeNull();
    expect(voiceFor({ citizen_id: 'x', sex: 'f' }, MODELS)).toEqual({ engine: 'kokoro', voice: 'pf_dora' });
    expect(sexOf({ name: 'Denise (telefone)' })).toBe('f');
    expect(sexOf({ name: 'Roberto' })).toBeNull();
    expect(voiceFor({ name: 'Helena Prado' }, MODELS)?.engine).toBe('kokoro');
    expect(audioId(a!, 'Bom  dia,\n governador.')).toBe(audioId(a!, 'Bom dia, governador.'));
    expect(audioId(a!, 'Bom dia.')).not.toBe(audioId(a!, 'Boa noite.'));
    // As vozes se espalham pelos modelos e variações.
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const v = piperVoiceFor(`citizen:${i}`, MODELS)!;
      seen.add(`${v.model}|${v.length_scale}`);
    }
    expect(seen.size).toBe(6);
  });

  it('mapa do usuário: Faber para o elenco masculino (variação fixa por personagem), Dora para mulher, Alex, Santa e Cadu na rua', () => {
    const faber = (name: string) => voiceFor({ name }, MODELS) as PiperVoice;
    // Elenco principal: o Faber, sempre a mesma variação para o mesmo personagem (com ou sem "(telefone)").
    for (const name of ['Roberto', 'Carlos', 'Ademar Sudré', 'Otávio Lessa', 'Juvenal Ramos', 'Rafa Dutra']) {
      const v = faber(name);
      expect(v).toMatchObject({ engine: 'piper', model: 'pt_BR-faber-medium-v1' });
      expect(FABER_VARIANTS).toContainEqual({ length_scale: v.length_scale, noise_scale: v.noise_scale, noise_w: v.noise_w });
      expect(voiceFor({ name: `${name} (telefone)` }, MODELS)).toEqual(v);
    }
    // ...mas não a mesma voz para todos: a variação muda entre personagens.
    const cast = ['Roberto', 'Carlos', 'Ademar', 'Otávio', 'Juvenal', 'Rafa', 'Hugo', 'Gedeão', 'Aurélio', 'Valdomiro'].map((n) => {
      const v = faber(n);
      return `${v.length_scale}|${v.noise_scale}|${v.noise_w}`;
    });
    expect(new Set(cast).size).toBeGreaterThanOrEqual(3);
    expect(faberVoices(MODELS)).toHaveLength(FABER_VARIANTS.length);
    // As mulheres do elenco, a Dora.
    for (const name of ['Helena Prado', 'Denise Amorim', 'Lívia Canto', 'Nair Bastos', 'Fátima Rezende']) {
      expect(voiceFor({ name }, MODELS)).toEqual({ engine: 'kokoro', voice: 'pf_dora' });
    }
    // Secundários e rua: um de Alex, Santa (Kokoro) ou Cadu (Piper), fixo por NPC, e os três aparecem.
    const street = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const v = voiceFor({ citizen_id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`, sex: 'm' }, MODELS)!;
      street.add(v.engine === 'kokoro' ? v.voice : v.model);
    }
    expect([...street].sort()).toEqual(['pm_alex', 'pm_santa', 'pt_BR-cadu-medium-v1']);
    for (const name of ['Tavares', 'Segurança']) expect(voiceFor({ name }, MODELS)).not.toMatchObject({ model: 'pt_BR-faber-medium-v1' });
  });

  it('elenco pelo papel no banco, não pelo primeiro nome (B3)', () => {
    const ID = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const isFaber = (v: unknown) => (v as PiperVoice).model === 'pt_BR-faber-medium-v1';
    // Assessor com nome gerado (secretário, vice): Faber pelo papel, seja qual for o nome.
    for (let i = 0; i < 30; i++) expect(isFaber(voiceFor({ citizen_id: ID(i), name: 'Wanderley Souza', sex: 'm', main: true }, MODELS))).toBe(true);
    // "Otávio" ou "Rafael" da rua (cidadão sem papel): rua, nunca o Faber do elenco.
    for (let i = 0; i < 30; i++) {
      for (const name of ['Otávio Rocha', 'Rafael Lima']) {
        expect(isFaber(voiceFor({ citizen_id: ID(100 + i), name, sex: 'm', main: false }, MODELS))).toBe(false);
        expect(isFaber(voiceFor({ citizen_id: ID(100 + i), name, sex: 'm' }, MODELS))).toBe(false);
      }
    }
    // A lista de nomes só vale para personagem de roteiro sem cidadão.
    expect(isFaber(voiceFor({ name: 'Otávio' }, MODELS))).toBe(true);
    // Mulher do elenco: Dora, com ou sem papel.
    expect(voiceFor({ citizen_id: ID(7), sex: 'f', main: true }, MODELS)).toEqual({ engine: 'kokoro', voice: 'pf_dora' });
  });
});

describe('Piper persistente', () => {
  it('um processo por variação, várias falas no mesmo processo', async () => {
    const plog = join(dir, 'piper.log');
    const pool = new PiperPool(fakePiper({ FAKE_PIPER_LOG: plog }), 4, log);
    const v = piperVoiceFor('citizen:a', MODELS)!;
    try {
      await pool.synth(v, 'Primeira fala.', join(dir, '1.wav'));
      await pool.synth(v, 'Segunda fala.', join(dir, '2.wav'));
      expect(wavInfo(await readFile(join(dir, '2.wav')))?.ms).toBe(13 * 40);
      const lines = await logLines(plog);
      expect(lines.filter((l) => l.startsWith('spawn'))).toHaveLength(1);
      expect(lines[0]).toContain('--json-input');
      expect(lines[0]).toContain(`--length_scale ${v.length_scale}`);
      expect(lines[0]).toContain(`C:/vozes/${v.model}.onnx`);
    } finally {
      pool.close();
    }
  });

  it('sem o caminho no stdout, o arquivo parado encerra a fala', async () => {
    const pool = new PiperPool(fakePiper({ FAKE_PIPER_MODE: 'quiet' }), 2, log);
    try {
      await pool.synth(piperVoiceFor('citizen:b', MODELS)!, 'Calado.', join(dir, 'q.wav'));
      expect(wavInfo(await readFile(join(dir, 'q.wav')))?.ms).toBe(7 * 40);
    } finally {
      pool.close();
    }
  });

  it('processo que morre falha a fala; a próxima abre outro', async () => {
    const pool = new PiperPool(fakePiper({ FAKE_PIPER_MODE: 'die' }), 2, log);
    const v = piperVoiceFor('citizen:c', MODELS)!;
    try {
      await expect(pool.synth(v, 'Vai cair.', join(dir, 'd.wav'))).rejects.toThrow('piper_exited');
      delete process.env.FAKE_PIPER_MODE;
      await pool.synth(v, 'Voltou.', join(dir, 'e.wav'));
      expect(wavInfo(await readFile(join(dir, 'e.wav')))?.ms).toBe(7 * 40);
    } finally {
      pool.close();
    }
  });

  it('B6: erro na entrada do Piper (EPIPE, o processo morreu por fora) falha a fala sem derrubar o motor; a próxima abre outro', async () => {
    const plog = join(dir, 'piper.log');
    const pool = new PiperPool(fakePiper({ FAKE_PIPER_LOG: plog, FAKE_PIPER_MODE: 'hang' }), 2, log, 5000);
    const v = piperVoiceFor('citizen:c', MODELS)!;
    try {
      const first = pool.synth(v, 'Vai cair.', join(dir, 'a.wav'));
      // O processo subiu e leu a fala (com a máquina carregada, um tempo fixo não basta: B8).
      await waitLog(plog, 'line Vai cair.');
      // O que o stream faz quando o Piper morre entre duas escritas: 'error' (EPIPE). Sem ouvinte, o
      // emit lança e o motor cai; com ele, a fala em curso falha na hora (não espera o prazo).
      const proc = [...(pool as unknown as { procs: Map<string, { child: { stdin: NodeJS.WritableStream } | null }> }).procs.values()][0]!;
      proc.child!.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      await expect(first).rejects.toThrow('piper_exited');
      delete process.env.FAKE_PIPER_MODE;
      await pool.synth(v, 'Voltou.', join(dir, 'b.wav'));
      expect(wavInfo(await readFile(join(dir, 'b.wav')))?.ms).toBe(7 * 40);
      expect((await logLines(plog)).filter((l) => l.startsWith('spawn'))).toHaveLength(2);
    } finally {
      pool.close();
    }
  });
  it('fala que passa do prazo fecha o processo travado; a próxima abre outro', async () => {
    const plog = join(dir, 'piper.log');
    const pool = new PiperPool(fakePiper({ FAKE_PIPER_LOG: plog, FAKE_PIPER_MODE: 'hang' }), 2, log, 400);
    const v = piperVoiceFor('citizen:h', MODELS)!;
    // O processo de cada fala, visto pelo pai (com prazo de 400 ms e a máquina carregada, o filho pode
    // ser fechado antes de anotar o spawn no log: B9).
    const procs = (pool as unknown as { procs: Map<string, { child: { pid?: number } | null }> }).procs;
    const pidNow = async () => {
      for (let i = 0; i < 400; i++) {
        const pid = [...procs.values()][0]?.child?.pid;
        if (pid) return pid;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('sem processo do Piper');
    };
    try {
      const stuck = pool.synth(v, 'Travou.', join(dir, 'h.wav'));
      const first = await pidNow();
      await expect(stuck).rejects.toThrow('piper_timeout');
      delete process.env.FAKE_PIPER_MODE;
      const again = pool.synth(v, 'Voltou.', join(dir, 'h2.wav'));
      const second = await pidNow();
      await again;
      expect(wavInfo(await readFile(join(dir, 'h2.wav')))?.ms).toBe(7 * 40);
      // Outro processo.
      expect(second).not.toBe(first);
    } finally {
      pool.close();
    }
  });

  it('no teto, fecha o ocioso usado há mais tempo', async () => {
    const plog = join(dir, 'piper.log');
    const pool = new PiperPool(fakePiper({ FAKE_PIPER_LOG: plog }), 1, log);
    try {
      await pool.synth({ engine: 'piper', model: MODELS[0]!, length_scale: 1, noise_scale: 0.667, noise_w: 0.8 }, 'Um.', join(dir, 'a.wav'));
      await pool.synth({ engine: 'piper', model: MODELS[1]!, length_scale: 1, noise_scale: 0.667, noise_w: 0.8 }, 'Dois.', join(dir, 'b.wav'));
      expect(pool.size).toBe(1);
      expect((await logLines(plog)).filter((l) => l.startsWith('spawn'))).toHaveLength(2);
    } finally {
      pool.close();
    }
  });
});

describe('VoiceService', () => {
  const KOKORO_CMD = () => `"${process.execPath}" "${join(FIXTURES, 'fake-kokoro.cjs')}" {voice} {text_file} {out}`;
  function service(
    opts: { piper?: PiperCommand | null; kokoro?: boolean; sex?: Record<string, 'm' | 'f'>; cast?: Record<string, CastInfo>; script?: Record<string, string> } = {},
  ) {
    const cmd = opts.piper === undefined ? fakePiper({ FAKE_PIPER_LOG: join(dir, 'piper.log') }) : opts.piper;
    return new VoiceService({
      piper: cmd ? new PiperPool(cmd, 4, log) : null,
      models: MODELS,
      cacheDir: join(dir, 'cache'),
      pregenDir: join(dir, 'pregen'),
      kokoro: opts.kokoro ? new KokoroLive({ cmd: KOKORO_CMD(), cacheDir: join(dir, 'cache'), log }) : null,
      castOf: async (id) => opts.cast?.[id] ?? (opts.sex?.[id] ? { sex: opts.sex[id]!, main: false } : null),
      scriptCitizen: async (first) => opts.script?.[first] ?? null,
      log,
    });
  }
  const waitFor = async (check: () => Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error('waitFor: tempo esgotado');
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it('sintetiza, guarda no cache e reaproveita; pedidos iguais ao mesmo tempo sintetizam uma vez', async () => {
    const s = service();
    try {
      const sp = { citizen_id: 'c1', main: true };
      const [a, b] = await Promise.all([s.render(sp, 'Bom dia, governador.'), s.render(sp, 'Bom  dia, governador.')]);
      expect(a.ok && a.source).toBe('synth');
      expect(b.ok && b.id).toBe(a.ok && a.id);
      const again = await s.render(sp, 'Bom dia, governador.');
      expect(again.ok && again.source).toBe('cache');
      expect(again.ok && again.ms).toBe('Bom dia, governador.'.length * 40);
      expect((await logLines(join(dir, 'piper.log'))).filter((l) => l.startsWith('line'))).toHaveLength(1);
      // Nenhum arquivo temporário sobra no cache.
      expect((await readdir(join(dir, 'cache'))).filter((f) => f.includes('.tmp'))).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('falas fixas das mulheres do prólogo (--prologue): todas na Dora; pré-geradas, a fala de cena sai com voz na hora', async () => {
    expect(PROLOGUE_PREGEN_LINES.map((l) => l.name.split(' ')[0])).toEqual(expect.arrayContaining(['Fátima', 'Lívia', 'Nair']));
    for (const l of PROLOGUE_PREGEN_LINES) expect(voiceFor({ name: l.name }, MODELS)).toEqual({ engine: 'kokoro', voice: 'pf_dora' });
    // O lote grava pelo mesmo id que a ponte pede na cena (só o nome, como Scene.Lines manda).
    const pregenDir = join(dir, 'pregen');
    const s = new VoiceService({ piper: null, models: MODELS, cacheDir: join(dir, 'cache'), pregenDir, log });
    try {
      const report = await runPregen({
        lines: PROLOGUE_PREGEN_LINES.map((l) => ({ speaker: { name: l.name, sex: 'f' as const }, text: l.text })),
        service: s,
        models: MODELS,
        pregenDir,
        kokoroCmd: `"${process.execPath}" "${join(FIXTURES, 'fake-kokoro.cjs')}" {voice} {text_file} {out}`,
      });
      expect(report).toMatchObject({ total: PROLOGUE_PREGEN_LINES.length, failed: [] });
      for (const l of PROLOGUE_PREGEN_LINES) expect(await s.render({ name: l.name }, l.text)).toMatchObject({ ok: true, source: 'pregen' });
    } finally {
      s.close();
    }
  });

  it('mulher: Dora pré-gerada; sem ela, a Dora na hora em segundo plano, nunca o Faber', async () => {
    const off = service({ sex: { c2: 'f' } });
    const live = service({ kokoro: true, sex: { c2: 'f' } });
    try {
      const id = audioId({ engine: 'kokoro', voice: 'pf_dora' }, 'Bom dia.');
      // Sem o Kokoro: nada (nunca o Faber no lugar).
      expect(await off.render({ citizen_id: 'c2' }, 'Bom dia.')).toEqual({ ok: false, reason: 'kokoro_unavailable', id });
      // Com o Kokoro: pending (a ponte mostra a legenda e pede de novo), e o WAV cai no cache com o mesmo id.
      const first = await live.render({ citizen_id: 'c2' }, 'Bom dia.');
      expect(first).toMatchObject({ ok: false, reason: 'pending', id, retry_ms: 1000 });
      expect(await live.render({ citizen_id: 'c2' }, 'Bom  dia.')).toMatchObject({ reason: 'pending', id });
      let hit: Awaited<ReturnType<VoiceService['render']>> | null = null;
      await waitFor(async () => {
        hit = await live.render({ citizen_id: 'c2' }, 'Bom dia.');
        return hit.ok;
      });
      expect(hit).toMatchObject({ ok: true, source: 'cache', id, voice: { engine: 'kokoro', voice: 'pf_dora' } });
      // Pré-gerada: o id que o lote grava é o mesmo que o motor procura.
      await mkdir(join(dir, 'pregen'), { recursive: true });
      const id2 = audioId({ engine: 'kokoro', voice: 'pf_dora' }, 'Boa noite.');
      await writeFile(join(dir, 'pregen', `${id2}.wav`), silenceWav(700, 24000));
      expect(await off.render({ citizen_id: 'c2' }, 'Boa noite.')).toMatchObject({ ok: true, source: 'pregen', ms: 700, id: id2 });
      expect((await readdir(join(dir, 'cache'))).filter((f) => f.startsWith('.'))).toEqual([]);
    } finally {
      off.close();
      live.close();
    }
  });

  it('Kokoro na hora: uma fala que falha não é tentada de novo por um tempo; fila cheia não espera', async () => {
    let now = 1_000;
    const k = new KokoroLive({ cmd: KOKORO_CMD(), cacheDir: join(dir, 'k'), log, maxQueue: 1, now: () => now });
    try {
      const v = { engine: 'kokoro' as const, voice: 'pm_alex' };
      expect(k.request('falha', v, 'FALHA')).toBe('pending');
      expect(k.request('outra', v, 'Outra.')).toBe('full');
      await waitFor(async () => k.size === 0);
      expect(k.request('falha', v, 'FALHA')).toBe('failed');
      now += KOKORO_FAIL_TTL_MS + 1;
      expect(k.request('falha', v, 'FALHA')).toBe('pending');
      await waitFor(async () => k.size === 0);
    } finally {
      k.close();
    }
  });

  it('Kokoro persistente: o modelo carrega uma vez; uma fala por vez; falha, prazo e saída (B5)', async () => {
    const klog = join(dir, 'kokoro.log');
    const w = fakeKokoroWorker({ FAKE_KOKORO_LOG: klog, FAKE_KOKORO_LOAD_MS: '150' }, { lineTimeoutMs: 800 });
    try {
      await w.boot();
      const out = (n: string) => join(dir, `${n}.wav`);
      await Promise.all([w.synth('pf_dora', 'Bom dia.', out('a')), w.synth('pm_alex', 'Boa noite.', out('b'))]);
      expect(wavInfo(await readFile(out('a')))?.ms).toBe('Bom dia.'.length * 50);
      expect(wavInfo(await readFile(out('b')))).not.toBeNull();
      // Um processo só para as duas falas (o modelo não recarrega).
      expect((await logLines(klog)).filter((l) => l === 'spawn')).toHaveLength(1);
      await expect(w.synth('pf_dora', 'FALHA', out('c'))).rejects.toThrow('falha de teste');
      // Travado: passa do prazo, é fechado, e a próxima fala abre outro.
      await expect(w.synth('pf_dora', 'TRAVA', out('d'))).rejects.toThrow('kokoro_timeout');
      await w.synth('pf_dora', 'De novo.', out('e'));
      expect((await logLines(klog)).filter((l) => l === 'spawn')).toHaveLength(2);
      // Saiu no meio: a fala falha, e a seguinte abre outro.
      await expect(w.synth('pf_dora', 'MORRE', out('f'))).rejects.toThrow();
      await w.synth('pf_dora', 'Voltei.', out('g'));
      expect((await logLines(klog)).filter((l) => l === 'spawn')).toHaveLength(3);
      // Worker que não fica pronto no prazo.
      const slow = fakeKokoroWorker({ FAKE_KOKORO_LOAD_MS: '2000' }, { bootTimeoutMs: 200 });
      await expect(slow.synth('pf_dora', 'Oi.', out('h'))).rejects.toThrow('kokoro_boot_timeout');
      slow.close();
      expect(workerArgv('node "C:/Living World/tools/kokoro/kokoro.mjs" --serve')).toEqual(['node', 'C:/Living World/tools/kokoro/kokoro.mjs', '--serve']);
    } finally {
      w.close();
    }
  });

  it('B6: erro na entrada do worker do Kokoro (EPIPE, morreu por fora) falha a fala sem derrubar o motor; a próxima abre outro', async () => {
    const klog = join(dir, 'kokoro.log');
    const w = fakeKokoroWorker({ FAKE_KOKORO_LOG: klog }, { lineTimeoutMs: 5000 });
    const out = (n: string) => join(dir, `${n}.wav`);
    try {
      await w.synth('pf_dora', 'Primeira.', out('a'));
      const stuck = w.synth('pf_dora', 'TRAVA', out('b'));
      await waitLog(klog, 'line pf_dora TRAVA');
      const child = (w as unknown as { child: { stdin: NodeJS.WritableStream } | null }).child!;
      child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      await expect(stuck).rejects.toThrow('EPIPE');
      await w.synth('pf_dora', 'Terceira.', out('c'));
      expect(wavInfo(await readFile(out('c')))?.ms).toBe('Terceira.'.length * 50);
      expect((await logLines(klog)).filter((l) => l === 'spawn')).toHaveLength(2);
    } finally {
      w.close();
    }
  });
  it('R6: worker que não sobe espera antes de tentar de novo (dobra a cada falha); quando sobe, zera', async () => {
    const klog = join(dir, 'kokoro.log');
    let now = 1_000_000;
    // O worker falso anota o spawn e sai com 1 antes do ready (sem depender de tempo: B9). O prazo do
    // boot é longo; quem falha aqui é a saída antes do ready, que também conta como boot que não subiu.
    const w = fakeKokoroWorker({ FAKE_KOKORO_LOG: klog, FAKE_KOKORO_MODE: 'no_boot' }, { bootTimeoutMs: 30_000, backoffMs: 15_000, backoffMaxMs: 300_000, now: () => now });
    const out = (n: string) => join(dir, `${n}.wav`);
    const spawns = async () => (await logLines(klog)).filter((l) => l === 'spawn').length;
    try {
      await expect(w.synth('pf_dora', 'Oi.', out('a'))).rejects.toThrow('kokoro saiu com 1');
      expect(await spawns()).toBe(1);
      // Na espera: falha na hora, sem abrir outro processo.
      now += 14_999;
      await expect(w.synth('pf_dora', 'Oi.', out('b'))).rejects.toThrow('kokoro_boot_backoff');
      expect(await spawns()).toBe(1);
      // Passou: tenta de novo; falhou outra vez, a espera dobra (30 s).
      now += 1;
      await expect(w.synth('pf_dora', 'Oi.', out('c'))).rejects.toThrow('kokoro saiu com 1');
      expect(await spawns()).toBe(2);
      now += 29_999;
      await expect(w.synth('pf_dora', 'Oi.', out('d'))).rejects.toThrow('kokoro_boot_backoff');
      // Sobe: a fala sai e a contagem zera (a próxima falha volta a esperar 15 s).
      delete process.env.FAKE_KOKORO_MODE;
      now += 1;
      await w.synth('pf_dora', 'Oi.', out('e'));
      expect(await spawns()).toBe(3);
    } finally {
      w.close();
    }
    // O prazo do boot estourado também entra na espera (sem contar spawns: o processo pode nem ter
    // começado quando o prazo curto vence).
    const slow = fakeKokoroWorker({ FAKE_KOKORO_LOAD_MS: '60000' }, { bootTimeoutMs: 150, backoffMs: 15_000, now: () => now });
    try {
      await expect(slow.synth('pf_dora', 'Oi.', out('f'))).rejects.toThrow('kokoro_boot_timeout');
      await expect(slow.synth('pf_dora', 'Oi.', out('g'))).rejects.toThrow('kokoro_boot_backoff');
    } finally {
      slow.close();
    }
  });

  it('Kokoro na hora pelo worker: aquece as três vozes e dá à ponte o prazo pela posição na fila (B5)', async () => {
    const klog = join(dir, 'kokoro.log');
    const worker = fakeKokoroWorker({ FAKE_KOKORO_LOG: klog, FAKE_KOKORO_GEN_MS: '300' });
    const k = new KokoroLive({ worker, cacheDir: join(dir, 'cache'), log, estMs: 1000 });
    const s = new VoiceService({ piper: null, models: MODELS, cacheDir: join(dir, 'cache'), pregenDir: join(dir, 'pregen'), kokoro: k, castOf: async () => ({ sex: 'f', main: false }), log });
    try {
      expect(await s.warm()).toEqual({ piper: 0, kokoro: 3 });
      expect((await logLines(klog)).filter((l) => l.startsWith('line'))).toEqual(['line pf_dora Pronto.', 'line pm_alex Pronto.', 'line pm_santa Pronto.']);
      // O aquecimento não deixa nada no cache.
      expect(await readdir(join(dir, 'cache'))).toEqual([]);
      // Três falas pedidas juntas: a primeira em síntese, as outras esperando; o prazo cresce com a fila.
      const r = await Promise.all(['Um.', 'Dois.', 'Três.'].map((t, i) => s.render({ citizen_id: `f${i}` }, t)));
      // A ordem em que as três entram na fila depende de quem resolve o elenco primeiro (Promise.all):
      // o que vale é que cada posição na fila tem um prazo maior que a anterior.
      const waits = r.map((x) => (x.ok ? 0 : (x.wait_ms ?? 0))).sort((a, b) => a - b);
      for (const x of r) expect(x).toMatchObject({ ok: false, reason: 'pending', retry_ms: 1000 });
      expect(waits[0]!).toBeLessThan(waits[1]!);
      expect(waits[1]!).toBeLessThan(waits[2]!);
      expect(waits[2]!).toBeLessThanOrEqual(KOKORO_WAIT_MAX_MS);
      // A média é a do worker (300 ms aqui), não a estimativa inicial.
      const done = async () => (await Promise.all(['Um.', 'Dois.', 'Três.'].map((t, i) => s.render({ citizen_id: `f${i}` }, t)))).every((x) => x.ok);
      const end = Date.now() + 5000;
      while (!(await done())) {
        if (Date.now() > end) throw new Error('as falas não ficaram prontas');
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(k.averageMs).toBeLessThan(1000);
      expect(pendingWaitMs(KOKORO_EST_MS)).toBe(8000);
      expect(pendingWaitMs(10 ** 6)).toBe(KOKORO_WAIT_MAX_MS);
    } finally {
      s.close();
    }
  });

  it('chave canônica: "Roberto" do roteiro e o cidadão Roberto Siqueira são a mesma voz (B3)', async () => {
    const ROBERTO = '20000000-0000-4000-8000-000000000001';
    const STREET = '20000000-0000-4000-8000-000000000002';
    const s = service({ script: { roberto: ROBERTO }, cast: { [ROBERTO]: { sex: 'm', main: true }, [STREET]: { sex: 'm', main: false } } });
    try {
      const byName = await s.resolveSpeaker({ name: 'Roberto' });
      const byId = await s.resolveSpeaker({ citizen_id: ROBERTO, name: 'Roberto Siqueira' });
      expect(speakerKey(byName)).toBe(`citizen:${ROBERTO}`);
      expect(speakerKey(byId)).toBe(`citizen:${ROBERTO}`);
      expect(voiceFor(byName, MODELS)).toEqual(voiceFor(byId, MODELS));
      expect((voiceFor(byName, MODELS) as PiperVoice).model).toBe('pt_BR-faber-medium-v1');
      const a = await s.render({ name: 'Roberto (telefone)' }, 'Tudo pronto, senhor.');
      const b = await s.render({ citizen_id: ROBERTO }, 'Tudo pronto, senhor.');
      expect(a.ok && b.ok && a.id === b.id).toBe(true);
      // Otávio da rua com id: rua (o banco diz que não é do elenco).
      const street = await s.resolveSpeaker({ citizen_id: STREET, name: 'Otávio Prado' });
      expect(street.main).toBe(false);
      expect((voiceFor(street, MODELS) as PiperVoice).model).not.toBe('pt_BR-faber-medium-v1');
    } finally {
      s.close();
    }
  });

  it('aquece o Faber do elenco e limpa o cache por idade e tamanho', async () => {
    const s = service();
    try {
      // O Faber do elenco e o Cadu da rua (nota 4 da revisão: o Cadu frio levava ~5 s).
      expect(await s.warm()).toEqual({ piper: FABER_VARIANTS.length + PIPER_VARIANTS.length, kokoro: 0 });
      expect((await logLines(join(dir, 'piper.log'))).filter((l) => l.startsWith('spawn'))).toHaveLength(FABER_VARIANTS.length + PIPER_VARIANTS.length);
      const cache = join(dir, 'cache');
      expect((await readdir(cache)).filter((f) => f.includes('warm'))).toEqual([]);
      const now = Date.now();
      const put = async (name: string, kb: number, ageMs: number) => {
        await writeFile(join(cache, name), Buffer.alloc(kb * 1024));
        const t = new Date(now - ageMs);
        await utimes(join(cache, name), t, t);
      };
      await put('velho.wav', 1, 40 * 86_400_000);
      await put('a.wav', 300, 3_000);
      await put('b.wav', 300, 2_000);
      await put('c.wav', 300, 1_000);
      await put('x.1234.tmp.wav', 1, 2 * 3_600_000);
      await put('y.5678.tmp.wav', 1, 1_000);
      const r = await s.pruneCache({ maxBytes: 700 * 1024, maxAgeMs: 30 * 86_400_000 }, now);
      expect(r.removed).toBe(3);
      expect((await readdir(cache)).sort()).toEqual(['b.wav', 'c.wav', 'y.5678.tmp.wav']);
    } finally {
      s.close();
    }
  });

  it('sem Piper, só o que está pronto; texto vazio ou sem quem fala não vira áudio', async () => {
    const s = service({ piper: null });
    expect(await s.render({ citizen_id: 'c3' }, 'Oi.')).toMatchObject({ ok: false, reason: 'piper_unavailable' });
    expect(await s.render({ citizen_id: 'c3' }, '   ')).toMatchObject({ ok: false, reason: 'empty_text' });
    expect(await s.render({}, 'Oi.')).toMatchObject({ ok: false, reason: 'no_speaker' });
    expect(await s.render({ citizen_id: 'c3' }, 'x'.repeat(401))).toMatchObject({ ok: false, reason: 'too_long' });
  });

  it('o lote grava Dora pelo Kokoro e Piper pelo serviço, e pula o que já existe', async () => {
    const s = service();
    const klog = join(dir, 'kokoro.log');
    process.env.FAKE_KOKORO_LOG = klog;
    try {
      const lines = parseManifest(
        [
          '{"speaker":{"name":"Helena"},"text":"Governador, o relatório."}',
          '// comentário',
          '{"speaker":{"name":"Roberto"},"text":"Tudo pronto, senhor."}',
          '{"speaker":{"name":"Denise"},"text":"FALHA aqui."}',
        ].join('\n'),
      );
      const cmd = KOKORO_CMD();
      const r1 = await runPregen({ lines, service: s, models: MODELS, pregenDir: join(dir, 'pregen'), kokoroCmd: cmd });
      expect(r1).toMatchObject({ total: 3, generated: 2, skipped: 0 });
      expect(r1.failed).toEqual([{ line: 3, reason: expect.stringContaining('kokoro saiu com 2') }]);
      expect(await readFile(klog, 'utf8')).toContain('pf_dora Governador, o relatório.');
      const r2 = await runPregen({ lines: lines.slice(0, 2), service: s, models: MODELS, pregenDir: join(dir, 'pregen'), kokoroCmd: cmd });
      expect(r2).toMatchObject({ generated: 0, skipped: 2 });
      // O motor acha a fala da Helena pronta.
      const hit = await s.render({ name: 'Helena (telefone)' }, 'Governador, o relatório.');
      expect(hit).toMatchObject({ ok: true, source: 'pregen' });
      expect((await readdir(join(dir, 'pregen'))).filter((f) => f.startsWith('.'))).toEqual([]);
    } finally {
      delete process.env.FAKE_KOKORO_LOG;
      s.close();
    }
  });

  it('o comando do Kokoro aceita aspas e marcadores', () => {
    expect(kokoroArgv('node "D:/kokoro dir/gen.mjs" --voice {voice} --in {text_file} --out {out}', { voice: 'pf_dora', text_file: 't.txt', out: 'o.wav' })).toEqual([
      'node',
      'D:/kokoro dir/gen.mjs',
      '--voice',
      'pf_dora',
      '--in',
      't.txt',
      '--out',
      'o.wav',
    ]);
  });
});

describe('whisper-server', () => {
  let server: Server;
  let url: string;
  let reply: { status: number; body: string; delayMs?: number } = { status: 200, body: '' };
  let last: { contentType: string; body: string } | null = null;

  beforeEach(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        last = { contentType: req.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('latin1') };
        setTimeout(() => {
          res.statusCode = reply.status;
          res.end(reply.body);
        }, reply.delayMs ?? 0);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it('manda o WAV em multipart e limpa as marcas do Whisper', async () => {
    reply = { status: 200, body: ' [música] Sim, a primeira opção.\n' };
    const r = await new WhisperClient({ url, timeoutMs: 5000 }).transcribe(silenceWav(1200, 16000));
    expect(r).toEqual({ ok: true, text: 'Sim, a primeira opção.', audio_ms: 1200 });
    expect(last?.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(last?.body).toContain('name="file"; filename="fala.wav"');
    expect(last?.body).toContain('name="response_format"');
    expect(last?.body).toContain('RIFF');
    expect(last?.body).not.toContain('name="prompt"');
  });

  it('manda o vocabulário da cena no prompt, curto (nota 3)', async () => {
    reply = { status: 200, body: 'Sim.' };
    await new WhisperClient({ url, timeoutMs: 5000 }).transcribe(silenceWav(600, 16000), { prompt: 'Sim, senhor. Isso. Pode. Não. Aprovar. Adiar. Vetar.' });
    expect(last?.body).toContain('name="prompt"');
    // O corpo é lido em latin1 (tem o WAV): o texto em UTF-8 aparece byte a byte.
    expect(last?.body).toContain(Buffer.from('Sim, senhor. Isso. Pode. Não. Aprovar. Adiar. Vetar.', 'utf8').toString('latin1'));
    const prompt = { prompt_id: 'gabinete', options: PD };
    expect(sttPrompt({})).toBeUndefined();
    expect(sttPrompt({ prompt })).toBe('Aprovar. Adiar. Vetar. A primeira. A segunda. A última.');
    expect(sttPrompt({ prompt, confirming: { prompt_id: 'gabinete', option: 'adiar' } })).toBe('Sim, senhor. Isso. Pode. Não. Aprovar. Adiar. Vetar.');
  });

  it('silêncio, áudio curto, servidor fora e prazo', async () => {
    reply = { status: 200, body: '[BLANK_AUDIO]' };
    const c = new WhisperClient({ url, timeoutMs: 5000 });
    expect(await c.transcribe(silenceWav(800, 16000))).toEqual({ ok: false, reason: 'empty' });
    expect(await c.transcribe(silenceWav(100, 16000))).toEqual({ ok: false, reason: 'too_short' });
    expect(await c.transcribe(Buffer.from('lixo'))).toEqual({ ok: false, reason: 'bad_audio' });
    reply = { status: 500, body: 'erro' };
    expect(await c.transcribe(silenceWav(800, 16000))).toEqual({ ok: false, reason: 'stt_unavailable' });
    reply = { status: 200, body: 'tarde', delayMs: 1500 };
    expect(await new WhisperClient({ url, timeoutMs: 1000 }).transcribe(silenceWav(800, 16000))).toEqual({ ok: false, reason: 'stt_timeout' });
    expect(await new WhisperClient({ url: 'http://127.0.0.1:1', timeoutMs: 1000 }).transcribe(silenceWav(800, 16000))).toEqual({ ok: false, reason: 'stt_unavailable' });
    expect(cleanTranscript('(risos) *tosse* ok')).toBe('ok');
  });
});

describe('fala casada com as opções', () => {
  it('regras: ordinal, rótulo, palavra-chave e empate', () => {
    expect(normalize('Ação, SEGURANÇA!')).toBe('acao seguranca');
    expect(spokenLabel(PB[0]!.label)).toBe('Sim.');
    expect(ordinalOf('quero a segunda', 3)).toBe(1);
    expect(ordinalOf('a última', 3)).toBe(2);
    expect(ordinalOf('a última', 2)).toBe(1);
    expect(matchRules('a segunda', PB)).toMatchObject({ option: 'duvida', confidence: 0.95 });
    expect(matchRules('Sim.', PB)).toMatchObject({ option: 'sim', confidence: 1 });
    expect(matchRules('vamos ver', PB)).toMatchObject({ option: 'duvida', confidence: 1 });
    expect(matchRules('melhor ficar calado, em silêncio', PB).option).toBe('silencio');
    expect(matchRules('segurança', PC)).toMatchObject({ option: 'seguranca' });
    expect(matchRules('segurança', PC).confidence).toBeGreaterThanOrEqual(0.5);
    expect(matchRules('vamos construir obras nas regiões', PC)).toMatchObject({ option: 'obras' });
    expect(matchRules('vamos construir obras nas regiões', PC).confidence).toBeGreaterThanOrEqual(0.7);
    expect(matchRules('qual é o tempo amanhã', PC)).toEqual({ option: null, confidence: 0, by: 'rules' });
  });

  it('ordinal só na forma de escolha: "um segundo" e "Primeiro, eu quero..." não escolhem (B2)', async () => {
    expect(ordinalChoice('a segunda', 3)).toEqual({ index: 1, pure: true, negated: false });
    expect(ordinalChoice('o segundo', 3)).toEqual({ index: 1, pure: true, negated: false });
    expect(ordinalChoice('opção dois', 3)).toEqual({ index: 1, pure: true, negated: false });
    expect(ordinalChoice('opção número 3', 3)).toEqual({ index: 2, pure: true, negated: false });
    expect(ordinalChoice('a primeira opção', 3)).toEqual({ index: 0, pure: true, negated: false });
    expect(ordinalChoice('segunda opção', 3)).toEqual({ index: 1, pure: true, negated: false });
    expect(ordinalChoice('fico com a última', 3)).toEqual({ index: 2, pure: true, negated: false });
    expect(ordinalChoice('Não, a segunda', 3)).toEqual({ index: 1, pure: false, negated: true });
    expect(correctionOrdinal('Não, a segunda', 3)).toEqual({ index: 1, pure: true, negated: false });
    expect(ordinalChoice('pode ser a segunda?', 3)).toEqual({ index: 1, pure: true, negated: false });
    expect(ordinalChoice('a terceira', 2)).toBeNull();
    for (const t of ['Me dá um segundo para pensar', 'Primeiro, eu quero ouvir o secretário', 'Calma, deixa eu pensar um segundo', 'segundo o secretário']) {
      expect(ordinalChoice(t, 3)).toBeNull();
      const r = await interpretUtterance(t, { prompt: { prompt_id: 'gabinete', options: PD } }, {});
      expect(r.kind).not.toBe('choice');
    }
    // Ordinal com mais coisa junto: o NPC pergunta (faixa PLAUSIBLE), nem com o juiz LLM vira escolha direta.
    const judge: OptionJudge = { judge: async () => ({ option: 'vetar', confidence: 0.99, by: 'llm' }) };
    expect(ordinalChoice('a segunda, porque a obra pode esperar o orçamento', 3)).toEqual({ index: 1, pure: false, negated: false });
    expect(await matchOption('a segunda, porque a obra pode esperar o orçamento', PD, { judge })).toMatchObject({ option: 'adiar', confidence: 0.5, ordinal: 'mixed', by: 'rules' });
    expect(await interpretUtterance('a segunda, porque a obra pode esperar o orçamento', { prompt: { prompt_id: 'gabinete', options: PD } }, { judge })).toMatchObject({ kind: 'confirm', option: 'adiar' });
  });

  it('confirmação: o ordinal vale sobre a lista original, e "esquece a primeira, quero vetar" escolhe (B2)', async () => {
    const prompt = { prompt_id: 'gabinete', options: PD };
    const pending = (option: string) => ({ prompt, confirming: { prompt_id: 'gabinete', option } });
    // "Não, a segunda" = a segunda da TELA (adiar), seja qual for a pendente
    expect(await interpretUtterance('Não, a segunda', pending('aprovar'), {})).toMatchObject({ kind: 'choice', option: 'adiar' });
    expect(await interpretUtterance('Não, a segunda', pending('vetar'), {})).toMatchObject({ kind: 'choice', option: 'adiar' });
    // ...e se a segunda é justamente a negada, não é nada claro
    expect(await interpretUtterance('Não, a segunda', pending('adiar'), {})).toMatchObject({ kind: 'unclear', reason: 'confirm_denied' });
    // "pode ser a segunda?" com a segunda pendente é sim; com outra pendente é a segunda
    expect(await interpretUtterance('pode ser a segunda?', pending('adiar'), {})).toMatchObject({ kind: 'choice', option: 'adiar', by: 'confirm' });
    expect(await interpretUtterance('pode ser a segunda?', pending('aprovar'), {})).toMatchObject({ kind: 'choice', option: 'adiar' });
    // cancelar com outra escolha junto
    expect(withoutCancel('Esquece a primeira, quero vetar')).toBe('a primeira quero vetar');
    expect(await interpretUtterance('Esquece a primeira, quero vetar', { prompt }, {})).toMatchObject({ kind: 'choice', option: 'vetar' });
    expect(await interpretUtterance('Esquece a primeira, quero vetar', pending('aprovar'), {})).toMatchObject({ kind: 'choice', option: 'vetar' });
    expect(await interpretUtterance('esquece a primeira', { prompt }, {})).toMatchObject({ kind: 'cancel' });
    // "Esquece, quero a segunda" (o Whisper: `Esquece "Quero a segunda"`): a segunda é a escolha nova, e o NPC pergunta (nota 2)
    for (const t of ['Esquece "Quero a segunda"', 'Esquece, quero a segunda.', 'Deixa pra lá. A segunda.']) {
      expect(cancelThenNew(t), t).toBe(true);
      expect(await interpretUtterance(t, { prompt }, {}), t).toMatchObject({ kind: 'confirm', option: 'adiar' });
      expect(await interpretUtterance(t, pending('aprovar'), {}), t).toMatchObject({ kind: 'confirm', option: 'adiar' });
    }
    expect(cancelThenNew('Esquece a primeira, quero vetar')).toBe(false);
    expect(await interpretUtterance('Esquece, não quero a segunda.', { prompt }, {})).toMatchObject({ kind: 'cancel' });
    expect(await interpretUtterance('deixa pra lá', pending('vetar'), {})).toMatchObject({ kind: 'cancel' });
  });

  it('ordinal negado não escolhe: vira pergunta do NPC, com ou sem confirmação pendente (B4)', async () => {
    const prompt = { prompt_id: 'gabinete', options: PD };
    const pending = (option: string) => ({ prompt, confirming: { prompt_id: 'gabinete', option } });
    // As falas reais do Whisper da revisão: antes aplicavam a opção negada com 0,95.
    const cases: [string, number][] = [
      ['Não quero a segunda.', 1],
      ['A segunda não.', 1],
      ['Eu não escolho a primeira.', 0],
      ['Não vou com a última.', 2],
      ['Qualquer uma, menos a primeira.', 0],
      ['Nem a segunda.', 1],
    ];
    const judge: OptionJudge = { judge: async () => ({ option: 'adiar', confidence: 0.99, by: 'llm' }) };
    for (const [t, i] of cases) {
      expect(ordinalChoice(t, 3), t).toEqual({ index: i, pure: false, negated: true });
      expect(correctionOrdinal(t, 3), t).toBeNull();
      expect(matchRules(t, PD), t).toEqual({ option: null, confidence: 0, by: 'rules', ordinal: 'negated' });
      // nem o juiz LLM transforma a fala negada em escolha
      expect(await matchOption(t, PD, { judge }), t).toMatchObject({ option: null, ordinal: 'negated' });
      const r = await interpretUtterance(t, { prompt }, { judge });
      expect(r, t).toEqual({ kind: 'unclear', text: t, reason: 'negated_ordinal', line: 'Então qual é a sua escolha?' });
      for (const p of ['aprovar', 'adiar', 'vetar']) {
        expect(await interpretUtterance(t, pending(p), { judge }), `${t} (${p})`).toMatchObject({ kind: 'unclear', reason: 'negated_ordinal' });
      }
    }
    // Só "não, a X" no começo, durante a confirmação, continua valendo como correção.
    for (const t of ['Não, a segunda.', 'não, a segunda', 'Não. A segunda.', 'Negativo, a segunda.']) {
      expect(await interpretUtterance(t, pending('aprovar'), {}), t).toMatchObject({ kind: 'choice', option: 'adiar' });
    }
    // ...mas não se negar de novo depois, nem sem a pausa ("Não quero a segunda" tem o não colado no verbo).
    expect(await interpretUtterance('Não, a segunda não.', pending('aprovar'), {})).toMatchObject({ kind: 'unclear', reason: 'negated_ordinal' });
    expect(await interpretUtterance('Não quero a segunda', pending('aprovar'), {})).toMatchObject({ kind: 'unclear', reason: 'negated_ordinal' });
    // Fora da confirmação, "Não, a segunda" também não escolhe (não há pergunta a corrigir).
    expect(await interpretUtterance('Não, a segunda.', { prompt }, {})).toMatchObject({ kind: 'unclear', reason: 'negated_ordinal' });
  });

  it('negação com as palavras do rótulo: no máximo a pergunta do NPC (B4)', async () => {
    const prompt = { prompt_id: 'gabinete', options: PD };
    expect(hasNegation('Não quero vetar')).toBe(true);
    expect(hasNegation('Vamos aprovar')).toBe(false);
    expect(matchRules('vetar', PD)).toMatchObject({ option: 'vetar', confidence: 1 });
    // R3: a opção dita depois da negação, na mesma oração, é a negada: nem escolhe nem pergunta "Vetar?";
    // o NPC pergunta qual é.
    expect(matchRules('Não quero vetar.', PD)).toMatchObject({ option: null, confidence: 0, negated: true });
    expect(await interpretUtterance('Não quero vetar.', { prompt }, {})).toMatchObject({ kind: 'unclear', reason: 'negated_option', line: 'Então qual é a sua escolha?' });
    expect(await interpretUtterance('Não quero vetar o projeto', { prompt }, {})).toMatchObject({ kind: 'unclear', reason: 'negated_option' });
    expect(await interpretUtterance('Eu nunca vetaria isso.', { prompt }, {})).toMatchObject({ kind: 'unclear', reason: 'negated_option' });
    // Com outra opção dita fora da negação, vale a outra, mas o NPC pergunta antes (há negação na fala).
    expect(await interpretUtterance('Não vou vetar, vou aprovar.', { prompt }, {})).toMatchObject({ kind: 'confirm', option: 'aprovar' });
    // A negação em outra oração não nega a opção: pergunta antes.
    expect(await interpretUtterance('Vamos aprovar, não dá pra esperar.', { prompt }, {})).toMatchObject({ kind: 'confirm', option: 'aprovar' });
    expect(await interpretUtterance('Não, vetar.', { prompt }, {})).toMatchObject({ kind: 'confirm', option: 'vetar' });
    // "Menos" não é negação de oração (aparece em rótulos).
    expect(matchRules('Menos imposto', [{ id: 'menos', label: 'Menos imposto' }, { id: 'mais', label: 'Mais gasto' }])).toMatchObject({ option: 'menos' });
    // "Nada de obras" nega as obras (nota 4 da rodada 4).
    const OBRAS = [{ id: 'obras', label: 'Mais obras' }, { id: 'saude', label: 'Mais saúde' }];
    expect(matchRules('Nada de obras.', OBRAS)).toMatchObject({ option: null, negated: true });
    expect(await interpretUtterance('Nada de obras.', { prompt: { prompt_id: 'p', options: OBRAS } }, {})).toMatchObject({ kind: 'unclear', reason: 'negated_option' });
    expect(await interpretUtterance('Nada de obras, quero saúde.', { prompt: { prompt_id: 'p', options: OBRAS } }, {})).toMatchObject({ kind: 'confirm', option: 'saude' });
    // Na confirmação, o "não" do começo é a resposta: "Não, vetar." escolhe vetar.
    expect(withoutLeadingNo('Não, vetar.')).toBe('vetar.');
    expect(withoutLeadingNo('Nãovetar')).toBe('Nãovetar');
    expect(await interpretUtterance('Não, vetar.', { prompt, confirming: { prompt_id: 'gabinete', option: 'aprovar' } }, {})).toMatchObject({ kind: 'choice', option: 'vetar' });
    expect(await interpretUtterance('Não, não quero vetar.', { prompt, confirming: { prompt_id: 'gabinete', option: 'aprovar' } }, {})).toMatchObject({ kind: 'unclear', reason: 'confirm_denied' });
  });

  it('confirmação: sim, não e cancelar', () => {
    expect(classifyConfirm('Sim, essa')).toBe('yes');
    expect(classifyConfirm('isso mesmo')).toBe('yes');
    expect(classifyConfirm('é isso')).toBe('yes');
    expect(classifyConfirm('não, a segunda')).toBe('no');
    expect(classifyConfirm('nada disso')).toBe('no');
    expect(classifyConfirm('talvez amanhã')).toBeNull();
    expect(isCancel('deixa pra lá')).toBe(true);
  });

  it('juiz LLM só quando as regras ficam em dúvida, e só se for melhor', async () => {
    const calls: string[] = [];
    const judge: OptionJudge = {
      judge: async ({ text }) => {
        calls.push(text);
        return { option: 'contas', confidence: 0.9, by: 'llm' };
      },
    };
    expect(await matchOption('a primeira', PC, { judge })).toMatchObject({ option: 'obras', by: 'rules' });
    expect(calls).toEqual([]);
    expect(await matchOption('quero pôr ordem no caixa', PC, { judge, citizenId: 'x' })).toMatchObject({ option: 'contas', by: 'llm' });
    const weak: OptionJudge = { judge: async () => ({ option: 'obras', confidence: 0.1, by: 'llm' }) };
    expect(await matchOption('segurança', PC, { judge: weak })).toMatchObject({ option: 'seguranca', by: 'rules' });
    const broken: OptionJudge = { judge: async () => Promise.reject(new Error('fora')) };
    expect(await matchOption('segurança', PC, { judge: broken })).toMatchObject({ option: 'seguranca', by: 'rules' });
  });

  it('fluxo: escolha clara, pergunta do NPC, sim, não e repetir', async () => {
    const prompt = { prompt_id: 'tom_discurso', options: PC };
    expect(await interpretUtterance('Bom dia a todos', {}, {})).toEqual({ kind: 'say', text: 'Bom dia a todos' });
    expect(await interpretUtterance('a terceira', { prompt }, {})).toMatchObject({ kind: 'choice', option: 'contas', by: 'rules' });
    const ask = await interpretUtterance('segurança', { prompt }, {});
    expect(ask).toMatchObject({ kind: 'confirm', option: 'seguranca', line: 'O senhor quer dizer: A segurança do cidadão vem primeiro.?' });
    expect(confirmLine('Sim. (x)')).toBe('O senhor quer dizer: Sim.?');
    const confirming = { prompt_id: 'tom_discurso', option: 'seguranca' };
    expect(await interpretUtterance('isso', { prompt, confirming }, {})).toMatchObject({ kind: 'choice', option: 'seguranca', by: 'confirm' });
    expect(await interpretUtterance('não, a primeira', { prompt, confirming }, {})).toMatchObject({ kind: 'choice', option: 'obras' });
    expect(await interpretUtterance('não', { prompt, confirming }, {})).toMatchObject({ kind: 'unclear', reason: 'confirm_denied' });
    expect(await interpretUtterance('hmm', { prompt }, {})).toMatchObject({ kind: 'unclear', reason: 'no_match', line: 'Desculpe, não entendi. Pode repetir?' });
    expect(await interpretUtterance('esquece', { prompt }, {})).toMatchObject({ kind: 'cancel', prompt_id: 'tom_discurso' });
    // Confirmação de outro prompt não vale: a fala é uma tentativa nova.
    expect(await interpretUtterance('isso', { prompt, confirming: { prompt_id: 'outro', option: 'seguranca' } }, {})).toMatchObject({ kind: 'unclear' });
  });
});

describe('rotas /v1/bridge/voice', () => {
  const apps: { close: () => Promise<unknown> }[] = [];
  afterAll(async () => {
    for (const a of apps) await a.close();
  });

  async function app(voice?: VoiceDeps) {
    const outbox = { stopExpiry: () => undefined } as unknown as CommandOutbox;
    const a = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool: {} as Pool, logger: log, outbox, ...(voice ? { voice } : {}) });
    apps.push(a);
    return a;
  }

  it('render devolve o áudio em base64 com a duração; utterance transcreve e casa', async () => {
    const tts = new VoiceService({ piper: new PiperPool(fakePiper(), 2, log), models: MODELS, cacheDir: join(dir, 'c'), pregenDir: join(dir, 'p'), log });
    const stt = { transcribe: async (wav: Buffer) => (wavInfo(wav) ? { ok: true as const, text: 'a segunda', audio_ms: 900 } : { ok: false as const, reason: 'bad_audio' as const }) };
    const a = await app({ tts, stt: stt as unknown as WhisperClient });
    try {
      const auth = { authorization: `Bearer ${TOKEN}` };
      expect((await a.inject({ method: 'POST', url: '/v1/bridge/voice/render', payload: { speaker: { name: 'Roberto' }, text: 'Oi.' } })).statusCode).toBe(401);
      const r = await a.inject({ method: 'POST', url: '/v1/bridge/voice/render', headers: auth, payload: { speaker: { name: 'Roberto' }, text: 'Pronto, senhor.' } });
      expect(r.statusCode).toBe(200);
      const body = r.json<{ id: string; ms: number; mime: string; audio_b64: string; source: string }>();
      expect(body).toMatchObject({ ms: 15 * 40, mime: 'audio/wav', source: 'synth' });
      expect(wavInfo(Buffer.from(body.audio_b64, 'base64'))?.ms).toBe(600);
      const f = await a.inject({ method: 'POST', url: '/v1/bridge/voice/render', headers: auth, payload: { speaker: { name: 'Helena' }, text: 'Oi.' } });
      expect(f.json()).toMatchObject({ audio: null, reason: 'kokoro_unavailable' });
      expect((await a.inject({ method: 'POST', url: '/v1/bridge/voice/render', headers: auth, payload: { speaker: { citizen_id: 'não-uuid' }, text: 'Oi.' } })).statusCode).toBe(400);

      // Áudio de ~1,4 MB em base64 (32 s a 16 kHz): passa do limite padrão de 1 MB, cabe no da rota.
      const big = silenceWav(32_000, 16000).toString('base64');
      expect(big.length).toBeGreaterThan(1024 * 1024);
      const u = await a.inject({
        method: 'POST',
        url: '/v1/bridge/voice/utterance',
        headers: auth,
        payload: { citizenid: 'ABC12345', audio_b64: big, prompt: { prompt_id: 'porto_promessa', options: PB } },
      });
      expect(u.statusCode).toBe(200);
      expect(u.json()).toMatchObject({ kind: 'choice', option: 'duvida', prompt_id: 'porto_promessa' });
      const bad = await a.inject({ method: 'POST', url: '/v1/bridge/voice/utterance', headers: auth, payload: { citizenid: 'ABC12345', audio_b64: 'bGl4byBsaXhv' } });
      expect(bad.json()).toMatchObject({ kind: 'unclear', text: null, reason: 'bad_audio' });
      // Fora de 16 kHz mono 16 bits: recusado antes do Whisper.
      const wrong = await a.inject({
        method: 'POST',
        url: '/v1/bridge/voice/utterance',
        headers: auth,
        payload: { citizenid: 'ABC12345', audio_b64: silenceWav(900, 22050).toString('base64') },
      });
      expect(wrong.json()).toMatchObject({ kind: 'unclear', text: null, reason: 'bad_format' });
    } finally {
      tts.close();
    }
  });

  it('sem a voz ligada, as rotas não existem', async () => {
    const a = await app();
    const r = await a.inject({ method: 'POST', url: '/v1/bridge/voice/render', headers: { authorization: `Bearer ${TOKEN}` }, payload: { speaker: { name: 'Roberto' }, text: 'Oi.' } });
    expect(r.statusCode).toBe(404);
  });
});
