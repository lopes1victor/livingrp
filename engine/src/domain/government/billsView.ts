import type { GovPanelBlock } from '../../bridge/contract.js';
import { AREA_LABEL, authorOf, BILL_EVENT_TEXT, clip, forecastOf, partiesWithSeats, partyLinesOf, TAX_LABEL, weekFacts, type Author, type TaxWeek } from './dashboard.js';
import { AREAS, type Area, type GovOptions } from './options.js';
import { fmtBps, fmtDate, fmtMoney, spendingBillOptions, taxBillOption, treasuryBalance, type GovView, type PanelOption, type PanelSection } from './panel.js';
import { latestFiscal, type BillEffect, type FiscalState } from './vote.js';
import { describePolicyEffect, LAW_AREAS, policySpec } from './lawCatalog.js';
import { policyBillOptions, policySection } from './lawPanel.js';
import { policySnapshot } from './policy.js';
import { weekOf } from '../economy/weeks.js';
import { crisisMarker, crisisTaxRefBps, taxBaseFactorBps, unresponsiveTaxBase } from './crisis.js';
import { applyBps } from './math.js';

/**
 * Visão Projetos do painel (ADR 0011 §5.2): projetos em votação, com autor (nome, cargo e partido),
 * prazo e orientação das bancadas; depois da sessão, placar e voto nominal. Isso é o público. A
 * previsão de voto (por partido e por deputado, só com os termos públicos da função S: dashboard.ts,
 * forecastOf) vai SÓ ao governador em exercício; quem só lê recebe a orientação (`lines`) e nada de
 * contagem prevista. Nenhum termo da conta, carma ou reputação aparece. Só leitura (SELECT); as
 * opções de ação só vão ao governador.
 *
 * Gabinete v2: cada projeto vem também com tema, resumo de uma linha, objetivo em texto simples,
 * valor principal da proposta, áreas afetadas e efeitos esperados. Tudo sai do tipo e dos parâmetros
 * do projeto, da lei vigente e das bases reais da última semana fechada; o que não dá para calcular
 * fica de fora.
 */

const AREA_SHORT: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };
const VOTE_TEXT: Record<string, string> = { yes: 'Sim', no: 'Não', abstain: 'Abstenção' };
const STATUS_TEXT: Record<string, string> = {
  voting: 'em votação',
  passed: 'aprovado, aguarda sanção',
  rejected: 'rejeitado',
  enacted: 'sancionado',
  vetoed: 'vetado',
};
const POSITION_TEXT = (p: number | null) => (p === null ? 'sem posição' : p > 0 ? 'a favor' : p < 0 ? 'contra' : 'neutro');

export function describeEffect(e: BillEffect): string {
  if (e.kind === 'set_tax_rate') return `${e.tax === 'income' ? 'Imposto de renda' : 'Imposto de consumo'} para ${fmtBps(e.rate_bps)}`;
  if (e.kind === 'set_spending_total') return `Gasto semanal total em ${fmtMoney(e.weekly_cents)}`;
  if (e.kind === 'set_policy_param') return describePolicyEffect(e);
  return `Fatias: ${AREAS.map((a) => `${AREA_SHORT[a]} ${fmtBps(e.shares_bps[a])}`).join(', ')}`;
}

/** "Nome (Partido)" / "Bancada X" para o texto do menu. */
export const authorText = (a: Author) => (a.party && !a.name.includes(a.party) ? `${a.name} (${a.party})` : a.name);

const signedMoney = (c: number) => (c > 0 ? `+${fmtMoney(c)}` : fmtMoney(c));
/** base × bps / 10000, truncado (mesma regra de arredondamento do imposto). */
const ofBps = (base: number, bps: number) => Number((BigInt(base) * BigInt(bps)) / 10_000n);

/**
 * Arrecadação estimada de um imposto com a alíquota proposta. Fora da crise, linear na base da última
 * semana. Na crise (revisão do PR 113, B5), a mesma curva do fechamento: a base gravada já respondeu à
 * alíquota daquela semana, então volta à base sem resposta e aplica o fator da alíquota nova.
 */
export function estimateRevenue(
  tax: 'income' | 'consumption',
  base: number,
  baseRateBps: number,
  rateBps: number,
  baseWeek: string,
  crisis: { first_week: string } | null,
): { cents: number; factor_bps: number; ref_bps: number } {
  const ref = crisisTaxRefBps(tax);
  if (!crisis) return { cents: ofBps(base, rateBps), factor_bps: 10_000, ref_bps: ref };
  const raw = unresponsiveTaxBase(tax, base, baseRateBps, baseWeek, crisis.first_week);
  const f = taxBaseFactorBps(rateBps, ref);
  return { cents: ofBps(applyBps(raw, f), rateBps), factor_bps: f, ref_bps: ref };
}

type BillItem = Extract<GovPanelBlock, { kind: 'bills' }>['items'][number];
type Detail = Pick<BillItem, 'theme' | 'category' | 'summary' | 'objective' | 'proposal' | 'areas' | 'expected'>;

/**
 * Tema, resumo, objetivo e efeitos de um projeto, só a partir dos efeitos, da lei vigente (`now`, só
 * para projeto aberto: num projeto já votado o "de" seria a lei de hoje, não a da época) e das bases
 * da última semana fechada (`last`).
 */
/** Nomes (deputado + voto) somados entre os projetos do `data`; cada nome são ~5 nós na ponte. */
export const ROLL_BUDGET = 240;

export function billDetail(
  effects: readonly BillEffect[],
  now: FiscalState | null,
  o: Pick<GovOptions, 'taxMinBps' | 'taxMaxBps'>,
  last: { week: string; tax: TaxWeek | null; revenue: number; spend: number } | null,
  /** Modo crise ligado: a base responde à alíquota (Laffer, crisis.ts taxBaseFactorBps). */
  crisis: { first_week: string } | null = null,
): Detail {
  const e = effects[0];
  if (!e) return {};
  const objective: string[] = [];
  const expected: string[] = [];
  const out: Detail = {};
  if (e.kind === 'set_tax_rate') {
    const label = TAX_LABEL[e.tax];
    const from = now ? (e.tax === 'income' ? now.income_tax_bps : now.consumption_tax_bps) : undefined;
    out.theme = label;
    out.category = 'tax';
    out.summary = from !== undefined ? `${label}: ${fmtBps(from)} → ${fmtBps(e.rate_bps)}` : `${label} para ${fmtBps(e.rate_bps)}`;
    objective.push(
      from !== undefined && from !== e.rate_bps
        ? `${from > e.rate_bps ? 'Reduz' : 'Aumenta'} a alíquota do ${label.toLowerCase()} de ${fmtBps(from)} para ${fmtBps(e.rate_bps)}.`
        : `Fixa a alíquota do ${label.toLowerCase()} em ${fmtBps(e.rate_bps)}.`,
    );
    out.proposal = { label: 'Alíquota proposta', unit: 'bps', value: e.rate_bps, ...(from !== undefined ? { from } : {}), min: o.taxMinBps, max: o.taxMaxBps };
    out.areas = [e.tax === 'income' ? 'Trabalhadores (massa salarial)' : 'Consumo das famílias', 'Receita do estado'];
    const t = last?.tax;
    if (last && t && from !== undefined) {
      const base = e.tax === 'income' ? t.income_base : t.consumption_base;
      const today = e.tax === 'income' ? t.income : t.consumption;
      const est = estimateRevenue(e.tax, base, e.tax === 'income' ? t.income_bps : t.consumption_bps, e.rate_bps, last.week, crisis);
      expected.push(clip(`Arrecadação estimada: ${fmtMoney(est.cents)} por semana (${signedMoney(est.cents - today)} vs ${last.week}).`, 120));
      if (est.factor_bps < 10_000) {
        expected.push(clip(`Na crise a base encolhe com o imposto acima de ${fmtBps(est.ref_bps)}: a estimativa conta com ${fmtBps(est.factor_bps)} da base.`, 120));
      }
      if (e.tax === 'income' ? t.income_capped : t.consumption_capped) expected.push('Estimativa sem o teto: em parte da população o imposto já bate no limite da renda.');
    }
  } else if (e.kind === 'set_spending_total') {
    const from = now?.spending_weekly_cents;
    out.theme = 'Gasto total';
    out.category = 'spending';
    out.summary = from !== undefined ? `Gasto semanal: ${fmtMoney(from)} → ${fmtMoney(e.weekly_cents)}` : `Gasto semanal em ${fmtMoney(e.weekly_cents)}`;
    objective.push(
      from !== undefined
        ? `Muda o gasto semanal do estado de ${fmtMoney(from)} para ${fmtMoney(e.weekly_cents)}, mantendo a fatia de cada área.`
        : `Fixa o gasto semanal do estado em ${fmtMoney(e.weekly_cents)}, mantendo a fatia de cada área.`,
    );
    out.proposal = { label: 'Gasto semanal proposto', unit: 'cents', value: e.weekly_cents, ...(from !== undefined ? { from } : {}) };
    out.areas = AREAS.map((a) => AREA_LABEL[a]);
    if (last && from !== undefined) {
      expected.push(clip(`Despesa: ${signedMoney(e.weekly_cents - from)} por semana.`, 120));
      expected.push(clip(`Resultado de ${last.week} com este gasto: ${fmtMoney(last.revenue - e.weekly_cents)} (foi ${fmtMoney(last.revenue - last.spend)}).`, 120));
    }
  } else if (e.kind === 'set_policy_param') {
    // Lei da Leva 1 (ADR 0014): sem categoria nem valor de proposta (o contrato v0.5 só conhece
    // imposto, gasto e fatias); o resumo e o objetivo dizem o parâmetro, o escopo e o valor.
    const s = policySpec(e.param);
    out.theme = s ? LAW_AREAS.find((a) => a.key === s.area)?.label ?? 'Lei' : 'Lei';
    out.summary = clip(describePolicyEffect(e), 120);
    objective.push(clip(`${describePolicyEffect(e)}, a partir da próxima semana fiscal.`, 120));
    if (s) out.areas = [s.label];
  } else {
    out.theme = 'Orçamento por área';
    out.category = 'budget';
    const changed = now ? AREAS.filter((a) => now.shares_bps[a] !== e.shares_bps[a]) : [...AREAS];
    out.summary = clip(
      now
        ? changed.length
          ? changed.map((a) => `${AREA_SHORT[a]} ${fmtBps(now.shares_bps[a])} → ${fmtBps(e.shares_bps[a])}`).join(', ')
          : 'Mesmas fatias da lei vigente'
        : AREAS.map((a) => `${AREA_SHORT[a]} ${fmtBps(e.shares_bps[a])}`).join(', '),
      120,
    );
    objective.push('Redistribui o gasto semanal entre as áreas, sem mudar o total.');
    out.areas = changed.map((a) => AREA_LABEL[a]);
    if (now) {
      for (const a of changed.slice(0, 4)) {
        const d = ofBps(now.spending_weekly_cents, e.shares_bps[a]) - ofBps(now.spending_weekly_cents, now.shares_bps[a]);
        expected.push(clip(`${AREA_LABEL[a]}: ${signedMoney(d)} por semana (${fmtBps(now.shares_bps[a])} → ${fmtBps(e.shares_bps[a])}).`, 120));
      }
    }
  }
  if (effects.length > 1) objective.push(clip(`Também: ${effects.slice(1).map(describeEffect).join('; ')}.`, 120));
  objective.push('Vale na semana seguinte à sanção, se a Assembleia aprovar e o governador sancionar.');
  out.objective = objective.slice(0, 4).map((s) => clip(s, 120));
  if (expected.length) out.expected = expected.slice(0, 4);
  if (out.areas && out.areas.length === 0) delete out.areas;
  return out;
}

interface BillView {
  number: number;
  title: string;
  author_ref: string;
  effects: BillEffect[];
  status: 'voting' | 'passed' | 'rejected' | 'enacted' | 'vetoed';
  governor_position: number | null;
  voting_deadline_virtual: Date;
  sanction_deadline_virtual: Date | null;
  created_virtual: Date;
}

const BILL_COLS = 'number, title, author_ref, effects, status, governor_position, voting_deadline_virtual, sanction_deadline_virtual, created_virtual';
type Tally = { yes: number; no: number; abstain: number };

export const billsView: GovView = {
  title: 'Projetos',
  public: true,
  async build({ client, inOffice, law, governorMandateId, virtualTime }) {
    const open = await client.query<BillView>(`SELECT ${BILL_COLS} FROM bills WHERE status IN ('voting', 'passed') ORDER BY number LIMIT 4`);
    const closed = await client.query<BillView>(`SELECT ${BILL_COLS} FROM bills WHERE status IN ('rejected', 'enacted', 'vetoed') ORDER BY number DESC LIMIT 8`);
    const parties = await partiesWithSeats(client);
    const pname = new Map(parties.map((p) => [p.code, p.name]));
    const ref = await latestFiscal(client).catch(() => null);
    const treasury = await treasuryBalance(client);
    // A estimativa com a última semana fechada (arrecadação, resultado) é número do tesouro: só para o
    // governador. Quem só lê recebe os efeitos que saem da lei vigente (pública), sem o ledger.
    const lastWeek = inOffice ? ((await weekFacts(client, treasury.accountId, 1))[0] ?? null) : null;
    const crisis = lastWeek && law.fiscalCrisis ? await crisisMarker(client) : null;
    // Teto de nomes (previsão por deputado + voto nominal) somado entre os projetos, para o `data`
    // ficar bem abaixo do limite de nós da ponte (MAX_DATA_NODES = 4000) mesmo com assembleia maior.
    // Os projetos em votação vêm primeiro e ficam com a lista; o placar por partido sempre vai.
    let rollLeft = ROLL_BUDGET;
    const roll = <T,>(list: readonly T[]): T[] => {
      const out = list.slice(0, Math.min(40, rollLeft));
      rollLeft -= out.length;
      return out;
    };
    const sections: PanelSection[] = [];
    const options: PanelOption[] = [];
    const items: BillItem[] = [];

    // Voto nominal lido uma vez por projeto (a lista e a seção de texto usam o mesmo).
    const nominalCache = new Map<number, { name: string; party_code: string | null; vote: 'yes' | 'no' | 'abstain' }[]>();
    const nominal = async (n: number) => {
      const hit = nominalCache.get(n);
      if (hit) return hit;
      const rows = (
        await client.query<{ name: string; party_code: string | null; vote: 'yes' | 'no' | 'abstain' }>(
          `SELECT btrim(c.first_name || ' ' || c.last_name) AS name, m.party_code, v.vote
             FROM bill_votes v JOIN bills x ON x.id = v.bill_id JOIN citizens c ON c.id = v.deputy_citizen_id JOIN mandates m ON m.id = v.mandate_id
            WHERE x.number = $1 ORDER BY m.office_code`,
          [n],
        )
      ).rows;
      nominalCache.set(n, rows);
      return rows;
    };
    const eventsOf = async (n: number) =>
      (
        await client.query<{ t: Date; status: string }>(
          `SELECT e.virtual_time AS t, e.status FROM bill_events e JOIN bills b ON b.id = e.bill_id WHERE b.number = $1 ORDER BY e.virtual_time, e.seq LIMIT 8`,
          [n],
        )
      ).rows;

    for (const b of [...open.rows, ...closed.rows]) {
      const isOpen = b.status === 'voting' || b.status === 'passed';
      const author = await authorOf(client, b.author_ref, parties);
      const votes = b.status === 'voting' ? [] : await nominal(b.number);
      const tally: Tally = { yes: 0, no: 0, abstain: 0 };
      const byParty = new Map<string, Tally>();
      for (const v of votes) {
        tally[v.vote] += 1;
        const k = v.party_code ?? 'none';
        const row = byParty.get(k) ?? { yes: 0, no: 0, abstain: 0 };
        row[v.vote] += 1;
        byParty.set(k, row);
      }
      // Previsão de voto: só para o governador. A orientação das bancadas é pública e vai a todos.
      const forecast = inOffice && b.status === 'voting' && ref ? await forecastOf(client, b.effects, parties, law, ref) : null;
      const lines = b.status === 'voting' && ref ? partyLinesOf(b.effects, parties, ref) : null;
      const events = await eventsOf(b.number);
      const votedAt = events.find((e) => e.status === 'passed' || e.status === 'rejected')?.t;

      // Texto (menu do ox_lib e reserva da NUI).
      if (isOpen) {
        const rows: PanelSection['rows'] = [
          { label: 'Autor', value: clip(authorText(author), 120) },
          { label: 'Proposto em', value: fmtDate(new Date(b.created_virtual)) },
          ...b.effects.map((e, i) => ({ label: b.effects.length > 1 ? `Efeito ${i + 1}` : 'Efeito', value: clip(describeEffect(e), 120) })),
        ];
        if (b.status === 'voting') {
          rows.push({ label: 'Votação até', value: fmtDate(new Date(b.voting_deadline_virtual)) });
          rows.push({ label: 'Posição do governo', value: POSITION_TEXT(b.governor_position) });
          for (const p of lines ?? []) {
            rows.push({ label: clip(`Bancada ${p.name} (${p.seats})`, 80), value: p.line === 'favor' ? 'a favor' : p.line });
          }
          if (forecast) rows.push({ label: 'Previsão (termos públicos)', value: `${forecast.yes} sim, ${forecast.no} não, ${forecast.abstain} abstenções` });
          if (inOffice) {
            options.push({
              label: `Posição do governo no projeto ${b.number}`,
              action: 'bill.position',
              params: { bill: b.number },
              inputs: [{ name: 'position', label: 'Posição (-1 contra, 0 neutro, 1 a favor)', type: 'number', min: -1, max: 1, default: b.governor_position ?? 0 }],
            });
          }
        } else {
          rows.push({ label: 'Placar', value: scoreText(tally) });
          rows.push({ label: 'Prazo de sanção', value: b.sanction_deadline_virtual ? fmtDate(new Date(b.sanction_deadline_virtual)) : 'sem prazo' });
          if (inOffice) {
            options.push({ label: `Sancionar o projeto ${b.number}`, action: 'bill.sanction', params: { bill: b.number } });
            options.push({ label: `Vetar o projeto ${b.number}`, action: 'bill.veto', params: { bill: b.number } });
          }
        }
        sections.push({ title: clip(`Projeto ${b.number}: ${b.title} (${STATUS_TEXT[b.status]})`, 80), rows });
      }

      // Estruturado (Gabinete v2). A linha do tempo: proposta + cada mudança de status gravada.
      const timeline = [
        { date: fmtDate(new Date(b.created_virtual)), text: 'Proposto', tone: 'info' as const },
        ...events.map((e) => {
          const [what, tone] = BILL_EVENT_TEXT[e.status] ?? [e.status, 'info' as const];
          return { date: fmtDate(new Date(e.t)), text: clip(what.charAt(0).toUpperCase() + what.slice(1), 120), tone };
        }),
      ].slice(0, 8);
      items.push({
        number: b.number,
        title: clip(b.title, 120),
        status: b.status,
        status_label: STATUS_TEXT[b.status]!,
        author: { name: clip(author.name, 80), role: clip(author.role, 60), ...(author.party ? { party: clip(author.party, 40), party_key: author.party_key! } : {}) },
        effects: b.effects.slice(0, 3).map((e) => clip(describeEffect(e), 120)),
        proposed: fmtDate(new Date(b.created_virtual)),
        vote_by: fmtDate(new Date(b.voting_deadline_virtual)),
        ...(b.sanction_deadline_virtual ? { sanction_by: fmtDate(new Date(b.sanction_deadline_virtual)) } : {}),
        ...(b.governor_position !== null ? { gov_position: b.governor_position } : {}),
        ...billDetail(b.effects, isOpen ? ref : null, law, lastWeek, crisis),
        ...(votedAt ? { voted: fmtDate(new Date(votedAt)) } : {}),
        ...(governorMandateId && b.author_ref === `mandate:${governorMandateId}` ? { mine: true } : {}),
        events: timeline,
        ...(lines ? { lines: lines.slice(0, 8).map((p) => ({ ...p, name: clip(p.name, 40) })) } : {}),
        ...(forecast ? { forecast: { ...forecast, parties: forecast.parties.map((p) => ({ ...p, name: clip(p.name, 40) })), deputies: roll(forecast.deputies) } } : {}),
        ...(votes.length
          ? {
              result: {
                ...tally,
                parties: [...byParty].slice(0, 8).map(([k, t]) => ({ key: k, name: clip(pname.get(k) ?? 'sem partido', 40), ...t })),
              },
              votes: roll(votes).map((v) => ({
                name: clip(v.name, 80),
                ...(v.party_code && pname.has(v.party_code) ? { party: clip(pname.get(v.party_code)!, 40), party_key: v.party_code } : {}),
                vote: v.vote,
              })),
            }
          : {}),
      });
    }
    if (open.rows.length === 0) sections.push({ title: 'Projetos em votação', rows: [{ label: 'Em votação', value: 'nenhum projeto em votação' }] });

    // Depois da sessão: placar e voto nominal (o voto é público; a conta não).
    for (const b of [...open.rows.filter((x) => x.status === 'passed'), ...closed.rows.slice(0, 2)]) {
      const votes = await nominal(b.number);
      if (votes.length === 0) continue;
      const tally: Tally = { yes: 0, no: 0, abstain: 0 };
      for (const v of votes) tally[v.vote] += 1;
      sections.push({
        title: clip(`Voto nominal: projeto ${b.number} (${STATUS_TEXT[b.status]})`, 80),
        rows: [
          { label: 'Placar', value: scoreText(tally) },
          ...votes.slice(0, 38).map((v) => ({ label: clip(`${v.name} (${v.party_code ? (pname.get(v.party_code) ?? v.party_code) : 'sem partido'})`, 80), value: VOTE_TEXT[v.vote] ?? v.vote })),
        ],
      });
    }

    if (inOffice) {
      options.push(taxBillOption('income', ref?.income_tax_bps, law), taxBillOption('consumption', ref?.consumption_tax_bps, law));
      options.push(...spendingBillOptions(ref));
    }
    // Leva 1 do ADR 0014 (§4.6): "propor lei por área", só com LW_LAWS_L1_ENABLED. O vigente é o do
    // estado (a região sem lei própria lê o estadual); a seção mostra faixa, vigente e inicial.
    if (inOffice && law.laws) {
      const state = await policySnapshot(client, weekOf(virtualTime).period, null, law.laws.seeds);
      sections.unshift(policySection(state, law.laws.seeds));
      options.push(...policyBillOptions(state));
    }
    const total = parties.reduce((s, p) => s + p.seats, 0);
    const blocks: GovPanelBlock[] = [
      { kind: 'bills', title: 'Projetos de lei', items },
      { kind: 'seats', title: 'Assembleia legislativa', total, items: parties.map((p) => ({ key: p.code, name: clip(p.name, 40), seats: p.seats })) },
    ];
    return { sections: sections.slice(0, 8), options: options.slice(0, 20), data: { view: 'bills', blocks } };
  },
};

function scoreText(t: Tally): string {
  return `${t.yes} sim, ${t.no} não, ${t.abstain} abstenções`;
}
