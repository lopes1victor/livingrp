import { z } from 'zod';
import { clamp, tdiv } from './math.js';
import { MUNICIPALITIES, PARTIES, POLL_BANDS, type PartyCode, type PollBand } from './options.js';

/**
 * Catálogo fechado das leis da Leva 1 (ADR 0014 §4.2 e §7.1): parâmetros que o motor já tem e que
 * uma lei pode mudar com o efeito `set_policy_param`. Puro: nada aqui lê ou grava o banco.
 *
 * - Faixa, passo e escopos valem para a proposta (recusa `out_of_range`). O valor do seed é o da
 *   configuração LW_* de hoje e não precisa caber na faixa nem no passo.
 * - `party`: posição do partido a favor de SUBIR o valor (P do voto, §4.4).
 * - `affinity`: milipontos de aprovação da faixa no extremo da faixa (sinal = subir), §4.5.
 * - Uma chave nunca é reaproveitada para outro significado. O porte de armas (L1-07) saiu da
 *   Leva 1 (revisão do #89, M3) e não tem entrada.
 *
 * O catálogo e os valores do seed entram no `config` de `gov_rules_versions` (govRulesConfig): mudar
 * uma entrada é versão nova, e cada voto grava a versão.
 */

export type PolicyScope = 'state' | 'region';
export type PolicyUnit = 'bps' | 'days' | 'hours' | 'weeks' | 'count' | 'level';
export type LawArea = 'justice' | 'police' | 'economy' | 'population';

/** Valores do seed: a configuração LW_* que a lei substitui (resolvida no boot). */
export interface LawSeedConfig {
  bookingHours: number;
  warrantTtlDays: number;
  maxOfficers: number;
  maxAttempts: number;
  evictionWeeks: number;
}

export interface PolicyParamSpec {
  key: string;
  /** Id do ADR (L1-01...). */
  ref: string;
  area: LawArea;
  /** Nome no painel (texto do mundo: passa no IMM-01). */
  label: string;
  unit: PolicyUnit;
  min: number;
  max: number;
  step: number;
  scopes: readonly PolicyScope[];
  seedValue: (cfg: LawSeedConfig) => number;
  party: Record<PartyCode, -1 | 0 | 1>;
  affinity: Record<PollBand, number>;
  leva: 1 | 2 | 3;
}

export const LAW_AREAS: ReadonlyArray<{ key: LawArea; label: string }> = [
  { key: 'justice', label: 'Justiça' },
  { key: 'police', label: 'Polícia' },
  { key: 'economy', label: 'Moradia' },
  { key: 'population', label: 'Imigração' },
];

/** Teto da afinidade somada (5 pontos de aprovação), padrão do guardião (§13). */
export const AFF_CAP = 5000;

export const LAW_CATALOG: readonly PolicyParamSpec[] = [
  {
    key: 'justice.sentence_scale_bps',
    ref: 'L1-01',
    area: 'justice',
    label: 'Escala das penas',
    unit: 'bps',
    min: 5000,
    max: 20_000,
    step: 500,
    scopes: ['state'],
    seedValue: () => 10_000,
    party: { renova: 0, popular: -1, mercado: 1 },
    affinity: { low: -1500, mid: 0, high: 1500 },
    leva: 1,
  },
  {
    key: 'justice.remand_level',
    ref: 'L1-02',
    area: 'justice',
    label: 'Rigor da prisão preventiva',
    unit: 'level',
    min: 0,
    max: 2,
    step: 1,
    scopes: ['state'],
    seedValue: () => 1,
    party: { renova: 0, popular: -1, mercado: 1 },
    affinity: { low: -1000, mid: 0, high: 1000 },
    leva: 1,
  },
  {
    key: 'justice.booking_hours',
    ref: 'L1-03',
    area: 'justice',
    label: 'Prazo da audiência de custódia',
    unit: 'hours',
    min: 12,
    max: 72,
    step: 12,
    scopes: ['state'],
    seedValue: (c) => c.bookingHours,
    party: { renova: 0, popular: -1, mercado: 1 },
    affinity: { low: -500, mid: 0, high: 500 },
    leva: 1,
  },
  {
    key: 'justice.warrant_ttl_days',
    ref: 'L1-04',
    area: 'justice',
    label: 'Validade do mandado de prisão',
    unit: 'days',
    min: 7,
    max: 90,
    step: 1,
    scopes: ['state'],
    seedValue: (c) => c.warrantTtlDays,
    party: { renova: 0, popular: -1, mercado: 1 },
    affinity: { low: 0, mid: 0, high: 500 },
    leva: 1,
  },
  {
    key: 'police.officers_per_operation',
    ref: 'L1-05',
    area: 'police',
    label: 'Policiais por operação de captura',
    unit: 'count',
    min: 1,
    max: 6,
    step: 1,
    scopes: ['state', 'region'],
    seedValue: (c) => c.maxOfficers,
    party: { renova: 1, popular: 0, mercado: 1 },
    affinity: { low: 0, mid: 500, high: 1000 },
    leva: 1,
  },
  {
    key: 'police.capture_max_attempts',
    ref: 'L1-06',
    area: 'police',
    label: 'Persistência da busca',
    unit: 'count',
    min: 2,
    max: 10,
    step: 1,
    scopes: ['state'],
    seedValue: (c) => c.maxAttempts,
    party: { renova: 1, popular: 0, mercado: 1 },
    affinity: { low: 0, mid: 0, high: 500 },
    leva: 1,
  },
  {
    key: 'econ.eviction_weeks',
    ref: 'L1-08',
    area: 'economy',
    label: 'Prazo de despejo',
    unit: 'weeks',
    min: 2,
    max: 12,
    step: 1,
    scopes: ['state'],
    seedValue: (c) => c.evictionWeeks,
    party: { renova: 0, popular: 1, mercado: -1 },
    affinity: { low: 2000, mid: 0, high: -2000 },
    leva: 1,
  },
  {
    key: 'population.immigration_bps',
    ref: 'L1-09',
    area: 'population',
    label: 'Política de imigração',
    unit: 'bps',
    min: 5000,
    max: 15_000,
    step: 500,
    scopes: ['region'],
    seedValue: () => 10_000,
    party: { renova: 1, popular: 1, mercado: 0 },
    affinity: { low: -1000, mid: 0, high: 500 },
    leva: 1,
  },
];

export type PolicyKey =
  | 'justice.sentence_scale_bps'
  | 'justice.remand_level'
  | 'justice.booking_hours'
  | 'justice.warrant_ttl_days'
  | 'police.officers_per_operation'
  | 'police.capture_max_attempts'
  | 'econ.eviction_weeks'
  | 'population.immigration_bps';

const BY_KEY = new Map(LAW_CATALOG.map((s) => [s.key, s]));

export function policySpec(key: string): PolicyParamSpec | undefined {
  return BY_KEY.get(key);
}

/** Valores do seed de todo o catálogo. */
export function seedValues(cfg: LawSeedConfig): Record<string, number> {
  return Object.fromEntries(LAW_CATALOG.map((s) => [s.key, s.seedValue(cfg)]));
}

/** O catálogo como dado (vai para o `config` de gov_rules_versions). */
export function catalogConfig(seeds: Readonly<Record<string, number>>): Record<string, unknown> {
  return {
    aff_cap: AFF_CAP,
    params: LAW_CATALOG.map((s) => ({
      key: s.key,
      unit: s.unit,
      min: s.min,
      max: s.max,
      step: s.step,
      scopes: [...s.scopes],
      seed: seeds[s.key] ?? null,
      party: s.party,
      affinity: s.affinity,
      leva: s.leva,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// O efeito (§4.1)
// ---------------------------------------------------------------------------------------------

export const policyEffectSchema = z
  .object({
    kind: z.literal('set_policy_param'),
    param: z.string().regex(/^[a-z]+(\.[a-z_]+)+$/),
    scope: z.string().regex(/^[a-z_]+$/),
    value: z.number().int().min(-1e15).max(1e15),
  })
  .strict();
export type PolicyEffect = z.infer<typeof policyEffectSchema>;

/** Escopo do efeito: `state` ou o código de um município (§3.1 do ADR 0011). */
export function scopeKind(scope: string): PolicyScope | null {
  if (scope === 'state') return 'state';
  return (MUNICIPALITIES as readonly string[]).includes(scope) ? 'region' : null;
}

/**
 * Validação no motor (§4.1): chave no catálogo, escopo permitido, valor inteiro na faixa e múltiplo
 * do passo (contado a partir do mínimo). Falso = recusa `out_of_range`.
 */
export function policyEffectOk(e: PolicyEffect): boolean {
  const s = policySpec(e.param);
  if (!s) return false;
  const kind = scopeKind(e.scope);
  if (!kind || !s.scopes.includes(kind)) return false;
  if (!Number.isSafeInteger(e.value) || e.value < s.min || e.value > s.max) return false;
  return (e.value - s.min) % s.step === 0;
}

// ---------------------------------------------------------------------------------------------
// P do partido (§4.4) e afinidade (§4.5)
// ---------------------------------------------------------------------------------------------

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

/** P de um efeito de política: posição do partido × sinal(novo − vigente) × 1000. */
export function policyPartyTerm(party: PartyCode | string, e: PolicyEffect, current: number): number {
  const s = policySpec(e.param);
  if (!s) throw new Error(`leis: parâmetro fora do catálogo (${e.param})`);
  const dir = (PARTIES as readonly string[]).includes(party) ? s.party[party as PartyCode] : 0;
  return dir * sign(e.value - current) * 1000;
}

/** A posição do partido no efeito, para o `p_policy` da conta em SQL. */
export function policyDir(party: string, param: string): -1 | 0 | 1 {
  const s = policySpec(param);
  if (!s) throw new Error(`leis: parâmetro fora do catálogo (${param})`);
  return (PARTIES as readonly string[]).includes(party) ? s.party[party as PartyCode] : 0;
}

/**
 * termo(faixa, param) = trunc(affinity[faixa] × (vigente − seed) / lado), com lado = max − seed
 * acima do seed e seed − min abaixo (lado 0 → 0). No extremo de cima vale exatamente `affinity`;
 * no de baixo, exatamente −`affinity`.
 */
export function affinityTerm(spec: Pick<PolicyParamSpec, 'min' | 'max' | 'affinity'>, band: PollBand, current: number, seed: number): number {
  const side = current >= seed ? spec.max - seed : seed - spec.min;
  if (side <= 0) return 0;
  return tdiv(BigInt(spec.affinity[band]) * BigInt(current - seed), side) + 0;
}

/**
 * Afinidade de uma faixa: Σ termos dos parâmetros, limitada a ±AFF_CAP. `values` traz o vigente
 * de cada parâmetro na região da célula (sem entrada = o seed, termo 0).
 */
export function affinityMilli(
  band: PollBand,
  values: Readonly<Record<string, number>>,
  seeds: Readonly<Record<string, number>>,
): { total: number; sum: number; parts: Record<string, number> } {
  const parts: Record<string, number> = {};
  let sum = 0;
  for (const s of LAW_CATALOG) {
    const seed = seeds[s.key] ?? s.seedValue(DEFAULT_LAW_SEEDS);
    const cur = values[s.key] ?? seed;
    const t = affinityTerm(s, band, cur, seed);
    if (t !== 0) parts[s.key] = t;
    sum += t;
  }
  return { total: clamp(sum, -AFF_CAP, AFF_CAP) + 0, sum, parts };
}

/** Afinidade das três faixas (milipontos, já com o teto). */
export function affinityByBand(values: Readonly<Record<string, number>>, seeds: Readonly<Record<string, number>>): Record<PollBand, number> {
  return Object.fromEntries(POLL_BANDS.map((b) => [b, affinityMilli(b, values, seeds).total])) as Record<PollBand, number>;
}

/** Os padrões da configuração de hoje (LW_* sem override). */
export const DEFAULT_LAW_SEEDS: LawSeedConfig = { bookingHours: 24, warrantTtlDays: 30, maxOfficers: 3, maxAttempts: 5, evictionWeeks: 4 };

// ---------------------------------------------------------------------------------------------
// Textos do painel (texto do mundo: passam no IMM-01)
// ---------------------------------------------------------------------------------------------

const REGION_NAME: Record<string, string> = { los_santos: 'Los Santos', sandy_shores: 'Sandy Shores', paleto_bay: 'Paleto Bay' };
const REMAND_TEXT = ['só crimes gravíssimos', 'como hoje', 'também agressão e furto'];

/** "em todo o estado" / "em Sandy Shores". */
export function scopeText(scope: string): string {
  return scope === 'state' ? 'em todo o estado' : `em ${REGION_NAME[scope] ?? scope}`;
}

/** O valor no jeito de falar do parâmetro: "150% da pena", "36 horas", "nível 2 (também agressão e furto)". */
export function policyValueText(spec: Pick<PolicyParamSpec, 'unit' | 'key'>, value: number): string {
  switch (spec.unit) {
    case 'bps':
      return `${(value / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
    case 'days':
      return `${value} ${value === 1 ? 'dia' : 'dias'}`;
    case 'hours':
      return `${value} horas`;
    case 'weeks':
      return `${value} ${value === 1 ? 'semana' : 'semanas'}`;
    case 'level':
      return `nível ${value}${spec.key === 'justice.remand_level' && REMAND_TEXT[value] ? ` (${REMAND_TEXT[value]})` : ''}`;
    case 'count':
      return String(value);
  }
}

/** Uma linha do efeito: "Escala das penas para 150% em todo o estado". */
export function describePolicyEffect(e: PolicyEffect): string {
  const s = policySpec(e.param);
  if (!s) return 'Parâmetro desconhecido';
  return `${s.label} para ${policyValueText(s, e.value)} ${scopeText(e.scope)}`;
}

/** Título por template de uma lei da Leva 1 (até 120 caracteres). */
export function policyBillTitle(e: PolicyEffect, current: number): string {
  const s = policySpec(e.param);
  if (!s) return 'Projeto de lei';
  const verb = e.value > current ? 'Aumenta' : e.value < current ? 'Reduz' : 'Mantém';
  return `${verb}: ${s.label.toLowerCase()} ${scopeText(e.scope)} (${policyValueText(s, e.value)})`.slice(0, 120);
}
