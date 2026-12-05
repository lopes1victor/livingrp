import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { createVoiceService } from '../voice/index.js';
import { KokoroProcess, workerArgv } from '../voice/kokoro.js';
import { PROLOGUE_PREGEN_LINES } from '../domain/story/prologue.js';
import { parseManifest, runPregen, type ManifestLine } from '../voice/pregen.js';

/**
 * npm run voice:pregen -- --manifest <arquivo.json|.jsonl>
 * npm run voice:pregen -- --prologue   (as falas fixas das mulheres do prólogo; junta com --manifest)
 *
 * Gera as falas de roteiro em LW_VOICE_PREGEN_DIR (voz no jogo): Dora pelo Kokoro
 * (LW_VOICE_KOKORO_WORKER, o modelo carregado uma vez; ou LW_VOICE_KOKORO_CMD, um processo por fala) e as vozes Piper pelo Piper persistente (LW_VOICE_PIPER_EXE). Cada linha do
 * manifesto: { "speaker": { "name": "Helena", "sex": "f" }, "text": "Bom dia, governador." }.
 * Falas que já existem são puladas. Sai com 1 se alguma falhar. Com LW_DATABASE_URL, o nome de roteiro
 * que existe no banco vira o id do cidadão (a mesma chave da fala na hora) e o papel decide o elenco;
 * sem banco, o sexo vem do manifesto ou do nome do elenco.
 */
const cliConfig = configFields.pick({
  LW_LOG_LEVEL: true,
  LW_VOICE_PIPER_EXE: true,
  LW_VOICE_PIPER_VOICES_DIR: true,
  LW_VOICE_PIPER_VOICES: true,
  LW_VOICE_PIPER_MAX_PROCS: true,
  LW_VOICE_CACHE_DIR: true,
  LW_VOICE_PREGEN_DIR: true,
  LW_VOICE_CACHE_MAX_MB: true,
  LW_VOICE_CACHE_MAX_DAYS: true,
  LW_VOICE_WHISPER_URL: true,
  LW_VOICE_WHISPER_TIMEOUT_MS: true,
  LW_VOICE_KOKORO_CMD: true,
  LW_VOICE_KOKORO_WORKER: true,
});

async function main(): Promise<void> {
  loadDotEnv();
  const { values } = parseArgs({ options: { manifest: { type: 'string' }, prologue: { type: 'boolean' } } });
  if (!values.manifest && !values.prologue) {
    console.error('uso: npm run voice:pregen -- --manifest <arquivo.json|.jsonl> | --prologue');
    process.exit(2);
  }
  const config = cliConfig.parse(process.env);
  const logger = createLogger(config.LW_LOG_LEVEL);
  const lines: ManifestLine[] = [
    ...(values.manifest ? parseManifest(await readFile(resolve(values.manifest), 'utf8')) : []),
    ...(values.prologue ? PROLOGUE_PREGEN_LINES.map((l) => ({ speaker: { name: l.name, sex: 'f' as const }, text: l.text })) : []),
  ];
  const pool = process.env['LW_DATABASE_URL'] ? createPool(process.env['LW_DATABASE_URL']) : null;
  // O Kokoro roda direto no lote (runPregen), não em segundo plano.
  const service = createVoiceService(config, { logger, liveKokoro: false, ...(pool ? { pool } : {}) });
  const worker = config.LW_VOICE_KOKORO_WORKER ? new KokoroProcess(workerArgv(config.LW_VOICE_KOKORO_WORKER), logger) : null;
  try {
    const report = await runPregen({
      lines,
      service,
      models: config.LW_VOICE_PIPER_VOICES,
      pregenDir: resolve(config.LW_VOICE_PREGEN_DIR),
      kokoroCmd: config.LW_VOICE_KOKORO_CMD,
      kokoroWorker: worker,
      onLine: (i, status) => console.error(`${i + 1}/${lines.length} ${status}`),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed.length > 0) process.exitCode = 1;
  } finally {
    service.close();
    worker?.close();
    await pool?.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
