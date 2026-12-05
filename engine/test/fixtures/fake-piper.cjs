// Piper falso (testes da voz no jogo): lê uma linha JSON por fala do stdin e escreve um WAV de
// silêncio no output_file, com 40 ms por caractere. Modos por FAKE_PIPER_MODE:
//  - (vazio) imprime o caminho no stdout, como o Piper;
//  - quiet: não imprime (o motor tem de perceber pelo tamanho parado do arquivo);
//  - die: sai no meio da primeira fala;
//  - hang: lê a fala e não responde nem escreve (processo travado).
// FAKE_PIPER_LOG: arquivo onde cada processo anota "spawn <args>" e cada fala "line <texto>".
const fs = require('node:fs');
const readline = require('node:readline');
const mode = process.env.FAKE_PIPER_MODE || '';
const log = process.env.FAKE_PIPER_LOG;
const note = (s) => log && fs.appendFileSync(log, s + '\n');
note('spawn ' + process.argv.slice(2).join(' '));

function silence(ms, rate = 22050) {
  const n = Math.round((rate * ms) / 1000);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { text, output_file } = JSON.parse(line);
  note('line ' + text);
  if (mode === 'die') process.exit(3);
  if (mode === 'hang') return;
  fs.writeFileSync(output_file, silence(text.length * 40));
  if (mode !== 'quiet') process.stdout.write(output_file + '\n');
});
