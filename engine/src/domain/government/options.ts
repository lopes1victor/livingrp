import { z } from 'zod';
import { DEFAULT_ECONOMY_PRICES, type EconomyPrices } from '../economy/prices.js';

/**
 * Configuração do governo (ADR 0011 §10), resolvida de LW_GOV_*. Tudo em inteiros: centavos, bps
 * (1/10.000) e milésimos. Valores padrão do guardião, versionados em gov_rules_versions pelo seed.
 */

export const PARTIES = ['renova', 'popular', 'mercado'] as const;
export type PartyCode = (typeof PARTIES)[number];

export const AREAS = ['security', 'health', 'education', 'infrastructure'] as const;
export type Area = (typeof AREAS)[number];

/** Faixas de renda da pesquisa (§7): só as que têm renda. */
export const POLL_BANDS = ['low', 'mid', 'high'] as const;
export type PollBand = (typeof POLL_BANDS)[number];

/** Municípios do MVP (§3.1): as regiões do ADR 0006, com Paleto Bay criada pelo seed do governo. */
export const MUNICIPALITIES = ['los_santos', 'sandy_shores', 'paleto_bay'] as const;
export type Municipality = (typeof MUNICIPALITIES)[number];

export const STATE_JURISDICTION = 'san_andreas';

export interface CohortWage {
  low: number;
  mid: number;
  high: number;
}

export const DEFAULT_COHORT_WAGE: CohortWage = { low: 30_000, mid: 60_000, high: 120_000 };

const dollars = z
  .number()
  .int()
  .min(0)
  .max(100_000_000)
  .refine((v) => v % 100 === 0, 'valor em dólar inteiro (múltiplo de 100 centavos)');

export const govCohortWageOverrideSchema = z.object({ low: dollars, mid: dollars, high: dollars }).partial().strict();
export type CohortWageOverride = z.infer<typeof govCohortWageOverrideSchema>;

export function resolveCohortWage(o: CohortWageOverride = {}): CohortWage {
  return { low: o.low ?? DEFAULT_COHORT_WAGE.low, mid: o.mid ?? DEFAULT_COHORT_WAGE.mid, high: o.high ?? DEFAULT_COHORT_WAGE.high };
}

export interface GovOptions {
  /** Só este citizenid vincula o mandato reservado ao jogador (LW_GOV_PLAYER_CITIZENID). */
  playerCitizenId?: string;
  termDays: number;
  turnoutBps: number;
  cohortWage: CohortWage;
  capWagePerWorker: number;
  capConsumptionPerCapita: number;
  /** Preços da economia: a base de consumo do seed usa a mesma tabela das coortes (ADR 0008 §8). */
  prices: EconomyPrices;
  /** Semanas fechadas por passada do tesouro. */
  maxWeeksPerRun: number;
}

export const DEFAULT_GOV_OPTIONS: GovOptions = {
  termDays: 28,
  turnoutBps: 7000,
  cohortWage: DEFAULT_COHORT_WAGE,
  capWagePerWorker: 150_000,
  capConsumptionPerCapita: 100_000,
  prices: DEFAULT_ECONOMY_PRICES,
  maxWeeksPerRun: 8,
};

export function govOptions(over: Partial<GovOptions> = {}): GovOptions {
  return { ...DEFAULT_GOV_OPTIONS, ...over };
}

/** Parâmetros fiscais iniciais (§6.2; alíquotas confirmadas pelo usuário em 03/12/2026). */
export const SEED_INCOME_TAX_BPS = 1000;
export const SEED_CONSUMPTION_TAX_BPS = 800;
export const SEED_SHARES_BPS: Record<Area, number> = { security: 3000, health: 2500, education: 2500, infrastructure: 2000 };

/** Constantes da opinião (§7), em gov_rules_versions. */
export const OPINION_RULES = {
  k_tax: 2,
  k_spend: 20,
  weight: {
    low: { income: 300, consumption: 1000 },
    mid: { income: 700, consumption: 600 },
    high: { income: 1000, consumption: 300 },
  } as Record<PollBand, { income: number; consumption: number }>,
  pref: {
    low: { security: 200, health: 350, education: 300, infrastructure: 150 },
    mid: { security: 250, health: 250, education: 250, infrastructure: 250 },
    high: { security: 350, health: 150, education: 200, infrastructure: 300 },
  } as Record<PollBand, Record<Area, number>>,
} as const;
