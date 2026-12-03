// Conta da temperatura por par (ADR 0010 §3.3, §4.1, §4.2). Valores em MILÉSIMOS de ponto,
// inteiros, com arredondamento fixo e a conta só no motor: o replay dá o mesmo número bit a bit.
import { ACT_RULES, APOLOGY_FRACTION_CAP, type SocialActKind } from '../agent/social/acts.js';
import type { AxesPoints } from '../agent/social/tone.js';
import type { RelRules } from './config.js';
import type { Temperament } from './temperament.js';

export const MILLI = 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface Axes {
  affection: number;
  trust: number;
  anger: number;
  grudge: number;
}
export type Axis = keyof Axes;
export const AXES: readonly Axis[] = ['affection', 'trust', 'anger', 'grudge'];

const RANGE: Record<Axis, readonly [number, number]> = {
  affection: [-100 * MILLI, 100 * MILLI],
  trust: [-100 * MILLI, 100 * MILLI],
  anger: [0, 100 * MILLI],
  grudge: [0, 100 * MILLI],
};

const t01 = (v: number) => v / 100;

/** Ponto de repouso de cada eixo para o sujeito (§3.3, §4.1). */
export function restOf(axis: Axis, temp: Temperament): number {
  if (axis === 'trust') return Math.round((t01(temp.trust_baseline) - 0.5) * 40 * MILLI);
  return 0;
}

export function restAxes(temp: Temperament): Axes {
  return { affection: 0, trust: restOf('trust', temp), anger: 0, grudge: 0 };
}

/** Meia-vida de cada eixo, em ms virtuais (§3.3). */
export function halfLifeMs(axis: Axis, temp: Temperament, r: RelRules): number {
  switch (axis) {
    case 'anger':
      return r.angerHalfLifeH * HOUR_MS * (1.5 - t01(temp.temper));
    case 'grudge':
      return r.grudgeHalfLifeD * DAY_MS * (0.5 + 2 * t01(temp.grudge));
    case 'affection':
      return r.affectionHalfLifeD * DAY_MS * (0.5 + t01(temp.loyalty));
    case 'trust':
      return r.trustHalfLifeD * DAY_MS;
  }
}

export function clampAxis(axis: Axis, v: number): number {
  const [lo, hi] = RANGE[axis];
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

/** Esfriamento preguiçoso (§4.2): v(t) = r + (v0 − r) × 2^(−(t − t0)/h). Ler não grava nada. */
export function decay(v: Axes, temp: Temperament, r: RelRules, fromMs: number, toMs: number): Axes {
  const dt = Math.max(0, toMs - fromMs);
  if (dt === 0) return { ...v };
  const out = { ...v };
  for (const axis of AXES) {
    const rest = restOf(axis, temp);
    out[axis] = clampAxis(axis, rest + (v[axis] - rest) * Math.pow(2, -dt / halfLifeMs(axis, temp, r)));
  }
  return out;
}

export function applyDelta(v: Axes, d: Axes): Axes {
  return {
    affection: clampAxis('affection', v.affection + d.affection),
    trust: clampAxis('trust', v.trust + d.trust),
    anger: clampAxis('anger', v.anger + d.anger),
    grudge: clampAxis('grudge', v.grudge + d.grudge),
  };
}

export const ZERO: Axes = { affection: 0, trust: 0, anger: 0, grudge: 0 };

export function toPoints(v: Axes): AxesPoints {
  return { affection: v.affection / MILLI, trust: v.trust / MILLI, anger: v.anger / MILLI, grudge: v.grudge / MILLI };
}

/** Fração da raiva que vira rancor (§3.3). */
export function grudgeFraction(temp: Temperament): number {
  return 0.05 + 0.35 * t01(temp.grudge);
}

/**
 * Delta de um ato social (§5.3), JÁ multiplicado: efeito base × intensidade aplicada ×
 * multiplicador do temperamento × fator de repetição. O rancor recebe a fração da raiva
 * positiva. `current` é o estado já esfriado até o instante da entrada (para o apology).
 */
export function actDelta(act: SocialActKind, intensity: number, repeat: number, temp: Temperament, current: Axes): Axes {
  const e = ACT_RULES[act].effect;
  const d = { ...ZERO };
  if (intensity <= 0) return d;
  const k = intensity * repeat;
  if (e.anger) d.anger = Math.round(e.anger * MILLI * k * (e.anger > 0 ? 0.5 + t01(temp.temper) : 1));
  if (e.affection) d.affection = Math.round(e.affection * MILLI * k * (e.affection > 0 ? 0.5 + t01(temp.warmth) : 1));
  if (e.trust) d.trust = Math.round(e.trust * MILLI * k);
  if (e.angerFraction) {
    const frac = Math.min(APOLOGY_FRACTION_CAP, e.angerFraction * intensity) * repeat;
    d.anger = -Math.round(current.anger * frac);
    if (current.anger > 0 && e.trustIfAngry) d.trust = Math.round(e.trustIfAngry * MILLI * k);
  }
  if (d.anger > 0) d.grudge = Math.round(d.anger * grudgeFraction(temp));
  return d;
}

/** Delta de um evento com efeito em pontos (economia, tarefa), com os multiplicadores do §3.3. */
export function eventDelta(points: Partial<Axes>, temp: Temperament): Axes {
  const d = { ...ZERO };
  if (points.anger) d.anger = Math.round(points.anger * MILLI * (points.anger > 0 ? 0.5 + t01(temp.temper) : 1));
  if (points.affection) d.affection = Math.round(points.affection * MILLI * (points.affection > 0 ? 0.5 + t01(temp.warmth) : 1));
  if (points.trust) d.trust = Math.round(points.trust * MILLI);
  if (d.anger > 0) d.grudge = Math.round(d.anger * grudgeFraction(temp));
  return d;
}

/** Efeito do desfecho de um compromisso no credor (§6.4), em pontos, antes do multiplicador. */
export const COMMITMENT_EFFECTS = {
  kept: { trust: 8, affection: 3 },
  broken: { trust: -12, anger: 10 },
} as const;

/**
 * Delta do desfecho de um compromisso (§6.4): o efeito base × multiplicador de `loyalty`
 * (0,5 + loyalty/100: o leal sente mais a promessa cumprida e a quebrada). A raiva positiva
 * alimenta o rancor pela fração do temperamento, como nos atos.
 */
export function commitmentDelta(outcome: keyof typeof COMMITMENT_EFFECTS, temp: Temperament): Axes {
  const m = 0.5 + t01(temp.loyalty);
  const e: Partial<Axes> = COMMITMENT_EFFECTS[outcome];
  const d = { ...ZERO };
  if (e.trust) d.trust = Math.round(e.trust * MILLI * m);
  if (e.affection) d.affection = Math.round(e.affection * MILLI * m);
  if (e.anger) d.anger = Math.round(e.anger * MILLI * m);
  if (d.anger > 0) d.grudge = Math.round(d.anger * grudgeFraction(temp));
  return d;
}

/** Entrada do livro como o replay a lê. */
export interface LedgerEntry {
  seq: number;
  kind: string;
  d: Axes;
  params: { temperament?: Temperament; residue?: Axes } | null;
  applied_virtual_ms: number;
  rules: RelRules;
}

export interface FoldState {
  axes: Axes;
  t0: number;
  temp: Temperament;
}

/**
 * Aplica uma entrada (§4.2–§4.3, §3.4): esfria até o instante da entrada com os traços em vigor
 * e soma o delta. `rebase` troca os traços DEPOIS de esfriar; `prune` recomeça do resíduo.
 */
export function foldEntry(s: FoldState | null, e: LedgerEntry): FoldState {
  if (e.kind === 'prune') {
    const temp = e.params?.temperament ?? s?.temp;
    if (!temp || !e.params?.residue) throw new Error(`prune sem resíduo/temperamento (seq ${e.seq})`);
    return { axes: { ...e.params.residue }, t0: e.applied_virtual_ms, temp };
  }
  let state = s;
  if (!state) {
    const temp = e.params?.temperament;
    if (!temp) throw new Error(`primeira entrada do par sem temperamento em params (seq ${e.seq})`);
    state = { axes: restAxes(temp), t0: e.applied_virtual_ms, temp };
  }
  const t = Math.max(state.t0, e.applied_virtual_ms);
  const cooled = decay(state.axes, state.temp, e.rules, state.t0, t);
  const temp = e.kind === 'rebase' && e.params?.temperament ? e.params.temperament : state.temp;
  return { axes: applyDelta(cooled, e.d), t0: t, temp };
}
