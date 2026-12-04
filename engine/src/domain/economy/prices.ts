import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Tabela de preços da economia (ADR 0008 §4, §8), em centavos de USD por semana, múltiplos de
 * 100 (o Qbox só aceita dólar inteiro). Valores ILUSTRATIVOS (documento §6.5): servem à
 * mecânica, não são calibração. Configuração: LW_ECON_PRICES (JSON parcial sobre os padrões).
 */
export interface EconomyPrices {
  /** Aluguel por região × tamanho do domicílio: [1, 2, 3–4, 5+ membros]. */
  rent: Record<string, [number, number, number, number]>;
  /** Comida por pessoa e semana, por faixa. */
  food: { child04: number; child514: number; adult: number; elder: number };
  /** Transporte por dia de trabalho, ida e volta (quem não tem veículo próprio). */
  transportPerDay: number;
  /** Combustível: preço por litro (centavos) e consumo (L/100 km). */
  fuelPerLiter: number;
  litersPer100Km: number;
  /** Consumo "outros" das coortes por pessoa e semana, por faixa de renda (só indicador). */
  cohortOther: { none: number; low: number; mid: number; high: number };
  /** Teto do dote por pessoa, pela faixa de renda dela na semana do dote (§3.4). */
  endowmentCap: { none: number; low: number; mid: number; high: number };
  /**
   * Renda mínima por semana e unidade econômica com adulto (18+), por região (F4-01): o fechamento
   * completa a renda da semana até este piso (chave econ:wage:floor:). Região sem valor usa o piso
   * calculado: aluguel de 1 pessoa + comida de 1 adulto (gastos básicos de um domicílio de 1
   * adulto, decisão do guardião). 0 desliga a renda mínima na região.
   */
  minIncome: Record<string, number>;
  /**
   * Consumo discricionário (lazer e bens, F4-01): fração, em pontos-base, da sobra de renda da
   * semana (renda − despesas devidas) que a unidade gasta, só do saldo disponível e sem nunca virar
   * dívida. 0 desliga.
   */
  discretionaryBps: number;
}

export const DEFAULT_ECONOMY_PRICES: EconomyPrices = {
  // paleto_bay só tem coortes depois do seed do governo (ADR 0011 §3.1); interior, mais barato que Los Santos.
  // Calibração F4-01: aluguel de 1 pessoa em Los Santos a ~45% do salário baixo do gerador, e o
  // degrau por tamanho menor (a casa de família custa pouco mais), para o domicílio de renda baixa
  // com filhos não fechar no vermelho toda semana.
  rent: { los_santos: [20_000, 23_000, 26_000, 30_000], sandy_shores: [12_000, 14_000, 16_000, 19_000], paleto_bay: [14_000, 16_000, 18_000, 21_000] },
  food: { child04: 3_000, child514: 5_000, adult: 8_000, elder: 7_000 },
  transportPerDay: 600,
  fuelPerLiter: 180,
  litersPer100Km: 9,
  cohortOther: { none: 2_000, low: 5_000, mid: 12_000, high: 30_000 },
  endowmentCap: { none: 20_000, low: 60_000, mid: 120_000, high: 200_000 },
  minIncome: {},
  discretionaryBps: 6_000,
};

const cents = z.number().int().min(0).max(100_000_000);
const dollars = cents.refine((v) => v % 100 === 0, 'valor em dólar inteiro (múltiplo de 100 centavos)');

export const economyPricesOverrideSchema = z
  .object({
    rent: z.record(z.string().regex(/^[a-z0-9_]+$/), z.tuple([dollars, dollars, dollars, dollars])).optional(),
    food: z.object({ child04: dollars, child514: dollars, adult: dollars, elder: dollars }).partial().strict().optional(),
    transportPerDay: dollars.optional(),
    fuelPerLiter: cents.optional(),
    litersPer100Km: z.number().min(0).max(100).optional(),
    cohortOther: z.object({ none: dollars, low: dollars, mid: dollars, high: dollars }).partial().strict().optional(),
    endowmentCap: z.object({ none: dollars, low: dollars, mid: dollars, high: dollars }).partial().strict().optional(),
    minIncome: z.record(z.string().regex(/^[a-z0-9_]+$/), dollars).optional(),
    discretionaryBps: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
export type EconomyPricesOverride = z.infer<typeof economyPricesOverrideSchema>;

/** Sobrepõe só as chaves definidas (`undefined` não apaga o padrão). */
function pick<T extends Record<string, number>>(base: T, over: Partial<Record<keyof T, number | undefined>> | undefined): T {
  const out = { ...base };
  for (const k of Object.keys(base) as (keyof T)[]) {
    const v = over?.[k];
    if (v !== undefined) out[k] = v as T[keyof T];
  }
  return out;
}

export function resolveEconomyPrices(o: EconomyPricesOverride = {}): EconomyPrices {
  return {
    rent: { ...DEFAULT_ECONOMY_PRICES.rent, ...(o.rent ?? {}) },
    food: pick(DEFAULT_ECONOMY_PRICES.food, o.food),
    transportPerDay: o.transportPerDay ?? DEFAULT_ECONOMY_PRICES.transportPerDay,
    fuelPerLiter: o.fuelPerLiter ?? DEFAULT_ECONOMY_PRICES.fuelPerLiter,
    litersPer100Km: o.litersPer100Km ?? DEFAULT_ECONOMY_PRICES.litersPer100Km,
    cohortOther: pick(DEFAULT_ECONOMY_PRICES.cohortOther, o.cohortOther),
    endowmentCap: pick(DEFAULT_ECONOMY_PRICES.endowmentCap, o.endowmentCap),
    minIncome: { ...DEFAULT_ECONOMY_PRICES.minIncome, ...(o.minIncome ?? {}) },
    discretionaryBps: o.discretionaryBps ?? DEFAULT_ECONOMY_PRICES.discretionaryBps,
  };
}

/** Piso da renda mínima semanal na região (F4-01): o configurado, ou aluguel de 1 pessoa + comida de 1 adulto. */
export function minIncomeFor(region: string, p: EconomyPrices): number {
  const set = p.minIncome[region];
  if (set !== undefined) return set;
  return (p.rent[region] ?? p.rent.los_santos!)[0] + p.food.adult;
}

/** JSON com chaves ordenadas (a versão não depende da ordem em que o JSON foi escrito). */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Versão (hash curto) da configuração que fechou a semana; gravada no marcador. */
export function configVersion(v: unknown): string {
  return createHash('sha256').update(stable(v)).digest('hex').slice(0, 12);
}
