import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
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
import { confirmLine, interpretUtterance, type VoiceDeps } from '../src/http/routes/bridge-voice.js';
import { classifyConfirm, isCancel, matchOption, matchRules, normalize, ordinalOf, spokenLabel, type OptionJudge } from '../src/voice/match.js';
import { PiperPool, type PiperCommand } from '../src/voice/piper.js';
import { kokoroArgv, parseManifest, runPregen } from '../src/voice/pregen.js';
import { VoiceService } from '../src/voice/tts.js';
import { audioId, FABER_LENGTH, FABER_NOISE, FABER_NOISE_W, liveFallbackFor, piperVoiceFor, sexOf, voiceFor, type PiperVoice } from '../src/voice/voices.js';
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
});

const logLines = async (f: string) => (await readFile(f, 'utf8').catch(() => '')).split('\n').filter((l) => l !== '');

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
      expect(FABER_LENGTH).toContain(v.length_scale);
      expect(FABER_NOISE).toContain(v.noise_scale);
      expect(FABER_NOISE_W).toContain(v.noise_w);
      expect(voiceFor({ name: `${name} (telefone)` }, MODELS)).toEqual(v);
    }
    // ...mas não a mesma voz para todos: a variação muda entre personagens.
    const cast = ['Roberto', 'Carlos', 'Ademar', 'Otávio', 'Juvenal', 'Rafa', 'Hugo', 'Gedeão', 'Aurélio', 'Valdomiro'].map((n) => {
      const v = faber(n);
      return `${v.length_scale}|${v.noise_scale}|${v.noise_w}`;
    });
    expect(new Set(cast).size).toBeGreaterThanOrEqual(5);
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
    // Na hora, sem a fala pronta: homem com o Faber (com a variação dele); mulher só com a configuração.
    expect(liveFallbackFor({ name: 'Tavares' }, 'name:tavares', MODELS, 'none')).toMatchObject({ engine: 'piper', model: 'pt_BR-faber-medium-v1' });
    expect(liveFallbackFor({ name: 'Helena' }, 'name:helena', MODELS, 'none')).toBeNull();
    expect(liveFallbackFor({ name: 'Helena' }, 'name:helena', MODELS, 'piper')?.engine).toBe('piper');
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
  function service(opts: { piper?: PiperCommand | null; female?: 'none' | 'piper'; sex?: Record<string, 'm' | 'f'> } = {}) {
    const cmd = opts.piper === undefined ? fakePiper({ FAKE_PIPER_LOG: join(dir, 'piper.log') }) : opts.piper;
    return new VoiceService({
      piper: cmd ? new PiperPool(cmd, 4, log) : null,
      models: MODELS,
      cacheDir: join(dir, 'cache'),
      pregenDir: join(dir, 'pregen'),
      femaleFallback: opts.female ?? 'none',
      sexOfCitizen: async (id) => opts.sex?.[id] ?? null,
      log,
    });
  }

  it('sintetiza, guarda no cache e reaproveita; pedidos iguais ao mesmo tempo sintetizam uma vez', async () => {
    const s = service();
    try {
      const sp = { citizen_id: 'c1' };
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

  it('mulher: Dora pré-gerada; sem ela, legenda só ou Piper conforme a configuração', async () => {
    const none = service({ sex: { c2: 'f' } });
    const piper = service({ female: 'piper', sex: { c2: 'f' } });
    try {
      const miss = await none.render({ citizen_id: 'c2' }, 'Bom dia.');
      expect(miss).toMatchObject({ ok: false, reason: 'female_not_pregen' });
      const fb = await piper.render({ citizen_id: 'c2' }, 'Bom dia.');
      expect(fb.ok && fb.voice.engine).toBe('piper');
      // Pré-gerada: o id que o lote grava é o mesmo que o motor procura.
      await mkdir(join(dir, 'pregen'), { recursive: true });
      const id = audioId({ engine: 'kokoro', voice: 'pf_dora' }, 'Bom dia.');
      await writeFile(join(dir, 'pregen', `${id}.wav`), silenceWav(700, 24000));
      const hit = await none.render({ citizen_id: 'c2' }, 'Bom dia.');
      expect(hit).toMatchObject({ ok: true, source: 'pregen', ms: 700, id });
    } finally {
      none.close();
      piper.close();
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
      const cmd = `"${process.execPath}" "${join(FIXTURES, 'fake-kokoro.cjs')}" {voice} {text_file} {out}`;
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
    const tts = new VoiceService({ piper: new PiperPool(fakePiper(), 2, log), models: MODELS, cacheDir: join(dir, 'c'), pregenDir: join(dir, 'p'), femaleFallback: 'none', log });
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
      expect(f.json()).toMatchObject({ audio: null, reason: 'female_not_pregen' });
      expect((await a.inject({ method: 'POST', url: '/v1/bridge/voice/render', headers: auth, payload: { speaker: { citizen_id: 'não-uuid' }, text: 'Oi.' } })).statusCode).toBe(400);

      // Áudio de ~1,2 MB em base64: passa do limite padrão de 1 MB, cabe no da rota.
      const big = silenceWav(19_000, 22050).toString('base64');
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
