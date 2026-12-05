// Contra-projeto do POL_PROPOSE_BILL (ADR 0015 §6.2): a regra escolhe o efeito, nunca o LLM. Puro.
//
// Contra um projeto fiscal, o contra-projeto é o efeito oposto do MESMO kind:
// - se o valor do seed fica do lado oposto ao do projeto (o vigente já foi empurrado para lá), vai
//   ao meio do caminho entre o vigente e o seed ("devolve a alíquota de consumo a 12%");
// - se não (o vigente é o próprio seed, o caso de um projeto ainda em votação no mundo novo),
//   espelha metade do passo do projeto, no sentido contrário;
// - contra uma lei já em vigor (o vigente é o próprio projeto), volta ao meio do caminho do seed.
// A alíquota fora de `taxMinBps..taxMaxBps` não vira opção (DIR-T24); fatia negativa também não.
import { AREAS, type Area } from '../government/options.js';
import type { BillEffect, FiscalState } from '../government/vote.js';

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);
const half = (v: number) => Math.trunc(v / 2);

export interface CounterBounds {
  taxMinBps: number;
  taxMaxBps: number;
}

/** O valor oposto de um escalar: meio caminho do seed se ele está do lado oposto, senão meio passo espelhado. */
function opposite(current: number, target: number, seed: number, enacted: boolean): number | null {
  const away = enacted ? sign(seed - current) : sign(current - target);
  if (away === 0) return null;
  const v = sign(seed - current) === away ? current + half(seed - current) : current + half(current - target);
  return v === current ? null : v;
}

/** Efeito oposto a `e` (o mesmo kind), ou null se não há um válido. */
export function counterEffect(e: BillEffect, current: FiscalState, seed: FiscalState, o: CounterBounds, enacted = false): BillEffect | null {
  if (e.kind === 'set_tax_rate') {
    const key = e.tax === 'income' ? 'income_tax_bps' : 'consumption_tax_bps';
    const v = opposite(current[key], e.rate_bps, seed[key], enacted);
    if (v === null || v < o.taxMinBps || v > o.taxMaxBps) return null;
    return { kind: 'set_tax_rate', tax: e.tax, rate_bps: v };
  }
  if (e.kind === 'set_spending_total') {
    const raw = opposite(current.spending_weekly_cents, e.weekly_cents, seed.spending_weekly_cents, enacted);
    if (raw === null) return null;
    // Múltiplo de 100 (a regra do schema), arredondado em direção ao vigente.
    const v = current.spending_weekly_cents + Math.trunc((raw - current.spending_weekly_cents) / 100) * 100;
    if (v === current.spending_weekly_cents || v < 0 || v > 1_000_000_000_000) return null;
    return { kind: 'set_spending_total', weekly_cents: v };
  }
  // Fatias: o mesmo critério com o vetor (produto escalar no lugar do sinal), soma 10.000 no fim.
  const C = current.shares_bps;
  const S = seed.shares_bps;
  const T = e.shares_bps;
  const toSeed = AREAS.map((a) => S[a] - C[a]);
  const away = enacted ? toSeed : AREAS.map((a) => C[a] - T[a]);
  if (away.every((d) => d === 0)) return null;
  const dot = AREAS.reduce((t, _a, k) => t + toSeed[k]! * away[k]!, 0);
  const step = dot > 0 ? toSeed : away;
  const v = Object.fromEntries(AREAS.map((a, k) => [a, C[a] + half(step[k]!)])) as Record<Area, number>;
  const rest = 10_000 - AREAS.reduce((t, a) => t + v[a], 0);
  if (rest !== 0) {
    // O resto da divisão vai para a maior fatia (no empate, a primeira na ordem das áreas).
    const top = AREAS.reduce((best, a) => (v[a] > v[best] ? a : best), AREAS[0]);
    v[top] += rest;
  }
  if (AREAS.some((a) => v[a] < 0) || AREAS.every((a) => v[a] === C[a])) return null;
  return { kind: 'set_budget_shares', shares_bps: v };
}

const AREA_NAME: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };
const pct = (bps: number) => `${(bps / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;

/** Título por template (`dir_templates_v1`), até 120 caracteres. */
export function counterTitle(e: BillEffect, current: FiscalState, seed: FiscalState): string {
  if (e.kind === 'set_tax_rate') {
    const key = e.tax === 'income' ? 'income_tax_bps' : 'consumption_tax_bps';
    const name = e.tax === 'income' ? 'renda' : 'consumo';
    const toSeed = sign(seed[key] - current[key]) === sign(e.rate_bps - current[key]);
    if (toSeed) return `Devolve a alíquota de ${name} a ${pct(e.rate_bps)}`;
    return `${e.rate_bps > current[key] ? 'Sobe' : 'Baixa'} a alíquota de ${name} para ${pct(e.rate_bps)}`;
  }
  if (e.kind === 'set_spending_total') {
    return `${e.weekly_cents > current.spending_weekly_cents ? 'Aumenta' : 'Reduz'} o gasto semanal do estado`;
  }
  const up = AREAS.filter((a) => e.shares_bps[a] > current.shares_bps[a]);
  if (up.length === 0) return 'Redistribui as verbas das áreas';
  return `Recompõe a verba ${up.map((a) => `da ${AREA_NAME[a]}`).join(' e ')}`;
}
