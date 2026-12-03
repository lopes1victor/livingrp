import { z } from 'zod';

/**
 * Esquemas zod do contrato motor ↔ ponte (docs/CONTRACT.md v0, §1 e §2).
 * Mudança aqui = mudança de contrato: altere o CONTRACT.md e a ponte no mesmo PR.
 */

const finite = z.number().refine(Number.isFinite, 'número finito');
export const coordsSchema = z.object({ x: finite, y: finite, z: finite });
const heading = finite;
const citizenid = z.string().min(1).max(64);
const shortText = z.string().max(500);

// ---------------------------------------------------------------------------
// §1 Eventos (ponte → motor)
// ---------------------------------------------------------------------------

export const NPC_ENTITY_STATES = [
  'materialized',
  'dematerialized',
  'en_route',
  'arrived',
  'player_entered_vehicle',
  'player_left_vehicle',
  'stuck',
  'vehicle_destroyed',
  'ped_dead',
  'player_unreachable',
] as const;

export const eventPayloadSchemas = {
  // Contrato §1 (notas): phone_number sempre presente, "" = sem número → normalizado para
  // null (citizens.phone_number é UNIQUE); coords/heading só quando o ped já existe.
  // Reemitido com novo id quando a ponte reinicia: handlers tratam como ressincronização.
  'player.loaded': z.object({
    citizenid,
    name: z.string().min(1).max(200),
    phone_number: z
      .string()
      .max(32)
      .transform((v) => (v.trim() === '' ? null : v)),
    coords: coordsSchema.optional(),
    heading: heading.optional(),
  }),
  'player.dropped': z.object({ citizenid, reason: shortText }),
  'player.position': z.object({
    citizenid,
    coords: coordsSchema,
    heading,
    in_vehicle_net_id: z.number().int().optional(),
  }),
  'phone.message.inbound': z.object({
    from_citizenid: citizenid,
    from_number: z.string().min(1).max(32),
    to_number: z.string().min(1).max(32),
    text: z.string().min(1).max(2000),
    npwd_message_id: z.union([z.string().max(64), z.number().int()]).optional(),
  }),
  'npc.entity.state': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    command_id: z.uuid().optional(),
    state: z.enum(NPC_ENTITY_STATES),
    coords: coordsSchema,
    heading,
    detail: z.union([shortText, z.record(z.string(), z.unknown())]).optional(),
  }),
} as const;

export type EventType = keyof typeof eventPayloadSchemas;
export type EventPayload<T extends EventType> = z.infer<(typeof eventPayloadSchemas)[T]>;
export const EVENT_TYPES = Object.keys(eventPayloadSchemas) as EventType[];

export function isEventType(value: unknown): value is EventType {
  return typeof value === 'string' && Object.hasOwn(eventPayloadSchemas, value);
}

export const eventEnvelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().min(1).max(64),
  occurred_at: z.iso.datetime({ offset: true }),
  payload: z.record(z.string(), z.unknown()),
});

/** Corpo de POST /v1/bridge/events. Cada evento é validado individualmente depois. */
export const MAX_EVENTS_PER_BATCH = 500;
export const eventBatchSchema = z.object({
  events: z.array(z.unknown()).min(1).max(MAX_EVENTS_PER_BATCH),
});

// ---------------------------------------------------------------------------
// §2 Comandos (motor → ponte)
// ---------------------------------------------------------------------------

// Contrato §2 (regras de dinheiro): unidades inteiras do Qbox → múltiplo de 100 centavos.
const money = z.object({
  citizenid,
  account: z.literal('bank'),
  amount_cents: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .refine((v) => v % 100 === 0, 'amount_cents deve ser múltiplo de 100'),
  reason: z.string().min(1).max(200),
  idempotency_key: z.string().regex(/^[A-Za-z0-9\-_:.]{1,128}$/, 'idempotency_key: 1-128 de [A-Za-z0-9-_:.]'),
});

export const MONEY_COMMAND_TYPES = ['money.charge_player', 'money.pay_player'] as const;

export const commandPayloadSchemas = {
  'npc.materialize': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    ped_model: z.string().min(1).max(64),
    vehicle: z
      .object({ model: z.string().min(1).max(64), plate: z.string().min(1).max(8), color: z.unknown().optional() })
      .optional(),
    coords: coordsSchema,
    heading,
  }),
  'npc.drive_to': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    destination: coordsSchema,
    arrive_radius_m: z.number().positive().max(1000),
    driving_style: z.enum(['normal', 'careful']),
    target_citizenid: citizenid.optional(),
  }),
  'npc.wait_for_player': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    citizenid,
    timeout_s: z.number().int().positive().max(3600),
  }),
  'npc.dematerialize': z.object({ citizen_id: z.uuid(), task_id: z.uuid() }),
  'phone.send_message': z.object({
    from_number: z.string().min(1).max(32),
    to_citizenid: citizenid,
    text: z.string().min(1).max(2000),
  }),
  'money.charge_player': money,
  'money.pay_player': money,
} as const;

export type CommandType = keyof typeof commandPayloadSchemas;
export type CommandPayload<T extends CommandType> = z.infer<(typeof commandPayloadSchemas)[T]>;
export const COMMAND_TYPES = Object.keys(commandPayloadSchemas) as CommandType[];

export const COMMAND_RESULT_STATUSES = ['ok', 'failed', 'rejected'] as const;
export type CommandResultStatus = (typeof COMMAND_RESULT_STATUSES)[number];

/** Corpo de POST /v1/bridge/commands/{id}/result. */
export const commandResultSchema = z.object({
  status: z.enum(COMMAND_RESULT_STATUSES),
  detail: z.string().max(500).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  reported_at: z.iso.datetime({ offset: true }).optional(),
});
export type CommandResultBody = z.infer<typeof commandResultSchema>;

/** Resumo curto de um erro zod para o campo `reason`/`detail` (sem ecoar valores). */
export function describeZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(raiz)'}: ${i.message}`)
    .join('; ');
}
