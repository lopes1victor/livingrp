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

/** Pesos do voto (§4.3), em milésimos inteiros: versionados em gov_rules_versions. */
export interface VoteWeights {
  party: number;
  gov: number;
  base: number;
  /** Interesses do deputado (termo I, emenda 3 do ADR 0011). */
  interest: number;
  deal: number;
  theta: number;
  epsilon: number;
}

export const DEFAULT_VOTE_WEIGHTS: VoteWeights = { party: 400, gov: 300, base: 300, interest: 250, deal: 250, theta: 100, epsilon: 20 };

const milli = z.number().int().min(0).max(10_000);
export const govVoteWeightsOverrideSchema = z
  .object({ party: milli, gov: milli, base: milli, interest: milli, deal: milli, theta: milli, epsilon: z.number().int().min(0).max(1000) })
  .partial()
  .strict();
export type VoteWeightsOverride = z.infer<typeof govVoteWeightsOverrideSchema>;

export function resolveVoteWeights(o: VoteWeightsOverride = {}): VoteWeights {
  const w = { ...DEFAULT_VOTE_WEIGHTS };
  for (const k of Object.keys(w) as Array<keyof VoteWeights>) {
    const v = o[k];
    if (v !== undefined) w[k] = v;
  }
  return w;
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
  /** Duração da votação e prazo de sanção, em dias virtuais (LW_GOV_VOTING_DAYS, LW_GOV_SANCTION_DAYS). */
  votingDays: number;
  sanctionDays: number;
  /** Pesos da função S (LW_GOV_VOTE_WEIGHTS) e o valor do cargo oferecido (LW_GOV_OFFER_APPOINT). */
  voteWeights: VoteWeights;
  offerAppoint: number;
  /** Faixa das alíquotas aceitas num projeto (LW_GOV_TAX_MIN_BPS, LW_GOV_TAX_MAX_BPS). */
  taxMinBps: number;
  taxMaxBps: number;
  /** Projetos do governador em votação ao mesmo tempo (LW_GOV_OPEN_BILLS_MAX). */
  openBillsMax: number;
  /** Semente do desempate ε (LW_GOV_WORLD_SEED). */
  worldSeed: string;
  /** Prazo do `appoint` depois do fechamento da votação (LW_COMMITMENT_DEFAULT_DEADLINE_H). */
  commitmentDeadlineH: number;
  /**
   * Estado quebrado (LW_GOV_FISCAL_CRISIS, roteiro v1 §10.1): com o marcador semeado, as semanas a
   * partir da primeira da crise fecham com juros, contas a pagar, atrasos e revisão da nota.
   */
  fiscalCrisis: boolean;
  /**
   * Contingenciamento por decreto (budget.freeze, LW_GOV_FREEZE_MAX_BPS): quanto do gasto de cada
   * área (bps do gasto da área pela lei vigente) o governador pode congelar.
   */
  freezeMaxBps: number;
  /**
   * Catálogo de leis, Leva 1 (LW_LAWS_L1_ENABLED, ADR 0014): presente = o efeito set_policy_param é
   * aceito na proposta. `seeds` são os valores do seed de cada parâmetro (a configuração LW_* de hoje).
   * Ausente (padrão) = só os três efeitos fiscais.
   */
  laws?: { seeds: Record<string, number> };
}

export const DEFAULT_GOV_OPTIONS: GovOptions = {
  termDays: 28,
  turnoutBps: 7000,
  cohortWage: DEFAULT_COHORT_WAGE,
  capWagePerWorker: 150_000,
  capConsumptionPerCapita: 100_000,
  prices: DEFAULT_ECONOMY_PRICES,
  maxWeeksPerRun: 8,
  votingDays: 2,
  sanctionDays: 2,
  voteWeights: DEFAULT_VOTE_WEIGHTS,
  offerAppoint: 250,
  taxMinBps: 0,
  taxMaxBps: 4000,
  openBillsMax: 3,
  worldSeed: 'livingworld',
  commitmentDeadlineH: 72,
  fiscalCrisis: false,
  freezeMaxBps: 3000,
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
