import { z } from 'zod';
import { AGE_BANDS, type AgeBand } from './ledger.js';

/**
 * Taxas dos fluxos demográficos (F3-03; documento §6.1–§6.2). Ilustrativas, não calibradas
 * (documento §6.5): servem à mecânica. Todas são anuais e convertidas pelo intervalo do tick.
 *
 *  - mortality[faixa]: óbitos por pessoa-ano (coortes e individualizados);
 *  - fertility[faixa]: nascimentos por mulher-ano (só sexo 'f');
 *  - maleBirthRatio: probabilidade de o recém-nascido ser 'm'.
 *
 * Configuração: LW_POP_RATES (JSON parcial, ex.: {"mortality":{"65_plus":0.06}}) sobre os padrões.
 */
export interface PopulationRates {
  mortality: Record<AgeBand, number>;
  fertility: Record<AgeBand, number>;
  maleBirthRatio: number;
}

export const DEFAULT_POPULATION_RATES: PopulationRates = {
  mortality: {
    '0_4': 0.002,
    '5_14': 0.0003,
    '15_24': 0.001,
    '25_34': 0.0015,
    '35_44': 0.0025,
    '45_54': 0.005,
    '55_64': 0.011,
    '65_plus': 0.05,
  },
  fertility: {
    '0_4': 0,
    '5_14': 0,
    '15_24': 0.05,
    '25_34': 0.09,
    '35_44': 0.04,
    '45_54': 0.002,
    '55_64': 0,
    '65_plus': 0,
  },
  maleBirthRatio: 0.512,
};

const rate = z.number().min(0).max(50);
const bandRates = z.object(Object.fromEntries(AGE_BANDS.map((b) => [b, rate.optional()])) as Record<AgeBand, z.ZodOptional<typeof rate>>).strict();

/** Sobrescrita parcial (LW_POP_RATES). Crianças (0_4, 5_14) não têm fecundidade. */
export const populationRatesOverrideSchema = z
  .object({
    mortality: bandRates.optional(),
    fertility: bandRates
      .optional()
      .refine((f) => !f || (!f['0_4'] && !f['5_14']), 'fertility: faixas 0_4 e 5_14 não têm fecundidade'),
    maleBirthRatio: z.number().min(0).max(1).optional(),
  })
  .strict();

export type PopulationRatesOverride = z.infer<typeof populationRatesOverrideSchema>;

export function resolvePopulationRates(o: PopulationRatesOverride = {}): PopulationRates {
  const pick = (base: Record<AgeBand, number>, over: Partial<Record<AgeBand, number | undefined>> | undefined) =>
    Object.fromEntries(AGE_BANDS.map((b) => [b, over?.[b] ?? base[b]])) as Record<AgeBand, number>;
  return {
    mortality: pick(DEFAULT_POPULATION_RATES.mortality, o.mortality),
    fertility: pick(DEFAULT_POPULATION_RATES.fertility, o.fertility),
    maleBirthRatio: o.maleBirthRatio ?? DEFAULT_POPULATION_RATES.maleBirthRatio,
  };
}
