import { GovReject, intParam, type GovActionDef, type GovRegistry } from './actions.js';
import { crisisMarker, crisisState, currentRating, issueWeekFor, marketRateBps, type CrisisState, type Grade, type Outlook } from './crisis.js';
import { fmtBps, fmtDate, fmtMoney, type GovView, type PanelOption, type PanelSection, type PanelViewContext } from './panel.js';

/**
 * Estado quebrado no painel do governador (LW_GOV_FISCAL_CRISIS): só acrescenta. Resumo ganha a
 * seção "Contas do estado"; Fiscal ganha "Dívida e nota" e a ação `debt.issue`. As visões de
 * panel.ts ficam como estão: o embrulho chama a original e junta as seções (até o limite de 8).
 * Se a visão devolver `data.blocks` (painel com indicadores), entra um bloco `kpis` opcional.
 * Tudo só para o governador (as duas visões não são públicas).
 */

const GRADE_LABEL: Record<Grade, string> = { A: 'A', 'B+': 'B+', B: 'B', 'B-': 'B-', C: 'C', D: 'D' };
const OUTLOOK_LABEL: Record<Outlook, string> = { positive: 'positiva', stable: 'estável', negative: 'negativa' };
const MAX_SECTIONS = 8;

export const ratingLabel = (r: { grade: Grade; outlook: Outlook } | null) => (r ? `${GRADE_LABEL[r.grade]}, perspectiva ${OUTLOOK_LABEL[r.outlook]}` : 'sem nota');
const days = (n: number) => (n === 1 ? '1 dia' : `${n} dias`);

/** Teto de uma emissão e da soma emitida na semana: 10 semanas da receita de referência, em dólares. */
export const issueMaxDollars = (s: Pick<CrisisState, 'marker'>) => Math.min(999_999_999, Math.floor(s.marker.revenue_ref_cents / 10));

function summarySection(s: CrisisState): PanelSection {
  return {
    title: 'Contas do estado',
    rows: [
      { label: 'Caixa', value: fmtMoney(s.cash_cents) },
      { label: 'Dívida pública', value: fmtMoney(s.debt_cents) },
      { label: 'Juros por semana', value: fmtMoney(s.interest_week_cents) },
      { label: 'Nota de crédito', value: ratingLabel(s.rating) },
      { label: 'Saúde fiscal', value: `${s.health} de 100` },
      { label: 'Atrasados', value: fmtMoney(s.payroll_open_cents + s.supplier_overdue_cents) },
      {
        label: 'Folha atrasada',
        value: s.payroll_open_cents > 0 ? `${fmtMoney(s.payroll_open_cents)} (${days(s.payroll_max_days)})` : 'em dia',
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
      { label: 'Taxa de títulos novos', value: marketClosed || !s.rating ? 'mercado fechado' : `${fmtBps(marketRateBps(s.rating))} por semana` },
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
async function patchCrisisWeeks(ctx: PanelViewContext, sections: PanelSection[]): Promise<PanelSection[]> {
  const weeks = new Map(
    (
      await ctx.client.query<{ week: string; detail: { revenue: number; interest: number; bonds_cash: number; paid_cents: number } }>(
        'SELECT week, detail FROM gov_crisis_weeks ORDER BY week DESC LIMIT 16',
      )
    ).rows.map((r) => [r.week, r.detail]),
  );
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

function pushKpis(out: Built, s: CrisisState): void {
  const blocks = out.data?.blocks;
  if (!Array.isArray(blocks)) return;
  blocks.push({
    kind: 'kpis',
    title: 'Contas do estado',
    items: [
      { key: 'cash', label: 'Caixa', unit: 'cents', value: s.cash_cents, good: s.cash_cents >= 0 },
      { key: 'debt', label: 'Dívida pública', unit: 'cents', value: s.debt_cents },
      { key: 'fiscal_health', label: 'Saúde fiscal', unit: 'points', value: s.health, good: s.health >= 50, note: ratingLabel(s.rating) },
      { key: 'arrears', label: 'Atrasados', unit: 'cents', value: s.payroll_open_cents + s.supplier_overdue_cents, good: false },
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
      const base = await patchCrisisWeeks(ctx, out.sections);
      const sections = base.length < MAX_SECTIONS ? [...base, add.section] : base;
      pushKpis(out, s);
      return { ...out, sections, ...(add.options?.length ? { options: [...(out.options ?? []), ...add.options] } : {}) };
    },
  };
}

/**
 * `debt.issue`: o governador emite títulos (valor em dólares inteiros). A taxa é a de mercado da
 * nota atual (gravada no título); o dinheiro entra no fechamento da semana. Nota D: mercado fechado.
 */
export const debtIssue: GovActionDef = {
  mutating: true,
  governorOnly: true,
  view: 'fiscal',
  async run({ client, params, eventId, causedBy, virtualTime }) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:bonds'))`);
    const marker = await crisisMarker(client);
    const rating = await currentRating(client);
    if (!marker || !rating) throw new GovReject('wrong_phase', 'Não há mercado de títulos do estado agora. Nada foi alterado.');
    if (rating.grade === 'D') throw new GovReject('wrong_phase', 'Mercado fechado: com nota D, ninguém compra títulos do estado. Nada foi alterado.');
    const max = issueMaxDollars({ marker });
    const dollars = intParam(params, 'amount', 1, max);
    const week = issueWeekFor(virtualTime, marker);
    const issued = Number(
      (await client.query<{ s: string }>('SELECT coalesce(sum(principal_cents), 0) AS s FROM gov_bonds WHERE issued_week = $1 AND series <> $2', [week, 'seed'])).rows[0]!.s,
    );
    if (issued + dollars * 100 > max * 100) {
      throw new GovReject('out_of_range', `O teto de emissão da semana é ${fmtMoney(max * 100)} (já emitido: ${fmtMoney(issued)}). Nada foi alterado.`);
    }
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
        if (ctx.inOffice && s.rating && s.rating.grade !== 'D') {
          const max = issueMaxDollars(s);
          options.push({
            label: `Emitir títulos (${fmtBps(marketRateBps(s.rating))} por semana)`,
            action: 'debt.issue',
            params: {},
            inputs: [{ name: 'amount', label: `Valor em dólares (até ${fmtMoney(max * 100)} por semana)`, type: 'number', min: 1, max }],
          });
        }
        return { section: debtSection(s), options };
      }),
    );
  }
  gov.registerAction('debt.issue', debtIssue);
  return gov;
}
