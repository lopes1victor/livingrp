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
import { resolveEconomyPrices } from '../domain/economy/index.js';
import { govOptions, resolveCohortWage, seedGovernment } from '../domain/government/index.js';

// `npm run seed` — popula o Carlos e a família Ramos, os lugares do slice e a população do MVP; com
// LW_GOV_ENABLED=true ou `npm run seed -- --gov`, também o governo do estado (ADR 0011: Paleto Bay,
// eleição fictícia, mandatos, fiscal_params). Idempotente; exige `npm run migrate` antes.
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
});

async function main(): Promise<void> {
  loadDotEnv();
  const parsed = seedConfig.safeParse(process.env);
  if (!parsed.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--gov');
  if (unknown.length > 0) {
    console.error(`uso: npm run seed [-- --gov]  (argumento desconhecido: ${unknown.join(' ')})`);
    process.exit(1);
  }
  // Governo (ADR 0011 §10, emenda de 03/12/2026): só com LW_GOV_ENABLED=true ou com `--gov`. Sem
  // isso, o mundo semeado é o mesmo de antes do governo (sem Paleto Bay, sem eleitos promovidos).
  const withGov = parsed.data.LW_GOV_ENABLED || args.includes('--gov');
  const logger = createLogger(parsed.data.LW_LOG_LEVEL);
  const pool = createPool(parsed.data.LW_DATABASE_URL, 1);
  try {
    const report = await seedCarlos(pool);
    logger.info(report, 'seed do Carlos concluído');
    logger.info(await seedSlicePlaces(pool), 'lugares do slice e apelidos semeados');
    // Delegacia e penitenciária com os slots da custódia (ADR 0009 §6.3); valida o raio de gatilho.
    const triggerRadiusM = loadJusticeRules(process.env).custody.triggerRadiusM;
    logger.info(await seedJusticeFacilities(pool, { triggerRadiusM }), 'instalações da custódia semeadas');
    // População do MVP (ADR 0006): 1.000 no estado = individualizados vivos + coortes. Idempotente.
    logger.info(await seedPopulationMvp(pool), 'coortes e residências do MVP semeadas');
    if (withGov) {
      // Antes do gerador: os eleitos saem das coortes e contam na meta de individualizados, e
      // Paleto Bay (região, coortes, residências) já existe quando o gerador passa por ela.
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
    } else {
      logger.info('governo não semeado (LW_GOV_ENABLED=false e sem --gov)');
    }
    // O gerador promove até LW_POP_INDIVIDUAL_RATIO (padrão 10%) por região existente (semente
    // LW_POP_SEED, padrão 'mvp'). Idempotente.
    const seed = process.env.LW_POP_SEED ?? 'mvp';
    const existing = new Set((await pool.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code));
    for (const region of REGIONS.filter((r) => existing.has(r))) {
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
