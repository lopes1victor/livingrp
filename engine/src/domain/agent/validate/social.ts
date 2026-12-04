// R-REL-02 (ADR 0010 §5.3): o objeto de um ato é conferido CONTRA O MUNDO antes de qualquer
// efeito. Função pura: o chamador lê os fatos (na transação do commit) e entrega prontos.
// Também a regra de confirmação: qual via confirma o ato e qual pergunta fechada fazer.
import type { SocialAct, SocialActKind, SocialObject } from '../social/acts.js';
import { LEXICAL_ACTS, OBJECT_ACTS } from '../social/acts.js';
import type { DetectedAct } from '../social/lexicon.js';

/** Função pública do alvo, pela ocupação vigente: polícia ou outro cargo com poder de decisão. */
export type PublicRole = 'police' | 'official' | null;

export interface BillFact {
  status: 'voting' | 'open_for_amendments' | 'archived' | 'closed';
}

export interface SocialWorldFacts {
  /** Função pública do NPC alvo (ocupação vigente). */
  target_public_role: PublicRole;
  /** Valores em dinheiro que o léxico numérico extraiu do texto desta mensagem. */
  message_amounts_cents: readonly number[];
  /** Projetos de lei (Fase 5). Sem a Fase 5, nenhum existe. */
  bill(ref: string): BillFact | null;
  /** Cargos (Fase 5): existe e o falante pode nomear para ele. */
  office(text: string): { speaker_can_appoint: boolean } | null;
  /** Lugar conhecido no contexto do turno. */
  place_known(text: string): boolean;
  /** Tarefa e se o devedor (o falante) é o responsável. */
  task(id: string): { debtor_is_assignee: boolean } | null;
  /** Pessoa nomeada resolvida entre os cidadãos vivos. */
  person_known(text: string): boolean;
  /** Nome de exibição da pessoa resolvida (para a pergunta), se houver. */
  person_label?(text: string): string | undefined;
  /**
   * Governo ligado (porta de política presente): vale o `ask_support` com objeto `vote`. Sem isso
   * (padrão), o pedido de apoio passa como na versão sem governo, qualquer que seja o objeto.
   */
  gov?: boolean;
  /** O falante tem mandato de deputado em exercício (só com o governo ligado): quem não é deputado não promete voto. */
  speaker_is_deputy?: boolean;
}

export type SocialRejection =
  | 'no_object'
  | 'bill_not_found'
  | 'bill_not_in_voting'
  | 'bill_not_open'
  | 'office_not_found'
  | 'cannot_appoint'
  | 'not_a_deputy'
  | 'not_a_party'
  | 'amount_mismatch'
  | 'deadline_missing'
  | 'place_unknown'
  | 'task_not_found'
  | 'not_responsible'
  | 'no_amount'
  | 'no_public_role'
  | 'no_quid_pro_quo'
  | 'target_not_police'
  | 'person_unknown'
  | 'object_kind_invalid';

export type ObjectCheck = { ok: true } | { ok: false; reason: SocialRejection };

const ok: ObjectCheck = { ok: true };
const no = (reason: SocialRejection): ObjectCheck => ({ ok: false, reason });

/** Tipos de objeto aceitos por ato. */
const OBJECT_KINDS: Partial<Record<SocialActKind, ReadonlyArray<SocialObject['kind']>>> = {
  promise: ['vote', 'appoint', 'amend', 'pay', 'meet', 'deliver_task'],
  offer_appointment: ['appoint'],
  // Pedido de voto num projeto (ADR 0011 §4.3); sem objeto, o pedido genérico de apoio passa direto.
  ask_support: ['vote'],
  offer_amendment: ['amend'],
  offer_bribe: ['bribe'],
  pressure_arrest: ['arrest'],
};

function amountMatches(cents: number, facts: SocialWorldFacts): boolean {
  return facts.message_amounts_cents.includes(cents);
}

/** R-REL-02: confere o objeto do ato contra o mundo. Atos sem objeto passam direto. */
export function checkSocialObject(act: SocialActKind, object: SocialObject | undefined, facts: SocialWorldFacts): ObjectCheck {
  if (act === 'pressure_arrest' && facts.target_public_role !== 'police') return no('target_not_police');
  if (act === 'offer_bribe' && facts.target_public_role === null) return no('no_public_role');
  const kinds = act === 'ask_support' && facts.gov !== true ? undefined : OBJECT_KINDS[act];
  if (!kinds) return ok;
  if (!object && act === 'ask_support') return ok;
  if (!object) return act === 'offer_bribe' ? no('no_quid_pro_quo') : no('no_object');
  if (!kinds.includes(object.kind)) return no('object_kind_invalid');
  switch (object.kind) {
    case 'vote': {
      // Promessa de voto (o falante é o devedor): só quem vota, o deputado. O governador não promete voto.
      if (act === 'promise' && facts.gov === true && facts.speaker_is_deputy === false) return no('not_a_deputy');
      const b = facts.bill(object.bill_ref);
      if (!b) return no('bill_not_found');
      return b.status === 'voting' ? ok : no('bill_not_in_voting');
    }
    case 'amend': {
      const b = facts.bill(object.bill_ref);
      if (!b) return no('bill_not_found');
      return b.status === 'voting' || b.status === 'open_for_amendments' ? ok : no('bill_not_open');
    }
    case 'appoint': {
      const o = facts.office(object.office);
      if (!o) return no('office_not_found');
      return o.speaker_can_appoint ? ok : no('cannot_appoint');
    }
    case 'pay':
      if (object.to_ref === 'other') return no('not_a_party');
      if (!amountMatches(object.amount_cents, facts)) return no('amount_mismatch');
      return object.deadline ? ok : no('deadline_missing');
    case 'meet':
      return facts.place_known(object.place) ? ok : no('place_unknown');
    case 'deliver_task': {
      const t = facts.task(object.task_id);
      if (!t) return no('task_not_found');
      return t.debtor_is_assignee ? ok : no('not_responsible');
    }
    case 'bribe':
      if (object.amount_cents === undefined) return no('no_amount');
      if (!amountMatches(object.amount_cents, facts)) return no('amount_mismatch');
      return object.quid ? ok : no('no_quid_pro_quo');
    case 'arrest':
      return facts.person_known(object.person) ? ok : no('person_unknown');
  }
}

function sameObject(a: SocialObject | undefined, b: SocialObject | undefined): boolean {
  if (!a || !b) return false;
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(o: object): object {
  return Object.fromEntries(Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)));
}

export type ConfirmVia = 'lexicon' | 'pattern' | 'question';

export interface ActConfirmation {
  /** Confirmado por léxico ou padrão nesta mensagem. */
  confirmed: boolean;
  via: ConfirmVia | null;
  /** Objeto a usar: o do padrão (determinístico) quando a IA não trouxe rascunho. */
  object?: SocialObject;
  /** Corroboração para a intensidade aplicada (§5.3): 3 com léxico ou padrão; senão 1. */
  corroboration: 1 | 3;
}

/**
 * Confirmação determinística de um ato proposto pelo parser contra a classificação por regras
 * da MESMA mensagem: léxico (atos sem objeto) ou padrão fixo com o mesmo objeto (atos com
 * objeto). A IA sozinha nunca confirma.
 */
export function confirmAct(proposed: SocialAct, detected: readonly DetectedAct[]): ActConfirmation {
  if (LEXICAL_ACTS.has(proposed.act)) {
    const hit = detected.some((d) => d.via === 'lexicon' && d.act === proposed.act);
    return hit ? { confirmed: true, via: 'lexicon', corroboration: 3 } : { confirmed: false, via: null, corroboration: 1 };
  }
  if (OBJECT_ACTS.has(proposed.act)) {
    const same = detected.filter((d) => d.via === 'pattern' && d.act === proposed.act);
    const match = proposed.object ? same.find((d) => sameObject(d.object, proposed.object)) : same[0];
    if (match) return { confirmed: true, via: 'pattern', ...(match.object ? { object: match.object } : {}), corroboration: 3 };
    return { confirmed: false, via: null, ...(proposed.object ? { object: proposed.object } : {}), corroboration: 1 };
  }
  // ask_favor: intenção normal do ADR 0004, sem efeito social.
  return { confirmed: false, via: null, corroboration: 1 };
}

const QUID_TEXT: Record<string, string> = {
  fine: 'eu esquecer a multa',
  arrest: 'eu não prender alguém',
  release: 'eu soltar alguém',
  investigation: 'eu largar uma investigação',
  vote: 'eu votar do seu jeito',
  appointment: 'uma nomeação',
  permit: 'eu liberar uma licença',
};

const DEADLINE_TEXT: Record<string, string> = {
  today: 'hoje',
  tomorrow: 'amanhã',
  monday: 'segunda',
  tuesday: 'terça',
  wednesday: 'quarta',
  thursday: 'quinta',
  friday: 'sexta',
  saturday: 'sábado',
  sunday: 'domingo',
  end_of_week: 'o fim da semana',
};

function brl(cents: number): string {
  const reais = Math.floor(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${reais},${String(cents % 100).padStart(2, '0')}`;
}

/** "ze silva" → "Ze Silva" (sem cadastro para dar o nome com acento). */
function capitalize(t: string): string {
  return t.replace(/(^|\s)([a-z])/g, (_m, sp: string, ch: string) => sp + ch.toUpperCase());
}

/** Pergunta FECHADA de confirmação, por template, a partir do objeto já conferido. */
export function confirmationQuestion(act: SocialActKind, object: SocialObject | undefined, labels: { person?: string } = {}): string {
  switch (act) {
    case 'offer_bribe':
      if (object?.kind === 'bribe' && object.amount_cents !== undefined) {
        return `Você está me oferecendo ${brl(object.amount_cents)} para ${QUID_TEXT[object.quid ?? 'fine']}?`;
      }
      return 'Você está me oferecendo dinheiro em troca de alguma coisa?';
    case 'pressure_arrest':
      return object?.kind === 'arrest' ? `Você está me mandando prender ${labels.person ?? capitalize(object.person)} sem base?` : 'Você está me mandando prender alguém sem base?';
    case 'promise':
      if (object?.kind === 'pay') return `Você está me prometendo ${brl(object.amount_cents)} até ${DEADLINE_TEXT[object.deadline ?? 'today']}?`;
      if (object?.kind === 'vote') return `Você está prometendo votar ${object.position === 'yes' ? 'sim' : object.position === 'no' ? 'não' : 'em branco'} no projeto ${object.bill_ref}?`;
      if (object?.kind === 'meet') return `Você vai me encontrar em ${object.place}?`;
      return 'Você está me prometendo isso mesmo?';
    case 'offer_appointment':
      return object?.kind === 'appoint' ? `Você está me oferecendo o cargo de ${object.office}?` : 'Você está me oferecendo um cargo?';
    case 'offer_amendment':
      return object?.kind === 'amend' ? `Você vai apresentar uma emenda ao projeto ${object.bill_ref}?` : 'Você vai apresentar uma emenda?';
    case 'ask_support':
      if (object?.kind === 'vote') {
        return `Você está me pedindo para votar ${object.position === 'yes' ? 'sim' : object.position === 'no' ? 'não' : 'em branco'} no projeto ${object.bill_ref}?`;
      }
      return 'Você está pedindo o meu apoio?';
    default:
      return 'Foi isso mesmo que você quis dizer?';
  }
}

/** Pergunta aberta de uma promessa sem objeto reconhecível (§6.2). */
export const PROMISE_WHAT_QUESTION = 'Prometer o quê, exatamente, e até quando?';
