import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import type { PiperPool } from './piper.js';
import { audioId, liveFallbackFor, sexOf, speakerKey, spokenText, voiceFor, type PiperVoice, type Sex, type Speaker, type VoiceChoice } from './voices.js';
import { wavInfo } from './wav.js';

/**
 * Fala de NPC em áudio (voz no jogo). Ordem de busca do áudio de uma fala:
 *  1. pasta pré-gerada (lote do Kokoro e do Piper: prólogo, diálogos de rua, falas fixas);
 *  2. cache em disco (falas já sintetizadas, pelo hash de voz + texto);
 *  3. síntese na hora pelo Piper persistente (só vozes Piper; o Kokoro é lento demais na CPU).
 *
 * Voz do Kokoro (Dora, Alex, Santa) só pré-gerada ou em cache; senão, homem fala com o Faber (o
 * padrão do tempo real) e mulher conforme LW_VOICE_FEMALE_FALLBACK: 'none' (só legenda) ou 'piper'.
 */

/** Fala mais longa que isso não vira áudio (legenda só): o balão do jogo também corta. */
export const MAX_SPOKEN_CHARS = 400;

export type RenderSource = 'pregen' | 'cache' | 'synth';
export type RenderFailure = 'empty_text' | 'too_long' | 'no_speaker' | 'no_voice' | 'female_not_pregen' | 'piper_unavailable' | 'synth_failed' | 'bad_audio';

export type RenderResult =
  | { ok: true; id: string; ms: number; wav: Buffer; source: RenderSource; voice: VoiceChoice }
  | { ok: false; reason: RenderFailure; id?: string };

export interface VoiceServiceOptions {
  /** Pool do Piper; null sem LW_VOICE_PIPER_EXE (só o que estiver pré-gerado ou em cache). */
  piper: PiperPool | null;
  /** Modelos Piper (LW_VOICE_PIPER_VOICES). */
  models: readonly string[];
  cacheDir: string;
  pregenDir: string;
  femaleFallback: 'none' | 'piper';
  /** Sexo do cidadão pelo id (citizens.sex). */
  sexOfCitizen?: (citizenId: string) => Promise<Sex | null>;
  log: Pick<Logger, 'warn' | 'info' | 'debug'>;
}

export class VoiceService {
  private inflight = new Map<string, Promise<RenderResult>>();
  private dirsReady: Promise<void> | null = null;

  constructor(private readonly opts: VoiceServiceOptions) {}

  /** Quem fala com o sexo resolvido (o que veio no pedido vale mais que o banco). */
  async resolveSpeaker(s: Speaker): Promise<Speaker> {
    if (s.sex === 'm' || s.sex === 'f') return s;
    if (s.citizen_id && this.opts.sexOfCitizen) {
      const sex = await this.opts.sexOfCitizen(s.citizen_id).catch(() => null);
      if (sex) return { ...s, sex };
    }
    const byName = sexOf(s);
    return byName ? { ...s, sex: byName } : s;
  }

  async render(speaker: Speaker, rawText: string): Promise<RenderResult> {
    const text = spokenText(rawText);
    if (text === '') return { ok: false, reason: 'empty_text' };
    if (text.length > MAX_SPOKEN_CHARS) return { ok: false, reason: 'too_long' };
    const s = await this.resolveSpeaker(speaker);
    const key = speakerKey(s);
    if (!key) return { ok: false, reason: 'no_speaker' };
    const voice = voiceFor(s, this.opts.models);
    if (!voice) return { ok: false, reason: 'no_voice' };

    if (voice.engine === 'kokoro') {
      const id = audioId(voice, text);
      const found = await this.lookup(id, voice);
      if (found) return found;
      const fallback = liveFallbackFor(s, key, this.opts.models, this.opts.femaleFallback);
      if (!fallback) return { ok: false, reason: 'female_not_pregen', id };
      return this.renderPiper(fallback, text);
    }
    return this.renderPiper(voice, text);
  }

  /** Só procura (pré-gerado e cache), sem sintetizar. */
  async lookup(id: string, voice: VoiceChoice): Promise<RenderResult | null> {
    for (const [dir, source] of [
      [this.opts.pregenDir, 'pregen'],
      [this.opts.cacheDir, 'cache'],
    ] as const) {
      const wav = await readFile(join(dir, `${id}.wav`)).catch(() => null);
      if (!wav) continue;
      const info = wavInfo(wav);
      if (!info) {
        this.opts.log.warn({ id, dir }, 'voz: WAV inválido no disco; ignorado');
        continue;
      }
      return { ok: true, id, ms: info.ms, wav, source, voice };
    }
    return null;
  }

  private renderPiper(voice: PiperVoice, text: string): Promise<RenderResult> {
    const id = audioId(voice, text);
    const running = this.inflight.get(id);
    if (running) return running;
    const p = this.lookupOrSynth(id, voice, text).finally(() => this.inflight.delete(id));
    this.inflight.set(id, p);
    return p;
  }

  private async lookupOrSynth(id: string, voice: PiperVoice, text: string): Promise<RenderResult> {
    const found = await this.lookup(id, voice);
    if (found) return found;
    const piper = this.opts.piper;
    if (!piper) return { ok: false, reason: 'piper_unavailable', id };
    await this.ensureDirs();
    const final = join(this.opts.cacheDir, `${id}.wav`);
    const tmp = join(this.opts.cacheDir, `${id}.${randomBytes(4).toString('hex')}.tmp.wav`);
    try {
      await piper.synth(voice, text, tmp);
      const wav = await readFile(tmp);
      const info = wavInfo(wav);
      if (!info || info.dataBytes === 0) {
        await rm(tmp, { force: true });
        return { ok: false, reason: 'bad_audio', id };
      }
      await rename(tmp, final);
      return { ok: true, id, ms: info.ms, wav, source: 'synth', voice };
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      this.opts.log.warn({ err, id, model: voice.model }, 'voz: síntese falhou; fala só com legenda');
      return { ok: false, reason: 'synth_failed', id };
    }
  }

  private ensureDirs(): Promise<void> {
    this.dirsReady ??= mkdir(this.opts.cacheDir, { recursive: true }).then(
      () => undefined,
      (err: unknown) => {
        this.dirsReady = null;
        throw err;
      },
    );
    return this.dirsReady;
  }

  close(): void {
    this.opts.piper?.close();
  }
}
