// Templates pt-BR de resposta (ADR 0004 §6) e de aviso a terceiros (§7.4).
// A resposta DESCREVE a Decision já tomada; nunca promete o que o Validator não aceitou.
import type { IntentKind } from '../intent.js';
import type { Decision, NotifyTopic, ReasonCode, SocialAnswer } from '../validate/types.js';
import { checkReply, formatBrl, type ReplyViolation } from './ReplyGuard.js';

export interface ReplyContext {
  /** Semente das variantes: hash(decision_id) → resultado determinístico e reprodutível. */
  decision_id: string;
  /** Como o NPC chama o contato ("chefe", nome salvo). */
  requester_label: string;
  npc_name: string;
}

export interface ReplyComposer {
  compose(d: Decision, ctx: ReplyContext): Promise<string>;
}

type Vars = Record<string, string | number | undefined>;
type Template = string | ((v: Vars) => string);

const ACCEPT: Partial<Record<IntentKind, Template[]>> = {
  PICKUP_PLAYER: [
    'Beleza, {req}. Tô saindo agora pra {place}, chego em uns {eta} minutos.',
    'Fechado, {req}. Já tô indo pra {place}, uns {eta} minutos.',
  ],
  DRIVE_TO: [
    'Bora, {req}. Seguindo pra {place}, uns {eta} minutos.',
    'Partiu, {req}. Até {place} são uns {eta} minutos.',
  ],
  NOTIFY_CONTACT: ['Pode deixar, {req}, eu aviso {contact}.'],
  CANCEL_TASK: ['Tudo bem, {req}, cancelado.', 'Beleza, {req}, cancelei aqui.'],
  ACCEPT_JOB: ['Fechado, {req}! Pode contar comigo como motorista.'],
  CONFIRM_OFFER: ['Fechado, {req}! Pode contar comigo como motorista, por {wage} por dia.'],
  QUIT_JOB: ['Entendido, {req}. Foi bom trabalhar com você.'],
};

const DECLINE: Partial<Record<ReasonCode, Template[]>> = {
  R01_UNKNOWN_REQUESTER: ['Desculpa, acho que não tenho seu contato. Quem fala?'],
  R02_NO_ACTIVE_CONTRACT: ['Foi mal, mas não tô trabalhando pra você.'],
  R03_OFF_SHIFT: [
    (v) => `Hoje não dá, ${v.req}, meu expediente acabou${v.shift ? ` às ${v.shift}` : ''}. Amanhã cedo eu tô na ativa.`,
  ],
  R04_NPC_UNAVAILABLE: ['Agora não consigo, {req}. Depois te falo.'],
  R05_MOVEMENT_TASK_ACTIVE: ['Tô no meio de outra corrida agora. Se quiser mudar, cancela e me pede de novo.'],
  R06_NO_VEHICLE: ['Tô sem carro no momento, {req}, não tenho como ir.'],
  R08_TOO_FAR_OR_LATE: ['Fica longe demais pra mim agora, {req}. Não vai dar.'],
  R09_REQUESTER_OFFLINE: ['Não tô conseguindo te achar, {req}. Me chama quando estiver na cidade.'],
  R12_PERSONA_DECLINE: ['Agora não vai dar, {req}. Foi mal.'],
  R13_NOT_EMPLOYER: ['Você não é meu patrão, {req}. Não funciona assim.'],
  R14_JOB_RULES: ['Valeu pelo convite, {req}, mas não posso aceitar.'],
  R15_NOTIFY_CONTENT: ['Esse recado eu não posso passar, {req}.'],
  R16_UPSET: ['Depois do jeito que você me tratou? Agora não, {req}.'],
};

const CLARIFY: Record<string, Template[]> = {
  pickup_place: ['Onde você tá exatamente? Me manda o lugar.', 'Te pego onde? Me passa o lugar certinho.'],
  destination: ['Pra onde exatamente? Me manda o lugar.'],
  contact: ['Quem eu aviso? Não achei essa pessoa nos meus contatos.'],
  contact_number: ['Me passa o número dessa pessoa? Não tenho aqui.'],
  time: ['Que horas, {req}?'],
  intent: ['Não entendi, {req}. Pode repetir?', 'Como assim, {req}? Me explica melhor.'],
};

const NEGOTIATE: Record<string, Template[]> = {
  overtime_fee: ['Fora do horário, só como hora extra: {amount}. Fechado?'],
  salary: ['Topo, mas por {amount} por dia. Fechado?'],
  salary_confirm: ['Fechado em {amount} por dia, {req}?', 'Então fica {amount} por dia, {req}. Fechado?'],
  delay: ['Consigo, mas vou precisar de uns {delay} minutos a mais. Pode ser?'],
  pickup_place: ['Consigo te pegar em {place}. Pode ser?'],
};

const REPLY_ONLY: Partial<Record<IntentKind, Template[]>> = {
  SMALL_TALK: ['Opa, {req}! Precisa de alguma coisa?', 'Fala, {req}. Tô por aqui.'],
  STATUS_QUERY: ['{status}'],
  CANCEL_TASK: ['{status}'],
  CONFIRM_OFFER: ['{status}'],
};

const NOTIFY: Record<NotifyTopic, { withEta?: string; plain: string }> = {
  arriving_home: {
    withEta: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele chega em casa em uns {eta} minutos.',
    plain: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele está chegando em casa.',
  },
  on_the_way: {
    withEta: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele está a caminho, chega em uns {eta} minutos.',
    plain: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele está a caminho.',
  },
  running_late: { plain: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele vai se atrasar um pouco.' },
  arrived: { plain: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele acabou de chegar.' },
  generic_heads_up: { plain: 'Oi, {contact}. Aqui é o {npc}, motorista do {req}. Ele pediu pra eu te dar um alô.' },
};

/** FNV-1a 32 bits: semente estável a partir do decision_id. */
export function seedOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function fill(t: Template, v: Vars): string {
  if (typeof t === 'function') return t(v);
  return t.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ''));
}

function pick(list: Template[] | undefined, seed: number): Template | undefined {
  if (!list || list.length === 0) return undefined;
  return list[seed % list.length];
}

function hhmm(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** Texto do template para a Decision (determinístico). */
export function templateReply(d: Decision, ctx: ReplyContext): string {
  const seed = seedOf(ctx.decision_id);
  const f = d.reply_facts;
  const v: Vars = {
    req: ctx.requester_label,
    npc: ctx.npc_name,
    eta: f.eta_minutes,
    place: f.place_label ?? 'aí',
    contact: f.contact_label ?? 'a pessoa',
    status: f.status_text,
    shift: hhmm(f.shift_ends_at),
    amount: d.counter_offer?.amount_cents !== undefined ? formatBrl(d.counter_offer.amount_cents) : undefined,
    delay: d.counter_offer?.delay_minutes,
    wage: d.job_action?.kind === 'accept_job' ? formatBrl(d.job_action.wage_cents_per_day) : undefined,
  };
  const reason = d.reasons.find((r) => r !== 'R15_NOTIFY_CONTENT') ?? d.reasons[0];
  // ADR 0010 §5.3: pergunta de confirmação de um ato e resposta a ato confirmado.
  const social = f.social;
  if (social?.question && (d.outcome === 'clarify' || d.outcome === 'reply_only')) return social.question;
  if (social?.answer && d.outcome === 'reply_only' && !d.reasons.includes('R11_RATE_LIMITED')) return fill(SOCIAL_ANSWER[social.answer], v);
  const text = baseReply(d, v, seed, reason);
  return social?.question ? `${text} ${social.question}` : text;
}

/** Respostas a atos sociais confirmados (ADR 0010 §5.3). */
const SOCIAL_ANSWER: Record<SocialAnswer, string> = {
  bribe_refused: 'Isso eu não aceito, {req}.',
  pressure_refused: 'Sem base eu não prendo ninguém, {req}.',
  noted: 'Tá anotado, {req}.',
  noted_political: 'Vou pensar nisso, {req}.',
  ack: 'Entendi, {req}.',
};

/** Variante de conversa pelo tom (ADR 0010 §8.2): só faixas, nunca números. */
function toneSmallTalk(d: Decision): Template | undefined {
  const tone = d.reply_facts.tone;
  if (!tone) return undefined;
  if (tone.anger === 'furious') return 'Fala logo o que você quer, {req}.';
  if (tone.anger === 'irritated' || tone.affection === 'hostile') return 'Hum. Fala, {req}.';
  if (tone.affection === 'close' || tone.affection === 'warm') return 'Opa, {req}! Bom falar com você. Precisa de alguma coisa?';
  return undefined;
}

function baseReply(d: Decision, v: Vars, seed: number, reason: ReasonCode | undefined): string {
  let t: Template | undefined;
  switch (d.outcome) {
    case 'accept': {
      const isChained = d.plan.length > 0 && d.plan.every((p) => !p.is_movement || p.initial_status === 'pending');
      if (d.primary_intent === 'DRIVE_TO' && isChained) {
        t = 'Combinado, {req}. Assim que você entrar no carro a gente segue pra {place}.';
      } else if (d.primary_intent === 'PICKUP_PLAYER' && isChained) {
        t = 'Combinado, {req}. No horário eu passo pra te pegar em {place}.';
      } else if (d.primary_intent === 'CONFIRM_OFFER' && d.job_action?.kind !== 'accept_job') {
        t = 'Fechado, {req}. Combinado.';
      } else {
        t = pick(ACCEPT[d.primary_intent], seed) ?? 'Beleza, {req}.';
      }
      let text = fill(t, v);
      const notify = d.plan.find((p) => p.type === 'NOTIFY_CONTACT');
      if (notify && d.primary_intent !== 'NOTIFY_CONTACT') {
        text += notify.start_condition ? ' E aviso {contact} na hora certa.' : ' E já aviso {contact}.';
        text = fill(text, v);
      }
      if (d.notify_refused) text += ' Esse recado pra outra pessoa eu prefiro não mandar.';
      return text;
    }
    case 'decline':
      t = (reason && pick(DECLINE[reason], seed)) || 'Agora não vai dar, {req}.';
      return fill(t, v);
    case 'clarify':
      t = pick(CLARIFY[d.clarify?.[0] ?? 'intent'], seed) ?? 'Não entendi, {req}.';
      return fill(t, v);
    case 'negotiate': {
      const topic = d.counter_offer?.topic ?? 'overtime_fee';
      const needsAmount = topic === 'overtime_fee' || topic === 'salary' || topic === 'salary_confirm';
      if (needsAmount && v.amount === undefined) return fill('Dá pra conversar, {req}. Quanto você pensou?', v);
      t = pick(NEGOTIATE[topic], seed) ?? 'Dá pra conversar, {req}.';
      return fill(t, v);
    }
    case 'reply_only':
      if (d.reasons.includes('R11_RATE_LIMITED')) return fill('Calma, {req}, uma coisa de cada vez.', v);
      if (v.status && (d.primary_intent === 'STATUS_QUERY' || d.primary_intent === 'CANCEL_TASK' || d.primary_intent === 'CONFIRM_OFFER')) return String(v.status);
      t = (d.primary_intent === 'SMALL_TALK' ? toneSmallTalk(d) : undefined) ?? pick(REPLY_ONLY[d.primary_intent], seed) ?? 'Pode falar, {req}.';
      return fill(t, v);
  }
}

export interface ComposedReply {
  text: string;
  source: 'template' | 'candidate';
  /** Violações do candidato (vazio se aceito ou se não havia candidato). */
  violations: ReplyViolation[];
}

/**
 * Escolhe o texto final: o candidato (ex.: do LlmReplyComposer) só passa se o ReplyGuard
 * aprovar; senão, template. Nunca faz nova chamada ao LLM.
 */
export function selectReply(d: Decision, ctx: ReplyContext, candidate?: string): ComposedReply {
  if (candidate !== undefined) {
    const violations = checkReply(candidate, d);
    if (violations.length === 0) return { text: candidate.trim(), source: 'candidate', violations };
    return { text: templateReply(d, ctx), source: 'template', violations };
  }
  return { text: templateReply(d, ctx), source: 'template', violations: [] };
}

export class TemplateReplyComposer implements ReplyComposer {
  async compose(d: Decision, ctx: ReplyContext): Promise<string> {
    return templateReply(d, ctx);
  }
}

export interface NotifyVars {
  contact_label: string;
  npc_name: string;
  requester_label: string;
  eta_minutes?: number;
}

/** Texto do aviso a terceiro: SEMPRE template por NotifyTopic + fatos do motor (nunca o gist). */
export function notifyText(topic: NotifyTopic, v: NotifyVars): string {
  const t = NOTIFY[topic];
  const vars: Vars = { contact: v.contact_label, npc: v.npc_name, req: v.requester_label, eta: v.eta_minutes };
  return fill(v.eta_minutes !== undefined && t.withEta ? t.withEta : t.plain, vars);
}
