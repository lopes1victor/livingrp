import { createHash } from 'node:crypto';
import type { PoolClient } from '../../db.js';
import { tdiv } from './math.js';
import { AREAS, type Area } from './options.js';
import type { FiscalState, PartyPrefs } from './vote.js';

/**
 * Interesses dos personagens políticos (emenda 3 do ADR 0011, etapa 3 da frente de IA; migração 0053).
 *
 * Cada deputado, secretário, vice e prefeito NPC tem setores que quer ver crescer ou encolher no
 * orçamento (as 4 áreas) e nos impostos (`taxes`), com peso, ambição e a região de base. O termo
 * I(d, b) entra na função S do voto (vote.ts) e no que a pessoa sente quando uma medida entra em
 * vigor (policyReactions.ts). Tudo em inteiros, igual ao SQL (lw_gov_interest_term, 0053).
 */

export const INTEREST_SECTORS = [...AREAS, 'taxes'] as const;
export type InterestSector = (typeof INTEREST_SECTORS)[number];

export interface Interest {
  sector: InterestSector;
  /** +1 quer mais (gasto da área, alíquota); −1 quer menos. */
  stance: 1 | -1;
  /** Peso do setor para a pessoa, em milésimos (1..1000). */
  weight: number;
}

export interface InterestRow extends Interest {
  /** Até onde a pessoa vai pela pauta (0..1000). Não entra no voto: é do diretor político (etapa 5). */
  ambition: number;
  region_code: string | null;
}

/** Cargos com interesses (o governador não: ele é quem as medidas atingem). */
export const INTEREST_OFFICE_KINDS = ['deputy', 'secretary', 'vice_governor', 'mayor'] as const;
export type InterestOfficeKind = (typeof INTEREST_OFFICE_KINDS)[number];

/** Pesos da derivação (milésimos). */
export const INTEREST_WEIGHTS = {
  /** Área preferida do partido. */
  party_area: 600,
  /** Imposto, pelo tax_pref do partido (sentido = tax_pref). */
  party_tax: 500,
  /** A área da própria secretaria. */
  own_area: 900,
  /** A necessidade da região de base (deputado e prefeito). */
  regional_need: 400,
  /** As outras áreas, pelo spend_pref do partido (sentido = spend_pref). */
  party_spend: 200,
} as const;

/**
 * O que a base de cada município mais cobra (padrão do guardião, revisável): Los Santos, segurança;
 * Sandy Shores, estradas e obras; Paleto Bay, o posto de saúde. Região sem linha, nenhuma necessidade.
 */
export const REGIONAL_NEEDS: Readonly<Record<string, Area>> = {
  los_santos: 'security',
  sandy_shores: 'infrastructure',
  paleto_bay: 'health',
};

export interface InterestHolder {
  citizen_id: string;
  office_code: string;
  office_kind: InterestOfficeKind;
  region_code: string | null;
  party: PartyPrefs;
}

/** Ambição-base da pessoa: [300, 800], determinística pela semente do mundo e pelo cidadão. */
export function baseAmbition(worldSeed: string, citizenId: string): number {
  const h = createHash('md5').update(`${worldSeed}:ambition:${citizenId}`).digest('hex');
  return 300 + (parseInt(h.slice(0, 8), 16) % 501);
}

/**
 * Interesses derivados do partido, do cargo e da base regional. Um setor por linha; quando duas
 * fontes falam do mesmo setor, vale a de maior peso (empate: a que veio antes na ordem abaixo).
 *   1. secretário: a área da pasta (+1, 900);
 *   2. áreas preferidas do partido (+1, 600);
 *   3. imposto pelo tax_pref ≠ 0 (sentido tax_pref, 500);
 *   4. deputado e prefeito: a necessidade da região (+1, 400);
 *   5. spend_pref ≠ 0: as áreas que sobraram (sentido spend_pref, 200).
 * A ambição da linha é a da pessoa; a pauta da pasta e a da região ganham +100 (até 1000).
 */
export function deriveInterests(h: InterestHolder, worldSeed: string): InterestRow[] {
  const ambition = baseAmbition(worldSeed, h.citizen_id);
  const region = h.office_kind === 'deputy' || h.office_kind === 'mayor' ? h.region_code : null;
  const out = new Map<InterestSector, InterestRow>();
  const put = (sector: InterestSector, stance: 1 | -1, weight: number, bonus = 0) => {
    const cur = out.get(sector);
    if (cur && cur.weight >= weight) return;
    out.set(sector, { sector, stance, weight, ambition: Math.min(1000, ambition + bonus), region_code: region });
  };
  if (h.office_kind === 'secretary') {
    const area = h.office_code.split('.').pop() as Area;
    if ((AREAS as readonly string[]).includes(area)) put(area, 1, INTEREST_WEIGHTS.own_area, 100);
  }
  for (const a of h.party.preferred_areas) put(a, 1, INTEREST_WEIGHTS.party_area);
  if (h.party.tax_pref !== 0) put('taxes', h.party.tax_pref > 0 ? 1 : -1, INTEREST_WEIGHTS.party_tax);
  const need = region ? REGIONAL_NEEDS[region] : undefined;
  if (need) put(need, 1, INTEREST_WEIGHTS.regional_need, 100);
  if (h.party.spend_pref !== 0) {
    for (const a of AREAS) if (!out.has(a)) put(a, h.party.spend_pref > 0 ? 1 : -1, INTEREST_WEIGHTS.party_spend);
  }
  return INTEREST_SECTORS.flatMap((s) => (out.has(s) ? [out.get(s)!] : []));
}

const sign = (v: bigint) => (v > 0n ? 1 : v < 0n ? -1 : 0);

/** Direção do setor entre dois estados fiscais: −1, 0 ou 1 (sem arredondamento). */
export function sectorDirection(sector: InterestSector, before: FiscalState, after: FiscalState): number {
  if (sector === 'taxes') {
    return sign(BigInt(after.income_tax_bps + after.consumption_tax_bps) - BigInt(before.income_tax_bps + before.consumption_tax_bps));
  }
  return sign(
    BigInt(after.spending_weekly_cents) * BigInt(after.shares_bps[sector]) - BigInt(before.spending_weekly_cents) * BigInt(before.shares_bps[sector]),
  );
}

/**
 * I ∈ [−1000, 1000] entre dois estados fiscais: Σ peso × sentido × direção × 1000 / Σ peso, truncada.
 * Sem interesses, 0. O voto usa `after = applyEffects(antes, efeitos do projeto)`.
 */
export function interestTermStates(before: FiscalState, after: FiscalState, interests: readonly Interest[]): number {
  let num = 0n;
  let den = 0n;
  for (const i of interests) {
    num += BigInt(i.weight) * BigInt(i.stance) * BigInt(sectorDirection(i.sector, before, after)) * 1000n;
    den += BigInt(i.weight);
  }
  return den === 0n ? 0 : tdiv(num, den) + 0;
}

/** Os interesses de um cidadão (ordem fixa por setor). */
export async function interestsOf(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<InterestRow[]> {
  const { rows } = await client.query<InterestRow>(
    `SELECT sector, stance, weight, ambition, region_code FROM npc_interests WHERE citizen_id = $1
      ORDER BY array_position(ARRAY['security', 'health', 'education', 'infrastructure', 'taxes'], sector)`,
    [citizenId],
  );
  return rows;
}

/**
 * Semeia, uma vez por pessoa, os interesses de quem ocupa um cargo político NPC (mandato `active`
 * ou `pending`) e ainda não tem nenhum. Idempotente: quem já tem linhas não muda (o seed não
 * reescreve uma pessoa). Devolve quantas pessoas ganharam interesses.
 */
export async function ensureNpcInterests(client: Pick<PoolClient, 'query'>, worldSeed: string, onlyCitizen?: string): Promise<number> {
  const { rows } = await client.query<{
    citizen_id: string;
    office_code: string;
    office_kind: InterestOfficeKind;
    region_code: string | null;
    code: string;
    tax_pref: number;
    spend_pref: number;
    preferred_areas: Area[];
  }>(
    `SELECT DISTINCT ON (m.holder_citizen_id) m.holder_citizen_id AS citizen_id, m.office_code, o.kind AS office_kind, o.region_code,
            p.code, p.tax_pref, p.spend_pref, p.preferred_areas
       FROM mandates m
       JOIN offices o ON o.code = m.office_code
       JOIN parties p ON p.code = m.party_code
       JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.status IN ('active', 'pending') AND o.kind = ANY($1::text[]) AND c.kind = 'npc'
        AND ($2::uuid IS NULL OR m.holder_citizen_id = $2::uuid)
        AND NOT EXISTS (SELECT 1 FROM npc_interests i WHERE i.citizen_id = m.holder_citizen_id)
      ORDER BY m.holder_citizen_id, m.started_virtual DESC NULLS LAST, m.office_code`,
    [INTEREST_OFFICE_KINDS, onlyCitizen ?? null],
  );
  for (const r of rows) {
    const derived = deriveInterests(
      {
        citizen_id: r.citizen_id,
        office_code: r.office_code,
        office_kind: r.office_kind,
        region_code: r.region_code,
        party: { code: r.code, tax_pref: r.tax_pref, spend_pref: r.spend_pref, preferred_areas: r.preferred_areas },
      },
      worldSeed,
    );
    for (const i of derived) {
      await client.query(
        `INSERT INTO npc_interests (citizen_id, sector, stance, weight, ambition, region_code, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (citizen_id, sector) DO NOTHING`,
        [r.citizen_id, i.sector, i.stance, i.weight, i.ambition, i.region_code, `seed:gov:interests:${r.office_code}`],
      );
    }
  }
  return rows.length;
}

/** A mesma conta em SQL (lw_gov_interest_term, 0053), para a conferência do GOV-07. */
export async function sqlInterestTerm(
  client: Pick<PoolClient, 'query'>,
  effects: readonly unknown[],
  base: FiscalState,
  interests: readonly Interest[],
): Promise<number> {
  const { rows } = await client.query<{ i: number }>(`SELECT lw_gov_interest_term($1::jsonb, $2, $3, $4, $5::jsonb, $6::jsonb) AS i`, [
    JSON.stringify(effects),
    base.income_tax_bps,
    base.consumption_tax_bps,
    base.spending_weekly_cents,
    JSON.stringify(base.shares_bps),
    JSON.stringify(interests.map((i) => ({ sector: i.sector, stance: i.stance, weight: i.weight }))),
  ]);
  return rows[0]!.i;
}
