import { z } from 'zod';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { seedCarlos } from './carlos.js';
import { seedSlicePlaces } from './slice-places.js';
import { generateIndividuals, REGIONS, seedPopulationMvp, worldVirtualTime } from '../domain/population/index.js';
import { resolveEconomyPrices } from '../domain/economy/index.js';
import { govOptions, resolveCohortWage, seedGovernment } from '../domain/government/index.js';

// `npm run seed` — popula o Carlos e a família Ramos, os lugares do slice, a população do MVP e o
// governo do estado (ADR 0011: eleição fictícia, mandatos, fiscal_params). Idempotente; exige `npm run migrate` antes.
const seedConfig = configFields.pick({
  LW_DATABASE_URL: true,
  LW_LOG_LEVEL: true,
  LW_POP_INDIVIDUAL_RATIO: true,
  LW_ECON_PRICES: true,
  LW_GOV_TERM_DAYS: true,
  LW_GOV_TURNOUT_BPS: true,
  LW_GOV_COHORT_WAGE: true,
  LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER: true,
  LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA: true,
});

async function main(): Promise<void> {
  loadDotEnv();
  const parsed = seedConfig.safeParse(process.env);
  if (!parsed.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  const logger = createLogger(parsed.data.LW_LOG_LEVEL);
  const pool = createPool(parsed.data.LW_DATABASE_URL, 1);
  try {
    const report = await seedCarlos(pool);
    logger.info(report, 'seed do Carlos concluído');
    logger.info(await seedSlicePlaces(pool), 'lugares do slice e apelidos semeados');
    // População do MVP (ADR 0006): 1.000 no estado = individualizados vivos + coortes; o gerador promove até LW_POP_INDIVIDUAL_RATIO (padrão 10%)
    // por região (semente LW_POP_SEED, padrão 'mvp'). Idempotente.
    logger.info(await seedPopulationMvp(pool), 'coortes e residências do MVP semeadas');
    const seed = process.env.LW_POP_SEED ?? 'mvp';
    for (const region of REGIONS) {
      const virtualTime = await worldVirtualTime(pool);
      logger.info({ region, ...(await generateIndividuals(pool, { seed, region, virtualTime, targetRatio: parsed.data.LW_POP_INDIVIDUAL_RATIO })) }, 'individualizados gerados');
    }
    // Governo (ADR 0011 §3.5): roda com LW_GOV_ENABLED desligado também (só o job e o vínculo dependem dele).
    const c = parsed.data;
    const gov = await seedGovernment(
      pool,
      govOptions({
        termDays: c.LW_GOV_TERM_DAYS,
        turnoutBps: c.LW_GOV_TURNOUT_BPS,
        cohortWage: resolveCohortWage(c.LW_GOV_COHORT_WAGE),
        capWagePerWorker: c.LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER,
        capConsumptionPerCapita: c.LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA,
        prices: resolveEconomyPrices(c.LW_ECON_PRICES),
      }),
    );
    logger.info(gov, 'governo do estado semeado');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
