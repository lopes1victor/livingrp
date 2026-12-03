// Estimativa de distância e tempo (ADR 0004 §4.4), toda em tempo VIRTUAL:
//   dist_m  = euclid(origem, destino) × LW_ROUTE_FACTOR
//   eta_min = walk_to_vehicle_min + dist_m / (LW_AVG_SPEED_KMH × 1000/60)
import type { ValidatorConfig, Vec3 } from './types.js';

export function euclid(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** Minutos de uma perna dirigida (sem a caminhada até o carro). */
export function driveMinutes(from: Vec3, to: Vec3, cfg: Pick<ValidatorConfig, 'routeFactor' | 'avgSpeedKmh'>): number {
  const distM = euclid(from, to) * cfg.routeFactor;
  return distM / ((cfg.avgSpeedKmh * 1000) / 60);
}

export function etaMinutes(
  from: Vec3,
  to: Vec3,
  cfg: Pick<ValidatorConfig, 'routeFactor' | 'avgSpeedKmh' | 'walkToVehicleMinutes'>,
): number {
  return cfg.walkToVehicleMinutes + driveMinutes(from, to, cfg);
}

export function addMinutes(iso: string, minutes: number): string {
  return new Date(new Date(iso).getTime() + Math.round(minutes * 60_000)).toISOString();
}

export function minutesBetween(fromIso: string, toIso: string): number {
  return (new Date(toIso).getTime() - new Date(fromIso).getTime()) / 60_000;
}
