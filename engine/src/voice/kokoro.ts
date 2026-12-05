import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Logger } from 'pino';
import type { KokoroVoice } from './voices.js';
import { wavInfo } from './wav.js';

/**
 * Kokoro (voz no jogo): Dora, Alex e Santa. Dois jeitos de rodar, os dois pelo adaptador versionado em
 * tools/kokoro (kokoro.mjs):
 *  - worker persistente (LW_VOICE_KOKORO_WORKER, ex.: `node C:/LivingWorld/tools/kokoro/kokoro.mjs --serve`):
 *    o modelo fica carregado e aquecido; uma linha JSON por fala no stdin (KokoroProcess). É o da hora
 *    (revisão do PR 118, B5: um processo por fala recarregava o modelo e passava do prazo da ponte);
 *  - um processo por fala (LW_VOICE_KOKORO_CMD, com {voice}, {text_file} e {out}): o lote sem worker.
 * A geração leva 2 a 4 s por frase na CPU: na hora, em segundo plano (KokoroLive).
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

/**
 * Protocolo do worker (tools/kokoro/kokoro.mjs --serve):
 *  - no boot, depois de carregar o modelo: `{"ready":true}` numa linha do stdout;
 *  - cada fala: `{"id","voice","text","out"}` numa linha do stdin; resposta `{"id","ok":true}` ou
 *    `{"id","ok":false,"error"}` no stdout, depois de gravar o WAV em `out`.
 * Uma fala por vez (a CPU é a mesma do jogo). Processo travado passa do prazo e é fechado; a próxima
 * fala abre outro (e espera o modelo carregar de novo).
 */
export const KOKORO_BOOT_TIMEOUT_MS = 90_000;
export const KOKORO_LINE_TIMEOUT_MS = 30_000;
/**
 * Worker que não sobe (não abre, sai ou passa do prazo antes do `ready`): a próxima tentativa só
 * depois disto, dobrando a cada falha seguida até o teto (revisão do PR 118, R6). Enquanto espera, a
 * fala falha na hora e sai só com legenda, em vez de segurar a fila por até 90 s a cada fala.
 */
export const KOKORO_BOOT_BACKOFF_MS = 15_000;
export const KOKORO_BOOT_BACKOFF_MAX_MS = 300_000;

/** Divide o comando do worker em argumentos (aspas duplas agrupam). */
export function workerArgv(template: string): string[] {
  return (template.match(/"[^"]*"|\S+/g) ?? []).map((p) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p));
}

export class KokoroProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  private seq = 0;
  /** Falhas seguidas do boot e até quando não tentar de novo (R6). */
  private bootFailures = 0;
  private bootRetryAt = 0;
  /** Falas na fila ou em síntese. */
  pending = 0;

  constructor(
    private readonly argv: readonly string[],
    private readonly log: Pick<Logger, 'warn' | 'info' | 'debug'>,
    private readonly opts: { bootTimeoutMs?: number; lineTimeoutMs?: number; backoffMs?: number; backoffMaxMs?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** O boot falhou: espera antes da próxima tentativa (dobra a cada falha seguida, até o teto). */
  private bootFailed(): void {
    this.bootFailures += 1;
    const base = this.opts.backoffMs ?? KOKORO_BOOT_BACKOFF_MS;
    const wait = Math.min(this.opts.backoffMaxMs ?? KOKORO_BOOT_BACKOFF_MAX_MS, base * 2 ** Math.min(this.bootFailures - 1, 16));
    this.bootRetryAt = this.now() + wait;
    this.log.warn({ failures: this.bootFailures, retry_in_ms: wait }, 'voz: o worker do Kokoro não subiu; nova tentativa depois da espera');
  }

  private start(): Promise<void> {
    if (this.ready && this.child && this.child.exitCode === null && !this.child.killed) return this.ready;
    const [cmd, ...args] = this.argv;
    if (!cmd) return Promise.reject(new Error('LW_VOICE_KOKORO_WORKER vazio'));
    if (this.now() < this.bootRetryAt) return Promise.reject(new Error('kokoro_boot_backoff'));
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdin.setDefaultEncoding('utf8');
    this.child = child;
    let booted = false;
    const fail = (err: Error) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      if (!booted) this.bootFailed();
      for (const w of this.waiting.values()) w.reject(err);
      this.waiting.clear();
    };
    // O worker morreu por fora (EPIPE na escrita): sem este ouvinte, o erro do stream derruba o motor
    // (revisão do PR 118, B6). As falas em curso falham e a próxima abre outro worker.
    child.stdin.on('error', (err) => {
      this.log.warn({ err }, 'voz: a entrada do worker do Kokoro fechou');
      fail(err);
      if (child.exitCode === null) child.kill();
    });
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.child === child && !booted) this.bootFailed();
        reject(new Error('kokoro_boot_timeout'));
        this.log.warn({}, 'voz: o worker do Kokoro não ficou pronto no prazo; fechado');
        this.close();
      }, this.opts.bootTimeoutMs ?? KOKORO_BOOT_TIMEOUT_MS);
      createInterface({ input: child.stdout }).on('line', (line) => {
        let msg: { ready?: unknown; id?: unknown; ok?: unknown; error?: unknown };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          this.log.debug({ line: line.slice(0, 200) }, 'voz: kokoro (stdout)');
          return;
        }
        if (msg.ready === true) {
          clearTimeout(timer);
          booted = true;
          this.bootFailures = 0;
          this.bootRetryAt = 0;
          resolve();
          return;
        }
        const w = typeof msg.id === 'string' ? this.waiting.get(msg.id) : undefined;
        if (!w) return;
        this.waiting.delete(msg.id as string);
        if (msg.ok === true) w.resolve();
        else w.reject(new Error(`kokoro: ${typeof msg.error === 'string' ? msg.error.slice(0, 300) : 'falhou'}`));
      });
      child.stderr.on('data', (d: Buffer) => this.log.debug({ msg: d.toString('utf8').trim().slice(0, 300) }, 'voz: kokoro'));
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`kokoro saiu com ${code}`));
        if (this.child === child) this.log.warn({ code }, 'voz: o worker do Kokoro saiu');
        fail(new Error('kokoro_exited'));
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
        this.log.warn({ err }, 'voz: o worker do Kokoro não abriu');
        fail(err);
      });
    });
    // Sem ninguém esperando o boot, a rejeição não vira "unhandled".
    this.ready.catch(() => undefined);
    return this.ready;
  }

  /** Sobe o processo e espera o modelo carregar (no boot do motor, sem segurar o resto). */
  boot(): Promise<void> {
    return this.start();
  }

  /** Sintetiza `text` com a voz em `out` (uma fala por vez). */
  synth(voice: string, text: string, out: string): Promise<void> {
    this.pending += 1;
    const run = this.chain.then(() => this.one(voice, text, out)).finally(() => {
      this.pending -= 1;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async one(voice: string, text: string, out: string): Promise<void> {
    await this.start();
    const child = this.child!;
    const id = String(++this.seq);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.log.warn({ voice }, 'voz: Kokoro passou do prazo; worker fechado');
        this.close();
        reject(new Error('kokoro_timeout'));
      }, this.opts.lineTimeoutMs ?? KOKORO_LINE_TIMEOUT_MS);
      this.waiting.set(id, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      if (this.child !== child || !child.stdin.writable) {
        // Morreu entre o boot e esta fala: falha sem escrever no pipe fechado.
        this.waiting.get(id)?.reject(new Error('kokoro_exited'));
        this.waiting.delete(id);
        return;
      }
      child.stdin.write(`${JSON.stringify({ id, voice, text, out })}\n`, (err) => {
        if (!err) return;
        this.waiting.get(id)?.reject(err);
        this.waiting.delete(id);
      });
    });
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    for (const w of this.waiting.values()) w.reject(new Error('kokoro_closed'));
    this.waiting.clear();
    if (child && child.exitCode === null) child.kill();
  }
}

/** Sintetiza pelo worker em `final` (temporário em `workDir`, conferido e renomeado no fim). */
export async function kokoroWorkerSynth(worker: KokoroProcess, voice: KokoroVoice, text: string, final: string, workDir: string): Promise<void> {
  await mkdir(workDir, { recursive: true });
  const tmp = join(workDir, `.${randomBytes(4).toString('hex')}.tmp.wav`);
  try {
    await worker.synth(voice.voice, text, tmp);
    const info = wavInfo(await readFile(tmp));
    if (!info || info.dataBytes === 0) throw new Error('kokoro: WAV inválido');
    await rename(tmp, final);
  } finally {
    await rm(tmp, { force: true });
  }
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
/** Estimativa inicial de uma fala no worker (a média real substitui depois da primeira). */
export const KOKORO_EST_MS = 4000;
/** O prazo que o motor dá à ponte para uma fala pendente: a estimativa com folga, no máximo isto. */
export const KOKORO_WAIT_MAX_MS = 15_000;

/** Quanto a ponte deve esperar por uma fala que fica pronta em `etaMs` (folga para a média variar). */
export const pendingWaitMs = (etaMs: number) => Math.min(KOKORO_WAIT_MAX_MS, Math.round(etaMs * 1.5) + 2000);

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
  /** A fala em síntese agora e desde quando. */
  private current: { id: string; since: number } | null = null;
  /** Média (móvel) do tempo de uma fala, para o prazo da ponte. */
  private avgMs: number;

  constructor(
    private readonly opts: {
      /** O worker persistente (o da hora); sem ele, um processo por fala pelo `cmd`. */
      worker?: KokoroProcess | null;
      cmd?: string;
      cacheDir: string;
      estMs?: number;
      timeoutMs?: number;
      maxQueue?: number;
      log: Pick<Logger, 'warn' | 'info' | 'debug'>;
      now?: () => number;
    },
  ) {
    if (!opts.worker && !opts.cmd) throw new Error('KokoroLive: sem worker nem comando');
    this.avgMs = opts.estMs ?? KOKORO_EST_MS;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Em quantos ms a fala deve ficar pronta, pela posição na fila e pela média (B5): o prazo da ponte
   * vem daqui. null se a fala não está na fila.
   */
  etaMs(id: string): number | null {
    const left = this.current ? Math.max(250, this.avgMs - (this.now() - this.current.since)) : 0;
    if (this.current?.id === id) return left;
    const k = this.queue.findIndex((j) => j.id === id);
    if (k < 0) return null;
    return left + (k + 1) * this.avgMs;
  }

  /** Média atual de uma fala (ms). */
  get averageMs(): number {
    return this.avgMs;
  }

  /** Sobe o worker e gera uma fala curta com cada voz (modelo e vozes carregados antes do jogo). */
  async warm(voices: readonly string[]): Promise<number> {
    const worker = this.opts.worker;
    if (!worker) return 0;
    let n = 0;
    for (const voice of voices) {
      try {
        const t0 = this.now();
        await kokoroWorkerSynth(worker, { engine: 'kokoro', voice }, 'Pronto.', join(this.opts.cacheDir, `.warm-${voice}.${randomBytes(4).toString('hex')}.tmp.wav`), this.opts.cacheDir);
        this.opts.log.debug({ voice, ms: this.now() - t0 }, 'voz: Kokoro aquecido');
        n += 1;
      } catch (err) {
        this.opts.log.warn({ err, voice }, 'voz: aquecer o Kokoro falhou');
      }
    }
    // O aquecimento grava no cache só para conferir o WAV: não fica.
    for (const name of await readdir(this.opts.cacheDir).catch(() => [] as string[])) {
      if (name.startsWith('.warm-')) await rm(join(this.opts.cacheDir, name), { force: true });
    }
    return n;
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
        const since = this.now();
        this.current = { id: job.id, since };
        try {
          const final = join(this.opts.cacheDir, `${job.id}.wav`);
          if (this.opts.worker) await kokoroWorkerSynth(this.opts.worker, job.voice, job.text, final, this.opts.cacheDir);
          else await kokoroSynth(this.opts.cmd, job.voice, job.text, final, this.opts.cacheDir, this.opts.timeoutMs ?? 30_000);
          this.avgMs = Math.round(0.7 * this.avgMs + 0.3 * Math.max(100, this.now() - since));
        } catch (err) {
          this.failed.set(job.id, this.now());
          this.opts.log.warn({ err, id: job.id, voice: job.voice.voice }, 'voz: Kokoro na hora falhou; fala só com legenda');
        } finally {
          this.current = null;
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
    this.opts.worker?.close();
  }
}
