import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from '../../db.js';
import type { RelConfig } from '../relations/config.js';
import { knownReputation, type ReputationBand } from '../relations/reputation.js';
import { interestsOf, interestTermStates, type Interest } from './interests.js';
import { affinityByBand, DEFAULT_LAW_SEEDS, policyDir, policyEffectSchema, policySpec, seedValues, type PolicyEffect } from './lawCatalog.js';
import { policyCurrents, policySnapshot, valuesOf, type PolicySnapshot } from './policy.js';
import { weekOf } from '../economy/weeks.js';
import { applyBps, clamp, opinionFiscalMilli, tdiv, type FiscalSnapshot } from './math.js';
import {
  AREAS,
  POLL_BANDS,
  SEED_CONSUMPTION_TAX_BPS,
  SEED_INCOME_TAX_BPS,
  SEED_SHARES_BPS,
  type Area,
  type GovOptions,
  type PollBand,
  type VoteWeights,
} from './options.js';

/**
 * A função S do voto e do aceite do lobby (ADR 0011 §4.3), toda em inteiros (milésimos). Divisão
 * trunca em direção a zero (`tdiv`, igual ao `/` inteiro do Postgres). A mesma conta existe em SQL
 * (lw_gov_vote_score, lw_gov_vote_of, lw_gov_epsilon, lw_gov_party_term, migração 0036; o termo I dos
 * interesses, lw_gov_interest_term e a S com 8 argumentos, migração 0053), e a sessão confere as duas
 * a cada voto (GOV-07).
 *
 *   S(d, b, t) = B + A + ε
 *   B = trunc(w_party·P/1000) + trunc(w_gov·R·g/1000) + trunc(w_base·O/1000) + trunc(w_interest·I/1000)
 *   A = Σ sinal(posição) × (w_deal + contrapartida), sobre os acordos válidos em t
 *   voto = yes se S ≥ θ; no se S ≤ −θ; abstain no meio
 *
 * A IA nunca entra: ela só classifica a fala e explica com faixas (explainBands).
 */

// ---------------------------------------------------------------------------------------------
// Efeitos de um projeto (§4.1)
// ---------------------------------------------------------------------------------------------

const sharesSchema = z
  .object({ security: z.number().int().min(0), health: z.number().int().min(0), education: z.number().int().min(0), infrastructure: z.number().int().min(0) })
  .strict()
  .refine((s) => AREAS.reduce((t, a) => t + s[a], 0) === 10_000, 'fatias somam 10.000 bps');

export const billEffectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('set_tax_rate'), tax: z.enum(['income', 'consumption']), rate_bps: z.number().int().min(0).max(10_000) }).strict(),
  z
    .object({
      kind: z.literal('set_spending_total'),
      weekly_cents: z
        .number()
        .int()
        .min(0)
        .max(1_000_000_000_000)
        .refine((v) => v % 100 === 0, 'múltiplo de 100'),
    })
    .strict(),
  z.object({ kind: z.literal('set_budget_shares'), shares_bps: sharesSchema }).strict(),
  // Leva 1 do ADR 0014: um parâmetro do catálogo (lawCatalog.ts). A faixa é conferida na proposta.
  policyEffectSchema,
]);
export type BillEffect = z.infer<typeof billEffectSchema>;
export const billEffectsSchema = z.array(billEffectSchema).min(1).max(3);

/** Estado fiscal completo (uma linha de fiscal_params, sem id nem causa). */
export interface FiscalState {
  income_tax_bps: number;
  consumption_tax_bps: number;
  spending_weekly_cents: number;
  shares_bps: Record<Area, number>;
}

/** Aplica os efeitos na ordem do array (§6.2). */
export function applyEffects(base: FiscalState, effects: readonly BillEffect[]): FiscalState {
  const out: FiscalState = { ...base, shares_bps: { ...base.shares_bps } };
  for (const e of effects) {
    if (e.kind === 'set_tax_rate') {
      if (e.tax === 'income') out.income_tax_bps = e.rate_bps;
      else out.consumption_tax_bps = e.rate_bps;
    } else if (e.kind === 'set_spending_total') out.spending_weekly_cents = e.weekly_cents;
    else if (e.kind === 'set_budget_shares') out.shares_bps = { ...e.shares_bps };
    // set_policy_param não mexe no estado fiscal: vira linha de policy_params na vigência.
  }
  return out;
}

/** Só os efeitos de política (ADR 0014 Leva 1). */
export function policyEffectsOf(effects: readonly BillEffect[]): PolicyEffect[] {
  return effects.filter((e): e is PolicyEffect => e.kind === 'set_policy_param');
}

export const hasFiscalEffect = (effects: readonly BillEffect[]) => effects.some((e) => e.kind !== 'set_policy_param');

/**
 * Valor vigente de cada efeito de política, alinhado com `effects` (null nos fiscais). É o `cur`
 * do P (§4.4). Sem a leitura (quem só estima a linha do partido), vale o seed padrão do catálogo.
 */
export type PolicyCurrents = ReadonlyArray<number | null>;

function policyCurOf(e: PolicyEffect, cur: number | null | undefined): number {
  if (cur !== null && cur !== undefined) return cur;
  const s = policySpec(e.param);
  if (!s) throw new Error(`leis: parâmetro fora do catálogo (${e.param})`);
  return s.seedValue(DEFAULT_LAW_SEEDS);
}

/** Valores do seed do catálogo (ADR 0014 §4.2): os da configuração, ou os padrões sem a Leva 1 ligada. */
export function lawSeedsOf(o: Pick<GovOptions, 'laws'>): Record<string, number> {
  return o.laws?.seeds ?? seedValues(DEFAULT_LAW_SEEDS);
}

/**
 * Valores de uma região depois da lei (§4.4, O): o efeito com o escopo da região troca o valor; o
 * estadual só troca onde a região não tem linha própria (a regional vence a estadual na leitura).
 */
export function policyValuesAfter(snap: PolicySnapshot, effects: readonly BillEffect[], region: string): Record<string, number> {
  const out = valuesOf(snap);
  for (const e of policyEffectsOf(effects)) {
    if (e.scope === region || (e.scope === 'state' && snap[e.param]?.scope !== region)) out[e.param] = e.value;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Termos puros
// ---------------------------------------------------------------------------------------------

export interface PartyPrefs {
  code: string;
  tax_pref: number;
  spend_pref: number;
  preferred_areas: Area[];
}

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

/**
 * P ∈ [−1000, 1000] (§4.3): média truncada dos efeitos vistos pelo partido. Efeito de política
 * (ADR 0014 §4.4): posição do partido no catálogo × sinal(novo − vigente) × 1000, com o vigente de
 * `cur` (alinhado com os efeitos).
 */
export function partyTerm(effects: readonly BillEffect[], base: FiscalState, party: PartyPrefs, cur?: PolicyCurrents): number {
  let total = 0;
  for (const [i, e] of effects.entries()) {
    if (e.kind === 'set_tax_rate') {
      const cur = e.tax === 'income' ? base.income_tax_bps : base.consumption_tax_bps;
      total += party.tax_pref * sign(e.rate_bps - cur) * 1000;
    } else if (e.kind === 'set_spending_total') {
      total += party.spend_pref * sign(e.weekly_cents - base.spending_weekly_cents) * 1000;
    } else if (e.kind === 'set_policy_param') {
      total += policyDir(party.code, e.param) * sign(e.value - policyCurOf(e, cur?.[i])) * 1000;
    } else {
      let acc = 0;
      for (const a of party.preferred_areas) acc += sign(e.shares_bps[a] - base.shares_bps[a]) * 1000;
      total += tdiv(acc, party.preferred_areas.length);
    }
  }
  return tdiv(total, effects.length) + 0;
}

/** R ∈ [−1000, 1000]: a faixa da reputação conhecida (ADR 0010 §7.2) do governador para o deputado. */
export const RELATION_TERM: Record<ReputationBand, number> = { hated: -1000, bad: -500, neutral: 0, good: 500, admired: 1000 };

/** ε ∈ [−eps, eps]: desempate determinístico pelo md5 da semente, do deputado e do projeto. */
export function epsilonOf(seed: string, deputyKey: string, billNumber: number, eps: number): number {
  const h = createHash('md5').update(`${seed}:${deputyKey}:${billNumber}`).digest('hex');
  return (parseInt(h.slice(0, 8), 16) % (2 * eps + 1)) - eps;
}

export type VotePosition = 'yes' | 'no' | 'abstain';
export const positionSign = (p: VotePosition) => (p === 'yes' ? 1 : p === 'no' ? -1 : 0);

/** Valor de um acordo de voto: sinal(posição) × (w_deal + contrapartida). */
export function dealValue(position: VotePosition, withOffer: boolean, w: VoteWeights, offerAppoint: number): number {
  return positionSign(position) * (w.deal + (withOffer ? offerAppoint : 0));
}

export interface VoteTermsPure {
  P: number;
  R: number;
  g: number;
  O: number;
  /** Interesses do deputado (emenda 3): [−1000, 1000]; 0 sem interesses. */
  I: number;
  A: number;
  eps: number;
}

/** B (base) do §4.3, com o termo I da emenda 3 (ausente = 0). */
export function baseScore(t: Pick<VoteTermsPure, 'P' | 'R' | 'g' | 'O'> & { I?: number }, w: VoteWeights): number {
  return tdiv(w.party * t.P, 1000) + tdiv(w.gov * t.R * t.g, 1000) + tdiv(w.base * t.O, 1000) + tdiv(w.interest * (t.I ?? 0), 1000) + 0;
}

/** I(d, b) do deputado: os efeitos do projeto contra o estado fiscal de referência (emenda 3). */
export function interestTerm(effects: readonly BillEffect[], base: FiscalState, interests: readonly Interest[]): number {
  return interestTermStates(base, applyEffects(base, effects), interests);
}

export function voteScore(t: VoteTermsPure, w: VoteWeights): number {
  return baseScore(t, w) + t.A + t.eps;
}

export function voteOf(score: number, theta: number): VotePosition {
  return score >= theta ? 'yes' : score <= -theta ? 'no' : 'abstain';
}

/**
 * Faixas para a IA explicar um voto (§4.3): só o voto e categorias, nunca os números de inputs.
 */
export function explainBands(inputs: { P: number; R: number; O: number; A: number; I?: number }): {
  party: 'a favor' | 'contra' | 'neutro';
  relation: ReputationBand;
  base: 'a favor' | 'contra' | 'neutra';
  interest: 'a favor' | 'contra' | 'neutro';
  deal: 'sim' | 'não';
} {
  const rel = (Object.entries(RELATION_TERM).find(([, v]) => v === inputs.R)?.[0] ?? 'neutral') as ReputationBand;
  return {
    party: inputs.P > 0 ? 'a favor' : inputs.P < 0 ? 'contra' : 'neutro',
    relation: rel,
    base: inputs.O > 0 ? 'a favor' : inputs.O < 0 ? 'contra' : 'neutra',
    interest: (inputs.I ?? 0) > 0 ? 'a favor' : (inputs.I ?? 0) < 0 ? 'contra' : 'neutro',
    deal: inputs.A !== 0 ? 'sim' : 'não',
  };
}

// ---------------------------------------------------------------------------------------------
// Leituras do mundo
// ---------------------------------------------------------------------------------------------

export interface FiscalRowFull extends FiscalState {
  id: number;
  valid_from_week: string;
  caused_by: string;
}

/** A linha de maior id de fiscal_params (a referência das variações; uma lei nova copia dela). */
export async function latestFiscal(client: Pick<PoolClient, 'query'>): Promise<FiscalRowFull> {
  const { rows } = await client.query<FiscalRowFull & { id: string; spending_weekly_cents: string }>(
    `SELECT id, valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by
       FROM fiscal_params ORDER BY id DESC LIMIT 1`,
  );
  const r = rows[0];
  if (!r) throw new Error('governo: fiscal_params vazio (o seed do governo não rodou)');
  return { ...r, id: Number(r.id), spending_weekly_cents: Number(r.spending_weekly_cents) };
}

export async function partyPrefs(client: Pick<PoolClient, 'query'>, code: string): Promise<PartyPrefs> {
  const { rows } = await client.query<PartyPrefs>('SELECT code, tax_pref, spend_pref, preferred_areas FROM parties WHERE code = $1', [code]);
  if (!rows[0]) throw new Error(`partido desconhecido: ${code}`);
  return rows[0];
}

export interface GovernorNow {
  mandate_id: string;
  citizen_id: string | null;
  party_code: string;
  kind: 'player' | 'npc' | null;
}

/** O governador em exercício (mandato active de state.governor), com o tipo do titular. */
export async function governorNow(client: Pick<PoolClient, 'query'>): Promise<GovernorNow | null> {
  const { rows } = await client.query<GovernorNow>(
    `SELECT m.id AS mandate_id, m.holder_citizen_id AS citizen_id, m.party_code, c.kind
       FROM mandates m LEFT JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code = 'state.governor' AND m.status = 'active'`,
  );
  return rows[0] ?? null;
}

/** g(b, t): a última posição pública do governador até t (0 se nenhuma). */
export async function governorPositionAt(client: Pick<PoolClient, 'query'>, billId: string, t: Date): Promise<number> {
  const { rows } = await client.query<{ position: number }>(
    `SELECT position FROM bill_positions WHERE bill_id = $1 AND virtual_time <= $2 ORDER BY virtual_time DESC, seq DESC LIMIT 1`,
    [billId, t],
  );
  return rows[0]?.position ?? 0;
}

/** Referência da opinião (§7): alíquotas, gasto por área e população do seed. */
export async function seedOpinionSnapshot(client: Pick<PoolClient, 'query'>): Promise<FiscalSnapshot> {
  const { rows } = await client.query<{ detail: { pop_seed: number; spending_seed_cents: number } }>(
    `SELECT detail FROM elections WHERE code = 'seed_election'`,
  );
  const d = rows[0]?.detail;
  if (!d) throw new Error('governo: eleição do seed não encontrada');
  return {
    income_tax_bps: SEED_INCOME_TAX_BPS,
    consumption_tax_bps: SEED_CONSUMPTION_TAX_BPS,
    spend: Object.fromEntries(AREAS.map((a) => [a, applyBps(d.spending_seed_cents, SEED_SHARES_BPS[a])])) as FiscalSnapshot['spend'],
    population: d.pop_seed,
  };
}

function snapshotOf(f: FiscalState, population: number): FiscalSnapshot {
  return {
    income_tax_bps: f.income_tax_bps,
    consumption_tax_bps: f.consumption_tax_bps,
    spend: Object.fromEntries(AREAS.map((a) => [a, applyBps(f.spending_weekly_cents, f.shares_bps[a])])) as FiscalSnapshot['spend'],
    population,
  };
}

/** Tamanho das células por faixa de renda (só as faixas da pesquisa) nas regiões dadas. */
export async function bandSizes(client: Pick<PoolClient, 'query'>, regions: readonly string[]): Promise<Record<PollBand, number>> {
  const { rows } = await client.query<{ income_band: PollBand; n: string }>(
    `SELECT income_band, sum(size) AS n FROM population_cohorts
      WHERE region_code = ANY($1::text[]) AND size > 0 AND income_band = ANY($2::text[]) GROUP BY 1`,
    [regions, POLL_BANDS],
  );
  const out = { low: 0, mid: 0, high: 0 } as Record<PollBand, number>;
  for (const r of rows) out[r.income_band] = Number(r.n);
  return out;
}

/**
 * O ∈ [−1000, 1000], base eleitoral (§4.3): a variação do termo fiscal da opinião (milipontos) se o
 * projeto entrar em vigor, ponderada pelo tamanho das células (Σ size × Δfiscal / Σ size,
 * truncada), ÷ 10, limitada a ±1000. Pura: recebe as células, a população e as referências.
 */
export function baseTermOf(
  sizes: Record<PollBand, number>,
  base: FiscalState,
  effects: readonly BillEffect[],
  population: number,
  seed: FiscalSnapshot,
  aff?: AffinityShift,
): { O: number; delta: Record<PollBand, number> } {
  return baseTermOfRegions([{ sizes, ...(aff ? { aff } : {}) }], base, effects, population, seed);
}

/** Afinidade (milipontos, com o teto) de cada faixa antes e depois da lei, numa região (§4.5). */
export interface AffinityShift {
  now: Record<PollBand, number>;
  after: Record<PollBand, number>;
}

/**
 * O sobre várias regiões: Σ size × (Δfiscal + Δafinidade) / Σ size, ÷ 10, limitado a ±1000. A
 * afinidade muda por região (parâmetro regional); o fiscal é o mesmo em todas. `delta` devolve o
 * Δfiscal + Δafinidade da primeira região (o O de um deputado tem uma só).
 */
export function baseTermOfRegions(
  regions: ReadonlyArray<{ sizes: Record<PollBand, number>; aff?: AffinityShift }>,
  base: FiscalState,
  effects: readonly BillEffect[],
  population: number,
  seed: FiscalSnapshot,
): { O: number; delta: Record<PollBand, number> } {
  const now = snapshotOf(base, population);
  const after = snapshotOf(applyEffects(base, effects), population);
  const fiscal = {} as Record<PollBand, number>;
  for (const b of POLL_BANDS) fiscal[b] = opinionFiscalMilli(b, after, seed).fiscal - opinionFiscalMilli(b, now, seed).fiscal;
  let num = 0n;
  let den = 0n;
  let first: Record<PollBand, number> | null = null;
  for (const r of regions) {
    const delta = {} as Record<PollBand, number>;
    for (const b of POLL_BANDS) {
      delta[b] = fiscal[b] + (r.aff ? r.aff.after[b] - r.aff.now[b] : 0);
      num += BigInt(r.sizes[b]) * BigInt(delta[b]);
      den += BigInt(r.sizes[b]);
    }
    first ??= delta;
  }
  const delta = first ?? fiscal;
  if (den === 0n) return { O: 0, delta };
  return { O: clamp(tdiv(tdiv(num, den), 10), -1000, 1000) + 0, delta };
}

export async function populationNow(client: Pick<PoolClient, 'query'>): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT ((SELECT coalesce(sum(size), 0) FROM population_cohorts)
           + (SELECT count(*) FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing')))::int AS n`,
  );
  return rows[0]!.n;
}

/**
 * O lido do mundo: células atuais das regiões, população atual e a referência do seed. Com efeito de
 * política (ADR 0014 §4.4), cada região entra com a variação da afinidade dela, pelos valores
 * vigentes em `at`.
 */
export async function baseTerm(
  client: Pick<PoolClient, 'query'>,
  regions: readonly string[],
  base: FiscalState,
  effects: readonly BillEffect[],
  laws?: { at: Date; seeds: Readonly<Record<string, number>> },
): Promise<number> {
  const population = await populationNow(client);
  const seed = await seedOpinionSnapshot(client);
  if (policyEffectsOf(effects).length === 0 || !laws) return baseTermOf(await bandSizes(client, regions), base, effects, population, seed).O;
  const cells: Array<{ sizes: Record<PollBand, number>; aff: AffinityShift }> = [];
  for (const r of regions) cells.push({ sizes: await bandSizes(client, [r]), aff: await affinityShift(client, r, effects, laws.at, laws.seeds) });
  return baseTermOfRegions(cells, base, effects, population, seed).O;
}

/** A afinidade de cada faixa da região antes e depois dos efeitos de política (§4.5). */
export async function affinityShift(
  client: Pick<PoolClient, 'query'>,
  region: string,
  effects: readonly BillEffect[],
  at: Date,
  seeds: Readonly<Record<string, number>>,
): Promise<AffinityShift> {
  const snap = await policySnapshot(client, weekOf(at).period, region, seeds);
  return { now: affinityByBand(valuesOf(snap), seeds), after: affinityByBand(policyValuesAfter(snap, effects, region), seeds) };
}

// ---------------------------------------------------------------------------------------------
// Acordos (§4.3): compromissos `vote` do deputado, com a contrapartida do credor
// ---------------------------------------------------------------------------------------------

export interface DealRow {
  commitment_id: string;
  position: VotePosition;
  counterpart_id: string | null;
  counterpart_status: string | null;
}

/**
 * Acordos de voto do deputado neste projeto, abertos e criados até t. Um acordo conta enquanto o
 * `vote` está aberto E a contrapartida, se houver, está `open` ou `kept`. Se a contrapartida já
 * não vale, o acordo não conta (e o `vote` vira `cancelled`, no verificador do ADR 0010).
 */
export async function dealsAt(client: Pick<PoolClient, 'query'>, deputyId: string, billNumber: number, t: Date): Promise<DealRow[]> {
  const { rows } = await client.query<DealRow>(
    `SELECT c.id AS commitment_id, c.object->>'position' AS position, c.object->>'counterpart' AS counterpart_id, k.status AS counterpart_status
       FROM commitments c LEFT JOIN commitments k ON k.id::text = c.object->>'counterpart'
      WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND c.object->>'bill_ref' = $2
        AND c.debtor_ref = 'citizen:' || $1 AND c.created_virtual <= $3
      ORDER BY c.created_virtual, c.id`,
    [deputyId, String(billNumber), t],
  );
  return rows;
}

export function dealsSum(
  deals: readonly DealRow[],
  w: VoteWeights,
  offerAppoint: number,
): { A: number; counted: string[]; void: string[] } {
  let A = 0;
  const counted: string[] = [];
  const voided: string[] = [];
  for (const d of deals) {
    if (d.counterpart_id && d.counterpart_status !== 'open' && d.counterpart_status !== 'kept') {
      voided.push(d.commitment_id);
      continue;
    }
    A += dealValue(d.position, d.counterpart_id !== null, w, offerAppoint);
    counted.push(d.commitment_id);
  }
  return { A, counted, void: voided };
}

// ---------------------------------------------------------------------------------------------
// Termos completos de um deputado num projeto
// ---------------------------------------------------------------------------------------------

export interface BillForVote {
  id: string;
  number: number;
  effects: BillEffect[];
}

export interface DeputyForVote {
  mandate_id: string;
  citizen_id: string;
  office_code: string;
  party_code: string;
  region_code: string;
}

export interface VoteInputs extends VoteTermsPure {
  B: number;
  S: number;
  vote: VotePosition;
  rel_band: ReputationBand;
  deals_counted: string[];
  deals_void: string[];
  weights: VoteWeights & { offer_appoint: number };
  reference_fiscal_id: number;
  /**
   * Só com efeito de política (ADR 0014 §4.4): o `p_policy` da conta de P em SQL (posição do
   * partido e vigente, alinhado com os efeitos) e a afinidade da região antes e depois.
   */
  policy?: { p_policy: Array<{ dir: number; cur: number } | null>; affinity: AffinityShift };
}

/**
 * Termos do voto do deputado `d` no projeto `b` no instante `t`. `extra` acrescenta em A um acordo
 * proposto (o aceite do lobby calcula a MESMA conta com o acordo já incluído).
 */
export async function voteTerms(
  client: PoolClient,
  relCfg: RelConfig,
  o: GovOptions,
  d: DeputyForVote,
  b: BillForVote,
  t: Date,
  extra?: { position: VotePosition; withOffer: boolean },
): Promise<VoteInputs> {
  const ref = await latestFiscal(client);
  const party = await partyPrefs(client, d.party_code);
  const seeds = lawSeedsOf(o);
  const withPolicy = policyEffectsOf(b.effects).length > 0;
  const cur = withPolicy ? await policyCurrents(client, b.effects, t, seeds) : undefined;
  const P = partyTerm(b.effects, ref, party, cur);
  const gov = await governorNow(client);
  const band: ReputationBand = gov?.citizen_id && gov.citizen_id !== d.citizen_id ? await knownReputation(client, relCfg, d.citizen_id, gov.citizen_id, t) : 'neutral';
  const R = RELATION_TERM[band];
  const g = await governorPositionAt(client, b.id, t);
  const aff = withPolicy ? await affinityShift(client, d.region_code, b.effects, t, seeds) : undefined;
  const O = aff
    ? baseTermOf(await bandSizes(client, [d.region_code]), ref, b.effects, await populationNow(client), await seedOpinionSnapshot(client), aff).O
    : await baseTerm(client, [d.region_code], ref, b.effects);
  // Interesses (emenda 3): só lidos aqui; quem grava é o seed, a posse, a sucessão e a sessão (R4).
  const I = interestTerm(b.effects, ref, await interestsOf(client, d.citizen_id));
  const deals = dealsSum(await dealsAt(client, d.citizen_id, b.number, t), o.voteWeights, o.offerAppoint);
  const A = deals.A + (extra ? dealValue(extra.position, extra.withOffer, o.voteWeights, o.offerAppoint) : 0);
  const eps = epsilonOf(o.worldSeed, d.office_code, b.number, o.voteWeights.epsilon);
  const B = baseScore({ P, R, g, O, I }, o.voteWeights);
  const S = B + A + eps;
  return {
    P,
    R,
    g,
    O,
    I,
    A,
    eps,
    B,
    S,
    vote: voteOf(S, o.voteWeights.theta),
    rel_band: band,
    deals_counted: deals.counted,
    deals_void: deals.void,
    weights: { ...o.voteWeights, offer_appoint: o.offerAppoint },
    reference_fiscal_id: ref.id,
    ...(withPolicy && aff ? { policy: { p_policy: policyArg(b.effects, party.code, cur), affinity: aff } } : {}),
  };
}

/** O `p_policy` da 0065: {dir, cur} em cada efeito de política, null nos fiscais. */
export function policyArg(effects: readonly BillEffect[], partyCode: string, cur?: PolicyCurrents): Array<{ dir: number; cur: number } | null> {
  return effects.map((e, i) => (e.kind === 'set_policy_param' ? { dir: policyDir(partyCode, e.param), cur: policyCurOf(e, cur?.[i]) } : null));
}

/** A mesma conta em SQL (migrações 0036 e 0053): S, voto e ε. A sessão confere com o TypeScript. */
export async function sqlVote(
  client: Pick<PoolClient, 'query'>,
  i: Pick<VoteInputs, 'P' | 'R' | 'g' | 'O' | 'I' | 'A'>,
  o: GovOptions,
  deputyKey: string,
  billNumber: number,
): Promise<{ S: number; vote: VotePosition; eps: number }> {
  const { rows } = await client.query<{ s: number; vote: VotePosition; eps: number }>(
    `WITH e AS (SELECT lw_gov_epsilon($6, $7, $8, $9) AS eps)
     SELECT lw_gov_vote_score($1, $2, $3, $4, $12, $5, e.eps, $10::jsonb) AS s,
            lw_gov_vote_of(lw_gov_vote_score($1, $2, $3, $4, $12, $5, e.eps, $10::jsonb), $11) AS vote, e.eps
       FROM e`,
    [i.P, i.R, i.g, i.O, i.A, o.worldSeed, deputyKey, billNumber, o.voteWeights.epsilon, JSON.stringify(o.voteWeights), o.voteWeights.theta, i.I],
  );
  return { S: rows[0]!.s, vote: rows[0]!.vote, eps: rows[0]!.eps };
}

/** P em SQL (migração 0065: lw_gov_party_term com p_policy). */
export async function sqlPartyTerm(
  client: Pick<PoolClient, 'query'>,
  effects: readonly BillEffect[],
  base: FiscalState,
  party: PartyPrefs,
  cur?: PolicyCurrents,
): Promise<number> {
  const { rows } = await client.query<{ p: number }>(`SELECT lw_gov_party_term($1::jsonb, $2, $3, $4, $5::jsonb, $6, $7, $8::text[], $9::jsonb) AS p`, [
    JSON.stringify(effects),
    base.income_tax_bps,
    base.consumption_tax_bps,
    base.spending_weekly_cents,
    JSON.stringify(base.shares_bps),
    party.tax_pref,
    party.spend_pref,
    party.preferred_areas,
    JSON.stringify(policyArg(effects, party.code, cur)),
  ]);
  return rows[0]!.p;
}
