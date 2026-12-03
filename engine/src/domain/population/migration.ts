import type { PoolClient } from '../../db.js';
import { freeResidence, lockRegion } from './generator.js';
import { moveCitizen, openEvent } from './ledger.js';

/**
 * Migração interna de individualizados (ADR 0006, evento `internal_migration`).
 *
 * Regra do domicílio (decisão do #41):
 *  - se TODOS os membros atuais de um domicílio migram juntos, o domicílio vai junto: a região
 *    dele passa a ser a nova e ele recebe uma residência livre do catálogo da nova região
 *    (ou fica sem residência, `place_id` NULL, se não houver casa livre);
 *  - se só parte do domicílio migra, quem migra sai do domicílio (`left_at`) e quem fica
 *    continua na casa antiga.
 * A posição lógica não muda aqui: deslocamento é da rotina/viagem abstrata.
 */
export interface MigrateIndividualsInput {
  citizenIds: string[];
  toRegion: string;
  idempotencyKey: string;
  causedBy: string;
  virtualTime: Date;
}

export interface MigrateIndividualsResult {
  eventId: string | null;
  householdsMoved: string[];
  membersLeft: string[];
}

export async function migrateIndividuals(client: PoolClient, input: MigrateIndividualsInput): Promise<MigrateIndividualsResult> {
  const ids = [...new Set(input.citizenIds)].sort();
  const result: MigrateIndividualsResult = { eventId: null, householdsMoved: [], membersLeft: [] };
  const { rows } = await client.query<{ id: string; region: string }>(
    `SELECT id, region FROM citizens
      WHERE id = ANY($1::uuid[]) AND kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing')
      ORDER BY id FOR UPDATE`,
    [ids],
  );
  if (rows.length !== ids.length) throw new Error('migração: todos precisam ser npc individuais contados');
  const moving = rows.filter((r) => r.region !== input.toRegion);
  if (moving.length === 0) return result;
  const ev = await openEvent(client, {
    idempotency_key: input.idempotencyKey,
    type: 'internal_migration',
    caused_by: input.causedBy,
    virtual_time: input.virtualTime,
  });
  if (!ev) return result; // já feito
  result.eventId = ev;
  for (const c of moving) {
    await moveCitizen(client, ev, c.id, c.region, -1);
    await moveCitizen(client, ev, c.id, input.toRegion, 1);
    await client.query('UPDATE citizens SET region = $2 WHERE id = $1', [c.id, input.toRegion]);
  }

  const movingIds = moving.map((c) => c.id);
  await client.query(
    `SELECT h.id FROM households h WHERE h.id IN (SELECT household_id FROM household_members WHERE citizen_id = ANY($1::uuid[]) AND left_at IS NULL)
      ORDER BY h.id FOR UPDATE`,
    [movingIds],
  );
  const hh = await client.query<{ household_id: string; members: string[] }>(
    `SELECT h.id AS household_id, array_agg(m2.citizen_id::text ORDER BY m2.citizen_id) AS members
       FROM households h
       JOIN household_members m2 ON m2.household_id = h.id AND m2.left_at IS NULL
      WHERE h.id IN (SELECT household_id FROM household_members WHERE citizen_id = ANY($1::uuid[]) AND left_at IS NULL)
      GROUP BY h.id ORDER BY h.id`,
    [movingIds],
  );
  for (const h of hh.rows) {
    if (h.members.every((m) => movingIds.includes(m))) {
      await lockRegion(client, input.toRegion);
      const place = await freeResidence(client, input.toRegion);
      await client.query('UPDATE households SET region = $2, place_id = $3, address = coalesce($4, address) WHERE id = $1', [
        h.household_id,
        input.toRegion,
        place?.id ?? null,
        place?.name ?? null,
      ]);
      result.householdsMoved.push(h.household_id);
    } else {
      const leaving = h.members.filter((m) => movingIds.includes(m));
      await client.query(
        `UPDATE household_members SET left_at = greatest(now(), joined_at) WHERE household_id = $1 AND citizen_id = ANY($2::uuid[]) AND left_at IS NULL`,
        [h.household_id, leaving],
      );
      result.membersLeft.push(...leaving);
    }
  }
  return result;
}
