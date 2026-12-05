import type { PoolClient } from '../../db.js';
import { weekByPeriod } from '../economy/weeks.js';
import { applyBps } from './math.js';
import { AREAS, OPINION_RULES, POLL_BANDS, type Area, type PollBand } from './options.js';

/**
 * Contingenciamento do orçamento (decreto `budget.freeze`, inspirado na LRF, art. 9): o governador
 * bloqueia parte do gasto semanal de uma ou mais áreas sem passar pela Assembleia. O dinheiro
 * congelado não vai para outra área: fica no tesouro, e o gasto efetivo da semana cai.
 *
 * O estado do congelamento é uma linha de `gov_budget_freezes` (migração 0052) com os bps do gasto
 * de cada área que ficam congelados, valendo da semana seguinte ao decreto. Vale em W a linha de
 * maior id com valid_from_week ≤ W (a regra de fiscal_params). Descongelar é outra linha, com bps
 * menores. Guardar bps (e não centavos) mantém o limite por área mesmo quando uma lei muda o total
 * ou as fatias: o congelado é sempre uma fração do gasto que a lei dá à área naquela semana.
 *
 * Custo político (no fechamento em modo crise, que é o escritor semanal da pesquisa): cada semana
 * com área congelada tira aprovação de cada faixa de renda, na proporção do corte e do peso que a
 * faixa dá à área (OPINION_RULES.pref, a mesma régua do termo fiscal da opinião, §7). O resto que
 * não fecha ponto inteiro passa para a semana seguinte (milipontos, como o custo do imposto).
 * Depois do descongelamento, metade do que o contingenciamento tirou volta, 1 ponto por semana.
 */

type Db = Pick<PoolClient, 'query'>;

export type FreezeBps = Record<Area, number>;

export const NO_FREEZE: Readonly<FreezeBps> = Object.freeze({ security: 0, health: 0, education: 0, infrastructure: 0 });

/** Limite padrão por área: 30% do gasto da área pela lei vigente (LW_GOV_FREEZE_MAX_BPS). */
export const DEFAULT_FREEZE_MAX_BPS = 3_000;

/**
 * Milipontos de aprovação por bps congelado de uma área, pelo peso da área na faixa (pref em
 * milésimos; cada faixa soma 1000): milli = bps × pref × K / 1000, por semana.
 * Calibração (pref de options.ts): 30% de uma área por uma semana custa de 1,8 a 2,1 pontos na
 * faixa que mais liga para ela (0,9 a 1,5 nas outras); 30% de todas as áreas, 6 pontos por semana
 * em todas as faixas (24 pontos num mandato de quatro semanas). 10% da Saúde custa 0,7 ponto por
 * semana na renda baixa. Em troca, 30% de tudo poupa perto de 44% da receita semanal da crise.
 * Fora do modo crise não há pesquisa semanal: o custo é o serviço, o secretário e a imprensa.
 */
export const FREEZE_OPINION_K = 2;

export const anyFreeze = (f: FreezeBps): boolean => AREAS.some((a) => f[a] > 0);

/** Lê o objeto do banco (jsonb) para as quatro áreas; o que faltar é zero. */
export function freezeOf(raw: Partial<Record<string, unknown>> | null | undefined): FreezeBps {
  const out = { ...NO_FREEZE };
  for (const a of AREAS) {
    const v = Number(raw?.[a] ?? 0);
    out[a] = Number.isInteger(v) && v > 0 ? Math.min(10_000, v) : 0;
  }
  return out;
}

export interface FreezeRow {
  id: number;
  valid_from_week: string;
  frozen_bps: FreezeBps;
  event_id: string;
  created_virtual: Date;
  caused_by: string;
}

type RawRow = { id: string; valid_from_week: string; frozen_bps: Record<string, unknown>; event_id: string; created_virtual: Date; caused_by: string };
const rowOf = (r: RawRow): FreezeRow => ({ ...r, id: Number(r.id), frozen_bps: freezeOf(r.frozen_bps) });

/** Congelamento vigente em W: a linha de maior id com valid_from_week ≤ W (sem linha: nada congelado). */
export async function freezeFor(client: Db, week: string): Promise<FreezeBps> {
  const { rows } = await client.query<{ f: Record<string, unknown> }>(
    'SELECT frozen_bps AS f FROM gov_budget_freezes WHERE valid_from_week <= $1 ORDER BY id DESC LIMIT 1',
    [week],
  );
  return freezeOf(rows[0]?.f);
}

/** Último decreto de contingenciamento (o estado que vale da semana dele em diante) e o anterior. */
export async function latestFreezes(client: Db, n = 2): Promise<FreezeRow[]> {
  const { rows } = await client.query<RawRow>(
    `SELECT id, valid_from_week, frozen_bps, event_id::text AS event_id, created_virtual, caused_by
       FROM gov_budget_freezes ORDER BY id DESC LIMIT $1`,
    [n],
  );
  return rows.map(rowOf);
}

/** Decretos de contingenciamento feitos desde `since` (hora virtual), do mais antigo ao mais novo. */
export async function freezesSince(client: Db, since: Date): Promise<Array<FreezeRow & { previous: FreezeBps }>> {
  const { rows } = await client.query<RawRow & { prev: Record<string, unknown> | null }>(
    `SELECT f.id, f.valid_from_week, f.frozen_bps, f.event_id::text AS event_id, f.created_virtual, f.caused_by,
            (SELECT p.frozen_bps FROM gov_budget_freezes p WHERE p.id < f.id ORDER BY p.id DESC LIMIT 1) AS prev
       FROM gov_budget_freezes f WHERE f.created_virtual >= $1 ORDER BY f.created_virtual, f.id`,
    [since],
  );
  return rows.map((r) => ({ ...rowOf(r), previous: freezeOf(r.prev) }));
}

/** Semanas seguidas (até W, inclusive) em que a área esteve congelada, contando pelas linhas vigentes. */
export async function frozenWeeks(client: Db, week: string, area: Area, max = 52): Promise<number> {
  const { rows } = await client.query<{ valid_from_week: string; f: Record<string, unknown> }>(
    'SELECT valid_from_week, frozen_bps AS f FROM gov_budget_freezes WHERE valid_from_week <= $1 ORDER BY id DESC LIMIT $2',
    [week, max],
  );
  // A linha mais nova que zerou a área corta a contagem; antes dela, a primeira que congelou.
  let since: string | null = null;
  for (const r of rows) {
    if (freezeOf(r.f)[area] <= 0) break;
    since = r.valid_from_week;
  }
  if (!since) return 0;
  return weeksBetween(since, week) + 1;
}

/** Semanas de `a` até `b` (0 se b ≤ a). */
export function weeksBetween(a: string, b: string): number {
  return Math.max(0, Math.round((weekByPeriod(b).start.getTime() - weekByPeriod(a).start.getTime()) / (7 * 86_400_000)));
}

/**
 * Valor congelado de cada área em W: floor100(gasto da área × bps / 10000), sobre o gasto da área
 * (já floor100 do total × fatia). Nunca passa do gasto da área.
 */
export function frozenOf(spend: Record<Area, number>, freeze: FreezeBps): Record<Area, number> {
  return Object.fromEntries(AREAS.map((a) => [a, Math.min(spend[a], applyBps(Math.max(0, spend[a]), freeze[a]))])) as Record<Area, number>;
}

export const sumAreas = (v: Record<Area, number>): number => AREAS.reduce((s, a) => s + v[a], 0);

/** Custo de opinião de uma semana com este congelamento, em milipontos (negativos) por faixa. */
export function freezeOpinionMilli(freeze: FreezeBps): Record<PollBand, number> {
  const out = { low: 0, mid: 0, high: 0 } as Record<PollBand, number>;
  for (const band of POLL_BANDS) {
    let milli = 0;
    for (const a of AREAS) milli += Math.floor((freeze[a] * OPINION_RULES.pref[band][a] * FREEZE_OPINION_K) / 1000);
    out[band] = -milli + 0;
  }
  return out;
}
