import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ambientTalk, QUIRKS, type AmbientDeps } from '../../domain/ambient/talk.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

const coord = z.number().finite().min(-20_000).max(20_000);
const body = z.object({
  citizenid: z.string().regex(/^[A-Za-z0-9]{1,32}$/),
  coords: z.object({ x: coord, y: coord, z: coord }),
  text: z.string().max(500),
  /** Continuação: o estado que a ponte recebeu na fala anterior. */
  dialogue: z
    .object({ id: z.string().min(1).max(80), step: z.number().int().min(1).max(3), recognized: z.boolean(), quirk: z.enum(QUIRKS) })
    .optional(),
});

/** POST /v1/bridge/ambient-talk (capacidade `ambient_talk`): fala de roteiro do pedestre ambiente, sem IA. */
export async function bridgeAmbientRoutes(app: FastifyInstance, opts: { token: string; deps: AmbientDeps }): Promise<void> {
  requireBridgeToken(app, opts.token);
  app.post('/ambient-talk', async (request, reply) => {
    const b = body.safeParse(request.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_body' });
    return ambientTalk(opts.deps, b.data);
  });
}
