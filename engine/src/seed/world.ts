import type { Logger } from 'pino';
import type { Pool } from '../db.js';
import { resolveEconomyPrices, type EconomyPricesOverride } from '../domain/economy/index.js';
import {
  govOptions,
  resolveCohortWage,
  seedGovernment,
  seedGovernorStaff,
  seedResidenceGuards,
  type CohortWageOverride,
  type EscortRulesInput,
} from '../domain/government/index.js';
import { configurePopulation, generateIndividuals, REGIONS, seedPopulationMvp, worldVirtualTime } from '../domain/population/index.js';
import { seedJusticeFacilities } from '../domain/justice/facilities.js';
import { seedPolicePatrol, type PatrolRuleInput } from '../domain/police/index.js';
import { seedCarlos } from './carlos.js';
import { seedSlicePlaces } from './slice-places.js';

/**
 * Seed padrão do mundo (`npm run seed`), reaproveitado pela simulação da economia e pelo teste
 * de fumaça "ligar no servidor": Carlos e família Ramos, lugares do slice, população do MVP, o
 * governo (só com `gov`) e o gerador de individualizados por região. Idempotente.
 */
export interface SeedWorldOptions {
  gov: boolean;
  /** Raio de gatilho da custódia (LW_CAPTURE_*); com ele, semeia delegacia e penitenciária (ADR 0009 §6.3). */
  justiceTriggerRadiusM?: number;
  /** Semente do gerador (LW_POP_SEED, padrão 'mvp'). */
  popSeed?: string;
  individualRatio?: number;
  prices?: EconomyPricesOverride;
  govTermDays?: number;
  govTurnoutBps?: number;
  govCohortWage?: CohortWageOverride;
  govCapWagePerWorker?: number;
  govCapConsumptionPerCapita?: number;
  /**
   * Equipe do governador e regra da escolta (F5-18). Só com `gov` e só quando o chamador liga a
   * escolta (LW_GOV_ESCORT_ENABLED): a simulação da economia e o teste de fumaça não passam isto,
   * então o mundo deles é o do main (sem os 3 NPCs, os 2 carros e o número do chefe).
   */
  govStaff?: EscortRulesInput;
  /** Task E (LW_GOV_GUARDS_ENABLED): seguranças com número, jeito e temperamento. Só com `govStaff`. */
  govGuards?: boolean;
  /** Residência oficial (LW_GOV_RESIDENCE_ENABLED): quatro seguranças de posto fixo. Só com `gov`. */
  govResidence?: boolean;
  /** Patrulha (polícia física, Leva 1): com ela, 4 PMs com viatura em Mission Row e a regra de viaturas. */
  police?: PatrolRuleInput;
}

type Log = Pick<Logger, 'info' | 'warn'>;
const silent: Log = { info: () => undefined, warn: () => undefined };

export async function seedWorld(pool: Pool, o: SeedWorldOptions, logger: Log = silent): Promise<void> {
  // A promoção (o eleito e o secretariado do seed) lê a semente da configuração da população.
  configurePopulation({ seed: o.popSeed ?? 'mvp' });
  logger.info(await seedCarlos(pool), 'seed do Carlos concluído');
  logger.info(await seedSlicePlaces(pool), 'lugares do slice e apelidos semeados');
  if (o.justiceTriggerRadiusM !== undefined) {
    logger.info(await seedJusticeFacilities(pool, { triggerRadiusM: o.justiceTriggerRadiusM }), 'instalações da custódia semeadas');
  }
  if (o.police) {
    logger.info(await seedPolicePatrol(pool, o.police), 'policiais da patrulha semeados');
  }
  // População do MVP (ADR 0006): 1.000 no estado = individualizados vivos + coortes. Idempotente.
  logger.info(await seedPopulationMvp(pool), 'coortes e residências do MVP semeadas');
  if (o.gov) {
    // Antes do gerador: os eleitos saem das coortes e contam na meta de individualizados, e
    // Paleto Bay (região, coortes, residências) já existe quando o gerador passa por ela.
    const gov = await seedGovernment(
      pool,
      govOptions({
        ...(o.govTermDays !== undefined ? { termDays: o.govTermDays } : {}),
        ...(o.govTurnoutBps !== undefined ? { turnoutBps: o.govTurnoutBps } : {}),
        cohortWage: resolveCohortWage(o.govCohortWage ?? {}),
        ...(o.govCapWagePerWorker !== undefined ? { capWagePerWorker: o.govCapWagePerWorker } : {}),
        ...(o.govCapConsumptionPerCapita !== undefined ? { capConsumptionPerCapita: o.govCapConsumptionPerCapita } : {}),
        prices: resolveEconomyPrices(o.prices ?? {}),
      }),
    );
    logger.info(gov, 'governo do estado semeado');
    if (o.govStaff) {
      logger.info(await seedGovernorStaff(pool, o.govStaff, { guards: o.govGuards === true, logger }), 'equipe do governador e regra da escolta semeadas');
    }
    if (o.govResidence) {
      logger.info(await seedResidenceGuards(pool), 'seguranças da residência oficial semeados');
    }
  } else {
    logger.info('governo não semeado (LW_GOV_ENABLED=false e sem --gov)');
  }
  // O gerador promove até LW_POP_INDIVIDUAL_RATIO (padrão 10%) por região existente. Idempotente.
  const seed = o.popSeed ?? 'mvp';
  const existing = new Set((await pool.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code));
  for (const region of REGIONS.filter((r) => existing.has(r))) {
    const virtualTime = await worldVirtualTime(pool);
    const report = await generateIndividuals(pool, {
      seed,
      region,
      virtualTime,
      ...(o.individualRatio !== undefined ? { targetRatio: o.individualRatio } : {}),
    });
    logger.info({ region, ...report }, 'individualizados gerados');
  }
}
