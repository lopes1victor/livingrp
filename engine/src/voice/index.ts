import { join, resolve } from 'node:path';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Pool } from '../db.js';
import type { AiBudget } from '../domain/agent/budget/AiBudget.js';
import { CircuitBreaker } from '../domain/agent/parser/llm/CircuitBreaker.js';
import { loadLlmEnv } from '../domain/agent/parser/llm/config.js';
import type { LlmMessagesClient } from '../domain/agent/parser/llm/LlmIntentParser.js';
import { VOICE_CAPABILITY, type VoiceDeps } from '../http/routes/bridge-voice.js';
import { LlmOptionJudge } from './match.js';
import { PiperPool, type PiperCommand } from './piper.js';
import { VoiceService } from './tts.js';
import type { Sex } from './voices.js';
import { WhisperClient } from './whisper.js';

export type VoiceConfig = Pick<
  Config,
  | 'LW_VOICE_PIPER_EXE'
  | 'LW_VOICE_PIPER_VOICES_DIR'
  | 'LW_VOICE_PIPER_VOICES'
  | 'LW_VOICE_PIPER_MAX_PROCS'
  | 'LW_VOICE_CACHE_DIR'
  | 'LW_VOICE_PREGEN_DIR'
  | 'LW_VOICE_FEMALE_FALLBACK'
  | 'LW_VOICE_WHISPER_URL'
  | 'LW_VOICE_WHISPER_TIMEOUT_MS'
>;

/**
 * A ponte declara `voice` (LW_BRIDGE_CAPABILITIES)? Sem ela, grava o alerta voice.unsupported e a voz
 * fica desligada (a fala segue só com legenda).
 */
export async function ensureVoiceSupport(client: Pick<Pool, 'query'>, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(VOICE_CAPABILITY)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('voice.unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: VOICE_CAPABILITY })],
  );
  return false;
}

/** O comando do Piper a partir do env (null sem o executável: só pré-gerado e cache). */
export function piperCommandFrom(config: Pick<VoiceConfig, 'LW_VOICE_PIPER_EXE' | 'LW_VOICE_PIPER_VOICES_DIR'>): PiperCommand | null {
  const exe = config.LW_VOICE_PIPER_EXE;
  if (!exe) return null;
  const dir = config.LW_VOICE_PIPER_VOICES_DIR;
  return { command: exe, modelPath: (model) => (dir ? join(dir, `${model}.onnx`) : `${model}.onnx`) };
}

export function createVoiceService(
  config: VoiceConfig,
  deps: { pool?: Pick<Pool, 'query'>; logger: Pick<Logger, 'warn' | 'info' | 'debug'>; piperCommand?: PiperCommand | null },
): VoiceService {
  const cmd = deps.piperCommand !== undefined ? deps.piperCommand : piperCommandFrom(config);
  const pool = deps.pool;
  return new VoiceService({
    piper: cmd ? new PiperPool(cmd, config.LW_VOICE_PIPER_MAX_PROCS, deps.logger) : null,
    models: config.LW_VOICE_PIPER_VOICES,
    cacheDir: resolve(config.LW_VOICE_CACHE_DIR),
    pregenDir: resolve(config.LW_VOICE_PREGEN_DIR),
    femaleFallback: config.LW_VOICE_FEMALE_FALLBACK,
    ...(pool
      ? {
          sexOfCitizen: async (id: string): Promise<Sex | null> => {
            const { rows } = await pool.query<{ sex: string | null }>('SELECT sex FROM citizens WHERE id = $1', [id]);
            const sex = rows[0]?.sex;
            return sex === 'm' || sex === 'f' ? sex : null;
          },
        }
      : {}),
    log: deps.logger,
  });
}

/** As dependências das rotas de voz (runtime). O juiz por LLM só existe com o LLM ligado. */
export function createVoiceDeps(
  config: VoiceConfig,
  deps: { pool: Pool; logger: Logger; env: NodeJS.ProcessEnv; budget: AiBudget; llmClient?: LlmMessagesClient },
): VoiceDeps {
  const tts = createVoiceService(config, { pool: deps.pool, logger: deps.logger });
  const stt = new WhisperClient({ url: config.LW_VOICE_WHISPER_URL, timeoutMs: config.LW_VOICE_WHISPER_TIMEOUT_MS });
  const llm = loadLlmEnv(deps.env);
  const judge =
    llm.enabled && deps.llmClient ? new LlmOptionJudge(deps.llmClient, llm.settings.llm, deps.budget, new CircuitBreaker(llm.settings.breaker), deps.logger) : null;
  return {
    tts,
    stt,
    judge,
    playerCitizenId: async (citizenid) => {
      const { rows } = await deps.pool.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'player' AND qbox_citizenid = $1`, [citizenid]);
      return rows[0]?.id ?? null;
    },
  };
}
