// Textos do diretor (`dir_templates_v1`, ADR 0015 §7.4): o que sai sem LLM. Curtos, em primeira
// pessoa quando é SMS e em terceira quando vira memória pública. Nenhum número além do do projeto,
// nenhum nome além dos da opção.
import type { Holder } from './select.js';

export const DIR_TEMPLATES_VERSION = 'dir_templates_v1';

const female = (h: Pick<Holder, 'sex'>) => h.sex === 'f';

/** "o deputado", "a secretária", "o vice-governador", "a prefeita". */
export function roleOf(h: Pick<Holder, 'office_kind' | 'sex'>): string {
  const f = female(h);
  switch (h.office_kind) {
    case 'deputy':
      return f ? 'a deputada' : 'o deputado';
    case 'secretary':
      return f ? 'a secretária' : 'o secretário';
    case 'vice_governor':
      return f ? 'a vice-governadora' : 'o vice-governador';
    case 'mayor':
      return f ? 'a prefeita' : 'o prefeito';
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export interface BillRef {
  number: number;
  title: string;
}

const pl = (b: BillRef) => `PL ${b.number}, "${b.title}"`;
/** "o senhor" ou "a senhora", pelo tratamento do governador. */
const sir = (honorific: string) => (honorific === 'Governadora' ? 'a senhora' : 'o senhor');

/** O fato de uma posição pública sem projeto (decreto, nota, pesquisa). */
const FACT: Record<'decree' | 'rating' | 'poll', { contra: string; favor: string }> = {
  decree: { contra: 'criticou em público o decreto do orçamento do governo', favor: 'defendeu em público o decreto do orçamento do governo' },
  rating: { contra: 'culpou o governo em público pela nota de crédito do estado', favor: 'elogiou em público o governo pela nota de crédito do estado' },
  poll: { contra: 'se afastou do governo em público depois da pesquisa', favor: 'defendeu o governo em público depois da pesquisa' },
};

/** Posição pública (memória dos titulares e texto do ato). */
export function positionText(actor: Holder, position: 'favor' | 'contra', fact: { bill?: BillRef; kind: 'bill_event' | 'decree' | 'rating' | 'poll' }): string {
  const who = `${cap(roleOf(actor))} ${actor.name}`;
  if (fact.bill) return `${who} declarou em público que é ${position === 'favor' ? 'a favor do' : 'contra o'} ${pl(fact.bill)}.`;
  const k = fact.kind === 'bill_event' ? 'decree' : fact.kind;
  return `${who} ${FACT[k][position]}.`;
}

/** O ato de pedir voto a outros deputados (texto do ato; não vai a ninguém). */
export function lobbyText(actor: Holder, desired: 'yes' | 'no', bill: BillRef, targets: readonly Pick<Holder, 'name'>[]): string {
  return `${cap(roleOf(actor))} ${actor.name} pediu voto ${desired === 'yes' ? 'sim' : 'não'} no ${pl(bill)} a ${targets.map((t) => t.name).join(' e ')}.`;
}

/** SMS ao governador pedindo que mude de posição sobre um projeto em votação. */
export function lobbyGovernorSms(actor: Holder, desired: 'yes' | 'no', bill: BillRef, honorific: string): string {
  const me = `${roleOf(actor)} ${actor.name}`;
  return desired === 'yes'
    ? `${honorific}, aqui é ${me}. Peço o apoio do governo ao ${pl(bill)}. A minha base conta com ele.`
    : `${honorific}, aqui é ${me}. Peço que o governo reveja a posição sobre o ${pl(bill)}. A minha base não aceita esse projeto.`;
}

/** SMS cobrando um compromisso do governador perto do prazo. */
export function collectSms(actor: Holder, what: string, honorific: string, overdue: boolean): string {
  const me = `${roleOf(actor)} ${actor.name}`;
  return overdue
    ? `${honorific}, aqui é ${me}. O prazo do que ${sir(honorific)} me prometeu (${what}) já passou. Ainda conto com a sua palavra.`
    : `${honorific}, aqui é ${me}. O prazo do que ${sir(honorific)} me prometeu (${what}) está chegando. Conto com a sua palavra.`;
}

/** O que foi prometido, para a cobrança (nunca número além do projeto). */
export function promiseLabel(object: Record<string, unknown>): string {
  switch (object.kind) {
    case 'appoint':
      return `a nomeação para ${String(object.office ?? 'o cargo')}`;
    case 'vote':
      return `o voto no PL ${String(object.bill_ref ?? '')}`.trim();
    case 'amend':
      return 'a emenda';
    case 'pay':
      return 'o pagamento';
    default:
      return 'o combinado';
  }
}

/** O aviso de um aliado, repassado pelo vice (assunto da assessoria, gov_briefing `dir:<ato>`). */
export function tipText(tipper: Holder, lobbyist: Pick<Holder, 'name' | 'office_kind' | 'sex'>, bill: BillRef | null, honorific: string): string {
  const who = `${roleOf(lobbyist)} ${lobbyist.name}`;
  const what = bill ? `votos contra o governo no ${pl(bill)}` : 'votos contra o governo na Assembleia';
  return `${cap(roleOf(tipper))} ${tipper.name} me avisou que ${who} está pedindo ${what}. Achei que ${sir(honorific)} devia saber.`;
}
