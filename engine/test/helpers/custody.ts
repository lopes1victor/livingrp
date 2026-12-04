import { randomUUID } from 'node:crypto';
import type { PoolClient } from '../../src/db.js';
import { ensureJusticeRules } from '../../src/domain/justice/index.js';

type Db = Pick<PoolClient, 'query'>;
export type HoldKind = 'booking' | 'escaped' | 'transit';

/**
 * Põe o cidadão sob custódia como o #85 grava (ADR 0009, etapa 2): operação fechada com prisão e a
 * linha de `custody` (booking ou escaped), ou a prisão ainda em condução (`transit`:
 * `custody_arrests` sem `custody_id`). Não mexe em `demotion_locked_reason`. Devolve uma função que
 * desfaz a custódia ativa (soltura), quando o teste precisa voltar ao estado anterior.
 */
export async function holdCitizen(client: Db, citizenId: string, kind: HoldKind, at: Date): Promise<() => Promise<void>> {
  const rules = await ensureJusticeRules(client as PoolClient);
  const place = (
    await client.query<{ id: string }>(
      `INSERT INTO places (code, name, kind, region, x, y, z, heading, source)
       VALUES ($1, 'Delegacia de teste', 'police_station', 'los_santos', 0, 0, 0, 0, 'teste') RETURNING id`,
      [`police:test:${randomUUID()}`],
    )
  ).rows[0]!.id;
  const basis = randomUUID();
  const transit = kind === 'transit';
  const op = (
    await client.query<{ id: string }>(
      `INSERT INTO police_operations (idempotency_key, target_citizen_id, basis_kind, basis_id, state, outcome, mode, station_place_id,
                                      opened_at_virtual, state_at_virtual, closed_at_virtual, rules_version, caused_by)
       VALUES ($1, $2, 'flagrante', $3, $4, 'arrested', 'abstract', $5, $6, $6, $7, $8, 'test:custody') RETURNING id`,
      [`op:test:${randomUUID()}`, citizenId, basis, transit ? 'transporting' : 'closed', place, at, transit ? null : at, rules],
    )
  ).rows[0]!.id;
  if (transit) {
    const attempt = (
      await client.query<{ id: string }>(
        `INSERT INTO capture_attempts (operation_id, attempt_no, mode, seed, created_at_virtual, resolve_at_virtual, inputs, rules_version, caused_by)
         VALUES ($1, 1, 'abstract', $2, $3, $4, '{}'::jsonb, $5, 'test:custody') RETURNING id`,
        [op, `seed:${randomUUID()}`, at, new Date(at.getTime() + 60_000), rules],
      )
    ).rows[0]!.id;
    await client.query(
      `INSERT INTO custody_arrests (arrest_key, operation_id, attempt_id, citizen_id, mode, station_place_id, arrested_at_virtual, arrival_at_virtual, caused_by)
       VALUES ('arrest:' || ($1::uuid)::text, $1::uuid, $2, $3, 'abstract', $4, $5, $6, 'test:custody')`,
      [op, attempt, citizenId, place, at, new Date(at.getTime() + 3_600_000)],
    );
    return async () => {};
  }
  const custody = (
    await client.query<{ id: string }>(
      `INSERT INTO custody (citizen_id, basis_kind, basis_id, operation_id, status, facility_place_id, since_virtual, status_at_virtual,
                            rules_version, caused_by, updated_by)
       VALUES ($1, 'flagrante', $2, $3, $4, $5, $6, $6, $7, 'test:custody', 'test:custody')
       RETURNING id`,
      [citizenId, basis, op, kind, place, at, rules],
    )
  ).rows[0]!.id;
  return async () => {
    await client.query(
      `UPDATE custody SET status = 'released', released_at_virtual = $2, release_reason = 'released_pending_trial', updated_by = 'test:custody' WHERE id = $1`,
      [custody, new Date(at.getTime() + 1000)],
    );
  };
}
