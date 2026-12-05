import { withTransaction, type Pool } from '../db.js';
import { normalizeText } from '../domain/agent/index.js';
import { SEED_IDS } from './carlos.js';
import { ensurePalacePlace, PALACE_ALIASES, PALACE_PLACE_ID } from '../domain/government/palace.js';

/**
 * Lugares públicos que faltavam no slice (ADR 0004 §3.3/§14: hospital, delegacia,
 * aeroporto) e os apelidos (place_aliases) de todos os lugares do slice. Idempotente.
 * Rode depois do seed do Carlos (os apelidos dos lugares dele apontam para os ids dele).
 * A origem de cada coordenada fica gravada em places.source.
 */

export const SLICE_PLACE_IDS = {
  hospital: '30000000-0000-4000-8000-000000000004',
  policeStation: '30000000-0000-4000-8000-000000000005',
  airport: '30000000-0000-4000-8000-000000000006',
} as const;

interface PlaceRow {
  id: string;
  code: string;
  name: string;
  kind: 'government' | 'landmark' | 'parking' | 'commercial' | 'other' | 'police_station';
  x: number;
  y: number;
  z: number;
  heading: number;
  source: string;
}

export const SLICE_PLACES: PlaceRow[] = [
  {
    id: SLICE_PLACE_IDS.hospital,
    code: 'hospital:pillbox',
    name: 'Hospital Pillbox Hill',
    kind: 'government',
    x: 304.27,
    y: -600.33,
    z: 43.28,
    heading: 272.249,
    source: 'resources/[qbx-late]/qbx_ambulancejob/config/shared.lua: stations[1] (Pillbox Hospital)',
  },
  {
    id: SLICE_PLACE_IDS.policeStation,
    code: 'police:mission_row',
    name: 'Delegacia de Mission Row',
    kind: 'police_station',
    x: 434.0,
    y: -983.0,
    z: 30.7,
    heading: 0,
    source: 'resources/[qbx]/qbx_police/config/shared.lua: stations[1] (Mission Row Police Station)',
  },
  {
    id: SLICE_PLACE_IDS.airport,
    code: 'airport:lsia',
    name: 'Aeroporto Internacional de Los Santos (estacionamento)',
    kind: 'parking',
    x: -796.07,
    y: -2023.26,
    z: 9.17,
    heading: 55.18,
    source: 'resources/[qbx]/qbx_garages/config/server.lua: garages.airportp.accessPoints[1].coords',
  },
];

/** Apelido (texto livre do jogador) → id do lugar. Normalizados com normalizeText. */
export const SLICE_ALIASES: Record<string, string> = {
  prefeitura: SEED_IDS.places.cityHall,
  'city hall': SEED_IDS.places.cityHall,
  'ponto de taxi': SEED_IDS.places.taxiStand,
  'ponto do taxi': SEED_IDS.places.taxiStand,
  'downtown cab': SEED_IDS.places.taxiStand,
  'casa do carlos': SEED_IDS.places.ramosHome,
  hospital: SLICE_PLACE_IDS.hospital,
  'hospital pillbox': SLICE_PLACE_IDS.hospital,
  pillbox: SLICE_PLACE_IDS.hospital,
  delegacia: SLICE_PLACE_IDS.policeStation,
  policia: SLICE_PLACE_IDS.policeStation,
  'mission row': SLICE_PLACE_IDS.policeStation,
  aeroporto: SLICE_PLACE_IDS.airport,
  lsia: SLICE_PLACE_IDS.airport,
};

export interface SlicePlacesReport {
  places: number;
  aliases: number;
}

export async function seedSlicePlaces(pool: Pool): Promise<SlicePlacesReport> {
  return withTransaction(pool, async (client) => {
    let places = 0;
    for (const p of SLICE_PLACES) {
      const r = await client.query(
        `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source)
         VALUES ($1, $2, $3, $4, 'los_santos', $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO UPDATE
           SET code = EXCLUDED.code, name = EXCLUDED.name, kind = EXCLUDED.kind, x = EXCLUDED.x,
               y = EXCLUDED.y, z = EXCLUDED.z, heading = EXCLUDED.heading, source = EXCLUDED.source
           WHERE (places.code, places.name, places.kind, places.x, places.y, places.z, places.heading, places.source)
                 IS DISTINCT FROM
                 (EXCLUDED.code, EXCLUDED.name, EXCLUDED.kind, EXCLUDED.x, EXCLUDED.y, EXCLUDED.z, EXCLUDED.heading, EXCLUDED.source)`,
        [p.id, p.code, p.name, p.kind, p.x, p.y, p.z, p.heading, p.source],
      );
      places += r.rowCount ?? 0;
    }
    // O Palácio Estadual (fachada de Rockford Hills) e os apelidos dele; o lugar não entra na contagem acima.
    await ensurePalacePlace(client);
    let aliases = 0;
    const allAliases: Array<[string, string]> = [...Object.entries(SLICE_ALIASES), ...PALACE_ALIASES.map((a): [string, string] => [a, PALACE_PLACE_ID])];
    for (const [alias, placeId] of allAliases) {
      // Lugar ausente (seed do Carlos não rodou) → pula o apelido em vez de falhar.
      const r = await client.query(
        `INSERT INTO place_aliases (alias_norm, place_id)
         SELECT $1, id FROM places WHERE id = $2
         ON CONFLICT (alias_norm) DO UPDATE SET place_id = EXCLUDED.place_id
           WHERE place_aliases.place_id IS DISTINCT FROM EXCLUDED.place_id`,
        [normalizeText(alias), placeId],
      );
      aliases += r.rowCount ?? 0;
    }
    return { places, aliases };
  });
}
