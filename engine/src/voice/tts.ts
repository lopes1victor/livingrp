import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import { KOKORO_EST_MS, KOKORO_RETRY_MS, pendingWaitMs, type KokoroLive } from './kokoro.js';
import type { PiperPool } from './piper.js';
import { audioId, baseName, caduVoices, faberVoices, KOKORO_FEMALE, KOKORO_STREET, sexOf, speakerKey, spokenText, voiceFor, type PiperVoice, type Sex, type Speaker, type VoiceChoice } from './voices.js';
import { wavInfo } from './wav.js';

/**
 * Fala de NPC em áudio (voz no jogo). Ordem de busca do áudio de uma fala:
 *  1. pasta pré-gerada (lote do Kokoro e do Piper: prólogo, diálogos de rua, falas fixas);
 *  2. cache em disco (falas já sintetizadas, pelo hash de voz + texto);
 *  3. síntese: o Piper persistente na hora; o Kokoro (Dora, Alex, Santa), 2 a 4 s por fala na CPU, em
 *     segundo plano (KokoroLive): a resposta é `pending` com o id, a ponte mostra a legenda na hora e
 *     pede de novo; o WAV cai no cache com o mesmo id.
 *
 * Cada personagem tem uma voz só (decisão do produto no PR 118): a voz do Kokoro nunca é trocada pelo
 * Faber, e mulher nunca fica sem voz quando o Kokoro existe.
 */

/** Fala mais longa que isso não vira áudio (legenda só): o balão do jogo também corta. */
export const MAX_SPOKEN_CHARS = 400;

export type RenderSource = 'pregen' | 'cache' | 'synth';
export type RenderFailure =
  | 'empty_text'
  | 'too_long'
  | 'no_speaker'
  | 'no_voice'
  | 'pending'
  | 'kokoro_unavailable'
  | 'kokoro_busy'
  | 'piper_unavailable'
  | 'synth_failed'
  | 'bad_audio';

export type RenderResult =
  | { ok: true; id: string; ms: number; wav: Buffer; source: RenderSource; voice: VoiceChoice }
  /** pending: retry_ms = quando pedir de novo; wait_ms = até quando esperar (pela fila do Kokoro, B5). */
  | { ok: false; reason: RenderFailure; id?: string; retry_ms?: number; wait_ms?: number };

/** Elenco pelo banco: o sexo e se é do elenco principal (papel em gov_staff ou mandato de assessor). */
export interface CastInfo {
  sex: Sex | null;
  main: boolean;
}

export interface VoiceServiceOptions {
  /** Pool do Piper; null sem LW_VOICE_PIPER_EXE (só o que estiver pré-gerado ou em cache). */
  piper: PiperPool | null;
  /** Modelos Piper (LW_VOICE_PIPER_VOICES). */
  models: readonly string[];
  cacheDir: string;
  pregenDir: string;
  /** Kokoro na hora; null sem LW_VOICE_KOKORO_CMD (aí só o pré-gerado e o cache). */
  kokoro?: KokoroLive | null;
  /** Sexo e papel do cidadão pelo id. */
  castOf?: (citizenId: string) => Promise<CastInfo | null>;
  /** O cidadão de um personagem de roteiro pelo primeiro nome ("roberto" -> o chefe da segurança). */
  scriptCitizen?: (firstName: string) => Promise<string | null>;
  log: Pick<Logger, 'warn' | 'info' | 'debug'>;
}

export class VoiceService {
  private inflight = new Map<string, Promise<RenderResult>>();
  private dirsReady: Promise<void> | null = null;

  constructor(private readonly opts: VoiceServiceOptions) {}

  /**
   * Quem fala, canônico (revisão do PR 118, B3): o nome de roteiro com cidadão vira o id dele (a fala de
   * roteiro "Roberto" e a fala da IA do Roberto Siqueira têm a mesma chave e a mesma voz), e o papel no
   * banco diz se é do elenco principal. O sexo do pedido vale mais que o do banco.
   */
  async resolveSpeaker(s: Speaker): Promise<Speaker> {
    let out: Speaker = { ...s };
    if (!out.citizen_id && out.name && this.opts.scriptCitizen) {
      const first = baseName(out.name).split(/\s+/)[0]!.toLowerCase();
      const id = first ? await this.opts.scriptCitizen(first).catch(() => null) : null;
      if (id) out = { ...out, citizen_id: id };
    }
    if (out.citizen_id && this.opts.castOf) {
      const cast = await this.opts.castOf(out.citizen_id).catch(() => null);
      if (cast) {
        out.main = cast.main;
        if (out.sex !== 'm' && out.sex !== 'f' && cast.sex) out.sex = cast.sex;
      }
    }
    if (out.sex !== 'm' && out.sex !== 'f') {
      const byName = sexOf(out);
      if (byName) out.sex = byName;
    }
    return out;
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
      // A mesma voz, só que depois: nunca o Faber no lugar (cada personagem tem uma voz só).
      const live = this.opts.kokoro;
      if (!live) return { ok: false, reason: 'kokoro_unavailable', id };
      const state = live.request(id, voice, text);
      if (state === 'pending') return { ok: false, reason: 'pending', id, retry_ms: KOKORO_RETRY_MS, wait_ms: pendingWaitMs(live.etaMs(id) ?? KOKORO_EST_MS) };
      return { ok: false, reason: state === 'failed' ? 'synth_failed' : 'kokoro_busy', id };
    }
    return this.renderPiper(voice, text);
  }

  /**
   * Aquece no boot: o Piper do Faber (elenco) e do Cadu (rua), um processo por variação com uma fala
   * curta (o primeiro pedido frio leva uns 5 s, mais que o prazo de 3 s da ponte), e o worker do Kokoro
   * com a Dora, o Alex e o Santa (B5). Devolve quantas vozes ficaram prontas.
   */
  async warm(): Promise<{ piper: number; kokoro: number }> {
    await this.ensureDirs();
    const [piper, kokoro] = await Promise.all([this.warmPiper(), this.opts.kokoro ? this.opts.kokoro.warm([KOKORO_FEMALE, ...KOKORO_STREET]) : Promise.resolve(0)]);
    return { piper, kokoro };
  }

  private async warmPiper(): Promise<number> {
    const piper = this.opts.piper;
    if (!piper) return 0;
    const done = await Promise.all(
      [...faberVoices(this.opts.models), ...caduVoices(this.opts.models)].map(async (v, i) => {
        const tmp = join(this.opts.cacheDir, `warm-${i}.${randomBytes(4).toString('hex')}.tmp.wav`);
        try {
          await piper.synth(v, 'Pronto.', tmp);
          return true;
        } catch (err) {
          this.opts.log.warn({ err, model: v.model }, 'voz: aquecer o Piper falhou');
          return false;
        } finally {
          await rm(tmp, { force: true }).catch(() => undefined);
        }
      }),
    );
    return done.filter(Boolean).length;
  }

  /**
   * Limpa o cache: apaga temporários velhos, falas sem uso há mais de `maxAgeMs` e, passando de
   * `maxBytes`, as menos usadas (pela data de modificação; o cache só cresce com fala nova).
   */
  async pruneCache(limits: { maxBytes: number; maxAgeMs: number }, now = Date.now()): Promise<{ removed: number; bytes: number }> {
    const dir = this.opts.cacheDir;
    const names = await readdir(dir).catch(() => [] as string[]);
    const files: { path: string; size: number; mtime: number; tmp: boolean }[] = [];
    for (const n of names) {
      if (!n.endsWith('.wav')) continue;
      const st = await stat(join(dir, n)).catch(() => null);
      if (st?.isFile()) files.push({ path: join(dir, n), size: st.size, mtime: st.mtimeMs, tmp: n.includes('.tmp.') });
    }
    const drop = new Set<string>();
    for (const f of files) if ((f.tmp && now - f.mtime > 3_600_000) || (!f.tmp && now - f.mtime > limits.maxAgeMs)) drop.add(f.path);
    let total = files.filter((f) => !drop.has(f.path)).reduce((a, f) => a + f.size, 0);
    for (const f of files.filter((x) => !x.tmp && !drop.has(x.path)).sort((a, b) => a.mtime - b.mtime)) {
      if (total <= limits.maxBytes) break;
      drop.add(f.path);
      total -= f.size;
    }
    let removed = 0;
    for (const p of drop) if (await rm(p, { force: true }).then(() => true, () => false)) removed += 1;
    return { removed, bytes: total };
  }

  /** Uma síntese de fala de espera em segundo plano por vez (o Piper é o mesmo da fala ao vivo). */
  private fillerFilling = false;

  /**
   * Falas de espera (VOZ-02): para cada texto, o áudio já está pronto (pré-gerado ou em cache) na voz deste
   * NPC? Resolve a voz uma vez e confere os arquivos juntos; só olha o disco, nunca espera síntese. Com
   * `fill`, a voz Piper sem o áudio do primeiro texto começa a gerá-lo em segundo plano (uma geração por vez
   * em todo o serviço), para a próxima vez já sair na hora; o Kokoro nunca é gerado aqui (2 a 4 s de CPU por
   * frase não valem uma fala de espera): fica só o que o voice:pregen gerou.
   */
  async fillerAudios(speaker: Speaker, rawTexts: readonly string[], opts: { fill: boolean }): Promise<boolean[]> {
    const none = rawTexts.map(() => false);
    const s = await this.resolveSpeaker(speaker);
    if (!speakerKey(s)) return none;
    const voice = voiceFor(s, this.opts.models);
    if (!voice) return none;
    const texts = rawTexts.map(spokenText);
    const ready = await Promise.all(
      texts.map(async (text) => {
        if (text === '' || text.length > MAX_SPOKEN_CHARS) return false;
        const id = audioId(voice, text);
        for (const [dir, source] of [
          [this.opts.pregenDir, 'pregen'],
          [this.opts.cacheDir, 'cache'],
        ] as const) {
          const st = await stat(join(dir, `${id}.wav`)).catch(() => null);
          if (!st?.isFile() || st.size <= 44) continue;
          if (source === 'cache') void utimes(join(dir, `${id}.wav`), new Date(), new Date()).catch(() => undefined);
          return true;
        }
        return false;
      }),
    );
    const first = texts[0];
    if (opts.fill && first && !ready[0] && voice.engine === 'piper' && this.opts.piper && !this.fillerFilling && first.length <= MAX_SPOKEN_CHARS) {
      this.fillerFilling = true;
      void this.renderPiper(voice, first)
        .catch(() => undefined)
        .finally(() => {
          this.fillerFilling = false;
        });
    }
    return ready;
  }

  /** Piper com a voz dada (o lote de falas de espera gera para cada voz do elenco, sem passar por um NPC). */
  renderPiperVoice(voice: PiperVoice, rawText: string): Promise<RenderResult> {
    return this.renderPiper(voice, spokenText(rawText));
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
      // Fala do cache usada agora: a data marca o uso (a limpeza tira as menos usadas).
      if (source === 'cache') void utimes(join(dir, `${id}.wav`), new Date(), new Date()).catch(() => undefined);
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

  private pruneTimer: NodeJS.Timeout | null = null;

  /** Limpa o cache agora e a cada `everyMs` (o timer não segura o processo; close() para). */
  startCachePrune(limits: { maxBytes: number; maxAgeMs: number }, everyMs: number): void {
    const go = () =>
      void this.pruneCache(limits).then(
        (r) => r.removed > 0 && this.opts.log.info(r, 'voz: cache limpo'),
        (err: unknown) => this.opts.log.warn({ err }, 'voz: limpeza do cache falhou'),
      );
    go();
    this.pruneTimer = setInterval(go, everyMs);
    this.pruneTimer.unref();
  }

  close(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
    this.opts.piper?.close();
    this.opts.kokoro?.close();
  }
}
