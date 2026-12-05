/**
 * Filtro comum de "policial livre" para uma escala nova, usado pela patrulha (F5-36) e pelas
 * operações da justiça (#85): o mesmo cidadão nunca fica em dois lugares ao mesmo tempo.
 */

/** Por quanto tempo (s reais) uma viatura `lost` segura o policial enquanto a entidade dela pode seguir no mundo. */
export const LOST_UNIT_HOLD_S = 86_400;

/** Situações de custódia em que o cidadão não está na rua. */
const CUSTODY_HELD = `('booking', 'remand', 'serving', 'escaped')`;

/**
 * SQL (condição) do policial livre: fora de custódia, sem viatura de patrulha viva e sem viatura
 * `lost` cuja entidade pode estar no mundo (a ponte ainda não mandou o `npc.entity.state`
 * `dematerialized` dela; no máximo LOST_UNIT_HOLD_S). `col` é a coluna (uuid) do cidadão.
 * Os PMs fixos da escolta do governador (gov_staff, `policial_escolta`) nunca entram: são do comboio.
 */
export function officerFreeSql(col: string): string {
  return `NOT EXISTS (SELECT 1 FROM gov_staff gs WHERE gs.citizen_id = ${col} AND gs.valid_to IS NULL)
        AND NOT EXISTS (SELECT 1 FROM custody k WHERE k.citizen_id = ${col} AND k.status IN ${CUSTODY_HELD})
        AND NOT EXISTS (
          SELECT 1 FROM police_patrol_units pu
           WHERE pu.officer_citizen_id = ${col}
             AND (pu.status NOT IN ('gone', 'lost')
                  OR (pu.status = 'lost' AND pu.updated_at >= now() - make_interval(secs => ${LOST_UNIT_HOLD_S})
                      AND NOT EXISTS (SELECT 1 FROM world_events w
                                       WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = pu.officer_citizen_id::text
                                         AND w.payload->>'task_id' = pu.id::text AND w.payload->>'state' = 'dematerialized'))))`;
}

/** SQL (condição) do policial que foi escalado para outra coisa: custódia ou operação da justiça aberta. */
export function officerReassignedSql(col: string): string {
  return `(EXISTS (SELECT 1 FROM custody k WHERE k.citizen_id = ${col} AND k.status IN ${CUSTODY_HELD})
        OR EXISTS (SELECT 1 FROM police_operation_members m WHERE m.citizen_id = ${col} AND m.left_at_virtual IS NULL))`;
}
