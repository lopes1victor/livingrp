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

export const ownerKindSchema = z.enum(['citizen', 'household', 'business']);
export type OwnerKind = z.infer<typeof ownerKindSchema>;

export const accountTypeSchema = z.enum(['checking', 'savings', 'cash']);
export type OwnerAccountType = z.infer<typeof accountTypeSchema>;

export const moneyRequestKindSchema = z.enum(['charge_player', 'pay_player']);
export type MoneyRequestKind = z.infer<typeof moneyRequestKindSchema>;

export const moneyRequestInputSchema = z.object({
  kind: moneyRequestKindSchema,
  idempotency_key: idempotencyKeySchema,
  citizenid: z.string().min(1).max(64),
  account: accountRefSchema,
  amount_cents: positiveCentsSchema,
  reason: z.string().trim().min(1).max(200),
  caused_by: causedBySchema,
  virtual_time: virtualTimeSchema,
});
export type MoneyRequestInput = z.input<typeof moneyRequestInputSchema>;

/** Resultado de comando de dinheiro como chega da ponte (CONTRACT.md §2). */
export const bridgeMoneyResultSchema = z
  .object({
    request_id: z.uuid().optional(),
    idempotency_key: idempotencyKeySchema.optional(),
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
