import { AREAS, OPINION_RULES, PARTIES, type Area, type PartyCode, type PollBand } from './options.js';

/**
 * Contas do governo (ADR 0011), todas em inteiros. Divisão trunca em direção a zero (`tdiv`, igual
 * ao `/` inteiro do Postgres); valores em dinheiro descem para múltiplo de 100 (`floor100`). As
 * multiplicações passam por BigInt: nenhum ponto flutuante entra na conta.
 */

/** a / b truncado em direção a zero (inteiros). */
export function tdiv(a: number | bigint, b: number | bigint): number {
  const bb = BigInt(b);
  if (bb === 0n) throw new RangeError('divisão por zero');
  return Number(BigInt(a) / bb);
}

/** floor(a × b / d) para inteiros ≥ 0. */
export function mulDiv(a: number | bigint, b: number | bigint, d: number | bigint): number {
  const aa = BigInt(a);
  const bb = BigInt(b);
  if (aa < 0n || bb < 0n) throw new RangeError('mulDiv só para valores ≥ 0');
  return Number((aa * bb) / BigInt(d));
}

/** Maior múltiplo de 100 ≤ v (v ≥ 0). */
export function floor100(v: number): number {
  if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`floor100: ${v}`);
  return v - (v % 100);
}

/** floor100(base × bps / 10000): imposto, gasto por área e teto (§6.2, §6.3). */
export function applyBps(base: number, bps: number): number {
  return floor100(mulDiv(base, bps, 10_000));
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Ordem de desempate dos partidos (§3.3): renova, popular, mercado. */
const partyRank = (p: string) => {
  const i = (PARTIES as readonly string[]).indexOf(p);
  return i < 0 ? PARTIES.length : i;
};

/**
 * Votos repartidos por fatias em bps, com o resto pelo maior resto (§3.5); empate de restos pela
 * ordem dos partidos. Σ = total exato.
 */
export function splitVotes(total: number, sharesBps: Partial<Record<PartyCode, number>>): Record<PartyCode, number> {
  const parties = (Object.keys(sharesBps) as PartyCode[]).sort((a, b) => partyRank(a) - partyRank(b));
  const sumBps = parties.reduce((s, p) => s + (sharesBps[p] ?? 0), 0);
  if (sumBps !== 10_000) throw new RangeError(`fatias somam ${sumBps} bps (esperado 10000)`);
  const out = {} as Record<PartyCode, number>;
  const rest: Array<{ p: PartyCode; r: bigint }> = [];
  let given = 0;
  for (const p of parties) {
    const prod = BigInt(total) * BigInt(sharesBps[p]!);
    out[p] = Number(prod / 10_000n);
    given += out[p];
    rest.push({ p, r: prod % 10_000n });
  }
  rest.sort((a, b) => (a.r === b.r ? partyRank(a.p) - partyRank(b.p) : a.r > b.r ? -1 : 1));
  for (let i = 0; given < total; i++, given++) out[rest[i % rest.length]!.p]++;
  return out;
}

/**
 * D'Hondt (§3.5): cada cadeira vai ao maior quociente votos / (cadeiras + 1). Comparação exata por
 * produto cruzado; empate pela ordem dos partidos.
 */
export function dhondt(votes: Partial<Record<PartyCode, number>>, seats: number): Record<PartyCode, number> {
  const parties = (Object.keys(votes) as PartyCode[]).sort((a, b) => partyRank(a) - partyRank(b));
  const won = Object.fromEntries(parties.map((p) => [p, 0])) as Record<PartyCode, number>;
  for (let s = 0; s < seats; s++) {
    let best: PartyCode | null = null;
    for (const p of parties) {
      if (best === null) {
        best = p;
        continue;
      }
      // votes[p] / (won[p] + 1) > votes[best] / (won[best] + 1)
      const lhs = BigInt(votes[p]!) * BigInt(won[best] + 1);
      const rhs = BigInt(votes[best]!) * BigInt(won[p] + 1);
      if (lhs > rhs) best = p;
    }
    won[best!]++;
  }
  return won;
}

/** Partido vencedor por maioria simples; empate pela ordem dos partidos. */
export function plurality(votes: Partial<Record<PartyCode, number>>): PartyCode {
  return (Object.keys(votes) as PartyCode[]).sort((a, b) => votes[b]! - votes[a]! || partyRank(a) - partyRank(b))[0]!;
}

/**
 * `base(região)` da aprovação (§7): levemente positiva onde a chapa do governador venceu,
 * simétrica e limitada onde perdeu. Fatias em bps; a margem vira pontos por divisão truncada.
 */
export function baseApproval(
  govParty: PartyCode,
  sharesBps: Partial<Record<PartyCode, number>>,
): { base: number; gov_bps: number; second_bps?: number; winner_bps?: number; margin: number } {
  const gov = sharesBps[govParty] ?? 0;
  const others = (Object.keys(sharesBps) as PartyCode[]).filter((p) => p !== govParty).map((p) => sharesBps[p] ?? 0);
  const best = others.length ? Math.max(...others) : 0;
  if (gov >= best) {
    const margin = tdiv(gov - best, 100);
    return { base: clamp(5 + margin, 5, 15), gov_bps: gov, second_bps: best, margin };
  }
  const margin = tdiv(best - gov, 100);
  return { base: clamp(-5 - margin, -10, -5), gov_bps: gov, winner_bps: best, margin };
}

export interface FiscalSnapshot {
  income_tax_bps: number;
  consumption_tax_bps: number;
  /** Gasto semanal por área (o gov:spend da semana), centavos. */
  spend: Record<Area, number>;
  /** População do estado no fim da semana (coortes + individualizados vivos). */
  population: number;
}

/**
 * Termo fiscal da opinião em milipontos (§7): alíquotas contra as do seed, gasto per capita por
 * área contra o do seed. Cada parcela trunca em direção a zero.
 */
export function opinionFiscalMilli(band: PollBand, now: FiscalSnapshot, seed: FiscalSnapshot): { fiscal: number; parts: Record<string, number> } {
  const w = OPINION_RULES.weight[band];
  const parts: Record<string, number> = {};
  parts.income = -tdiv(BigInt(now.income_tax_bps - seed.income_tax_bps) * BigInt(OPINION_RULES.k_tax) * BigInt(w.income), 100);
  parts.consumption = -tdiv(BigInt(now.consumption_tax_bps - seed.consumption_tax_bps) * BigInt(OPINION_RULES.k_tax) * BigInt(w.consumption), 100);
  for (const a of AREAS) {
    const denom = BigInt(seed.spend[a]) * BigInt(now.population);
    const r = denom === 0n ? 0 : tdiv(BigInt(now.spend[a]) * BigInt(seed.population) * 1000n, denom) - 1000;
    parts[a] = tdiv(BigInt(OPINION_RULES.k_spend) * BigInt(r) * BigInt(OPINION_RULES.pref[band][a]), 1000);
  }
  // −0 vira 0 (JSON e toEqual).
  for (const k of Object.keys(parts)) parts[k] = parts[k]! + 0;
  return { fiscal: Object.values(parts).reduce((s, v) => s + v, 0), parts };
}

/** approval = clamp(base + fiscal/1000 + fatos_publicos, −100, 100) (§7). */
export function approvalOf(base: number, fiscalMilli: number, publicFacts = 0): number {
  return clamp(base + tdiv(fiscalMilli, 1000) + publicFacts, -100, 100);
}
