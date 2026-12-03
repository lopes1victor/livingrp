import type { Config } from '../../config.js';
import { govOptions, resolveCohortWage, type GovOptions } from '../government/options.js';
import { economyOptions, type EconomyOptions } from './close.js';
import { resolveEconomyPrices } from './prices.js';

/** Opções da economia a partir da configuração (LW_ECON_*): o mesmo para o motor, a simulação e os testes. */
export const ECON_CONFIG_KEYS = {
  LW_ECON_PRICES: true,
  LW_ECON_WAGE_CAP_PER_WORKER_WEEK: true,
  LW_ECON_NET_ISSUE_BAND: true,
  LW_ECON_ENDOWMENT_WEEKS: true,
  LW_ECON_EVICTION_WEEKS: true,
  LW_ECON_HARDSHIP_WEEKS: true,
  LW_ECON_ROUTE_FACTOR: true,
  LW_ECON_MAX_WEEKS_PER_RUN: true,
  LW_ECON_PROTECT_SLICE: true,
} as const;
export const GOV_CONFIG_KEYS = {
  LW_GOV_TERM_DAYS: true,
  LW_GOV_TURNOUT_BPS: true,
  LW_GOV_COHORT_WAGE: true,
  LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER: true,
  LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA: true,
} as const;
type EconConfig = Pick<Config, keyof typeof ECON_CONFIG_KEYS>;
type GovConfig = Pick<Config, keyof typeof GOV_CONFIG_KEYS | 'LW_ECON_PRICES' | 'LW_ECON_MAX_WEEKS_PER_RUN'>;

export function economyOptionsFromConfig(c: EconConfig): EconomyOptions {
  return economyOptions({
    prices: resolveEconomyPrices(c.LW_ECON_PRICES),
    wageCapPerWorkerWeek: c.LW_ECON_WAGE_CAP_PER_WORKER_WEEK,
    netIssueBand: c.LW_ECON_NET_ISSUE_BAND,
    endowmentWeeks: c.LW_ECON_ENDOWMENT_WEEKS,
    evictionWeeks: c.LW_ECON_EVICTION_WEEKS,
    hardshipWeeks: c.LW_ECON_HARDSHIP_WEEKS,
    routeFactor: c.LW_ECON_ROUTE_FACTOR,
    maxWeeksPerRun: c.LW_ECON_MAX_WEEKS_PER_RUN,
    protectSlice: c.LW_ECON_PROTECT_SLICE,
  });
}

/** Opções do tesouro (LW_GOV_*), com os preços e o teto de semanas da economia. */
export function govOptionsFromConfig(c: GovConfig): GovOptions {
  return govOptions({
    termDays: c.LW_GOV_TERM_DAYS,
    turnoutBps: c.LW_GOV_TURNOUT_BPS,
    cohortWage: resolveCohortWage(c.LW_GOV_COHORT_WAGE),
    capWagePerWorker: c.LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER,
    capConsumptionPerCapita: c.LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA,
    prices: resolveEconomyPrices(c.LW_ECON_PRICES),
    maxWeeksPerRun: c.LW_ECON_MAX_WEEKS_PER_RUN,
  });
}
