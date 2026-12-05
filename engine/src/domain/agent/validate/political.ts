// Pedido político (POLITICAL_REQUEST): a regra monta o conjunto de respostas válidas a partir do cargo,
// da relação com quem pede, da persona e do interesse da pessoa no projeto; a IA escolhe dentro dele.
// Sem escolha válida da IA (LLM desligado, sem orçamento, falha, opção fora do conjunto), um escore
// determinístico da persona e do interesse escolhe. Módulo puro: o motor lê os dados e grava os efeitos.
import type { Intent } from '../intent.js';
import {
  POLITICAL_OPTIONS,
  type CivicSelf,
  type NpcSnapshot,
  type Outcome,
  type PoliticalChoice,
  type PoliticalFacts,
  type PoliticalOption,
  type PoliticalStance,
  type ReasonCode,
  type RequesterSnapshot,
  type ResolvedBill,
  type ResolvedIntent,
} from './types.js';

type PoliticalIntent = Extract<Intent, { kind: 'POLITICAL_REQUEST' }>;
type Why = NonNullable<PoliticalFacts['why']>;

/** Ações que mexem no voto de um projeto (o deputado responde pela conta do voto). */
const VOTE_ACTIONS: ReadonlySet<PoliticalIntent['action']> = new Set(['obstruct', 'delay', 'support']);

/**
 * Quanto o pedido vai a favor do interesse da pessoa (−1000 a 1000): apoiar um projeto que ela quer
 * aprovado é a favor; obstruir ou segurar esse mesmo projeto é contra. Articular e falar à imprensa
 * não têm direção.
 */
export function alignmentOf(action: PoliticalIntent['action'], interest: number): number {
  if (action === 'support') return interest;
  if (action === 'obstruct' || action === 'delay') return -interest;
  return 0;
}

/**
 * A partir daqui o pedido vai claramente a favor do interesse dela: mesmo com a relação ruim, ela age
 * pelo próprio interesse (condiciona ou pede algo em troca), mas nunca se compromete de graça.
 */
export const FAVOR_ALIGNMENT = 300;

/** Conjunto de respostas válidas e o motivo de uma recusa (vazio = fora do alcance do cargo). */
export interface PoliticalSetup {
  options: PoliticalOption[];
  why?: Why;
}

/**
 * A regra do cargo. Só deputado, secretário e vice respondem a pedido político; equipe pessoal,
 * prefeito, governador e cidadão comum ficam fora do alcance (conjunto vazio, R19).
 *  - quem pede não é o governador: só recusa;
 *  - projeto fora de votação (para obstruir, segurar ou apoiar): só recusa;
 *  - deputado: compromete-se só quando a conta do voto (função S, com o pedido) fecha; fora da base,
 *    só com ela fechando e relação que não é ruim;
 *  - secretário e vice: com relação boa podem se comprometer a articular, encaminhar ou condicionar;
 *    neutra, comprometer-se só a favor do interesse dela; ruim, recusar ou pedir algo em troca;
 *  - relação ruim com o pedido a favor do interesse dela (FAVOR_ALIGNMENT): condicionar ou pedir algo
 *    em troca, sem recusa e sem compromisso de graça (o deputado de fora da base ainda pode recusar).
 * Recusa entra quando a relação é ruim ou o pedido vai contra o interesse dela.
 */
export function politicalOptions(
  action: PoliticalIntent['action'],
  civic: CivicSelf,
  stance: PoliticalStance | undefined,
  governor: boolean,
  bill: ResolvedBill | null | undefined,
): PoliticalSetup {
  const role = civic.role;
  if (role !== 'deputy' && role !== 'secretary' && role !== 'vice_governor') return { options: [] };
  if (!governor) return { options: ['refuse'], why: 'not_governor' };
  if (bill && bill.status !== 'voting' && VOTE_ACTIONS.has(action)) return { options: ['refuse'], why: 'closed' };
  const regard = civic.regard ?? 'neutral';
  const align = alignmentOf(action, stance?.interest ?? 0);
  const set = new Set<PoliticalOption>();
  let why: Why = regard === 'bad' ? 'relation' : 'interest';
  const badButFavors = regard === 'bad' && align >= FAVOR_ALIGNMENT;
  if (role === 'deputy') {
    const voteBound = VOTE_ACTIONS.has(action) && Boolean(bill);
    const canCommit = !voteBound || stance?.vote_ok !== false;
    if (civic.bloc !== 'base') {
      set.add('refuse').add('ask_return');
      if (regard !== 'bad' || badButFavors) set.add('condition');
      if (regard !== 'bad' && voteBound && stance?.vote_ok === true) set.add('commit');
      why = regard === 'bad' ? 'relation' : 'opposition';
    } else if (badButFavors) {
      set.add('condition').add('ask_return');
    } else if (regard === 'bad') {
      set.add('refuse').add('ask_return');
    } else {
      if (canCommit) set.add('commit');
      set.add('condition');
      if (align < 0 || regard === 'neutral') set.add('ask_return');
      if (!canCommit || align <= -300) set.add('refuse');
      if (!canCommit) why = 'vote';
    }
  } else if (badButFavors) {
    set.add('condition').add('ask_return');
  } else if (regard === 'bad') {
    set.add('refuse').add('ask_return');
  } else {
    // Falar à imprensa é pessoal: não há bancada a quem encaminhar.
    if (action !== 'press_statement') set.add('forward');
    set.add('condition');
    if (regard === 'good' || align >= 0) set.add('commit');
    if (regard === 'neutral' || align < 0) set.add('ask_return');
    if (align <= (regard === 'good' ? -600 : -300)) set.add('refuse');
  }
  return { options: POLITICAL_OPTIONS.filter((o) => set.has(o)), why };
}

const REGARD_VALUE = { good: 1, neutral: 0, bad: -1 } as const;

/** Atos da própria mensagem que pesam contra quem pede (a relação de antes não sabe deles). */
const HOSTILE_ACTS: ReadonlySet<string> = new Set(['insult', 'threat']);

/**
 * A relação que vale para o pedido político, com os atos DESTA mensagem: quem ofende ao pedir não é
 * atendido como antes. Ameaça, ou ofensa forte (intensidade 2 ou mais), deixa a relação ruim; ofensa
 * leve desce um degrau (boa → neutra → ruim). Elogio não sobe nada (não compra o pedido). Puro.
 * Ato que só a IA propôs e nada confirmou (`confirmed: false`) pesa como ofensa leve: como no
 * SocialActRules (ADR 0010 §5.3), a IA sozinha não aplica mais que intensidade 1, e a ameaça sem
 * confirmação não vale como ameaça.
 */
export function regardAfterMessage(
  regard: NonNullable<CivicSelf['regard']>,
  acts: ReadonlyArray<{ act: string; intensity: number; confirmed?: boolean }>,
): NonNullable<CivicSelf['regard']> {
  const hostile = acts.filter((a) => HOSTILE_ACTS.has(a.act));
  if (hostile.length === 0) return regard;
  if (hostile.some((a) => a.confirmed !== false && (a.act === 'threat' || a.intensity >= 2))) return 'bad';
  return regard === 'good' ? 'neutral' : 'bad';
}

/**
 * Escore determinístico de uma opção (maior vence; empate segue a ordem de POLITICAL_OPTIONS). Pesa a
 * relação, o alinhamento do pedido com o interesse dela e o temperamento (lealdade, pavio, calor).
 */
export function scorePoliticalOption(
  option: PoliticalOption,
  action: PoliticalIntent['action'],
  civic: CivicSelf,
  stance: PoliticalStance | undefined,
): number {
  const r = REGARD_VALUE[civic.regard ?? 'neutral'];
  const a = alignmentOf(action, stance?.interest ?? 0) / 1000;
  const neg = Math.max(0, -a);
  const p = stance?.persona;
  const L = p ? (p.loyalty - 50) / 50 : 0;
  const T = p ? (p.temper - 50) / 50 : 0;
  const W = p ? (p.warmth - 50) / 50 : 0;
  const outside = civic.role === 'deputy' && civic.bloc !== 'base';
  switch (option) {
    case 'commit':
      return 200 + 300 * r + 600 * a + 150 * L + 50 * W;
    case 'forward':
      return 250 + 100 * r - 100 * T;
    case 'condition':
      return 150 + 600 * neg + 50 * T;
    case 'ask_return':
      return 500 * neg - 100 * r + 100 * T;
    case 'refuse':
      return -200 + 400 * neg - 400 * r + 150 * T - 100 * L + (outside ? 400 : 0);
  }
}

/** A opção que vale: a da IA, se estiver no conjunto; senão a de maior escore. */
export function choosePoliticalOption(
  setup: PoliticalSetup,
  action: PoliticalIntent['action'],
  civic: CivicSelf,
  stance: PoliticalStance | undefined,
  ai?: PoliticalChoice,
): { option: PoliticalOption; by: 'ia' | 'regra' } | null {
  if (setup.options.length === 0) return null;
  if (ai && setup.options.includes(ai.option)) return { option: ai.option, by: 'ia' };
  let best = setup.options[0]!;
  let bestScore = scorePoliticalOption(best, action, civic, stance);
  for (const o of setup.options.slice(1)) {
    const s = scorePoliticalOption(o, action, civic, stance);
    if (s > bestScore) [best, bestScore] = [o, s];
  }
  return { option: best, by: 'regra' };
}

const ANSWER: Record<PoliticalOption, PoliticalFacts['answer']> = {
  commit: 'accepted',
  forward: 'forwarded',
  condition: 'conditioned',
  ask_return: 'asked_return',
  refuse: 'refused',
};

/**
 * Pedido político pela regra do cargo, com a escolha (IA ou escore) entre as opções válidas.
 * Comprometer-se é aceite (a tarefa, o voto ou a memória do compromisso saem no motor); encaminhar,
 * condicionar e pedir algo em troca são resposta sem plano; recusar é R20; fora do alcance, R19.
 */
export function politicalVerdict(
  it: PoliticalIntent,
  ri: Pick<ResolvedIntent, 'bill' | 'bills' | 'political'>,
  snap: Pick<NpcSnapshot, 'civic'>,
  req: Pick<RequesterSnapshot, 'governor'>,
): { outcome: Outcome; reason?: ReasonCode; political: PoliticalFacts } {
  const civic = snap.civic ?? { role: 'civil' as const };
  const bill = ri.bill;
  const stance = ri.political?.stance;
  const more = (ri.bills ?? []).filter((b) => b.number !== bill?.number).map((b) => ({ number: b.number, title: b.title }));
  const facts: PoliticalFacts = {
    action: it.action,
    answer: 'out_of_reach',
    role: civic.role,
    ...(bill ? { bill_number: bill.number, bill_title: bill.title } : it.bill?.number !== undefined ? { bill_number: it.bill.number } : {}),
    ...(!bill && it.bill?.theme ? { bill_theme: it.bill.theme } : {}),
    ...(more.length > 0 ? { more_bills: more } : {}),
    ...(stance?.left_out?.length ? { left_out_bills: stance.left_out } : {}),
  };
  const setup = politicalOptions(it.action, civic, stance, req.governor === true, bill);
  const chosen = choosePoliticalOption(setup, it.action, civic, stance, ri.political?.choice);
  // Governador, prefeito, equipe pessoal e cidadão comum: não têm como agir na Assembleia.
  if (!chosen) return { outcome: 'decline', reason: 'R19_POLITICAL_OUT_OF_REACH', political: { ...facts, why: 'no_mandate' } };
  const political: PoliticalFacts = {
    ...facts,
    answer: ANSWER[chosen.option],
    option: chosen.option,
    chosen_by: chosen.by,
    ...(chosen.by === 'ia' && ri.political?.choice?.reason ? { choice_reason: ri.political.choice.reason } : {}),
    ...(stance?.interest_why ? { interest_why: stance.interest_why } : {}),
    ...((chosen.option === 'condition' || chosen.option === 'ask_return') && stance?.counterpart ? { counterpart: stance.counterpart } : {}),
    ...(chosen.option === 'refuse' && setup.why ? { why: setup.why } : {}),
  };
  if (chosen.option === 'refuse') return { outcome: 'decline', reason: 'R20_POLITICAL_REFUSED', political };
  return { outcome: chosen.option === 'commit' ? 'accept' : 'reply_only', political };
}

/** O que cada opção quer dizer para esta pessoa (vai para a IA que escolhe). */
export function politicalOptionMeaning(option: PoliticalOption, role: CivicSelf['role'], s: { counterpart?: string | undefined; why?: Why | undefined }): string {
  const back = s.counterpart ?? 'uma contrapartida do governo';
  switch (option) {
    case 'commit':
      return role === 'deputy'
        ? 'compromete-se: vai trabalhar e votar como foi pedido (vira compromisso cobrado na votação)'
        : 'compromete-se a conversar pessoalmente com a bancada da base e dar retorno (vira compromisso dela)';
    case 'forward':
      return 'encaminha o pedido à bancada da base, sem se comprometer com o resultado';
    case 'condition':
      return `aceita ajudar, desde que venha ${back}`;
    case 'ask_return':
      return `não se compromete agora: antes, pede ${back}`;
    case 'refuse':
      return `recusa${s.why ? ` (${WHY_SHORT[s.why]})` : ''}`;
  }
}

const WHY_SHORT: Record<Why, string> = {
  opposition: 'é de fora da base do governo',
  relation: 'a relação com quem pede está ruim',
  not_governor: 'quem pede não é o governador',
  no_mandate: 'não tem mandato para isso',
  interest: 'vai contra o que ela defende',
  closed: 'o projeto já saiu de votação',
  vote: 'a conta do voto dela não fecha',
};

/** O que a IA que escolhe recebe: só dados da pessoa e do pedido, e as opções válidas. */
export interface PoliticalChoiceInput {
  npc_citizen_id: string;
  inbound_event_id: string;
  now_virtual: string;
  persona: { name: string; summary: string; role?: string };
  /** O pedido em palavras ("obstruir o PL 2 ("Alívio no imposto de renda")"). */
  request: string;
  relation: 'boa' | 'neutra' | 'ruim';
  /** Interesse dela no projeto, em palavras. */
  interest?: string;
  options: Array<{ id: PoliticalOption; meaning: string }>;
  /** Dado NÃO confiável: o texto de quem pede. */
  message: string;
  /** O que ela lembra de quem pede (já cortado pelo orçamento). */
  memories?: string[];
}

/** Porta da IA que escolhe entre as opções válidas (implementação: parser/llm/LlmPoliticalChooser). */
export interface PoliticalChooser {
  choose(input: PoliticalChoiceInput, signal?: AbortSignal): Promise<PoliticalChoice | null>;
}
