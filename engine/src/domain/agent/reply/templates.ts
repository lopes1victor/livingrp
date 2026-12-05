// Templates pt-BR de resposta (ADR 0004 §6) e de aviso a terceiros (§7.4).
// A resposta DESCREVE a Decision já tomada; nunca promete o que o Validator não aceitou.
import type { IntentKind } from '../intent.js';
import type { Decision, NotifyTopic, ReasonCode, SocialAnswer } from '../validate/types.js';
import { safeLabel, type ImmersionMetricsSink } from './ImmersionGuard.js';
import { checkReply, formatBrl, type ReplyViolation } from './ReplyGuard.js';
import { allFillerTexts } from './filler.js';
import { allGuardTexts, GUARD_FIXED, GUARD_SMALL_TALK, principalRef, type ReplyVoice } from './voice.js';
import {
  ACCEPT_GOV,
  billRef,
  CLARIFY_GOV,
  DECLINE_GOV,
  MISC_GOV,
  PERSONA_DECLINE,
  politicalTemplate,
  registerTexts,
  SMALL_TALK_GOV,
  type Register,
  type Template,
  type Vars,
} from './registers.js';

export interface ReplyContext {
  /** Semente das variantes: hash(decision_id) → resultado determinístico e reprodutível. */
  decision_id: string;
  /** Como o NPC chama o contato ("chefe", nome salvo). */
  requester_label: string;
  npc_name: string;
  /** Equipe de segurança (Task E): banco de frases da função e do temperamento. */
  voice?: ReplyVoice;
}

export interface ReplyComposer {
  compose(d: Decision, ctx: ReplyContext): Promise<string>;
}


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
  R04_NPC_UNAVAILABLE: [(v) => (v.sleeping ? `Tô dormindo agora, ${v.req}. Me chama quando eu acordar.` : `Agora não consigo, ${v.req}. Depois te falo.`)],
  R05_MOVEMENT_TASK_ACTIVE: ['Tô no meio de outra corrida agora. Se quiser mudar, cancela e me pede de novo.'],
  R06_NO_VEHICLE: ['Tô sem carro no momento, {req}, não tenho como ir.'],
  R08_TOO_FAR_OR_LATE: ['Fica longe demais pra mim agora, {req}. Não vai dar.'],
  R09_REQUESTER_OFFLINE: ['Não tô conseguindo te achar, {req}. Me chama quando estiver na cidade.'],
  R12_PERSONA_DECLINE: ['Agora não vai dar, {req}. Foi mal.'],
  R13_NOT_EMPLOYER: ['Você não é meu patrão, {req}. Não funciona assim.'],
  R14_JOB_RULES: ['Valeu pelo convite, {req}, mas não posso aceitar.'],
  R15_NOTIFY_CONTENT: ['Esse recado eu não posso passar, {req}.'],
  R16_UPSET: ['Depois do jeito que você me tratou? Agora não, {req}.'],
  R17_NO_LEGAL_BASIS: ['Sem mandado nem flagrante eu não posso prender ninguém, {req}.'],
  R18_STAY_ON_POST: [GUARD_FIXED.stay_on_post],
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

/** Pergunta meta do jogador (ADR 0013 §3.2): a pessoa não entende e segue a conversa. */
const DEFLECT: Template[] = ['Hã? Não entendi, {req}.', 'Como assim, {req}? Não entendi essa.', 'Eita, {req}, do que você tá falando?'];

/** Frases fixas usadas em mais de um ponto (e varridas pelo IMM-01). */
const MISC = {
  r05_hint: ' Se quiser mudar, cancela e me pede de novo.',
  woke_up: 'Tava dormindo, {req}, mas já vou.',
  drive_chained: 'Combinado, {req}. Assim que você entrar no carro a gente segue pra {place}.',
  pickup_chained: 'Combinado, {req}. No horário eu passo pra te pegar em {place}.',
  // Task F: busca de prontidão do governador (ETA real de no máximo 1–2 minutos: ceil(LW_GOV_DRIVER_MAX_ETA_S/60)).
  standby_arriving: 'Já estou chegando, {req}.',
  standby_one_minute: 'Beleza, {req}. Chego em 1 minuto.',
  standby_minutes: 'Beleza, {req}. Chego em {eta} minutos.',
  confirm_plain: 'Fechado, {req}. Combinado.',
  hired_go_now: ' Já tô indo pra {place}, uns {eta} minutos.',
  hired_go_later: ' No horário eu passo em {place}.',
  hired_followup_retry: ' Sobre a corrida, me pede de novo que eu te digo como fica.',
  accept_default: 'Beleza, {req}.',
  notify_timed: ' E aviso {contact} na hora certa.',
  notify_now: ' E já aviso {contact}.',
  notify_refused: ' Esse recado pra outra pessoa eu prefiro não mandar.',
  decline_default: 'Agora não vai dar, {req}.',
  clarify_default: 'Não entendi, {req}.',
  negotiate_ask: 'Dá pra conversar, {req}. Quanto você pensou?',
  negotiate_default: 'Dá pra conversar, {req}.',
  rate_limited: 'Calma, {req}, uma coisa de cada vez.',
  reply_default: 'Pode falar, {req}.',
  tone_furious: 'Fala logo o que você quer, {req}.',
  tone_irritated: 'Hum. Fala, {req}.',
  tone_warm: 'Opa, {req}! Bom falar com você. Precisa de alguma coisa?',
} as const;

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
    // Rótulos que vieram do jogador passam pelo guard de imersão (ADR 0013 §3.3).
    req: safeLabel(ctx.requester_label, 'chefe'),
    npc: safeLabel(ctx.npc_name, 'o motorista'),
    eta: f.eta_minutes,
    place: safeLabel(f.place_label, 'aí'),
    contact: safeLabel(f.contact_label, 'a pessoa'),
    status: f.status_text,
    sleeping: f.unavailable === 'sleeping' ? 'sim' : undefined,
    shift: hhmm(f.shift_ends_at),
    amount: d.counter_offer?.amount_cents !== undefined ? formatBrl(d.counter_offer.amount_cents) : undefined,
    delay: d.counter_offer?.delay_minutes,
    wage: d.job_action?.kind === 'accept_job' ? formatBrl(d.job_action.wage_cents_per_day) : undefined,
    // Task E: quem a equipe de segurança protege, no gênero do principal (frase do R18).
    principal_ref: ctx.voice ? principalRef(ctx.voice) : undefined,
  };
  const reason = d.reasons.find((r) => r !== 'R15_NOTIFY_CONTENT') ?? d.reasons[0];
  // ADR 0013 §3.2: pergunta meta do jogador, sem ato social: a pessoa não entende.
  if (f.deflect) return fill(pick(DEFLECT, seed)!, v);
  const social = f.social;
  // Pedido político: a resposta dele vem primeiro; o suborno ou a pressão confirmados no mesmo turno
  // ganham a recusa no fim (o turno político nunca abre pergunta de confirmação).
  const political = f.political;
  if (political && !d.reasons.includes('R11_RATE_LIMITED')) {
    const pv = { ...v, bill: billRef(political) };
    const own = fill(politicalTemplate(political, registerOf(d, ctx.voice)), pv);
    const refusal = social?.answer === 'bribe_refused' || social?.answer === 'pressure_refused' ? ` ${fill(SOCIAL_ANSWER[social.answer], v)}` : '';
    if (d.primary_intent === 'POLITICAL_REQUEST') return own + refusal;
    // Pedido político junto de outro pedido (a corrida, o recado): o outro responde, e o político vai junto.
    return `${baseReply(d, v, seed, reason, ctx.voice)} ${own}${refusal}`;
  }
  // ADR 0010 §5.3: pergunta de confirmação de um ato e resposta a ato confirmado.
  if (social?.question && (d.outcome === 'clarify' || d.outcome === 'reply_only')) return social.question;
  if (social?.answer && d.outcome === 'reply_only' && !d.reasons.includes('R11_RATE_LIMITED')) return fill(SOCIAL_ANSWER[social.answer], v);
  const text = baseReply(d, v, seed, reason, ctx.voice);
  return social?.question ? `${text} ${social.question}` : text;
}

/** Respostas a atos sociais confirmados (ADR 0010 §5.3). */
const SOCIAL_ANSWER: Record<SocialAnswer, string> = {
  bribe_refused: 'Isso eu não aceito, {req}.',
  pressure_refused: 'Sem base eu não prendo ninguém, {req}.',
  noted: 'Tá anotado, {req}.',
  noted_political: 'Vou pensar nisso, {req}.',
  ack: 'Entendi, {req}.',
  // Aceite do lobby (ADR 0011 §4.3): a regra decide; o texto só comunica.
  support_accepted: 'Pode contar com o meu voto, {req}.',
  support_refused: 'Desse jeito eu não consigo, {req}.',
};

/** Conversa com a equipe de segurança (Task E): o principal ouve o temperamento; os outros, distância. */
function guardSmallTalk(voice: ReplyVoice | undefined, seed: number): Template | undefined {
  if (!voice) return undefined;
  if (!voice.principal) return GUARD_FIXED.stranger;
  return pick(GUARD_SMALL_TALK[voice.temperament ?? 'calmo'], seed);
}

/** Variante de conversa pelo tom (ADR 0010 §8.2): só faixas, nunca números. */
function toneSmallTalk(d: Decision, m: Misc): Template | undefined {
  const tone = d.reply_facts.tone;
  if (!tone) return undefined;
  if (tone.anger === 'furious') return m.tone_furious;
  if (tone.anger === 'irritated' || tone.affection === 'hostile') return m.tone_irritated;
  if (tone.affection === 'close' || tone.affection === 'warm') return m.tone_warm;
  return undefined;
}

type Misc = { [K in keyof typeof MISC]: string };

/** Registro da resposta: o do governo só sem voz própria (a equipe de segurança tem banco de frases). */
function registerOf(d: Decision, voice?: ReplyVoice): Register {
  return d.reply_facts.register === 'governo' && !voice ? 'governo' : 'civil';
}

/** Lista do registro do governo, se houver para a chave; senão a de sempre. */
function byRegister<K extends string>(r: Register, gov: Partial<Record<K, Template[]>>, civil: Partial<Record<K, Template[]>>, key: K): Template[] | undefined {
  return (r === 'governo' ? gov[key] : undefined) ?? civil[key];
}

/** Recusa de persona (R12) pelo motivo que a pessoa deu, no registro dela. */
function personaDecline(d: Decision, r: Register): Template {
  return PERSONA_DECLINE[r][d.reply_facts.decline_reason ?? 'other'] ?? PERSONA_DECLINE[r].other!;
}

function baseReply(d: Decision, v: Vars, seed: number, reason: ReasonCode | undefined, voice?: ReplyVoice): string {
  let t: Template | undefined;
  const r = registerOf(d, voice);
  const MISC_R: Misc = r === 'governo' ? { ...MISC, ...MISC_GOV } : MISC;
  switch (d.outcome) {
    case 'accept': {
      const isChained = d.plan.length > 0 && d.plan.every((p) => !p.is_movement || p.initial_status === 'pending');
      if (d.primary_intent === 'DRIVE_TO' && isChained) {
        t = MISC_R.drive_chained;
      } else if (d.primary_intent === 'PICKUP_PLAYER' && isChained) {
        t = MISC_R.pickup_chained;
      } else if (d.primary_intent === 'PICKUP_PLAYER' && d.reply_facts.standby_eta) {
        t =
          d.reply_facts.standby_eta === 'arriving'
            ? MISC.standby_arriving
            : (d.reply_facts.eta_minutes ?? 1) <= 1
              ? MISC.standby_one_minute
              : MISC.standby_minutes;
      } else if (d.primary_intent === 'CONFIRM_OFFER' && d.job_action?.kind !== 'accept_job') {
        t = MISC_R.confirm_plain;
      } else {
        t = pick(byRegister(r, ACCEPT_GOV, ACCEPT, d.primary_intent), seed) ?? MISC_R.accept_default;
      }
      let text = fill(t, v);
      if (d.primary_intent === 'CONFIRM_OFFER' && d.job_action?.kind === 'accept_job') {
        // "sim, vem me buscar": contratação + o pedido aceito ou o motivo de não ter sido.
        const move = d.plan.find((p) => p.is_movement);
        if (move) text += fill(move.initial_status === 'accepted' && v.eta !== undefined ? MISC.hired_go_now : MISC.hired_go_later, v);
        const fu = d.followup;
        if (fu) {
          const rc = fu.reasons[0];
          const extra =
            fu.outcome === 'clarify'
              ? pick(CLARIFY[fu.clarify?.[0] ?? 'intent'], seed)
              : fu.outcome === 'decline' && rc
                ? pick(DECLINE[rc], seed)
                : undefined;
          text += extra ? ` ${fill(extra, v)}` : fill(MISC.hired_followup_retry, v);
        }
      }
      const notify = d.plan.find((p) => p.type === 'NOTIFY_CONTACT');
      if (notify && d.primary_intent !== 'NOTIFY_CONTACT') {
        text += notify.start_condition ? MISC.notify_timed : MISC.notify_now;
        text = fill(text, v);
      }
      if (d.notify_refused) text += MISC.notify_refused;
      if (d.reply_facts.woke_up) text = `${fill(MISC.woke_up, v)} ${text}`;
      return text;
    }
    case 'decline':
      if (reason === 'R12_PERSONA_DECLINE') return fill(personaDecline(d, r), v);
      t = (reason && pick(byRegister(r, DECLINE_GOV, DECLINE, reason), seed)) || MISC_R.decline_default;
      return fill(t, v);
    case 'clarify':
      t = pick(byRegister(r, CLARIFY_GOV, CLARIFY, d.clarify?.[0] ?? 'intent'), seed) ?? MISC_R.clarify_default;
      return fill(t, v);
    case 'negotiate': {
      const topic = d.counter_offer?.topic ?? 'overtime_fee';
      const needsAmount = topic === 'overtime_fee' || topic === 'salary' || topic === 'salary_confirm';
      if (needsAmount && v.amount === undefined) return fill(MISC.negotiate_ask, v);
      t = pick(NEGOTIATE[topic], seed) ?? MISC.negotiate_default;
      return fill(t, v);
    }
    case 'reply_only':
      if (d.reasons.includes('R11_RATE_LIMITED')) return fill(MISC_R.rate_limited, v);
      if (v.status && (d.primary_intent === 'STATUS_QUERY' || d.primary_intent === 'CANCEL_TASK' || d.primary_intent === 'CONFIRM_OFFER' || d.reasons.includes('R05_MOVEMENT_TASK_ACTIVE'))) {
        // Pedido de nova corrida com uma em andamento: o status e a dica de como trocar (B10).
        return d.reasons.includes('R05_MOVEMENT_TASK_ACTIVE') ? `${String(v.status)}${MISC.r05_hint}` : String(v.status);
      }
      t =
        (d.primary_intent === 'SMALL_TALK' ? (toneSmallTalk(d, MISC_R) ?? guardSmallTalk(voice, seed) ?? (r === 'governo' ? pick(SMALL_TALK_GOV, seed) : undefined)) : undefined) ??
        pick(REPLY_ONLY[d.primary_intent], seed) ??
        MISC_R.reply_default;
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
export function selectReply(d: Decision, ctx: ReplyContext, candidate?: string, metrics?: ImmersionMetricsSink): ComposedReply {
  if (candidate !== undefined) {
    const violations = checkReply(candidate, d);
    if (violations.length === 0) return { text: candidate.trim(), source: 'candidate', violations };
    if (violations.includes('immersion')) metrics?.recordImmersionRejection('reply');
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
  const vars: Vars = {
    contact: safeLabel(v.contact_label, 'a pessoa'),
    npc: safeLabel(v.npc_name, 'o motorista'),
    req: safeLabel(v.requester_label, 'chefe'),
    eta: v.eta_minutes,
  };
  return fill(v.eta_minutes !== undefined && t.withEta ? t.withEta : t.plain, vars);
}

/**
 * Todo texto fixo de resposta, aviso e falha, já preenchido com valores neutros. O IMM-01 varre
 * esta lista: um template novo entra aqui sem outro cadastro.
 */
export function allTemplateTexts(): string[] {
  const vars: Vars = { req: 'chefe', npc: 'Carlos', eta: 10, place: 'a prefeitura', contact: 'a Marta', status: 'Tô a caminho.', shift: '18:00', amount: 'R$ 100,00', delay: 10, wage: 'R$ 300,00', principal_ref: 'o senhor' };
  const out: string[] = [];
  const addList = (l: Template[] | undefined) => {
    for (const t of l ?? []) out.push(fill(t, vars));
  };
  for (const tables of [ACCEPT, DECLINE, REPLY_ONLY]) for (const l of Object.values(tables)) addList(l);
  for (const tables of [CLARIFY, NEGOTIATE]) for (const l of Object.values(tables)) addList(l);
  addList(DEFLECT);
  for (const t of allGuardTexts()) out.push(fill(t, vars));
  // R18 nas outras concordâncias (principal mulher; quem fala não é o principal)
  for (const ref of ['a senhora', 'o governador', 'a governadora']) out.push(fill(GUARD_FIXED.stay_on_post, { ...vars, principal_ref: ref }));
  for (const t of Object.values(MISC)) out.push(fill(t, vars));
  for (const t of Object.values(SOCIAL_ANSWER)) out.push(fill(t, vars));
  // Registro do governo e respostas a pedido político (com e sem projeto achado).
  for (const t of registerTexts()) {
    out.push(fill(t, { ...vars, bill: billRef({ bill_number: 2, bill_title: 'Alívio no imposto de renda' }) }));
    out.push(fill(t, { ...vars, bill: billRef({ bill_theme: 'redução de imposto' }) }));
  }
  for (const n of Object.values(NOTIFY)) {
    out.push(fill(n.plain, vars));
    if (n.withEta) out.push(fill(n.withEta, vars));
  }
  // Falas de espera (VOZ-02): já expandidas para cada rótulo do cargo.
  out.push(...allFillerTexts());
  out.push(fill('{place}', { place: 'aí' }));
  addList(DECLINE.R04_NPC_UNAVAILABLE?.map((t): Template => (typeof t === 'function' ? (v) => t({ ...v, sleeping: 'sim' }) : t)));
  return out;
}
