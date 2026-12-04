import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type CommandResultBody, commandResultSchema, describeZodError } from '../../bridge/contract.js';
import type { CommandOutbox } from '../../commands/outbox.js';
import { requireBridgeToken } from '../plugins/bridge-auth.js';

export interface BridgeCommandsOptions {
  token: string;
  outbox: CommandOutbox;
  /** Espera máxima aceita em ?wait= (s). Padrão 30. */
  maxWaitS?: number;
}

const pollQuery = z.object({
  after: z
    .string()
    .regex(/^\d{1,18}$/, 'inteiro não negativo')
    .default('0'),
  wait: z.coerce.number().min(0).max(60).default(25),
});

/**
 * Texto do erro Lua de um resultado `failed` `bridge_internal_error` (`data.error`, contrato §2), cortado em
 * 160 caracteres (o mesmo limite da ponte, modules/errtext.lua) e só com ASCII imprimível; null se não houver.
 */
export function bridgeErrorText(result: CommandResultBody): string | null {
  if (result.status !== 'failed' || result.detail !== 'bridge_internal_error') return null;
  const e = result.data?.['error'];
  if (typeof e !== 'string') return null;
  const clean = e.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  return clean === '' ? null : clean;
}

/** GET /v1/bridge/commands e POST /v1/bridge/commands/{id}/result — contrato §2. */
export async function bridgeCommandsRoutes(app: FastifyInstance, opts: BridgeCommandsOptions): Promise<void> {
  requireBridgeToken(app, opts.token);
  const maxWaitS = opts.maxWaitS ?? 30;

  app.get('/commands', async (request, reply) => {
    const q = pollQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_query', detail: describeZodError(q.error) });
    const waitMs = Math.min(q.data.wait, maxWaitS) * 1000;

    // Cliente desistiu (socket fechou antes da resposta): para de esperar.
    const abort = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) abort.abort();
    };
    reply.raw.once('close', onClose);
    try {
      const commands = await opts.outbox.poll(BigInt(q.data.after), waitMs, abort.signal);
      return { commands };
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.post<{ Params: { id: string } }>('/commands/:id/result', async (request, reply) => {
    const id = z.uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'invalid_id' });
    const body = commandResultSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_body', detail: describeZodError(body.error) });

    // Erro Lua na ponte: o detail é só o código; o texto (curto, saneado pela ponte) vem em data.error,
    // fica gravado no resultado e vai para o log do motor em debug (pode trazer texto de recurso de terceiro).
    const bridgeError = bridgeErrorText(body.data);
    if (bridgeError) {
      request.log.debug({ command_id: id.data, bridge_error: bridgeError }, 'ponte: erro interno ao executar comando');
    }
    const r = await opts.outbox.report(id.data, body.data);
    switch (r.outcome) {
      case 'not_found':
        return reply.code(404).send({ error: 'command_not_found' });
      case 'conflict':
        return reply.code(409).send({ error: 'result_conflict', status: r.status });
      case 'duplicate':
        return { ok: true, status: r.status, duplicate: true };
      // Falha de handler de domínio não vira 500 (a ponte reenviaria para sempre): o
      // resultado foi gravado e o erro ficou em handler_error para conciliação.
      case 'recorded':
        return { ok: true, status: r.status, duplicate: false, ...(r.handlerError ? { warning: 'handler_error' } : {}) };
      case 'reconciled':
        // Resultado real depois de um final incerto do motor (contrato §2): aceito.
        return {
          ok: true,
          status: r.status,
          duplicate: false,
          reconciled: true,
          ...(r.handlerError ? { warning: 'handler_error' } : {}),
        };
    }
  });
}
