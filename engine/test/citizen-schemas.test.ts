import { describe, expect, it } from 'vitest';
import {
  activityAt,
  causedBySchema,
  isNpcPhoneNumber,
  logicalPositionSchema,
  traitsSchema,
  weeklyScheduleSchema,
} from '../src/domain/citizens/index.js';
import { CARLOS_SCHEDULE, CARLOS_TRAITS, SEED_IDS } from '../src/seed/carlos.js';

const PLACE_A = '30000000-0000-4000-8000-0000000000aa';
const PLACE_B = '30000000-0000-4000-8000-0000000000bb';

describe('logical_position', () => {
  it('aceita os três formatos', () => {
    expect(logicalPositionSchema.safeParse({ kind: 'at_place', place_id: PLACE_A }).success).toBe(true);
    expect(
      logicalPositionSchema.safeParse({
        kind: 'in_transit',
        from: PLACE_A,
        to: { x: 1, y: 2, z: 3 },
        departed_at_virtual: '2026-12-03T10:00:00Z',
        eta_virtual: '2026-12-03T10:20:00Z',
      }).success,
    ).toBe(true);
    expect(logicalPositionSchema.safeParse({ kind: 'coords', x: -265, y: -963.6, z: 31.2, heading: 90 }).success).toBe(true);
  });

  it('recusa kind desconhecido, campos extras e place_id inválido', () => {
    expect(logicalPositionSchema.safeParse({ kind: 'teleport', place_id: PLACE_A }).success).toBe(false);
    expect(logicalPositionSchema.safeParse({ kind: 'at_place', place_id: PLACE_A, extra: 1 }).success).toBe(false);
    expect(logicalPositionSchema.safeParse({ kind: 'at_place', place_id: 'casa' }).success).toBe(false);
    expect(logicalPositionSchema.safeParse({ kind: 'coords', x: Number.NaN, y: 0, z: 0 }).success).toBe(false);
    expect(logicalPositionSchema.safeParse({ kind: 'coords', x: 0, y: 0, z: 0, heading: 360 }).success).toBe(false);
  });

  it('recusa deslocamento com ETA antes da partida ou origem = destino', () => {
    const base = { kind: 'in_transit', from: PLACE_A, to: PLACE_B, departed_at_virtual: '2026-12-03T10:00:00Z' };
    expect(logicalPositionSchema.safeParse({ ...base, eta_virtual: '2026-12-03T09:59:00Z' }).success).toBe(false);
    expect(logicalPositionSchema.safeParse({ ...base, eta_virtual: '2026-12-03T10:00:00Z' }).success).toBe(false);
    expect(
      logicalPositionSchema.safeParse({ ...base, to: PLACE_A, eta_virtual: '2026-12-03T10:30:00Z' }).success,
    ).toBe(false);
    expect(logicalPositionSchema.safeParse({ ...base, eta_virtual: 'amanhã' }).success).toBe(false);
  });
});

describe('schedule', () => {
  it('a agenda do Carlos é válida e responde a atividade por hora virtual (UTC)', () => {
    const schedule = weeklyScheduleSchema.parse(CARLOS_SCHEDULE);
    // 2026-12-03 é quinta-feira.
    expect(activityAt(schedule, new Date('2026-12-03T05:00:00Z'))?.activity).toBe('sleep');
    expect(activityAt(schedule, new Date('2026-12-03T06:10:00Z'))?.activity).toBe('wake_up');
    expect(activityAt(schedule, new Date('2026-12-03T09:00:00Z'))).toMatchObject({
      activity: 'work',
      place_id: SEED_IDS.places.taxiStand,
    });
    expect(activityAt(schedule, new Date('2026-12-03T12:30:00Z'))?.activity).toBe('lunch');
    expect(activityAt(schedule, new Date('2026-12-03T17:45:00Z'))?.activity).toBe('commute');
    expect(activityAt(schedule, new Date('2026-12-03T20:00:00Z'))).toMatchObject({
      activity: 'home',
      place_id: SEED_IDS.places.ramosHome,
    });
    // Sábado não trabalha.
    expect(activityAt(schedule, new Date('2026-12-05T10:00:00Z'))?.activity).toBe('leisure');
  });

  it('recusa hora inválida, fim antes do início, dias inválidos e sobreposição', () => {
    const entry = { days: [1], start: '08:00', end: '12:00', activity: 'work', place_id: null };
    const bad = (e: object) => weeklyScheduleSchema.safeParse({ version: 1, entries: [e] }).success;
    expect(bad(entry)).toBe(true);
    expect(bad({ ...entry, start: '8:00' })).toBe(false);
    expect(bad({ ...entry, end: '25:00' })).toBe(false);
    expect(bad({ ...entry, end: '07:00' })).toBe(false);
    expect(bad({ ...entry, start: '24:00', end: '24:00' })).toBe(false);
    expect(bad({ ...entry, days: [7] })).toBe(false);
    expect(bad({ ...entry, days: [1, 1] })).toBe(false);
    expect(bad({ ...entry, activity: 'dance' })).toBe(false);
    expect(
      weeklyScheduleSchema.safeParse({ version: 1, entries: [entry, { ...entry, start: '11:00', end: '13:00' }] }).success,
    ).toBe(false);
    // Mesmo horário em dias diferentes não é sobreposição.
    expect(weeklyScheduleSchema.safeParse({ version: 1, entries: [entry, { ...entry, days: [2] }] }).success).toBe(true);
    expect(weeklyScheduleSchema.safeParse({ version: 2, entries: [] }).success).toBe(false);
  });
});

describe('traits', () => {
  it('aceita os traços do Carlos e recusa fora de faixa ou campo desconhecido', () => {
    expect(traitsSchema.safeParse(CARLOS_TRAITS).success).toBe(true);
    expect(traitsSchema.safeParse({}).success).toBe(true);
    expect(
      traitsSchema.safeParse({
        personality: { openness: 101, conscientiousness: 1, extraversion: 1, agreeableness: 1, neuroticism: 1 },
      }).success,
    ).toBe(false);
    expect(traitsSchema.safeParse({ superpoder: 'voar' }).success).toBe(false);
  });
});

describe('telefone de NPC e caused_by', () => {
  it('formato ^5550\\d{6}$', () => {
    expect(isNpcPhoneNumber('5550100001')).toBe(true);
    for (const n of ['555-0100', '555010000', '55501000011', '5551100001', '1234567890', '5550a00001']) {
      expect(isNpcPhoneNumber(n), n).toBe(false);
    }
  });

  it("caused_by '<tipo>:<id>'", () => {
    expect(causedBySchema.safeParse('task:123').success).toBe(true);
    expect(causedBySchema.safeParse('seed:carlos').success).toBe(true);
    expect(causedBySchema.safeParse('').success).toBe(false);
    expect(causedBySchema.safeParse('sem-tipo').success).toBe(false);
    expect(causedBySchema.safeParse('task:').success).toBe(false);
  });
});
