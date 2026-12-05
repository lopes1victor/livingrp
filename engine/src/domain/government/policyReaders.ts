import type { PoolClient } from '../../db.js';
import type { EconomyOptions } from '../economy/close.js';
import { weekOf, type Week } from '../economy/weeks.js';
import type { Crime, JusticeRules, JusticeRulesAt } from '../justice/rules.js';
import type { AffinityCells } from './crisis.js';
import { affinityMilli, seedValues, type LawSeedConfig } from './lawCatalog.js';
import { MUNICIPALITIES, POLL_BANDS } from './options.js';
import { policySnapshot, valuesOf, type PolicySnapshot } from './policy.js';

/**
 * Leitores da Leva 1 do ADR 0014: cada domínio que tem um parâmetro do catálogo recebe um gancho que
 * lê o vigente (`policySnapshot`) e troca o valor da configuração. Os domínios não conhecem o governo:
 * o runtime liga os ganchos com LW_LAWS_L1_ENABLED. Só leitura de `policy_params` (LEI-10).
 *
 * Com o valor igual ao do seed, a regra sai igual à da configuração (mesmo hash, mesma versão).
 */

/** Os valores do seed a partir da configuração de hoje (LW_* da justiça e da economia). */
export function lawSeedConfig(justice: JusticeRules, evictionWeeks: number): LawSeedConfig {
  return {
    bookingHours: justice.custody.bookingHours,
    warrantTtlDays: justice.warrantTtlDays,
    maxOfficers: justice.capture.maxOfficers,
    maxAttempts: justice.capture.maxAttempts,
    evictionWeeks,
  };
}

export const lawSeeds = (justice: JusticeRules, evictionWeeks: number) => seedValues(lawSeedConfig(justice, evictionWeeks));

/** L1-02: 0 = só homicídio, sequestro e fuga; 1 = a lista da configuração; 2 = a lista + agressão e furto. */
const REMAND_GRAVE: readonly Crime[] = ['kidnapping', 'homicide', 'escape'];
const REMAND_EXTRA: readonly Crime[] = ['assault', 'theft'];

export function remandCrimesAt(base: readonly Crime[], level: number): Crime[] {
  if (level <= 0) return base.filter((c) => REMAND_GRAVE.includes(c));
  if (level >= 2) return [...base, ...REMAND_EXTRA.filter((c) => !base.includes(c))];
  return [...base];
}

/** L1-01: faixa da pena × escala (bps), em dias inteiros (trunca). */
export function scaledSentenceDays(base: JusticeRules['custody']['sentenceDays'], scaleBps: number): JusticeRules['custody']['sentenceDays'] {
  if (scaleBps === 10_000) return base;
  const s = BigInt(scaleBps);
  return Object.fromEntries(
    Object.entries(base).map(([crime, [lo, hi]]) => [crime, [Number((BigInt(lo) * s) / 10_000n), Number((BigInt(hi) * s) / 10_000n)]]),
  ) as JusticeRules['custody']['sentenceDays'];
}

/** As regras da justiça com os valores vigentes (puro). Valor no seed = regra da configuração. */
export function applyJusticePolicy(base: JusticeRules, snap: PolicySnapshot, seeds: Readonly<Record<string, number>>): JusticeRules {
  const v = (k: string) => snap[k]?.value ?? seeds[k]!;
  const remand = v('justice.remand_level');
  return {
    ...base,
    warrantTtlDays: v('justice.warrant_ttl_days'),
    capture: { ...base.capture, maxOfficers: v('police.officers_per_operation'), maxAttempts: v('police.capture_max_attempts') },
    custody: {
      ...base.custody,
      bookingHours: v('justice.booking_hours'),
      remandCrimes: remand === seeds['justice.remand_level'] ? base.custody.remandCrimes : remandCrimesAt(base.custody.remandCrimes, remand),
      sentenceDays: scaledSentenceDays(base.custody.sentenceDays, v('justice.sentence_scale_bps')),
    },
  };
}

/** Gancho da justiça (JusticeOptions.rulesAt): regras vigentes na semana de `at` e na região. */
export function justiceRulesAt(seeds: Readonly<Record<string, number>>): JusticeRulesAt {
  return async (client, base, at, region) => {
    const snap = await policySnapshot(client, weekOf(at).period, region, seeds);
    return { rules: applyJusticePolicy(base, snap, seeds), policy: snap };
  };
}

/** Gancho da economia (EconomyOptions.policyAt): o prazo de despejo vigente na semana fechada (L1-08). */
export function economyPolicyAt(seeds: Readonly<Record<string, number>>): NonNullable<EconomyOptions['policyAt']> {
  return async (client: PoolClient, week: Week) => {
    const snap = await policySnapshot(client, week.period, null, seeds);
    return { evictionWeeks: snap['econ.eviction_weeks']!.value };
  };
}

/** Gancho da migração (L1-09): multiplicador da imigração das coortes de cada município. */
export function immigrationMultiplierAt(seeds: Readonly<Record<string, number>>): (client: PoolClient, at: Date) => Promise<ReadonlyMap<string, number>> {
  return async (client, at) => {
    const out = new Map<string, number>();
    const week = weekOf(at).period;
    for (const r of MUNICIPALITIES) {
      const bps = (await policySnapshot(client, week, r, seeds))['population.immigration_bps']!.value;
      if (bps !== 10_000) out.set(r, bps / 10_000);
    }
    return out;
  };
}

/**
 * Afinidade das leis (ADR 0014 §4.5) de cada município e faixa, com os valores vigentes na semana
 * (parâmetro regional: o valor da região da célula). Só leitura: quem grava a pesquisa é o tesouro.
 */
export async function affinityByRegion(client: Pick<PoolClient, 'query'>, week: string, seeds: Readonly<Record<string, number>>): Promise<AffinityCells> {
  const out: AffinityCells = {};
  for (const r of MUNICIPALITIES) {
    const values = valuesOf(await policySnapshot(client, week, r, seeds));
    out[r] = Object.fromEntries(POLL_BANDS.map((b) => [b, affinityMilli(b, values, seeds)])) as AffinityCells[string];
  }
  return out;
}
