import type { PoolClient } from '../../db.js';
import { getCitizen, moveCitizenTx } from '../citizens/repository.js';
import type { LogicalPosition } from '../citizens/schemas.js';
import { usableCarHere } from '../routine/handler.js';
import { DEFAULT_TRAVEL, travelSeconds, type TravelParams, type Xyz } from '../routine/plan.js';
import { freeResidence, lockRegion } from './generator.js';
import { arrivalPointCode } from './seed.js';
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
 *
 * Posição (correção do #41): cada membro que migra parte, no mesmo COMMIT, numa viagem abstrata
 * (`in_transit`) da posição atual até o destino na região nova, com causa
 * `demographic:<id do evento>` (o mesmo formato do log de camadas). Destino: a casa nova do domicílio; sem casa (domicílio sem
 * casa livre, quem sai do domicílio, quem não tem domicílio), o ponto de chegada da região
 * (`arrival:<região>`, lugar público do catálogo). Tempo: distância × fator de rota ÷ velocidade de
 * carro (`travelSeconds`, a mesma conta da rotina), igual para todos do domicílio, que chegam
 * juntos; quem tem carro utilizável no mesmo lugar leva o carro. A chegada é fechada no ETA pela
 * camada A (ADR 0007: o trigger de posição agenda o `layer_a`, que chega sem precisar de agenda)
 * ou, sem as camadas, por `runRoutineArrivals`. Nada de salto: quem está materializado, em
 * deslocamento ou com tarefa não migra (guardas do F3-04); aqui, membro em deslocamento recusa a
 * migração inteira. Sem posição lógica, o membro é posto direto no destino (não há o que
 * atravessar). Reprocessar a mesma chave não abre o evento de novo e não move ninguém.
 */
export const MIGRATION_CAUSE_PREFIX = 'demographic:';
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
  /** Membros que partiram para o destino (in_transit) ou foram postos nele (sem posição). */
  travelers: string[];
  /** Membros sem destino possível (região sem lugar cadastrado): a posição não muda. */
  unplaced: string[];
}

async function placeXyz(client: PoolClient, id: string): Promise<Xyz | null> {
  const { rows } = await client.query<Xyz>('SELECT x, y, z FROM places WHERE id = $1', [id]);
  return rows[0] ?? null;
}

/**
 * Ponto de chegada da região para quem chega sem casa: o lugar público `arrival:<região>` do
 * catálogo (seed da população); sem ele, o primeiro lugar não residencial por código.
 */
async function arrivalPoint(client: PoolClient, region: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM places WHERE region = $1 ORDER BY (code = $2) DESC, (kind = 'residence'), code LIMIT 1`,
    [region, arrivalPointCode(region)],
  );
  return rows[0]?.id ?? null;
}

/**
 * Viagem abstrata de um grupo até o destino: todos partem agora e chegam no mesmo ETA (o do mais
 * distante). A ordem de travas segue a do chamador: cidadãos (já travados) → veículos.
 */
async function travelTo(
  client: PoolClient,
  citizenIds: string[],
  destPlaceId: string | null,
  cause: string,
  now: Date,
  travel: TravelParams,
  result: MigrateIndividualsResult,
): Promise<void> {
  const dest = destPlaceId === null ? null : await placeXyz(client, destPlaceId);
  if (destPlaceId === null || dest === null) {
    result.unplaced.push(...citizenIds);
    return;
  }
  const legs: Array<{ id: string; from: LogicalPosition | null; origin: Xyz | null }> = [];
  for (const id of [...citizenIds].sort()) {
    const c = await getCitizen(client, id);
    const pos = c?.logical_position ?? null;
    if (pos === null) legs.push({ id, from: null, origin: null });
    else if (pos.kind === 'at_place') {
      if (pos.place_id === destPlaceId) continue;
      legs.push({ id, from: pos, origin: await placeXyz(client, pos.place_id) });
    } else if (pos.kind === 'coords') legs.push({ id, from: pos, origin: { x: pos.x, y: pos.y, z: pos.z } });
    else throw new Error(`migração: cidadão ${id} em deslocamento; conclua antes de migrar`);
  }
  const seconds = Math.max(
    0,
    ...legs.filter((l) => l.origin !== null).map((l) => travelSeconds(l.origin!, dest, 'car', travel)),
  );
  const eta = new Date(now.getTime() + seconds * 1000).toISOString();
  for (const leg of legs) {
    if (leg.from === null) {
      await moveCitizenTx(client, { citizenId: leg.id, to: { kind: 'at_place', place_id: destPlaceId }, causedBy: cause });
    } else {
      const citizen = (await getCitizen(client, leg.id))!;
      const carId = await usableCarHere(client, citizen);
      const transit: LogicalPosition = {
        kind: 'in_transit',
        from: leg.from.kind === 'at_place' ? leg.from.place_id : leg.origin!,
        to: destPlaceId,
        departed_at_virtual: now.toISOString(),
        eta_virtual: eta,
        ...(carId !== undefined ? { vehicle_id: carId } : {}),
      };
      await moveCitizenTx(client, { citizenId: leg.id, to: transit, causedBy: cause, expectedFrom: leg.from });
    }
    result.travelers.push(leg.id);
  }
}

export async function migrateIndividuals(
  client: PoolClient,
  input: MigrateIndividualsInput,
  travel: TravelParams = DEFAULT_TRAVEL,
): Promise<MigrateIndividualsResult> {
  const ids = [...new Set(input.citizenIds)].sort();
  const result: MigrateIndividualsResult = { eventId: null, householdsMoved: [], membersLeft: [], travelers: [], unplaced: [] };
  const { rows } = await client.query<{ id: string; region: string; transit: boolean }>(
    `SELECT id, region, coalesce(logical_position->>'kind', '') = 'in_transit' AS transit FROM citizens
      WHERE id = ANY($1::uuid[]) AND kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing')
      ORDER BY id FOR UPDATE`,
    [ids],
  );
  if (rows.length !== ids.length) throw new Error('migração: todos precisam ser npc individuais contados');
  const moving = rows.filter((r) => r.region !== input.toRegion);
  if (moving.length === 0) return result;
  // Chave já usada: nada a fazer (reprocesso), mesmo que alguém esteja na viagem da migração.
  const done = await client.query('SELECT 1 FROM demographic_events WHERE idempotency_key = $1', [input.idempotencyKey]);
  if ((done.rowCount ?? 0) > 0) return result;
  // Preso, foragido ou alvo de operação aberta não migra (ADR 0009 etapa 2): a justiça segura a pessoa.
  const held = await client.query<{ id: string }>(
    `SELECT c.id FROM unnest($1::uuid[]) AS c(id)
      WHERE EXISTS (SELECT 1 FROM custody k WHERE k.citizen_id = c.id AND k.status IN ('booking', 'remand', 'serving', 'escaped'))
         OR EXISTS (SELECT 1 FROM custody_arrests a WHERE a.citizen_id = c.id AND a.custody_id IS NULL)
         OR EXISTS (SELECT 1 FROM police_operations o WHERE o.target_citizen_id = c.id AND o.state <> 'closed')
      ORDER BY c.id`,
    [moving.map((r) => r.id)],
  );
  if (held.rows.length > 0) {
    throw new Error(`migração: cidadão sob custódia ou procurado (${held.rows.map((r) => r.id).join(', ')}); a justiça precisa liberar antes`);
  }
  // Antes de abrir o evento: membro em deslocamento recusa a migração (sem salto por cima do trajeto).
  const inTransit = moving.filter((r) => r.transit).map((r) => r.id);
  if (inTransit.length > 0) throw new Error(`migração: cidadão em deslocamento (${inTransit.join(', ')}); conclua antes de migrar`);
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
  const cause = `${MIGRATION_CAUSE_PREFIX}${ev}`;
  const placed = new Set<string>();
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
      const dest = place?.id ?? (await arrivalPoint(client, input.toRegion));
      await travelTo(client, h.members, dest, cause, input.virtualTime, travel, result);
      for (const m of h.members) placed.add(m);
    } else {
      const leaving = h.members.filter((m) => movingIds.includes(m));
      await client.query(
        // left_at em hora real (como joined_at); left_virtual_at na hora virtual da migração (0030).
        `UPDATE household_members SET left_at = greatest(now(), joined_at), left_virtual_at = $3
          WHERE household_id = $1 AND citizen_id = ANY($2::uuid[]) AND left_at IS NULL`,
        [h.household_id, leaving, input.virtualTime],
      );
      result.membersLeft.push(...leaving);
    }
  }
  // Quem saiu do domicílio e quem não tinha domicílio: ponto de chegada da região.
  const rest = movingIds.filter((id) => !placed.has(id));
  if (rest.length > 0) await travelTo(client, rest, await arrivalPoint(client, input.toRegion), cause, input.virtualTime, travel, result);
  return result;
}
