// Medição do Kokoro persistente (revisão do PR 118, B5): sobe o worker como o motor sobe, mede a carga
// do modelo, o aquecimento das três vozes e o tempo de cada fala, uma por vez (como a fila do motor).
//
//   node tools/kokoro/bench.mjs [--rounds 3] [--oneshot]
//
// Usa o mesmo ambiente do motor (LW_KOKORO_HOME, LW_KOKORO_ESPEAK_DIR). Os WAV ficam numa pasta
// temporária, apagada no fim. --oneshot mede também o modo antigo (um processo por fala), para comparar.
// Imprime um JSON com os números; a meta do produto é o áudio 2 a 4 s depois da legenda.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'kokoro.mjs');
const argv = process.argv.slice(2);
const rounds = Number(argv[argv.indexOf('--rounds') + 1]) || 3;
const VOICES = ['pf_dora', 'pm_alex', 'pm_santa'];
const LINES = [
  'Bom dia, governador.',
  'O senhor quer dizer: aprovar a obra do porto?',
  'A Assembleia vota o projeto amanhã cedo, e a base ainda não fechou os votos.',
];

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};

async function worker(dir) {
  const t0 = Date.now();
  const child = spawn(process.execPath, [SCRIPT, '--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let ready;
  const readyP = new Promise((r) => (ready = r));
  createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.ready) return ready(m);
    waiting.get(m.id)?.(m);
  });
  child.on('exit', (code) => {
    if (code) console.error(`worker saiu com ${code}`);
  });
  const boot = await readyP;
  const bootMs = Date.now() - t0;
  let seq = 0;
  const say = (voice, text) =>
    new Promise((res) => {
      const id = String(++seq);
      const t = Date.now();
      waiting.set(id, (m) => res({ ...m, wall_ms: Date.now() - t }));
      child.stdin.write(`${JSON.stringify({ id, voice, text, out: join(dir, `${id}.wav`) })}\n`);
    });
  const warm = [];
  for (const v of VOICES) warm.push({ voice: v, ...(await say(v, 'Pronto.')) });
  const lines = [];
  for (let r = 0; r < rounds; r++) for (const v of VOICES) for (const text of LINES) lines.push({ voice: v, chars: text.length, ...(await say(v, text)) });
  // Duas falas pedidas juntas: a segunda espera a primeira (a fila do motor).
  const t = Date.now();
  const [a, b] = await Promise.all([say('pf_dora', LINES[1]), say('pm_alex', LINES[2])]);
  child.stdin.end();
  const ok = lines.filter((l) => l.ok);
  return {
    boot_ms: bootMs,
    load_ms: boot.load_ms,
    warm: warm.map((w) => ({ voice: w.voice, ok: w.ok, ms: w.wall_ms })),
    lines: { n: lines.length, failed: lines.length - ok.length, p50_ms: pct(ok.map((l) => l.wall_ms), 50), p95_ms: pct(ok.map((l) => l.wall_ms), 95), max_ms: pct(ok.map((l) => l.wall_ms), 100) },
    two_at_once: { first_ms: a.wall_ms, second_ms: b.wall_ms, total_ms: Date.now() - t },
  };
}

async function oneshot(dir) {
  const out = [];
  for (const v of VOICES) {
    const tf = join(dir, `${v}.txt`);
    await writeFile(tf, LINES[0], 'utf8');
    const t = Date.now();
    const code = await new Promise((res) => spawn(process.execPath, [SCRIPT, '--voice', v, '--text-file', tf, '--out', join(dir, `${v}.once.wav`)], { stdio: 'inherit' }).on('exit', res));
    out.push({ voice: v, ok: code === 0, ms: Date.now() - t });
  }
  return out;
}

const dir = await mkdtemp(join(tmpdir(), 'lw-kokoro-bench-'));
try {
  const report = { node: process.version, rounds, worker: await worker(dir) };
  if (argv.includes('--oneshot')) report.oneshot = await oneshot(dir);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true });
}
