import type { GovPanelBlock } from '../../bridge/contract.js';
import { authorOf, clip, forecastOf, partiesWithSeats, type Author } from './dashboard.js';
import { AREAS, type Area } from './options.js';
import { fmtBps, fmtDate, fmtMoney, spendingBillOptions, taxBillOption, type GovView, type PanelOption, type PanelSection } from './panel.js';
import { latestFiscal, type BillEffect } from './vote.js';

/**
 * Visão Projetos do painel (ADR 0011 §5.2): projetos em votação, com autor (nome, cargo e partido),
 * prazo, orientação das bancadas e a previsão de voto por partido; depois da sessão, placar e voto
 * nominal. Só o que é público: a orientação é o sinal do termo de partido (a favor, contra,
 * neutra), a previsão usa só os termos públicos da função S (dashboard.ts, forecastOf) e o voto
 * nominal é o voto; nenhum termo da conta, carma ou reputação aparece. Só leitura (SELECT); as
 * opções de ação só vão ao governador.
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
  return `Fatias: ${AREAS.map((a) => `${AREA_SHORT[a]} ${fmtBps(e.shares_bps[a])}`).join(', ')}`;
}

/** "Nome (Partido)" / "Bancada X" para o texto do menu. */
export const authorText = (a: Author) => (a.party && !a.name.includes(a.party) ? `${a.name} (${a.party})` : a.name);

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
  async build({ client, inOffice, law }) {
    const open = await client.query<BillView>(`SELECT ${BILL_COLS} FROM bills WHERE status IN ('voting', 'passed') ORDER BY number LIMIT 4`);
    const closed = await client.query<BillView>(`SELECT ${BILL_COLS} FROM bills WHERE status IN ('rejected', 'enacted', 'vetoed') ORDER BY number DESC LIMIT 2`);
    const parties = await partiesWithSeats(client);
    const pname = new Map(parties.map((p) => [p.code, p.name]));
    const ref = await latestFiscal(client).catch(() => null);
    const sections: PanelSection[] = [];
    const options: PanelOption[] = [];
    const items: Extract<GovPanelBlock, { kind: 'bills' }>['items'] = [];

    const nominal = async (n: number) =>
      (
        await client.query<{ name: string; party_code: string | null; vote: 'yes' | 'no' | 'abstain' }>(
          `SELECT btrim(c.first_name || ' ' || c.last_name) AS name, m.party_code, v.vote
             FROM bill_votes v JOIN bills x ON x.id = v.bill_id JOIN citizens c ON c.id = v.deputy_citizen_id JOIN mandates m ON m.id = v.mandate_id
            WHERE x.number = $1 ORDER BY m.office_code`,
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
      const forecast = b.status === 'voting' && ref ? await forecastOf(client, b.effects, parties, law, ref) : null;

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
          for (const p of forecast?.parties ?? []) {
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

      // Estruturado (Gabinete v2).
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
        ...(forecast ? { forecast: { ...forecast, parties: forecast.parties.map((p) => ({ ...p, name: clip(p.name, 40) })) } } : {}),
        ...(votes.length
          ? {
              result: {
                ...tally,
                parties: [...byParty].slice(0, 8).map(([k, t]) => ({ key: k, name: clip(pname.get(k) ?? 'sem partido', 40), ...t })),
              },
              votes: votes.slice(0, 40).map((v) => ({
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
    for (const b of [...open.rows.filter((x) => x.status === 'passed'), ...closed.rows]) {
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
    const total = parties.reduce((s, p) => s + p.seats, 0);
    const blocks: GovPanelBlock[] = [
      { kind: 'bills', title: 'Projetos de lei', items },
      { kind: 'seats', title: 'Assembleia legislativa', total, items: parties.map((p) => ({ key: p.code, name: clip(p.name, 40), seats: p.seats })) },
    ];
    return { sections: sections.slice(0, 8), options, data: { view: 'bills', blocks } };
  },
};

function scoreText(t: Tally): string {
  return `${t.yes} sim, ${t.no} não, ${t.abstain} abstenções`;
}
