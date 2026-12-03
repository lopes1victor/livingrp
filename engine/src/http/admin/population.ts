import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { withTransaction } from '../../db.js';
import { demoteInTx } from '../../domain/population/demotion.js';
import {
  AGE_BANDS,
  cellIsValid,
  ensureCell,
  INCOME_BANDS,
  moveCell,
  openEvent,
  REGIONS,
  SEXES,
  WORK_STATUSES,
  worldVirtualTime,
} from '../../domain/population/ledger.js';
import { operatorSchema, recordAction, type AdminExtension } from '../routes/admin.js';

/**
 * API admin da população (ADR 0006 §10), plugada no painel pelo gancho `extensions` (herda o
 * token, o freio por IP e o escopo /v1/admin).
 *
 *   GET  /population/summary?region=   totais por região, células, individualizados, agregados,
 *                                      última reconciliação, pedidos de promoção e alertas abertos.
 *                                      Só números: nenhum dado pessoal.
 *   POST /population/adjustments       evento 'adjustment' (admin:<operador> + motivo = nota) com
 *                                      movimentos em CÉLULAS; chave adjust:admin:<request_id>.
 *   POST /population/demotions         rebaixa um domicílio (ou um cidadão sem domicílio) com a
 *                                      chave demote:<alvo>:admin:<request_id>, respeitando as
 *                                      proteções do §8 (409 com os motivos).
 *
 * As duas escritas gravam admin_actions na MESMA transação (inclusive a repetição, changed=false).
 * Respostas trazem ids de NPC e números; jogador num domicílio aparece só como motivo de bloqueio,
 * sem id nem nome (privacidade do painel, ../admin/privacy.ts).
 */

const note = z.string().trim().min(1).max(500);

const summaryQuery = z.strictObject({ region: z.enum(REGIONS).optional() });

const adjustmentBody = z.strictObject({
  request_id: z.uuid(),
  operator: operatorSchema,
  note,
  moves: z
    .array(
      z.strictObject({
        region: z.enum(REGIONS),
        age_band: z.enum(AGE_BANDS),
        sex: z.enum(SEXES),
        income_band: z.enum(INCOME_BANDS),
        work_status: z.enum(WORK_STATUSES),
        delta: z.number().int().min(-10_000).max(10_000).refine((d) => d !== 0, 'delta ≠ 0'),
      }),
    )
    .min(1)
    .max(50),
});

const demotionBody = z
  .strictObject({
    request_id: z.uuid(),
    household_id: z.uuid().optional(),
    citizen_id: z.uuid().optional(),
    operator: operatorSchema,
    note,
  })
  .refine((b) => (b.household_id === undefined) !== (b.citizen_id === undefined), 'informe household_id OU citizen_id');

function bad(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({
    error: 'invalid_input',
    message: error.issues.map((i) => `${i.path.join('.') || 'corpo'}: ${i.message}`).join('; '),
  });
}

export const populationAdmin: AdminExtension = async (app, { pool }) => {
  app.get('/population/summary', async (request, reply) => {
    const q = summaryQuery.safeParse(request.query);
    if (!q.success) return bad(reply, q.error);
    const region = q.data.region ?? null;
    const regions = await pool.query<{ region: string; total: string; cohorts: string; individuals: string; aggregated: string }>(
      `SELECT r.code AS region,
              coalesce((SELECT sum(delta) FROM demographic_moves m WHERE m.region_code = r.code), 0) AS total,
              coalesce((SELECT sum(size) FROM population_cohorts c WHERE c.region_code = r.code), 0) AS cohorts,
              (SELECT count(*) FROM citizens x WHERE x.kind = 'npc' AND x.population_tier = 'individual'
                  AND x.status IN ('alive', 'missing') AND x.region = r.code) AS individuals,
              (SELECT count(*) FROM citizens x WHERE x.kind = 'npc' AND x.population_tier = 'aggregated'
                  AND x.status IN ('alive', 'missing') AND x.region = r.code) AS aggregated
         FROM regions r WHERE $1::text IS NULL OR r.code = $1 ORDER BY r.code`,
      [region],
    );
    const last = await pool.query(
      `SELECT id, requested_by, status, ok, created_at, finished_at FROM population_reconciliations
        WHERE status <> 'pending' ORDER BY id DESC LIMIT 1`,
    );
    const reqs = await pool.query<{ status: string; n: string }>(
      `SELECT status, count(*) AS n FROM promotion_requests
        WHERE status IN ('open', 'deferred') AND ($1::text IS NULL OR region_code = $1) GROUP BY status`,
      [region],
    );
    const alerts = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM system_alerts WHERE kind LIKE 'population.%' AND acknowledged_at IS NULL`,
    );
    const byStatus = Object.fromEntries(reqs.rows.map((r) => [r.status, Number(r.n)]));
    return {
      regions: regions.rows.map((r) => {
        const total = Number(r.total);
        const individuals = Number(r.individuals);
        return {
          region: r.region,
          total,
          cohorts: Number(r.cohorts),
          individuals,
          aggregated: Number(r.aggregated),
          individual_ratio: total > 0 ? individuals / total : 0,
        };
      }),
      last_reconciliation: last.rows[0] ? { ...last.rows[0], id: Number(last.rows[0].id) } : null,
      promotion_requests: { open: byStatus.open ?? 0, deferred: byStatus.deferred ?? 0 },
      open_alerts: Number(alerts.rows[0]!.n),
    };
  });

  app.post('/population/adjustments', async (request, reply) => {
    const b = adjustmentBody.safeParse(request.body);
    if (!b.success) return bad(reply, b.error);
    const body = b.data;
    for (const m of body.moves) {
      if (!cellIsValid(m)) return reply.code(400).send({ error: 'invalid_input', message: `célula incoerente: ${JSON.stringify(m)}` });
    }
    // Região da lista do motor que ainda não existe no mundo (paleto_bay antes do seed do governo).
    const known = new Set((await pool.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code));
    const missing = [...new Set(body.moves.map((m) => m.region))].filter((r) => !known.has(r));
    if (missing.length > 0) return reply.code(400).send({ error: 'invalid_input', message: `região inexistente: ${missing.join(', ')}` });
    const causedBy = `admin:${body.operator}`;
    const key = `adjust:admin:${body.request_id}`;
    const result = await withTransaction(pool, async (client) => {
      const vt = await worldVirtualTime(client);
      const ev = await openEvent(client, { idempotency_key: key, type: 'adjustment', caused_by: causedBy, reason: body.note, virtual_time: vt });
      const detail = { request_id: body.request_id, key, event_id: ev, moves: body.moves };
      if (!ev) {
        await recordAction(client, { action: 'population.adjustment', operator: body.operator, targetId: null, note: body.note, changed: false, detail });
        return { status: 200, body: { changed: false, key, caused_by: causedBy } };
      }
      for (const m of body.moves) {
        const cellId = await ensureCell(client, { region_code: m.region, age_band: m.age_band, sex: m.sex, income_band: m.income_band, work_status: m.work_status });
        const size = (await client.query<{ size: number }>('SELECT size FROM population_cohorts WHERE id = $1 FOR UPDATE', [cellId])).rows[0]!.size;
        if (size + m.delta < 0) {
          throw Object.assign(new Error(`a célula tem ${size}; delta ${m.delta} deixaria negativo`), { statusCode: 409, code: 'negative_cell' });
        }
        await moveCell(client, ev, cellId, m.delta);
      }
      await recordAction(client, { action: 'population.adjustment', operator: body.operator, targetId: null, note: body.note, changed: true, detail });
      return { status: 200, body: { changed: true, key, event_id: ev, caused_by: causedBy } };
    });
    request.log.info({ audit: true, action: 'population.adjustment', caused_by: causedBy, key, changed: result.body.changed }, 'admin: ação executada');
    return reply.code(result.status).send(result.body);
  });

  app.post('/population/demotions', async (request, reply) => {
    const b = demotionBody.safeParse(request.body);
    if (!b.success) return bad(reply, b.error);
    const body = b.data;
    const causedBy = `admin:${body.operator}`;
    const out = await withTransaction(pool, async (client) => {
      const vt = await worldVirtualTime(client);
      const r = await demoteInTx(client, {
        ...(body.household_id ? { householdId: body.household_id } : { citizenId: body.citizen_id! }),
        source: `admin:${body.request_id}`,
        causedBy,
        reason: body.note,
        virtualTime: vt,
      });
      if (r.outcome !== 'not_found') {
        await recordAction(client, {
          action: 'population.demotion',
          operator: body.operator,
          targetId: body.household_id ?? body.citizen_id!,
          note: body.note,
          changed: r.outcome === 'demoted',
          detail: { request_id: body.request_id, ...r },
        });
      }
      return r;
    });
    request.log.info({ audit: true, action: 'population.demotion', caused_by: causedBy, outcome: out.outcome, key: out.key }, 'admin: ação executada');
    switch (out.outcome) {
      case 'demoted':
        return { changed: true, ...out, caused_by: causedBy };
      case 'already':
        return { changed: false, ...out, caused_by: causedBy };
      case 'locked':
        return reply.code(409).send({ error: 'demotion_locked', message: 'proteção do §8 impede o rebaixamento', ...out });
      case 'nothing':
        return reply.code(409).send({ error: 'nothing_to_demote', message: 'ninguém individual vivo no alvo', ...out });
      case 'not_found':
        return reply.code(404).send({ error: 'not_found', message: 'domicílio ou cidadão não existe' });
    }
  });
};
