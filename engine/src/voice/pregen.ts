import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { VoiceService } from './tts.js';
import { audioId, speakerKey, spokenText, voiceFor, type KokoroVoice, type Speaker } from './voices.js';
import { wavInfo } from './wav.js';

/**
 * Lote de falas pré-geradas (voz no jogo): prólogo, diálogos de rua e falas fixas. As vozes
 * femininas (Dora) saem do Kokoro, que leva 2 a 4 s por frase na CPU e por isso só roda aqui; as
 * vozes Piper saem do mesmo VoiceService do motor. Tudo vai para LW_VOICE_PREGEN_DIR/<id>.wav, o
 * mesmo id que o motor calcula na hora (hash de voz + texto): a fala de roteiro acha o arquivo.
 *
 * O Kokoro roda por um comando configurável (LW_VOICE_KOKORO_CMD), com os marcadores {voice},
 * {text_file} e {out}; ex.: `node D:/LivingWorld/tts/kokoro/gen.mjs --voice {voice} --text-file {text_file} --out {out}`.
 */

export const ManifestLine = z.object({
  speaker: z.object({ citizen_id: z.string().optional(), name: z.string().min(1).max(80).optional(), sex: z.enum(['m', 'f']).optional() }),
  text: z.string().min(1).max(600),
});
export type ManifestLine = z.infer<typeof ManifestLine>;

/** Manifesto em JSON (lista ou { lines: [...] }) ou JSONL. */
export function parseManifest(raw: string): ManifestLine[] {
  const trimmed = raw.trim();
  let items: unknown[];
  if (trimmed.startsWith('[') || trimmed.startsWith('{"lines"') || trimmed.startsWith('{ "lines"')) {
    const parsed: unknown = JSON.parse(trimmed);
    items = Array.isArray(parsed) ? parsed : ((parsed as { lines?: unknown[] }).lines ?? []);
  } else {
    items = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('//'))
      .map((l) => JSON.parse(l) as unknown);
  }
  return items.map((it, i) => {
    const r = ManifestLine.safeParse(it);
    if (!r.success) throw new Error(`manifesto: linha ${i + 1} inválida: ${r.error.issues.map((x) => x.message).join('; ')}`);
    return r.data;
  });
}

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

const exists = (p: string) => stat(p).then(() => true, () => false);

export interface PregenReport {
  total: number;
  generated: number;
  skipped: number;
  failed: { line: number; reason: string }[];
}

export async function runPregen(opts: {
  lines: readonly ManifestLine[];
  service: VoiceService;
  models: readonly string[];
  pregenDir: string;
  kokoroCmd?: string | undefined;
  kokoroTimeoutMs?: number;
  onLine?: (i: number, status: string) => void;
}): Promise<PregenReport> {
  await mkdir(opts.pregenDir, { recursive: true });
  const report: PregenReport = { total: opts.lines.length, generated: 0, skipped: 0, failed: [] };
  for (const [i, line] of opts.lines.entries()) {
    const speaker: Speaker = await opts.service.resolveSpeaker(line.speaker);
    const text = spokenText(line.text);
    const voice = speakerKey(speaker) ? voiceFor(speaker, opts.models) : null;
    if (!voice) {
      report.failed.push({ line: i + 1, reason: 'no_voice' });
      continue;
    }
    const id = audioId(voice, text);
    const final = join(opts.pregenDir, `${id}.wav`);
    if (await exists(final)) {
      report.skipped += 1;
      opts.onLine?.(i, 'skipped');
      continue;
    }
    try {
      if (voice.engine === 'kokoro') await kokoro(voice, text, final, opts);
      else {
        const r = await opts.service.render(speaker, text);
        if (!r.ok) throw new Error(r.reason);
        await writeFile(final, r.wav);
      }
      report.generated += 1;
      opts.onLine?.(i, 'generated');
    } catch (err) {
      report.failed.push({ line: i + 1, reason: err instanceof Error ? err.message : String(err) });
      opts.onLine?.(i, 'failed');
    }
  }
  return report;
}

async function kokoro(voice: KokoroVoice, text: string, final: string, opts: { pregenDir: string; kokoroCmd?: string | undefined; kokoroTimeoutMs?: number }): Promise<void> {
  if (!opts.kokoroCmd) throw new Error('sem LW_VOICE_KOKORO_CMD');
  const tag = randomBytes(4).toString('hex');
  const textFile = join(opts.pregenDir, `.${tag}.txt`);
  const tmp = join(opts.pregenDir, `.${tag}.tmp.wav`);
  await writeFile(textFile, text, 'utf8');
  try {
    await run(kokoroArgv(opts.kokoroCmd, { voice: voice.voice, text_file: textFile, out: tmp }), opts.kokoroTimeoutMs ?? 120_000);
    const info = wavInfo(await readFile(tmp));
    if (!info || info.dataBytes === 0) throw new Error('kokoro: WAV inválido');
    await rename(tmp, final);
  } finally {
    await rm(textFile, { force: true });
    await rm(tmp, { force: true });
  }
}
