// Regras puras da etapa 2 do ADR 0009: plano de busca pelo que a polícia sabe (§4.5), duração e
// resolução da tentativa de captura abstrata (§5.1, §5.2), custódia provisória, pena, rotina
// prisional e fuga (§3.8, §6). Tudo determinístico: entradas prontas do chamador, sorteios por
// PRNG semeado (F3-03) e nenhuma participação da IA.
//
// O plano de busca (`planSearch`) recebe SÓ os avistamentos da operação: nunca a posição real do
// alvo. A verdade do mundo entra apenas na resolução (`resolveCapture`), como a física faria, e
// fica gravada em `truth` para o replay.
import { prng } from '../population/random.js';
import type { CaptureRules, Crime, CustodyRules, JusticeRules, Vec3 } from './rules.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;

export const SIGHTING_SOURCES = ['perception', 'informant', 'camera', 'registry_home', 'registry_work', 'police', 'bridge'] as const;
export type SightingSource = (typeof SIGHTING_SOURCES)[number];

export interface Sighting {
  id: string;
  source: SightingSource;
  coords: Vec3;
  seen_at: Date;
  confidence: number;
}

export interface SearchArea {
  center: Vec3;
  radius_m: number;
  /** Peso relativo da área (confiança × decaimento × fonte), arredondado em milésimos. */
  weight: number;
  sighting_id: string;
}

/** Casa e trabalho do cadastro entram com metade do peso (§4.5). */
const SOURCE_FACTOR: Record<SightingSource, number> = {
  perception: 1,
  informant: 1,
  camera: 1,
  registry_home: 0.5,
  registry_work: 0.5,
  police: 1,
  bridge: 1,
};

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * PoliceKnowledge.plan (§4.5): áreas candidatas a partir dos avistamentos, com peso que decai com
 * o tempo virtual desde o avistamento e cresce com a confiança. A área tem raio maior quando a
 * informação é velha. Função pura dos avistamentos e do instante; a posição real do alvo não entra.
 */
export function planSearch(rules: CaptureRules, sightings: readonly Sighting[], now: Date): SearchArea[] {
  return sightings
    .filter((s) => s.seen_at.getTime() <= now.getTime())
    .map((s) => {
      const ageH = (now.getTime() - s.seen_at.getTime()) / HOUR;
      const decay = Math.pow(0.5, ageH / rules.sightingHalfLifeH);
      return {
        center: { x: s.coords.x, y: s.coords.y, z: s.coords.z },
        radius_m: Math.round(Math.min(rules.areaMaxRadiusM, rules.areaBaseRadiusM + rules.areaGrowthMPerHour * ageH)),
        weight: round3((s.confidence / 100) * decay * SOURCE_FACTOR[s.source]),
        sighting_id: s.id,
      };
    })
    .filter((a) => a.weight > 0)
    .sort((a, b) => b.weight - a.weight || (a.sighting_id < b.sighting_id ? -1 : a.sighting_id > b.sighting_id ? 1 : 0))
    .slice(0, rules.planMaxAreas);
}

function dist2d(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** A área do plano cobre o ponto (distância no plano do mapa). */
export function areaCovers(areas: readonly SearchArea[], p: Vec3 | null): boolean {
  if (p === null) return false;
  return areas.some((a) => dist2d(a.center, p) <= a.radius_m);
}

/**
 * Duração virtual da tentativa (§5.1), fixada na criação: base + distância da delegacia ao
 * centro da melhor área + informação velha − policiais, dentro da faixa configurada. Inteiro (min).
 */
export function attemptDurationMin(
  rules: CaptureRules,
  args: { station: Vec3 | null; areas: readonly SearchArea[]; officers: number; newestSightingAgeH: number | null },
): number {
  const best = args.areas[0];
  const km = best && args.station ? dist2d(args.station, best.center) / 1000 : 0;
  const stale = args.newestSightingAgeH === null || args.newestSightingAgeH > rules.staleAfterH ? rules.attemptStaleMin : 0;
  const raw = rules.attemptBaseMin + Math.round(km * rules.attemptPerKmMin) + stale - rules.attemptPerOfficerMin * args.officers;
  return Math.max(rules.attemptMinMin, Math.min(rules.attemptMaxMin, raw));
}

export function resolveAtOf(createdAt: Date, durationMin: number): Date {
  return new Date(createdAt.getTime() + durationMin * MINUTE);
}

/** Entradas congeladas da tentativa (§5.1). */
export interface CaptureInputs {
  rules_version: number;
  sighting_ids: string[];
  areas: SearchArea[];
  officers: string[];
  station: Vec3 | null;
  duration_min: number;
  target: { crime: Crime; temper: number };
  /** Com as leis da Leva 1 (ADR 0014): os parâmetros lidos (valor e escopo) para a tentativa. */
  policy?: Record<string, { value: number; scope: string }>;
}

/** Verdade do mundo no instante de resolução (gravada em `truth`). */
export interface CaptureTruth {
  at: string;
  alive: boolean;
  /** Em custódia ativa por outra operação (a captura não tem o que prender). */
  in_custody: boolean;
  coords: Vec3 | null;
  covered: boolean;
}

export type CaptureOutcome = 'arrested' | 'escaped' | 'target_lost' | 'target_dead';

export interface CaptureResolution {
  outcome: CaptureOutcome;
  /** Os três sorteios, sempre na mesma ordem: achou → reagiu → fuga deu certo. */
  draws: [number, number, number];
  p_find: number;
  p_flee: number;
  p_escape: number;
  found: boolean;
  fled: boolean;
}

const clamp01 = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));

/**
 * Resolução da tentativa abstrata (§5.2). O PRNG é iniciado pela semente e os três sorteios
 * são sempre consumidos na mesma ordem, então a mesma tentativa resolvida de novo (job
 * reentregue, replay) dá o mesmo resultado.
 */
export function resolveCapture(rules: CaptureRules, seed: string, inputs: CaptureInputs, truth: CaptureTruth): CaptureResolution {
  const rnd = prng(seed);
  const draws: [number, number, number] = [rnd(), rnd(), rnd()];
  const n = inputs.officers.length;
  const pFind = truth.covered ? clamp01(rules.findCovered + rules.findPerOfficer * n, 0, 0.95) : clamp01(rules.findUncovered);
  const grave = rules.graveCrimes.includes(inputs.target.crime) ? rules.fleeGrave : 0;
  const pFlee = clamp01(rules.fleeBase + (inputs.target.temper - 50) * rules.fleePerTemper + grave, 0.02, 0.95);
  const pEscape = clamp01(rules.escapeBase - rules.escapePerOfficer * n, 0.05, 0.95);
  const base = { draws, p_find: round3(pFind), p_flee: round3(pFlee), p_escape: round3(pEscape) };
  if (!truth.alive) return { ...base, outcome: 'target_dead', found: false, fled: false };
  if (truth.in_custody) return { ...base, outcome: 'target_lost', found: false, fled: false };
  const found = draws[0] < pFind;
  if (!found) return { ...base, outcome: 'target_lost', found, fled: false };
  const fled = draws[1] < pFlee;
  if (!fled) return { ...base, outcome: 'arrested', found, fled };
  return { ...base, outcome: draws[2] < pEscape ? 'escaped' : 'arrested', found, fled };
}

// ---------------------------------------------------------------------------
// Custódia (§3.8, §6)
// ---------------------------------------------------------------------------

export interface RemandDecision {
  remand: boolean;
  inputs: { crime: Crime; basis_kind: string; priors_served: number; remand_crimes: Crime[] };
}

/** Custódia provisória por regra: crime grave, recaptura ou antecedentes vão para `remand`. */
export function decideRemand(rules: CustodyRules, args: { crime: Crime; basisKind: string; priorsServed: number }): RemandDecision {
  const remand = rules.remandCrimes.includes(args.crime) || args.basisKind === 'custody_order' || args.priorsServed > 0;
  return {
    remand,
    inputs: { crime: args.crime, basis_kind: args.basisKind, priors_served: args.priorsServed, remand_crimes: [...rules.remandCrimes] },
  };
}

/**
 * Pena por regra (§3.8), dentro da faixa da gravidade: a fração da faixa cresce com a pontuação
 * das evidências acima do limiar do mandado, mais os antecedentes. Inteiro (dias).
 */
export function sentenceDaysFor(rules: JusticeRules, args: { crime: Crime; score: number; priorsServed: number }): number {
  const [lo, hi] = rules.custody.sentenceDays[args.crime];
  const threshold = rules.warrantThreshold[args.crime];
  const frac = threshold > 0 ? clamp01((args.score - threshold) / threshold) : 0;
  return Math.min(36500, lo + Math.round((hi - lo) * frac) + Math.max(0, args.priorsServed) * rules.custody.priorSentenceDays);
}

/** Fim da pena: o início da custódia + a pena (o tempo já preso é descontado, §3.8). */
export function sentenceEnd(sinceVirtual: Date, sentenceDays: number): Date {
  return new Date(sinceVirtual.getTime() + sentenceDays * DAY);
}

export const PRISON_BLOCKS = ['cell', 'canteen', 'workshop', 'yard'] as const;
export type PrisonBlock = (typeof PRISON_BLOCKS)[number];

/**
 * Rotina prisional fixa da camada A (§6.4): cela (noite), refeitório, oficina, refeitório,
 * pátio, refeitório, cela. Hora virtual em UTC, como a agenda dos NPCs.
 */
export function prisonBlockAt(at: Date): PrisonBlock {
  const h = at.getUTCHours();
  if (h < 7 || h >= 21) return 'cell';
  if (h === 7 || h === 12 || h === 18) return 'canteen';
  if (h < 12) return 'workshop';
  if (h < 18) return 'yard';
  return 'cell';
}

/** Cela livre determinística: a de menor `label` entre as livres (§6.3). */
export function pickFreeCell<T extends { id: string; label: string }>(free: readonly T[]): T | undefined {
  return [...free].sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : a.id < b.id ? -1 : 1))[0];
}

/** Dia virtual (UTC) no formato AAAA-MM-DD: chave do sorteio diário de fuga. */
export function virtualDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Chance diária de fuga (§6.6): base × temperamento (piso 0, teto 1). */
export function escapeChancePerDay(rules: CustodyRules, temper: number): number {
  return clamp01(rules.escapeBasePerDay * Math.max(0, 1 + (temper - 50) * rules.escapePerTemper));
}

/** Sorteio diário de fuga com semente própria (`custody_escape:<custody_id>:<dia>`). */
export function drawEscape(rules: CustodyRules, seed: string, temper: number): { escaped: boolean; draw: number; p: number } {
  const p = escapeChancePerDay(rules, temper);
  const draw = prng(seed)();
  return { escaped: draw < p, draw, p };
}

export interface TriggerRadiusCheck {
  ok: boolean;
  /** Distância mínima exigida: max_sight_m + a maior caminhada do staging até o ponto. */
  required_m: number;
}

/**
 * Regra do raio de gatilho (§6.4): o raio precisa ser ≥ a distância de onde o jogador vê um ponto
 * de atividade mais a caminhada do `staging` até ele, e ficar abaixo do alcance do OneSync (424 m).
 */
export function checkTriggerRadius(radiusM: number, maxSightM: number, maxWalkM: number): TriggerRadiusCheck {
  const required = maxSightM + maxWalkM;
  return { ok: radiusM >= required && radiusM < 424, required_m: Math.ceil(required) };
}
