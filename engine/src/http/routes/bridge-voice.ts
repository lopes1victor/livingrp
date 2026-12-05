import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CONFIDENT,
  ORDINAL_MIXED,
  PLAUSIBLE,
  cancelThenNew,
  classifyConfirm,
  correctionOrdinal,
  isCancel,
  matchOption,
  ordinalChoice,
  spokenLabel,
  withoutCancel,
  withoutLeadingNo,
  type OptionJudge,
  type OptionMatch,
  type PromptOption,
} from '../../voice/match.js';
import type { VoiceService } from '../../voice/tts.js';
import { wavInfo } from '../../voice/wav.js';
import type { WhisperClient } from '../../voice/whisper.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

/** Capacidade da ponte para a voz no jogo (LW_BRIDGE_CAPABILITIES). */
export const VOICE_CAPABILITY = 'voice';

/** O corpo de uma fala gravada (WAV 16 kHz mono 16 bits, até ~35 s em base64) pode passar do 1 MB padrão. */
export const VOICE_BODY_LIMIT = 2 * 1024 * 1024;

export interface VoiceDeps {
  tts: VoiceService;
  stt: WhisperClient;
  /** Juiz por LLM das escolhas (opcional). */
  judge?: OptionJudge | null;
  /** UUID do cidadão do jogador (orçamento do juiz). */
  playerCitizenId?: (citizenid: string) => Promise<string | null>;
}

const citizenid = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const optionId = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);
const option = z.object({ id: optionId, label: z.string().min(1).max(300) });

const renderBody = z.object({
  speaker: z.object({
    citizen_id: z.guid().optional(),
    name: z.string().min(1).max(80).optional(),
    sex: z.enum(['m', 'f']).optional(),
  }),
  text: z.string().min(1).max(600),
});

const utteranceBody = z.object({
  citizenid,
  audio_b64: z.string().min(8).max(1_500_000),
  prompt: z
    .object({ prompt_id: optionId, title: z.string().max(120).optional(), options: z.array(option).min(1).max(3) })
    .optional(),
  /** Resposta à pergunta "O senhor quer dizer: X?" (a ponte guarda a pendência). */
  confirming: z.object({ prompt_id: optionId, option: optionId }).optional(),
});

export type UtteranceResult =
  | { kind: 'say'; text: string }
  | { kind: 'choice'; text: string; prompt_id: string; option: string; confidence: number; by: 'rules' | 'llm' | 'confirm' }
  | { kind: 'confirm'; text: string; prompt_id: string; option: string; confidence: number; line: string }
  | { kind: 'cancel'; text: string; prompt_id: string }
  | { kind: 'unclear'; text: string | null; reason: string; line?: string };

const REPEAT_LINE = 'Desculpe, não entendi. Pode repetir?';
const WHICH_LINE = 'Então qual é a sua escolha?';
export const confirmLine = (label: string) => `O senhor quer dizer: ${spokenLabel(label)}?`;

/**
 * O vocabulário da cena para o Whisper (nota 3 da revisão): na confirmação, o sim e o não; numa escolha,
 * os rótulos falados das opções. Sem escolha aberta, nada (a conversa livre não é puxada).
 */
export function sttPrompt(b: Pick<z.infer<typeof utteranceBody>, 'prompt' | 'confirming'>): string | undefined {
  if (!b.prompt) return undefined;
  const labels = b.prompt.options.map((o) => spokenLabel(o.label)).join(' ');
  return b.confirming ? `Sim, senhor. Isso. Pode. Não. ${labels}` : `${labels} A primeira. A segunda. A última.`;
}

/** Decide o que fazer com a fala transcrita (sem HTTP: testável direto). */
export async function interpretUtterance(
  text: string,
  b: Pick<z.infer<typeof utteranceBody>, 'prompt' | 'confirming'>,
  ctx: { judge?: OptionJudge | null; citizenId?: string | null },
): Promise<UtteranceResult> {
  const prompt = b.prompt;
  if (!prompt) return { kind: 'say', text };
  const options: PromptOption[] = prompt.options;
  const pid = prompt.prompt_id;
  const mctx = { ...ctx, ...(prompt.title ? { title: prompt.title } : {}) };
  const decide = (m: OptionMatch): UtteranceResult => {
    // "Não quero a segunda", "A segunda não": a opção apontada é a negada; o NPC pergunta qual é (B4).
    if (m.ordinal === 'negated') return { kind: 'unclear', text, reason: 'negated_ordinal', line: WHICH_LINE };
    // "Não quero vetar o projeto": nem veta nem pergunta "Vetar o projeto?" (R3); o NPC pergunta qual é.
    if (m.negated) return { kind: 'unclear', text, reason: 'negated_option', line: WHICH_LINE };
    if (m.option && m.confidence >= CONFIDENT) return { kind: 'choice', text, prompt_id: pid, option: m.option, confidence: m.confidence, by: m.by };
    if (m.option && m.confidence >= PLAUSIBLE) {
      const label = options.find((o) => o.id === m.option)!.label;
      return { kind: 'confirm', text, prompt_id: pid, option: m.option, confidence: m.confidence, line: confirmLine(label) };
    }
    return { kind: 'unclear', text, reason: 'no_match', line: REPEAT_LINE };
  };

  if (isCancel(text)) {
    // "Esquece a primeira, quero vetar": o que vem junto do "esquece" pode ser outra escolha. A opção
    // apontada pelo ordinal é a descartada; o resto casa por palavras (revisão do PR 118).
    const rest = withoutCancel(text);
    // "Esquece, quero a segunda": a segunda é a escolha nova; o NPC pergunta antes (é a mudança de ideia).
    const fresh = cancelThenNew(text) ? ordinalChoice(rest, options.length) : null;
    if (fresh && !fresh.negated) return decide({ option: options[fresh.index]!.id, confidence: ORDINAL_MIXED, by: 'rules' });
    const dropped = fresh ? null : ordinalChoice(rest, options.length);
    const others = dropped ? options.filter((_, i) => i !== dropped.index) : options;
    if (rest !== '' && others.length > 0) {
      const m = await matchOption(rest, others, { ...mctx, ordinals: false });
      if (m.option && m.confidence >= PLAUSIBLE) return decide(m);
    }
    return { kind: 'cancel', text, prompt_id: pid };
  }

  const confirming = b.confirming && b.confirming.prompt_id === pid && options.some((o) => o.id === b.confirming!.option) ? b.confirming : null;
  if (confirming) {
    const answer = classifyConfirm(text);
    // O ordinal se resolve sobre a lista ORIGINAL (a da tela), não sobre a lista sem a opção negada
    // (revisão do PR 118, B2): "Não, a segunda" é a segunda da tela. Só essa forma corrige (B4): "não" no
    // começo, separado por pontuação. "Não quero a segunda" e "A segunda não" negam a opção.
    const ord = correctionOrdinal(text, options.length) ?? ordinalChoice(text, options.length);
    if (ord?.negated) return { kind: 'unclear', text, reason: 'negated_ordinal', line: WHICH_LINE };
    if (ord) {
      const picked = options[ord.index]!.id;
      if (picked === confirming.option) {
        // "pode ser a segunda?" com a segunda pendente é sim; "não, a segunda" com ela pendente não é nada claro.
        if (answer === 'no') return { kind: 'unclear', text, reason: 'confirm_denied', line: WHICH_LINE };
        return { kind: 'choice', text, prompt_id: pid, option: picked, confidence: 1, by: 'confirm' };
      }
      return decide({ option: picked, confidence: ord.pure ? 0.95 : ORDINAL_MIXED, by: 'rules' });
    }
    if (answer === 'yes') return { kind: 'choice', text, prompt_id: pid, option: confirming.option, confidence: 1, by: 'confirm' };
    if (answer === 'no') {
      // "Não, a de segurança": vale a outra opção, se for clara pelas palavras (sem o "não" do começo, que
      // é a resposta à pergunta); senão pede de novo.
      const other = await matchOption(withoutLeadingNo(text), options.filter((o) => o.id !== confirming.option), { ...mctx, ordinals: false });
      if (other.option && other.confidence >= CONFIDENT) return { kind: 'choice', text, prompt_id: pid, option: other.option, confidence: other.confidence, by: other.by };
      return { kind: 'unclear', text, reason: 'confirm_denied', line: WHICH_LINE };
    }
    // Nem sim nem não: a fala vale como nova tentativa.
  }

  return decide(await matchOption(text, options, mctx));
}

/**
 * Voz no jogo (capacidade `voice`; só registrado com LW_VOICE_ENABLED e `voice` em
 * LW_BRIDGE_CAPABILITIES). Exige o token da ponte; o áudio passa pela ponte, o motor não fica exposto.
 *  - POST /v1/bridge/voice/render { speaker, text } → { id, ms, mime, audio_b64, source } | { audio: null, reason, id?, retry_ms?, wait_ms? }
 *  - POST /v1/bridge/voice/utterance { citizenid, audio_b64, prompt?, confirming? } → UtteranceResult
 */
export async function bridgeVoiceRoutes(app: FastifyInstance, opts: { token: string; deps: VoiceDeps }): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.post('/voice/render', async (request, reply) => {
    const b = renderBody.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    const r = await opts.deps.tts.render(b.data.speaker, b.data.text);
    if (!r.ok) return { audio: null, reason: r.reason, ...(r.id ? { id: r.id } : {}), ...(r.retry_ms ? { retry_ms: r.retry_ms } : {}), ...(r.wait_ms ? { wait_ms: r.wait_ms } : {}) };
    return { id: r.id, ms: Math.round(r.ms), mime: 'audio/wav', audio_b64: r.wav.toString('base64'), source: r.source };
  });

  app.post('/voice/utterance', { bodyLimit: VOICE_BODY_LIMIT }, async (request, reply) => {
    const b = utteranceBody.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    const wav = Buffer.from(b.data.audio_b64, 'base64');
    // O gravador da NUI manda WAV 16 kHz mono 16 bits (o que o Whisper espera): outro formato é recusado.
    const info = wavInfo(wav);
    if (!info) return { kind: 'unclear', text: null, reason: 'bad_audio' } satisfies UtteranceResult;
    if (info.sampleRate !== 16_000 || info.channels !== 1 || info.bitsPerSample !== 16) {
      request.log.warn({ citizenid: b.data.citizenid, rate: info.sampleRate, channels: info.channels, bits: info.bitsPerSample }, 'voz: fala em formato inesperado');
      return { kind: 'unclear', text: null, reason: 'bad_format' } satisfies UtteranceResult;
    }
    const t = await opts.deps.stt.transcribe(wav, { prompt: sttPrompt(b.data) });
    if (!t.ok) return { kind: 'unclear', text: null, reason: t.reason } satisfies UtteranceResult;
    const citizenId = b.data.prompt && opts.deps.judge && opts.deps.playerCitizenId ? await opts.deps.playerCitizenId(b.data.citizenid).catch(() => null) : null;
    const result = await interpretUtterance(t.text, b.data, { judge: opts.deps.judge ?? null, citizenId });
    request.log.info({ citizenid: b.data.citizenid, kind: result.kind, audio_ms: t.audio_ms, chars: t.text.length }, 'voz: fala do jogador');
    return result;
  });
}
