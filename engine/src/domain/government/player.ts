import type { PoolClient } from '../../db.js';
import type { EventHandlerRegistry, StoredEvent } from '../../events/registry.js';
import { recomputeOfficeLock } from './officeLock.js';

/**
 * Vínculo do jogador ao mandato reservado (ADR 0011 §3.5). No PRIMEIRO `player.loaded` com o
 * mandato `reserved_for = 'player'` ainda sem titular, grava o cidadão `kind = 'player'` daquele
 * citizenid como titular, com `UPDATE … WHERE holder_citizen_id IS NULL`, causa = o evento, e roda
 * recomputeOfficeLock. Idempotente: reprocessar o evento (ou outro personagem do Qbox depois) não
 * muda nada. Com `LW_GOV_PLAYER_CITIZENID`, só aquele citizenid vincula.
 *
 * Travas (§9): cidadão → mandato.
 */
export type BindOutcome =
  | { outcome: 'bound'; mandate_id: string; citizen_id: string }
  | { outcome: 'already_bound' | 'no_reserved_mandate' | 'not_allowed'; mandate_id?: string };

export async function bindPlayerGovernor(
  client: PoolClient,
  input: { citizenid: string; eventId: string; virtualTime: Date },
  opts: { playerCitizenId?: string | undefined } = {},
): Promise<BindOutcome> {
  if (opts.playerCitizenId && opts.playerCitizenId !== input.citizenid) return { outcome: 'not_allowed' };
  // Caminho rápido sem trava: nenhum mandato reservado sem titular (o caso comum depois do vínculo).
  const open = await client.query<{ id: string }>(
    `SELECT id FROM mandates WHERE reserved_for = 'player' AND holder_citizen_id IS NULL AND status IN ('active', 'pending') ORDER BY id LIMIT 1`,
  );
  if (!open.rows[0]) {
    const bound = await client.query<{ id: string }>(`SELECT id FROM mandates WHERE reserved_for = 'player' AND status <> 'ended' ORDER BY id LIMIT 1`);
    return bound.rows[0] ? { outcome: 'already_bound', mandate_id: bound.rows[0].id } : { outcome: 'no_reserved_mandate' };
  }
  // Cidadão do jogador: a linha mínima, se o registro completo ainda não existe, com o mesmo nome
  // genérico do DecisionCommitter ('Jogador'): o nome do personagem não entra no banco (privacidade).
  await client.query(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1) ON CONFLICT (qbox_citizenid) DO NOTHING`,
    [input.citizenid],
  );
  const who = await client.query<{ id: string; kind: string }>('SELECT id, kind FROM citizens WHERE qbox_citizenid = $1 FOR UPDATE', [input.citizenid]);
  const citizen = who.rows[0];
  if (!citizen || citizen.kind !== 'player') return { outcome: 'not_allowed' };
  const causedBy = `event:${input.eventId}`;
  const upd = await client.query<{ id: string }>(
    `UPDATE mandates SET holder_citizen_id = $1
      WHERE id = $2 AND holder_citizen_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM mandates o WHERE o.holder_citizen_id = $1 AND o.status = 'active')
      RETURNING id`,
    [citizen.id, open.rows[0].id],
  );
  if (!upd.rows[0]) return { outcome: 'already_bound', mandate_id: open.rows[0].id };
  await client.query(
    `INSERT INTO mandate_events (mandate_id, kind, detail, caused_by, virtual_time) VALUES ($1, 'holder_bound', $2::jsonb, $3, $4)`,
    [upd.rows[0].id, JSON.stringify({ holder_citizen_id: citizen.id }), causedBy, input.virtualTime],
  );
  await recomputeOfficeLock(client, citizen.id);
  return { outcome: 'bound', mandate_id: upd.rows[0].id, citizen_id: citizen.id };
}

/**
 * Handler do `player.loaded` (só com LW_GOV_ENABLED). Recalcula estado: roda também no replay. Quem
 * registra é registerReplayableHandlers (events/replay-check.ts), no runtime e no `npm run replay`.
 */
export function registerGovernmentEvents(registry: EventHandlerRegistry, opts: { playerCitizenId?: string | undefined } = {}): void {
  registry.on(
    'player.loaded',
    'government.bind_player',
    async (event: StoredEvent<'player.loaded'>, ctx) => {
      const vt = event.virtual_time ?? (await ctx.client.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
      const r = await bindPlayerGovernor(ctx.client, { citizenid: event.payload.citizenid, eventId: event.id, virtualTime: vt }, opts);
      if (r.outcome === 'bound') ctx.log.info({ mandate_id: r.mandate_id, caused_by: ctx.causedBy }, 'governo: jogador vinculado ao mandato de governador');
    },
    { replay: true },
  );
}
