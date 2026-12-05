// A conta do diretor político (ADR 0015 §4.2 e §5), pura e em inteiros (milésimos, truncada em
// direção a zero). Nenhuma regra daqui lê carma (ADR 0010 §7.1): só faixas da relação, temperamento,
// partido, custódia e a participação no fato.
import type { AngerBand, GrudgeBand } from '../agent/social/tone.js';
import { hash32, prng } from '../population/random.js';
import { DIR_FORMULA, type DirectorConfig } from './config.js';

/** As dez intenções do §6.1 (a mesma lista de PLAN_INTENT_KINDS e do CHECK de political_acts). */
export const POL_KINDS = [
  'POL_POSITION',
  'POL_LOBBY',
  'POL_PROPOSE_BILL',
  'POL_COLLECT',
  'POL_LEAK',
  'POL_THREATEN',
  'POL_BETRAY',
  'POL_CONSPIRE',
  'POL_ORDER_ATTACK',
  'POL_TIP',
] as const;
export type PolKind = (typeof POL_KINDS)[number];

export type ActStance = 'hostile' | 'support' | 'neutral';
export type ActTier = 'support' | 'low' | 'high' | 'severe';

const tdiv = (a: number, b: number) => Math.trunc(a / b) + 0;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

/** D de um projeto (§4.2): clamp(trunc((w_I × I + w_P × P) / 1000), −1000, 1000). */
export function billDesire(I: number, P: number): number {
  return clamp(tdiv(DIR_FORMULA.wI * I + DIR_FORMULA.wP * P, 1000), -1000, 1000);
}

/** stake(d) = |D| + trunc(w_Rs × |R| / 1000). */
export function stakeOf(D: number, R: number): number {
  return Math.abs(D) + tdiv(DIR_FORMULA.wRs * Math.abs(R), 1000);
}

export interface MotiveInputs {
  /** Quanto o NPC quer o fato (−1000..1000). */
  D: number;
  /** Lado do governador no fato (−1, 0, 1). */
  G: number;
  /** RELATION_TERM da reputação conhecida do governador para o NPC (−1000..1000). */
  R: number;
  grudge: GrudgeBand;
  anger: AngerBand;
  temper: number;
  warmth: number;
  loyalty: number;
  /** 1 se o NPC é do partido do governador. */
  same: 0 | 1;
  /** 1 se o NPC já esteve em custódia (medo). */
  rec: 0 | 1;
}

export interface Motive {
  K: number;
  L: number;
  Gr: number;
  H: number;
  C: number;
  Nh: number;
  Y: number;
}

/** Hostilidade, contenção, hostilidade líquida e apoio (§5.2). */
export function motive(i: MotiveInputs): Motive {
  const f = DIR_FORMULA;
  const K = Math.max(0, -i.D * i.G);
  const L = Math.max(0, i.D * i.G);
  const Gr = f.grudge[i.grudge] + f.anger[i.anger];
  const H = clamp(tdiv(f.hK * K, 1000) + tdiv(f.hR * Math.max(0, -i.R), 1000) + Gr, 0, 1000);
  const C =
    tdiv(f.cWarmth * i.warmth * 10, 1000) + i.same * tdiv(f.cLoyalty * i.loyalty * 10, 1000) + f.cRec * i.rec - tdiv(f.cTemper * (i.temper - 50) * 10, 1000);
  const Y = clamp(tdiv(f.yL * L, 1000) + tdiv(f.yR * Math.max(0, i.R), 1000) + f.ySame * i.same, 0, 1000);
  return { K, L, Gr, H, C, Nh: H - C, Y };
}

/** O lado da avaliação (§5.2): vale o maior de H e Y; no empate, nenhum. */
export function sideOf(m: Pick<Motive, 'H' | 'Y'>): 'hostile' | 'support' | null {
  return m.H > m.Y ? 'hostile' : m.Y > m.H ? 'support' : null;
}

/** Nível de apoio (sem campanha nem sorteio): 2 com Y ≥ 300, 1 com Y ≥ 150, senão 0. */
export function supportLevel(Y: number): number {
  return Y >= DIR_FORMULA.support[1] ? 2 : Y >= DIR_FORMULA.support[0] ? 1 : 0;
}

/**
 * Chance (por mil) de subir ao nível k (§5.3): N1 e N2 sempre; N3 min(600, (Nh − 450) × 2);
 * N4 min(300, Nh − 650); N5 min(teto × 1000, (Nh − 850) × 2).
 */
export function chanceMilli(k: number, net: number, attackCapMilli = 200, conspireBonusMilli = 0): number {
  if (k <= 2) return 1000;
  if (k === 3) return clamp(Math.min(600, (net - 450) * 2), 0, 1000);
  // N4 (conspirar): o vice soma o peso da ambição (§6.1), só com Nh no limiar.
  if (k === 4) return net < 650 ? 0 : clamp(Math.min(300, net - 650) + conspireBonusMilli, 0, 1000);
  return clamp(Math.min(attackCapMilli, (net - 850) * 2), 0, 1000);
}

/** Sorteio (0..999) do nível k da campanha: prng('dir:' || semente || ':' || campanha || ':lvl:' || k). */
export function rollMilli(worldSeed: string, campaignId: string, k: number): number {
  return Math.floor(prng(`dir:${worldSeed}:${campaignId}:lvl:${k}`)() * 1000);
}

export interface CampaignState {
  level: number;
  level_since: Date;
  low_since: Date | null;
  rolls: Record<string, number>;
}

export type CampaignStep = 'open' | 'up' | 'down' | 'close' | 'hold' | 'roll_failed' | 'none';

export interface CampaignResult {
  /** Estado novo (null: sem campanha aberta depois do passo). */
  state: CampaignState | null;
  step: CampaignStep;
  /** Sorteio usado neste passo (o nível que tentou), se houve. */
  roll?: { level: number; milli: number; chance: number };
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Um passo da escada (§5.3), no máximo um nível por avaliação:
 * - sem campanha: abre no N1 se Nh ≥ limiar do N1 (o sorteio do N1 é sempre 1);
 * - desce um nível se Nh ficou abaixo do limiar do nível atual menos a histerese;
 * - sobe um nível se Nh alcança o limiar do próximo, o nível atual já durou `stepDwellH` horas
 *   virtuais e o sorteio daquele nível (feito uma vez por campanha e reusado) passa;
 * - no nível 0, com Nh abaixo do limiar do N1 menos a histerese por `closeAfterD` dias, fecha.
 * O teto da fatia (`DIR_FORMULA.maxLevel`) limita a subida. `conspireBonusMilli` é o peso da ambição do
 * vice no sorteio do N4 (`ambitionBonus`); 0 para os outros. `attackCapMilli` é o teto da chance do N5
 * (LW_DIR_ATTACK_P × 1000; DIR-05), que só conta com `maxLevel` 5.
 */
export function stepCampaign(
  cur: CampaignState | null,
  net: number,
  now: Date,
  cfg: Pick<DirectorConfig, 'stepDwellH' | 'hysteresis'>,
  roll: (level: number) => number,
  maxLevel: number = DIR_FORMULA.maxLevel,
  conspireBonusMilli = 0,
  attackCapMilli = 200,
): CampaignResult {
  const T = DIR_FORMULA.thresholds;
  if (!cur) {
    if (net < T[0]!) return { state: null, step: 'none' };
    const milli = roll(1);
    return { state: { level: 1, level_since: now, low_since: null, rolls: { '1': milli } }, step: 'open', roll: { level: 1, milli, chance: 1000 } };
  }
  const k = cur.level;
  // Desce: abaixo do limiar do nível atual menos a histerese.
  if (k >= 1 && net < T[k - 1]! - cfg.hysteresis) {
    return { state: { ...cur, level: k - 1, level_since: now, low_since: null }, step: 'down' };
  }
  if (k === 0) {
    if (net < T[0]! - cfg.hysteresis) {
      const low = cur.low_since ?? now;
      if (now.getTime() - low.getTime() >= DIR_FORMULA.closeAfterD * DAY) return { state: null, step: 'close' };
      return { state: { ...cur, low_since: low }, step: 'hold' };
    }
  }
  const next = k + 1;
  const dwellOk = now.getTime() - cur.level_since.getTime() >= cfg.stepDwellH * HOUR;
  if (next <= Math.min(5, maxLevel) && net >= T[next - 1]! && dwellOk) {
    const stored = cur.rolls[String(next)];
    const milli = stored ?? roll(next);
    const chance = chanceMilli(next, net, attackCapMilli, conspireBonusMilli);
    const rolls = stored === undefined ? { ...cur.rolls, [String(next)]: milli } : cur.rolls;
    if (milli < chance) {
      return { state: { ...cur, level: next, level_since: now, low_since: null, rolls }, step: 'up', roll: { level: next, milli, chance } };
    }
    return { state: { ...cur, rolls, low_since: null }, step: 'roll_failed', roll: { level: next, milli, chance } };
  }
  return { state: { ...cur, low_since: k === 0 ? cur.low_since : null }, step: 'hold' };
}

/** Peso da ambição no sorteio do N4 (§5.1, §6.1): só o vice; trunc(conspireAmb × amb / 1000) por mil. */
export function ambitionBonus(officeKind: string, ambition: number): number {
  if (officeKind !== 'vice_governor') return 0;
  return tdiv(DIR_FORMULA.conspireAmb * clamp(ambition, 0, 1000), 1000);
}

/** Faixa das métricas (§11) pelo lado e o nível do ato. */
export function tierOf(stance: ActStance, level: number): ActTier {
  if (stance === 'support') return 'support';
  return level >= 5 ? 'severe' : level >= 3 ? 'high' : 'low';
}

/** Direção do NPC no fato: o sinal de D; sem D, contra o governador (hostil) ou com ele (apoio). */
export function directionOf(D: number, G: number, side: 'hostile' | 'support' | null): number {
  if (D !== 0) return sign(D);
  if (side === 'hostile') return -sign(G);
  if (side === 'support') return sign(G);
  return 0;
}

/** O lado de um ato pela direção do NPC: com o governador, contra ele, ou sem ele no fato. */
export function stanceOf(direction: number, G: number, governorIsPlayer: boolean): ActStance {
  if (!governorIsPlayer || G === 0 || direction === 0) return 'neutral';
  return direction === sign(G) ? 'support' : 'hostile';
}

export interface ScoredOption {
  id: string;
  level: number;
}

/**
 * Escolhedor por regras (§7.4): a opção de maior nível; no empate, a de maior hash32 do id. Sem
 * opção além de NOOP, null. Determinístico: o mesmo banco e a mesma semente dão o mesmo ato.
 */
export function chooseByRules<T extends ScoredOption>(options: readonly T[]): T | null {
  let best: T | null = null;
  for (const o of options) {
    if (!best || o.level > best.level || (o.level === best.level && hash32(o.id) > hash32(best.id))) best = o;
  }
  return best;
}
