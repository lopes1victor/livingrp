import { z } from 'zod';

/** Unidade do salário. */
export const PAY_PERIODS = ['daily', 'weekly'] as const;
export type PayPeriod = (typeof PAY_PERIODS)[number];

export const PAY_PERIOD_MS: Record<PayPeriod, number> = { daily: 86_400_000, weekly: 7 * 86_400_000 };

export type OfferStatus = 'pending' | 'accepted' | 'declined' | 'expired' | 'superseded';

export interface JobOffer {
  id: string;
  idempotency_key: string;
  npc_citizen_id: string;
  employer_citizen_id: string;
  role: 'driver';
  wage_cents: number;
  pay_period: PayPeriod;
  status: OfferStatus;
  created_virtual: Date;
  expires_at_virtual: Date;
  caused_by: string;
  resolved_virtual: Date | null;
  resolved_caused_by: string | null;
  decline_reason: string | null;
  occupation_id: string | null;
}

/** 'death' só pelo óbito do NPC (endContractsOnDeath), nunca pelo endContract. */
export type EndReason = 'employer' | 'self' | 'nonpayment' | 'admin' | 'death';

export interface Contract {
  occupation_id: string;
  npc_citizen_id: string;
  employer_citizen_id: string;
  job_offer_id: string;
  title: string;
  wage_cents: number;
  pay_period: PayPeriod;
  valid_from: Date;
  valid_to: Date | null;
  ended_reason: EndReason | null;
}

// ---------------------------------------------------------------------------
// Decisão de aceitar (interface para o Validator do #17)
// ---------------------------------------------------------------------------

/** Estado lido na transação da confirmação, entregue pronto ao decisor. */
export interface HireSnapshot {
  now: Date;
  offer: Pick<JobOffer, 'id' | 'role' | 'wage_cents' | 'pay_period' | 'expires_at_virtual'>;
  npc: {
    citizen_id: string;
    status: string;
    /** Tem ocupação autônoma vigente com available_for_hire. */
    available_for_hire: boolean;
    /** Contratantes com contrato aberto (um NPC pode ter vários; um contrato por par). */
    employers: string[];
  };
  employer: { citizen_id: string; kind: string; online?: boolean };
}

export type HireVerdict = { outcome: 'accept' } | { outcome: 'decline'; reason: string };

/**
 * Quem decide se o NPC fecha o contrato na confirmação. Em produção é o Validator (#17,
 * `job: { kind: 'accept_job' }` → accept; decline/negotiate → decline com o código R*).
 * O valor do contrato NUNCA vem do decisor: vem da oferta gravada.
 */
export interface HireDecider {
  decideHire(snapshot: HireSnapshot): HireVerdict | Promise<HireVerdict>;
}

// ---------------------------------------------------------------------------
// Entradas
// ---------------------------------------------------------------------------

const cause = z.string().regex(/^[a-z_]+:\S.*$/, "caused_by '<tipo>:<id>'").max(200);
const key = z.string().regex(/^[A-Za-z0-9\-_:.]{1,128}$/);

export const createJobOfferSchema = z.object({
  idempotency_key: key,
  npc_citizen_id: z.uuid(),
  employer_citizen_id: z.uuid(),
  role: z.literal('driver').default('driver'),
  wage_cents: z.int().positive().refine((n) => n % 100 === 0, 'wage_cents deve ser múltiplo de 100'),
  pay_period: z.enum(PAY_PERIODS),
  /** Quanto tempo VIRTUAL a oferta vale (padrão 30 min). */
  ttl_minutes: z.int().min(1).max(7 * 24 * 60).default(30),
  caused_by: cause,
  virtual_time: z.date(),
});
export type CreateJobOfferInput = z.input<typeof createJobOfferSchema>;

export const confirmJobOfferSchema = z.object({
  offer_id: z.uuid(),
  /** Quem confirmou (precisa ser o empregador da oferta). */
  employer_citizen_id: z.uuid(),
  caused_by: cause,
  virtual_time: z.date(),
});
export type ConfirmJobOfferInput = z.input<typeof confirmJobOfferSchema>;

export const endContractSchema = z.object({
  occupation_id: z.uuid(),
  reason: z.enum(['employer', 'self', 'nonpayment', 'admin']),
  caused_by: cause,
  virtual_time: z.date(),
});
export type EndContractInput = z.input<typeof endContractSchema>;

/** Violação de regra do domínio de emprego. */
export class EmploymentError extends Error {
  override readonly name = 'EmploymentError';
  constructor(
    readonly code:
      | 'invalid_input'
      | 'npc_not_found'
      | 'npc_not_alive'
      | 'npc_not_available'
      | 'npc_already_employed'
      | 'npc_at_capacity'
      | 'employer_not_player'
      | 'offer_not_found'
      | 'offer_conflict'
      | 'not_offer_employer'
      | 'contract_not_found',
    message: string,
  ) {
    super(message);
  }
}
