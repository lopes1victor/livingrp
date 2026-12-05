import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Logger } from 'pino';
import type { PiperVoice } from './voices.js';

/**
 * Piper persistente (voz no jogo): um processo por variação de voz (modelo + length_scale + noise),
 * lendo uma linha JSON por fala do stdin (`--json-input`) e escrevendo o WAV no `output_file` da linha.
 * O modelo fica carregado: cada fala custa só a síntese (~0,65 s por frase no Dell).
 *
 * Fim de uma fala: o Piper imprime o caminho do arquivo no stdout; como reserva (versões que não
 * imprimem), o arquivo existir com tamanho parado por um instante também vale.
 */
export interface PiperCommand {
  /** Executável (piper.exe; nos testes, o node com o Piper falso). */
  command: string;
  /** Argumentos antes dos do Piper (nos testes, o script falso). */
  prefixArgs?: string[];
  /** Caminho do modelo .onnx de uma voz. */
  modelPath: (model: string) => string;
}

export const PIPER_LINE_TIMEOUT_MS = 20_000;
const SETTLE_POLL_MS = 120;

export function piperArgs(v: PiperVoice, modelPath: string): string[] {
  return [
    '--model',
    modelPath,
    '--json-input',
    '--length_scale',
    String(v.length_scale),
    '--noise_scale',
    String(v.noise_scale),
    '--noise_w',
    String(v.noise_w),
  ];
}

export class PiperProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = new Map<string, () => void>();
  /** A fala em síntese falha se o processo sair. */
  private onExit: (() => void) | null = null;
  lastUsed = 0;
  /** Falas na fila ou em síntese (processo ocupado não fecha). */
  pending = 0;

  constructor(
    private readonly cmd: PiperCommand,
    readonly voice: PiperVoice,
    private readonly log: Pick<Logger, 'warn' | 'info' | 'debug'>,
    private readonly timeoutMs = PIPER_LINE_TIMEOUT_MS,
  ) {}

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    const args = [...(this.cmd.prefixArgs ?? []), ...piperArgs(this.voice, this.cmd.modelPath(this.voice.model))];
    const child = spawn(this.cmd.command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdin.setDefaultEncoding('utf8');
    createInterface({ input: child.stdout }).on('line', (line) => {
      const path = line.trim();
      const done = this.waiting.get(path);
      if (done) done();
    });
    // O Piper loga no stderr a cada fala: só no debug.
    child.stderr.on('data', (d: Buffer) => this.log.debug({ piper: this.voice.model, msg: d.toString('utf8').trim().slice(0, 300) }, 'voz: piper'));
    // Só o processo atual derruba a fala em curso: o que foi fechado (prazo, teto) sai depois, quando
    // outro já pode estar falando.
    child.on('exit', (code) => {
      const current = this.child === child;
      if (current) this.child = null;
      if (current) this.onExit?.();
      this.log.warn({ piper: this.voice.model, code }, 'voz: processo do Piper saiu');
    });
    child.on('error', (err) => {
      const current = this.child === child;
      if (current) this.child = null;
      this.log.warn({ err, piper: this.voice.model }, 'voz: Piper não abriu');
      if (current) this.onExit?.();
    });
    // O Piper morreu por fora (EPIPE na escrita): sem este ouvinte, o erro do stream derruba o motor
    // (revisão do PR 118, B6). A fala em curso falha e a próxima abre outro processo.
    child.stdin.on('error', (err) => {
      const current = this.child === child;
      if (current) this.child = null;
      this.log.warn({ err, piper: this.voice.model }, 'voz: a entrada do Piper fechou');
      if (current) this.onExit?.();
      if (child.exitCode === null) child.kill();
    });
    this.child = child;
    return child;
  }

  /** Sintetiza `text` em `outPath` (uma fala por vez por processo). */
  synth(text: string, outPath: string): Promise<void> {
    this.pending += 1;
    const run = this.chain.then(() => this.one(text, outPath)).finally(() => {
      this.pending -= 1;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async one(text: string, outPath: string): Promise<void> {
    this.lastUsed = Date.now();
    const child = this.ensure();
    let settled = false;
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        settled = true;
        this.waiting.delete(outPath);
        // Processo travado não fica preso na fila: fecha, e a próxima fala abre outro (revisão do PR 118).
        this.log.warn({ piper: this.voice.model }, 'voz: Piper passou do prazo; processo fechado');
        this.close();
        reject(new Error('piper_timeout'));
      }, this.timeoutMs);
      const ok = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiting.delete(outPath);
        resolve();
      };
      this.waiting.set(outPath, ok);
      this.onExit = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiting.delete(outPath);
        reject(new Error('piper_exited'));
      };
      // Reserva: o arquivo parou de crescer.
      void (async () => {
        let last = -1;
        while (!settled) {
          await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
          const size = await stat(outPath).then((s) => s.size).catch(() => -1);
          if (size > 44 && size === last) return ok();
          last = size;
        }
      })();
    });
    if (this.child !== child || !child.stdin.writable) {
      // Morreu entre abrir e escrever: a fala falha (o `finished` rejeita), sem escrever no pipe fechado.
      this.child = this.child === child ? null : this.child;
      this.onExit?.();
    } else {
      child.stdin.write(`${JSON.stringify({ text, output_file: outPath })}\n`, (err) => {
        if (err && this.child === child) this.child = null;
        if (err) this.onExit?.();
      });
    }
    await finished;
  }

  close(): void {
    if (this.child && this.child.exitCode === null) this.child.kill();
    this.child = null;
  }
}

/** Processos por variação de voz, no máximo `maxProcs` vivos (o menos usado fecha). */
export class PiperPool {
  private procs = new Map<string, PiperProcess>();

  constructor(
    private readonly cmd: PiperCommand,
    private readonly maxProcs: number,
    private readonly log: Pick<Logger, 'warn' | 'info' | 'debug'>,
    private readonly timeoutMs = PIPER_LINE_TIMEOUT_MS,
  ) {}

  get size(): number {
    return this.procs.size;
  }

  synth(v: PiperVoice, text: string, outPath: string): Promise<void> {
    const key = `${v.model}|${v.length_scale}|${v.noise_scale}|${v.noise_w}`;
    let p = this.procs.get(key);
    if (!p) {
      if (this.procs.size >= this.maxProcs) {
        // Fecha o ocioso usado há mais tempo; com todos ocupados, passa do teto por um instante.
        const idle = [...this.procs.entries()].filter(([, x]) => x.pending === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        if (idle) {
          idle[1].close();
          this.procs.delete(idle[0]);
        }
      }
      p = new PiperProcess(this.cmd, v, this.log, this.timeoutMs);
      this.procs.set(key, p);
    }
    return p.synth(text, outPath);
  }

  close(): void {
    for (const p of this.procs.values()) p.close();
    this.procs.clear();
  }
}
