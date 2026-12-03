import { z } from 'zod';
import { AGE_BANDS, type AgeBand } from './ledger.js';

/**
 * Taxas da migração (F3-04; documento §6.3). Anuais e convertidas pelo intervalo do tick, como as
 * do F3-03 (rates.ts). Sem dependência de banco: a config (LW_POP_MIGRATION_RATES) importa daqui.
 */

export interface MigrationRates {
  /** Saídas do estado por pessoa-ano, por faixa etária. */
  emigration: Record<AgeBand, number>;
  /** Chegadas por pessoa-ano da célula, por faixa etária. */
  immigration: Record<AgeBand, number>;
  /** Multiplicador da emigração de quem está desempregado (célula `unemployed` ou unidade sem emprego). */
  unemployedEmigrationFactor: number;
  /** Mudanças por pessoa-ano de uma região para outra: internal[origem][destino]. */
  internal: Record<string, Record<string, number>>;
}

/**
 * Ilustrativas, não calibradas (documento §6.5): ~1,1% de emigração e ~1,6% de imigração por
 * ano na pirâmide do MVP, e Sandy Shores perdendo gente para Los Santos (documento §6.3).
 */
export const DEFAULT_MIGRATION_RATES: MigrationRates = {
  emigration: {
    '0_4': 0.006,
    '5_14': 0.005,
    '15_24': 0.015,
    '25_34': 0.018,
    '35_44': 0.012,
    '45_54': 0.008,
    '55_64': 0.006,
    '65_plus': 0.004,
  },
  immigration: {
    '0_4': 0.01,
    '5_14': 0.008,
    '15_24': 0.03,
    '25_34': 0.028,
    '35_44': 0.016,
    '45_54': 0.008,
    '55_64': 0.005,
    '65_plus': 0.003,
  },
  unemployedEmigrationFactor: 2,
  internal: {
    sandy_shores: { los_santos: 0.02 },
    los_santos: { sandy_shores: 0.008 },
  },
};

const rate = z.number().min(0).max(50);
const regionCode = z.string().regex(/^[a-z0-9_]+$/, 'código de região: [a-z0-9_]');
const bandRates = z
  .object(Object.fromEntries(AGE_BANDS.map((b) => [b, rate.optional()])) as Record<AgeBand, z.ZodOptional<typeof rate>>)
  .strict();

/** Sobrescrita parcial (LW_POP_MIGRATION_RATES). Em `internal`, a região de origem troca inteira. */
export const migrationRatesOverrideSchema = z
  .object({
    emigration: bandRates.optional(),
    immigration: bandRates.optional(),
    unemployedEmigrationFactor: z.number().min(0).max(20).optional(),
    internal: z
      .record(regionCode, z.record(regionCode, rate))
      .refine((m) => Object.entries(m).every(([from, to]) => !(from in to)), 'internal: origem e destino iguais')
      .optional(),
  })
  .strict();

export type MigrationRatesOverride = z.infer<typeof migrationRatesOverrideSchema>;

export function resolveMigrationRates(o: MigrationRatesOverride = {}): MigrationRates {
  const pick = (base: Record<AgeBand, number>, over: Partial<Record<AgeBand, number | undefined>> | undefined) =>
    Object.fromEntries(AGE_BANDS.map((b) => [b, over?.[b] ?? base[b]])) as Record<AgeBand, number>;
  return {
    emigration: pick(DEFAULT_MIGRATION_RATES.emigration, o.emigration),
    immigration: pick(DEFAULT_MIGRATION_RATES.immigration, o.immigration),
    unemployedEmigrationFactor: o.unemployedEmigrationFactor ?? DEFAULT_MIGRATION_RATES.unemployedEmigrationFactor,
    internal: { ...DEFAULT_MIGRATION_RATES.internal, ...(o.internal ?? {}) },
  };
}

/** Destinos com taxa > 0 a partir de `region`, só entre as regiões que existem, em ordem de código. */
export function migrationDestinations(rates: MigrationRates, region: string, known: readonly string[]): Array<{ to: string; rate: number }> {
  return Object.entries(rates.internal[region] ?? {})
    .filter(([to, r]) => to !== region && r > 0 && known.includes(to))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([to, r]) => ({ to, rate: r }));
}

