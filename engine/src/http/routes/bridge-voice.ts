import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CONFIDENT, PLAUSIBLE, classifyConfirm, isCancel, matchOption, spokenLabel, type OptionJudge, type PromptOption } from '../../voice/match.js';
import type { VoiceService } from '../../voice/tts.js';
import type { WhisperClient } from '../../voice/whisper.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

/** Capacidade da ponte para a voz no jogo (LW_BRIDGE_CAPABILITIES). */
export const VOICE_CAPABILITY = 'voice';

/** O corpo de uma fala gravada (20 s de WAV 16 kHz mono em base64 ≈ 0,85 MB) passa do 1 MB padrão. */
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
export const confirmLine = (label: string) => `O senhor quer dizer: ${spokenLabel(label)}?`;

/** Decide o que fazer com a fala transcrita (sem HTTP: testável direto). */
export async function interpretUtterance(
  text: string,
  b: Pick<z.infer<typeof utteranceBody>, 'prompt' | 'confirming'>,
  ctx: { judge?: OptionJudge | null; citizenId?: string | null },
): Promise<UtteranceResult> {
  const prompt = b.prompt;
  if (!prompt) return { kind: 'say', text };
  const options: PromptOption[] = prompt.options;
  if (isCancel(text)) return { kind: 'cancel', text, prompt_id: prompt.prompt_id };

  const confirming = b.confirming && b.confirming.prompt_id === prompt.prompt_id && options.some((o) => o.id === b.confirming!.option) ? b.confirming : null;
  if (confirming) {
    const answer = classifyConfirm(text);
    if (answer === 'yes') return { kind: 'choice', text, prompt_id: prompt.prompt_id, option: confirming.option, confidence: 1, by: 'confirm' };
    if (answer === 'no') {
      // "Não, a segunda": vale a outra opção, se for clara; senão pede de novo.
      const other = await matchOption(text, options.filter((o) => o.id !== confirming.option), { ...ctx, ...(prompt.title ? { title: prompt.title } : {}) });
      if (other.option && other.confidence >= CONFIDENT) return { kind: 'choice', text, prompt_id: prompt.prompt_id, option: other.option, confidence: other.confidence, by: other.by };
      return { kind: 'unclear', text, reason: 'confirm_denied', line: 'Então qual é a sua escolha?' };
    }
    // Nem sim nem não: a fala vale como nova tentativa.
  }

  const m = await matchOption(text, options, { ...ctx, ...(prompt.title ? { title: prompt.title } : {}) });
  if (m.option && m.confidence >= CONFIDENT) return { kind: 'choice', text, prompt_id: prompt.prompt_id, option: m.option, confidence: m.confidence, by: m.by };
  if (m.option && m.confidence >= PLAUSIBLE) {
    const label = options.find((o) => o.id === m.option)!.label;
    return { kind: 'confirm', text, prompt_id: prompt.prompt_id, option: m.option, confidence: m.confidence, line: confirmLine(label) };
  }
  return { kind: 'unclear', text, reason: 'no_match', line: REPEAT_LINE };
}

/**
 * Voz no jogo (capacidade `voice`; só registrado com LW_VOICE_ENABLED e `voice` em
 * LW_BRIDGE_CAPABILITIES). Exige o token da ponte; o áudio passa pela ponte, o motor não fica exposto.
 *  - POST /v1/bridge/voice/render { speaker, text } → { id, ms, mime, audio_b64, source } | { audio: null, reason }
 *  - POST /v1/bridge/voice/utterance { citizenid, audio_b64, prompt?, confirming? } → UtteranceResult
 */
export async function bridgeVoiceRoutes(app: FastifyInstance, opts: { token: string; deps: VoiceDeps }): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.post('/voice/render', async (request, reply) => {
    const b = renderBody.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    const r = await opts.deps.tts.render(b.data.speaker, b.data.text);
    if (!r.ok) return { audio: null, reason: r.reason, ...(r.id ? { id: r.id } : {}) };
    return { id: r.id, ms: Math.round(r.ms), mime: 'audio/wav', audio_b64: r.wav.toString('base64'), source: r.source };
  });

  app.post('/voice/utterance', { bodyLimit: VOICE_BODY_LIMIT }, async (request, reply) => {
    const b = utteranceBody.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    const wav = Buffer.from(b.data.audio_b64, 'base64');
    const t = await opts.deps.stt.transcribe(wav);
    if (!t.ok) return { kind: 'unclear', text: null, reason: t.reason } satisfies UtteranceResult;
    const citizenId = b.data.prompt && opts.deps.judge && opts.deps.playerCitizenId ? await opts.deps.playerCitizenId(b.data.citizenid).catch(() => null) : null;
    const result = await interpretUtterance(t.text, b.data, { judge: opts.deps.judge ?? null, citizenId });
    request.log.info({ citizenid: b.data.citizenid, kind: result.kind, audio_ms: t.audio_ms, chars: t.text.length }, 'voz: fala do jogador');
    return result;
  });
}
