import { z } from 'zod';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { seedCarlos } from './carlos.js';
import { seedSlicePlaces } from './slice-places.js';
import { seedJusticeFacilities } from '../domain/justice/facilities.js';
import { loadJusticeRules } from '../domain/justice/rules.js';
import { generateIndividuals, REGIONS, seedPopulationMvp, worldVirtualTime } from '../domain/population/index.js';

// `npm run seed` — popula o Carlos e a família Ramos, os lugares do slice e a população do MVP. Idempotente; exige `npm run migrate` antes.
const seedConfig = configFields.pick({ LW_DATABASE_URL: true, LW_LOG_LEVEL: true, LW_POP_INDIVIDUAL_RATIO: true });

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
    // Delegacia e penitenciária com os slots da custódia (ADR 0009 §6.3); valida o raio de gatilho.
    const triggerRadiusM = loadJusticeRules(process.env).custody.triggerRadiusM;
    logger.info(await seedJusticeFacilities(pool, { triggerRadiusM }), 'instalações da custódia semeadas');
    // População do MVP (ADR 0006): 1.000 no estado = individualizados vivos + coortes; o gerador promove até LW_POP_INDIVIDUAL_RATIO (padrão 10%)
    // por região (semente LW_POP_SEED, padrão 'mvp'). Idempotente.
    logger.info(await seedPopulationMvp(pool), 'coortes e residências do MVP semeadas');
    const seed = process.env.LW_POP_SEED ?? 'mvp';
    for (const region of REGIONS) {
      const virtualTime = await worldVirtualTime(pool);
      logger.info({ region, ...(await generateIndividuals(pool, { seed, region, virtualTime, targetRatio: parsed.data.LW_POP_INDIVIDUAL_RATIO })) }, 'individualizados gerados');
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
