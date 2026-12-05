// Worker do Kokoro falso (testes da voz no jogo), no protocolo de tools/kokoro/kokoro.mjs --serve:
// imprime {"ready":true} depois de FAKE_KOKORO_LOAD_MS; cada linha {"id","voice","text","out"} vira um WAV
// de silêncio a 24 kHz (50 ms por caractere) em `out`, depois de FAKE_KOKORO_GEN_MS, e a resposta
// {"id","ok":true}. "FALHA" no texto responde ok:false; "TRAVA" não responde; "MORRE" sai com 3.
// FAKE_KOKORO_LOG: cada processo anota "spawn" e cada fala "line <voz> <texto>".
// FAKE_KOKORO_MODE=no_boot: anota "spawn" e sai com 1 antes do ready (worker que não sobe).
const fs = require('node:fs');
const readline = require('node:readline');
const log = process.env.FAKE_KOKORO_LOG;
const note = (s) => log && fs.appendFileSync(log, s + '\n');
const loadMs = Number(process.env.FAKE_KOKORO_LOAD_MS || 0);
const genMs = Number(process.env.FAKE_KOKORO_GEN_MS || 0);
note('spawn');
if (process.env.FAKE_KOKORO_MODE === 'no_boot') process.exit(1);

function silence(chars, rate = 24000) {
  const n = Math.round((rate * chars * 50) / 1000);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let chain = Promise.resolve();
setTimeout(() => {
  say({ ready: true, load_ms: loadMs });
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    chain = chain.then(async () => {
      const job = JSON.parse(line);
      note(`line ${job.voice} ${job.text}`);
      if (job.text.includes('MORRE')) process.exit(3);
      if (job.text.includes('TRAVA')) return;
      await new Promise((r) => setTimeout(r, genMs));
      if (job.text.includes('FALHA')) return say({ id: job.id, ok: false, error: 'falha de teste' });
      fs.writeFileSync(job.out, silence(job.text.length));
      say({ id: job.id, ok: true, ms: genMs });
    });
  });
}, loadMs);
