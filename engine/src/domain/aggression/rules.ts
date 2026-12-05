// AggressionRules (ADR 0013 §4.4): FUNÇÃO PURA. Lê um snapshot e devolve o degrau permitido e o
// sorteio, sem banco, sem relógio e sem LLM. A IA nunca chega aqui: o esquema de saída do parse
// não tem degrau, alvo nem arma (AGR-T08). Também não lê carma (REL-27).
import { prng } from '../population/random.js';
import { AGR_FORMULA } from './config.js';

/** Entradas da conta, em PONTOS (0 a 100; afeto de −100 a 100). */
export interface AggressionInputs {
  /** `anger` do NPC sobre o alvo, esfriado até a hora do job. */
  anger: number;
  grudge: number;
  affection: number;
  /** Provocação do gatilho de maior peso (§4.2). */
  provocation: number;
  /** `temper` e `warmth` do temperamento (0 a 100). */
  temper: number;
  warmth: number;
  /** Testemunhas (cidadãos materializados por perto, fora o alvo); o teto de 3 é aplicado aqui. */
  witnesses: number;
  /** 1 com policial cidadão ou delegacia por perto. */
  police: 0 | 1;
  /** 1 se o NPC sabe que o alvo é autoridade. */
  authority: 0 | 1;
  /** 1 se o NPC já esteve em custódia (sem a custódia completa do ADR 0009, sempre 0). */
  custody: 0 | 1;
}

/** Impulso: I = (A + 0,5 G + P) × (0,5 + temper) − 0,3 × max(F, 0). */
export function impulse(i: AggressionInputs): number {
  const f = AGR_FORMULA;
  return (i.anger + f.grudgeWeight * i.grudge + i.provocation) * (f.temperBase + i.temper / 100) - f.affectionWeight * Math.max(i.affection, 0);
}

/** Contenção: C = 15 + 20 warmth + 10 W + 25 Pol + 15 Pub + 10 Rec. */
export function containment(i: AggressionInputs): number {
  const f = AGR_FORMULA;
  return (
    f.containBase +
    f.containWarmth * (i.warmth / 100) +
    f.containWitness * Math.min(Math.max(i.witnesses, 0), f.witnessCap) +
    f.containPolice * i.police +
    f.containAuthority * i.authority +
    f.containCustody * i.custody
  );
}

export const netOf = (i: AggressionInputs): number => impulse(i) - containment(i);

export const STEP_NAMES = ['verbal', 'shove', 'brawl', 'blade', 'firearm'] as const;
export type StepName = (typeof STEP_NAMES)[number];
export const stepName = (step: number): StepName => STEP_NAMES[step - 1]!;

/** Limiar de N para o degrau `step` (1 a 5). */
export const stepThreshold = (step: number): number => AGR_FORMULA.thresholds[step - 1]!;

export interface StepParams {
  /** LW_AGR_MAX_STEP (o MVP usa 3). */
  maxStep: number;
  /** Arma disponível: `none` no MVP; só a fatia de arma branca muda isto. */
  weapon?: 'none' | 'blade' | 'firearm';
  lethalP: number;
  firearmP: number;
  /**
   * Chance do ramo sem freio (o sorteio da entrada do D3). Padrão: `lethalP`. Na cena encomendada
   * pelo diretor (gatilho `contract`, ADR 0015 §6.3), LW_DIR_CONTRACT_LETHAL_P; a escada não muda.
   */
  unrestrainedP?: number;
}

/** Teto efetivo: min(LW_AGR_MAX_STEP, arma disponível). */
export function effectiveMaxStep(p: Pick<StepParams, 'maxStep' | 'weapon'>): number {
  const byWeapon = p.weapon === 'firearm' ? 5 : p.weapon === 'blade' ? 4 : 3;
  return Math.min(p.maxStep, byWeapon);
}

/** Maior degrau cujo limiar N alcança, dentro do teto efetivo; 0 se nenhum. */
export function allowedStep(net: number, p: Pick<StepParams, 'maxStep' | 'weapon'>): number {
  const max = effectiveMaxStep(p);
  let best = 0;
  for (let k = 1; k <= max; k++) if (net >= stepThreshold(k)) best = k;
  return best;
}

/** Chance de passar para o degrau `step` (um sorteio por degrau e por cena, §4.4). */
export function stepChance(step: number, net: number, p: Pick<StepParams, 'lethalP' | 'firearmP'>): number {
  if (step <= 1) return 1;
  const f = AGR_FORMULA;
  const raw = (net - stepThreshold(step)) / f.chanceDiv[step]!;
  const cap = step === 4 ? p.lethalP : step === 5 ? p.firearmP : f.chanceCap[step]!;
  return Math.max(0, Math.min(cap, raw));
}

/** Sorteio do degrau `k` da cena: primeiro valor de prng('agr:<seed>:<scene>:step:<k>'), em milésimos. */
export function rollMilli(worldSeed: string, sceneId: string, key: `step:${number}` | 'unrestrained'): number {
  return Math.floor(prng(`agr:${worldSeed}:${sceneId}:${key}`)() * 1000);
}

/** O sorteio passa quando roll_milli < chance × 1000. */
export const rollPasses = (milli: number, chance: number): boolean => milli < chance * 1000;

/** Estado da cena que a regra precisa (lido do banco pelo job). */
export interface SceneView {
  step: number;
  /** Segundos REAIS no degrau atual. */
  dwellS: number;
  /** Sorteios já gravados: {"2": 412}. */
  rolls: Readonly<Record<string, number>>;
  /** O sorteio do freio já foi feito (gravado na cena). */
  unrestrainedDrawn: boolean;
}

export type RuleAction = 'none' | 'start' | 'rise' | 'hold' | 'disengage';

export interface RuleDecision {
  netMilli: number;
  allowedStep: number;
  /** Degrau decidido (0 = sem cena). */
  decidedStep: number;
  action: RuleAction;
  /** Sorteio USADO nesta avaliação (novo ou reusado), para a coluna roll_milli. */
  roll: { step: number; milli: number; chance: number; passed: boolean; reused: boolean } | null;
  /** Sorteio do freio, só na entrada do D3 (o chamador aplica o teto semanal). */
  unrestrainedRoll: { milli: number; passed: boolean } | null;
}

export interface DecideInput {
  inputs: AggressionInputs;
  scene: SceneView | null;
  sceneId: string;
  worldSeed: string;
  params: StepParams & { stepDwellS: number; hysteresis: number };
}

/**
 * A decisão da avaliação (§4.4). Sem cena: N ≥ limiar de D1 abre a cena em D1 (determinístico).
 * Com cena: um degrau por vez, só depois do tempo mínimo no degrau, com UM sorteio por degrau e
 * por cena (reusado nas avaliações seguintes); N abaixo do limiar do degrau atual menos a
 * histerese encerra (`disengage`).
 */
export function decide(d: DecideInput): RuleDecision {
  const net = netOf(d.inputs);
  const netMilli = Math.round(net * 1000);
  const allowed = allowedStep(net, d.params);
  const base = { netMilli, allowedStep: allowed, roll: null, unrestrainedRoll: null };
  const max = effectiveMaxStep(d.params);
  const scene = d.scene;
  if (!scene) {
    return net >= stepThreshold(1) && max >= 1 ? { ...base, decidedStep: 1, action: 'start' } : { ...base, decidedStep: 0, action: 'none' };
  }
  const cur = scene.step;
  if (net < stepThreshold(cur) - d.params.hysteresis) return { ...base, decidedStep: 0, action: 'disengage' };
  const next = cur + 1;
  if (next > max || net < stepThreshold(next) || scene.dwellS < d.params.stepDwellS) {
    return { ...base, decidedStep: cur, action: 'hold' };
  }
  const stored = scene.rolls[String(next)];
  const milli = stored ?? rollMilli(d.worldSeed, d.sceneId, `step:${next}`);
  const chance = stepChance(next, net, d.params);
  const passed = rollPasses(milli, chance);
  const roll = { step: next, milli, chance, passed, reused: stored !== undefined };
  if (!passed) return { ...base, decidedStep: cur, action: 'hold', roll };
  // Entrada do D3: um sorteio do freio por cena (ramo sem freio, §4.4).
  let unrestrainedRoll: RuleDecision['unrestrainedRoll'] = null;
  if (next === 3 && !scene.unrestrainedDrawn) {
    const m = rollMilli(d.worldSeed, d.sceneId, 'unrestrained');
    unrestrainedRoll = { milli: m, passed: rollPasses(m, d.params.unrestrainedP ?? d.params.lethalP) };
  }
  return { ...base, decidedStep: next, action: 'rise', roll, unrestrainedRoll };
}
