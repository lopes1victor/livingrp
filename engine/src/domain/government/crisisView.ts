import { GovReject, intParam, type GovActionDef, type GovRegistry } from './actions.js';
import { crisisState, marketRateBps, openIssueWeek, type CrisisState, type Grade, type Outlook } from './crisis.js';
import { shortWeek } from './dashboard.js';
import { fmtBps, fmtDate, fmtMoney, type GovView, type PanelOption, type PanelSection, type PanelViewContext } from './panel.js';

/**
 * Estado quebrado no painel do governador (LW_GOV_FISCAL_CRISIS): só acrescenta. Resumo ganha a
 * seção "Contas do estado"; Fiscal ganha "Dívida e nota" e a ação `debt.issue`. As visões de
 * panel.ts ficam como estão: o embrulho chama a original e junta as seções (até o limite de 8).
 * Se a visão devolver `data.blocks` (Gabinete v2), entra o bloco `kpis` "Crise fiscal" e as semanas
 * fechadas em modo crise ganham a despesa de verdade (contas pagas + juros) nos indicadores e nos
 * gráficos de despesa e resultado (sem gov:spend nessas semanas, a v2 mostraria zero).
 * Tudo só para o governador (as duas visões não são públicas).
 */

const GRADE_LABEL: Record<Grade, string> = { A: 'A', 'B+': 'B+', B: 'B', 'B-': 'B-', C: 'C', D: 'D' };
const OUTLOOK_LABEL: Record<Outlook, string> = { positive: 'positiva', stable: 'estável', negative: 'negativa' };
const MAX_SECTIONS = 8;

export const ratingLabel = (r: { grade: Grade; outlook: Outlook } | null) => (r ? `${GRADE_LABEL[r.grade]}, perspectiva ${OUTLOOK_LABEL[r.outlook]}` : 'sem nota');
const days = (n: number) => (n === 1 ? '1 dia' : `${n} dias`);

/**
 * Quanto ainda cabe emitir até a próxima revisão da nota, em dólares: o teto da nota (ISSUE_CAP_WEEKS
 * semanas da receita atual) menos o já emitido desde a revisão em vigor. Zero com D.
 */
export const issueMaxDollars = (s: Pick<CrisisState, 'issue_cap_cents' | 'issued_since_review_cents'>) =>
  Math.min(999_999_999, Math.max(0, Math.floor((s.issue_cap_cents - s.issued_since_review_cents) / 100)));
const GRADE_READ: Record<keyof Omit<CrisisState['reads'], 'target'>, string> = { deficit: 'déficit', interest: 'juros', debt: 'estoque', liquidity: 'atrasados' };
/** "C (déficit, juros)": a nota-alvo e as leituras que a puxam para baixo. */
const targetLabel = (s: CrisisState) => {
  const worst = (Object.keys(GRADE_READ) as Array<keyof typeof GRADE_READ>).filter((k) => s.reads[k] === s.reads.target).map((k) => GRADE_READ[k]);
  return `${GRADE_LABEL[s.reads.target]} (${worst.join(', ')})`;
};

function summarySection(s: CrisisState): PanelSection {
  return {
    title: 'Contas do estado',
    rows: [
      { label: 'Caixa', value: fmtMoney(s.cash_cents) },
      { label: 'Dívida pública', value: fmtMoney(s.debt_cents) },
      { label: 'Juros por semana', value: fmtMoney(s.interest_week_cents) },
      { label: 'Déficit por semana', value: s.deficit_cents > 0 ? fmtMoney(s.deficit_cents) : `superávit de ${fmtMoney(-s.deficit_cents)}` },
      { label: 'Nota de crédito', value: ratingLabel(s.rating) },
      { label: 'Saúde fiscal', value: `${s.health} de 100` },
      { label: 'Atrasados', value: fmtMoney(s.payroll_overdue_cents + s.supplier_overdue_cents) },
      {
        label: 'Folha atrasada',
        value: s.payroll_overdue_cents > 0 ? `${fmtMoney(s.payroll_overdue_cents)} (${days(s.payroll_max_days)})` : 'em dia',
      },
      {
        label: 'Fornecedores vencidos',
        value: s.supplier_overdue_cents > 0 ? `${fmtMoney(s.supplier_overdue_cents)} (até ${days(s.supplier_max_days)})` : 'em dia',
      },
    ],
  };
}

function debtSection(s: CrisisState): PanelSection {
  const marketClosed = s.rating?.grade === 'D';
  return {
    title: 'Dívida e nota',
    rows: [
      { label: 'Estoque de títulos', value: fmtMoney(s.debt_cents) },
      { label: 'Taxa média', value: `${fmtBps(s.avg_rate_bps)} por semana` },
      { label: 'Juros por semana', value: fmtMoney(s.interest_week_cents) },
      { label: 'Nota de crédito', value: ratingLabel(s.rating) },
      { label: 'Próxima revisão da nota', value: s.rating ? fmtDate(s.rating.next_review_virtual) : 'sem data' },
      { label: 'Nota que os números pedem hoje', value: targetLabel(s) },
      { label: 'Taxa de títulos novos', value: marketClosed || !s.rating ? 'mercado fechado' : `${fmtBps(marketRateBps(s.rating))} por semana` },
      { label: 'Emissão possível até a revisão', value: marketClosed || !s.rating ? 'nenhuma' : fmtMoney(issueMaxDollars(s) * 100) },
      { label: 'Limite do cheque especial', value: fmtMoney(-s.marker.overdraft_limit_cents) },
      { label: 'Contas a pagar abertas', value: fmtMoney(s.payroll_open_cents + s.supplier_open_cents) },
    ],
  };
}

type Built = Awaited<ReturnType<GovView['build']>> & { data?: { blocks?: unknown[] } };

/**
 * Nas semanas fechadas em modo crise não há gov:spend: a despesa é o que o tesouro pagou (contas e
 * juros). Corrige as linhas de despesa e saldo das visões originais para essas semanas.
 */
async function crisisWeeks(ctx: PanelViewContext): Promise<Map<string, CrisisWeek>> {
  return new Map(
    (await ctx.client.query<{ week: string; detail: CrisisWeek }>('SELECT week, detail FROM gov_crisis_weeks ORDER BY week DESC LIMIT 26')).rows.map((r) => [
      r.week,
      r.detail,
    ]),
  );
}

function patchCrisisWeeks(weeks: Map<string, CrisisWeek>, sections: PanelSection[]): PanelSection[] {
  if (weeks.size === 0) return sections;
  return sections.map((sec) => ({
    ...sec,
    rows: sec.rows.map((row) => {
      const spent = /^Despesa da semana (\d{4}-W\d{2})$/.exec(row.label);
      if (spent && weeks.has(spent[1]!)) {
        const d = weeks.get(spent[1]!)!;
        return { ...row, value: fmtMoney(d.paid_cents + d.interest) };
      }
      const d = weeks.get(row.label);
      if (d && sec.title.startsWith('Últimas semanas')) {
        const out = d.paid_cents + d.interest;
        return { ...row, value: `${fmtMoney(d.revenue)} / ${fmtMoney(out)} / ${fmtMoney(d.revenue + d.bonds_cash - out)}` };
      }
      return row;
    }),
  }));
}

type CrisisWeek = { revenue: number; interest: number; bonds_cash: number; paid_cents: number };
type Point = { x: string; v: number };
type Kpi = { key: string; value?: number; prev?: number; trend?: Point[] };
type Block = { kind: string; items?: Kpi[]; lines?: Array<{ key: string; points: Point[] }> };

/**
 * Gabinete v2 (`data.blocks`): nas semanas da crise, a despesa da v2 (gov:spend) é zero. Troca a
 * despesa pelo que o tesouro pagou (contas + juros) e o resultado por receita menos isso, nos
 * indicadores `spend`/`result` (valor, anterior e tendência) e nas linhas `spend` dos gráficos.
 */
function patchCrisisBlocks(blocks: unknown[], weeks: Map<string, CrisisWeek>): void {
  const out = new Map([...weeks].map(([w, d]) => [shortWeek(w), d.paid_cents + d.interest]));
  if (out.size === 0) return;
  const fix = (key: string, pts: Point[]) =>
    pts.map((p) => {
      const o = out.get(p.x);
      if (o === undefined) return p;
      // Semana da crise: não há gov:spend (a despesa da v2 é 0), então o resultado da v2 é a receita.
      return { ...p, v: key === 'spend' ? o : p.v - o };
    });
  for (const b of blocks as Block[]) {
    if (b.kind === 'kpis') {
      for (const it of b.items ?? []) {
        if ((it.key !== 'spend' && it.key !== 'result') || !it.trend?.length) continue;
        const before = it.trend;
        it.trend = fix(it.key, before);
        if (it.value !== undefined && it.value === before.at(-1)!.v) it.value = it.trend.at(-1)!.v;
        if (it.prev !== undefined && before.length >= 2 && it.prev === before.at(-2)!.v) it.prev = it.trend.at(-2)!.v;
      }
    } else if (b.kind === 'series') {
      for (const l of b.lines ?? []) if (l.key === 'spend' || l.key === 'result') l.points = fix(l.key, l.points);
    }
  }
}

function pushKpis(out: Built, s: CrisisState, weeks: Map<string, CrisisWeek>): void {
  const blocks = out.data?.blocks;
  if (!Array.isArray(blocks)) return;
  patchCrisisBlocks(blocks, weeks);
  blocks.push({
    kind: 'kpis',
    title: 'Crise fiscal',
    items: [
      { key: 'cash', label: 'Caixa', unit: 'cents', value: s.cash_cents, good: 'up', note: `limite ${fmtMoney(-s.marker.overdraft_limit_cents)}` },
      { key: 'debt', label: 'Dívida pública', unit: 'cents', value: s.debt_cents },
      { key: 'interest', label: 'Juros por semana', unit: 'cents', value: s.interest_week_cents, good: 'down' },
      { key: 'deficit', label: 'Déficit por semana', unit: 'cents', value: s.deficit_cents, good: 'down', note: 'custeio + juros - receita' },
      { key: 'fiscal_health', label: 'Saúde fiscal', unit: 'points', value: s.health, good: 'up', note: ratingLabel(s.rating) },
      { key: 'arrears', label: 'Atrasados', unit: 'cents', value: s.payroll_overdue_cents + s.supplier_overdue_cents, good: 'down' },
    ],
  });
}

function wrap(view: GovView, extra: (s: CrisisState, ctx: PanelViewContext, out: Built) => { section: PanelSection; options?: PanelOption[] }): GovView {
  return {
    ...view,
    async build(ctx) {
      const out = (await view.build(ctx)) as Built;
      const s = await crisisState(ctx.client, ctx.virtualTime);
      if (!s) return out;
      const add = extra(s, ctx, out);
      const weeks = await crisisWeeks(ctx);
      const base = patchCrisisWeeks(weeks, out.sections);
      const sections = base.length < MAX_SECTIONS ? [...base, add.section] : base;
      pushKpis(out, s, weeks);
      return { ...out, sections, ...(add.options?.length ? { options: [...(out.options ?? []), ...add.options] } : {}) };
    },
  };
}

/**
 * `debt.issue`: o governador emite títulos (valor em dólares inteiros). A taxa é a de mercado da
 * nota atual (gravada no título); o dinheiro entra no fechamento da semana. Nota D: mercado fechado.
 * A soma desde a última revisão tem o teto da nota (ISSUE_CAP_WEEKS). Trava `gov:treasury`, o lock
 * do fechamento: a emissão nunca cai no meio de um fechamento, e se a semana corrente já fechou
 * (a virada da semana virtual vem antes do fechamento) o título entra na semana aberta seguinte.
 */
export const debtIssue: GovActionDef = {
  mutating: true,
  governorOnly: true,
  view: 'fiscal',
  async run({ client, params, eventId, causedBy, virtualTime }) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:treasury'))`);
    const s = await crisisState(client, virtualTime);
    const rating = s?.rating;
    if (!s || !rating) throw new GovReject('wrong_phase', 'Não há mercado de títulos do estado agora. Nada foi alterado.');
    if (rating.grade === 'D') throw new GovReject('wrong_phase', 'Mercado fechado: com nota D, ninguém compra títulos do estado. Nada foi alterado.');
    const max = issueMaxDollars(s);
    if (max < 1) {
      throw new GovReject(
        'out_of_range',
        `O teto de emissão da nota ${GRADE_LABEL[rating.grade]} até a próxima revisão (${fmtMoney(s.issue_cap_cents)}) já foi usado. Nada foi alterado.`,
      );
    }
    const dollars = intParam(params, 'amount', 1, 999_999_999);
    if (dollars > max) {
      throw new GovReject(
        'out_of_range',
        `Até a próxima revisão da nota cabem ${fmtMoney(max * 100)} (teto ${fmtMoney(s.issue_cap_cents)}, já emitido ${fmtMoney(s.issued_since_review_cents)}). Nada foi alterado.`,
      );
    }
    const week = await openIssueWeek(client, virtualTime, s.marker);
    const rate = marketRateBps(rating);
    await client.query(
      `INSERT INTO gov_bonds (series, principal_cents, rate_bps_week, grade, issued_week, issued_virtual, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [`${week.toLowerCase()}.${eventId}`, dollars * 100, rate, rating.grade, week, virtualTime, causedBy],
    );
    return { text: `Títulos emitidos: ${fmtMoney(dollars * 100)} a ${fmtBps(rate)} por semana. O dinheiro entra no fechamento de ${week}.` };
  },
};

/** Acrescenta a crise ao painel (Resumo, Fiscal e a ação `debt.issue`). */
export function withFiscalCrisis(gov: GovRegistry): GovRegistry {
  const summary = gov.views.get('summary');
  const fiscal = gov.views.get('fiscal');
  if (summary) gov.setView('summary', wrap(summary, (s) => ({ section: summarySection(s) })));
  if (fiscal) {
    gov.setView(
      'fiscal',
      wrap(fiscal, (s, ctx) => {
        const options: PanelOption[] = [];
        const max = issueMaxDollars(s);
        if (ctx.inOffice && s.rating && s.rating.grade !== 'D' && max >= 1) {
          options.push({
            label: `Emitir títulos (${fmtBps(marketRateBps(s.rating))} por semana)`,
            action: 'debt.issue',
            params: {},
            inputs: [{ name: 'amount', label: `Valor em dólares (até ${fmtMoney(max * 100)} até a revisão)`, type: 'number', min: 1, max }],
          });
        }
        return { section: debtSection(s), options };
      }),
    );
  }
  gov.registerAction('debt.issue', debtIssue);
  return gov;
}
