import { AREAS, type Area } from './options.js';
import { fmtBps, fmtDate, fmtMoney, type GovView, type PanelOption, type PanelSection } from './panel.js';
import { latestFiscal, partyPrefs, partyTerm, type BillEffect } from './vote.js';

/**
 * Visão Projetos do painel (ADR 0011 §5.2): projetos em votação, com prazo e orientação das
 * bancadas; depois da sessão, placar e voto nominal. Só o que é público: a orientação é o sinal
 * do termo de partido (a favor, contra, neutra) e o voto nominal é o voto; nenhum termo da conta,
 * carma ou reputação aparece. Só leitura (SELECT); as opções de ação só vão ao governador.
 */

const AREA_SHORT: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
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

interface BillView {
  number: number;
  title: string;
  author_ref: string;
  effects: BillEffect[];
  status: string;
  governor_position: number | null;
  voting_deadline_virtual: Date;
  sanction_deadline_virtual: Date | null;
}

export const billsView: GovView = {
  title: 'Projetos',
  public: true,
  async build({ client, inOffice }) {
    const open = await client.query<BillView>(
      `SELECT number, title, author_ref, effects, status, governor_position, voting_deadline_virtual, sanction_deadline_virtual
         FROM bills WHERE status IN ('voting', 'passed') ORDER BY number LIMIT 4`,
    );
    const closed = await client.query<BillView>(
      `SELECT number, title, author_ref, effects, status, governor_position, voting_deadline_virtual, sanction_deadline_virtual
         FROM bills WHERE status IN ('rejected', 'enacted', 'vetoed') ORDER BY number DESC LIMIT 2`,
    );
    const parties = await client.query<{ code: string; name: string; seats: number }>(
      `SELECT p.code, p.name, (SELECT count(*)::int FROM mandates m WHERE m.party_code = p.code AND m.status = 'active' AND m.office_code LIKE 'state.deputy.%') AS seats
         FROM parties p ORDER BY p.position`,
    );
    const authorName = async (ref: string): Promise<string> => {
      if (ref.startsWith('party:')) return parties.rows.find((p) => p.code === ref.slice(6))?.name ?? ref.slice(6);
      return 'Governo';
    };
    const ref = open.rows.some((b) => b.status === 'voting') ? await latestFiscal(client).catch(() => null) : null;
    const sections: PanelSection[] = [];
    const options: PanelOption[] = [];

    for (const b of open.rows) {
      const rows: PanelSection['rows'] = [
        { label: 'Autor', value: await authorName(b.author_ref) },
        ...b.effects.map((e, i) => ({ label: b.effects.length > 1 ? `Efeito ${i + 1}` : 'Efeito', value: clip(describeEffect(e), 120) })),
      ];
      if (b.status === 'voting') {
        rows.push({ label: 'Votação até', value: fmtDate(new Date(b.voting_deadline_virtual)) });
        rows.push({ label: 'Posição do governo', value: POSITION_TEXT(b.governor_position) });
        for (const p of parties.rows) {
          const term = ref ? partyTerm(b.effects, ref, await partyPrefs(client, p.code)) : 0;
          rows.push({ label: `Bancada ${p.name} (${p.seats})`, value: term > 0 ? 'a favor' : term < 0 ? 'contra' : 'neutra' });
        }
        if (inOffice) {
          options.push({
            label: `Posição do governo no projeto ${b.number}`,
            action: 'bill.position',
            params: { bill: b.number },
            inputs: [{ name: 'position', label: 'Posição (-1 contra, 0 neutro, 1 a favor)', type: 'number', min: -1, max: 1, default: b.governor_position ?? 0 }],
          });
        }
      } else {
        const tally = await client.query<{ vote: string; n: number }>(
          `SELECT v.vote, count(*)::int AS n FROM bill_votes v JOIN bills x ON x.id = v.bill_id WHERE x.number = $1 GROUP BY v.vote`,
          [b.number],
        );
        rows.push({ label: 'Placar', value: scoreText(tally.rows) });
        rows.push({ label: 'Prazo de sanção', value: b.sanction_deadline_virtual ? fmtDate(new Date(b.sanction_deadline_virtual)) : 'sem prazo' });
        if (inOffice) {
          options.push({ label: `Sancionar o projeto ${b.number}`, action: 'bill.sanction', params: { bill: b.number } });
          options.push({ label: `Vetar o projeto ${b.number}`, action: 'bill.veto', params: { bill: b.number } });
        }
      }
      sections.push({ title: clip(`Projeto ${b.number}: ${b.title} (${STATUS_TEXT[b.status]})`, 80), rows });
    }
    if (open.rows.length === 0) sections.push({ title: 'Projetos em votação', rows: [{ label: 'Em votação', value: 'nenhum projeto em votação' }] });

    // Depois da sessão: placar e voto nominal (o voto é público; a conta não).
    for (const b of [...open.rows.filter((x) => x.status === 'passed'), ...closed.rows]) {
      const votes = await client.query<{ name: string; party_code: string | null; vote: string }>(
        `SELECT btrim(c.first_name || ' ' || c.last_name) AS name, m.party_code, v.vote
           FROM bill_votes v JOIN bills x ON x.id = v.bill_id JOIN citizens c ON c.id = v.deputy_citizen_id JOIN mandates m ON m.id = v.mandate_id
          WHERE x.number = $1 ORDER BY m.office_code`,
        [b.number],
      );
      if (votes.rows.length === 0) continue;
      const names = new Map(parties.rows.map((p) => [p.code, p.name]));
      const tally = new Map<string, number>();
      for (const v of votes.rows) tally.set(v.vote, (tally.get(v.vote) ?? 0) + 1);
      sections.push({
        title: clip(`Voto nominal: projeto ${b.number} (${STATUS_TEXT[b.status]})`, 80),
        rows: [
          { label: 'Placar', value: scoreText([...tally].map(([vote, n]) => ({ vote, n }))) },
          ...votes.rows.slice(0, 38).map((v) => ({ label: clip(`${v.name} (${v.party_code ? (names.get(v.party_code) ?? v.party_code) : 'sem partido'})`, 80), value: VOTE_TEXT[v.vote] ?? v.vote })),
        ],
      });
    }

    if (inOffice) {
      const tax = (tax: 'income' | 'consumption', label: string): PanelOption => ({
        label: `Propor: ${label}`,
        action: 'bill.propose',
        params: { kind: 'set_tax_rate', tax },
        inputs: [
          { name: 'title', label: 'Título do projeto', type: 'text', default: label },
          { name: 'rate_bps', label: 'Nova alíquota (centésimos de %)', type: 'number', min: 0, max: 10_000 },
        ],
      });
      options.push(tax('income', 'imposto de renda'), tax('consumption', 'imposto de consumo'));
      options.push({
        label: 'Propor: gasto semanal total',
        action: 'bill.propose',
        params: { kind: 'set_spending_total' },
        inputs: [
          { name: 'title', label: 'Título do projeto', type: 'text', default: 'Gasto semanal' },
          { name: 'weekly_cents', label: 'Gasto semanal (centavos, múltiplo de 100)', type: 'number', min: 0 },
        ],
      });
      options.push({
        label: 'Propor: fatias do orçamento',
        action: 'bill.propose',
        params: { kind: 'set_budget_shares' },
        inputs: [
          { name: 'title', label: 'Título do projeto', type: 'text', default: 'Novo orçamento' },
          ...AREAS.map((a) => ({ name: a, label: `${AREA_SHORT[a]} (centésimos de %)`, type: 'number' as const, min: 0, max: 10_000 })),
        ],
      });
    }
    return { sections: sections.slice(0, 8), options };
  },
};

function scoreText(rows: { vote: string; n: number }[]): string {
  const n = (v: string) => rows.find((r) => r.vote === v)?.n ?? 0;
  return `${n('yes')} sim, ${n('no')} não, ${n('abstain')} abstenções`;
}
