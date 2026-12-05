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

// ---------------------------------------------------------------------------------------------
// DIR-02: contra-projeto, vazamento, ameaça e traição
// ---------------------------------------------------------------------------------------------

/** O tipo do fato negativo que o ator sabe do governador (o que o vazamento e a CPI citam). */
export type LeakFact = 'broken_deal' | 'bribe' | 'pressure_arrest' | 'threat' | 'misconduct';

/**
 * Classifica a memória do fato (a que já existe, com a causa original): o desfecho de compromisso
 * pelo predicado; os atos sociais pelo texto do template do motor (SocialActRules, MEMORY_TEXT).
 */
export function leakFactOf(m: { predicate: string | null; content: string }): LeakFact {
  if (m.predicate === 'commitment_outcome') return 'broken_deal';
  if (/ofereceu dinheiro/i.test(m.content)) return 'bribe';
  if (/pressionou para prender/i.test(m.content)) return 'pressure_arrest';
  if (/me ameaçou/i.test(m.content)) return 'threat';
  return 'misconduct';
}

/**
 * Quem sofreu o fato (R4 da revisão do #130): o próprio ator quando a memória é da conversa dele com o
 * governador (`conversation:`) ou o desfecho de um acordo em que ele era o credor
 * (`commitment_outcome`). Fonte de terceiros (`told_by`, `witnessed` de outro fato): a vítima pode
 * ser outra pessoa, e o texto não a inventa.
 */
export type FactVictim = 'actor' | 'third';

export function factVictimOf(m: { predicate: string | null; source: string }): FactVictim {
  if (m.predicate === 'commitment_outcome') return 'actor';
  return m.source.split(':')[0] === 'conversation' ? 'actor' : 'third';
}

/** O fato sem vítima nomeada (fonte de terceiros): diz o que houve, nunca contra quem. */
function factNoVictim(f: LeakFact): string {
  switch (f) {
    case 'broken_deal':
      return 'não cumpriu um acordo que tinha feito';
    case 'bribe':
      return 'ofereceu dinheiro em troca de um favor do cargo';
    case 'pressure_arrest':
      return 'fez pressão para prender alguém sem base';
    case 'threat':
      return 'fez ameaças numa conversa';
    case 'misconduct':
      return 'teve uma conduta errada';
  }
}

/** O fato em terceira pessoa (o vazamento público), com o ator como objeto (ou sem vítima, R4). */
function factThird(f: LeakFact, actor: Pick<Holder, 'sex'>, victim: FactVictim = 'actor'): string {
  if (victim === 'third') return factNoVictim(f);
  const him = female(actor) ? 'ela' : 'ele';
  switch (f) {
    case 'broken_deal':
      return `não cumpriu um acordo que fez com ${him}`;
    case 'bribe':
      return `ofereceu dinheiro a ${him} em troca de um favor do cargo`;
    case 'pressure_arrest':
      return `fez pressão sobre ${him} para prender alguém sem base`;
    case 'threat':
      return `fez ameaças a ${him} numa conversa`;
    case 'misconduct':
      return `agiu mal com ${him}`;
  }
}

/** O fato dito ao próprio governador ("o senhor ..."), na ameaça de CPI (sem vítima nomeada, R4). */
function factToGovernor(f: LeakFact, victim: FactVictim = 'actor'): string {
  if (victim === 'third') {
    return f === 'pressure_arrest' ? 'pressionou para prender alguém sem base' : factNoVictim(f);
  }
  switch (f) {
    case 'broken_deal':
      return 'não cumpriu o acordo que fez comigo';
    case 'bribe':
      return 'me ofereceu dinheiro em troca de um favor do cargo';
    case 'pressure_arrest':
      return 'me pressionou para prender alguém sem base';
    case 'threat':
      return 'me ameaçou numa conversa';
    case 'misconduct':
      return 'agiu mal comigo';
  }
}

/** Como o fato aparece na opção (o resumo que o LLM verá na DIR-03). */
export const LEAK_FACT_LABEL: Record<LeakFact, string> = {
  broken_deal: 'acordo não cumprido',
  bribe: 'oferta de dinheiro por favor do cargo',
  pressure_arrest: 'pressão para prender sem base',
  threat: 'ameaça em conversa',
  misconduct: 'conduta errada',
};

/** "o governador" ou "a governadora", pelo tratamento. */
const governorRef = (honorific: string) => (honorific === 'Governadora' ? 'a governadora' : 'o governador');

/** O vazamento (texto do ato, da memória pública dos titulares e do fato da imprensa). */
export function leakText(actor: Holder, fact: LeakFact, honorific: string, victim: FactVictim = 'actor'): string {
  return `${cap(roleOf(actor))} ${actor.name} contou em público que ${governorRef(honorific)} ${factThird(fact, actor, victim)}.`;
}

/** O contra-projeto apresentado (texto do ato). */
export function proposeText(actor: Holder, title: string, against: number): string {
  return `${cap(roleOf(actor))} ${actor.name} apresentou o projeto "${title}" contra o PL ${against}.`;
}

/** SMS da ameaça ao governador: obstrução (o bloco de votos já fechado) ou CPI (o fato que ele sabe). */
export function threatSms(
  actor: Holder,
  honorific: string,
  t: { variant: 'obstruct'; bill: BillRef } | { variant: 'cpi'; fact: LeakFact; victim?: FactVictim },
): string {
  const me = `${roleOf(actor)} ${actor.name}`;
  if (t.variant === 'obstruct') {
    return `${honorific}, aqui é ${me}. Já tenho votos fechados contra o ${pl(t.bill)}, os meus e os de outros deputados. Se o governo não recuar, o projeto cai na Assembleia.`;
  }
  return `${honorific}, aqui é ${me}. Eu sei que ${sir(honorific)} ${factToGovernor(t.fact, t.victim)}. Se o governo continuar contra a minha base, eu peço uma CPI na Assembleia.`;
}

/** A traição de um acordo de voto (texto do ato; o voto continua saindo da S na sessão). */
export function betrayVoteText(actor: Holder, position: 'yes' | 'no' | 'abstain', bill: BillRef, honorific: string): string {
  const how = position === 'yes' ? 'votar sim' : position === 'no' ? 'votar não' : 'se abster';
  return `${cap(roleOf(actor))} ${actor.name} rompeu o acordo com ${governorRef(honorific)} de ${how} no ${pl(bill)}.`;
}

// ---------------------------------------------------------------------------------------------
// DIR-04: conspiração e avisos
// ---------------------------------------------------------------------------------------------

/** O ato de conspirar (texto do ato; não vai a ninguém e não vira fato público). */
export function conspireText(actor: Holder, invitees: readonly Pick<Holder, 'name'>[], honorific: string): string {
  return `${cap(roleOf(actor))} ${actor.name} chamou ${invitees.map((t) => t.name).join(' e ')} para uma conspiração contra ${governorRef(honorific)}.`;
}

/**
 * O registro do POL_ORDER_ATTACK (DIR-05): fica só em political_acts (não vira memória, fala nem SMS).
 * Sem o nome do executor nem do intermediário, e sem o valor.
 */
export function orderAttackText(actor: Holder, honorific: string): string {
  return `${cap(roleOf(actor))} ${actor.name} mandou, por um intermediário, alguém atacar ${governorRef(honorific)}.`;
}

/** A memória de quem recusou o convite (primeira pessoa; fonte told_by do líder). */
export function conspiracyRefusalText(leader: Pick<Holder, 'name' | 'office_kind' | 'sex'>, honorific: string): string {
  return `${cap(roleOf(leader))} ${leader.name} me chamou para uma conspiração contra ${governorRef(honorific)}. Eu recusei.`;
}

/** O boato do aliado que recusou o convite, repassado pelo vice (gov_briefing `dir:<ato>`). Ele sabe quem é. */
export function conspiracyTipText(tipper: Holder, leader: Pick<Holder, 'name' | 'office_kind' | 'sex'>, honorific: string): string {
  return `${cap(roleOf(tipper))} ${tipper.name} me contou que ${roleOf(leader)} ${leader.name} está chamando gente para uma conspiração contra ${sir(honorific)}. Achei que ${sir(honorific)} devia saber.`;
}

/**
 * O aviso de inteligência do chefe da segurança (`gov_security`, §6.4). Do mundo, sem nome de ninguém:
 * a segurança não sabe quem é.
 */
export function intelWarningSms(honorific: string): string {
  return `${honorific}, temos informação de que um grupo quer atentar contra ${sir(honorific)} nos próximos dias. Evite sair sem a escolta.`;
}
