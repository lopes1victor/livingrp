// Fonetização em português pelo espeak-ng (a mesma biblioteca do Piper), via koffi. O fonemizador interno
// do kokoro-js só faz inglês: o texto vira fonemas aqui e o Kokoro gera a partir dos ids.
// LW_KOKORO_ESPEAK_DIR: a pasta com a biblioteca (espeak-ng.dll no Windows, libespeak-ng.so no Linux) e
// a pasta espeak-ng-data (no Dell, D:/LivingWorld/tts/piper).
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// O koffi do node_modules de LW_KOKORO_HOME (o mesmo lugar do kokoro-js; padrão: esta pasta).
const HOME = resolve(process.env.LW_KOKORO_HOME || dirname(fileURLToPath(import.meta.url)));
const koffi = createRequire(join(HOME, 'package.json'))('koffi');

const AUDIO_OUTPUT_SYNCHRONOUS = 0x02;
const PHONEMES_IPA = 0x02;
const TEXTMODE_UTF8 = 1;

let api = null;

function load(dir) {
  if (api) return api;
  if (!dir) throw new Error('LW_KOKORO_ESPEAK_DIR vazio (pasta do espeak-ng do Piper)');
  const lib = koffi.load(join(dir, process.platform === 'win32' ? 'espeak-ng.dll' : 'libespeak-ng.so'));
  const init = lib.func('int espeak_Initialize(int output, int buflength, const char* path, int options)');
  const setVoice = lib.func('int espeak_SetVoiceByName(const char* name)');
  const t2p = lib.func('const char* espeak_TextToPhonemes(_Inout_ void** textptr, int textmode, int phonememode)');
  if (init(AUDIO_OUTPUT_SYNCHRONOUS, 0, dir, 0) < 0) throw new Error(`espeak-ng não iniciou em ${dir}`);
  if (setVoice('pt-br') !== 0) throw new Error('espeak-ng sem a voz pt-br');
  api = { t2p };
  return api;
}

/** Um trecho sem pontuação em fonemas IPA (pt-br). */
export function phonemizePt(text, dir = process.env.LW_KOKORO_ESPEAK_DIR) {
  const { t2p } = load(dir);
  const buf = Buffer.from(`${text}\0`, 'utf8');
  const pp = koffi.alloc('void*', 1);
  koffi.encode(pp, 'void*', buf);
  const out = [];
  // O espeak devolve uma oração por chamada e avança o ponteiro; null no fim.
  for (let i = 0; i < 50; i++) {
    if (!koffi.decode(pp, 'void*')) break;
    const r = t2p(pp, TEXTMODE_UTF8, PHONEMES_IPA);
    if (r) out.push(r);
  }
  return out.join(' ');
}

/**
 * A fala inteira em fonemas, mantendo a pontuação (o Kokoro usa para as pausas). "Ô" vira "Ó" antes,
 * como no gen.mjs do Dell.
 */
export function phonemizeLine(text, dir) {
  return text
    .replace(/Ô/g, 'Ó')
    .split(/([.,!?;:…]+\s*)/)
    .map((p) => (/^[.,!?;:…]+\s*$/.test(p) ? `${p.trim()} ` : p.trim() ? phonemizePt(p, dir) : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}
