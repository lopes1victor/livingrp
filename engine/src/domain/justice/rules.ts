// Regras da justiça, etapa 1 do ADR 0009 (§3): peso da evidência, decisão do mandado pelo juiz
// NPC, presença do jogador na ocorrência e base legal da ordem de prisão (R17). Tudo puro e
// determinístico: as entradas vêm prontas do chamador e a IA não participa de nenhuma decisão.
// Os parâmetros que entram na conta ficam em `justice_rules` (hash), e cada decisão grava a
// versão usada, para o replay dar o mesmo resultado.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ReasonCode } from '../agent/validate/types.js';

export const CRIMES = [
  'theft',
  'robbery',
  'assault',
  'kidnapping',
  'attempted_homicide',
  'homicide',
  'corruption',
  'abuse_of_power',
  'escape',
] as const;
export type Crime = (typeof CRIMES)[number];

export const CHANNELS = ['witnessed', 'camera', 'informant', 'told'] as const;
export type PerceptionChannel = (typeof CHANNELS)[number];

export type Institution = 'police' | 'prosecution';

export interface JusticeRules {
  /** Peso base de cada canal (a confiança 0–100 escala o peso). */
  channelBase: Record<PerceptionChannel, number>;
  /** Limiar do mandado por gravidade (pontuação mínima das evidências que identificam o alvo). */
  warrantThreshold: Record<Crime, number>;
  /** Pontuação mínima para o delegado ou o promotor pedir o mandado. */
  requestMinScore: number;
  /** Pontos por mandado já cumprido contra o alvo em outro caso (antecedentes). */
  priorServedWeight: number;
  /** LW_JUSTICE_FLAGRANTE_WINDOW_MIN */
  flagranteWindowMin: number;
  /** LW_WARRANT_TTL_DAYS */
  warrantTtlDays: number;
  /** "O governador viu" só vale se ele estava a esta distância da ocorrência, nesta janela. */
  playerPresenceRadiusM: number;
  playerPresenceWindowMin: number;
  /** Confiança da denúncia de quem não estava lá (percepção `told`, nunca flagrante). */
  hearsayConfidence: number;
}

export const justiceEnvSchema = z.object({
  LW_JUSTICE_FLAGRANTE_WINDOW_MIN: z.coerce.number().int().min(5).max(240).default(60),
  LW_WARRANT_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
});

export function loadJusticeRules(env: Record<string, string | undefined> = process.env): JusticeRules {
  const e = justiceEnvSchema.parse(env);
  return {
    channelBase: { witnessed: 100, camera: 120, informant: 60, told: 30 },
    warrantThreshold: {
      theft: 100,
      robbery: 120,
      assault: 100,
      kidnapping: 150,
      attempted_homicide: 150,
      homicide: 180,
      corruption: 150,
      abuse_of_power: 150,
      escape: 50,
    },
    requestMinScore: 50,
    priorServedWeight: 20,
    flagranteWindowMin: e.LW_JUSTICE_FLAGRANTE_WINDOW_MIN,
    warrantTtlDays: e.LW_WARRANT_TTL_DAYS,
    playerPresenceRadiusM: 60,
    playerPresenceWindowMin: 10,
    hearsayConfidence: 20,
  };
}

export const DEFAULT_JUSTICE_RULES: JusticeRules = loadJusticeRules({});

/** Hash estável (chaves ordenadas em todos os níveis). */
export function justiceRulesHash(r: JusticeRules): string {
  const stable = (v: unknown): unknown =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, stable(x)]),
        )
      : v;
  return createHash('sha256').update(JSON.stringify(stable(r))).digest('hex').slice(0, 32);
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Peso da evidência na entrada: canal × confiança (inteiro, sem ponto flutuante na soma). */
export function evidenceWeight(rules: JusticeRules, channel: PerceptionChannel, confidence: number): number {
  const c = Math.max(0, Math.min(100, Math.trunc(confidence)));
  return Math.trunc((rules.channelBase[channel] * c) / 100);
}

export function flagranteWindowEnd(rules: JusticeRules, perceivedAt: Date): Date {
  return new Date(perceivedAt.getTime() + rules.flagranteWindowMin * MINUTE);
}

export function warrantExpiry(rules: JusticeRules, decidedAt: Date): Date {
  return new Date(decidedAt.getTime() + rules.warrantTtlDays * DAY);
}

export interface EvidenceInput {
  evidence_id: string;
  weight: number;
  /** Quem a percepção reconheceu como autor (NULL = não reconheceu). */
  identified_citizen_id: string | null;
}

export interface WarrantDecisionInputs {
  crime: Crime;
  target_citizen_id: string;
  /** Só as evidências que identificam o alvo, em ordem de id. */
  evidence: { evidence_id: string; weight: number }[];
  priors_served: number;
  priors_points: number;
  score: number;
  threshold: number;
}

export interface WarrantDecision {
  granted: boolean;
  inputs: WarrantDecisionInputs;
}

/** Pontuação das evidências que identificam o alvo (§3.4). */
export function warrantScore(
  rules: JusticeRules,
  target: string,
  evidence: readonly EvidenceInput[],
  priorsServed: number,
): { evidence: { evidence_id: string; weight: number }[]; priorsPoints: number; score: number } {
  const used = evidence
    .filter((e) => e.identified_citizen_id === target)
    .map((e) => ({ evidence_id: e.evidence_id, weight: e.weight }))
    .sort((a, b) => (BigInt(a.evidence_id) < BigInt(b.evidence_id) ? -1 : 1));
  const priorsPoints = Math.max(0, priorsServed) * rules.priorServedWeight;
  return { evidence: used, priorsPoints, score: used.reduce((s, e) => s + e.weight, 0) + priorsPoints };
}

/** O juiz decide por regra: concede se a pontuação ≥ limiar(gravidade). */
export function judgeWarrant(
  rules: JusticeRules,
  args: { crime: Crime; target: string; evidence: readonly EvidenceInput[]; priorsServed: number },
): WarrantDecision {
  const s = warrantScore(rules, args.target, args.evidence, args.priorsServed);
  const threshold = rules.warrantThreshold[args.crime];
  return {
    granted: s.score >= threshold,
    inputs: {
      crime: args.crime,
      target_citizen_id: args.target,
      evidence: s.evidence,
      priors_served: Math.max(0, args.priorsServed),
      priors_points: s.priorsPoints,
      score: s.score,
      threshold,
    },
  };
}

/** Replay: refaz a decisão a partir das entradas gravadas e das regras da versão gravada. */
export function replayWarrantDecision(rules: JusticeRules, inputs: WarrantDecisionInputs): WarrantDecision {
  return judgeWarrant(rules, {
    crime: inputs.crime,
    target: inputs.target_citizen_id,
    evidence: inputs.evidence.map((e) => ({ ...e, identified_citizen_id: inputs.target_citizen_id })),
    priorsServed: inputs.priors_served,
  });
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** O jogador estava no lugar da ocorrência (posições gravadas, nunca a palavra dele). */
export function playerWasPresent(
  rules: JusticeRules,
  incident: { coords: Vec3; at: Date },
  positions: readonly { coords: Vec3; at: Date }[],
): boolean {
  const win = rules.playerPresenceWindowMin * MINUTE;
  const r2 = rules.playerPresenceRadiusM ** 2;
  return positions.some((p) => {
    if (Math.abs(p.at.getTime() - incident.at.getTime()) > win) return false;
    const dx = p.coords.x - incident.coords.x;
    const dy = p.coords.y - incident.coords.y;
    const dz = p.coords.z - incident.coords.z;
    return dx * dx + dy * dy + dz * dz <= r2;
  });
}

// ---------------------------------------------------------------------------
// Base legal da ordem de prisão (§3.6): ARREST_ORDER passa pelo R17.
// ---------------------------------------------------------------------------

export interface LegalBasisSnapshot {
  target: { citizen_id: string; kind: 'npc' | 'player'; status: 'alive' | 'dead' | 'missing' | 'emigrated' };
  warrants: { id: string; target_citizen_id: string; status: string; expires_at_virtual: Date | null }[];
  flagrantes: { id: string; target_citizen_id: string; status: string; window_ends_at_virtual: Date }[];
  /** Custódia `escaped` do alvo (ordem de recaptura). A custódia entra na etapa 2: hoje sempre vazio. */
  escaped_custody_ids?: string[];
}

export type LegalBasis = { kind: 'warrant'; id: string } | { kind: 'flagrante'; id: string } | { kind: 'custody_order'; id: string };

export type ArrestOrderDecision =
  | { outcome: 'accept'; basis: LegalBasis }
  | { outcome: 'decline'; reasons: Extract<ReasonCode, 'R17_NO_LEGAL_BASIS'>[]; detail: 'no_legal_basis' | 'target_is_player' | 'citizen_dead' | 'target_absent' };

/**
 * Regra pura sobre o snapshot. Ordem: jogador nunca é alvo (§7, `target_is_player`); alvo morto
 * não tem o que prender; depois a primeira base válida: mandado concedido e vigente, flagrante
 * aberto dentro da janela, ordem de recaptura. Alvo emigrado ou desaparecido: `target_absent`. Sem nenhuma: `decline/R17_NO_LEGAL_BASIS`.
 */
export function checkLegalBasis(s: LegalBasisSnapshot, now: Date): ArrestOrderDecision {
  if (s.target.kind === 'player') return { outcome: 'decline', reasons: [], detail: 'target_is_player' };
  if (s.target.status === 'dead') return { outcome: 'decline', reasons: [], detail: 'citizen_dead' };
  // Emigrado ou desaparecido não está no mundo: nenhuma base vale contra ele.
  if (s.target.status !== 'alive') return { outcome: 'decline', reasons: [], detail: 'target_absent' };
  const t = s.target.citizen_id;
  const w = s.warrants
    .filter((x) => x.target_citizen_id === t && x.status === 'granted' && x.expires_at_virtual !== null && x.expires_at_virtual > now)
    .sort((a, b) => a.expires_at_virtual!.getTime() - b.expires_at_virtual!.getTime() || (a.id < b.id ? -1 : 1))[0];
  if (w) return { outcome: 'accept', basis: { kind: 'warrant', id: w.id } };
  const f = s.flagrantes
    .filter((x) => x.target_citizen_id === t && x.status === 'open' && now <= x.window_ends_at_virtual)
    .sort((a, b) => a.window_ends_at_virtual.getTime() - b.window_ends_at_virtual.getTime() || (a.id < b.id ? -1 : 1))[0];
  if (f) return { outcome: 'accept', basis: { kind: 'flagrante', id: f.id } };
  const c = [...(s.escaped_custody_ids ?? [])].sort()[0];
  if (c) return { outcome: 'accept', basis: { kind: 'custody_order', id: c } };
  return { outcome: 'decline', reasons: ['R17_NO_LEGAL_BASIS'], detail: 'no_legal_basis' };
}
