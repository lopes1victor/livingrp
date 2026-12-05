/**
 * WAV PCM (o que o Piper, o Kokoro e o gravador da NUI produzem): ler a duração pelo cabeçalho e montar
 * um WAV a partir de amostras (testes e o Piper falso). Só RIFF/WAVE com chunk "fmt " e "data".
 */
export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  ms: number;
}

/** Lê o cabeçalho; null se não for um WAV PCM legível. Tolera chunks extras (LIST) antes do "data". */
export function wavInfo(buf: Uint8Array): WavInfo | null {
  if (buf.length < 44) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let o = 12;
  let fmt: { sampleRate: number; channels: number; bits: number; byteRate: number } | null = null;
  while (o + 8 <= buf.length) {
    const id = tag(o);
    const size = dv.getUint32(o + 4, true);
    if (id === 'fmt ' && o + 8 + 16 <= buf.length) {
      fmt = { channels: dv.getUint16(o + 10, true), sampleRate: dv.getUint32(o + 12, true), byteRate: dv.getUint32(o + 16, true), bits: dv.getUint16(o + 22, true) };
    } else if (id === 'data') {
      if (!fmt || fmt.byteRate <= 0) return null;
      // Piper em stream escreve 0 ou 0xFFFFFFFF no tamanho: vale o que está no arquivo.
      const rest = buf.length - (o + 8);
      const dataBytes = size === 0 || size === 0xffffffff ? rest : Math.min(size, rest);
      return { sampleRate: fmt.sampleRate, channels: fmt.channels, bitsPerSample: fmt.bits, dataBytes, ms: Math.round((dataBytes * 1000) / fmt.byteRate) };
    }
    o += 8 + size + (size % 2);
  }
  return null;
}

/** WAV PCM 16 bits mono com `samples` (−1..1). */
export function encodeWav(samples: Float32Array | number[], sampleRate: number): Buffer {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, Number(samples[i]) || 0));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

/** Silêncio de `ms` (testes, Piper falso). */
export const silenceWav = (ms: number, sampleRate = 22050) => encodeWav(new Float32Array(Math.round((sampleRate * ms) / 1000)), sampleRate);
