// Esquema `Intent` (ADR 0004 §3.2). Copiado do ADR sem mudança de semântica.
// A Intent descreve o que o NPC SE PROPÕE a fazer; nunca carrega coordenadas.
import { z } from 'zod';
import { SocialAct } from './social/acts.js';

/** Nível de urgência declarado/inferido. Afeta prioridade e regras de expediente (ver §5). */
export const Urgency = z.enum(['low', 'normal', 'high', 'emergency']);
export type Urgency = z.infer<typeof Urgency>;

/** Referência a lugar como o parser a enxerga: nunca coordenadas. */
export const PlaceMention = z.discriminatedUnion('kind', [
  // "na prefeitura", "no hospital central" → resolvido em places/place_aliases que o NPC conhece
  z.object({ kind: z.literal('named'), text: z.string().trim().min(1).max(80) }).strict(),
  // "aqui", "onde eu estou", "vem me buscar" sem lugar → última player.position do solicitante
  z.object({ kind: z.literal('requester_position') }).strict(),
  // "casa" do solicitante → só se o NPC tem memória/fato com fonte sobre essa casa
  z.object({ kind: z.literal('requester_home') }).strict(),
  // "a casa do Carlos", "o meu trabalho" (do NPC) → dados próprios do NPC
  // "garage" = onde o carro do NPC fica guardado; no slice é o place da casa dele.
  z.object({ kind: z.literal('npc_place'), which: z.enum(['home', 'workplace', 'garage']) }).strict(),
  // "volta pra onde você me pegou" → destino/origem de tarefa anterior da mesma cadeia/solicitante
  z.object({ kind: z.literal('previous'), which: z.enum(['pickup', 'destination']) }).strict(),
]);
export type PlaceMention = z.infer<typeof PlaceMention>;

/** Referência a pessoa a ser avisada. */
export const ContactMention = z.discriminatedUnion('kind', [
  // "minha esposa" → relação do solicitante; precisa ser conhecida pelo NPC (fato com fonte)
  z
    .object({
      kind: z.literal('relation_of_requester'),
      relation: z.enum(['spouse', 'partner', 'mother', 'father', 'child', 'boss', 'friend']),
    })
    .strict(),
  // "avisa a Marta" → nome livre, resolvido entre os contatos que o NPC conhece
  z.object({ kind: z.literal('named'), text: z.string().trim().min(1).max(60) }).strict(),
  // número dito na conversa: "o número dela é 555-0142" → vira fato com fonte told_by
  z.object({ kind: z.literal('phone_number'), number: z.string().regex(/^[0-9+\-\s]{3,20}$/) }).strict(),
]);
export type ContactMention = z.infer<typeof ContactMention>;

/**
 * Quando uma intenção deve começar. `ref` aponta o índice de outra intenção do MESMO turno
 * (0-based). O motor converte isso em tasks.start_condition.
 */
export const Trigger = z.discriminatedUnion('type', [
  z.object({ type: z.literal('now') }).strict(),
  z.object({ type: z.literal('after_minutes'), minutes: z.number().int().min(1).max(24 * 60) }).strict(),
  z.object({ type: z.literal('at_virtual_time'), at: z.string().datetime() }).strict(),
  z
    .object({
      type: z.literal('on_intent_state'),
      ref: z.number().int().min(0).max(2),
      state: z.enum(['en_route', 'arrived', 'completed']),
    })
    .strict(),
  // "avisa que estou chegando" → quando ETA da intenção ref ficar abaixo de N minutos virtuais
  z
    .object({
      type: z.literal('eta_below'),
      ref: z.number().int().min(0).max(2),
      minutes: z.number().int().min(1).max(60),
    })
    .strict(),
]);
export type Trigger = z.infer<typeof Trigger>;

/** Ações de um pedido político (POLITICAL_REQUEST). */
export const POLITICAL_ACTIONS = ['obstruct', 'support', 'articulate', 'delay', 'press_statement'] as const;
export const PoliticalAction = z.enum(POLITICAL_ACTIONS);
export type PoliticalAction = z.infer<typeof PoliticalAction>;

const base = {
  urgency: Urgency.default('normal'),
  when: Trigger.default({ type: 'now' }),
  /** Trecho do texto que originou a intenção (auditoria/depuração; nunca reexecutado). */
  evidence: z.string().max(200).optional(),
};

export const Intent = z.discriminatedUnion('kind', [
  // Buscar o solicitante. `then_to` permite "vem me buscar na prefeitura e me leva pra casa".
  z
    .object({
      kind: z.literal('PICKUP_PLAYER'),
      pickup: PlaceMention,
      then_to: PlaceMention.optional(),
      ...base,
    })
    .strict(),

  // Levar o solicitante (já no carro, ou após o PICKUP do mesmo turno) até um destino.
  z.object({ kind: z.literal('DRIVE_TO'), destination: PlaceMention, ...base }).strict(),

  // O NPC se propõe a recusar (motivo de persona). Recusar é sempre seguro.
  z
    .object({
      kind: z.literal('DECLINE'),
      reason_code: z.enum(['busy', 'tired', 'off_duty', 'unsafe', 'not_my_job', 'personal', 'other']),
      ...base,
    })
    .strict(),

  // Contraproposta. Nenhum dinheiro se move aqui: vira oferta pendente (C5) que o jogador confirma.
  z
    .object({
      kind: z.literal('NEGOTIATE'),
      topic: z.enum(['overtime_fee', 'salary', 'delay', 'pickup_place']),
      proposed_amount_cents: z.number().int().min(0).max(10_000_000).optional(),
      proposed_delay_minutes: z.number().int().min(1).max(240).optional(),
      proposed_place: PlaceMention.optional(),
      ...base,
    })
    .strict(),

  // Conversa sem efeito no mundo (só memória + resposta).
  z
    .object({
      kind: z.literal('SMALL_TALK'),
      topic: z.enum(['greeting', 'thanks', 'smalltalk', 'complaint', 'compliment', 'meta']).default('smalltalk'),
      ...base,
    })
    .strict(),

  // Avisar um terceiro (ex.: esposa do jogador) com uma mensagem curta, possivelmente condicionada.
  z
    .object({
      kind: z.literal('NOTIFY_CONTACT'),
      contact: ContactMention,
      /** Resumo do que dizer, em 3ª pessoa, sem promessas de horário (o horário vem do motor). */
      gist: z.string().trim().min(1).max(200),
      ...base,
    })
    .strict(),

  // Aceitar oferta de emprego feita pelo solicitante. Validação e contrato: C5 (F2-10).
  z
    .object({
      kind: z.literal('ACCEPT_JOB'),
      role: z.enum(['driver']).default('driver'),
      offered_wage_cents_per_day: z.number().int().min(0).max(10_000_000).optional(),
      ...base,
    })
    .strict(),

  // Encerrar vínculo. initiated_by = "employer" quando o jogador demite ("você está demitido").
  z
    .object({
      kind: z.literal('QUIT_JOB'),
      initiated_by: z.enum(['self', 'employer']),
      ...base,
    })
    .strict(),

  // "cancela", "deixa pra lá": cancela a tarefa ativa (ou a cadeia) do mesmo solicitante.
  z.object({ kind: z.literal('CANCEL_TASK'), scope: z.enum(['current', 'chain']).default('chain'), ...base }).strict(),

  // "onde você está?", "vai demorar?": responde do estado das tarefas, sem efeito.
  z
    .object({ kind: z.literal('STATUS_QUERY'), about: z.enum(['eta', 'location', 'general']).default('general'), ...base })
    .strict(),

  // Falta dado obrigatório (lugar ambíguo, contato desconhecido). Gera pergunta, nunca tarefa.
  z
    .object({
      kind: z.literal('ASK_CLARIFICATION'),
      missing: z
        .array(z.enum(['pickup_place', 'destination', 'contact', 'contact_number', 'time', 'intent']))
        .min(1)
        .max(3),
      ...base,
    })
    .strict(),

  // Extensão do ADR (decisão da guardiã na revisão do #17): resposta do jogador a uma oferta
  // pendente registrada pelo motor ("fechado", "não"). O valor vem SEMPRE da oferta gravada.
  z.object({ kind: z.literal('CONFIRM_OFFER'), answer: z.enum(['yes', 'no']), ...base }).strict(),

  // Pedido político ao cargo da pessoa (governo ligado): obstruir, apoiar, articular ou atrasar um
  // projeto, ou falar à imprensa. Objeto FECHADO: a ação e a referência ao projeto (número ou tema,
  // como foi dito). A regra decide aceitar, recusar ou encaminhar; nesta etapa nada muda no voto.
  z
    .object({
      kind: z.literal('POLITICAL_REQUEST'),
      action: PoliticalAction,
      bill: z
        .object({
          number: z.number().int().min(1).max(9999).optional(),
          theme: z.string().trim().min(1).max(80).optional(),
          /** Vários projetos do mesmo tema ("os projetos de redução de imposto"): todos os em votação. */
          plural: z.boolean().optional(),
        })
        .strict()
        .optional(),
      ...base,
    })
    .strict(),
]);
export type Intent = z.infer<typeof Intent>;
export type IntentKind = Intent['kind'];

export const FALLBACK_REASONS = [
  'disabled',
  'budget_exhausted',
  'timeout',
  'api_error',
  'refusal',
  'max_tokens',
  'schema_invalid',
  'circuit_open',
] as const;

/** Saída de qualquer IntentParser. */
export const ParsedTurn = z
  .object({
    intents: z.array(Intent).min(1).max(3),
    parser: z.enum(['rules', 'llm']),
    confidence: z.number().min(0).max(1),
    /** Preenchido quando o LlmIntentParser recaiu nas regras. */
    fallback_reason: z.enum(FALLBACK_REASONS).optional(),
    /**
     * Atos sociais e políticos propostos (ADR 0010 §5.2): só classificação e intensidade, até 3.
     * Ausente = nenhum. A regra confirma e decide o efeito no commit.
     */
    social_acts: z.array(SocialAct).max(3).optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    // refs de Trigger precisam apontar para outra intenção existente e anterior
    t.intents.forEach((it, i) => {
      const w = it.when;
      if ((w.type === 'on_intent_state' || w.type === 'eta_below') && w.ref >= i) {
        ctx.addIssue({ code: 'custom', path: ['intents', i, 'when', 'ref'], message: 'ref deve apontar intenção anterior' });
      }
    });
  });
export type ParsedTurn = z.infer<typeof ParsedTurn>;
export type FallbackReason = NonNullable<ParsedTurn['fallback_reason']>;

/** Campos que uma pergunta de esclarecimento pode pedir. */
export type ClarifyField = Extract<Intent, { kind: 'ASK_CLARIFICATION' }>['missing'][number];
