// lw_voice (NUI): toca a fala do NPC com ganho e pan estéreo (WebAudio) e grava o microfone no
// push-to-talk (getUserMedia, 16 kHz mono, WAV 16 bits). Sem CDN e sem build.
'use strict';

const RES = typeof GetParentResourceName === 'function' ? GetParentResourceName() : 'lw_voice';
const REC_RATE = 16000;
const MIN_REC_MS = 300;
const MIC_IDLE_CLOSE_MS = 60000;

function post(name, data) {
  return fetch(`https://${RES}/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(data || {}),
  }).catch(() => undefined);
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Reprodução ----------
let playCtx = null;
const voices = new Map(); // id -> { src, gain, pan }

function ctxForPlay() {
  if (!playCtx) playCtx = new AudioContext();
  if (playCtx.state === 'suspended') playCtx.resume();
  return playCtx;
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

async function play(m) {
  const c = ctxForPlay();
  let buffer;
  try {
    buffer = await c.decodeAudioData(b64ToBytes(m.b64).buffer);
  } catch (e) {
    return; // áudio inválido: a legenda segue sozinha
  }
  const src = c.createBufferSource();
  src.buffer = buffer;
  const gain = c.createGain();
  gain.gain.value = clamp(m.volume, 0, 1);
  const pan = c.createStereoPanner();
  pan.pan.value = clamp(m.pan, -1, 1);
  src.connect(gain).connect(pan).connect(c.destination);
  src.onended = () => voices.delete(m.id);
  voices.set(m.id, { src, gain, pan });
  src.start();
}

function pos(m) {
  const v = voices.get(m.id);
  if (!v || !playCtx) return;
  const t = playCtx.currentTime;
  v.gain.gain.setTargetAtTime(clamp(m.volume, 0, 1), t, 0.06);
  v.pan.pan.setTargetAtTime(clamp(m.pan, -1, 1), t, 0.06);
}

function stopAll() {
  for (const v of voices.values()) {
    try {
      v.src.stop();
    } catch (e) {
      /* já parou */
    }
  }
  voices.clear();
}

// ---------- Microfone ----------
let mic = null; // { stream, ctx, proc }
let chunks = [];
let recording = false;
let opening = false;
let stopWanted = false;
let maxTimer = null;
let idleTimer = null;
const micEl = document.getElementById('mic');

async function openMic() {
  if (mic) return mic;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let ctx;
  try {
    ctx = new AudioContext({ sampleRate: REC_RATE });
  } catch (e) {
    ctx = new AudioContext();
  }
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor: simples e sem arquivo de worklet; o tamanho do bloco só afeta a latência do corte.
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = (e) => {
    if (recording) chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  source.connect(proc);
  proc.connect(ctx.destination); // a saída fica em silêncio (não escrevemos no outputBuffer)
  mic = { stream, ctx, proc };
  return mic;
}

function closeMic() {
  if (!mic || recording) return;
  mic.stream.getTracks().forEach((t) => t.stop());
  mic.ctx.close();
  mic = null;
}

async function recStart(m) {
  if (recording || opening) return;
  clearTimeout(idleTimer);
  stopWanted = false;
  opening = true;
  try {
    await openMic();
    if (mic.ctx.state === 'suspended') await mic.ctx.resume();
  } catch (e) {
    opening = false;
    post('mic_error', { error: e && e.name ? `${e.name}: ${e.message}` : String(e) });
    return;
  }
  opening = false;
  if (stopWanted) return; // soltou a tecla antes de o microfone abrir
  chunks = [];
  recording = true;
  micEl.style.display = 'block';
  maxTimer = setTimeout(recStop, Number(m.max_ms) || 19000);
}

function concat(list) {
  const n = list.reduce((a, b) => a + b.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const c of list) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Reamostra por média simples (o Whisper trabalha a 16 kHz). */
function downsample(samples, from, to) {
  if (from === to) return samples;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b; j++) s += samples[j];
    out[i] = s / Math.max(1, b - a);
  }
  return out;
}

function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.round(clamp(samples[i], -1, 1) * 32767), true);
  return new Uint8Array(buf);
}

function recStop() {
  if (opening) {
    stopWanted = true;
    return;
  }
  if (!recording) return;
  recording = false;
  clearTimeout(maxTimer);
  micEl.style.display = 'none';
  const rate = mic ? mic.ctx.sampleRate : REC_RATE;
  const samples = downsample(concat(chunks), rate, REC_RATE);
  chunks = [];
  idleTimer = setTimeout(closeMic, MIC_IDLE_CLOSE_MS);
  const ms = Math.round((samples.length * 1000) / REC_RATE);
  if (ms < MIN_REC_MS) return;
  post('utterance', { b64: bytesToB64(encodeWav(samples, REC_RATE)), ms });
}

// ---------- Teste do microfone (/lw_voz_teste) ----------
async function probe() {
  const r = { hasMediaDevices: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) };
  if (!r.hasMediaDevices) return post('probe', r);
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    const track = s.getAudioTracks()[0];
    r.ok = true;
    r.device = (track && track.label) || '(sem nome)';
    r.settings = track && track.getSettings ? track.getSettings() : null;
    const c = new AudioContext();
    const an = c.createAnalyser();
    an.fftSize = 2048;
    c.createMediaStreamSource(s).connect(an);
    const d = new Float32Array(an.fftSize);
    let peak = 0;
    for (let i = 0; i < 20; i++) {
      await sleep(100);
      an.getFloatTimeDomainData(d);
      for (const x of d) peak = Math.max(peak, Math.abs(x));
    }
    r.peak = Math.round(peak * 1000) / 1000;
    r.sampleRate = c.sampleRate;
    s.getTracks().forEach((t) => t.stop());
    c.close();
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      r.inputs = list.filter((x) => x.kind === 'audioinput').length;
    } catch (e) {
      r.inputs = null;
    }
  } catch (e) {
    r.ok = false;
    r.error = e && e.name ? `${e.name}: ${e.message}` : String(e);
  }
  post('probe', r);
}

// ---------- "Você: ..." ----------
const heardEl = document.getElementById('heard');
let heardTimer = null;
function heard(m) {
  let text = null;
  if (m.kind === 'error') text = 'Não deu para ouvir. Tente de novo.';
  else if (m.kind === 'busy') text = 'Espere a resposta da fala anterior.';
  else if (typeof m.text === 'string' && m.text !== '') text = `Você: ${m.text}`;
  else if (m.kind === 'unclear') text = 'Não entendi.';
  if (!text) return;
  heardEl.textContent = text;
  heardEl.classList.add('show');
  clearTimeout(heardTimer);
  heardTimer = setTimeout(() => heardEl.classList.remove('show'), 3500);
}

window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (!m || typeof m !== 'object') return;
  switch (m.type) {
    case 'play':
      play(m);
      break;
    case 'pos':
      pos(m);
      break;
    case 'stopall':
      stopAll();
      break;
    case 'rec_start':
      recStart(m);
      break;
    case 'rec_stop':
      recStop();
      break;
    case 'probe':
      probe();
      break;
    case 'heard':
      heard(m);
      break;
    default:
      break;
  }
});
