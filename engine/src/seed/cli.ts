import { z } from 'zod';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { seedWorld } from './world.js';
import { loadJusticeRules } from '../domain/justice/rules.js';

// `npm run seed` — popula o Carlos e a família Ramos, os lugares do slice e a população do MVP; com
// LW_GOV_ENABLED=true ou `npm run seed -- --gov`, também o governo do estado (ADR 0011: Paleto Bay,
// eleição fictícia, mandatos, fiscal_params). A equipe do governador (F5-18: chefe da segurança,
// seguranças com as SUVs da escolta, o Carlos como motorista e a regra da escolta) só entra com o
// governo E LW_GOV_ESCORT_ENABLED=true: com a escolta desligada, o mundo é o mesmo do main.
// Com LW_POLICE_PATROL_ENABLED=true ou `-- --police`, os 4 PMs da patrulha com viatura (polícia
// física, Leva 1). Idempotente; exige `npm run migrate` antes.
const seedConfig = configFields.pick({
  LW_DATABASE_URL: true,
  LW_LOG_LEVEL: true,
  LW_GOV_ENABLED: true,
  LW_POP_INDIVIDUAL_RATIO: true,
  LW_ECON_PRICES: true,
  LW_GOV_TERM_DAYS: true,
  LW_GOV_TURNOUT_BPS: true,
  LW_GOV_COHORT_WAGE: true,
  LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER: true,
  LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA: true,
  LW_GOV_ESCORT_ENABLED: true,
  LW_GOV_ESCORT_THRESHOLD_A_CENTS: true,
  LW_GOV_ESCORT_THRESHOLD_B_CENTS: true,
  LW_GOV_ESCORT_FOLLOW_DISTANCE_M: true,
  LW_GOV_GUARDS_ENABLED: true,
  LW_GOV_RESIDENCE_ENABLED: true,
  LW_POLICE_PATROL_ENABLED: true,
  LW_POLICE_PATROL_CENTS_PER_CAR: true,
  LW_POLICE_PATROL_MIN_CARS: true,
  LW_POLICE_PATROL_MAX_CARS: true,
  LW_POLICE_PATROL_RADIUS_M: true,
});

async function main(): Promise<void> {
  loadDotEnv();
  const parsed = seedConfig.safeParse(process.env);
  if (!parsed.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--gov' && a !== '--police');
  if (unknown.length > 0) {
    console.error(`uso: npm run seed [-- --gov] [--police]  (argumento desconhecido: ${unknown.join(' ')})`);
    process.exit(1);
  }
  // Governo (ADR 0011 §10, emenda de 03/12/2026): só com LW_GOV_ENABLED=true ou com `--gov`. Sem
  // isso, o mundo semeado é o mesmo de antes do governo (sem Paleto Bay, sem eleitos promovidos).
  const withGov = parsed.data.LW_GOV_ENABLED || args.includes('--gov');
  const logger = createLogger(parsed.data.LW_LOG_LEVEL);
  const pool = createPool(parsed.data.LW_DATABASE_URL, 1);
  try {
    const c = parsed.data;
    // Mesmo seed da simulação da economia e do teste de fumaça (seed/world.ts). O gerador promove
    // até LW_POP_INDIVIDUAL_RATIO (padrão 10%) por região, com a semente LW_POP_SEED (padrão 'mvp').
    await seedWorld(
      pool,
      {
        gov: withGov,
        justiceTriggerRadiusM: loadJusticeRules(process.env).custody.triggerRadiusM,
        popSeed: process.env.LW_POP_SEED ?? 'mvp',
        individualRatio: c.LW_POP_INDIVIDUAL_RATIO,
        prices: c.LW_ECON_PRICES,
        govTermDays: c.LW_GOV_TERM_DAYS,
        govTurnoutBps: c.LW_GOV_TURNOUT_BPS,
        govCohortWage: c.LW_GOV_COHORT_WAGE,
        govCapWagePerWorker: c.LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER,
        govCapConsumptionPerCapita: c.LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA,
        ...(c.LW_GOV_ESCORT_ENABLED
          ? {
              govStaff: {
                thresholdACents: c.LW_GOV_ESCORT_THRESHOLD_A_CENTS,
                thresholdBCents: c.LW_GOV_ESCORT_THRESHOLD_B_CENTS,
                followDistanceM: c.LW_GOV_ESCORT_FOLLOW_DISTANCE_M,
              },
              govGuards: c.LW_GOV_GUARDS_ENABLED,
            }
          : {}),
        ...(c.LW_GOV_RESIDENCE_ENABLED ? { govResidence: true } : {}),
        // Patrulha (polícia física, Leva 1): só com LW_POLICE_PATROL_ENABLED ou `--police`.
        ...(c.LW_POLICE_PATROL_ENABLED || args.includes('--police')
          ? {
              police: {
                centsPerCar: c.LW_POLICE_PATROL_CENTS_PER_CAR,
                minCars: c.LW_POLICE_PATROL_MIN_CARS,
                maxCars: c.LW_POLICE_PATROL_MAX_CARS,
                radiusM: c.LW_POLICE_PATROL_RADIUS_M,
              },
            }
          : {}),
      },
      logger,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
