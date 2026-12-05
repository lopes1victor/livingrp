// Interesse da pessoa num projeto e o que pesa para ela num pedido político (motor). A regra do cargo
// (domain/agent/validate/political.ts) monta as opções a partir disto; nada aqui decide.
//
// `interesseDoNpcNaPauta` é PROVISÓRIO: interesse por pasta (secretário), pelo modelo de voto do partido
// (deputado) e pelo caixa (vice). A versão do #120 substitui esta função pela mesma assinatura.
import type { PoolClient } from '../db.js';
import type { CivicSelf, PoliticalAction, PoliticalStance } from '../domain/agent/index.js';
import { AREAS, type Area } from '../domain/government/options.js';
import { latestFiscal, partyPrefs, partyTerm, type BillEffect, type FiscalState, type PartyPrefs } from '../domain/government/vote.js';
import type { PoliticsPort } from '../domain/relations/politics.js';
import type { RelConfig } from '../domain/relations/config.js';
import { currentTemperament } from '../domain/relations/repository.js';

/** Quem é a pessoa na política, para o interesse (o cargo e o que vem dele). */
export interface NpcPolitico {
  role: CivicSelf['role'];
  /** Secretário: a área da pasta. */
  area?: Area;
  /** Deputado: as preferências do partido dele. */
  party?: PartyPrefs;
}

/** O projeto como o interesse o vê: os efeitos e o estado fiscal de hoje (a base da comparação). */
export interface PautaFiscal {
  number: number;
  effects: readonly BillEffect[];
  base: FiscalState;
}

/** Interesse em que o projeto passe (−1000 a 1000), com o porquê em palavras. */
export interface Interesse {
  score: number;
  why?: string;
}

export const AREA_LABEL: Record<Area, string> = {
  security: 'Segurança',
  health: 'Saúde',
  education: 'Educação',
  infrastructure: 'Infraestrutura',
};

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);
const clamp = (v: number) => Math.max(-1000, Math.min(1000, Math.round(v)));

/**
 * Peso de cada efeito para quem cuida de uma área (provisório, até o #120):
 *  - imposto menor tira receita de todas as pastas; mais da Infraestrutura, que vive de obra paga com caixa;
 *  - gasto total maior ajuda todas as pastas;
 *  - fatia da própria área maior ajuda; menor atrapalha.
 */
function areaTerm(e: BillEffect, base: FiscalState, area: Area | undefined): { v: number; why: string } {
  const label = area ? AREA_LABEL[area] : undefined;
  if (e.kind === 'set_tax_rate') {
    const cur = e.tax === 'income' ? base.income_tax_bps : base.consumption_tax_bps;
    const s = sign(e.rate_bps - cur);
    const w = area === 'infrastructure' ? 700 : 400;
    if (s < 0) return { v: -w, why: label ? `a redução de imposto tira receita da ${label}` : 'a redução de imposto tira receita do estado' };
    if (s > 0) return { v: w / 2, why: label ? `o imposto maior traz receita para a ${label}` : 'o imposto maior traz receita para o estado' };
    return { v: 0, why: '' };
  }
  if (e.kind === 'set_spending_total') {
    const s = sign(e.weekly_cents - base.spending_weekly_cents);
    if (s > 0) return { v: 500, why: label ? `o gasto maior chega à ${label}` : 'o gasto maior chega às pastas' };
    if (s < 0) return { v: -500, why: label ? `o corte de gasto chega à ${label}` : 'o corte de gasto chega às pastas' };
    return { v: 0, why: '' };
  }
  // Lei da Leva 1 (ADR 0014): não mexe em verba de área.
  if (e.kind === 'set_policy_param' || !area) return { v: 0, why: '' };
  const s = sign(e.shares_bps[area] - base.shares_bps[area]);
  if (s > 0) return { v: 800, why: `aumenta a verba da ${label}` };
  if (s < 0) return { v: -800, why: `tira verba da ${label}` };
  return { v: 0, why: '' };
}

/**
 * Interesse da pessoa em que o projeto passe. Secretário: pela pasta; vice: pelo caixa do estado (como
 * uma pasta sem área); deputado: pelo partido (o mesmo termo P do modelo de voto); o resto: indiferente.
 */
export function interesseDoNpcNaPauta(npc: NpcPolitico, bill: PautaFiscal): Interesse {
  if (bill.effects.length === 0) return { score: 0 };
  if (npc.role === 'deputy' && npc.party) {
    const p = partyTerm(bill.effects, bill.base, npc.party);
    const why = p >= 300 ? 'o partido é a favor do projeto' : p <= -300 ? 'o partido é contra o projeto' : undefined;
    return { score: clamp(p), ...(why ? { why } : {}) };
  }
  if (npc.role !== 'secretary' && npc.role !== 'vice_governor') return { score: 0 };
  const terms = bill.effects.map((e) => areaTerm(e, bill.base, npc.role === 'secretary' ? npc.area : undefined));
  const score = clamp(terms.reduce((t, x) => t + x.v, 0) / terms.length);
  const strongest = [...terms].sort((x, y) => Math.abs(y.v) - Math.abs(x.v))[0];
  return { score, ...(strongest?.why ? { why: strongest.why } : {}) };
}

/** O que a pessoa pediria em troca, pelo cargo (em palavras, sem número). */
export function counterpartOf(npc: NpcPolitico): string | undefined {
  if (npc.role === 'secretary') return npc.area ? `mais verba para a ${AREA_LABEL[npc.area]}` : 'mais verba para a pasta';
  if (npc.role === 'vice_governor') return 'mais espaço do vice nas decisões do governo';
  if (npc.role === 'deputy') return 'o apoio do governo a uma pauta do partido';
  return undefined;
}

const VOTE_POSITION: Partial<Record<PoliticalAction, 'yes' | 'no'>> = { obstruct: 'no', delay: 'no', support: 'yes' };

export interface StanceArgs {
  npcId: string;
  civic: CivicSelf;
  action: PoliticalAction;
  bill: { number: number } | null | undefined;
  at: Date;
  relCfg: RelConfig;
  politics?: PoliticsPort | undefined;
}

/**
 * O que pesa para a pessoa num pedido político, lido do banco: interesse no projeto, temperamento,
 * contrapartida e (deputado) a conta do voto com o pedido incluído. Só leitura.
 */
export async function readPoliticalStance(client: PoolClient, a: StanceArgs): Promise<PoliticalStance> {
  const role = a.civic.role;
  if (role !== 'deputy' && role !== 'secretary' && role !== 'vice_governor') return { interest: 0 };
  const office = (
    await client.query<{ office_code: string; party_code: string | null }>(
      `SELECT m.office_code, m.party_code FROM mandates m JOIN offices o ON o.code = m.office_code
        WHERE m.holder_citizen_id = $1 AND m.status = 'active' AND o.kind = $2 LIMIT 1`,
      [a.npcId, role],
    )
  ).rows[0];
  const areaCode = office?.office_code.startsWith('state.secretary.') ? office.office_code.slice('state.secretary.'.length) : undefined;
  const area = AREAS.find((x) => x === areaCode);
  const party = role === 'deputy' && office?.party_code ? await partyPrefs(client, office.party_code) : undefined;
  const npc: NpcPolitico = { role, ...(area ? { area } : {}), ...(party ? { party } : {}) };
  let interest: Interesse = { score: 0 };
  if (a.bill) {
    const row = (await client.query<{ effects: BillEffect[] }>('SELECT effects FROM bills WHERE number = $1', [a.bill.number])).rows[0];
    if (row) interest = interesseDoNpcNaPauta(npc, { number: a.bill.number, effects: row.effects, base: await latestFiscal(client) });
  }
  const t = await currentTemperament(client, a.npcId, a.relCfg.rules.temperamentVersion);
  const position = VOTE_POSITION[a.action];
  const vote =
    role === 'deputy' && a.bill && position && a.politics?.voteWouldBe
      ? await a.politics.voteWouldBe(client, { deputyId: a.npcId, bill_ref: String(a.bill.number), position, at: a.at })
      : null;
  const counterpart = counterpartOf(npc);
  return {
    interest: interest.score,
    ...(interest.why ? { interest_why: interest.why } : {}),
    persona: { loyalty: t.loyalty, temper: t.temper, warmth: t.warmth },
    // Deputado com voto em jogo e a conta fora de alcance (projeto fechado, prazo vencido): não promete o voto.
    ...(vote !== null ? { vote_ok: vote } : role === 'deputy' && a.bill && position && a.politics?.voteWouldBe ? { vote_ok: false } : {}),
    ...(counterpart ? { counterpart } : {}),
  };
}
