import type { GovPanel, GovPanelBlock, GovPanelData, GovPanelHead } from '../../bridge/contract.js';
import type { PoolClient } from '../../db.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import {
  AREA_LABEL,
  approvalBlock,
  BAND_LABEL,
  bpsOf,
  clip,
  feedItems,
  labourNow,
  officeHolders,
  partiesWithSeats,
  pollHistory,
  regionLabel,
  shortWeek,
  TAX_LABEL,
  trendOf,
  weekFacts,
  type PanelOfficeHolder,
  type PollHistory,
  type WeekFacts,
} from './dashboard.js';
import { crisisMarker, crisisTaxRefBps, TAX_BASE_CURVE, TAX_BASE_FLOOR_BPS, unresponsiveTaxBase } from './crisis.js';
import { freezeFor, frozenOf, latestFreezes, NO_FREEZE, sumAreas, type FreezeBps } from './freeze.js';
import { tdiv } from './math.js';
import { AREAS, MUNICIPALITIES, POLL_BANDS, STATE_JURISDICTION, type Area, type GovOptions } from './options.js';
import { statePopulation } from './seed.js';
import { fiscalParamsFor, spendOf, type FiscalRow } from './treasury.js';
import { latestFiscal } from './vote.js';

/**
 * Visões do painel do governador (ADR 0011 §5.2). Cada visão devolve seções de linhas
 * `{ label, value }` já formatadas (o menu do ox_lib e a reserva da NUI só usam elas) e, no
 * Gabinete v2, `data`: os mesmos números em forma estruturada para indicadores e gráficos
 * (dashboard.ts; contrato v0.5, campo opcional). A ponte só mostra (PLAN.md §5.7).
 *
 * Só o que é público no mundo ou encomendado pelo governo: nada por indivíduo (carma, eixo de par,
 * reputação, termos do voto). As visões são um registro por nome, para a parte 2 (projetos de lei)
 * trocar a de `bills` sem mexer no despacho.
 */

type Db = Pick<PoolClient, 'query'>;
export type PanelSection = GovPanel['sections'][number];
export type PanelOption = GovPanel['options'][number];
/** O painel sem o destinatário: o despacho completa `citizenid` e `reply_to`. */
export type PanelBody = Omit<GovPanel, 'citizenid' | 'reply_to'>;

export interface PanelViewContext {
  client: Db;
  virtualTime: Date;
  /** Governador em exercício (vê tudo e recebe as opções de ação). */
  inOffice: boolean;
  decreeShiftBps: number;
  /** Opções do governo (faixa das alíquotas, pesos do voto para a previsão). */
  law: GovOptions;
  /** Mandato do governador que pediu o painel (marca os projetos dele); null para quem não governa. */
  governorMandateId?: string | null;
}

export interface GovView {
  title: string;
  /** Aberta também a quem não é governador (§5.2: Projetos e Pessoas). */
  public: boolean;
  build(ctx: PanelViewContext): Promise<{ sections: PanelSection[]; options?: PanelOption[]; data?: GovPanelData }>;
}

export const VIEW_ORDER = ['summary', 'revenue', 'fiscal', 'bills', 'poll', 'people'] as const;

// --------------------------------------------------------------------------------------------
// Formatação (inteiros; nada de ponto flutuante no que o jogador lê)
// --------------------------------------------------------------------------------------------

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
/** Centavos → "$ 1.234.567" (dólar inteiro, truncado; negativo com sinal). */
export function fmtMoney(cents: number): string {
  const dollars = tdiv(cents, 100);
  return `${dollars < 0 ? '-' : ''}$ ${group(String(Math.abs(dollars)))}`;
}
/** bps → "10,00%". */
export function fmtBps(bps: number): string {
  const sign = bps < 0 ? '-' : '';
  const a = Math.abs(bps);
  return `${sign}${Math.floor(a / 100)},${String(a % 100).padStart(2, '0')}%`;
}
/** Aprovação em pontos: "+9", "-3", "0". */
export function fmtApproval(v: number): string {
  return v > 0 ? `+${v}` : String(v);
}
export function fmtDate(d: Date): string {
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

// --------------------------------------------------------------------------------------------
// Leituras (só SELECT: a visão não grava nada)
// --------------------------------------------------------------------------------------------

/** Conta do tesouro sem criar (a leitura não escreve). Saldo negativo = dívida pública. */
export async function treasuryBalance(client: Db): Promise<{ accountId: string | null; balance: number }> {
  const { rows } = await client.query<{ id: string; balance: string }>(
    `SELECT a.id, coalesce((SELECT sum(e.amount_cents) FROM ledger_entries e WHERE e.account_id = a.id), 0) AS balance
       FROM accounts a JOIN jurisdictions j ON a.owner_kind = 'government' AND a.owner_id = j.id
      WHERE j.code = $1 ORDER BY a.id LIMIT 1`,
    [STATE_JURISDICTION],
  );
  return rows[0] ? { accountId: rows[0].id, balance: Number(rows[0].balance) } : { accountId: null, balance: 0 };
}

/**
 * Parâmetros fiscais da semana corrente; na semana do seed (a primeira linha vale da semana
 * seguinte) ou antes de qualquer linha, a de maior id, com a semana em que passa a valer.
 */
export async function currentFiscal(client: Db, vt: Date): Promise<{ row: FiscalRow; pending: boolean } | null> {
  const week = weekOf(vt).period;
  const row = await fiscalParamsFor(client, week);
  if (row) return { row, pending: false };
  const { rows } = await client.query<FiscalRow & { id: string; spending_weekly_cents: string }>(
    `SELECT id, valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by
       FROM fiscal_params ORDER BY id DESC LIMIT 1`,
  );
  const r = rows[0];
  return r ? { row: { ...r, id: Number(r.id), spending_weekly_cents: Number(r.spending_weekly_cents) }, pending: true } : null;
}

/** Última linha de lei (seed ou lei sancionada): a base do limite do decreto (§5.3). */
export async function lastLawFiscal(client: Db): Promise<FiscalRow | null> {
  const { rows } = await client.query<FiscalRow & { id: string; spending_weekly_cents: string }>(
    `SELECT id, valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by
       FROM fiscal_params WHERE NOT starts_with(caused_by, 'decree:') ORDER BY id DESC LIMIT 1`,
  );
  const r = rows[0];
  return r ? { ...r, id: Number(r.id), spending_weekly_cents: Number(r.spending_weekly_cents) } : null;
}

export interface PollRead {
  week: string | null;
  /** região → faixa → aprovação. */
  cells: Record<string, Partial<Record<string, number>>>;
  /** região → aprovação ponderada pelo tamanho das coortes de cada faixa. */
  byRegion: Record<string, number>;
  overall: number | null;
}

/** Média ponderada truncada; sem peso, média simples. */
function weighted(items: { v: number; w: number }[]): number | null {
  if (items.length === 0) return null;
  const tw = items.reduce((s, i) => s + i.w, 0);
  if (tw <= 0) return tdiv(items.reduce((s, i) => s + i.v, 0), items.length);
  return tdiv(
    items.reduce((s, i) => s + BigInt(i.v) * BigInt(i.w), 0n),
    BigInt(tw),
  );
}

/** Pesquisa da semana mais recente (§7), ponderada pelas coortes atuais de cada faixa. */
export async function readPoll(client: Db): Promise<PollRead> {
  const last = await client.query<{ week: string | null }>('SELECT max(week) AS week FROM opinion_snapshots');
  const week = last.rows[0]?.week ?? null;
  const out: PollRead = { week, cells: {}, byRegion: {}, overall: null };
  if (!week) return out;
  const { rows } = await client.query<{ region_code: string; income_band: string; approval: number; people: string }>(
    `SELECT o.region_code, o.income_band, o.approval,
            coalesce((SELECT sum(p.size) FROM population_cohorts p WHERE p.region_code = o.region_code AND p.income_band = o.income_band), 0) AS people
       FROM opinion_snapshots o WHERE o.week = $1 ORDER BY o.region_code, o.income_band`,
    [week],
  );
  const all: { v: number; w: number }[] = [];
  const perRegion = new Map<string, { v: number; w: number }[]>();
  for (const r of rows) {
    (out.cells[r.region_code] ??= {})[r.income_band] = r.approval;
    const item = { v: r.approval, w: Number(r.people) };
    all.push(item);
    perRegion.set(r.region_code, [...(perRegion.get(r.region_code) ?? []), item]);
  }
  for (const [region, items] of perRegion) out.byRegion[region] = weighted(items)!;
  out.overall = weighted(all);
  return out;
}

const fmtInt = (n: number) => `${n < 0 ? '-' : ''}${group(String(Math.abs(n)))}`;
const DAY = 86_400_000;

/**
 * Barra do topo de toda visão (Gabinete v2): saldo, receita e resultado da última semana fechada
 * (com a anterior), aprovação da última pesquisa, eleição, governador e a maior bancada fora do
 * partido dele (cadeiras: não existe aprovação por partido no mundo). Quem não governa recebe só o
 * que é público (eleição, governador, bancadas, prazos da lei).
 */
export async function headOf(
  client: Db,
  virtualTime: Date,
  inOffice: boolean,
  law: Pick<GovOptions, 'votingDays' | 'sanctionDays'>,
  decreeShiftBps: number,
): Promise<GovPanelHead> {
  const head: GovPanelHead = { week: weekOf(virtualTime).period, vote_days: law.votingDays, sanction_days: law.sanctionDays };
  // Só o mandato em exercício diz quando é a próxima eleição; sem ele (cargo vago), a data fica fora.
  const term = await client.query<{ ends: Date | null }>(
    `SELECT ends_virtual AS ends FROM mandates WHERE office_code = 'state.governor' AND status = 'active' ORDER BY id DESC LIMIT 1`,
  );
  const ends = term.rows[0]?.ends;
  if (ends) {
    head.election = fmtDate(new Date(ends));
    head.days_to_election = Math.max(0, Math.ceil((new Date(ends).getTime() - virtualTime.getTime()) / DAY));
  }
  const holders = await officeHolders(client);
  const parties = await partiesWithSeats(client);
  const gov = holders.find((h) => h.office_code === 'state.governor');
  const govParty = gov?.party_code ? parties.find((p) => p.code === gov.party_code) : undefined;
  if (gov?.name) head.governor = { name: clip(gov.name, 80), ...(govParty ? { party: clip(govParty.name, 40), party_key: govParty.code } : {}) };
  const total = parties.reduce((s, p) => s + p.seats, 0);
  // Oposição só existe com governador de partido: sem ele, "maior bancada" não é oposição de ninguém.
  const opp = gov?.party_code ? parties.filter((p) => p.code !== gov.party_code && p.seats > 0).sort((a, b) => b.seats - a.seats)[0] : undefined;
  if (opp && total > 0) head.opposition = { name: clip(opp.name, 40), key: opp.code, seats: opp.seats, total };
  if (!inOffice) return head;
  head.decree_shift_bps = decreeShiftBps;
  const treasury = await treasuryBalance(client);
  const weeks = await weekFacts(client, treasury.accountId, 2);
  if (treasury.accountId) head.balance_cents = treasury.balance;
  const last = weeks[weeks.length - 1];
  const prev = weeks.length >= 2 ? weeks[0] : undefined;
  if (last) {
    head.revenue_cents = last.revenue;
    head.result_cents = last.revenue - last.spend;
    if (last.balance_end !== null && prev?.balance_end !== null && prev?.balance_end !== undefined) head.balance_prev_cents = prev.balance_end;
  }
  if (prev) {
    head.revenue_prev_cents = prev.revenue;
    head.result_prev_cents = prev.revenue - prev.spend;
  }
  const poll = await pollHistory(client, 1);
  const w = poll.weeks[poll.weeks.length - 1];
  if (w && poll.overall[w] !== undefined) {
    head.approval = poll.overall[w]!;
    head.approval_week = w;
  }
  return head;
}

/** Contingenciamento visto pelo painel: o que vale agora, o último decreto e a semana do próximo. */
export interface FreezeView {
  /** Congelado na semana corrente (bps por área) e o valor. */
  now: FreezeBps;
  nowCents: Record<Area, number>;
  /** Estado do último decreto (vale de `nextFrom`); igual a `now` sem decreto pendente. */
  next: FreezeBps;
  nextFrom: string | null;
  /** Semana em que um decreto feito agora passa a valer e se ela já tem decreto. */
  target: string;
  used: boolean;
  /** Gasto de cada área pela lei da semana do decreto (base do % e da estimativa). */
  base: Record<Area, number>;
}

export async function freezeView(client: Db, virtualTime: Date, cur: { row: FiscalRow; pending: boolean }): Promise<FreezeView> {
  const week = weekOf(virtualTime).period;
  const target = nextWeek(weekOf(virtualTime)).period;
  const now = cur.pending ? { ...NO_FREEZE } : await freezeFor(client, week);
  const [last] = await latestFreezes(client, 1);
  const next = last ? last.frozen_bps : { ...NO_FREEZE };
  const pendingNext = last && last.valid_from_week > week && AREAS.some((a) => last.frozen_bps[a] !== now[a]);
  const used = (await client.query('SELECT 1 FROM gov_budget_freezes WHERE valid_from_week = $1 LIMIT 1', [target])).rows.length > 0;
  const targetLaw = (await fiscalParamsFor(client, target)) ?? cur.row;
  return {
    now,
    nowCents: frozenOf(spendOf(cur.row), now),
    next: pendingNext ? next : now,
    nextFrom: pendingNext ? last!.valid_from_week : null,
    target,
    used,
    base: spendOf(targetLaw),
  };
}

/**
 * Orçamento por área (Orçamento e Receita): lei em vigor, gasto da última semana fechada, titular de
 * cada pasta, a fatia da última LEI (base do limite do decreto), o gasto da área por semana e o peso
 * do gasto da área na última pesquisa; e se a semana seguinte já tem decreto (um por semana).
 * Contingenciamento: por área, o congelado agora (bps e valor), o efetivo (lei menos congelado), o
 * estado do último decreto quando ainda não vale e a base do decreto; no bloco, o limite por área, a
 * semana do próximo decreto e se ela já tem um, e se o congelamento custa aprovação (só no modo crise,
 * que é quem grava a pesquisa semanal). Limite 0 = ação desligada: o bloco não traz nada do
 * contingenciamento.
 */
async function budgetBlockOf(
  client: Db,
  virtualTime: Date,
  cur: { row: FiscalRow; pending: boolean },
  weeks: readonly WeekFacts[],
  holders: readonly PanelOfficeHolder[],
  poll: PollHistory | null,
  law: GovOptions,
): Promise<GovPanelBlock> {
  const freezeMaxBps = law.freezeMaxBps;
  const freezeOn = freezeMaxBps > 0;
  const freezeOpinion = freezeOn && law.fiscalCrisis && (await crisisMarker(client)) !== null;
  const f = cur.row;
  const perArea = spendOf(f);
  const fz = await freezeView(client, virtualTime, cur);
  const last = weeks[weeks.length - 1];
  const latest = await latestFiscal(client).catch(() => null);
  const lawRow = await lastLawFiscal(client);
  const target = nextWeek(weekOf(virtualTime)).period;
  const used = (await client.query(`SELECT 1 FROM fiscal_params WHERE valid_from_week = $1 AND starts_with(caused_by, 'decree:') LIMIT 1`, [target])).rows.length > 0;
  const secretary = (a: Area) => holders.find((h) => h.office_code === `state.secretary.${a}`)?.name ?? undefined;
  const changes =
    latest && !cur.pending && latest.id !== f.id
      ? clip(
          `A partir de ${latest.valid_from_week}: total ${fmtMoney(latest.spending_weekly_cents)}; ${AREAS.map((a) => `${AREA_LABEL[a]} ${fmtBps(latest.shares_bps[a])}`).join(', ')}`,
          120,
        )
      : undefined;
  return {
    kind: 'budget',
    title: 'Orçamento por área',
    cur_label: cur.pending ? `Lei (vale de ${f.valid_from_week})` : 'Lei vigente, por semana',
    ...(last ? { prev_label: `Gasto em ${last.week}`, prev_total_cents: last.spend } : {}),
    total_cents: f.spending_weekly_cents,
    items: AREAS.map((a) => {
      const who = secretary(a);
      const trend = trendOf(weeks, (w) => w.spend_by_area[a]);
      const driver = poll?.drivers[a];
      return {
        key: a,
        label: AREA_LABEL[a],
        share_bps: f.shares_bps[a],
        cents: perArea[a],
        ...(last ? { prev_cents: last.spend_by_area[a] } : {}),
        ...(who ? { holder: clip(who, 80) } : {}),
        ...(lawRow ? { law_bps: lawRow.shares_bps[a] } : {}),
        ...(trend.length ? { trend } : {}),
        ...(driver !== undefined ? { driver } : {}),
        ...(fz.now[a] > 0 ? { frozen_bps: fz.now[a], frozen_cents: fz.nowCents[a] } : {}),
        effective_cents: perArea[a] - fz.nowCents[a],
        ...(fz.nextFrom ? { freeze_next_bps: fz.next[a] } : {}),
        ...(freezeOn ? { freeze_base_cents: fz.base[a] } : {}),
      };
    }),
    decree_target: target,
    decree_used: used,
    ...(freezeOn ? { freeze_max_bps: freezeMaxBps, freeze_target: fz.target, freeze_used: fz.used, freeze_opinion: freezeOpinion } : {}),
    frozen_total_cents: sumAreas(fz.nowCents),
    ...(fz.nextFrom ? { freeze_next_from: fz.nextFrom } : {}),
    ...(changes ? { note: changes } : {}),
  };
}

/** Opção de projeto para mudar uma alíquota (Receita e Projetos), com a alíquota atual como padrão. */
export function taxBillOption(tax: 'income' | 'consumption', currentBps: number | undefined, o: Pick<GovOptions, 'taxMinBps' | 'taxMaxBps'>): PanelOption {
  const label = tax === 'income' ? 'imposto de renda' : 'imposto de consumo';
  return {
    label: `Propor: ${label}`,
    action: 'bill.propose',
    params: { kind: 'set_tax_rate', tax },
    inputs: [
      { name: 'title', label: 'Título do projeto', type: 'text', default: `Nova alíquota do ${label}` },
      {
        name: 'rate_bps',
        label: 'Nova alíquota (centésimos de %)',
        type: 'number',
        min: o.taxMinBps,
        max: o.taxMaxBps,
        ...(currentBps !== undefined ? { default: currentBps } : {}),
      },
    ],
  };
}

/** Propostas de gasto (total e fatias), na visão Projetos e na Orçamento. */
export function spendingBillOptions(f: { spending_weekly_cents: number; shares_bps: Record<Area, number> } | null): PanelOption[] {
  return [
    {
      label: 'Propor: gasto semanal total',
      action: 'bill.propose',
      params: { kind: 'set_spending_total' },
      inputs: [
        { name: 'title', label: 'Título do projeto', type: 'text', default: 'Gasto semanal' },
        { name: 'weekly_cents', label: 'Gasto semanal (centavos, múltiplo de 100)', type: 'number', min: 0, ...(f ? { default: f.spending_weekly_cents } : {}) },
      ],
    },
    {
      label: 'Propor: fatias do orçamento',
      action: 'bill.propose',
      params: { kind: 'set_budget_shares' },
      inputs: [
        { name: 'title', label: 'Título do projeto', type: 'text', default: 'Novo orçamento' },
        ...AREAS.map((a) => ({ name: a, label: `${AREA_LABEL[a]} (centésimos de %)`, type: 'number' as const, min: 0, max: 10_000, ...(f ? { default: f.shares_bps[a] } : {}) })),
      ],
    },
  ];
}

/** Média truncada das últimas 4 semanas com dado (precisa de 4). */
const avg4 = (weeks: readonly WeekFacts[], f: (w: WeekFacts) => number | null | undefined): { avg4_cents?: number } => {
  const vals = weeks.map(f).filter((v): v is number => typeof v === 'number').slice(-4);
  return vals.length === 4 ? { avg4_cents: tdiv(vals.reduce((s, v) => s + v, 0), 4) } : {};
};
const kpiTrend = (weeks: readonly WeekFacts[], f: (w: WeekFacts) => number | null | undefined) => {
  const t = trendOf(weeks, f);
  return t.length ? { trend: t } : {};
};
const prevOf = (weeks: readonly WeekFacts[], f: (w: WeekFacts) => number | null | undefined) => {
  const p = weeks.length >= 2 ? f(weeks[weeks.length - 2]!) : null;
  return p === null || p === undefined ? {} : { prev: p };
};

// --------------------------------------------------------------------------------------------
// Visões
// --------------------------------------------------------------------------------------------

const summary: GovView = {
  title: 'Resumo',
  public: false,
  async build({ client, virtualTime }) {
    const poll = await readPoll(client);
    const treasury = await treasuryBalance(client);
    const weeks = await weekFacts(client, treasury.accountId, 12);
    const last = weeks[weeks.length - 1];
    const history = await pollHistory(client, 12);
    const labour = await labourNow(client);
    const population = await statePopulation(client);
    const term = await client.query<{ ends: Date | null }>(
      `SELECT ends_virtual AS ends FROM mandates WHERE office_code = 'state.governor' AND status IN ('active', 'pending') ORDER BY id LIMIT 1`,
    );
    const approval: PanelSection = {
      title: poll.week ? `Aprovação do governo (pesquisa, ${poll.week})` : 'Aprovação do governo (pesquisa)',
      rows: poll.week
        ? [
            { label: 'Geral', value: fmtApproval(poll.overall ?? 0) },
            ...MUNICIPALITIES.filter((r) => poll.byRegion[r] !== undefined).map((r) => ({ label: regionLabel(r), value: fmtApproval(poll.byRegion[r]!) })),
          ]
        : [{ label: 'Pesquisa', value: 'ainda sem resultado' }],
    };
    const money: PanelSection = {
      title: 'Tesouro do estado',
      rows: [
        { label: treasury.balance < 0 ? 'Saldo (dívida)' : 'Saldo', value: fmtMoney(treasury.balance) },
        ...(last
          ? [
              { label: `Receita da semana ${last.week}`, value: fmtMoney(last.revenue) },
              { label: `Despesa da semana ${last.week}`, value: fmtMoney(last.spend) },
            ]
          : [{ label: 'Última semana fechada', value: 'nenhuma ainda' }]),
      ],
    };
    const economy: PanelSection = {
      title: 'Economia e população',
      rows: [
        { label: 'População', value: fmtInt(population) },
        { label: 'Desemprego (coortes)', value: labour.rate_bps === null ? 'sem dado' : fmtBps(labour.rate_bps) },
        { label: last ? `Consumo das famílias (${last.week})` : 'Consumo das famílias', value: last?.consumption != null ? fmtMoney(last.consumption) : 'sem dado' },
      ],
    };
    const ends = term.rows[0]?.ends;
    const election: PanelSection = {
      title: 'Mandato',
      rows: [{ label: 'Próxima eleição', value: ends ? fmtDate(ends) : 'sem data' }, { label: 'Hoje', value: fmtDate(virtualTime) }],
    };
    const feed = await feedItems(client, 8);
    const facts = [
      { label: 'Próxima eleição', value: ends ? fmtDate(ends) : 'sem data' },
      ...(ends ? [{ label: 'Dias até a eleição', value: String(Math.max(0, Math.ceil((new Date(ends).getTime() - virtualTime.getTime()) / DAY))) }] : []),
      { label: 'Hoje', value: fmtDate(virtualTime) },
      { label: 'Semana fiscal', value: weekOf(virtualTime).period },
      { label: 'Última semana fechada', value: last ? last.week : 'nenhuma ainda' },
    ];
    const blocks: GovPanelBlock[] = [
      {
        kind: 'kpis',
        title: 'Indicadores do estado',
        items: [
          {
            key: 'approval',
            label: 'Aprovação do governo',
            unit: 'points',
            good: 'up',
            ...(poll.overall !== null ? { value: poll.overall } : {}),
            ...(history.weeks.length ? { trend: history.weeks.map((w) => ({ x: shortWeek(w), v: history.overall[w]! })) } : {}),
            ...(history.weeks.length >= 2 ? { prev: history.overall[history.weeks[history.weeks.length - 2]!]! } : {}),
            note: 'pesquisa do governo, -100 a +100',
          },
          { key: 'balance', label: 'Saldo do tesouro', unit: 'cents', good: 'up', value: treasury.balance, ...kpiTrend(weeks, (w) => w.balance_end), ...prevOf(weeks, (w) => w.balance_end), note: 'negativo = dívida pública' },
          { key: 'revenue', label: 'Receita da semana', unit: 'cents', good: 'up', ...(last ? { value: last.revenue } : {}), ...kpiTrend(weeks, (w) => w.revenue), ...prevOf(weeks, (w) => w.revenue) },
          { key: 'spend', label: 'Despesa da semana', unit: 'cents', ...(last ? { value: last.spend } : {}), ...kpiTrend(weeks, (w) => w.spend), ...prevOf(weeks, (w) => w.spend) },
          {
            key: 'result',
            label: 'Resultado da semana',
            unit: 'cents',
            good: 'up',
            ...(last ? { value: last.revenue - last.spend } : {}),
            ...kpiTrend(weeks, (w) => w.revenue - w.spend),
            ...prevOf(weeks, (w) => w.revenue - w.spend),
            note: 'receita menos despesa',
          },
          {
            key: 'unemployment',
            label: 'Desemprego',
            unit: 'bps',
            good: 'down',
            ...(labour.rate_bps !== null ? { value: labour.rate_bps } : {}),
            note: clip(`${fmtInt(labour.unemployed)} sem trabalho (coortes, agora)`, 80),
          },
          { key: 'consumption', label: 'Consumo das famílias', unit: 'cents', good: 'up', ...(last?.consumption != null ? { value: last.consumption } : {}), ...kpiTrend(weeks, (w) => w.consumption), ...prevOf(weeks, (w) => w.consumption), note: 'por semana, coortes' },
          { key: 'population', label: 'População', unit: 'people', value: population },
        ],
      },
      approvalBlock(history, 'Aprovação por região e renda'),
      {
        kind: 'series',
        title: 'Receita e despesa por semana',
        unit: 'cents',
        style: 'bars',
        lines: [
          { key: 'revenue', label: 'Receita', points: trendOf(weeks, (w) => w.revenue) },
          { key: 'spend', label: 'Despesa', points: trendOf(weeks, (w) => w.spend) },
        ],
        ...(weeks.length ? {} : { note: 'Nenhuma semana fechada pelo tesouro ainda.' }),
      },
      { kind: 'feed', title: 'Acontecimentos', items: feed },
      { kind: 'facts', title: 'Mandato', items: facts },
    ];
    return { sections: [approval, money, economy, election], data: { view: 'summary', blocks } };
  },
};

const revenue: GovView = {
  title: 'Receita',
  public: false,
  async build({ client, virtualTime, inOffice, law }) {
    const cur = await currentFiscal(client, virtualTime);
    if (!cur) return { sections: [{ title: 'Receita', rows: [{ label: 'Parâmetros fiscais', value: 'ainda não definidos' }] }] };
    const latest = await latestFiscal(client).catch(() => null);
    const treasury = await treasuryBalance(client);
    const weeks = await weekFacts(client, treasury.accountId, 12);
    const lastTax = [...weeks].reverse().find((w) => w.tax);
    const t = lastTax?.tax ?? null;
    const total = t ? t.income + t.consumption : null;
    const TAXES = ['income', 'consumption'] as const;
    type Tax = (typeof TAXES)[number];
    const rateOf = (f: { income_tax_bps: number; consumption_tax_bps: number }, tax: Tax) => (tax === 'income' ? f.income_tax_bps : f.consumption_tax_bps);
    const next = (tax: Tax): { next_rate_bps?: number; next_from?: string } =>
      latest && !cur.pending && latest.id !== cur.row.id && rateOf(latest, tax) !== rateOf(cur.row, tax) ? { next_rate_bps: rateOf(latest, tax), next_from: latest.valid_from_week } : {};
    const BASE: Record<Tax, string> = { income: 'Massa salarial', consumption: 'Consumo das famílias' };
    // Modo crise (revisão do PR 113, B6): a base responde à alíquota. A tela recebe a curva (alíquota
    // de referência, base sem resposta, curvatura e piso) e estima como o fechamento e o billsView.
    const crisis = t && lastTax && law.fiscalCrisis ? await crisisMarker(client) : null;
    const laffer = (tax: Tax) =>
      crisis && t && lastTax
        ? {
            laffer: {
              ref_bps: crisisTaxRefBps(tax),
              base_cents: unresponsiveTaxBase(tax, tax === 'income' ? t.income_base : t.consumption_base, tax === 'income' ? t.income_bps : t.consumption_bps, lastTax.week, crisis.first_week),
              curve: TAX_BASE_CURVE,
              floor_bps: TAX_BASE_FLOOR_BPS,
            },
          }
        : {};
    const items = TAXES.map((tax) => ({
      key: tax,
      label: TAX_LABEL[tax],
      rate_bps: rateOf(cur.row, tax),
      ...next(tax),
      base_label: BASE[tax],
      ...(t
        ? {
            base_cents: tax === 'income' ? t.income_base : t.consumption_base,
            revenue_cents: t[tax],
            share_bps: bpsOf(t[tax], total!),
            capped: tax === 'income' ? t.income_capped : t.consumption_capped,
          }
        : {}),
      ...laffer(tax),
      ...avg4(weeks, (w) => w.tax?.[tax]),
      min_bps: law.taxMinBps,
      max_bps: law.taxMaxBps,
      trend: trendOf(weeks, (w) => w.tax?.[tax]),
    }));
    const rates: PanelSection = {
      title: cur.pending ? `Alíquotas (valem a partir de ${cur.row.valid_from_week})` : 'Alíquotas atuais',
      rows: items.map((i) => ({
        label: i.label,
        value: i.next_rate_bps !== undefined ? `${fmtBps(i.rate_bps)} (${fmtBps(i.next_rate_bps)} a partir de ${i.next_from})` : fmtBps(i.rate_bps),
      })),
    };
    const sections: PanelSection[] = [rates];
    if (t && lastTax && total !== null) {
      sections.push({
        title: `Arrecadação da semana ${lastTax.week}`,
        rows: [
          ...items.map((i) => ({ label: i.label, value: `${fmtMoney(i.revenue_cents ?? 0)} (${fmtBps(i.share_bps ?? 0)} do total)` })),
          { label: 'Total', value: fmtMoney(total) },
        ],
      });
      sections.push({
        title: `Bases da semana ${lastTax.week}`,
        rows: [
          { label: 'Massa salarial', value: fmtMoney(t.income_base) },
          { label: 'Consumo das famílias', value: fmtMoney(t.consumption_base) },
          { label: 'Trabalhadores ocupados', value: fmtInt(t.workers) },
          { label: 'Pessoas nas coortes', value: fmtInt(t.people) },
        ],
      });
      sections.push({
        title: `Receita por região (${lastTax.week})`,
        rows: Object.entries(t.by_region).map(([r, v]) => ({ label: regionLabel(r), value: fmtMoney(v) })),
      });
    } else {
      sections.push({ title: 'Arrecadação', rows: [{ label: 'Última semana fechada', value: 'nenhuma ainda' }] });
    }
    const sumTax = (w: WeekFacts) => (w.tax ? w.tax.income + w.tax.consumption : null);
    const blocks: GovPanelBlock[] = [
      {
        kind: 'kpis',
        title: 'Receita do estado',
        items: [
          { key: 'revenue', label: 'Arrecadação da semana', unit: 'cents', good: 'up', ...(total !== null ? { value: total } : {}), ...kpiTrend(weeks, sumTax), ...prevOf(weeks, sumTax) },
          { key: 'income_base', label: 'Massa salarial', unit: 'cents', good: 'up', ...(t ? { value: t.income_base } : {}), ...kpiTrend(weeks, (w) => w.tax?.income_base), ...prevOf(weeks, (w) => w.tax?.income_base) },
          { key: 'consumption_base', label: 'Consumo das famílias', unit: 'cents', good: 'up', ...(t ? { value: t.consumption_base } : {}), ...kpiTrend(weeks, (w) => w.tax?.consumption_base), ...prevOf(weeks, (w) => w.tax?.consumption_base) },
          { key: 'workers', label: 'Trabalhadores ocupados', unit: 'people', good: 'up', ...(t ? { value: t.workers } : {}), ...kpiTrend(weeks, (w) => w.tax?.workers), ...prevOf(weeks, (w) => w.tax?.workers) },
        ],
      },
      {
        kind: 'taxes',
        title: 'Impostos estaduais',
        ...(lastTax ? { week: lastTax.week } : {}),
        ...(total !== null ? { total_cents: total } : {}),
        items,
        note: 'Alíquota só muda por lei: o projeto vai à assembleia e vale na semana seguinte à sanção.',
      },
      {
        kind: 'series',
        title: 'Arrecadação por imposto',
        unit: 'cents',
        style: 'bars',
        lines: TAXES.map((tax) => ({ key: tax, label: TAX_LABEL[tax], points: trendOf(weeks, (w) => w.tax?.[tax]) })),
        ...(lastTax ? {} : { note: 'Nenhuma semana fechada pelo tesouro ainda.' }),
      },
      ...(t && lastTax
        ? [{ kind: 'facts' as const, title: `Receita por região (${lastTax.week})`, items: Object.entries(t.by_region).slice(0, 8).map(([r, v]) => ({ label: regionLabel(r), value: fmtMoney(v) })) }]
        : []),
      await budgetBlockOf(client, virtualTime, cur, weeks, await officeHolders(client), await pollHistory(client, 1), law),
      {
        kind: 'series',
        title: 'Resultado por semana (receita menos despesa)',
        unit: 'cents',
        style: 'bars',
        lines: [{ key: 'result', label: 'Resultado', points: trendOf(weeks, (w) => w.revenue - w.spend) }],
      },
    ];
    const options: PanelOption[] = inOffice ? TAXES.map((tax) => taxBillOption(tax, rateOf(latest ?? cur.row, tax), law)) : [];
    return { sections, options, data: { view: 'revenue', blocks } };
  },
};

const fiscal: GovView = {
  title: 'Fiscal',
  public: false,
  async build({ client, virtualTime, inOffice, decreeShiftBps, law }) {
    const cur = await currentFiscal(client, virtualTime);
    const treasury = await treasuryBalance(client);
    if (!cur) return { sections: [{ title: 'Orçamento', rows: [{ label: 'Parâmetros fiscais', value: 'ainda não definidos' }] }] };
    const f = cur.row;
    const perArea = spendOf(f);
    const latest = await latestFiscal(client).catch(() => null);
    const weeks = await weekFacts(client, treasury.accountId, 12);
    const last = weeks[weeks.length - 1];
    // O texto usa as mesmas semanas (as 8 mais novas primeiro), sem reler o ledger.
    const history = treasury.accountId ? weeks.slice(-8).reverse() : [];
    const holders = await officeHolders(client);
    const rates: PanelSection = {
      title: cur.pending ? `Alíquotas (valem a partir de ${f.valid_from_week})` : 'Alíquotas',
      rows: [
        { label: 'Imposto de renda', value: fmtBps(f.income_tax_bps) },
        { label: 'Imposto de consumo', value: fmtBps(f.consumption_tax_bps) },
      ],
    };
    const spend: PanelSection = {
      title: 'Gasto semanal',
      rows: [
        { label: 'Total', value: fmtMoney(f.spending_weekly_cents) },
        ...AREAS.map((a) => ({
          label: AREA_LABEL[a],
          value: `${fmtBps(f.shares_bps[a])} (${fmtMoney(perArea[a])})`,
        })),
      ],
    };
    // Contingenciamento (budget.freeze): o que está congelado agora e o que o último decreto muda.
    const fz = await freezeView(client, virtualTime, cur);
    const frozenAreas = AREAS.filter((a) => fz.now[a] > 0);
    const freezeSec: PanelSection = {
      title: 'Contingenciamento (gasto congelado no caixa)',
      rows: [
        ...frozenAreas.map((a) => ({ label: AREA_LABEL[a], value: `${fmtBps(fz.now[a])} (${fmtMoney(fz.nowCents[a])})` })),
        frozenAreas.length
          ? { label: 'Total congelado por semana', value: fmtMoney(sumAreas(fz.nowCents)) }
          : { label: 'Contingenciamento', value: 'nenhum gasto congelado nesta semana' },
        ...(fz.nextFrom
          ? [
              {
                label: `A partir de ${fz.nextFrom}`,
                value: clip(AREAS.filter((a) => fz.next[a] > 0).map((a) => `${AREA_LABEL[a]} ${fmtBps(fz.next[a])}`).join(', ') || 'tudo liberado', 120),
              },
            ]
          : []),
      ],
    };
    const weeksSec: PanelSection = {
      title: 'Últimas semanas (receita / despesa / saldo)',
      rows: history.length
        ? history.map((h) => ({ label: h.week, value: `${fmtMoney(h.revenue)} / ${fmtMoney(h.spend)} / ${fmtMoney(h.revenue - h.spend)}` }))
        : [{ label: 'Histórico', value: 'nenhuma semana fechada ainda' }],
    };
    const options: PanelOption[] = [];
    if (inOffice) {
      const target = nextWeek(weekOf(virtualTime)).period;
      options.push({
        label: `Decreto: remanejar o gasto (até ${fmtBps(decreeShiftBps)} por área)`,
        action: 'budget.decree',
        params: {},
        inputs: AREAS.map((a) => ({
          name: a,
          label: `${AREA_LABEL[a]} (centésimos de %; vale de ${target})`,
          type: 'number' as const,
          min: 0,
          max: 10_000,
          default: f.shares_bps[a],
        })),
      });
      options.push(...spendingBillOptions(latest ?? f));
      if (law.freezeMaxBps > 0) options.push({
        label: `Decreto: contingenciar o gasto (até ${fmtBps(law.freezeMaxBps)} por área)`,
        action: 'budget.freeze',
        params: {},
        inputs: AREAS.map((a) => ({
          name: a,
          label: `${AREA_LABEL[a]}: congelar (centésimos de %; vale de ${fz.target})`,
          type: 'number' as const,
          min: 0,
          max: law.freezeMaxBps,
          default: fz.next[a],
        })),
      });
    }
    const poll = await pollHistory(client, 1);
    const blocks: GovPanelBlock[] = [
      {
        kind: 'kpis',
        title: 'Contas do estado',
        items: [
          { key: 'law_spend', label: 'Gasto semanal (lei)', unit: 'cents', value: f.spending_weekly_cents },
          { key: 'spend', label: 'Gasto da última semana', unit: 'cents', ...(last ? { value: last.spend } : {}), ...kpiTrend(weeks, (w) => w.spend), ...prevOf(weeks, (w) => w.spend) },
          { key: 'result', label: 'Resultado da semana', unit: 'cents', good: 'up', ...(last ? { value: last.revenue - last.spend } : {}), ...kpiTrend(weeks, (w) => w.revenue - w.spend), ...prevOf(weeks, (w) => w.revenue - w.spend) },
          { key: 'balance', label: 'Saldo do tesouro', unit: 'cents', good: 'up', value: treasury.balance, ...kpiTrend(weeks, (w) => w.balance_end), ...prevOf(weeks, (w) => w.balance_end), note: 'negativo = dívida pública' },
        ],
      },
      await budgetBlockOf(client, virtualTime, cur, weeks, holders, poll, law),
      {
        kind: 'series',
        title: 'Receita e despesa por semana',
        unit: 'cents',
        style: 'bars',
        lines: [
          { key: 'revenue', label: 'Receita', points: trendOf(weeks, (w) => w.revenue) },
          { key: 'spend', label: 'Despesa', points: trendOf(weeks, (w) => w.spend) },
        ],
        ...(weeks.length ? {} : { note: 'Nenhuma semana fechada pelo tesouro ainda.' }),
      },
      {
        kind: 'series',
        title: 'Saldo do tesouro no fim da semana',
        unit: 'cents',
        style: 'line',
        lines: [{ key: 'balance', label: 'Saldo', points: trendOf(weeks, (w) => w.balance_end) }],
      },
    ];
    return { sections: [rates, spend, ...(law.freezeMaxBps > 0 || frozenAreas.length ? [freezeSec] : []), weeksSec], options, data: { view: 'fiscal', blocks } };
  },
};

const bills: GovView = {
  title: 'Projetos',
  public: true,
  async build() {
    // Trocada pela billsView (defaultGovRegistry).
    return { sections: [{ title: 'Projetos de lei', rows: [{ label: 'Em votação', value: 'nenhum projeto em votação' }] }] };
  },
};

const people: GovView = {
  title: 'Pessoas',
  public: true,
  async build({ client, virtualTime }) {
    const parties = await client.query<{ code: string; name: string }>('SELECT code, name FROM parties ORDER BY position');
    const partyName = new Map(parties.rows.map((p) => [p.code, p.name]));
    const pname = (code: string | null) => (code ? (partyName.get(code) ?? code) : 'sem partido');
    const pdata = (code: string | null) => (code && partyName.has(code) ? { party: clip(partyName.get(code)!, 40), party_key: code } : {});
    const assembly = await client.query<{ party_code: string; n: number }>(
      `SELECT party_code, count(*)::int AS n FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active' GROUP BY 1`,
    );
    const seats = new Map(assembly.rows.map((r) => [r.party_code, r.n]));
    const total = assembly.rows.reduce((s, r) => s + r.n, 0);
    const holders = await officeHolders(client);
    const president = holders.find((h) => h.role === 'assembly_president');
    const assemblySec: PanelSection = {
      title: `Assembleia (${total} deputados)`,
      rows: [
        ...parties.rows.map((p) => ({ label: p.name, value: `${seats.get(p.code) ?? 0} cadeiras` })),
        { label: 'Presidente da assembleia', value: president?.name ? `${president.name} (${pname(president.party_code)})` : 'vago' },
      ],
    };
    const council = await client.query<{ region_code: string; party_code: string; seats: number }>(
      'SELECT region_code, party_code, seats FROM council_seats WHERE seats > 0 ORDER BY region_code, party_code',
    );
    const councilBy = new Map<string, string[]>();
    for (const c of council.rows) councilBy.set(c.region_code, [...(councilBy.get(c.region_code) ?? []), `${pname(c.party_code)} ${c.seats}`]);
    const executive: PanelSection = {
      title: 'Executivo e municípios',
      rows: [
        ...holders.filter((h) => h.kind === 'vice_governor').map((h) => ({ label: 'Vice-governador', value: `${h.name ?? '?'} (${pname(h.party_code)})` })),
        ...holders
          .filter((h) => h.kind === 'secretary')
          .map((h) => ({ label: `Secretaria: ${AREA_LABEL[h.office_code.split('.').pop() as Area] ?? h.office_code}`, value: h.name ?? 'vago' })),
        ...holders.filter((h) => h.kind === 'mayor').map((h) => ({ label: `Prefeito de ${regionLabel(h.region_code ?? '')}`, value: `${h.name ?? '?'} (${pname(h.party_code)})` })),
        ...[...councilBy].map(([r, parts]) => ({ label: `Câmara de ${regionLabel(r)}`, value: parts.join(' · ') })),
      ],
    };
    const deputies = holders.filter((h) => h.kind === 'deputy');
    const contacts: PanelSection = {
      title: 'Deputados (contato)',
      rows: deputies.map((h) => ({ label: `${h.name ?? '?'} (${pname(h.party_code)}, ${regionLabel(h.region_code ?? '')})`, value: h.phone ?? 'sem número' })),
    };

    // Gabinete: governador, vice e secretários (pasta = área do orçamento, com o gasto semanal da lei).
    const cur = await currentFiscal(client, virtualTime);
    const perArea = cur ? spendOf(cur.row) : null;
    const cabinet = [
      ...holders.filter((h) => h.kind === 'governor').map((h) => ({ role: 'Governador', name: clip(h.name ?? 'vago', 80), ...pdata(h.party_code) })),
      ...holders.filter((h) => h.kind === 'vice_governor').map((h) => ({ role: 'Vice-governador', name: clip(h.name ?? 'vago', 80), ...pdata(h.party_code) })),
      ...AREAS.map((a) => {
        const h = holders.find((x) => x.office_code === `state.secretary.${a}`);
        return {
          role: clip(`Secretaria de ${AREA_LABEL[a]}`, 60),
          name: clip(h?.name ?? 'vago', 80),
          ...pdata(h?.party_code ?? null),
          portfolio: a,
          ...(perArea ? { budget_cents: perArea[a] } : {}),
          ...(h?.phone ? { phone: clip(h.phone, 32) } : {}),
        };
      }),
    ];
    const blocks: GovPanelBlock[] = [
      { kind: 'people', title: 'Gabinete', items: cabinet },
      {
        kind: 'seats',
        title: 'Assembleia legislativa',
        total,
        items: parties.rows.map((p) => ({ key: p.code, name: clip(p.name, 40), seats: seats.get(p.code) ?? 0 })),
        ...(president?.name ? { president: clip(`${president.name} (${pname(president.party_code)})`, 80) } : {}),
      },
      {
        kind: 'people',
        title: 'Deputados',
        items: deputies.slice(0, 40).map((h) => ({
          role: h.role === 'assembly_president' ? 'Presidente da assembleia' : 'Deputado estadual',
          name: clip(h.name ?? '?', 80),
          ...pdata(h.party_code),
          ...(h.region_code ? { region: regionLabel(h.region_code) } : {}),
          ...(h.phone ? { phone: clip(h.phone, 32) } : {}),
        })),
      },
      {
        kind: 'people',
        title: 'Prefeitos',
        items: holders
          .filter((h) => h.kind === 'mayor')
          .map((h) => ({ role: clip(`Prefeito de ${regionLabel(h.region_code ?? '')}`, 60), name: clip(h.name ?? '?', 80), ...pdata(h.party_code), ...(h.region_code ? { region: regionLabel(h.region_code) } : {}) })),
      },
      ...(councilBy.size
        ? [{ kind: 'facts' as const, title: 'Câmaras municipais', items: [...councilBy].slice(0, 8).map(([r, parts]) => ({ label: clip(regionLabel(r), 40), value: clip(parts.join(' · '), 80) })) }]
        : []),
    ];
    return { sections: [assemblySec, executive, contacts], data: { view: 'people', blocks } };
  },
};

const poll: GovView = {
  title: 'Opinião',
  public: false,
  async build({ client }) {
    const p = await readPoll(client);
    if (!p.week) return { sections: [{ title: 'Pesquisa encomendada pelo governo', rows: [{ label: 'Resultado', value: 'ainda sem pesquisa' }] }] };
    const history = await pollHistory(client, 12);
    const sections: PanelSection[] = MUNICIPALITIES.filter((r) => p.cells[r]).map((r) => ({
      title: `${regionLabel(r)} (pesquisa do governo, ${p.week})`,
      rows: POLL_BANDS.filter((b) => p.cells[r]![b] !== undefined).map((b) => ({ label: BAND_LABEL[b]!, value: fmtApproval(p.cells[r]![b]!) })),
    }));
    return { sections, data: { view: 'poll', blocks: [approvalBlock(history, `Pesquisa do governo (${p.week})`)] } };
  },
};

export const DEFAULT_GOV_VIEWS: Readonly<Record<(typeof VIEW_ORDER)[number], GovView>> = { summary, revenue, fiscal, bills, poll, people };
