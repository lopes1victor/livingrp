import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '../../db.js';
import { PALACE } from '../../domain/government/palace.js';
import { homeSpawnHold, isSittingGovernor, listResidenceGuards } from '../../domain/government/residence.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

const citizenid = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const query = z.object({ citizenid });

/**
 * Residência oficial do governador (só registrado com LW_GOV_ENABLED e LW_GOV_RESIDENCE_ENABLED).
 * Exige o token da ponte.
 *  - GET /v1/bridge/residence?citizenid=  → { governor, home_spawn_hold, palace, guards: [{ citizen_id, slot, post, name }] }
 *
 * `governor` diz se o jogador ocupa o cargo agora (a ponte só monta residência e seguranças para ele).
 * `home_spawn_hold` é verdadeiro enquanto o prólogo posiciona o personagem (corrida de história ativa, ou a
 * história de abertura ainda vai começar): a ponte não o leva para casa nem grava a "primeira vez".
 * `palace` é a coordenada única do Palácio Estadual (a fachada de Rockford Hills; a ponte confere com a dela).
 * `guards` são os seguranças vivos e vigentes do papel `seguranca_residencia`, com o posto pelo slot. Só leitura.
 */
export async function bridgeResidenceRoutes(app: FastifyInstance, opts: { token: string; pool: Pool; prologueEnabled: boolean }): Promise<void> {
  requireBridgeToken(app, opts.token);
  app.get('/residence', async (request, reply) => {
    const q = query.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_query' });
    const governor = await isSittingGovernor(opts.pool, q.data.citizenid);
    const hold = governor ? await homeSpawnHold(opts.pool, q.data.citizenid, opts.prologueEnabled) : false;
    return {
      governor,
      home_spawn_hold: hold,
      palace: { x: PALACE.x, y: PALACE.y, z: PALACE.z, heading: PALACE.heading },
      guards: governor ? await listResidenceGuards(opts.pool) : [],
    };
  });
}
