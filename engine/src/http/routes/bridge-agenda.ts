import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import type { GovAgenda } from '../../domain/government/agenda/service.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

const citizenid = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const stateQuery = z.object({ citizenid });
const attendBody = z.object({ citizenid, meeting_id: z.string().uuid() });

export interface AgendaRouteDeps {
  pool: Pool;
  agenda: Pick<GovAgenda, 'bridgeState' | 'attend'>;
  /** Hora virtual (`clock.peek`). */
  virtualNow: (client: PoolClient) => Promise<Date>;
  /** Persiste o relógio no fim da transação que gravou o evento (`clock.stamp`). */
  stamp?: (client: PoolClient, at: Date) => Promise<Date>;
}

/**
 * Agenda do governador na ponte (capacidade `gov_agenda`; só registrada com LW_GOV_AGENDA_ENABLED e
 * `gov_agenda` em LW_BRIDGE_CAPABILITIES). Exige o token da ponte. ADR 0018 §2.4.
 *  - GET  /v1/bridge/agenda?citizenid=  → { governor, now_virtual?, meetings, visitor }
 *    (o visitante é o NPC que espera no gabinete agora; a ponte faz o ped aparecer e sumir)
 *  - POST /v1/bridge/agenda/attend { citizenid, meeting_id } → { ok, status }
 *    (o governador chegou perto do NPC no gabinete: a reunião conta como realizada)
 */
export async function bridgeAgendaRoutes(app: FastifyInstance, opts: { token: string; deps: AgendaRouteDeps }): Promise<void> {
  requireBridgeToken(app, opts.token);
  const { deps } = opts;

  app.get('/agenda', async (request, reply) => {
    const q = stateQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_query' });
    const client = await deps.pool.connect();
    try {
      const vt = await deps.virtualNow(client);
      return await deps.agenda.bridgeState(client, q.data.citizenid, vt);
    } finally {
      client.release();
    }
  });

  app.post('/agenda/attend', async (request, reply) => {
    const b = attendBody.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    const res = await withTransaction(deps.pool, async (client) => {
      const vt = await deps.virtualNow(client);
      const out = await deps.agenda.attend(client, b.data.citizenid, b.data.meeting_id, vt, `bridge_agenda:${randomUUID()}`);
      if (out.ok && deps.stamp) await deps.stamp(client, vt);
      return out;
    });
    if (res.status === 'not_found' || res.status === 'not_governor') return reply.code(404).send({ error: res.status });
    return res;
  });
}
