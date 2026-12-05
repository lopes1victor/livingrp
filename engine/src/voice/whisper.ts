import { wavInfo } from './wav.js';

/**
 * Cliente do whisper-server (whisper.cpp, voz no jogo): POST /inference multipart com o WAV no
 * campo `file` e `response_format=text`. O servidor sobe com o idioma fixo (`-l pt`) pelo
 * tools/dev-up.ps1; ~0,9 s por frase na GPU do Dell.
 */

/** Áudio mais longo que isso não vai para o Whisper (o push-to-talk corta antes). */
export const MAX_UTTERANCE_MS = 20_000;
/** Menos que isso é clique no botão, não fala. */
export const MIN_UTTERANCE_MS = 250;
/** O vocabulário da cena é curto de propósito: prompt longo puxa o Whisper a repetir o prompt. */
export const MAX_PROMPT_CHARS = 200;

export type TranscribeResult = { ok: true; text: string; audio_ms: number } | { ok: false; reason: 'bad_audio' | 'too_short' | 'too_long' | 'stt_unavailable' | 'stt_timeout' | 'empty' };

export interface WhisperOptions {
  url: string;
  timeoutMs: number;
  /** Para os testes. */
  fetch?: typeof fetch;
}

/**
 * Marcas que o Whisper escreve no lugar de fala ("[BLANK_AUDIO]", "(música)", "[risos]"):
 * fora do texto. Sobrando só isso, a fala é vazia.
 */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class WhisperClient {
  private readonly fetch: typeof fetch;

  constructor(private readonly opts: WhisperOptions) {
    this.fetch = opts.fetch ?? fetch;
  }

  /**
   * prompt: o vocabulário da cena (as opções na tela, "sim" e "não" na confirmação), que puxa o Whisper
   * para as palavras esperadas (revisão do PR 118, nota 3: um "Sim." curto virava "Até a próxima!").
   */
  async transcribe(wav: Buffer, opts: { prompt?: string | undefined } = {}): Promise<TranscribeResult> {
    const info = wavInfo(wav);
    if (!info || info.dataBytes === 0) return { ok: false, reason: 'bad_audio' };
    if (info.ms < MIN_UTTERANCE_MS) return { ok: false, reason: 'too_short' };
    if (info.ms > MAX_UTTERANCE_MS) return { ok: false, reason: 'too_long' };

    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'fala.wav');
    form.append('response_format', 'text');
    form.append('temperature', '0');
    if (opts.prompt) form.append('prompt', opts.prompt.slice(0, MAX_PROMPT_CHARS));
    const url = new URL('/inference', this.opts.url).toString();
    let res: Response;
    try {
      res = await this.fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(this.opts.timeoutMs) });
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'stt_timeout' : 'stt_unavailable' };
    }
    if (!res.ok) return { ok: false, reason: 'stt_unavailable' };
    const text = cleanTranscript(await res.text());
    if (text === '') return { ok: false, reason: 'empty' };
    return { ok: true, text, audio_ms: Math.round(info.ms) };
  }
}
