import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import type { KokoroVoice } from './voices.js';
import { wavInfo } from './wav.js';

/**
 * Kokoro (voz no jogo): Dora, Alex e Santa. Roda por um comando configurável (LW_VOICE_KOKORO_CMD),
 * com os marcadores {voice}, {text_file} e {out}; ex.:
 * `node D:/LivingWorld/tts/kokoro/gen.mjs --voice {voice} --text-file {text_file} --out {out}`.
 * Leva 2 a 4 s por frase na CPU: no lote (pregen) e, na hora, em segundo plano (KokoroLive).
 */

/** Divide o modelo do comando em argumentos (aspas duplas agrupam) e troca os marcadores. */
export function kokoroArgv(template: string, vars: { voice: string; text_file: string; out: string }): string[] {
  const parts = template.match(/"[^"]*"|\S+/g) ?? [];
  return parts.map((p) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p).replace(/\{(voice|text_file|out)\}/g, (_m, k: keyof typeof vars) => vars[k]));
}

function run(argv: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    if (!cmd) return reject(new Error('LW_VOICE_KOKORO_CMD vazio'));
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString('utf8')).slice(-600);
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`kokoro saiu com ${code}: ${err.trim()}`));
    });
  });
}

/** Sintetiza `text` com o Kokoro em `final` (arquivos temporários em `workDir`, apagados no fim). */
export async function kokoroSynth(cmd: string | undefined, voice: KokoroVoice, text: string, final: string, workDir: string, timeoutMs = 120_000): Promise<void> {
  if (!cmd) throw new Error('sem LW_VOICE_KOKORO_CMD');
  await mkdir(workDir, { recursive: true });
  const tag = randomBytes(4).toString('hex');
  const textFile = join(workDir, `.${tag}.txt`);
  const tmp = join(workDir, `.${tag}.tmp.wav`);
  await writeFile(textFile, text, 'utf8');
  try {
    await run(kokoroArgv(cmd, { voice: voice.voice, text_file: textFile, out: tmp }), timeoutMs);
    const info = wavInfo(await readFile(tmp));
    if (!info || info.dataBytes === 0) throw new Error('kokoro: WAV inválido');
    await rename(tmp, final);
  } finally {
    await rm(textFile, { force: true });
    await rm(tmp, { force: true });
  }
}

/** Quanto a ponte espera para pedir de novo uma fala do Kokoro em síntese. */
export const KOKORO_RETRY_MS = 1000;
/** Falas do Kokoro na fila, no máximo (passou disso, a fala sai só com legenda). */
export const KOKORO_MAX_QUEUE = 24;
/** Uma fala que falhou não é tentada de novo antes disso (a ponte para de pedir). */
export const KOKORO_FAIL_TTL_MS = 60_000;

export type KokoroLiveState = 'pending' | 'failed' | 'full';

/**
 * Kokoro na hora (decisão do produto no PR 118: cada personagem tem uma voz só). A fala sem áudio
 * pronto entra numa fila de síntese em segundo plano, uma por vez (a CPU é a mesma do jogo), e o
 * WAV vai para o cache com o mesmo id: o próximo pedido da ponte acha. A legenda sai na hora; o áudio,
 * 2 a 4 s depois.
 */
export class KokoroLive {
  private queue: { id: string; voice: KokoroVoice; text: string }[] = [];
  private queued = new Set<string>();
  private failed = new Map<string, number>();
  private running = false;
  private closed = false;

  constructor(
    private readonly opts: {
      cmd: string;
      cacheDir: string;
      timeoutMs?: number;
      maxQueue?: number;
      log: Pick<Logger, 'warn' | 'info' | 'debug'>;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Pede a fala (idempotente pelo id): em síntese, falhou há pouco, ou a fila está cheia. */
  request(id: string, voice: KokoroVoice, text: string): KokoroLiveState {
    const failedAt = this.failed.get(id);
    if (failedAt !== undefined) {
      if (this.now() - failedAt < KOKORO_FAIL_TTL_MS) return 'failed';
      this.failed.delete(id);
    }
    if (this.queued.has(id)) return 'pending';
    if (this.closed || this.queued.size >= (this.opts.maxQueue ?? KOKORO_MAX_QUEUE)) return 'full';
    this.queue.push({ id, voice, text });
    this.queued.add(id);
    void this.pump();
    return 'pending';
  }

  get size(): number {
    return this.queued.size;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.closed) {
        const job = this.queue.shift();
        if (!job) break;
        try {
          await kokoroSynth(this.opts.cmd, job.voice, job.text, join(this.opts.cacheDir, `${job.id}.wav`), this.opts.cacheDir, this.opts.timeoutMs ?? 30_000);
        } catch (err) {
          this.failed.set(job.id, this.now());
          this.opts.log.warn({ err, id: job.id, voice: job.voice.voice }, 'voz: Kokoro na hora falhou; fala só com legenda');
        } finally {
          this.queued.delete(job.id);
        }
      }
    } finally {
      this.running = false;
    }
  }

  close(): void {
    this.closed = true;
    for (const j of this.queue) this.queued.delete(j.id);
    this.queue = [];
  }
}
