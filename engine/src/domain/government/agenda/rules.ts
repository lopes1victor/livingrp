/**
 * Agenda do governador (ADR 0018 §2.2 e §2.3): a decisão do NPC, o horário válido e as falas.
 * Funções puras, em inteiros. A hora é a do mundo (campos UTC da hora virtual).
 */

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

/** Expediente: a reunião começa das 8h às 19h (termina até as 20h). */
export const OFFICE_FIRST_START_MIN = 8 * 60;
export const OFFICE_LAST_START_MIN = 19 * 60;
/** A reunião começa na hora cheia ou na meia hora. */
export const SLOT_MIN = 30;
/** Antecedência mínima e prazo máximo. */
export const MIN_LEAD_MIN = 60;
export const MAX_AHEAD_DAYS = 14;
/** Pedido sem hora: o NPC propõe a partir de duas horas à frente. */
export const NO_TIME_LEAD_MIN = 120;
/** Outra reunião viva a menos disto (de um lado ou do outro) ocupa o horário. */
export const CONFLICT_MIN = 60;
/** Escore abaixo disto (e de 0 para cima): o NPC empurra para depois de 24 horas. */
export const ACCEPT_SCORE = 250;
export const LATER_LEAD_H = 24;
/** Proposta sem resposta expira depois disto (ou no horário proposto). */
export const PROPOSAL_TTL_H = 6;
/** Depois do comparecimento, o NPC fica isto no gabinete. */
export const MEETING_STAY_MIN = 30;

export type MeetingRole = 'secretary' | 'vice_governor' | 'deputy';
export type Regard = 'good' | 'neutral' | 'bad';

export const ROLE_TERM = { secretary: 300, vice_governor: 250, deputy_base: 150, deputy_outside: -100 } as const;
export const REGARD_TERM: Record<Regard, number> = { good: 250, neutral: 0, bad: -450 };
export const INTEREST_CAP = 300;
/** Janela das reações às medidas do governo que entram no interesse. */
export const INTEREST_WINDOW_DAYS = 14;

export interface MeetingInputs {
  role: MeetingRole;
  /** Deputado: da base do governador ou não. */
  bloc?: 'base' | 'outside';
  regard: Regard;
  /** Soma de gov_policy_reactions.impact do NPC na janela. */
  impact_sum: number;
  /** Temperamento: lealdade, 0 a 100. */
  loyalty: number;
}

export interface MeetingTerms {
  role: number;
  regard: number;
  interest: number;
  loyalty: number;
  score: number;
}

export type MeetingAnswer = 'accept' | 'later' | 'refuse';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function roleTerm(i: Pick<MeetingInputs, 'role' | 'bloc'>): number {
  if (i.role === 'secretary') return ROLE_TERM.secretary;
  if (i.role === 'vice_governor') return ROLE_TERM.vice_governor;
  return i.bloc === 'base' ? ROLE_TERM.deputy_base : ROLE_TERM.deputy_outside;
}

/** Interesse: metade da soma dos impactos, truncada, entre −300 e +300. */
export const interestTerm = (impactSum: number) => clamp(Math.trunc(impactSum / 2), -INTEREST_CAP, INTEREST_CAP) + 0;

/** Lealdade: (lealdade − 50) × 4, com a lealdade em 0..100. */
export const loyaltyTerm = (loyalty: number) => (clamp(Math.round(loyalty), 0, 100) - 50) * 4;

export function meetingTerms(i: MeetingInputs): MeetingTerms {
  const t = { role: roleTerm(i), regard: REGARD_TERM[i.regard], interest: interestTerm(i.impact_sum), loyalty: loyaltyTerm(i.loyalty) };
  return { ...t, score: t.role + t.regard + t.interest + t.loyalty };
}

export function answerOfScore(score: number): MeetingAnswer {
  if (score < 0) return 'refuse';
  return score < ACCEPT_SCORE ? 'later' : 'accept';
}

// --------------------------------------------------------------------------------------------
// Horários
// --------------------------------------------------------------------------------------------

const minutesOfDay = (d: Date) => d.getUTCHours() * 60 + d.getUTCMinutes();
const startOfDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** Arredonda para cima até a próxima meia hora (segundos zerados). */
export function roundUpToSlot(d: Date): Date {
  const step = SLOT_MIN * MIN_MS;
  return new Date(Math.ceil(d.getTime() / step) * step);
}

export type SlotProblem = 'past' | 'too_soon' | 'too_far' | 'off_hours' | 'off_grid' | 'busy';

/** O que impede o horário, ou null se ele vale. `busy`: inícios das outras reuniões vivas dos dois. */
export function slotProblem(at: Date, now: Date, busy: readonly Date[]): SlotProblem | null {
  const t = at.getTime();
  if (t <= now.getTime()) return 'past';
  if (t < now.getTime() + MIN_LEAD_MIN * MIN_MS) return 'too_soon';
  if (t > now.getTime() + MAX_AHEAD_DAYS * DAY_MS) return 'too_far';
  const m = minutesOfDay(at);
  if (m < OFFICE_FIRST_START_MIN || m > OFFICE_LAST_START_MIN) return 'off_hours';
  if (m % SLOT_MIN !== 0 || at.getUTCSeconds() !== 0 || at.getUTCMilliseconds() !== 0) return 'off_grid';
  if (busy.some((b) => Math.abs(b.getTime() - t) < CONFLICT_MIN * MIN_MS)) return 'busy';
  return null;
}

/** O primeiro horário válido a partir de `from` (inclusive), ou null se não há em MAX_AHEAD_DAYS. */
export function nextFreeSlot(from: Date, now: Date, busy: readonly Date[]): Date | null {
  const floor = Math.max(from.getTime(), now.getTime() + MIN_LEAD_MIN * MIN_MS);
  let at = roundUpToSlot(new Date(floor));
  const limit = now.getTime() + MAX_AHEAD_DAYS * DAY_MS;
  while (at.getTime() <= limit) {
    const m = minutesOfDay(at);
    if (m < OFFICE_FIRST_START_MIN) at = new Date(startOfDay(at) + OFFICE_FIRST_START_MIN * MIN_MS);
    else if (m > OFFICE_LAST_START_MIN) at = new Date(startOfDay(at) + DAY_MS + OFFICE_FIRST_START_MIN * MIN_MS);
    else if (slotProblem(at, now, busy) === null) return at;
    else at = new Date(at.getTime() + SLOT_MIN * MIN_MS);
  }
  return null;
}

export interface MeetingPlan {
  status: 'scheduled' | 'proposed' | 'declined';
  at?: Date;
  /** O NPC mudou a hora que o governador pediu. */
  counter: boolean;
  /** Por que mudou (só no `counter`). */
  why?: SlotProblem | 'later';
}

/**
 * O que o NPC faz com o pedido. `requested`: o instante pedido; `day`: só o dia (sem hora). Recusa:
 * declined. Aceita com hora pedida válida: scheduled. Senão, proposed no primeiro horário livre
 * (depois de 24 horas, no `later`).
 */
export function planMeeting(answer: MeetingAnswer, req: { requested: Date | null; day: Date | null }, now: Date, busy: readonly Date[]): MeetingPlan {
  if (answer === 'refuse') return { status: 'declined', counter: false };
  const laterFloor = new Date(now.getTime() + LATER_LEAD_H * HOUR_MS);
  if (req.requested) {
    const problem = slotProblem(req.requested, now, busy);
    if (answer === 'later' && req.requested.getTime() < laterFloor.getTime()) {
      const at = nextFreeSlot(new Date(Math.max(req.requested.getTime(), laterFloor.getTime())), now, busy);
      return at ? { status: 'proposed', at, counter: true, why: 'later' } : { status: 'declined', counter: false };
    }
    if (problem === null) return { status: 'scheduled', at: req.requested, counter: false };
    const at = nextFreeSlot(req.requested, now, busy);
    return at ? { status: 'proposed', at, counter: true, why: problem } : { status: 'declined', counter: false };
  }
  let from = req.day ? new Date(Math.max(req.day.getTime() + OFFICE_FIRST_START_MIN * MIN_MS, now.getTime() + NO_TIME_LEAD_MIN * MIN_MS)) : new Date(now.getTime() + NO_TIME_LEAD_MIN * MIN_MS);
  if (answer === 'later' && from.getTime() < laterFloor.getTime()) from = laterFloor;
  const at = nextFreeSlot(from, now, busy);
  return at ? { status: 'proposed', at, counter: false } : { status: 'declined', counter: false };
}

/** Proposta: expira no menor entre o pedido + PROPOSAL_TTL_H e o horário proposto. */
export function proposalExpiry(asked: Date, at: Date): Date {
  return new Date(Math.min(asked.getTime() + PROPOSAL_TTL_H * HOUR_MS, at.getTime()));
}

// --------------------------------------------------------------------------------------------
// Falas (template; nada inventado: só o horário, o lugar e a decisão)
// --------------------------------------------------------------------------------------------

const WEEKDAY_PT = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const pad = (n: number) => String(n).padStart(2, '0');

/** "às 15h", "às 15h30", "ao meio-dia". */
export function hourWords(at: Date): string {
  const h = at.getUTCHours();
  const m = at.getUTCMinutes();
  if (h === 12 && m === 0) return 'ao meio-dia';
  return `às ${h}h${m ? pad(m) : ''}`;
}

/** "hoje às 15h", "amanhã às 10h30", "na segunda (14/01) às 9h". */
export function whenWords(at: Date, now: Date): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  const hour = hourWords(at);
  if (days === 0) return `hoje ${hour}`;
  if (days === 1) return `amanhã ${hour}`;
  const wd = at.getUTCDay();
  const art = wd === 0 || wd === 6 ? 'no' : 'na';
  return `${art} ${WEEKDAY_PT[wd]} (${pad(at.getUTCDate())}/${pad(at.getUTCMonth() + 1)}) ${hour}`;
}

/** Data e hora curtas para o painel: "seg 14/01 15:00". */
export function panelWhen(at: Date): string {
  return `${WEEKDAY_PT[at.getUTCDay()]!.slice(0, 3)} ${pad(at.getUTCDate())}/${pad(at.getUTCMonth() + 1)} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`;
}

export interface Addressee {
  /** Sexo do cadastro do governador. */
  sex?: 'f' | 'm' | null;
}

const gov = (a: Addressee) => (a.sex === 'f' ? 'governadora' : 'governador');
const Gov = (a: Addressee) => (a.sex === 'f' ? 'Governadora' : 'Governador');
const senhor = (a: Addressee) => (a.sex === 'f' ? 'a senhora' : 'o senhor');

export type MeetingReplyKind =
  | 'scheduled'
  | 'proposed'
  | 'counter'
  | 'refused'
  | 'existing'
  | 'confirmed'
  | 'dropped'
  | 'cancelled'
  | 'nothing_to_cancel'
  | 'no_slot';

/** A resposta do NPC ao governador. `at`: a hora da reunião (quando há). */
export function replyText(kind: MeetingReplyKind, a: Addressee & { at?: Date; now: Date }): string {
  const when = a.at ? whenWords(a.at, a.now) : '';
  switch (kind) {
    case 'scheduled':
      return `Combinado, ${gov(a)}. Estarei no gabinete do palácio ${when}.`;
    case 'proposed':
      return `Posso ${when}, no gabinete do palácio. Fica bom para ${senhor(a)}?`;
    case 'counter':
      return `Nesse horário não consigo, ${gov(a)}. Posso ${when}, no gabinete do palácio. Pode ser?`;
    case 'refused':
      return `Agora não vejo como, ${gov(a)}. Fica para outra ocasião.`;
    case 'existing':
      return `Já estamos marcados ${when}, ${gov(a)}, no gabinete do palácio.`;
    case 'confirmed':
      return `Fechado. Estarei no gabinete do palácio ${when}.`;
    case 'dropped':
      return `Tudo bem, ${gov(a)}. Quando quiser, é só marcar.`;
    case 'cancelled':
      return `Tudo bem, ${gov(a)}, reunião desmarcada.`;
    case 'nothing_to_cancel':
      return `Não temos reunião marcada, ${gov(a)}.`;
    case 'no_slot':
      return `Não tenho horário livre nas próximas duas semanas, ${gov(a)}.`;
  }
}

/** SMS de lembrete, do próprio NPC. */
export function reminderText(a: Addressee & { at: Date; now: Date }): string {
  return `${Gov(a)}, lembrando: nossa reunião é ${whenWords(a.at, a.now)}, no gabinete do palácio.`;
}

/** SMS de quem esperou e o governador não apareceu. */
export function missedText(a: Addressee): string {
  return `Esperei no gabinete do palácio, ${gov(a)}, e ${senhor(a)} não apareceu.`;
}

/** Memória de quem esperou (com a hora marcada). */
export function missedMemory(a: Addressee & { at: Date }): string {
  return `${a.sex === 'f' ? 'A governadora' : 'O governador'} marcou uma reunião comigo no palácio ${hourWords(a.at)} e não apareceu.`;
}

/** Efeito da falta no par NPC → governador (pontos). */
export const NO_SHOW_POINTS = { trust: -8, anger: 6, affection: -2 } as const;
