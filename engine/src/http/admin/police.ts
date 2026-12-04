import { z } from 'zod';
import { coordsSchema } from '../../bridge/contract.js';
import { withTransaction } from '../../db.js';
import { orderStop } from '../../domain/police/patrol.js';
import { worldVirtualTime } from '../../domain/population/ledger.js';
import { operatorSchema, recordAction, type AdminExtension } from '../routes/admin.js';

/**
 * Gatilho admin da abordagem policial (polícia física, Leva 1). Plugado pelo gancho `extensions`
 * (herda o token, o freio por IP e o escopo /v1/admin).
 *
 *   POST /police/stops   { request_id, operator, note, target: { citizen_id | citizenid | coords },
 *                          player_citizenid? }
 *
 * Escolhe a viatura viva mais perto do alvo (só as que patrulham perto de `player_citizenid`, se
 * vier) e grava a ordem; o tick da patrulha manda o npc.stop_target. Idempotente pela chave
 * admin:<request_id>. A auditoria (admin_actions 'police.stop') vai na MESMA transação; a resposta
 * e a auditoria não repetem o citizenid do jogador alvo.
 */

const target = z.union([
  z.strictObject({ citizen_id: z.uuid() }),
  z.strictObject({ citizenid: z.string().regex(/^[A-Za-z0-9]{1,32}$/, 'citizenid: 1-32 de [A-Za-z0-9]') }),
  z.strictObject({ coords: coordsSchema }),
]);

const stopBody = z.strictObject({
  request_id: z.uuid(),
  operator: operatorSchema,
  note: z.string().trim().min(1).max(500),
  target,
  player_citizenid: z.string().regex(/^[A-Za-z0-9]{1,32}$/).optional(),
});

export const policeAdmin: AdminExtension = async (app, { pool }) => {
  app.post('/police/stops', async (request, reply) => {
    const b = stopBody.safeParse(request.body);
    if (!b.success) {
      return reply.code(400).send({
        error: 'invalid_input',
        message: b.error.issues.map((i) => `${i.path.join('.') || 'corpo'}: ${i.message}`).join('; '),
      });
    }
    const body = b.data;
    const causedBy = `admin:${body.operator}`;
    const out = await withTransaction(pool, async (client) => {
      const at = await worldVirtualTime(client);
      const r = await orderStop(client, {
        requestKey: `admin:${body.request_id}`,
        target: body.target,
        ...(body.player_citizenid ? { playerCitizenid: body.player_citizenid } : {}),
        causedBy,
        at,
      });
      if ('stop_id' in r) {
        await recordAction(client, {
          action: 'police.stop',
          operator: body.operator,
          targetId: r.stop_id,
          note: body.note,
          changed: r.created,
          detail: { request_id: body.request_id, unit_id: r.unit_id, officer_citizen_id: r.officer_citizen_id, target_kind: r.target_kind },
        });
      }
      return r;
    });
    request.log.info({ audit: true, action: 'police.stop', caused_by: causedBy, ...out }, 'admin: ação executada');
    if ('refused' in out) {
      return out.refused === 'no_patrol_unit'
        ? reply.code(409).send({ error: 'no_patrol_unit', message: 'nenhuma viatura em patrulha livre para abordar' })
        : reply.code(404).send({ error: 'target_not_found', message: 'alvo não existe ou não está vivo' });
    }
    return { changed: out.created, ...out, caused_by: causedBy };
  });
};
