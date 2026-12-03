// AggressionRules (ADR 0013 §4.4): a função pura, sem banco. AGR-T02, T03, T04 (a conta), T07 e a
// determinação do sorteio por degrau e por cena (AGR-T01, parte pura).
import { describe, expect, it } from 'vitest';
import { loadAggressionConfig } from '../src/domain/aggression/config.js';
import {
  allowedStep,
  containment,
  decide,
  impulse,
  netOf,
  rollMilli,
  stepChance,
  stepThreshold,
  type AggressionInputs,
  type DecideInput,
  type SceneView,
} from '../src/domain/aggression/rules.js';
import { prng, stableUuid } from '../src/domain/population/random.js';

const cfg = loadAggressionConfig({});

const base: AggressionInputs = {
  anger: 0, grudge: 0, affection: 0, provocation: 0, temper: 50, warmth: 50, witnesses: 0, police: 0, authority: 0, custody: 0,
};

/** O exemplo do §4.4: explosivo (temper 90, warmth 30), raiva 60, rancor 20, afeto −10, insulto 2 (P = 10). */
const explosive: AggressionInputs = { ...base, anger: 60, grudge: 20, affection: -10, provocation: 10, temper: 90, warmth: 30, witnesses: 1, authority: 1 };

const params = {
  maxStep: cfg.maxStep, lethalP: cfg.lethalP, firearmP: cfg.firearmP, stepDwellS: cfg.stepDwellS, hysteresis: cfg.hysteresis,
};
const world = 'mvp';

function run(inputs: AggressionInputs, scene: SceneView | null, sceneId = stableUuid('agr:scene:ev-1')) {
  const input: DecideInput = { inputs, scene, sceneId, worldSeed: world, params };
  return decide(input);
}

describe('AggressionRules: a conta', () => {
  it('reproduz o exemplo do ADR (N = 66, contenção 46, impulso 112)', () => {
    expect(impulse(explosive)).toBeCloseTo(112, 6);
    expect(containment(explosive)).toBeCloseTo(46, 6);
    expect(netOf(explosive)).toBeCloseTo(66, 6);
    expect(allowedStep(66, params)).toBe(3);
  });

  it('o afeto positivo reduz o impulso e o negativo não aumenta (max(F, 0))', () => {
    const a = { ...base, anger: 40 };
    expect(impulse({ ...a, affection: 50 })).toBeLessThan(impulse({ ...a, affection: 0 }));
    expect(impulse({ ...a, affection: -80 })).toBe(impulse({ ...a, affection: 0 }));
  });

  it('AGR-T02: o calmo (temper 10) não passa de D0 e o explosivo (temper 90) fica elegível até D3, no mesmo histórico', () => {
    const history = { ...base, anger: 30, grudge: 10, provocation: 10, witnesses: 1 };
    const calm = run({ ...history, temper: 10 }, null);
    const boom = run({ ...history, temper: 90 }, null);
    expect(calm.action).toBe('none');
    expect(calm.decidedStep).toBe(0);
    expect(calm.allowedStep).toBe(0);
    expect(boom.action).toBe('start');
    // o mesmo histórico, com mais raiva e rancor, deixa o explosivo elegível a D3
    expect(run({ ...explosive }, null).allowedStep).toBe(3);
  });

  it('AGR-T04: 3 testemunhas e um policial cidadão derrubam N abaixo de 30; sem eles há contato', () => {
    const npc: AggressionInputs = { ...base, anger: 55, grudge: 20, provocation: 10, temper: 70, warmth: 40 };
    const withThem = { ...npc, witnesses: 3, police: 1 as const };
    expect(netOf(withThem)).toBeLessThan(30);
    expect(allowedStep(netOf(withThem), params)).toBeLessThan(2);
    expect(netOf(npc)).toBeGreaterThanOrEqual(30);
    expect(allowedStep(netOf(npc), params)).toBeGreaterThanOrEqual(2);
    // testemunhas passam do teto de 3 sem efeito
    expect(containment({ ...npc, witnesses: 9 })).toBe(containment({ ...npc, witnesses: 3 }));
  });

  it('o teto é min(LW_AGR_MAX_STEP, arma disponível): sem arma, nunca passa de D3 mesmo com N enorme', () => {
    expect(allowedStep(500, { maxStep: 5 })).toBe(3);
    expect(allowedStep(500, { maxStep: 3, weapon: 'blade' })).toBe(3);
    expect(allowedStep(500, { maxStep: 5, weapon: 'blade' })).toBe(4);
    expect(allowedStep(500, { maxStep: 5, weapon: 'firearm' })).toBe(5);
    expect(allowedStep(9, params)).toBe(0);
    expect(allowedStep(10, params)).toBe(1);
  });

  it('chances da escada (§4.4)', () => {
    expect(stepChance(1, 10, params)).toBe(1);
    expect(stepChance(2, 30, params)).toBe(0);
    expect(stepChance(2, 55, params)).toBeCloseTo(0.5, 9);
    expect(stepChance(2, 500, params)).toBe(0.6);
    expect(stepChance(3, 60, params)).toBeCloseTo(0.25, 9);
    expect(stepChance(3, 500, params)).toBe(0.4);
    expect(stepChance(4, 500, params)).toBe(params.lethalP);
    expect(stepChance(5, 500, params)).toBe(params.firearmP);
  });
});

describe('AggressionRules: a escada e o sorteio', () => {
  const now = (step: number, dwellS: number, rolls: Record<string, number> = {}): SceneView => ({ step, dwellS, rolls, unrestrainedDrawn: 'unrestrained' in rolls });
  const huge: AggressionInputs = { ...base, anger: 100, grudge: 100, provocation: 40, temper: 100, warmth: 0 };

  it('AGR-T03: com N = 80 a cena começa em D1 e sobe um degrau por avaliação, só depois do tempo mínimo', () => {
    const n = netOf({ ...base, anger: 60, grudge: 30, provocation: 10, temper: 70, warmth: 0 });
    expect(n).toBeGreaterThan(70);
    const first = run({ ...base, anger: 60, grudge: 30, provocation: 10, temper: 70, warmth: 0 }, null);
    expect(first.action).toBe('start');
    expect(first.decidedStep).toBe(1); // nunca D2 ou D3 de uma vez
    expect(first.roll).toBeNull();
    // gatilhos seguidos sem esperar o tempo mínimo: não sobe
    for (const dwell of [0, 1, 7.9]) {
      const d = run(huge, now(1, dwell));
      expect(d.action).toBe('hold');
      expect(d.decidedStep).toBe(1);
    }
    // depois do tempo mínimo: no máximo D2 (um degrau), nunca D3
    const d = run(huge, now(1, 8));
    expect(d.decidedStep).toBeLessThanOrEqual(2);
    expect(d.roll?.step).toBe(2);
  });

  it('o sorteio do degrau k é o 1º valor de prng(agr:<seed>:<scene>:step:<k>), gravado em milésimos e reusado', () => {
    const scene = stableUuid('agr:scene:ev-9');
    const expected = Math.floor(prng(`agr:${world}:${scene}:step:2`)() * 1000);
    expect(rollMilli(world, scene, 'step:2')).toBe(expected);
    expect(rollMilli(world, scene, 'step:2')).toBe(rollMilli(world, scene, 'step:2'));
    expect(rollMilli(world, scene, 'step:3')).not.toBe(undefined);
    expect(Math.floor(prng(`agr:${world}:${scene}:unrestrained`)() * 1000)).toBe(rollMilli(world, scene, 'unrestrained'));
    // um sorteio guardado vale mais que um novo: o gatilho seguinte não sorteia de novo
    const stored = run(huge, now(1, 30, { '2': 999 }), scene);
    expect(stored.roll).toMatchObject({ step: 2, milli: 999, reused: true, passed: false });
    expect(stored.action).toBe('hold');
    const lucky = run(huge, now(1, 30, { '2': 0 }), scene);
    expect(lucky.roll).toMatchObject({ milli: 0, reused: true, passed: true });
    expect(lucky.action).toBe('rise');
    expect(lucky.decidedStep).toBe(2);
  });

  it('o mesmo gatilho, o mesmo snapshot e a mesma semente dão a mesma decisão e o mesmo roll_milli (AGR-T01, parte pura)', () => {
    const id = stableUuid('agr:scene:msg:abc');
    const a = run(huge, now(1, 20), id);
    const b = run(huge, now(1, 20), id);
    expect(b).toEqual(a);
    expect(stableUuid('agr:scene:msg:abc')).toBe(id);
    expect(run(huge, now(1, 20), stableUuid('agr:scene:msg:zzz')).roll?.milli).not.toBe(a.roll?.milli);
  });

  it('entrar no D3 sorteia o freio uma vez (só com o sorteio ainda não feito)', () => {
    const scene = stableUuid('agr:scene:ev-lucky-3');
    // força o sorteio de D3 a passar
    const d = run(huge, now(2, 20, { '3': 0 }), scene);
    expect(d.action).toBe('rise');
    expect(d.decidedStep).toBe(3);
    expect(d.unrestrainedRoll).not.toBeNull();
    expect(d.unrestrainedRoll!.milli).toBe(rollMilli(world, scene, 'unrestrained'));
    // com o sorteio do freio já feito, não sorteia de novo
    expect(run(huge, now(2, 20, { '3': 0, unrestrained: 500 }), scene).unrestrainedRoll).toBeNull();
  });

  it('AGR-T15: N abaixo do limiar do degrau menos a histerese encerra (disengage); o pedido de desculpa derruba a raiva', () => {
    const angry: AggressionInputs = { ...base, anger: 70, grudge: 10, provocation: 0, temper: 70, warmth: 20 };
    expect(netOf(angry)).toBeGreaterThan(stepThreshold(2) - 10);
    expect(run(angry, now(2, 20)).action).not.toBe('disengage');
    const apologized = { ...angry, anger: 2, grudge: 2 };
    expect(netOf(apologized)).toBeLessThan(stepThreshold(2) - 10);
    const d = run(apologized, now(2, 20));
    expect(d.action).toBe('disengage');
    expect(d.decidedStep).toBe(0);
  });

  it('AGR-T07: 10.000 cenas com N máximo e 20 gatilhos cada: D2 em ~60%, D3 em ~40% das que chegaram a D2, sem D4 nem D5', () => {
    let reachedD2 = 0;
    let reachedD3 = 0;
    let unrestrained = 0;
    let beyond = 0;
    const scenes = 10_000;
    for (let i = 0; i < scenes; i++) {
      const sceneId = stableUuid(`agr:scene:sim-${i}`);
      let scene: SceneView = { step: 1, dwellS: 100, rolls: {}, unrestrainedDrawn: false };
      let d2 = false;
      let d3 = false;
      let free = false;
      for (let t = 0; t < 20; t++) {
        const r = decide({ inputs: huge, scene, sceneId, worldSeed: world, params });
        const rolls = { ...scene.rolls };
        if (r.roll && !r.roll.reused) rolls[String(r.roll.step)] = r.roll.milli;
        if (r.unrestrainedRoll) {
          rolls.unrestrained = r.unrestrainedRoll.milli;
          free = r.unrestrainedRoll.passed;
        }
        if (r.action === 'rise') {
          scene = { step: r.decidedStep, dwellS: 100, rolls, unrestrainedDrawn: 'unrestrained' in rolls };
          if (r.decidedStep === 2) d2 = true;
          if (r.decidedStep === 3) d3 = true;
          if (r.decidedStep > 3) beyond++;
        } else {
          scene = { ...scene, rolls, unrestrainedDrawn: 'unrestrained' in rolls };
        }
      }
      if (d2) reachedD2++;
      if (d3) reachedD3++;
      if (free) unrestrained++;
    }
    expect(reachedD2 / scenes).toBeGreaterThan(0.57);
    expect(reachedD2 / scenes).toBeLessThan(0.63);
    expect(reachedD3 / reachedD2).toBeGreaterThan(0.37);
    expect(reachedD3 / reachedD2).toBeLessThan(0.43);
    // briga sem freio em até 3% (±0,5) das cenas: sorteada só na entrada do D3, com 3%
    expect(unrestrained / scenes).toBeLessThanOrEqual(0.035);
    expect(beyond).toBe(0);
  });
});
