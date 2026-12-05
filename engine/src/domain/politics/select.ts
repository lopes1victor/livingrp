// Quem age (ADR 0015 §4): o universo dos titulares NPC de cargo, a participação de cada um no fato
// (D e G do §4.2), o corte por participação mínima, cooldown e custódia, e a ordem determinística.
import type { PoolClient } from '../../db.js';
import type { DirectorChooser } from '../agent/plan/chooser.js';
import type { ImmersionMetricsSink } from '../agent/reply/ImmersionGuard.js';
import type { AggressionConfig } from '../aggression/config.js';
import type { AgrTaskPort } from '../aggression/jobs.js';
import { AREAS, type Area, type GovOptions } from '../government/options.js';
import { interestsOf, interestTermStates, type Interest } from '../government/interests.js';
import {
  applyEffects,
  billEffectsSchema,
  governorNow,
  governorPositionAt,
  latestFiscal,
  partyTerm,
  RELATION_TERM,
  type BillEffect,
  type FiscalState,
  type GovernorNow,
  type PartyPrefs,
} from '../government/vote.js';
import type { RelConfig } from '../relations/config.js';
import { knownReputation, type ReputationBand } from '../relations/reputation.js';
import { hash32 } from '../population/random.js';
import { DIR_FORMULA, type DirectorConfig } from './config.js';
import { billDesire, stakeOf } from './rules.js';
import type { DirOption } from './options.js';
import type { TriggerKind } from './triggers.js';

type Q = Pick<PoolClient, 'query'>;

const HOUR = 3_600_000;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export interface DirectorDeps {
  cfg: DirectorConfig;
  gov: GovOptions;
  rel: RelConfig;
  /**
   * Só para testes: troca o desempate do escolhedor por regras (a população sorteada muda o hash
   * dos ids a cada banco novo). Em produção fica vazio e vale `chooseByRules`.
   */
  choose?: (options: readonly DirOption[]) => DirOption | null;
  /**
   * DIR-03 (§7): o escolhedor com LLM, montado pela raiz (plan/factory.ts) só com LW_DIR_USE_LLM e o
   * orçamento. Sem ele, a regra escolhe. Só a interface: este módulo nunca alcança o SDK.
   */
  llm?: DirectorChooser;
  /** Conta as rejeições do texto do LLM (immersion_guard_rejections_total{surface="director"}). */
  metrics?: ImmersionMetricsSink;
  /**
   * DIR-05 (§6.3): a configuração da agressão (o atentado exige LW_AGR_ENABLED e `confront`, e usa a
   * carência do alvo) e o motor de tarefas (as pernas do executor e o cancelamento delas). O worker
   * preenche com os dele.
   */
  agr?: AggressionConfig;
  tasks?: Pick<AgrTaskPort, 'insertPlan' | 'signal'>;
  /** Relógio real (testes); padrão: agora. */
  realNow?: () => Date;
}

export interface TriggerRow {
  seq: number;
  source_key: string;
  kind: TriggerKind;
  bill_id: string | null;
  detail: Record<string, unknown>;
  virtual_time: Date;
  caused_by: string;
}

export const TRIGGER_COLUMNS = `seq::int AS seq, source_key, kind, bill_id, detail, virtual_time, caused_by`;

export interface Holder {
  citizen_id: string;
  mandate_id: string;
  office_code: string;
  office_kind: 'deputy' | 'secretary' | 'vice_governor' | 'mayor';
  region_code: string | null;
  party: PartyPrefs;
  name: string;
  sex: 'f' | 'm' | null;
  phone: string | null;
}

/**
 * Universo (§4.1): titulares de mandato `active` de deputado, secretário, vice e prefeito, NPC
 * individualizado e vivo. O governador nunca é ator (o cargo dele não está na lista).
 */
export async function politicalHolders(client: Q, onlyCitizen?: string): Promise<Holder[]> {
  const { rows } = await client.query<Omit<Holder, 'party'> & { code: string; tax_pref: number; spend_pref: number; preferred_areas: Area[] }>(
    `SELECT DISTINCT ON (m.holder_citizen_id)
            m.holder_citizen_id AS citizen_id, m.id AS mandate_id, m.office_code, o.kind AS office_kind, o.region_code,
            p.code, p.tax_pref, p.spend_pref, p.preferred_areas,
            btrim(c.first_name || ' ' || c.last_name) AS name, c.sex, c.phone_number AS phone
       FROM mandates m
       JOIN offices o ON o.code = m.office_code
       JOIN parties p ON p.code = m.party_code
       JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.status = 'active' AND o.kind IN ('deputy', 'secretary', 'vice_governor', 'mayor')
        AND c.kind = 'npc' AND c.status = 'alive' AND c.population_tier = 'individual'
        AND ($1::uuid IS NULL OR m.holder_citizen_id = $1::uuid)
      ORDER BY m.holder_citizen_id, m.office_code`,
    [onlyCitizen ?? null],
  );
  return rows
    .map(({ code, tax_pref, spend_pref, preferred_areas, ...h }) => ({ ...h, party: { code, tax_pref, spend_pref, preferred_areas } }))
    .sort((a, b) => (a.office_code < b.office_code ? -1 : a.office_code > b.office_code ? 1 : 0));
}

/** O que o gatilho diz do mundo, lido uma vez por seleção ou avaliação. */
export interface TriggerFacts {
  trigger: TriggerRow;
  /** Lado do governador no fato (−1, 0, 1). */
  G: number;
  bill: { id: string; number: number; title: string; status: string; effects: BillEffect[]; author_ref: string; deadline: Date } | null;
  /** Estado fiscal antes e depois da medida (projeto ou decreto). */
  before: FiscalState | null;
  after: FiscalState | null;
  /** Efeitos (do projeto, ou a diferença do decreto) para o termo P do partido. */
  effects: BillEffect[];
  /** Degraus da nota (+ ganhou, − perdeu). */
  ratingSteps: number;
  /** Variação da aprovação por região (pontos) e a aprovação do estado (pesquisa). */
  pollDelta: Record<string, number>;
  pollState: number | null;
  /** Candidatos fixos (credor do compromisso, alvos do ato) e a participação deles. */
  forced: string[];
}

const GRADES = ['D', 'C', 'B-', 'B', 'B+', 'A'];

type FiscalRow = FiscalState & { id: string; spending_weekly_cents: string | number };
const FISCAL_COLUMNS = 'id, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps';
const stateOf = (r: FiscalRow): FiscalState => ({
  income_tax_bps: r.income_tax_bps,
  consumption_tax_bps: r.consumption_tax_bps,
  spending_weekly_cents: Number(r.spending_weekly_cents),
  shares_bps: r.shares_bps,
});

async function fiscalPair(client: Q, id: number): Promise<{ before: FiscalState; after: FiscalState } | null> {
  const { rows } = await client.query<FiscalRow>(
    `(SELECT ${FISCAL_COLUMNS} FROM fiscal_params WHERE id = $1)
     UNION ALL
     (SELECT ${FISCAL_COLUMNS} FROM fiscal_params WHERE id < $1 ORDER BY id DESC LIMIT 1)`,
    [id],
  );
  const after = rows.find((r) => Number(r.id) === id);
  const before = rows.find((r) => Number(r.id) !== id);
  return after && before ? { before: stateOf(before), after: stateOf(after) } : null;
}

/** Os efeitos que levam de `before` a `after` (a forma do decreto, para o termo P do partido). */
export function effectsBetween(before: FiscalState, after: FiscalState): BillEffect[] {
  const out: BillEffect[] = [];
  if (after.income_tax_bps !== before.income_tax_bps) out.push({ kind: 'set_tax_rate', tax: 'income', rate_bps: after.income_tax_bps });
  if (after.consumption_tax_bps !== before.consumption_tax_bps) out.push({ kind: 'set_tax_rate', tax: 'consumption', rate_bps: after.consumption_tax_bps });
  if (after.spending_weekly_cents !== before.spending_weekly_cents) out.push({ kind: 'set_spending_total', weekly_cents: after.spending_weekly_cents });
  if (AREAS.some((a) => after.shares_bps[a] !== before.shares_bps[a])) out.push({ kind: 'set_budget_shares', shares_bps: { ...after.shares_bps } });
  return out;
}

/** Aprovação por região (ponderada pelas coortes) e do estado numa semana da pesquisa. */
async function approvals(client: Q, week: string): Promise<{ byRegion: Record<string, number>; overall: number | null }> {
  const { rows } = await client.query<{ region_code: string; approval: number; people: string }>(
    `SELECT o.region_code, o.approval,
            coalesce((SELECT sum(p.size) FROM population_cohorts p WHERE p.region_code = o.region_code AND p.income_band = o.income_band), 0) AS people
       FROM opinion_snapshots o WHERE o.week = $1`,
    [week],
  );
  const per = new Map<string, { v: number; w: number }[]>();
  for (const r of rows) per.set(r.region_code, [...(per.get(r.region_code) ?? []), { v: r.approval, w: Number(r.people) }]);
  const weighted = (items: { v: number; w: number }[]) => {
    const w = items.reduce((t, i) => t + i.w, 0);
    return w > 0 ? Math.round(items.reduce((t, i) => t + i.v * i.w, 0) / w) : Math.round(items.reduce((t, i) => t + i.v, 0) / Math.max(1, items.length));
  };
  const byRegion: Record<string, number> = {};
  for (const [region, items] of per) byRegion[region] = weighted(items);
  const all = [...per.values()].flat();
  return { byRegion, overall: all.length > 0 ? weighted(all) : null };
}

export async function loadTriggerFacts(client: Q, t: TriggerRow, at: Date): Promise<TriggerFacts> {
  const f: TriggerFacts = { trigger: t, G: 0, bill: null, before: null, after: null, effects: [], ratingSteps: 0, pollDelta: {}, pollState: null, forced: [] };
  if (t.kind === 'bill_event' && t.bill_id) {
    const { rows } = await client.query<{ id: string; number: number; title: string; status: string; effects: unknown; author_ref: string; deadline: Date; enacted_fiscal_id: string | null }>(
      `SELECT id, number, title, status, effects, author_ref, voting_deadline_virtual AS deadline, enacted_fiscal_id FROM bills WHERE id = $1`,
      [t.bill_id],
    );
    const b = rows[0];
    if (b) {
      const effects = billEffectsSchema.parse(b.effects);
      f.bill = { id: b.id, number: b.number, title: b.title, status: b.status, effects, author_ref: b.author_ref, deadline: new Date(b.deadline) };
      f.effects = effects;
      // Referência: a lei já em vigor compara com a linha anterior à dela; o resto, com a vigente.
      const pair = b.enacted_fiscal_id ? await fiscalPair(client, Number(b.enacted_fiscal_id)) : null;
      f.before = pair?.before ?? (await latestFiscal(client));
      f.after = applyEffects(f.before, effects);
      const status = String(t.detail.status ?? b.status);
      f.G = status === 'vetoed' ? -1 : status === 'enacted' ? 1 : await governorPositionAt(client, b.id, at);
    }
  } else if (t.kind === 'decree') {
    const pair = await fiscalPair(client, Number(t.detail.fiscal_id));
    if (pair) {
      f.before = pair.before;
      f.after = pair.after;
      f.effects = effectsBetween(pair.before, pair.after);
    }
    f.G = 1;
  } else if (t.kind === 'rating') {
    const g = GRADES.indexOf(String(t.detail.grade));
    const p = GRADES.indexOf(String(t.detail.prev_grade));
    f.ratingSteps = g >= 0 && p >= 0 ? g - p : 0;
    f.G = 1;
  } else if (t.kind === 'poll') {
    const week = String(t.detail.week);
    const prev = (await client.query<{ w: string | null }>(`SELECT max(week) AS w FROM opinion_snapshots WHERE week < $1`, [week])).rows[0]?.w ?? null;
    const now = await approvals(client, week);
    const before = prev ? await approvals(client, prev) : null;
    for (const [region, v] of Object.entries(now.byRegion)) f.pollDelta[region] = before && before.byRegion[region] !== undefined ? v - before.byRegion[region]! : 0;
    f.pollState = now.overall;
    f.G = 1;
  } else if (t.kind === 'commitment_due') {
    const creditor = String(t.detail.creditor_id ?? '');
    if (creditor) f.forced = [creditor];
  } else if (t.kind === 'act') {
    const targets = Array.isArray(t.detail.targets) ? (t.detail.targets as unknown[]).map(String) : [];
    f.forced = targets;
    if (t.bill_id) {
      const { rows } = await client.query<{ id: string; number: number; title: string; status: string; effects: unknown; author_ref: string; deadline: Date }>(
        `SELECT id, number, title, status, effects, author_ref, voting_deadline_virtual AS deadline FROM bills WHERE id = $1`,
        [t.bill_id],
      );
      const b = rows[0];
      if (b) f.bill = { id: b.id, number: b.number, title: b.title, status: b.status, effects: billEffectsSchema.parse(b.effects), author_ref: b.author_ref, deadline: new Date(b.deadline) };
    }
  }
  return f;
}

export interface Participation {
  D: number;
  G: number;
  /** Termo I da etapa 3 (0 sem interesses) e P do partido, quando o fato tem efeitos fiscais. */
  I: number;
  P: number;
  R: number;
  band: ReputationBand;
  stake: number;
  forced: boolean;
}

/** Participação do titular no fato (§4.2). */
export async function participationOf(
  client: PoolClient,
  deps: DirectorDeps,
  facts: TriggerFacts,
  h: Holder,
  governor: GovernorNow | null,
  at: Date,
  interests?: Interest[],
): Promise<Participation> {
  const band: ReputationBand =
    governor?.citizen_id && governor.citizen_id !== h.citizen_id ? await knownReputation(client, deps.rel, h.citizen_id, governor.citizen_id, at) : 'neutral';
  const R = RELATION_TERM[band];
  const forced = facts.forced.includes(h.citizen_id);
  let D = 0;
  let I = 0;
  let P = 0;
  const t = facts.trigger;
  if ((t.kind === 'bill_event' || t.kind === 'decree') && facts.before && facts.after && facts.effects.length > 0) {
    const area = h.office_code.split('.').pop() as Area;
    if (t.kind === 'decree' && h.office_kind === 'secretary' && (AREAS as readonly string[]).includes(area)) {
      const before = BigInt(facts.before.spending_weekly_cents) * BigInt(facts.before.shares_bps[area]);
      const after = BigInt(facts.after.spending_weekly_cents) * BigInt(facts.after.shares_bps[area]);
      D = after > before ? 1000 : after < before ? -1000 : 0;
    } else {
      I = interestTermStates(facts.before, facts.after, interests ?? (await interestsOf(client, h.citizen_id)));
      P = partyTerm(facts.effects, facts.before, h.party);
      D = billDesire(I, P);
    }
  } else if (t.kind === 'rating' && facts.ratingSteps !== 0) {
    const cares = h.office_kind === 'secretary' || h.office_kind === 'vice_governor' || h.party.spend_pref !== 0 || h.party.tax_pref !== 0;
    if (cares) D = clamp(DIR_FORMULA.ratingStep * facts.ratingSteps, -1000, 1000);
  } else if (t.kind === 'poll') {
    if ((h.office_kind === 'deputy' || h.office_kind === 'mayor') && h.region_code) {
      const delta = facts.pollDelta[h.region_code] ?? 0;
      if (delta <= -deps.cfg.pollDrop) D = clamp(Math.trunc(delta * DIR_FORMULA.pollScale), -1000, 1000);
    } else if (h.office_kind === 'vice_governor' && facts.pollState !== null && facts.pollState < 0) {
      D = clamp(Math.trunc(facts.pollState * DIR_FORMULA.pollScale), -1000, 1000);
    }
  }
  const stake = forced ? 1000 + stakeOf(D, R) : stakeOf(D, R);
  return { D, G: facts.G, I, P, R, band, stake, forced };
}

export interface Candidate {
  citizen_id: string;
  stake: number;
  D: number;
  G: number;
}

export interface Selection {
  candidates: Candidate[];
  skipped: { low_stake: number; cooldown: number; custody: number; cut: number };
}

/** Em custódia agora (ADR 0009): fora da seleção. */
async function inCustody(client: Q, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await client.query<{ id: string }>(
    `SELECT DISTINCT citizen_id AS id FROM custody WHERE citizen_id = ANY($1::uuid[]) AND status IN ('booking', 'remand', 'serving')`,
    [ids],
  );
  return new Set(rows.map((r) => r.id));
}

/** Em cooldown: o último ato dele tem menos de LW_DIR_NPC_COOLDOWN_H horas virtuais. */
async function inCooldown(client: Q, ids: readonly string[], at: Date, hours: number): Promise<Set<string>> {
  if (ids.length === 0 || hours <= 0) return new Set();
  const { rows } = await client.query<{ id: string }>(
    `SELECT DISTINCT actor_citizen_id AS id FROM political_acts
      WHERE actor_citizen_id = ANY($1::uuid[]) AND virtual_time > $2::timestamptz - make_interval(hours => $3::int) AND virtual_time <= $2::timestamptz`,
    [ids, at, hours],
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * Seleção (§4.2, §4.3): participação ≥ LW_DIR_MIN_STAKE (os candidatos fixos sempre passam), fora
 * quem está em cooldown ou em custódia, ordem por participação decrescente e, no empate, por
 * hash32('dir:' || semente || ':' || source_key || ':' || cidadão); corte em
 * LW_DIR_MAX_CANDIDATES_PER_EVENT. O teto de atos do dia vale depois, na avaliação.
 */
export async function selectCandidates(client: PoolClient, deps: DirectorDeps, facts: TriggerFacts, at: Date): Promise<Selection> {
  const governor = await governorNow(client);
  const holders = (await politicalHolders(client)).filter((h) => h.citizen_id !== governor?.citizen_id);
  const scored: Candidate[] = [];
  let low = 0;
  // O convite da conspiração é segredo (§6.1): só os convidados o avaliam, e responder não é ato
  // (o cooldown não os segura).
  const invite = facts.trigger.kind === 'act' && facts.trigger.detail.act_kind === 'POL_CONSPIRE';
  for (const h of holders) {
    const p = await participationOf(client, deps, facts, h, governor, at);
    if ((invite && !p.forced) || (!p.forced && p.stake < deps.cfg.minStake)) {
      low++;
      continue;
    }
    scored.push({ citizen_id: h.citizen_id, stake: p.stake, D: p.D, G: p.G });
  }
  const ids = scored.map((c) => c.citizen_id);
  const custody = await inCustody(client, ids);
  const cooldown = await inCooldown(client, invite ? [] : ids, at, deps.cfg.npcCooldownH);
  const key = (id: string) => hash32(`dir:${deps.gov.worldSeed}:${facts.trigger.source_key}:${id}`);
  const ordered = scored
    .filter((c) => !custody.has(c.citizen_id) && !cooldown.has(c.citizen_id))
    .sort((a, b) => b.stake - a.stake || key(a.citizen_id) - key(b.citizen_id) || (a.citizen_id < b.citizen_id ? -1 : 1));
  // O convite não passa pelo corte: são só os convidados do ato (até LW_DIR_CONSPIRACY_INVITES, 15), e
  // um convidado cortado nunca responderia (R3 da revisão da #131).
  const candidates = invite ? ordered : ordered.slice(0, deps.cfg.maxCandidates);
  return {
    candidates,
    skipped: {
      low_stake: low,
      custody: scored.filter((c) => custody.has(c.citizen_id)).length,
      cooldown: scored.filter((c) => !custody.has(c.citizen_id) && cooldown.has(c.citizen_id)).length,
      cut: ordered.length - candidates.length,
    },
  };
}

export const COOLDOWN_MS = (cfg: Pick<DirectorConfig, 'npcCooldownH'>) => cfg.npcCooldownH * HOUR;
