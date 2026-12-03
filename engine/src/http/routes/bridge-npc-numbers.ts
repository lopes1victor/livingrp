import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../db.js';
import { listNpcNumbers } from '../../domain/citizens/repository.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

/**
 * GET /v1/bridge/npc-numbers (CONTRACT §4): mapa número npwd → NPC que a ponte mantém
 * em memória (carregado no start e a cada 60 s). Exige o token da ponte.
 * Resposta: { numbers: [{ number, citizen_id, display_name }] }.
 */
export async function bridgeNpcNumbersRoutes(app: FastifyInstance, opts: { token: string; pool: Pool }): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.get('/npc-numbers', async () => ({ numbers: await listNpcNumbers(opts.pool) }));
}
