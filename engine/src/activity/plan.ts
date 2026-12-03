import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Plano da camada B (ADR 0007 §4.5): evento sintético `agent.plan_due`, intenções de plano,
 * Validator em modo plan e o planner por regras. Puro (sem banco).
 */

/** Namespace fixo dos ids de `agent.plan_due` (uuidv5). Mudar quebra a idempotência. */
export const LW_UUID_NS_PLAN = '6f1c2a4e-3b7d-5e8f-9a0b-1c2d3e4f5a6b';

/** UUID v5 (RFC 4122, SHA-1) de `name` no `namespace`. */
export function uuidv5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Tipo do evento sintético. É do MOTOR, não da ponte: NÃO está em EVENT_TYPES nem em
 * eventPayloadSchemas (src/bridge/contract.ts), então POST /v1/bridge/events o recusa como
 * unknown_type. Não tem handler: no replay, nada roda para ele.
 */
export const PLAN_DUE_EVENT_TYPE = 'agent.plan_due';

export const planDuePayloadSchema = z
  .object({ citizen_id: z.uuid(), due_virtual_time: z.iso.datetime({ offset: true }), channel: z.literal('plan') })
  .strict();

export function planDueEventId(dedupeKey: string): string {
  return uuidv5(dedupeKey, LW_UUID_NS_PLAN);
}

/** Intenções que o plano pode propor (§4.5). */
export const PLAN_INTENT_KINDS = ['SEEK_JOB', 'ACCEPT_JOB', 'DECLINE_OFFER', 'QUIT_JOB', 'ADJUST_SPENDING', 'NOOP'] as const;
export type PlanIntentKind = (typeof PLAN_INTENT_KINDS)[number];

export const PlanIntent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('SEEK_JOB') }).strict(),
  z.object({ kind: z.literal('ACCEPT_JOB'), offer_id: z.uuid() }).strict(),
  z.object({ kind: z.literal('DECLINE_OFFER'), offer_id: z.uuid() }).strict(),
  z.object({ kind: z.literal('QUIT_JOB') }).strict(),
  z.object({ kind: z.literal('ADJUST_SPENDING'), direction: z.enum(['up', 'down']) }).strict(),
  z.object({ kind: z.literal('NOOP') }).strict(),
]);
export type PlanIntent = z.infer<typeof PlanIntent>;

/** Proposta crua de um planner: pode trazer intenção de TURNO (o validator recusa). */
export interface ProposedIntent {
  kind: string;
  [k: string]: unknown;
}

export interface PlanContext {
  citizenId: string;
  now: Date;
  employed: boolean;
}

export interface PlanProposal {
  intents: ProposedIntent[];
  parser: 'rules' | 'llm';
  fallback_reason?: 'disabled' | 'budget_exhausted' | 'api_error';
  /** Uso real (LLM) para fechar a reserva. */
  usage?: { input_tokens: number; output_tokens: number };
}

/** Planner: regras (padrão, sem rede) ou LLM (só com reserva de orçamento válida). */
export interface Planner {
  readonly name: 'rules' | 'llm';
  plan(ctx: PlanContext, signal?: AbortSignal): Promise<PlanProposal>;
}

/** Planner por regras: desempregado procura emprego; senão, nada a fazer. Sem rede. */
export class RulePlanner implements Planner {
  readonly name = 'rules' as const;
  async plan(ctx: PlanContext): Promise<PlanProposal> {
    return { intents: [{ kind: ctx.employed ? 'NOOP' : 'SEEK_JOB' }], parser: 'rules' };
  }
}

export type PlanOutcome = 'accept' | 'decline' | 'reply_only';

export interface PlanDecision {
  outcome: PlanOutcome;
  reasons: string[];
  intents: PlanIntent[];
}

/**
 * Validator em modo `plan` (§4.5): sem solicitante. Intenção de turno (PICKUP_PLAYER, DRIVE_TO,
 * NOTIFY_CONTACT, CANCEL_TASK, SMALL_TALK, STATUS_QUERY) e as que pediriam alguém para
 * perguntar (ASK_CLARIFICATION/clarify, NEGOTIATE/negotiate) ⇒ decline com R16_NO_REQUESTER.
 * Só NOOP ⇒ reply_only ("nada a fazer"). O resto ⇒ accept.
 */
export function validatePlan(proposals: readonly ProposedIntent[]): PlanDecision {
  const intents: PlanIntent[] = [];
  for (const p of proposals) {
    const parsed = PlanIntent.safeParse(p);
    if (!parsed.success) return { outcome: 'decline', reasons: ['R16_NO_REQUESTER'], intents: [] };
    intents.push(parsed.data);
  }
  if (intents.length === 0) return { outcome: 'reply_only', reasons: ['NOOP'], intents: [{ kind: 'NOOP' }] };
  if (intents.every((i) => i.kind === 'NOOP')) return { outcome: 'reply_only', reasons: ['NOOP'], intents };
  return { outcome: 'accept', reasons: [], intents };
}
