import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { approvalOfRegion, recognize, type RecognitionDeps } from '../../domain/government/recognition.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

const coord = z.number().finite().min(-20_000).max(20_000);
const citizenid = z.string().regex(/^[A-Za-z0-9]{1,32}$/);

const approvalQuery = z.object({ x: z.coerce.number().pipe(coord), y: z.coerce.number().pipe(coord) });
const recognitionBody = z.object({ citizenid, coords: z.object({ x: coord, y: coord, z: coord }) });

/**
 * Reconhecimento do governador na rua (capacidade `recognition`; só registrado com
 * LW_STREET_RECOGNITION_ENABLED e `recognition` em LW_BRIDGE_CAPABILITIES). Exige o token da ponte.
 *  - GET  /v1/bridge/approval?x=&y=  → { region, approval, week } (consulta leve da pesquisa da região)
 *  - POST /v1/bridge/recognition { citizenid, coords } → { react: false, reason, ... } | { react: true, kind, line, ... }
 */
export async function bridgeRecognitionRoutes(app: FastifyInstance, opts: { token: string; deps: RecognitionDeps }): Promise<void> {
  requireBridgeToken(app, opts.token);

  app.get('/approval', async (request, reply) => {
    const q = approvalQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_query' });
    const region = opts.deps.regionOf(q.data);
    const { approval, week } = await approvalOfRegion(opts.deps.pool, region);
    return { region, approval, week };
  });

  app.post('/recognition', async (request, reply) => {
    const b = recognitionBody.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    return recognize(opts.deps, b.data);
  });
}
