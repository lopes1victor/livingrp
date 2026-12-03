// Temperamento (ADR 0010 §3): função pura do citizen_id e da versão das regras. Nada é sorteado
// nem gravado na promoção; o rebaixamento e a re-promoção mantêm o citizen_id e, portanto, o
// temperamento. Depende do citizen_id, NÃO da LW_POP_SEED: o mesmo id tem o mesmo temperamento
// em qualquer mundo. Personagens escritos à mão podem fixar traços em
// citizens.traits->'temperament' (override do seed ou do admin; ver relations/repository.ts).
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const TRAITS = ['temper', 'grudge', 'loyalty', 'warmth', 'trust_baseline'] as const;
export type TraitName = (typeof TRAITS)[number];

/** Cinco traços inteiros de 0 a 100 (50 = média da população) e a versão que os produziu. */
export interface Temperament {
  v: number;
  temper: number;
  grudge: number;
  loyalty: number;
  warmth: number;
  trust_baseline: number;
}

const trait = z.number().int().min(0).max(100);
/** Override em citizens.traits->'temperament'. Traços ausentes vêm da derivação. */
export const TemperamentOverride = z
  .object({
    v: z.number().int().min(1),
    temper: trait.optional(),
    grudge: trait.optional(),
    loyalty: trait.optional(),
    warmth: trait.optional(),
    trust_baseline: trait.optional(),
  })
  .strict();
export type TemperamentOverride = z.infer<typeof TemperamentOverride>;

function uniform(citizenId: string, version: number, k: TraitName, i: number): number {
  const h = createHash('sha256').update(`temperament:v${version}:${citizenId}:${k}:${i}`).digest();
  return h.readUInt32BE(0) / 2 ** 32;
}

/** Derivação pura (§3.2): média de três uniformes, em sino, sem tabela nem estado. */
export function deriveTemperament(citizenId: string, version: number): Temperament {
  const t: Temperament = { v: version, temper: 0, grudge: 0, loyalty: 0, warmth: 0, trust_baseline: 0 };
  for (const k of TRAITS) {
    t[k] = Math.round(((uniform(citizenId, version, k, 1) + uniform(citizenId, version, k, 2) + uniform(citizenId, version, k, 3)) / 3) * 100);
  }
  return t;
}

/** Temperamento efetivo: o override (se houver e for válido) sobre a derivação. */
export function effectiveTemperament(citizenId: string, version: number, traits: unknown): Temperament {
  const base = deriveTemperament(citizenId, version);
  const raw = traits && typeof traits === 'object' ? (traits as Record<string, unknown>).temperament : undefined;
  const o = TemperamentOverride.safeParse(raw);
  if (!o.success) return base;
  const out: Temperament = { ...base };
  for (const k of TRAITS) if (o.data[k] !== undefined) out[k] = o.data[k]!;
  return out;
}

/** Hash curto dos traços (gravado em params das entradas, §3.4). */
export function temperamentHash(t: Temperament): string {
  return createHash('sha256').update(TRAITS.map((k) => `${k}=${t[k]}`).join(';') + `;v=${t.v}`).digest('hex').slice(0, 16);
}

export function sameTemperament(a: Temperament, b: Temperament): boolean {
  return a.v === b.v && TRAITS.every((k) => a[k] === b[k]);
}
