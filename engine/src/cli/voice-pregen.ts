import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { configFields } from '../config.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { createVoiceService } from '../voice/index.js';
import { parseManifest, runPregen } from '../voice/pregen.js';

/**
 * npm run voice:pregen -- --manifest <arquivo.json|.jsonl>
 *
 * Gera as falas de roteiro em LW_VOICE_PREGEN_DIR (voz no jogo): Dora pelo Kokoro
 * (LW_VOICE_KOKORO_CMD) e as vozes Piper pelo Piper persistente (LW_VOICE_PIPER_EXE). Cada linha do
 * manifesto: { "speaker": { "name": "Helena", "sex": "f" }, "text": "Bom dia, governador." }.
 * Falas que já existem são puladas. Sai com 1 se alguma falhar. Não usa o banco: o sexo vem do
 * manifesto ou do nome do elenco.
 */
const cliConfig = configFields.pick({
  LW_LOG_LEVEL: true,
  LW_VOICE_PIPER_EXE: true,
  LW_VOICE_PIPER_VOICES_DIR: true,
  LW_VOICE_PIPER_VOICES: true,
  LW_VOICE_PIPER_MAX_PROCS: true,
  LW_VOICE_CACHE_DIR: true,
  LW_VOICE_PREGEN_DIR: true,
  LW_VOICE_FEMALE_FALLBACK: true,
  LW_VOICE_WHISPER_URL: true,
  LW_VOICE_WHISPER_TIMEOUT_MS: true,
  LW_VOICE_KOKORO_CMD: true,
});

async function main(): Promise<void> {
  loadDotEnv();
  const { values } = parseArgs({ options: { manifest: { type: 'string' } } });
  if (!values.manifest) {
    console.error('uso: npm run voice:pregen -- --manifest <arquivo.json|.jsonl>');
    process.exit(2);
  }
  const config = cliConfig.parse(process.env);
  const logger = createLogger(config.LW_LOG_LEVEL);
  const lines = parseManifest(await readFile(resolve(values.manifest), 'utf8'));
  // Sem queda para o Piper: no lote, voz de mulher é Dora ou nada.
  const service = createVoiceService({ ...config, LW_VOICE_FEMALE_FALLBACK: 'none' }, { logger });
  try {
    const report = await runPregen({
      lines,
      service,
      models: config.LW_VOICE_PIPER_VOICES,
      pregenDir: resolve(config.LW_VOICE_PREGEN_DIR),
      kokoroCmd: config.LW_VOICE_KOKORO_CMD,
      onLine: (i, status) => console.error(`${i + 1}/${lines.length} ${status}`),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed.length > 0) process.exitCode = 1;
  } finally {
    service.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
