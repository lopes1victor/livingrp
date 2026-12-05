import { join, resolve } from 'node:path';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Pool } from '../db.js';
import { ADVISOR_PHONES } from '../domain/government/briefing.js';
import { VOICE_CAPABILITY, type VoiceDeps } from '../http/routes/bridge-voice.js';
import { KokoroLive, KokoroProcess, workerArgv } from './kokoro.js';
import type { OptionJudge } from './match.js';
import { PiperPool, type PiperCommand } from './piper.js';
import { VoiceService, type CastInfo } from './tts.js';
import { WhisperClient } from './whisper.js';

export type VoiceConfig = Pick<
  Config,
  | 'LW_VOICE_PIPER_EXE'
  | 'LW_VOICE_PIPER_VOICES_DIR'
  | 'LW_VOICE_PIPER_VOICES'
  | 'LW_VOICE_PIPER_MAX_PROCS'
  | 'LW_VOICE_CACHE_DIR'
  | 'LW_VOICE_PREGEN_DIR'
  | 'LW_VOICE_CACHE_MAX_MB'
  | 'LW_VOICE_CACHE_MAX_DAYS'
  | 'LW_VOICE_KOKORO_CMD'
  | 'LW_VOICE_KOKORO_WORKER'
  | 'LW_VOICE_WHISPER_URL'
  | 'LW_VOICE_WHISPER_TIMEOUT_MS'
>;

/** Papéis do elenco principal em gov_staff (o vice e os secretários vêm do mandato). */
export const MAIN_STAFF_ROLES = ['chefe_seguranca', 'motorista'] as const;
/** Personagens de roteiro que existem no banco: o primeiro nome -> o papel em gov_staff. */
export const SCRIPT_ROLES: Record<string, (typeof MAIN_STAFF_ROLES)[number]> = { roberto: 'chefe_seguranca', carlos: 'motorista' };
const CAST_TTL_MS = 60_000;

/** Elenco pelo banco (com memória curta: toda fala pergunta). */
export function castLookups(pool: Pick<Pool, 'query'>): { castOf: (id: string) => Promise<CastInfo | null>; scriptCitizen: (first: string) => Promise<string | null> } {
  const memo = new Map<string, { at: number; v: unknown }>();
  const cached = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < CAST_TTL_MS) return hit.v as T;
    const v = await load();
    memo.set(key, { at: Date.now(), v });
    return v;
  };
  return {
    castOf: (id) =>
      cached(`c:${id}`, async () => {
        const { rows } = await pool.query<{ sex: string | null; main: boolean }>(
          `SELECT c.sex,
                  (EXISTS (SELECT 1 FROM gov_staff g WHERE g.citizen_id = c.id AND g.valid_to IS NULL AND g.role = ANY($2::text[]))
                   OR EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id AND m.status = 'active' AND m.office_code = ANY($3::text[]))) AS main
             FROM citizens c WHERE c.id = $1`,
          [id, [...MAIN_STAFF_ROLES], Object.keys(ADVISOR_PHONES)],
        );
        const r = rows[0];
        if (!r) return null;
        return { sex: r.sex === 'm' || r.sex === 'f' ? r.sex : null, main: r.main === true };
      }),
    scriptCitizen: (first) => {
      const role = SCRIPT_ROLES[first];
      if (!role) return Promise.resolve(null);
      return cached(`s:${first}`, async () => {
        const { rows } = await pool.query<{ citizen_id: string }>(
          `SELECT g.citizen_id FROM gov_staff g JOIN citizens c ON c.id = g.citizen_id
            WHERE g.valid_to IS NULL AND g.role = $1 AND lower(c.first_name) = $2
            ORDER BY g.slot, g.valid_from LIMIT 1`,
          [role, first],
        );
        return rows[0]?.citizen_id ?? null;
      });
    },
  };
}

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
  deps: {
    pool?: Pick<Pool, 'query'>;
    logger: Pick<Logger, 'warn' | 'info' | 'debug'>;
    piperCommand?: PiperCommand | null;
    kokoroCmd?: string | undefined;
    kokoroWorker?: string | undefined;
    /** false no lote (voice:pregen): lá o Kokoro roda direto, não em segundo plano. */
    liveKokoro?: boolean;
  },
): VoiceService {
  const cmd = deps.piperCommand !== undefined ? deps.piperCommand : piperCommandFrom(config);
  const pool = deps.pool;
  const cacheDir = resolve(config.LW_VOICE_CACHE_DIR);
  const kokoroCmd = deps.kokoroCmd !== undefined ? deps.kokoroCmd : config.LW_VOICE_KOKORO_CMD;
  const workerCmd = deps.kokoroWorker !== undefined ? deps.kokoroWorker : config.LW_VOICE_KOKORO_WORKER;
  let kokoro: KokoroLive | null = null;
  if (deps.liveKokoro !== false && (workerCmd || kokoroCmd)) {
    if (!workerCmd) deps.logger.warn({}, 'voz: Kokoro na hora sem LW_VOICE_KOKORO_WORKER: um processo por fala, o áudio passa do prazo da ponte');
    kokoro = new KokoroLive({ ...(workerCmd ? { worker: new KokoroProcess(workerArgv(workerCmd), deps.logger) } : {}), ...(kokoroCmd ? { cmd: kokoroCmd } : {}), cacheDir, log: deps.logger });
  }
  return new VoiceService({
    piper: cmd ? new PiperPool(cmd, config.LW_VOICE_PIPER_MAX_PROCS, deps.logger) : null,
    models: config.LW_VOICE_PIPER_VOICES,
    cacheDir,
    pregenDir: resolve(config.LW_VOICE_PREGEN_DIR),
    kokoro,
    ...(pool ? castLookups(pool) : {}),
    log: deps.logger,
  });
}

/** Limpeza do cache no boot e a cada 6 h. */
export const VOICE_CACHE_PRUNE_EVERY_MS = 6 * 3_600_000;

/**
 * As dependências das rotas de voz (runtime). O juiz por LLM vem pronto da raiz de composição
 * (createOptionJudge, só com o LLM ligado); sem ele, só as regras.
 */
export function createVoiceDeps(config: VoiceConfig, deps: { pool: Pool; logger: Logger; judge?: OptionJudge | null }): VoiceDeps {
  const tts = createVoiceService(config, { pool: deps.pool, logger: deps.logger });
  // Piper (Faber e Cadu) e Kokoro aquecidos e cache limpo, sem segurar o boot.
  const t0 = Date.now();
  void tts.warm().then((n) => deps.logger.info({ ...n, ms: Date.now() - t0 }, 'voz: vozes aquecidas'));
  tts.startCachePrune({ maxBytes: config.LW_VOICE_CACHE_MAX_MB * 1024 * 1024, maxAgeMs: config.LW_VOICE_CACHE_MAX_DAYS * 86_400_000 }, VOICE_CACHE_PRUNE_EVERY_MS);
  const stt = new WhisperClient({ url: config.LW_VOICE_WHISPER_URL, timeoutMs: config.LW_VOICE_WHISPER_TIMEOUT_MS });
  return {
    tts,
    stt,
    judge: deps.judge ?? null,
    playerCitizenId: async (citizenid) => {
      const { rows } = await deps.pool.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'player' AND qbox_citizenid = $1`, [citizenid]);
      return rows[0]?.id ?? null;
    },
  };
}
