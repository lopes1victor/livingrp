import { createHash } from 'node:crypto';

/**
 * Qual voz fala (voz no jogo). Cada NPC tem uma voz FIXA, derivada do id (ou do nome, para os
 * personagens de roteiro). Mapa escolhido pelo usuário:
 *  - elenco masculino principal (roteiro v1 §3: Roberto, Carlos, Ademar, Otávio...): o Faber (Piper),
 *    cada um com uma variação pequena e fixa de ritmo e timbre (length_scale, noise_scale, noise_w);
 *  - mulheres: a Dora (Kokoro);
 *  - secundários e rua: Alex ou Santa (Kokoro) ou o Cadu (Piper), um fixo por NPC.
 * O Kokoro só existe pré-gerado (2 a 4 s por fala na CPU). Na hora (resposta da IA), quem não tem a
 * fala pré-gerada nem em cache fala com o Faber (o padrão do tempo real); mulher, conforme
 * LW_VOICE_FEMALE_FALLBACK.
 */

export type Sex = 'm' | 'f';

export interface Speaker {
  /** UUID do cidadão no motor (NPC). */
  citizen_id?: string | undefined;
  /** Nome na legenda (personagem de roteiro sem cidadão: "Roberto", "Helena Prado (telefone)"). */
  name?: string | undefined;
  sex?: Sex | null | undefined;
}

export interface PiperVoice {
  engine: 'piper';
  model: string;
  length_scale: number;
  noise_scale: number;
  noise_w: number;
}
export interface KokoroVoice {
  engine: 'kokoro';
  voice: string;
}
export type VoiceChoice = PiperVoice | KokoroVoice;

/** Variações de cada voz Piper: ritmo um pouco mais rápido/lento e timbre mais ou menos solto. */
export const PIPER_VARIANTS = [
  { length_scale: 0.95, noise_scale: 0.6, noise_w: 0.75 },
  { length_scale: 1.0, noise_scale: 0.667, noise_w: 0.8 },
  { length_scale: 1.08, noise_scale: 0.75, noise_w: 0.9 },
] as const;

export const KOKORO_FEMALE = 'pf_dora';
/** Vozes masculinas do Kokoro para secundários e rua (pré-geradas). */
export const KOKORO_STREET = ['pm_alex', 'pm_santa'] as const;

/** Personagens de roteiro sem cidadão no banco: o sexo pelo primeiro nome (roteiro v1 §3). */
export const CAST_FEMALE = ['helena', 'denise', 'dora', 'livia', 'lívia', 'fatima', 'fátima', 'nair'];

/**
 * Elenco masculino principal (roteiro v1 §3), pelo primeiro nome: fala com o Faber. Os seguranças
 * (Tavares), deputados e a multidão são secundários.
 */
export const CAST_MAIN_MALE = [
  'roberto',
  'carlos',
  'rafa',
  'rafael',
  'ademar',
  'otavio',
  'otávio',
  'hugo',
  'valdomiro',
  'mirim',
  'gedeao',
  'gedeão',
  'aurelio',
  'aurélio',
  'comandante',
  'juvenal',
];

/** Variações pequenas do Faber, uma fixa por personagem: o elenco não soa como a mesma pessoa. */
export const FABER_LENGTH = [0.94, 0.97, 1.0, 1.03, 1.06] as const;
export const FABER_NOISE = [0.6, 0.667, 0.72] as const;
export const FABER_NOISE_W = [0.75, 0.8, 0.85] as const;

/** Nome sem o complemento entre parênteses ("Denise (telefone)" -> "Denise"). */
export const baseName = (name: string) => name.replace(/\s*\(.*\)\s*$/, '').trim();

export function sexOf(s: Speaker): Sex | null {
  if (s.sex === 'm' || s.sex === 'f') return s.sex;
  if (s.name) {
    const first = baseName(s.name).split(/\s+/)[0]!.toLowerCase();
    if (CAST_FEMALE.includes(first)) return 'f';
  }
  return null;
}

/** A identidade estável de quem fala: o id do cidadão ou o nome-base do personagem. */
export function speakerKey(s: Speaker): string | null {
  if (s.citizen_id) return `citizen:${s.citizen_id}`;
  if (s.name && baseName(s.name) !== '') return `name:${baseName(s.name).toLowerCase()}`;
  return null;
}

function seed(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0);
}

/** A voz Piper fixa de quem fala (entre as vozes configuradas). */
export function piperVoiceFor(key: string, models: readonly string[]): PiperVoice | null {
  if (models.length === 0) return null;
  const h = seed(key);
  const model = models[h % models.length]!;
  const v = PIPER_VARIANTS[Math.floor(h / models.length) % PIPER_VARIANTS.length]!;
  return { engine: 'piper', model, ...v };
}

/** O modelo do Faber entre os configurados (ou o primeiro). */
export const faberModel = (models: readonly string[]) => models.find((m) => /faber/i.test(m)) ?? models[0] ?? null;
/** O modelo do Cadu entre os configurados (ou outro que não seja o Faber). */
export const caduModel = (models: readonly string[]) => models.find((m) => /cadu/i.test(m)) ?? models.find((m) => m !== faberModel(models)) ?? null;

/** O Faber com a variação fixa de quem fala: o elenco principal e o padrão do tempo real. */
export function faberVoiceFor(key: string, models: readonly string[]): PiperVoice | null {
  const model = faberModel(models);
  if (!model) return null;
  const h = seed(`faber:${key}`);
  return {
    engine: 'piper',
    model,
    length_scale: FABER_LENGTH[h % FABER_LENGTH.length]!,
    noise_scale: FABER_NOISE[Math.floor(h / FABER_LENGTH.length) % FABER_NOISE.length]!,
    noise_w: FABER_NOISE_W[Math.floor(h / (FABER_LENGTH.length * FABER_NOISE.length)) % FABER_NOISE_W.length]!,
  };
}

/** Do elenco masculino principal (pelo primeiro nome do personagem)? */
export function isMainCast(s: Speaker): boolean {
  if (!s.name) return false;
  const first = baseName(s.name).split(/\s+/)[0]!.toLowerCase();
  return CAST_MAIN_MALE.includes(first);
}

/**
 * Voz fixa de quem fala: Dora (Kokoro) para mulher, o Faber (com a variação do personagem) para o
 * elenco masculino principal, e Alex, Santa (Kokoro) ou Cadu (Piper) para secundários e rua.
 */
export function voiceFor(s: Speaker, models: readonly string[]): VoiceChoice | null {
  const key = speakerKey(s);
  if (!key) return null;
  if (sexOf(s) === 'f') return { engine: 'kokoro', voice: KOKORO_FEMALE };
  if (isMainCast(s)) return faberVoiceFor(key, models);
  const h = seed(`street:${key}`);
  const pick = h % (KOKORO_STREET.length + 1);
  const cadu = caduModel(models);
  if (pick < KOKORO_STREET.length || !cadu) return { engine: 'kokoro', voice: KOKORO_STREET[pick % KOKORO_STREET.length]! };
  const v = PIPER_VARIANTS[Math.floor(h / (KOKORO_STREET.length + 1)) % PIPER_VARIANTS.length]!;
  return { engine: 'piper', model: cadu, ...v };
}

/**
 * Na hora, sem a fala pré-gerada nem em cache: homem fala com o Faber (o padrão do tempo real, com a
 * variação dele); mulher, com uma voz Piper só se LW_VOICE_FEMALE_FALLBACK = piper.
 */
export function liveFallbackFor(s: Speaker, key: string, models: readonly string[], femaleFallback: 'none' | 'piper'): PiperVoice | null {
  if (sexOf(s) === 'f') return femaleFallback === 'piper' ? piperVoiceFor(key, models) : null;
  return faberVoiceFor(key, models);
}

export function voiceKey(v: VoiceChoice): string {
  return v.engine === 'kokoro' ? `kokoro:${v.voice}` : `piper:${v.model}:${v.length_scale}:${v.noise_scale}:${v.noise_w}`;
}

/** Texto como é falado: espaços normalizados (a mesma fala com espaço a mais não gera outro áudio). */
export const spokenText = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Id do áudio: hash da voz + texto (nome do arquivo no cache e na pasta pré-gerada). */
export function audioId(v: VoiceChoice, text: string): string {
  return createHash('sha256').update(`${voiceKey(v)}\n${spokenText(text)}`).digest('hex').slice(0, 40);
}
