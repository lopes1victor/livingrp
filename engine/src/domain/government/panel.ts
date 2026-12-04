import type { GovPanel } from '../../bridge/contract.js';
import type { PoolClient } from '../../db.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import { tdiv } from './math.js';
import { AREAS, MUNICIPALITIES, POLL_BANDS, STATE_JURISDICTION, type Area } from './options.js';
import { fiscalParamsFor, spendOf, type FiscalRow } from './treasury.js';

/**
 * Visões do painel do governador (ADR 0011 §5.2). Cada visão devolve seções de linhas
 * `{ label, value }` já formatadas: a ponte só mostra (PLAN.md §5.7), sem regra por visão no Lua.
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
}

export interface GovView {
  title: string;
  /** Aberta também a quem não é governador (§5.2: Projetos e Pessoas). */
  public: boolean;
  build(ctx: PanelViewContext): Promise<{ sections: PanelSection[]; options?: PanelOption[] }>;
}

export const VIEW_ORDER = ['summary', 'fiscal', 'bills', 'people', 'poll'] as const;

const AREA_LABEL: Record<Area, string> = {
  security: 'Segurança',
  health: 'Saúde',
  education: 'Educação',
  infrastructure: 'Infraestrutura',
};
const REGION_LABEL: Record<string, string> = { los_santos: 'Los Santos', sandy_shores: 'Sandy Shores', paleto_bay: 'Paleto Bay' };
const BAND_LABEL: Record<string, string> = { low: 'Renda baixa', mid: 'Renda média', high: 'Renda alta' };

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
const regionLabel = (code: string) => REGION_LABEL[code] ?? code;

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

export interface TreasuryWeekRow {
  week: string;
  revenue: number;
  spend: number;
}

/** Receita e despesa das últimas `n` semanas fechadas pelo gov_treasury (chave com a semana). */
export async function treasuryHistory(client: Db, accountId: string | null, n: number): Promise<TreasuryWeekRow[]> {
  if (!accountId) return [];
  const { rows } = await client.query<{ week: string; revenue: string; spend: string }>(
    `SELECT w.week,
            coalesce((SELECT sum(e.amount_cents) FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
                       WHERE e.account_id = $1 AND starts_with(t.idempotency_key, 'gov:cohort_tax:' || w.week || ':')), 0) AS revenue,
            coalesce((SELECT -sum(e.amount_cents) FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
                       WHERE e.account_id = $1 AND starts_with(t.idempotency_key, 'gov:spend:' || w.week || ':')), 0) AS spend
       FROM (SELECT week FROM gov_treasury_weeks ORDER BY week DESC LIMIT $2) w
      ORDER BY w.week DESC`,
    [accountId, n],
  );
  return rows.map((r) => ({ week: r.week, revenue: Number(r.revenue), spend: Number(r.spend) }));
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

const fullName = `btrim(c.first_name || ' ' || c.last_name)`;

// --------------------------------------------------------------------------------------------
// Visões
// --------------------------------------------------------------------------------------------

const summary: GovView = {
  title: 'Resumo',
  public: false,
  async build({ client, virtualTime }) {
    const poll = await readPoll(client);
    const treasury = await treasuryBalance(client);
    const [last] = await treasuryHistory(client, treasury.accountId, 1);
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
    const ends = term.rows[0]?.ends;
    const election: PanelSection = {
      title: 'Mandato',
      rows: [{ label: 'Próxima eleição', value: ends ? fmtDate(ends) : 'sem data' }, { label: 'Hoje', value: fmtDate(virtualTime) }],
    };
    return { sections: [approval, money, election] };
  },
};

const fiscal: GovView = {
  title: 'Fiscal',
  public: false,
  async build({ client, virtualTime, inOffice, decreeShiftBps }) {
    const cur = await currentFiscal(client, virtualTime);
    const treasury = await treasuryBalance(client);
    const history = await treasuryHistory(client, treasury.accountId, 8);
    if (!cur) return { sections: [{ title: 'Orçamento', rows: [{ label: 'Parâmetros fiscais', value: 'ainda não definidos' }] }] };
    const f = cur.row;
    const perArea = spendOf(f);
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
    const weeks: PanelSection = {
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
    }
    return { sections: [rates, spend, weeks], options };
  },
};

const bills: GovView = {
  title: 'Projetos',
  public: true,
  async build() {
    // Os projetos de lei são da parte 2 do governo (ADR 0011 §4): a visão é trocada lá.
    return { sections: [{ title: 'Projetos de lei', rows: [{ label: 'Em votação', value: 'nenhum projeto em votação' }] }] };
  },
};

const people: GovView = {
  title: 'Pessoas',
  public: true,
  async build({ client }) {
    const parties = await client.query<{ code: string; name: string }>('SELECT code, name FROM parties ORDER BY position');
    const partyName = new Map(parties.rows.map((p) => [p.code, p.name]));
    const pname = (code: string | null) => (code ? (partyName.get(code) ?? code) : 'sem partido');
    const assembly = await client.query<{ party_code: string; n: number }>(
      `SELECT party_code, count(*)::int AS n FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active' GROUP BY 1`,
    );
    const seats = new Map(assembly.rows.map((r) => [r.party_code, r.n]));
    const total = assembly.rows.reduce((s, r) => s + r.n, 0);
    const holders = await client.query<{ office_code: string; kind: string; region_code: string | null; party_code: string | null; role: string | null; name: string | null; phone: string | null }>(
      `SELECT m.office_code, o.kind, o.region_code, m.party_code, m.role, ${fullName} AS name, c.phone_number AS phone
         FROM mandates m JOIN offices o ON o.code = m.office_code LEFT JOIN citizens c ON c.id = m.holder_citizen_id
        WHERE m.status = 'active' AND o.kind IN ('deputy', 'mayor', 'secretary', 'vice_governor')
        ORDER BY o.kind, o.region_code NULLS FIRST, m.office_code`,
    );
    const president = holders.rows.find((h) => h.role === 'assembly_president');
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
        ...holders.rows.filter((h) => h.kind === 'vice_governor').map((h) => ({ label: 'Vice-governador', value: `${h.name ?? '?'} (${pname(h.party_code)})` })),
        ...holders.rows
          .filter((h) => h.kind === 'secretary')
          .map((h) => ({ label: `Secretaria: ${AREA_LABEL[h.office_code.split('.').pop() as Area] ?? h.office_code}`, value: h.name ?? 'vago' })),
        ...holders.rows.filter((h) => h.kind === 'mayor').map((h) => ({ label: `Prefeito de ${regionLabel(h.region_code ?? '')}`, value: `${h.name ?? '?'} (${pname(h.party_code)})` })),
        ...[...councilBy].map(([r, parts]) => ({ label: `Câmara de ${regionLabel(r)}`, value: parts.join(' · ') })),
      ],
    };
    const contacts: PanelSection = {
      title: 'Deputados (contato)',
      rows: holders.rows
        .filter((h) => h.kind === 'deputy')
        .map((h) => ({ label: `${h.name ?? '?'} (${pname(h.party_code)}, ${regionLabel(h.region_code ?? '')})`, value: h.phone ?? 'sem número' })),
    };
    return { sections: [assemblySec, executive, contacts] };
  },
};

const poll: GovView = {
  title: 'Pesquisa',
  public: false,
  async build({ client }) {
    const p = await readPoll(client);
    if (!p.week) return { sections: [{ title: 'Pesquisa encomendada pelo governo', rows: [{ label: 'Resultado', value: 'ainda sem pesquisa' }] }] };
    const sections: PanelSection[] = MUNICIPALITIES.filter((r) => p.cells[r]).map((r) => ({
      title: `${regionLabel(r)} (pesquisa do governo, ${p.week})`,
      rows: POLL_BANDS.filter((b) => p.cells[r]![b] !== undefined).map((b) => ({ label: BAND_LABEL[b]!, value: fmtApproval(p.cells[r]![b]!) })),
    }));
    return { sections };
  },
};

export const DEFAULT_GOV_VIEWS: Readonly<Record<(typeof VIEW_ORDER)[number], GovView>> = { summary, fiscal, bills, people, poll };
