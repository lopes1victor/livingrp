import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { ECON_CONFIG_KEYS, economyOptionsFromConfig, GOV_CONFIG_KEYS, govOptionsFromConfig } from '../domain/economy/from-config.js';
import { simulateEconomy, type SimReport } from '../domain/economy/simulate.js';
import { loadDotEnv } from '../env.js';
import { runMigrations } from '../migrate.js';
import { seedWorld } from '../seed/world.js';

/**
 * npm run econ:sim -- [--weeks 8] [--gov] [--json] [--keep]
 *
 * Simulação da economia (calibração F4-01) numa BASE DESCARTÁVEL (lw_econsim_<aleatório>) no
 * mesmo servidor de LW_DATABASE_URL: migra, roda o seed padrão (`npm run seed`; com --gov, também o
 * governo), fecha `--weeks` semanas virtuais com a configuração LW_ECON_* do ambiente e imprime,
 * por semana, unidades, fração com dívida aberta, distribuição do saldo, renda mínima, conferências
 * E1–E5 (E6 com --gov) e alertas. Sai com 1 se alguma semana falhar na meta (conferência não ok,
 * alerta, metade ou mais das unidades endividadas). A base do jogo NÃO é tocada; a descartável é
 * apagada no fim (`--keep` a mantém para investigar).
 */
const SCRATCH_PREFIX = 'lw_econsim_';
const simConfig = configFields.pick({ LW_DATABASE_URL: true, LW_POP_INDIVIDUAL_RATIO: true, ...ECON_CONFIG_KEYS, ...GOV_CONFIG_KEYS });

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function admin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const usd = (c: number) => `$${(c / 100).toFixed(0)}`;

function table(r: SimReport): string {
  const lines = [
    'semana    unid  dívida  %dív  min.renda  discric.  p10     p50     p90      Gini  top10  E1-5  e5/pc   E6    alertas',
  ];
  for (const w of r.weeks) {
    lines.push(
      [
        w.period.padEnd(9),
        String(w.units).padStart(4),
        String(w.in_debt).padStart(7),
        `${Math.round(w.in_debt_share * 100)}%`.padStart(5),
        `${w.min_income_units}/${usd(w.min_income_cents)}`.padStart(10),
        usd(w.discretionary_cents).padStart(9),
        usd(w.balance.p10).padStart(7),
        usd(w.balance.p50).padStart(7),
        usd(w.balance.p90).padStart(8),
        w.balance.gini.toFixed(2).padStart(5),
        w.balance.top10_share.toFixed(2).padStart(6),
        String(w.check.ok).padStart(5),
        (w.check.net_per_capita === null ? '-' : usd(w.check.net_per_capita)).padStart(7),
        (w.treasury_check === null ? '-' : String(w.treasury_check.ok)).padStart(5),
        `  ${w.alerts.length}`,
      ].join(' '),
    );
  }
  lines.push(`meta: ${r.ok ? 'OK' : 'FALHOU'} (E1–E5 ok, sem alertas, menos da metade endividada${r.weeks[0]?.treasury_check ? ', E6 ok' : ''})`);
  return lines.join('\n');
}

async function main(): Promise<void> {
  loadDotEnv();
  const { values } = parseArgs({
    options: {
      weeks: { type: 'string', default: '8' },
      gov: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
    },
  });
  const weeks = Number(values.weeks);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 104) throw new Error('--weeks deve ser inteiro de 1 a 104');
  const parsed = simConfig.safeParse(process.env);
  if (!parsed.success) throw new Error(`Configuração inválida:
${z.prettifyError(parsed.error)}`);
  const config = parsed.data;
  const name = `${SCRATCH_PREFIX}${randomBytes(4).toString('hex')}`;
  await admin(config.LW_DATABASE_URL, (c) => c.query(`CREATE DATABASE ${name}`));
  const pool = createPool(withDatabase(config.LW_DATABASE_URL, name), 4);
  let report: SimReport;
  try {
    await runMigrations(pool);
    await seedWorld(pool, {
      gov: values.gov,
      popSeed: process.env.LW_POP_SEED ?? 'mvp',
      individualRatio: config.LW_POP_INDIVIDUAL_RATIO,
      prices: config.LW_ECON_PRICES,
      govTermDays: config.LW_GOV_TERM_DAYS,
      govTurnoutBps: config.LW_GOV_TURNOUT_BPS,
      govCohortWage: config.LW_GOV_COHORT_WAGE,
      govCapWagePerWorker: config.LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER,
      govCapConsumptionPerCapita: config.LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA,
    });
    report = await simulateEconomy(pool, economyOptionsFromConfig(config), { weeks, gov: values.gov ? govOptionsFromConfig(config) : null });
  } finally {
    await pool.end();
    if (!values.keep) await admin(config.LW_DATABASE_URL, (c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    else console.error(`base mantida: ${name}`);
  }
  console.log(values.json ? JSON.stringify(report, null, 2) : table(report));
  if (!report.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
