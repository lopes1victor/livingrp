// Instalações da custódia (ADR 0009 §6.3, §6.4): a delegacia de Mission Row e a penitenciária de
// Bolingbroke, com os pontos (slots) de cada uma. Idempotente: o upsert só escreve o que mudou.
//
// As coordenadas da penitenciária e dos slots são APROXIMADAS (mapa base do GTA V) e precisam ser
// conferidas em jogo antes da etapa 3 (presença física); a origem fica gravada em `source`.
// A regra do raio de gatilho (§6.4) é validada aqui: um slot mais longe do staging do que o raio
// permite faz o seed falhar em vez de gravar uma instalação que o jogador veria "vazia".
import type { PoolClient } from 'pg';
import { withTransaction, type Pool } from '../../db.js';
import { stableUuid } from '../population/random.js';
import { checkTriggerRadius } from './capture.js';
import { DEFAULT_JUSTICE_RULES } from './rules.js';

export const JUSTICE_PLACE_IDS = {
  /** O mesmo id do lugar do slice (seed/slice-places.ts). */
  missionRow: '30000000-0000-4000-8000-000000000005',
  bolingbroke: '30000000-0000-4000-8000-000000000007',
} as const;

type SlotKind = 'cell' | 'yard' | 'canteen' | 'workshop' | 'visit_room' | 'booking_desk' | 'staging';

interface SlotSeed {
  code: string;
  kind: SlotKind;
  label: string;
  x: number;
  y: number;
  z: number;
  heading?: number;
  capacity?: number;
  /** code do staging do mesmo lugar (obrigatório fora de staging). */
  staging?: string;
}

interface FacilitySeed {
  id: string;
  code: string;
  name: string;
  kind: 'police_station' | 'prison';
  region: string;
  x: number;
  y: number;
  z: number;
  heading: number;
  max_sight_m: number;
  source: string;
  slots: SlotSeed[];
}

const APPROX = 'aproximada; conferir em jogo';

/** Celas da penitenciária: duas alas de 6, rótulos com zero à esquerda (a ordem é a da escolha). */
function prisonCells(): SlotSeed[] {
  const cells: SlotSeed[] = [];
  for (let i = 1; i <= 12; i++) {
    const wing = i <= 6 ? 'a' : 'b';
    const k = (i - 1) % 6;
    cells.push({
      code: `cell:${wing}${String(k + 1).padStart(2, '0')}`,
      kind: 'cell',
      label: `Cela ${wing.toUpperCase()}-${String(k + 1).padStart(2, '0')}`,
      x: 1760.0 + k * 4,
      y: wing === 'a' ? 2490.0 : 2480.0,
      z: 45.7,
      staging: `staging:${wing}`,
    });
  }
  return cells;
}

export const JUSTICE_FACILITIES: FacilitySeed[] = [
  {
    id: JUSTICE_PLACE_IDS.missionRow,
    code: 'police:mission_row',
    name: 'Delegacia de Mission Row',
    kind: 'police_station',
    region: 'los_santos',
    x: 434.0,
    y: -983.0,
    z: 30.7,
    heading: 0,
    max_sight_m: 60,
    source: 'resources/[qbx]/qbx_police/config/shared.lua: stations[1] (Mission Row Police Station)',
    slots: [
      { code: 'staging:main', kind: 'staging', label: 'Staging (interior)', x: 459.0, y: -990.0, z: 24.9 },
      { code: 'booking:desk', kind: 'booking_desk', label: 'Balcão de registro', x: 441.0, y: -978.0, z: 30.7, staging: 'staging:main' },
      { code: 'cell:holding01', kind: 'cell', label: 'Carceragem 01', x: 460.0, y: -994.0, z: 24.9, staging: 'staging:main' },
      { code: 'cell:holding02', kind: 'cell', label: 'Carceragem 02', x: 460.0, y: -998.0, z: 24.9, staging: 'staging:main' },
    ],
  },
  {
    id: JUSTICE_PLACE_IDS.bolingbroke,
    code: 'prison:bolingbroke',
    name: 'Penitenciária de Bolingbroke',
    kind: 'prison',
    region: 'sandy_shores',
    x: 1848.13,
    y: 2586.05,
    z: 45.67,
    heading: 270,
    max_sight_m: 120,
    source: `mapa base do GTA V: portão da Bolingbroke Penitentiary (${APPROX})`,
    slots: [
      { code: 'staging:a', kind: 'staging', label: 'Staging ala A', x: 1758.0, y: 2494.0, z: 45.7 },
      { code: 'staging:b', kind: 'staging', label: 'Staging ala B', x: 1758.0, y: 2476.0, z: 45.7 },
      { code: 'staging:yard', kind: 'staging', label: 'Staging pátio', x: 1700.0, y: 2560.0, z: 45.6 },
      { code: 'staging:gate', kind: 'staging', label: 'Staging portaria', x: 1830.0, y: 2585.0, z: 45.7 },
      ...prisonCells(),
      { code: 'yard:main', kind: 'yard', label: 'Pátio', x: 1690.0, y: 2540.0, z: 45.6, capacity: 120, staging: 'staging:yard' },
      { code: 'canteen:main', kind: 'canteen', label: 'Refeitório', x: 1780.0, y: 2560.0, z: 45.7, capacity: 80, staging: 'staging:yard' },
      { code: 'workshop:main', kind: 'workshop', label: 'Oficina', x: 1740.0, y: 2600.0, z: 45.7, capacity: 40, staging: 'staging:yard' },
      { code: 'visit:room', kind: 'visit_room', label: 'Sala de visitas', x: 1840.0, y: 2590.0, z: 45.7, capacity: 8, staging: 'staging:gate' },
      { code: 'booking:desk', kind: 'booking_desk', label: 'Triagem', x: 1835.0, y: 2595.0, z: 45.7, staging: 'staging:gate' },
    ],
  },
];

export const slotIdOf = (placeId: string, code: string) => stableUuid(`custody_slot:${placeId}:${code}`);

/**
 * Regra do raio de gatilho (§6.4) para uma instalação: a maior caminhada do staging até um slot
 * mais o alcance de visão do lugar precisa caber no raio configurado. Exportada para o teste.
 */
export function validateFacility(f: FacilitySeed, radiusM: number): { ok: boolean; required_m: number; worst_slot: string | null } {
  const staging = new Map(f.slots.filter((s) => s.kind === 'staging').map((s) => [s.code, s]));
  let worst = 0;
  let worstSlot: string | null = null;
  for (const s of f.slots) {
    if (s.kind === 'staging') continue;
    const st = s.staging ? staging.get(s.staging) : undefined;
    if (!st) throw new Error(`justice: slot ${f.code}/${s.code} sem staging do mesmo lugar`);
    const walk = Math.hypot(s.x - st.x, s.y - st.y);
    if (walk > worst) {
      worst = walk;
      worstSlot = s.code;
    }
  }
  const check = checkTriggerRadius(radiusM, f.max_sight_m, worst);
  return { ok: check.ok, required_m: check.required_m, worst_slot: worstSlot };
}

export interface JusticeFacilitiesReport {
  places: number;
  slots: number;
}

async function upsertFacility(client: PoolClient, f: FacilitySeed): Promise<JusticeFacilitiesReport> {
  const p = await client.query(
    `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source, max_sight_m)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO UPDATE
       SET code = EXCLUDED.code, name = EXCLUDED.name, kind = EXCLUDED.kind, region = EXCLUDED.region, x = EXCLUDED.x, y = EXCLUDED.y,
           z = EXCLUDED.z, heading = EXCLUDED.heading, source = EXCLUDED.source, max_sight_m = EXCLUDED.max_sight_m
       WHERE (places.code, places.name, places.kind, places.region, places.x, places.y, places.z, places.heading, places.source, places.max_sight_m)
             IS DISTINCT FROM
             (EXCLUDED.code, EXCLUDED.name, EXCLUDED.kind, EXCLUDED.region, EXCLUDED.x, EXCLUDED.y, EXCLUDED.z, EXCLUDED.heading,
              EXCLUDED.source, EXCLUDED.max_sight_m)`,
    [f.id, f.code, f.name, f.kind, f.region, f.x, f.y, f.z, f.heading, f.source, f.max_sight_m],
  );
  let slots = 0;
  // Stagings primeiro: os demais apontam para eles.
  const ordered = [...f.slots.filter((s) => s.kind === 'staging'), ...f.slots.filter((s) => s.kind !== 'staging')];
  for (const s of ordered) {
    const r = await client.query(
      `INSERT INTO custody_slots (id, place_id, code, kind, label, x, y, z, heading, capacity, staging_slot_id, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE
         SET code = EXCLUDED.code, kind = EXCLUDED.kind, label = EXCLUDED.label, x = EXCLUDED.x, y = EXCLUDED.y, z = EXCLUDED.z,
             heading = EXCLUDED.heading, capacity = EXCLUDED.capacity, staging_slot_id = EXCLUDED.staging_slot_id, source = EXCLUDED.source
         WHERE (custody_slots.code, custody_slots.kind, custody_slots.label, custody_slots.x, custody_slots.y, custody_slots.z,
                custody_slots.heading, custody_slots.capacity, custody_slots.staging_slot_id, custody_slots.source)
               IS DISTINCT FROM
               (EXCLUDED.code, EXCLUDED.kind, EXCLUDED.label, EXCLUDED.x, EXCLUDED.y, EXCLUDED.z, EXCLUDED.heading, EXCLUDED.capacity,
                EXCLUDED.staging_slot_id, EXCLUDED.source)`,
      [
        slotIdOf(f.id, s.code),
        f.id,
        s.code,
        s.kind,
        s.label,
        s.x,
        s.y,
        s.z,
        s.heading ?? 0,
        s.capacity ?? 1,
        s.staging ? slotIdOf(f.id, s.staging) : null,
        `${f.code}: ${APPROX}`,
      ],
    );
    slots += r.rowCount ?? 0;
  }
  return { places: p.rowCount ?? 0, slots };
}

/**
 * Semeia a delegacia e a penitenciária com os slots (idempotente). Falha se alguma instalação
 * violar a regra do raio de gatilho com o raio configurado.
 */
export async function seedJusticeFacilities(
  pool: Pool,
  opts: { triggerRadiusM?: number; facilities?: FacilitySeed[] } = {},
): Promise<JusticeFacilitiesReport> {
  const radius = opts.triggerRadiusM ?? DEFAULT_JUSTICE_RULES.custody.triggerRadiusM;
  const facilities = opts.facilities ?? JUSTICE_FACILITIES;
  for (const f of facilities) {
    const v = validateFacility(f, radius);
    if (!v.ok) {
      throw new Error(
        `justice: ${f.code} viola a regra do raio de gatilho (raio ${radius} m < exigido ${v.required_m} m pelo slot ${v.worst_slot}, ou ≥ 424 m)`,
      );
    }
  }
  return withTransaction(pool, async (client) => {
    const total: JusticeFacilitiesReport = { places: 0, slots: 0 };
    for (const f of facilities) {
      const r = await upsertFacility(client, f);
      total.places += r.places;
      total.slots += r.slots;
    }
    return total;
  });
}

export type { FacilitySeed, SlotSeed };
