import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '../../db.js';
import { isSittingGovernor, listResidenceGuards } from '../../domain/government/residence.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

const citizenid = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const query = z.object({ citizenid });

/**
 * Residência oficial do governador (só registrado com LW_GOV_ENABLED e LW_GOV_RESIDENCE_ENABLED).
 * Exige o token da ponte.
 *  - GET /v1/bridge/residence?citizenid=  → { governor, guards: [{ citizen_id, slot, post, name }] }
 *
 * `governor` diz se o jogador ocupa o cargo agora (a ponte só monta residência e seguranças para ele).
 * `guards` são os seguranças vivos do papel `seguranca_residencia`, com o posto pelo slot. Só leitura.
 */
export async function bridgeResidenceRoutes(app: FastifyInstance, opts: { token: string; pool: Pool }): Promise<void> {
  requireBridgeToken(app, opts.token);
  app.get('/residence', async (request, reply) => {
    const q = query.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_query' });
    const governor = await isSittingGovernor(opts.pool, q.data.citizenid);
    return { governor, guards: governor ? await listResidenceGuards(opts.pool) : [] };
  });
}
