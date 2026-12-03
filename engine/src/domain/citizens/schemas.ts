import { z } from 'zod';

/**
 * Formatos JSON do domínio de cidadão. O banco guarda jsonb; estes schemas são a
 * definição de verdade e são aplicados na escrita (serviço/seed) e na leitura.
 */

// ---------------------------------------------------------------------------
// Causa ('<tipo>:<id>'), mesma convenção de caused_by da migração 0001
// ---------------------------------------------------------------------------

export const causedBySchema = z
  .string()
  .regex(/^[a-z_]+:\S.*$/, "caused_by deve ter o formato '<tipo>:<id>' (ex.: 'task:<uuid>', 'seed:carlos')")
  .max(200);

// ---------------------------------------------------------------------------
// Coordenadas e posição lógica
// ---------------------------------------------------------------------------

const coord = z.number().finite();

export const coordsSchema = z.object({ x: coord, y: coord, z: coord }).strict();
export type Coords = z.infer<typeof coordsSchema>;

const virtualInstant = z.iso.datetime({ offset: true });

/** Ponta de um deslocamento: um lugar nomeado (UUID de places) ou coordenadas livres. */
export const transitEndpointSchema = z.union([z.uuid(), coordsSchema]);
export type TransitEndpoint = z.infer<typeof transitEndpointSchema>;

export const atPlaceSchema = z.object({ kind: z.literal('at_place'), place_id: z.uuid() }).strict();

export const inTransitSchema = z
  .object({
    kind: z.literal('in_transit'),
    from: transitEndpointSchema,
    to: transitEndpointSchema,
    departed_at_virtual: virtualInstant,
    eta_virtual: virtualInstant,
    // Veículo usado no deslocamento (opcional: a pé, carona, transporte público).
    vehicle_id: z.uuid().optional(),
  })
  .strict();

export const atCoordsSchema = z
  .object({ kind: z.literal('coords'), x: coord, y: coord, z: coord, heading: z.number().min(0).lt(360).optional() })
  .strict();

/**
 * Posição lógica: exatamente um destes estados por vez (um lugar só).
 * - at_place: num lugar nomeado (tabela places);
 * - in_transit: em deslocamento abstrato entre duas pontas, com partida e ETA em hora virtual;
 * - coords: num ponto livre do mapa (ex.: estacionado perto do jogador).
 */
export const logicalPositionSchema = z
  .discriminatedUnion('kind', [atPlaceSchema, inTransitSchema, atCoordsSchema])
  .superRefine((pos, ctx) => {
    if (pos.kind !== 'in_transit') return;
    if (Date.parse(pos.eta_virtual) <= Date.parse(pos.departed_at_virtual)) {
      ctx.addIssue({ code: 'custom', path: ['eta_virtual'], message: 'eta_virtual deve ser posterior a departed_at_virtual' });
    }
    if (JSON.stringify(pos.from) === JSON.stringify(pos.to)) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'deslocamento com origem e destino iguais' });
    }
  });
export type LogicalPosition = z.infer<typeof logicalPositionSchema>;

/** Lugares (places.id) referenciados por uma posição, para checagem de existência. */
export function referencedPlaceIds(pos: LogicalPosition): string[] {
  switch (pos.kind) {
    case 'at_place':
      return [pos.place_id];
    case 'in_transit':
      return [pos.from, pos.to].filter((e): e is string => typeof e === 'string');
    case 'coords':
      return [];
  }
}

// ---------------------------------------------------------------------------
// Agenda semanal em hora virtual
// ---------------------------------------------------------------------------

/** 'HH:MM' de 00:00 a 24:00 (24:00 só como fim de bloco). */
const clockTime = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, "hora no formato 'HH:MM' (00:00–24:00)");

export const SCHEDULE_ACTIVITIES = ['sleep', 'wake_up', 'commute', 'work', 'lunch', 'home', 'leisure', 'errand'] as const;
export type ScheduleActivity = (typeof SCHEDULE_ACTIVITIES)[number];

export function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export const scheduleEntrySchema = z
  .object({
    // 0 = domingo … 6 = sábado (mesma convenção de Date#getUTCDay).
    days: z.array(z.int().min(0).max(6)).min(1).max(7),
    start: clockTime,
    end: clockTime,
    activity: z.enum(SCHEDULE_ACTIVITIES),
    // Onde a atividade acontece (places.id); null = sem lugar fixo (ex.: deslocamento).
    place_id: z.uuid().nullable(),
    note: z.string().max(200).optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.start === '24:00') ctx.addIssue({ code: 'custom', path: ['start'], message: 'start não pode ser 24:00' });
    if (minutesOf(e.end) <= minutesOf(e.start)) {
      ctx.addIssue({
        code: 'custom',
        path: ['end'],
        message: 'end deve ser depois de start (blocos que cruzam a meia-noite viram dois blocos)',
      });
    }
    if (new Set(e.days).size !== e.days.length) {
      ctx.addIssue({ code: 'custom', path: ['days'], message: 'dias repetidos' });
    }
  });
export type ScheduleEntry = z.infer<typeof scheduleEntrySchema>;

/**
 * Agenda semanal. A hora é a hora virtual do mundo lida em UTC (o relógio virtual é um
 * timestamptz; hora do jogo = hora UTC do instante virtual). Blocos do mesmo dia não se
 * sobrepõem; horas sem bloco = sem compromisso.
 */
export const weeklyScheduleSchema = z
  .object({ version: z.literal(1), entries: z.array(scheduleEntrySchema).max(200) })
  .strict()
  .superRefine((s, ctx) => {
    for (let day = 0; day <= 6; day++) {
      const blocks = s.entries
        .map((e, index) => ({ e, index }))
        .filter(({ e }) => e.days.includes(day))
        .sort((a, b) => minutesOf(a.e.start) - minutesOf(b.e.start));
      for (let i = 1; i < blocks.length; i++) {
        const prev = blocks[i - 1]!;
        const cur = blocks[i]!;
        if (minutesOf(cur.e.start) < minutesOf(prev.e.end)) {
          ctx.addIssue({
            code: 'custom',
            path: ['entries', cur.index],
            message: `bloco sobrepõe outro no dia ${day} (${prev.e.start}-${prev.e.end} x ${cur.e.start}-${cur.e.end})`,
          });
        }
      }
    }
  });
export type WeeklySchedule = z.infer<typeof weeklyScheduleSchema>;

/** Bloco da agenda vigente no instante virtual dado (ou null se não houver compromisso). */
export function activityAt(schedule: WeeklySchedule, virtualTime: Date): ScheduleEntry | null {
  const day = virtualTime.getUTCDay();
  const minute = virtualTime.getUTCHours() * 60 + virtualTime.getUTCMinutes();
  return (
    schedule.entries.find((e) => e.days.includes(day) && minutesOf(e.start) <= minute && minute < minutesOf(e.end)) ??
    null
  );
}

// ---------------------------------------------------------------------------
// Traços de personalidade
// ---------------------------------------------------------------------------

const score = z.int().min(0).max(100);
const shortTexts = z.array(z.string().min(1).max(60)).max(20);

export const traitsSchema = z
  .object({
    // Big Five, 0–100.
    personality: z
      .object({
        openness: score,
        conscientiousness: score,
        extraversion: score,
        agreeableness: score,
        neuroticism: score,
      })
      .strict()
      .optional(),
    tags: shortTexts.optional(),
    values: shortTexts.optional(),
    likes: shortTexts.optional(),
    dislikes: shortTexts.optional(),
    // Como fala (usado só como dica para o gerador de texto).
    speech_style: z.string().max(300).optional(),
  })
  .strict();
export type Traits = z.infer<typeof traitsSchema>;
