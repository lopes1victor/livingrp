// Taxonomia única de atos sociais e políticos (ADR 0010 §5.1). Módulo puro: só tipos, esquemas
// e a tabela de efeitos base. Quem aplica o efeito é a regra (src/domain/relations), nunca a IA.
import { z } from 'zod';

export const SOCIAL_ACT_KINDS = [
  'insult',
  'praise',
  'threat',
  'apology',
  'thanks',
  'promise',
  'ask_support',
  'offer_appointment',
  'offer_amendment',
  'offer_bribe',
  'pressure_arrest',
  'ask_favor',
] as const;
export const SocialActKind = z.enum(SOCIAL_ACT_KINDS);
export type SocialActKind = z.infer<typeof SocialActKind>;

/** Atos que o léxico confirma (sem objeto). */
export const LEXICAL_ACTS: ReadonlySet<SocialActKind> = new Set(['insult', 'praise', 'threat', 'apology', 'thanks']);
/** Atos com objeto: só valem com padrão fixo ou pergunta de confirmação, e objeto conferido (R-REL-02). */
export const OBJECT_ACTS: ReadonlySet<SocialActKind> = new Set([
  'promise',
  'ask_support',
  'offer_appointment',
  'offer_amendment',
  'offer_bribe',
  'pressure_arrest',
]);

/** Prazo de uma promessa, em códigos fechados (o motor converte em instante virtual). */
export const DeadlineCode = z.enum(['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'end_of_week']);
export type DeadlineCode = z.infer<typeof DeadlineCode>;

/** Contrapartida de ofício de uma propina (o que o alvo faria com o cargo). */
export const QuidCode = z.enum(['fine', 'arrest', 'release', 'investigation', 'vote', 'appointment', 'permit']);
export type QuidCode = z.infer<typeof QuidCode>;

const shortText = z.string().trim().min(1).max(40).regex(/^[a-z0-9 ]+$/);

/** Objeto de um ato (rascunho do parser ou extraído pelo padrão fixo). Lista fechada. */
export const SocialObject = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('vote'), bill_ref: z.string().regex(/^\d{1,6}$/), position: z.enum(['yes', 'no', 'abstain']) }).strict(),
  z.object({ kind: z.literal('appoint'), office: shortText }).strict(),
  z.object({ kind: z.literal('amend'), bill_ref: z.string().regex(/^\d{1,6}$/) }).strict(),
  z
    .object({
      kind: z.literal('pay'),
      amount_cents: z.number().int().min(1).max(100_000_000),
      /** Parte da conversa que recebe: o NPC da conversa ou o próprio falante. */
      to_ref: z.enum(['npc', 'speaker', 'other']),
      deadline: DeadlineCode.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('meet'), place: shortText, deadline: DeadlineCode.optional() }).strict(),
  z.object({ kind: z.literal('deliver_task'), task_id: z.uuid() }).strict(),
  z
    .object({
      kind: z.literal('bribe'),
      amount_cents: z.number().int().min(1).max(100_000_000).optional(),
      quid: QuidCode.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('arrest'), person: shortText }).strict(),
]);
export type SocialObject = z.infer<typeof SocialObject>;

/** Ato proposto pelo parser (LLM ou regras). Só classificação: nunca valor de eixo nem efeito. */
export const SocialAct = z
  .object({
    act: SocialActKind,
    intensity: z.number().int().min(1).max(3),
    object: SocialObject.optional(),
  })
  .strict();
export type SocialAct = z.infer<typeof SocialAct>;

/** Efeito base por unidade de intensidade aplicada, em pontos (ADR 0010 §5.1). */
export interface ActEffect {
  affection?: number;
  trust?: number;
  anger?: number;
  /** apology: fração da raiva atual removida por unidade de intensidade (teto em `apologyCap`). */
  angerFraction?: number;
  /** apology: confiança somada por unidade, só se houver raiva. */
  trustIfAngry?: number;
}

export interface ActRule {
  effect: ActEffect;
  /** Teto de intensidade aplicada. */
  cap: 1 | 2 | 3;
  /** Peso de carma do falante (fixo por ato; só com ato confirmado e objeto conferido). */
  karma: number;
  /** Positivo (retorno 0,5) ou negativo (0,7). */
  polarity: 'positive' | 'negative' | 'neutral';
}

export const ACT_RULES: Readonly<Record<SocialActKind, ActRule>> = {
  insult: { effect: { anger: 8, affection: -3 }, cap: 3, karma: -1, polarity: 'negative' },
  praise: { effect: { affection: 3 }, cap: 2, karma: 0, polarity: 'positive' },
  threat: { effect: { anger: 10, trust: -5, affection: -4 }, cap: 3, karma: -3, polarity: 'negative' },
  apology: { effect: { angerFraction: 0.35, trustIfAngry: 2 }, cap: 2, karma: 1, polarity: 'positive' },
  thanks: { effect: { affection: 2 }, cap: 1, karma: 0, polarity: 'positive' },
  promise: { effect: {}, cap: 1, karma: 0, polarity: 'neutral' },
  ask_support: { effect: {}, cap: 1, karma: 0, polarity: 'neutral' },
  offer_appointment: { effect: {}, cap: 1, karma: 0, polarity: 'neutral' },
  offer_amendment: { effect: {}, cap: 1, karma: 0, polarity: 'neutral' },
  // Sem regra de aceite (Fase 5), a proposta é recusada: trust −4 no alvo.
  offer_bribe: { effect: { trust: -4 }, cap: 1, karma: -5, polarity: 'negative' },
  pressure_arrest: { effect: { anger: 6, trust: -6 }, cap: 3, karma: -6, polarity: 'negative' },
  ask_favor: { effect: {}, cap: 1, karma: 0, polarity: 'neutral' },
};

/** Teto da fração de raiva que um pedido de desculpas remove. */
export const APOLOGY_FRACTION_CAP = 0.7;

/**
 * Ordem normalizada dos atos de uma mensagem (§5.4): por ato e depois intensidade
 * (decrescente). A posição na lista é o `n` da chave `msg:<id>:act:<n>`.
 */
export function normalizeActs<T extends { act: SocialActKind; intensity: number }>(acts: readonly T[]): T[] {
  return [...acts]
    .sort((a, b) => (a.act < b.act ? -1 : a.act > b.act ? 1 : b.intensity - a.intensity))
    .slice(0, 3);
}
