import type { PoolClient } from '../../db.js';

/**
 * O Palácio Estadual: UM lugar só, na fachada da prefeitura de Rockford Hills (o prédio onde o usuário
 * quer o palácio). O prólogo (P7), a escolta de plantão, o apelido "palácio" e a ponte (lw_bridge,
 * `modules/places/config.lua`, fachada `rockford`) usam esta mesma coordenada; um teste confere que o
 * motor e a ponte batem (test/government-residence.test.ts). Não reaproveita `places.cityHall`
 * (-265, -963.6), que é o City Services do qbx_cityhall: lá não há entrada nem gabinete.
 */
export const PALACE_PLACE_ID = '30000000-0000-4000-8000-000000000020';

export const PALACE = {
  code: 'palacio',
  name: 'Palácio Estadual',
  x: -544.9,
  y: -204.4,
  z: 38.2,
  heading: 210,
  source: 'lw_bridge modules/places/config.lua (fachada rockford: prefeitura de Rockford Hills); validar in-game',
} as const;

/** Apelidos do palácio (place_aliases; texto livre do jogador, normalizado em seedSlicePlaces). */
/** ("prefeitura" é do prefeito e fica no City Services do qbx_cityhall; a sede do governador não leva esse apelido.) */
export const PALACE_ALIASES = ['palacio', 'palacio do governo', 'palacio estadual', 'gabinete', 'governo'] as const;

/** Cria o lugar se faltar (idempotente; não sobrescreve o que o admin ajustou). */
export async function ensurePalacePlace(db: Pick<PoolClient, 'query'>): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source)
     VALUES ($1, $2, $3, 'government', 'los_santos', $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
    [PALACE_PLACE_ID, PALACE.code, PALACE.name, PALACE.x, PALACE.y, PALACE.z, PALACE.heading, PALACE.source],
  );
  return (r.rowCount ?? 0) > 0;
}
