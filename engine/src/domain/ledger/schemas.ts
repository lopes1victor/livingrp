import { z } from 'zod';

/** Moeda única do motor: a definida como padrão na 0001. */
export const LEDGER_CURRENCY = 'USD';

/** Códigos das contas de sistema semeadas pela 0004. */
export const SYSTEM_ACCOUNTS = {
  /** Compensação com o banco do Qbox (dinheiro de jogador entrando/saindo do motor). */
  QBOX: 'ext:qbox',
  /** Emissão/sumidouro do mundo (dinheiro de NPC que não veio de jogador). */
  WORLD: 'sys:world',
} as const;

export type SystemAccountCode = (typeof SYSTEM_ACCOUNTS)[keyof typeof SYSTEM_ACCOUNTS];

const MAX_CENTS = Number.MAX_SAFE_INTEGER;

export const centsSchema = z.number().int().refine((n) => Math.abs(n) <= MAX_CENTS, 'valor fora do intervalo seguro');
export const positiveCentsSchema = centsSchema.refine((n) => n > 0, 'valor deve ser positivo');

export const idempotencyKeySchema = z.string().min(1).max(200);

/** Chave de comando de dinheiro (CONTRACT.md §2): 1 a 128 caracteres em [A-Za-z0-9-_:.]. */
export const moneyIdempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_:.-]{1,128}$/, 'idempotency_key deve ter 1 a 128 caracteres em [A-Za-z0-9-_:.]');

/** Prefixo reservado às chaves de liquidação de pedidos de dinheiro. */
export const SETTLEMENT_KEY_PREFIX = 'money_request:';

/** Prefixos de caused_by que podem emitir dinheiro em 'sys:world' (espelha lw_world_issue_allowed). */
export const WORLD_ISSUE_CAUSE_PREFIXES = ['seed:', 'tick:', 'admin:'] as const;

/**
 * Famílias de idempotency_key que podem emitir em 'sys:world' com causa 'tick:' (lista fechada,
 * ADR 0008 §2.1; espelha lw_world_tick_issue_key_allowed da 0023 e da 0033). Nova família só por
 * ADR: o ADR 0011 acrescentou a receita das coortes (gov:cohort_tax:); a 0047 (estado quebrado,
 * flag LW_GOV_FISCAL_CRISIS) acrescentou a emissão de títulos da dívida (gov:bond:).
 */
export const WORLD_TICK_ISSUE_KEY_RE = /^(?:econ:(?:wage|endow)|gov:(?:cohort_tax|bond)):\S/;

/** caused_by no formato '<tipo>:<id>' (ver convenções da 0001). */
export const causedBySchema = z
  .string()
  .max(300)
  .regex(/^[a-z][a-z0-9_]*:\S.*$/, "caused_by deve seguir '<tipo>:<id>'");

export const virtualTimeSchema = z.union([z.date(), z.iso.datetime({ offset: true })]).transform((v) => new Date(v));

/** Referência a conta: por id (uuid) ou por código estável (ex.: 'ext:qbox'). */
export const accountRefSchema = z.union([
  z.object({ account_id: z.uuid(), account_code: z.undefined().optional() }),
  z.object({ account_code: z.string().min(1), account_id: z.undefined().optional() }),
]);
export type AccountRef = z.input<typeof accountRefSchema>;

export const entryInputSchema = z.intersection(
  accountRefSchema,
  z.object({ amount_cents: centsSchema.refine((n) => n !== 0, 'lançamento não pode ser zero') }),
);
export type EntryInput = z.input<typeof entryInputSchema>;

export const postTransactionSchema = z
  .object({
    idempotency_key: idempotencyKeySchema,
    description: z.string().trim().min(1).max(500),
    caused_by: causedBySchema,
    virtual_time: virtualTimeSchema,
    entries: z.array(entryInputSchema).min(2).max(100),
  })
  .refine((tx) => tx.entries.reduce((s, e) => s + e.amount_cents, 0) === 0, {
    message: 'transação desbalanceada: a soma dos lançamentos deve ser zero',
    path: ['entries'],
  });
export type PostTransactionInput = z.input<typeof postTransactionSchema>;

/** 'government': tesouro do estado (ADR 0011 §6.1), dono = jurisdictions.id; pode ficar negativo (dívida pública). */
export const ownerKindSchema = z.enum(['citizen', 'household', 'business', 'government']);
export type OwnerKind = z.infer<typeof ownerKindSchema>;

export const accountTypeSchema = z.enum(['checking', 'savings', 'cash']);
export type OwnerAccountType = z.infer<typeof accountTypeSchema>;

export const moneyRequestKindSchema = z.enum(['charge_player', 'pay_player']);
export type MoneyRequestKind = z.infer<typeof moneyRequestKindSchema>;

export const moneyRequestInputSchema = z.object({
  kind: moneyRequestKindSchema,
  idempotency_key: moneyIdempotencyKeySchema,
  citizenid: z.string().min(1).max(64),
  account: accountRefSchema,
  // O Qbox guarda unidades inteiras: a ponte recusa valor que não seja múltiplo de 100.
  amount_cents: positiveCentsSchema.refine((n) => n % 100 === 0, 'amount_cents deve ser múltiplo de 100'),
  reason: z.string().trim().min(1).max(200),
  caused_by: causedBySchema,
  virtual_time: virtualTimeSchema,
});
export type MoneyRequestInput = z.input<typeof moneyRequestInputSchema>;

/** Resultado de comando de dinheiro como chega da ponte (CONTRACT.md §2). */
export const bridgeMoneyResultSchema = z
  .object({
    request_id: z.uuid().optional(),
    idempotency_key: moneyIdempotencyKeySchema.optional(),
    command_id: z.uuid().optional(),
    status: z.enum(['ok', 'failed', 'rejected']),
    detail: z.string().max(500).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    virtual_time: virtualTimeSchema.optional(),
  })
  .refine((r) => r.request_id !== undefined || r.idempotency_key !== undefined, {
    message: 'informe request_id ou idempotency_key',
  });
export type BridgeMoneyResultInput = z.input<typeof bridgeMoneyResultSchema>;

/** Emissão/sumidouro do mundo (única forma pública de movimentar 'sys:world'). */
export const worldMovementSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  description: z.string().trim().min(1).max(500),
  caused_by: causedBySchema,
  virtual_time: virtualTimeSchema,
  account: accountRefSchema,
  amount_cents: positiveCentsSchema,
});
export type WorldMovementInput = z.input<typeof worldMovementSchema>;

/** Conciliação manual de pedido 'uncertain' (sempre por um humano: caused_by 'admin:...'). */
export const manualResolutionSchema = z.object({
  request_id: z.uuid(),
  resolution: z.enum(['confirmed', 'failed']),
  caused_by: causedBySchema.refine((c) => c.startsWith('admin:'), "conciliação manual exige caused_by 'admin:...'"),
  note: z.string().trim().min(1).max(500),
  virtual_time: virtualTimeSchema,
});
export type ManualResolutionInput = z.input<typeof manualResolutionSchema>;

/** Cancelamento de pedido que comprovadamente não chegou à ponte. */
export const cancelMoneyRequestSchema = z.object({
  request_id: z.uuid(),
  caused_by: causedBySchema,
  note: z.string().trim().min(1).max(500),
});
export type CancelMoneyRequestInput = z.input<typeof cancelMoneyRequestSchema>;
