// Wire schema achatado que o LLM preenche (ADR 0004 §5.2). Structured outputs não aceitam
// oneOf/discriminated unions nem limites numéricos; por isso o modelo preenche este formato
// plano e o mapeamento determinístico abaixo produz o `Intent` interno. Qualquer inconsistência
// lança, e o LlmIntentParser recai nas regras com fallback_reason = "schema_invalid".
import { z } from 'zod';
import { ParsedTurn, POLITICAL_ACTIONS, type Intent, type PlaceMention, type Trigger } from '../../intent.js';
import { normalizeText } from '../rules/normalize.js';
import { DeadlineCode, normalizeActs, QuidCode, SOCIAL_ACT_KINDS, SocialAct } from '../../social/acts.js';

const WirePlace = z.object({
  kind: z.enum([
    'named',
    'requester_position',
    'requester_home',
    'npc_home',
    'npc_workplace',
    'previous_pickup',
    'previous_destination',
    'none',
  ]),
  text: z.string().nullable(), // só para kind = named
});

const WireIntent = z.object({
  kind: z.enum([
    'PICKUP_PLAYER',
    'DRIVE_TO',
    'DECLINE',
    'NEGOTIATE',
    'SMALL_TALK',
    'NOTIFY_CONTACT',
    'ACCEPT_JOB',
    'QUIT_JOB',
    'CANCEL_TASK',
    'STATUS_QUERY',
    'ASK_CLARIFICATION',
    'CONFIRM_OFFER',
    'POLITICAL_REQUEST',
  ]),
  confirm_answer: z.enum(['yes', 'no', 'none']),
  place: WirePlace, // pickup / destination / proposed_place
  then_place: WirePlace, // PICKUP_PLAYER.then_to
  contact_relation: z.enum(['spouse', 'partner', 'mother', 'father', 'child', 'boss', 'friend', 'none']),
  contact_name: z.string().nullable(),
  contact_number: z.string().nullable(),
  gist: z.string().nullable(),
  decline_reason: z.enum(['busy', 'tired', 'off_duty', 'unsafe', 'not_my_job', 'personal', 'other', 'none']),
  negotiate_topic: z.enum(['overtime_fee', 'salary', 'delay', 'pickup_place', 'none']),
  amount_cents: z.number().int().nullable(),
  delay_minutes: z.number().int().nullable(),
  quit_initiated_by: z.enum(['self', 'employer', 'none']),
  urgency: z.enum(['low', 'normal', 'high', 'emergency']),
  trigger: z.enum([
    'now',
    'after_minutes',
    'at_virtual_time',
    'on_prev_en_route',
    'on_prev_arrived',
    'on_prev_completed',
    'eta_below_prev',
  ]),
  trigger_minutes: z.number().int().nullable(),
  trigger_at: z.string().nullable(),
  missing: z.array(z.enum(['pickup_place', 'destination', 'contact', 'contact_number', 'time', 'intent'])),
  evidence: z.string().nullable(),
  // POLITICAL_REQUEST (governo ligado). Opcionais: o wire antigo continua válido.
  political_action: z.enum([...POLITICAL_ACTIONS, 'none']).optional(),
  bill_number: z.number().int().nullable().optional(),
  bill_theme: z.string().nullable().optional(),
  bill_plural: z.boolean().nullable().optional(),
});
export type WireIntent = z.infer<typeof WireIntent>;

/**
 * Ato social proposto (ADR 0010 §5.2), achatado. Só classificação: tipo, intensidade 1–3 e o
 * rascunho do objeto. A regra confirma (léxico, padrão fixo ou pergunta) e decide o efeito.
 */
const WireSocialAct = z.object({
  act: z.enum(SOCIAL_ACT_KINDS),
  intensity: z.number().int(),
  object_kind: z.enum(['none', 'vote', 'appoint', 'amend', 'pay', 'meet', 'bribe', 'arrest']),
  amount_cents: z.number().int().nullable(),
  bill_ref: z.string().nullable(),
  vote_position: z.enum(['yes', 'no', 'abstain', 'none']),
  office: z.string().nullable(),
  place: z.string().nullable(),
  person: z.string().nullable(),
  quid: z.enum([...QuidCode.options, 'none']),
  deadline: z.enum([...DeadlineCode.options, 'none']),
});
export type WireSocialAct = z.infer<typeof WireSocialAct>;

export const LlmTurnWire = z.object({
  intents: z.array(WireIntent), // o SDK não envia maxItems; truncamos em 3 no mapeamento
  confidence: z.number(),
  /** Atos sociais da mensagem (ADR 0010). Ausente = nenhum. */
  social_acts: z.array(WireSocialAct).optional(),
});
export type LlmTurnWire = z.infer<typeof LlmTurnWire>;

export class WireMappingError extends Error {
  override readonly name = 'WireMappingError';
}

function fail(i: number, msg: string): never {
  throw new WireMappingError(`intenção ${i}: ${msg}`);
}

function place(p: WireIntent['place'], i: number): PlaceMention | undefined {
  switch (p.kind) {
    case 'none':
      return undefined;
    case 'named': {
      const text = p.text?.trim();
      if (!text) fail(i, 'lugar "named" sem texto');
      return { kind: 'named', text: text.slice(0, 80) };
    }
    case 'requester_position':
      return { kind: 'requester_position' };
    case 'requester_home':
      return { kind: 'requester_home' };
    case 'npc_home':
      return { kind: 'npc_place', which: 'home' };
    case 'npc_workplace':
      return { kind: 'npc_place', which: 'workplace' };
    case 'previous_pickup':
      return { kind: 'previous', which: 'pickup' };
    case 'previous_destination':
      return { kind: 'previous', which: 'destination' };
  }
}

function trigger(w: WireIntent, i: number): Trigger {
  const prev = (): number => (i > 0 ? i - 1 : fail(i, `gatilho ${w.trigger} sem intenção anterior`));
  const minutes = (): number => w.trigger_minutes ?? fail(i, `gatilho ${w.trigger} sem trigger_minutes`);
  switch (w.trigger) {
    case 'now':
      return { type: 'now' };
    case 'after_minutes':
      return { type: 'after_minutes', minutes: minutes() };
    case 'at_virtual_time':
      return { type: 'at_virtual_time', at: w.trigger_at ?? fail(i, 'at_virtual_time sem trigger_at') };
    case 'on_prev_en_route':
      return { type: 'on_intent_state', ref: prev(), state: 'en_route' };
    case 'on_prev_arrived':
      return { type: 'on_intent_state', ref: prev(), state: 'arrived' };
    case 'on_prev_completed':
      return { type: 'on_intent_state', ref: prev(), state: 'completed' };
    case 'eta_below_prev':
      return { type: 'eta_below', ref: prev(), minutes: minutes() };
  }
}

function toIntent(w: WireIntent, i: number): unknown {
  const common = {
    urgency: w.urgency,
    when: trigger(w, i),
    ...(w.evidence ? { evidence: w.evidence.slice(0, 200) } : {}),
  };
  switch (w.kind) {
    case 'PICKUP_PLAYER': {
      // Sem lugar dito ("vem me buscar"): onde o contato está, como nas regras.
      const pickup = place(w.place, i) ?? { kind: 'requester_position' as const };
      const thenTo = place(w.then_place, i);
      return { kind: w.kind, pickup, ...(thenTo ? { then_to: thenTo } : {}), ...common };
    }
    case 'DRIVE_TO':
      return { kind: w.kind, destination: place(w.place, i) ?? fail(i, 'DRIVE_TO sem destino'), ...common };
    case 'DECLINE':
      return { kind: w.kind, reason_code: w.decline_reason === 'none' ? 'other' : w.decline_reason, ...common };
    case 'NEGOTIATE': {
      if (w.negotiate_topic === 'none') fail(i, 'NEGOTIATE sem tópico');
      const proposed = place(w.place, i);
      return {
        kind: w.kind,
        topic: w.negotiate_topic,
        ...(w.amount_cents !== null ? { proposed_amount_cents: w.amount_cents } : {}),
        ...(w.delay_minutes !== null ? { proposed_delay_minutes: w.delay_minutes } : {}),
        ...(proposed ? { proposed_place: proposed } : {}),
        ...common,
      };
    }
    case 'SMALL_TALK':
      return { kind: w.kind, topic: 'smalltalk', ...common };
    case 'NOTIFY_CONTACT': {
      const gist = w.gist?.trim() || fail(i, 'NOTIFY_CONTACT sem gist');
      let contact;
      if (w.contact_relation !== 'none') contact = { kind: 'relation_of_requester', relation: w.contact_relation };
      else if (w.contact_name?.trim()) contact = { kind: 'named', text: w.contact_name.trim() };
      else if (w.contact_number?.trim()) contact = { kind: 'phone_number', number: w.contact_number.trim() };
      else fail(i, 'NOTIFY_CONTACT sem contato');
      return { kind: w.kind, contact, gist, ...common };
    }
    case 'ACCEPT_JOB':
      return {
        kind: w.kind,
        role: 'driver',
        ...(w.amount_cents !== null ? { offered_wage_cents_per_day: w.amount_cents } : {}),
        ...common,
      };
    case 'QUIT_JOB':
      if (w.quit_initiated_by === 'none') fail(i, 'QUIT_JOB sem initiated_by');
      return { kind: w.kind, initiated_by: w.quit_initiated_by, ...common };
    case 'CANCEL_TASK':
      return { kind: w.kind, scope: 'chain', ...common };
    case 'CONFIRM_OFFER':
      if (w.confirm_answer === 'none') fail(i, 'CONFIRM_OFFER sem confirm_answer');
      return { kind: w.kind, answer: w.confirm_answer, ...common };
    case 'POLITICAL_REQUEST': {
      if (!w.political_action || w.political_action === 'none') fail(i, 'POLITICAL_REQUEST sem political_action');
      // Número fora da faixa não derruba o turno: fica só o tema (ou nada).
      const number = w.bill_number !== null && w.bill_number !== undefined && w.bill_number >= 1 && w.bill_number <= 9999 ? w.bill_number : undefined;
      const theme = w.bill_theme?.trim().slice(0, 80) || undefined;
      const plural = w.bill_plural === true && number === undefined;
      const bill =
        number !== undefined || theme ? { ...(number !== undefined ? { number } : {}), ...(theme ? { theme } : {}), ...(plural ? { plural: true } : {}) } : undefined;
      return { kind: w.kind, action: w.political_action, ...(bill ? { bill } : {}), ...common };
    }
    case 'STATUS_QUERY':
      return { kind: w.kind, about: 'general', ...common };
    case 'ASK_CLARIFICATION':
      return { kind: w.kind, missing: w.missing.length > 0 ? [...new Set(w.missing)].slice(0, 3) : ['intent'], ...common };
  }
}

const short = (s: string | null) => {
  const t = normalizeText(s ?? '').replace(/[^a-z0-9 ]/g, '').trim().slice(0, 40);
  return t.length > 0 ? t : undefined;
};

/**
 * Ato do wire → SocialAct. Proposta inválida é descartada (não derruba o turno): o ato é só uma
 * proposta e sem ela nada acontece.
 */
function toSocialAct(w: WireSocialAct): SocialAct | undefined {
  const deadline = w.deadline === 'none' ? undefined : w.deadline;
  let object: unknown;
  switch (w.object_kind) {
    case 'none':
      break;
    case 'vote':
      object = { kind: 'vote', bill_ref: w.bill_ref?.replace(/\D/g, ''), position: w.vote_position === 'none' ? undefined : w.vote_position };
      break;
    case 'appoint':
      object = { kind: 'appoint', office: short(w.office) };
      break;
    case 'amend':
      object = { kind: 'amend', bill_ref: w.bill_ref?.replace(/\D/g, '') };
      break;
    case 'pay':
      object = { kind: 'pay', amount_cents: w.amount_cents ?? undefined, to_ref: 'npc', ...(deadline ? { deadline } : {}) };
      break;
    case 'meet':
      object = { kind: 'meet', place: short(w.place), ...(deadline ? { deadline } : {}) };
      break;
    case 'bribe':
      object = { kind: 'bribe', ...(w.amount_cents !== null ? { amount_cents: w.amount_cents } : {}), ...(w.quid !== 'none' ? { quid: w.quid } : {}) };
      break;
    case 'arrest':
      object = { kind: 'arrest', person: short(w.person) };
      break;
  }
  const r = SocialAct.safeParse({ act: w.act, intensity: Math.min(3, Math.max(1, w.intensity)), ...(object ? { object } : {}) });
  return r.success ? r.data : undefined;
}

/** Mapeamento determinístico wire → ParsedTurn interno; qualquer inconsistência lança. */
export function wireToParsedTurn(w: LlmTurnWire): ParsedTurn {
  const intents = w.intents.slice(0, 3);
  if (intents.length === 0) throw new WireMappingError('nenhuma intenção');
  const confidence = Number.isFinite(w.confidence) ? Math.min(1, Math.max(0, w.confidence)) : 0;
  // ParsedTurn.parse valida limites (tamanhos, faixas numéricas, refs) que o wire não carrega.
  const acts = normalizeActs((w.social_acts ?? []).map(toSocialAct).filter((a): a is SocialAct => a !== undefined));
  return ParsedTurn.parse({ intents: intents.map(toIntent) as Intent[], parser: 'llm', confidence, ...(acts.length > 0 ? { social_acts: acts } : {}) });
}
