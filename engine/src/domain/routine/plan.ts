import { activityAt, minutesOf, type ScheduleEntry, type WeeklySchedule } from '../citizens/schemas.js';

/**
 * Regras puras da rotina fora de cena (C4). Nada aqui acessa banco: dado a agenda, a hora
 * virtual e as posições, decidem para onde o cidadão deve ir e quanto tempo leva.
 */

const DAY_MS = 86_400_000;

export interface RoutineTarget {
  /** Lugar onde o cidadão deveria estar (ou para onde deveria ir) agora. */
  place_id: string;
  /** Bloco da agenda que gerou o alvo (o bloco atual, ou o próximo com lugar). */
  entry: ScheduleEntry;
  /** O alvo vem do bloco atual (true) ou de um bloco futuro, ex.: durante 'commute' (false). */
  current: boolean;
}

/**
 * Para onde o cidadão deve ir no instante virtual `at` (hora lida em UTC, como a agenda):
 * - bloco atual com lugar → esse lugar;
 * - bloco atual sem lugar (deslocamento, almoço "perto do ponto") ou nenhum bloco →
 *   lugar do PRÓXIMO bloco com lugar (até 7 dias à frente). Assim o cidadão sai de casa no
 *   início do 'commute' e não se mexe no almoço sem lugar fixo;
 * - agenda sem nenhum lugar → null (fica onde está).
 */
/**
 * Causa da posição do staff do governador no ponto de espera (Task F, domain/government/standby.ts):
 * no horário de trabalho a rotina não mexe nele (nem encerra o trajeto até o ponto); fora dele, volta
 * a mandar.
 */
export const STANDBY_CAUSE = 'gov_standby';

export function isStandbyCause(causedBy: string | null | undefined): boolean {
  return typeof causedBy === 'string' && causedBy.startsWith(`${STANDBY_CAUSE}:`);
}

export function routineTargetAt(schedule: WeeklySchedule, at: Date): RoutineTarget | null {
  const cur = activityAt(schedule, at);
  if (cur?.place_id) return { place_id: cur.place_id, entry: cur, current: true };

  const t = at.getTime();
  const midnight = t - (t % DAY_MS);
  let best: { start: number; entry: ScheduleEntry } | null = null;
  for (let d = 0; d <= 7; d++) {
    const dayStart = midnight + d * DAY_MS;
    const weekday = new Date(dayStart).getUTCDay();
    for (const entry of schedule.entries) {
      if (entry.place_id === null || !entry.days.includes(weekday)) continue;
      const start = dayStart + minutesOf(entry.start) * 60_000;
      if (start <= t) continue;
      if (best === null || start < best.start) best = { start, entry };
    }
    if (best !== null) break;
  }
  return best && best.entry.place_id ? { place_id: best.entry.place_id, entry: best.entry, current: false } : null;
}

// ---------------------------------------------------------------------------
// Tempo de viagem
// ---------------------------------------------------------------------------

export type TravelMode = 'walk' | 'car';

export interface TravelParams {
  /** m/s a pé (padrão 1,4 m/s ≈ 5 km/h). */
  walkSpeedMps: number;
  /** m/s de carro em cidade, média com semáforos (padrão 11 m/s ≈ 40 km/h). */
  carSpeedMps: number;
  /** Ruas não são linha reta: distância percorrida = reta × fator (padrão 1,3). */
  routeFactor: number;
  /** Viagem mínima em segundos virtuais (padrão 60). */
  minTravelS: number;
}

export const DEFAULT_TRAVEL: TravelParams = { walkSpeedMps: 1.4, carSpeedMps: 11, routeFactor: 1.3, minTravelS: 60 };

export interface Xyz {
  x: number;
  y: number;
  z: number;
}

export function distanceM(a: Xyz, b: Xyz): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** Segundos virtuais de viagem entre dois pontos no modo dado (arredondado para cima). */
export function travelSeconds(from: Xyz, to: Xyz, mode: TravelMode, params: TravelParams = DEFAULT_TRAVEL): number {
  const speed = mode === 'car' ? params.carSpeedMps : params.walkSpeedMps;
  return Math.max(params.minTravelS, Math.ceil((distanceM(from, to) * params.routeFactor) / speed));
}
