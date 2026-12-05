// Adaptador do Kokoro (voz no jogo: Dora, Alex e Santa) para o motor. Dois modos:
//
//   worker persistente (LW_VOICE_KOKORO_WORKER), o da hora e do lote:
//     node tools/kokoro/kokoro.mjs --serve
//     carrega o modelo uma vez e imprime {"ready":true}; depois lê uma linha JSON por fala do stdin,
//     {"id","voice","text","out"}, grava o WAV em `out` e responde {"id","ok":true,"ms"} ou
//     {"id","ok":false,"error"} no stdout. Uma fala por vez.
//
//   um processo por fala (LW_VOICE_KOKORO_CMD), para o lote sem worker:
//     node tools/kokoro/kokoro.mjs --voice pf_dora --text-file fala.txt --out fala.wav
//
// Ambiente (ver README.md):
//   LW_KOKORO_HOME        pasta com o node_modules do kokoro-js (padrão: esta pasta, depois de npm ci);
//   LW_KOKORO_ESPEAK_DIR  pasta do espeak-ng (a do Piper): espeak-ng.dll e espeak-ng-data;
//   LW_KOKORO_DTYPE       fp32 (padrão, o medido no Dell), fp16, q8...
// Sem rede: o modelo (onnx-community/Kokoro-82M-v1.0-ONNX) e as vozes (.bin) já precisam estar no disco
// (allowRemoteModels = false).
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { phonemizeLine } from './espeak.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = resolve(process.env.LW_KOKORO_HOME || HERE);
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const VOICES = new Set(['pf_dora', 'pm_alex', 'pm_santa']);

// O transformers precisa ser o MESMO que o kokoro-js importa (senão allowRemoteModels não vale):
// os dois pelo caminho absoluto dentro do node_modules de LW_KOKORO_HOME.
const mod = (p) => pathToFileURL(join(HOME, 'node_modules', p)).href;

async function loadModel() {
  const { env } = await import(mod('@huggingface/transformers/dist/transformers.node.mjs'));
  env.allowRemoteModels = false;
  const { KokoroTTS } = await import(mod('kokoro-js/dist/kokoro.js'));
  return KokoroTTS.from_pretrained(MODEL, { dtype: process.env.LW_KOKORO_DTYPE || 'fp32', device: 'cpu' });
}

async function speak(tts, voice, text, out) {
  if (!VOICES.has(voice)) throw new Error(`voz desconhecida: ${voice}`);
  const phonemes = phonemizeLine(text.trim());
  if (!phonemes) throw new Error('texto sem fonemas');
  // O fonemizador interno do kokoro-js só faz inglês: os ids saem dos fonemas do espeak (pt-br).
  const { input_ids } = tts.tokenizer(phonemes, { truncation: true });
  const audio = await tts.generate_from_ids(input_ids, { voice, speed: 1 });
  await audio.save(out);
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function serve() {
  const t0 = Date.now();
  const tts = await loadModel();
  console.error(`kokoro: modelo carregado em ${Date.now() - t0} ms`);
  process.stdout.write(`${JSON.stringify({ ready: true, load_ms: Date.now() - t0 })}\n`);
  // Uma fala por vez: as linhas entram numa corrente.
  let chain = Promise.resolve();
  createInterface({ input: process.stdin }).on('line', (line) => {
    chain = chain.then(async () => {
      let job;
      try {
        job = JSON.parse(line);
      } catch {
        return;
      }
      const t1 = Date.now();
      try {
        await speak(tts, String(job.voice), String(job.text ?? ''), String(job.out));
        process.stdout.write(`${JSON.stringify({ id: job.id, ok: true, ms: Date.now() - t1 })}\n`);
      } catch (err) {
        process.stdout.write(`${JSON.stringify({ id: job.id, ok: false, error: String(err?.message ?? err).slice(0, 300) })}\n`);
      }
    });
  }).on('close', () => {
    void chain.then(() => process.exit(0));
  });
}

async function once(argv) {
  const voice = arg(argv, '--voice');
  const textFile = arg(argv, '--text-file');
  const out = arg(argv, '--out');
  if (!voice || !textFile || !out) {
    console.error('uso: node kokoro.mjs --serve | --voice <voz> --text-file <txt UTF-8> --out <wav>');
    process.exit(2);
  }
  const t0 = Date.now();
  const tts = await loadModel();
  const t1 = Date.now();
  await speak(tts, voice, await readFile(textFile, 'utf8'), out);
  console.error(`kokoro: carga ${t1 - t0} ms, geração ${Date.now() - t1} ms`);
}

const argv = process.argv.slice(2);
(argv.includes('--serve') ? serve() : once(argv)).catch((err) => {
  console.error(err);
  process.exit(1);
});
