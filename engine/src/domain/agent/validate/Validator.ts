// Validator determinístico (ADR 0004 §4.4): FUNÇÃO PURA sobre o snapshot tipado.
// IA propõe, regras validam: nenhuma Intent vira tarefa sem passar por aqui, e um pedido
// recusado/inválido gera plano vazio (zero tarefas, zero comandos físicos).
import type { ClarifyField, Intent, IntentKind } from '../intent.js';
import { addMinutes, driveMinutes, etaMinutes, minutesBetween } from './eta.js';
import { guardGist } from './GistGuard.js';
import { extractWageOffer } from './wage.js';
import {
  ACTIVE_STATUSES,
  OPEN_STATUSES,
  type CounterOffer,
  type Decision,
  type JobAction,
  type NpcSnapshot,
  type Outcome,
  type PendingOffer,
  type PlannedTask,
  type PoliticalFacts,
  type ReasonCode,
  type ReplyFacts,
  type RequesterSnapshot,
  type ResolvedIntent,
  type ResolvedLocation,
  type StartCondition,
  type ValidatorConfig,
  type VirtualClock,
} from './types.js';

/** Ordem de restrição para combinar intenções: o mais restritivo vence. */
const SEVERITY: Record<Outcome, number> = { decline: 4, clarify: 3, negotiate: 2, accept: 1, reply_only: 0 };

const LINK_REQUIRED: ReadonlySet<IntentKind> = new Set(['PICKUP_PLAYER', 'DRIVE_TO', 'NOTIFY_CONTACT', 'CANCEL_TASK']);

interface Verdict {
  outcome: Outcome;
  reason?: ReasonCode;
  clarify?: ClarifyField[];
  counter?: CounterOffer;
  /** Recusado só pelo GistGuard: não conta no outcome do turno, a cadeia segue. */
  notifyRefused?: boolean;
  status?: Pick<ReplyFacts, 'status_text' | 'eta_minutes'>;
  unavailable?: 'sleeping';
  /** Acordado para o patrão (sobreaviso 24 h): a resposta diz que estava dormindo e o NPC paga o custo. */
  woke?: boolean;
  /** Patrão fora do expediente, acordado: atendido sem preço (custo leve 'off_shift_call'). */
  off_shift?: boolean;
  rush?: 'granted' | 'refused';
  cancel?: Decision['cancel'];
  job?: JobAction;
  offer?: PendingOffer;
  resolution?: NonNullable<Decision['offer_resolution']>;
  acceptance?: NonNullable<Decision['offer_acceptance']>;
  /** Pedido político: o que a regra decidiu (vai para reply_facts.political). */
  political?: PoliticalFacts;
  /** DECLINE do parser: o motivo próprio da pessoa (vai para reply_facts.decline_reason). */
  declineReason?: NonNullable<ReplyFacts['decline_reason']>;
}

/**
 * Pedido político (POLITICAL_REQUEST) pela regra, sem efeito no voto nesta etapa:
 *  - deputado da base (mesmo partido do governador), pedido do governador e relação que não é ruim: aceita;
 *  - deputado fora da base, relação ruim, ou quem pede não é o governador: recusa (R20);
 *  - secretário e vice, pedido do governador: encaminham (vão conversar com a bancada da base; o
 *    governo ainda não tem líder na Assembleia). Pedido de outra pessoa: recusa (R20);
 *  - falar à imprensa: secretário e vice falam pelo governo quando o governador pede;
 *  - equipe pessoal (motorista, seguranças) e cidadão comum: fora do alcance (R19).
 */
export function politicalVerdict(
  it: Extract<Intent, { kind: 'POLITICAL_REQUEST' }>,
  bill: ResolvedIntent['bill'],
  snap: Pick<NpcSnapshot, 'civic'>,
  req: Pick<RequesterSnapshot, 'governor'>,
): { outcome: Outcome; reason?: ReasonCode; political: PoliticalFacts } {
  const civic = snap.civic ?? { role: 'civil' as const };
  const facts: PoliticalFacts = {
    action: it.action,
    answer: 'out_of_reach',
    role: civic.role,
    ...(bill ? { bill_number: bill.number, bill_title: bill.title } : it.bill?.number !== undefined ? { bill_number: it.bill.number } : {}),
    ...(!bill && it.bill?.theme ? { bill_theme: it.bill.theme } : {}),
  };
  const refuse = (why: NonNullable<PoliticalFacts['why']>) => ({ outcome: 'decline' as const, reason: 'R20_POLITICAL_REFUSED' as const, political: { ...facts, answer: 'refused' as const, why } });
  switch (civic.role) {
    case 'deputy':
      if (!req.governor) return refuse('not_governor');
      if (civic.bloc !== 'base') return refuse('opposition');
      if (civic.regard === 'bad') return refuse('relation');
      return { outcome: 'accept', political: { ...facts, answer: 'accepted' } };
    case 'secretary':
    case 'vice_governor':
      if (!req.governor) return refuse('not_governor');
      if (it.action === 'press_statement') return { outcome: 'accept', political: { ...facts, answer: 'accepted' } };
      return { outcome: 'reply_only', political: { ...facts, answer: 'forwarded' } };
    default:
      // Governador, prefeito, equipe pessoal e cidadão comum: não têm como agir na Assembleia.
      return { outcome: 'decline', reason: 'R19_POLITICAL_OUT_OF_REACH', political: { ...facts, why: 'no_mandate' } };
  }
}

/** Intenções que uma oferta de hora extra/atraso guarda para revalidar no "sim". */
const REPLAYABLE: ReadonlySet<IntentKind> = new Set(['PICKUP_PLAYER', 'DRIVE_TO', 'NOTIFY_CONTACT']);

/** Oferta MAIS RECENTE do NPC com o solicitante (só ela vale; as anteriores foram substituídas). */
function latestOffer(snap: NpcSnapshot, req: RequesterSnapshot): PendingOffer | undefined {
  return (snap.pending_offers ?? [])
    .filter((o) => o.requester_citizen_id === req.citizen_id && o.npc_citizen_id === snap.citizen_id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))[0];
}

function brl(cents: number): string {
  const reais = Math.floor(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${reais},${String(cents % 100).padStart(2, '0')}`;
}

/** Lembrete da oferta em aberto, só com os números gravados nela (whitelist do ReplyGuard). */
function offerReminder(o: PendingOffer): string {
  if (o.kind === 'job_wage' && o.amount_cents !== undefined) return `A proposta continua de pé: fechado em ${brl(o.amount_cents)} por dia? (sim ou não)`;
  if (o.kind === 'overtime_fee' && o.amount_cents !== undefined) return `A hora extra continua de pé: ${brl(o.amount_cents)}. Fechado? (sim ou não)`;
  if (o.kind === 'delay' && o.delay_minutes !== undefined) return `Ainda dá, com uns ${o.delay_minutes} minutos a mais. Pode ser? (sim ou não)`;
  return 'A proposta continua de pé. Fechado? (sim ou não)';
}

function acceptanceOf(o: PendingOffer): NonNullable<Decision['offer_acceptance']> {
  return {
    offer_id: o.id,
    kind: o.kind,
    ...(o.amount_cents !== undefined ? { amount_cents: o.amount_cents } : {}),
    ...(o.delay_minutes !== undefined ? { delay_minutes: o.delay_minutes } : {}),
  };
}

interface ValidateArgs {
  intents: ResolvedIntent[];
  snap: NpcSnapshot;
  req: RequesterSnapshot;
  clock: VirtualClock;
  cfg: ValidatorConfig;
  turn: TurnInput;
  /** Condições aprovadas por uma oferta confirmada (revalidação do pedido gravado). */
  approved?: { overtime?: boolean; delay?: boolean };
}

/** Dados do turno que as regras usam no lugar da proposta do parser. */
export interface TurnInput {
  /**
   * Texto CRU recebido do jogador. Salário é extraído daqui pela regra; o valor do parser
   * (possivelmente o LLM) é ignorado. Ausente = sem valor (contraproposta pela reserva).
   */
  message_text?: string;
  /** Id do evento de entrada: semente do id da oferta pendente. */
  inbound_event_id?: string;
}

function isMeta(r: ResolvedIntent): boolean {
  return r.intent.kind === 'SMALL_TALK' && r.intent.topic === 'meta';
}

export function validate(
  intents: ResolvedIntent[],
  snap: NpcSnapshot,
  req: RequesterSnapshot,
  clock: VirtualClock,
  cfg: ValidatorConfig,
  turn: TurnInput = {},
): Decision {
  const first = intents[0]?.intent.kind ?? 'ASK_CLARIFICATION';
  if (intents.length === 0) {
    return { outcome: 'clarify', reasons: [], plan: [], clarify: ['intent'], reply_facts: {}, primary_intent: first };
  }
  // 1) R11 taxa: vale para o turno inteiro.
  if (req.turns_last_minute > cfg.maxTurnsPerMinute) {
    return { outcome: 'reply_only', reasons: ['R11_RATE_LIMITED'], plan: [], reply_facts: {}, primary_intent: first };
  }
  const latestAny = latestOffer(snap, req);
  const live = latestAny && Date.parse(latestAny.expires_at) > Date.parse(clock.now) ? latestAny : undefined;
  const confirm = intents.find((r) => r.intent.kind === 'CONFIRM_OFFER');
  const others = intents.filter((r) => r.intent.kind !== 'CONFIRM_OFFER');
  if (confirm && others.some((r) => r.intent.kind !== 'SMALL_TALK')) {
    if (live?.kind === 'job_wage' && confirm.intent.kind === 'CONFIRM_OFFER' && confirm.intent.answer === 'yes') {
      // ADR §4.6, regra 5 (exceção do emprego): "sim, vem me buscar" fecha o contrato e avalia o
      // resto do turno DEPOIS dele, como se o contrato já valesse (o motor aplica o contrato
      // antes das tarefas, na mesma transação).
      return confirmJobThen(confirm, others, { snap, req, clock, cfg, turn });
    }
    if (live) {
      // ADR §4.6, regra 5: com oferta VIVA, confirmação junto com outro pedido (fora conversa
      // fiada) não resolve a oferta nem executa o pedido: pede uma coisa de cada vez.
      return {
        outcome: 'reply_only',
        reasons: [],
        plan: [],
        reply_facts: {
          status_text: 'Uma coisa de cada vez: primeiro me responde a proposta (sim ou não), depois a gente vê o resto.',
        },
        primary_intent: 'CONFIRM_OFFER',
      };
    }
    // Sem oferta viva, o "fechado" não tem a que se referir: ignora e processa o resto do turno.
    return new TurnValidator({ intents: others, snap, req, clock, cfg, turn }).run();
  }
  // Com oferta viva e um turno só de conversa fiada ("valeu"), lembra a proposta em aberto em
  // vez de "precisa de alguma coisa?": o jogador não pode achar que fechou.
  if (live && !confirm && intents.every((r) => r.intent.kind === 'SMALL_TALK') && !intents.some(isMeta)) {
    return {
      outcome: 'reply_only',
      reasons: [],
      plan: [],
      reply_facts: { status_text: offerReminder(live) },
      primary_intent: 'CONFIRM_OFFER',
    };
  }
  // "Sim" à oferta mais recente de hora extra/atraso que guardou um pedido: o pedido GRAVADO é
  // revalidado agora (estado atual do NPC), com só aquela condição aprovada.
  if (confirm?.intent.kind === 'CONFIRM_OFFER' && confirm.intent.answer === 'yes') {
    const latest = latestOffer(snap, req);
    if (
      latest?.replay &&
      (latest.kind === 'overtime_fee' || latest.kind === 'delay') &&
      Date.parse(latest.expires_at) > Date.parse(clock.now)
    ) {
      const approved = latest.kind === 'overtime_fee' ? { overtime: true } : { delay: true };
      const d = new TurnValidator({ intents: latest.replay, snap, req, clock, cfg, turn, approved }).run();
      if (d.outcome === 'accept') {
        d.offer_resolution = { offer_id: latest.id, answer: 'yes' };
        d.offer_acceptance = acceptanceOf(latest);
      }
      delete d.pending_offer; // a revalidação nunca abre oferta nova
      return d;
    }
  }
  return new TurnValidator({ intents, snap, req, clock, cfg, turn }).run();
}

/**
 * "Sim" à oferta de emprego viva + outro pedido no mesmo turno. Primeiro a confirmação sozinha
 * (mesmas regras de "fechado"); se ela não contrata, vale só ela. Se contrata, o resto do turno é
 * avaliado com o estado de DEPOIS do contrato (vínculo com o solicitante, NPC empregado por ele,
 * sem oferta pendente). Pedido aceito: um só aceite com o contrato e o plano. Pedido recusado ou
 * com pergunta: o contrato fecha do mesmo jeito e o motivo do pedido vai em `followup`.
 */
function confirmJobThen(
  confirm: ResolvedIntent,
  others: ResolvedIntent[],
  a: Omit<ValidateArgs, 'intents'>,
): Decision {
  const hire = new TurnValidator({ ...a, intents: [confirm] }).run();
  if (hire.outcome !== 'accept' || hire.job_action?.kind !== 'accept_job') return hire;
  const rest = new TurnValidator({
    ...a,
    intents: others,
    snap: { ...a.snap, employer_citizen_id: a.req.citizen_id, pending_offers: [] },
    req: { ...a.req, has_active_contract: true },
  }).run();
  const hired = {
    job_action: hire.job_action,
    ...(hire.offer_resolution ? { offer_resolution: hire.offer_resolution } : {}),
    ...(hire.offer_acceptance ? { offer_acceptance: hire.offer_acceptance } : {}),
  };
  if (rest.outcome === 'accept') {
    const { pending_offer: _p, counter_offer: _c, ...accepted } = rest;
    return { ...accepted, ...hired, primary_intent: 'CONFIRM_OFFER' };
  }
  if (rest.outcome === 'reply_only') return hire; // conversa/consulta: a contratação responde
  const followup: NonNullable<Decision['followup']> = { outcome: rest.outcome, reasons: rest.reasons };
  if (rest.clarify) followup.clarify = rest.clarify;
  return {
    ...hire,
    reasons: rest.reasons,
    reply_facts: { ...hire.reply_facts, ...(rest.reply_facts.shift_ends_at ? { shift_ends_at: rest.reply_facts.shift_ends_at } : {}) },
    followup,
  };
}

class TurnValidator {
  private readonly verdicts: Verdict[] = [];
  private readonly plan: PlannedTask[] = [];
  /** intenção → seq da ÚLTIMA tarefa que ela gerou (alvo de gatilhos). */
  private readonly lastSeqOf = new Map<number, number>();
  private readonly facts: ReplyFacts = {};

  constructor(private readonly a: ValidateArgs) {}

  run(): Decision {
    this.a.intents.forEach((ri, i) => this.verdicts.push(this.evaluate(ri, i)));

    const counted = this.verdicts.map((v, i) => ({ v, i })).filter(({ v }) => !v.notifyRefused);
    const reasons = unique(this.verdicts.flatMap((v) => (v.reason ? [v.reason] : [])));
    const notifyRefused = this.verdicts.some((v) => v.notifyRefused);

    let outcome: Outcome = 'decline';
    let primary: IntentKind = this.a.intents[0]!.intent.kind;
    if (counted.length > 0) {
      const worst = counted.reduce((acc, cur) => (SEVERITY[cur.v.outcome] > SEVERITY[acc.v.outcome] ? cur : acc));
      outcome = worst.v.outcome;
      // Template: a intenção que definiu o outcome; em empate de aceite, a primeira com efeito.
      const firstEffect = counted.find(({ v }) => v.outcome === outcome);
      primary = this.a.intents[(firstEffect ?? worst).i]!.intent.kind;
    } else {
      primary = 'NOTIFY_CONTACT';
    }

    const decision: Decision = {
      outcome,
      reasons,
      plan: outcome === 'accept' ? this.plan : [],
      reply_facts: this.replyFacts(outcome),
      primary_intent: primary,
    };
    if (outcome === 'clarify') {
      decision.clarify = unique(counted.flatMap(({ v }) => v.clarify ?? [])).slice(0, 3);
      if (decision.clarify.length === 0) decision.clarify = ['intent'];
    }
    if (outcome === 'negotiate') {
      const neg = counted.find(({ v }) => v.outcome === 'negotiate')?.v;
      if (neg?.counter) decision.counter_offer = neg.counter;
      if (neg?.offer) decision.pending_offer = neg.offer;
    }
    if (outcome === 'accept' || outcome === 'reply_only') {
      const resolution = this.verdicts.find((v) => v.resolution)?.resolution;
      if (resolution) decision.offer_resolution = resolution;
    }
    if (outcome === 'accept') {
      const cancel = this.verdicts.find((v) => v.cancel)?.cancel;
      if (cancel) decision.cancel = cancel;
      const job = this.verdicts.find((v) => v.job)?.job;
      if (job) decision.job_action = job;
      const acceptance = this.verdicts.find((v) => v.acceptance)?.acceptance;
      if (acceptance) decision.offer_acceptance = acceptance;
    }
    if (notifyRefused) decision.notify_refused = true;
    const rushV = this.verdicts.find((v) => v.rush)?.rush;
    if (rushV && outcome === 'accept') decision.rush_request = rushV;
    return decision;
  }

  private replyFacts(outcome: Outcome): ReplyFacts {
    const f: ReplyFacts = { ...this.facts };
    const status = this.verdicts.find((v) => v.status)?.status;
    if (status?.status_text) f.status_text = status.status_text;
    if (status?.eta_minutes !== undefined && f.eta_minutes === undefined) f.eta_minutes = status.eta_minutes;
    if (outcome !== 'accept' && outcome !== 'reply_only') {
      // Recusa/pergunta/negociação não cita ETA nem lugar de um plano que não existe.
      delete f.eta_minutes;
      delete f.place_label;
    }
    // ADR 0013 §3.2: pergunta meta ('você é um NPC?') = SMALL_TALK que o template deflete.
    if (outcome === 'reply_only' && this.a.intents.length === 1 && this.a.intents.every(isMeta)) f.deflect = true;
    if (this.verdicts.some((v) => v.unavailable)) f.unavailable = 'sleeping';
    if (outcome === 'accept' && this.verdicts.some((v) => v.woke)) f.woke_up = true;
    if (outcome === 'accept' && this.verdicts.some((v) => v.off_shift)) f.off_shift = true;
    if (this.verdicts.some((v) => v.reason === 'R03_OFF_SHIFT') && this.a.snap.shift_ends_at) {
      f.shift_ends_at = this.a.snap.shift_ends_at;
    }
    const political = this.verdicts.find((v) => v.political)?.political;
    if (political) f.political = political;
    const declineReason = this.verdicts.find((v) => v.declineReason)?.declineReason;
    if (declineReason && outcome === 'decline') f.decline_reason = declineReason;
    // Quem serve o governador, e quem tem cargo público falando com ele, usa o registro do governo
    // (sem gíria nem "foi mal").
    const role = this.a.snap.civic?.role;
    if (this.a.req.relation === 'governor' || (this.a.req.governor && role !== undefined && role !== 'civil')) f.register = 'governo';
    return f;
  }

  private evaluate(ri: ResolvedIntent, i: number): Verdict {
    const { snap, req, cfg } = this.a;
    const it = ri.intent;

    // 2) R12 persona
    if (it.kind === 'DECLINE') return { outcome: 'decline', reason: 'R12_PERSONA_DECLINE', declineReason: it.reason_code };
    // Pedido político: só a regra do cargo (sem vínculo de emprego, sem tarefa).
    if (it.kind === 'POLITICAL_REQUEST') return politicalVerdict(it, ri.bill, snap, req);
    // 3) R01/R02 vínculo
    if (LINK_REQUIRED.has(it.kind)) {
      if (!req.known_contact) return { outcome: 'decline', reason: 'R01_UNKNOWN_REQUESTER' };
      if (!req.has_active_contract) return { outcome: 'decline', reason: 'R02_NO_ACTIVE_CONTRACT' };
    }

    switch (it.kind) {
      case 'SMALL_TALK':
        return { outcome: 'reply_only' };
      case 'STATUS_QUERY':
        return { outcome: 'reply_only', status: this.statusFacts(it.about) };
      case 'ASK_CLARIFICATION':
        return { outcome: 'clarify', clarify: [...it.missing] };
      case 'NEGOTIATE': {
        const counter = this.counterFor(it.topic);
        const kind = it.topic === 'salary' ? 'raise' : it.topic;
        const fields: Partial<PendingOffer> = {};
        if (counter.amount_cents !== undefined) {
          fields.amount_cents = counter.amount_cents;
          fields.unit = kind === 'raise' ? 'day' : 'request';
        }
        return { outcome: 'negotiate', counter, offer: this.newOffer(kind, fields) };
      }
      case 'CANCEL_TASK':
        return this.evaluateCancel(it.scope);
      case 'QUIT_JOB':
        // Task E: o segurança não sai do posto, nem dispensado nem por conta própria.
        if (snap.duty === 'guard') return { outcome: 'decline', reason: 'R18_STAY_ON_POST' };
        if (it.initiated_by === 'employer') {
          if (snap.employer_citizen_id !== req.citizen_id) return { outcome: 'decline', reason: 'R13_NOT_EMPLOYER' };
          return { outcome: 'accept', job: { kind: 'end_contract', initiated_by: 'employer' } };
        }
        if (snap.employer_citizen_id === null) return { outcome: 'decline', reason: 'R14_JOB_RULES' };
        return { outcome: 'accept', job: { kind: 'end_contract', initiated_by: 'self' } };
      case 'ACCEPT_JOB':
        return this.evaluateJobOffer();
      case 'CONFIRM_OFFER':
        return this.evaluateConfirm(it.answer);
      case 'NOTIFY_CONTACT':
        return this.evaluateNotify(ri, it, i);
      case 'PICKUP_PLAYER':
      case 'DRIVE_TO':
        return this.evaluateMovement(ri, it, i);
    }
  }

  /**
   * ACCEPT_JOB nunca é aceito no mesmo turno (decisão da guardiã). O valor do parser (regras ou
   * LLM) é IGNORADO: a regra extrai o salário do texto cru (`extractWageOffer`), converte para
   * diária e devolve "Fechado em R$ X por dia?" como oferta pendente. Ambíguo, ausente ou acima
   * do teto → contraproposta pelo salário de reserva. Abaixo da reserva → recusa.
   */
  private evaluateJobOffer(): Verdict {
    const { snap, cfg } = this.a;
    if (snap.employer_citizen_id !== null) return { outcome: 'decline', reason: 'R14_JOB_RULES' };
    const ex = extractWageOffer(this.a.turn.message_text ?? '', cfg.wageRules);
    // Diária em reais inteiros (a cobrança ao Qbox é em reais; job_offers exige múltiplo de 100).
    const perDay = ex.status === 'ok' ? Math.floor(ex.cents_per_day / 100) * 100 : undefined;
    if (perDay !== undefined && perDay < snap.reservation_wage_cents_per_day) {
      return { outcome: 'decline', reason: 'R14_JOB_RULES' };
    }
    const usePlayerValue = perDay !== undefined && perDay <= cfg.maxWageCentsPerDay;
    const amount = usePlayerValue ? perDay : snap.reservation_wage_cents_per_day;
    return {
      outcome: 'negotiate',
      ...(usePlayerValue ? {} : { reason: 'R14_JOB_RULES' as const }),
      counter: { topic: usePlayerValue ? 'salary_confirm' : 'salary', amount_cents: amount, unit: 'day' },
      offer: this.newOffer('job_wage', { amount_cents: amount, unit: 'day' }),
    };
  }

  /** Intenções do turno que uma oferta de hora extra/atraso destrava ao "sim". */
  private replayable(): ResolvedIntent[] {
    return this.a.intents.filter((r) => REPLAYABLE.has(r.intent.kind));
  }

  private newOffer(kind: PendingOffer['kind'], fields: Partial<PendingOffer>, replay?: ResolvedIntent[]): PendingOffer {
    const { snap, req, clock, cfg, turn } = this.a;
    return {
      ...fields,
      id: turn.inbound_event_id ? `offer:${turn.inbound_event_id}` : `offer:${req.citizen_id}:${clock.now}`,
      kind,
      npc_citizen_id: snap.citizen_id,
      requester_citizen_id: req.citizen_id,
      ...(replay && replay.length > 0 ? { replay } : {}),
      created_at: clock.now,
      expires_at: addMinutes(clock.now, cfg.offerTtlMinutes),
    };
  }

  /**
   * Resposta a oferta pendente. Só vale a oferta MAIS RECENTE do NPC com este jogador (as
   * anteriores foram substituídas); o "sim" resolve exatamente essa, pelo tipo dela. O valor
   * vem SEMPRE da oferta gravada, nunca desta mensagem. (Hora extra/atraso com pedido gravado
   * são revalidados em `validate`, antes de chegar aqui.)
   */
  private evaluateConfirm(answer: 'yes' | 'no'): Verdict {
    const { snap, req, clock, cfg } = this.a;
    const latest = latestOffer(snap, req);
    if (!latest || Date.parse(latest.expires_at) <= Date.parse(clock.now)) {
      return {
        outcome: 'reply_only',
        status: { status_text: latest ? 'Essa proposta já expirou. Se quiser, me faz de novo.' : 'Não tenho proposta pendente com você.' },
      };
    }
    const resolution = { offer_id: latest.id, answer } as const;
    if (answer === 'no') {
      return { outcome: 'reply_only', status: { status_text: 'Tudo bem, fica pra próxima.' }, resolution };
    }
    const acceptance = acceptanceOf(latest);
    if (latest.kind === 'job_wage') {
      const amount = latest.amount_cents ?? -1;
      if (
        snap.employer_citizen_id !== null ||
        amount < snap.reservation_wage_cents_per_day ||
        amount > Math.max(cfg.maxWageCentsPerDay, snap.reservation_wage_cents_per_day)
      ) {
        return { outcome: 'decline', reason: 'R14_JOB_RULES' };
      }
      return { outcome: 'accept', job: { kind: 'accept_job', wage_cents_per_day: amount, offer_id: latest.id }, resolution, acceptance };
    }
    // raise, pickup_place e hora extra/atraso sem pedido gravado: o motor (C3/C5) aplica pelo tipo.
    return { outcome: 'accept', resolution, acceptance };
  }

  private counterFor(topic: CounterOffer['topic']): CounterOffer {
    // Valores SÓ de regras/config (C5); nunca o proposed_amount_cents do parser.
    if (topic === 'overtime_fee') return { topic, amount_cents: this.a.cfg.overtimeFeeCents };
    if (topic === 'salary') return { topic, amount_cents: this.a.snap.reservation_wage_cents_per_day };
    return { topic };
  }

  private statusFacts(about: 'eta' | 'location' | 'general'): NonNullable<Verdict['status']> {
    const { snap } = this.a;
    const active = snap.tasks.find((t) => t.is_movement && ACTIVE_STATUSES.includes(t.status));
    // A corrida do próprio solicitante nunca é "outra corrida" (bug 4).
    const mine = active !== undefined && active.requester_citizen_id === this.a.req.citizen_id;
    const verb = active?.type === 'PICKUP_PLAYER' ? 'indo te buscar' : 'te levando';
    if (active && active.eta_minutes !== undefined && about !== 'location') {
      const eta = Math.max(1, Math.ceil(active.eta_minutes));
      const when = eta === 1 ? 'chego em 1 minuto' : `chego em uns ${eta} minutos`;
      return { status_text: mine ? `Tô ${verb}, ${when}.` : `Tô a caminho, ${when}.`, eta_minutes: eta };
    }
    if (active) {
      if (mine) return { status_text: `Tô ${verb}${active.type === 'DRIVE_TO' && active.place_label ? ` até ${active.place_label}` : ''}.` };
      return { status_text: active.place_label ? `Tô a caminho de ${active.place_label}.` : 'Tô no meio de uma corrida.' };
    }
    if (snap.logical_place_label) return { status_text: `Tô em ${snap.logical_place_label}, sem corrida agora.` };
    return { status_text: 'Tô sem corrida agora.' };
  }

  private evaluateCancel(scope: 'current' | 'chain'): Verdict {
    const mine = this.a.snap.tasks.filter(
      (t) => t.requester_citizen_id === this.a.req.citizen_id && OPEN_STATUSES.includes(t.status),
    );
    if (mine.length === 0) return { outcome: 'reply_only', status: { status_text: 'Não tem nada pra cancelar.' } };
    let targets = mine;
    if (scope === 'current') {
      const active = mine.filter((t) => ACTIVE_STATUSES.includes(t.status));
      if (active.length > 0) targets = active;
    }
    return { outcome: 'accept', cancel: { scope, task_ids: targets.map((t) => t.task_id) } };
  }

  private evaluateNotify(ri: ResolvedIntent, it: Extract<Intent, { kind: 'NOTIFY_CONTACT' }>, i: number): Verdict {
    const { req, clock, cfg } = this.a;
    // 7) R10 contato resolvido
    if (!ri.contact) {
      return {
        outcome: 'clarify',
        reason: 'R10_CONTACT_UNKNOWN',
        clarify: [it.contact.kind === 'named' ? 'contact' : 'contact_number'],
      };
    }
    // 12) R15 GistGuard: recusa só o aviso; o texto livre nunca vai para tasks.params.
    const ref = 'ref' in it.when ? it.when.ref : undefined;
    const refSeq = ref !== undefined ? this.lastSeqOf.get(ref) : undefined;
    const refTask = refSeq !== undefined ? this.plan.find((p) => p.seq === refSeq) : undefined;
    const allowed = this.plan.flatMap((p) => (p.eta_minutes !== undefined ? [Math.ceil(p.eta_minutes)] : []));
    const verdict = guardGist({
      gist: it.gist,
      allowedNumbers: allowed,
      destinationIsRequesterHome: this.a.intents.some(
        (r, j) =>
          j < i &&
          ((r.intent.kind === 'DRIVE_TO' && r.intent.destination.kind === 'requester_home') ||
            (r.intent.kind === 'PICKUP_PLAYER' && r.intent.then_to?.kind === 'requester_home')),
      ),
    });
    if (!verdict.ok) return { outcome: 'decline', reason: 'R15_NOTIFY_CONTENT', notifyRefused: true };

    let start: StartCondition | null = null;
    let deadline = addMinutes(clock.now, cfg.deadlineSlackMinutes);
    const w = it.when;
    if ((w.type === 'eta_below' || w.type === 'on_intent_state') && refSeq !== undefined) {
      start = w.type === 'eta_below' ? { type: 'eta_below', seq: refSeq, minutes: w.minutes } : { type: 'after_task', seq: refSeq, state: w.state };
      if (refTask) deadline = refTask.deadline_virtual;
    } else if (w.type === 'at_virtual_time') {
      start = { type: 'at_virtual_time', at: w.at };
      deadline = addMinutes(w.at, cfg.deadlineSlackMinutes);
    } else if (w.type === 'after_minutes') {
      const at = addMinutes(clock.now, w.minutes);
      start = { type: 'at_virtual_time', at };
      deadline = addMinutes(at, cfg.deadlineSlackMinutes);
    }
    const seq = this.plan.length;
    this.plan.push({
      seq,
      intent_index: i,
      type: 'NOTIFY_CONTACT',
      is_movement: false,
      initial_status: start ? 'pending' : 'accepted',
      start_condition: start,
      params: { contact: ri.contact, topic: verdict.topic, requester_citizen_id: req.citizen_id },
      deadline_virtual: deadline,
    });
    this.lastSeqOf.set(i, seq);
    this.facts.contact_label ??= ri.contact.label;
    return { outcome: 'accept' };
  }

  private evaluateMovement(
    ri: ResolvedIntent,
    it: Extract<Intent, { kind: 'PICKUP_PLAYER' | 'DRIVE_TO' }>,
    i: number,
  ): Verdict {
    const { snap, req, clock, cfg } = this.a;
    // 4) R04 disponibilidade. Dormindo, o patrão acorda o NPC (sai com atraso, bug 2); os demais
    // pedidos recebem "tô dormindo".
    const sleeping = snap.status === 'alive' && !snap.incapacitated && snap.activity.name === 'sleep';
    let wakeDelay = 0;
    let woke = false;
    if (snap.status !== 'alive' || snap.incapacitated || !snap.activity.interruptible) {
      if (sleeping && req.has_active_contract) {
        wakeDelay = cfg.wakeUpMinutes;
        woke = true;
      }
      else return { outcome: 'decline', reason: 'R04_NPC_UNAVAILABLE', ...(sleeping ? { unavailable: 'sleeping' as const } : {}) };
    }
    // Passageiro a bordo (bug 13): o pedido de destino vira DRIVE_TO sobre o carro já materializado.
    const aboard = snap.aboard && snap.aboard.requester_citizen_id === req.citizen_id ? snap.aboard : undefined;
    let kind: 'PICKUP_PLAYER' | 'DRIVE_TO' = it.kind;
    let loc = ri.location;
    let thenLoc = ri.then_location;
    if (aboard && it.kind === 'PICKUP_PLAYER') {
      // "vem me buscar e me leva pra X" com o jogador já no carro: só o trecho até X.
      if (!it.then_to) return { outcome: 'clarify', clarify: ['destination'] };
      kind = 'DRIVE_TO';
      loc = ri.then_location;
      thenLoc = undefined;
    }
    // Apressar: só urgência alta/emergência, com a flag ligada; acima do teto diário, ritmo normal.
    const wantsRush = cfg.rushEnabled && (it.urgency === 'high' || it.urgency === 'emergency');
    const rush = wantsRush && (req.rush_requests_today ?? 0) < cfg.rushMaxPerDay;
    const rushV: Pick<Verdict, 'rush'> = wantsRush ? { rush: rush ? 'granted' : 'refused' } : {};
    // 5) R03 expediente. O patrão (empregador do contrato) nunca recebe recusa seca nem preço fora do
    // expediente: é atendido direto, sem negociação (acordado, aceita com custo leve na relação,
    // 'off_shift_call'; dormindo, abre com "tava dormindo", o ETA soma o tempo de acordar e vale o
    // 'woken_up'). A hora extra cobrada pelo ledger fica para depois (BACKLOG; emenda do ADR 0004).
    // Quem não é o patrão só negocia hora extra com urgência e a flag allowOvertimeNegotiation (default
    // false, sem efeito no caminho do patrão); senão R03 recusa. ATENÇÃO: os ramos de recusa e de hora
    // extra para quem não é patrão são inalcançáveis, porque o R02 (sem contrato ativo) vem antes e
    // recusa; ficam só como defesa. A pergunta direta NEGOTIATE overtime_fee (counterFor) é outro caminho,
    // anterior à main, e segue como estava.
    let offShift = false;
    if (!snap.on_shift && !this.a.approved?.overtime) {
      if (req.has_active_contract) {
        offShift = true;
      } else {
        const urgent = it.urgency === 'high' || it.urgency === 'emergency';
        if (urgent && cfg.allowOvertimeNegotiation) {
          return {
            outcome: 'negotiate',
            reason: 'R03_OFF_SHIFT',
            counter: { topic: 'overtime_fee', amount_cents: cfg.overtimeFeeCents },
            offer: this.newOffer('overtime_fee', { amount_cents: cfg.overtimeFeeCents, unit: 'request' }, this.replayable()),
          };
        }
        return { outcome: 'decline', reason: 'R03_OFF_SHIFT' };
      }
    }
    // 6) R09 solicitante online
    if (kind === 'PICKUP_PLAYER' && !req.online) return { outcome: 'decline', reason: 'R09_REQUESTER_OFFLINE' };
    // 7) R07 lugar resolvido
    if (!loc) {
      return {
        outcome: 'clarify',
        reason: 'R07_LOCATION_UNRESOLVED',
        clarify: [kind === 'PICKUP_PLAYER' ? 'pickup_place' : 'destination'],
      };
    }
    if (kind === 'PICKUP_PLAYER' && it.kind === 'PICKUP_PLAYER' && it.then_to && !thenLoc) {
      return { outcome: 'clarify', reason: 'R07_LOCATION_UNRESOLVED', clarify: ['destination'] };
    }

    // 8) R05 um deslocamento ativo por cidadão
    const active = snap.tasks.filter((t) => t.is_movement && ACTIVE_STATUSES.includes(t.status));
    const pendingMine = snap.tasks.filter(
      (t) => t.is_movement && t.status === 'pending' && t.requester_citizen_id === req.citizen_id,
    );
    const plannedMovement = [...this.plan].reverse().find((p) => p.is_movement);
    let dependsOnExisting: string | null = null;
    // A própria corrida do solicitante em andamento não é "outra corrida" (bug 4): responde o
    // estado dela em vez da recusa R05.
    const r05 = (): Verdict =>
      active.length > 0 && active.every((t) => t.requester_citizen_id === req.citizen_id)
        ? { outcome: 'reply_only', reason: 'R05_MOVEMENT_TASK_ACTIVE', status: this.statusFacts('general') }
        : { outcome: 'decline', reason: 'R05_MOVEMENT_TASK_ACTIVE' };
    if (kind === 'PICKUP_PLAYER') {
      if (active.length > 0 || pendingMine.length > 0 || plannedMovement) return r05();
    } else if (!plannedMovement && (active.length > 0 || pendingMine.length > 0)) {
      // Exceção: DRIVE_TO do mesmo solicitante com o PICKUP dele ativo → tarefa encadeada.
      const pickup = active.find((t) => t.type === 'PICKUP_PLAYER' && t.requester_citizen_id === req.citizen_id);
      if (!pickup || active.length > 1 || pendingMine.length > 0) return r05();
      dependsOnExisting = pickup.task_id;
    }

    // 9) R06 veículo
    const v = snap.vehicle;
    if (!v || !(v.state === 'ok' || (v.state === 'damaged' && cfg.allowDamagedVehicle))) {
      return { outcome: 'decline', reason: 'R06_NO_VEHICLE' };
    }

    // 10) R08 distância/tempo (tudo em minutos virtuais)
    const origin = plannedMovement ? lastCoords(plannedMovement) : snap.logical_position;
    // Pressa: viagem ~20% mais curta. Dormindo: soma o tempo de acordar e sair.
    const speedUp = rush ? 0.8 : 1;
    let leg1 =
      (plannedMovement || dependsOnExisting || aboard ? driveMinutes(origin, loc.coords, cfg) : etaMinutes(origin, loc.coords, cfg)) * speedUp +
      wakeDelay;
    // Task F: o motorista de prontidão do governador nasce perto dele logo depois do aceite; a busca
    // promete no máximo o teto real (LW_GOV_DRIVER_MAX_ETA_S), mesmo partindo de longe ou acordando.
    // Só quando o embarque é onde o governador está (até near_m da posição fresca dele), a mesma
    // condição do TaskEngine (spawn e âncora): "me busca no aeroporto" a 4 km segue o fluxo de sempre.
    let standbyEta: ReplyFacts['standby_eta'];
    const sb = snap.standby;
    const govAt = sb?.requester_xyz ?? null;
    const pickupAtGov = govAt !== null && sb !== undefined && Math.hypot(loc.coords.x - govAt.x, loc.coords.y - govAt.y) <= sb.near_m;
    if (sb && pickupAtGov && kind === 'PICKUP_PLAYER' && !plannedMovement && !dependsOnExisting) {
      leg1 = Math.min(leg1, sb.max_eta_minutes);
      const near = Math.hypot(origin.x - loc.coords.x, origin.y - loc.coords.y) <= sb.near_m;
      standbyEta = near && !woke ? 'arriving' : 'minutes';
    }
    const leg2 = kind === 'PICKUP_PLAYER' && thenLoc ? driveMinutes(loc.coords, thenLoc.coords, cfg) * speedUp : 0;
    // Prontidão: o teto da busca é o real (LW_GOV_DRIVER_MAX_ETA_S), não LW_TASK_MAX_ETA_MIN (que, em
    // minutos virtuais, fica abaixo dele com a escala alta).
    if ((!standbyEta && leg1 > cfg.maxEtaMinutes) || leg2 > cfg.maxEtaMinutes) return { outcome: 'decline', reason: 'R08_TOO_FAR_OR_LATE' };

    let start: StartCondition | null = null;
    let offset = 0;
    const w = it.when;
    if (w.type === 'at_virtual_time') {
      start = { type: 'at_virtual_time', at: w.at };
      offset = Math.max(0, minutesBetween(clock.now, w.at));
    } else if (w.type === 'after_minutes') {
      offset = w.minutes;
      start = { type: 'at_virtual_time', at: addMinutes(clock.now, offset) };
    } else if (w.type === 'on_intent_state' && this.lastSeqOf.has(w.ref)) {
      start = { type: 'after_task', seq: this.lastSeqOf.get(w.ref)!, state: w.state };
    } else if (plannedMovement) {
      start = { type: 'after_task', seq: plannedMovement.seq, state: 'completed' };
    } else if (dependsOnExisting) {
      start = { type: 'after_existing_task', task_id: dependsOnExisting, state: 'completed' };
    }
    if (plannedMovement) {
      offset = Math.max(offset, minutesBetween(clock.now, plannedMovement.deadline_virtual) - cfg.deadlineSlackMinutes);
    }
    if (snap.shift_ends_at && snap.on_shift && !this.a.approved?.delay && !this.a.approved?.overtime) {
      const overflow = minutesBetween(addMinutes(snap.shift_ends_at, cfg.shiftToleranceMinutes), addMinutes(clock.now, offset + leg1 + leg2));
      if (overflow > 0) {
        const delay = Math.min(240, Math.ceil(overflow));
        return {
          outcome: 'negotiate',
          reason: 'R08_TOO_FAR_OR_LATE',
          counter: { topic: 'delay', delay_minutes: delay },
          offer: this.newOffer('delay', { delay_minutes: delay }, this.replayable()),
        };
      }
    }

    const deadline1 = addMinutes(clock.now, offset + leg1 + cfg.deadlineSlackMinutes);
    const seq = this.plan.length;
    if (kind === 'PICKUP_PLAYER') {
      this.plan.push({
        seq,
        intent_index: i,
        type: 'PICKUP_PLAYER',
        is_movement: true,
        initial_status: start ? 'pending' : 'accepted',
        start_condition: start,
        params: { pickup: loc, requester_citizen_id: req.citizen_id, ...(rush ? { rush: true as const } : {}) },
        eta_minutes: leg1,
        deadline_virtual: deadline1,
      });
      this.lastSeqOf.set(i, seq);
      if (thenLoc) {
        this.plan.push({
          seq: seq + 1,
          intent_index: i,
          type: 'DRIVE_TO',
          is_movement: true,
          initial_status: 'pending',
          start_condition: { type: 'after_task', seq, state: 'completed' },
          params: { destination: thenLoc, requester_citizen_id: req.citizen_id, ...(rush ? { rush: true as const } : {}) },
          eta_minutes: leg2,
          deadline_virtual: addMinutes(deadline1, leg2),
        });
        this.lastSeqOf.set(i, seq + 1);
      }
    } else {
      this.plan.push({
        seq,
        intent_index: i,
        type: 'DRIVE_TO',
        is_movement: true,
        initial_status: start ? 'pending' : 'accepted',
        start_condition: start,
        params: {
          destination: loc,
          requester_citizen_id: req.citizen_id,
          ...(rush ? { rush: true as const } : {}),
          ...(aboard ? { inherit_entity_from_task_id: aboard.task_id } : {}),
        },
        eta_minutes: leg1,
        deadline_virtual: deadline1,
      });
      this.lastSeqOf.set(i, seq);
    }
    if (this.facts.eta_minutes === undefined) {
      // Prontidão: o número dito é em minutos REAIS (ceil do teto), não os minutos virtuais.
      this.facts.eta_minutes = standbyEta && sb ? Math.max(1, sb.eta_real_minutes) : Math.max(1, Math.ceil(leg1));
      this.facts.place_label = labelOf(loc);
      if (standbyEta) this.facts.standby_eta = standbyEta;
    }
    return { outcome: 'accept', ...rushV, ...(woke ? { woke: true } : {}), ...(offShift && !woke ? { off_shift: true } : {}) };
  }
}

function lastCoords(p: PlannedTask): { x: number; y: number; z: number } {
  if (p.type === 'PICKUP_PLAYER') return p.params.pickup.coords;
  if (p.type === 'DRIVE_TO') return p.params.destination.coords;
  throw new Error('tarefa sem coordenadas');
}

function labelOf(loc: ResolvedLocation): string {
  return loc.kind === 'place' ? loc.label : 'onde você está';
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
