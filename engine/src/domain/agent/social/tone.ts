// Faixas do tom (ADR 0010 §8.2). O compositor (template ou LLM) só vê estas faixas, nunca
// números. Calculadas no commit do turno, depois dos atos, e gravadas em
// decision.reply_facts.tone antes de selectReply/assertSendable.

export type AffectionBand = 'hostile' | 'cold' | 'neutral' | 'warm' | 'close';
export type TrustBand = 'distrust' | 'wary' | 'neutral' | 'trusting';
export type AngerBand = 'calm' | 'irritated' | 'furious';
export type GrudgeBand = 'none' | 'resentful' | 'bitter';

export interface Tone {
  affection: AffectionBand;
  trust: TrustBand;
  anger: AngerBand;
  grudge: GrudgeBand;
}

export const NEUTRAL_TONE: Tone = { affection: 'neutral', trust: 'neutral', anger: 'calm', grudge: 'none' };

/** Valores em PONTOS (não milésimos). */
export interface AxesPoints {
  affection: number;
  trust: number;
  anger: number;
  grudge: number;
}

export function toneOf(v: AxesPoints): Tone {
  const affection: AffectionBand = v.affection < -40 ? 'hostile' : v.affection < -10 ? 'cold' : v.affection < 20 ? 'neutral' : v.affection < 60 ? 'warm' : 'close';
  const trust: TrustBand = v.trust < -30 ? 'distrust' : v.trust < -5 ? 'wary' : v.trust < 25 ? 'neutral' : 'trusting';
  const anger: AngerBand = v.anger < 15 ? 'calm' : v.anger < 50 ? 'irritated' : 'furious';
  const grudge: GrudgeBand = v.grudge < 20 ? 'none' : v.grudge < 60 ? 'resentful' : 'bitter';
  return { affection, trust, anger, grudge };
}
