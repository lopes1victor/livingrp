import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { VoiceService } from './tts.js';
import { kokoroSynth, kokoroWorkerSynth, type KokoroProcess } from './kokoro.js';
import { audioId, speakerKey, spokenText, voiceFor, type Speaker } from './voices.js';

export { kokoroArgv } from './kokoro.js';

/**
 * Lote de falas pré-geradas (voz no jogo): prólogo, diálogos de rua e falas fixas. As vozes do
 * Kokoro (Dora, Alex, Santa) levam 2 a 4 s por frase na CPU: pré-geradas, saem na hora junto da
 * legenda (sem elas, o motor gera em segundo plano e o áudio chega depois); as vozes Piper saem do
 * mesmo VoiceService do motor. Tudo vai para LW_VOICE_PREGEN_DIR/<id>.wav, o
 * mesmo id que o motor calcula na hora (hash de voz + texto): a fala de roteiro acha o arquivo.
 *
 * O Kokoro roda pelo comando de LW_VOICE_KOKORO_CMD (kokoro.ts). O nome de personagem de roteiro vira o
 * id do cidadão quando ele existe (resolveSpeaker): o lote e o motor chegam ao mesmo id.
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
  /** O worker persistente (LW_VOICE_KOKORO_WORKER): o modelo carrega uma vez para o lote todo. */
  kokoroWorker?: KokoroProcess | null;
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
      if (voice.engine === 'kokoro') {
        if (opts.kokoroWorker) await kokoroWorkerSynth(opts.kokoroWorker, voice, text, final, opts.pregenDir);
        else await kokoroSynth(opts.kokoroCmd, voice, text, final, opts.pregenDir, opts.kokoroTimeoutMs ?? 120_000);
      }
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
