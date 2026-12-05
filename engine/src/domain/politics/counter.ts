// Contra-projeto do POL_PROPOSE_BILL (ADR 0015 §6.2): a regra escolhe o efeito, nunca o LLM. Puro.
//
// Contra um projeto fiscal, o contra-projeto é o efeito oposto do MESMO kind, e SEMPRE no sentido
// contrário ao da medida que o ator rejeita (o passo da medida: alvo − referência; a referência é o
// vigente, num projeto em votação, ou a linha anterior à lei, numa lei já em vigor):
// - se o seed fica do lado oposto ao da medida, vai ao meio do caminho entre o vigente e o seed
//   ("devolve a alíquota de consumo a 12%");
// - se não, desfaz metade do passo da medida (espelho, em votação; volta para o valor de antes, na lei).
// Lei já superada (o vigente desse kind não é mais o alvo dela) não tem contra-projeto. A alíquota
// fora de `taxMinBps..taxMaxBps` não vira opção (DIR-T24); fatia negativa também não.
import { AREAS, type Area } from '../government/options.js';
import type { BillEffect, FiscalState } from '../government/vote.js';
import { describePolicyEffect } from '../government/lawCatalog.js';

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);
const half = (v: number) => Math.trunc(v / 2);

export interface CounterBounds {
  taxMinBps: number;
  taxMaxBps: number;
}

/**
 * O valor oposto de um escalar, ou null. `back` é o passo que desfaz a medida (referência − alvo);
 * o resultado anda sempre no sentido de `back` (nunca no da medida).
 */
function opposite(current: number, back: number, seed: number): number | null {
  const away = sign(back);
  if (away === 0) return null;
  const v = sign(seed - current) === away ? current + half(seed - current) : current + half(back);
  return sign(v - current) === away ? v : null;
}

/**
 * Efeito oposto a `e` (o mesmo kind), ou null se não há um válido. `before`: só para a lei já em
 * vigor, o estado fiscal anterior a ela (a referência do passo); sem ele, o projeto está em votação e
 * a referência é o vigente.
 */
export function counterEffect(e: BillEffect, current: FiscalState, seed: FiscalState, o: CounterBounds, before?: FiscalState): BillEffect | null {
  if (e.kind === 'set_tax_rate') {
    const key = e.tax === 'income' ? 'income_tax_bps' : 'consumption_tax_bps';
    if (before && current[key] !== e.rate_bps) return null; // lei superada
    const v = opposite(current[key], (before ?? current)[key] - e.rate_bps, seed[key]);
    if (v === null || v < o.taxMinBps || v > o.taxMaxBps) return null;
    return { kind: 'set_tax_rate', tax: e.tax, rate_bps: v };
  }
  if (e.kind === 'set_spending_total') {
    const cur = current.spending_weekly_cents;
    if (before && cur !== e.weekly_cents) return null;
    const raw = opposite(cur, (before ?? current).spending_weekly_cents - e.weekly_cents, seed.spending_weekly_cents);
    if (raw === null) return null;
    // Múltiplo de 100 (a regra do schema), arredondado em direção ao vigente.
    const v = cur + Math.trunc((raw - cur) / 100) * 100;
    if (v === cur || v < 0 || v > 1_000_000_000_000) return null;
    return { kind: 'set_spending_total', weekly_cents: v };
  }
  // Lei da Leva 1 (ADR 0014): o contra-projeto de política fica para o diretor ligado ao catálogo.
  if (e.kind === 'set_policy_param') return null;
  // Fatias: o mesmo critério com o vetor (produto escalar no lugar do sinal), soma 10.000 no fim.
  const C = current.shares_bps;
  const S = seed.shares_bps;
  const T = e.shares_bps;
  if (before && AREAS.some((a) => C[a] !== T[a])) return null;
  const ref = (before ?? current).shares_bps;
  const back = AREAS.map((a) => ref[a] - T[a]);
  if (back.every((d) => d === 0)) return null;
  const toSeed = AREAS.map((a) => S[a] - C[a]);
  const dot = (x: readonly number[], y: readonly number[]) => x.reduce((t, v, k) => t + v * y[k]!, 0);
  const step = dot(toSeed, back) > 0 ? toSeed : back;
  const v = Object.fromEntries(AREAS.map((a, k) => [a, C[a] + half(step[k]!)])) as Record<Area, number>;
  const rest = 10_000 - AREAS.reduce((t, a) => t + v[a], 0);
  if (rest !== 0) {
    // O resto da divisão vai para a maior fatia (no empate, a primeira na ordem das áreas).
    const top = AREAS.reduce((best, a) => (v[a] > v[best] ? a : best), AREAS[0]);
    v[top] += rest;
  }
  if (AREAS.some((a) => v[a] < 0) || AREAS.every((a) => v[a] === C[a])) return null;
  // Nunca no sentido da medida: o movimento tem de desfazê-la (produto escalar positivo com `back`).
  if (dot(AREAS.map((a) => v[a] - C[a]), back) <= 0) return null;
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
  if (e.kind === 'set_policy_param') return describePolicyEffect(e).slice(0, 120);
  const up = AREAS.filter((a) => e.shares_bps[a] > current.shares_bps[a]);
  if (up.length === 0) return 'Redistribui as verbas das áreas';
  return `Recompõe a verba ${up.map((a) => `da ${AREA_NAME[a]}`).join(' e ')}`;
}
