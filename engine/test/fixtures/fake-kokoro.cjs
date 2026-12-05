// Kokoro falso (teste do lote da voz no jogo): node fake-kokoro.cjs <voz> <arquivo-texto> <saída>.
// Escreve um WAV de silêncio a 24 kHz (como o Kokoro), 50 ms por caractere; "FALHA" no texto sai com 2.
const fs = require('node:fs');
const [voice, textFile, out] = process.argv.slice(2);
const text = fs.readFileSync(textFile, 'utf8');
if (text.includes('FALHA')) process.exit(2);
const rate = 24000;
const n = Math.round((rate * text.length * 50) / 1000);
const b = Buffer.alloc(44 + n * 2);
b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8);
b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
b.write('data', 36); b.writeUInt32LE(n * 2, 40);
fs.writeFileSync(out, b);
if (process.env.FAKE_KOKORO_LOG) fs.appendFileSync(process.env.FAKE_KOKORO_LOG, `${voice} ${text}\n`);
