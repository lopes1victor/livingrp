// Ofertas pendentes do agente no banco (ADR 0004 §4.6, emenda de ofertas; migração 0037).
//
// O Validator é puro: ele lê `snapshot.pending_offers` e devolve na Decision o que o motor deve
// fazer (gravar `pending_offer`, encerrar `offer_resolution`, fechar `job_action: accept_job`).
// Este módulo é o lado do motor, sempre na transação da decisão (NPC já travado FOR UPDATE):
//   - job_wage fica em job_offers (createJobOffer; o "sim" vira confirmJobOffer e o contrato em
//     occupations, com o valor DA OFERTA gravada);
//   - os demais tipos ficam em agent_offers (PendingOffer inteira em `offer`, com o `replay`).
// Só vale a oferta MAIS RECENTE do par NPC ↔ jogador, somando as duas tabelas: ao gravar uma
// nova, as pendentes do par viram 'superseded' nas duas; o snapshot carrega só a mais recente.
// Nada aqui decide: regras duras do emprego (NPC vivo, disponível, sem contrato com este
// jogador, com vaga) que falharem viram recusa R14; oferta vencida vira "já expirou".
import type { PoolClient } from '../db.js';
import type { Decision, PendingOffer } from '../domain/agent/index.js';
import { confirmJobOffer, createJobOffer } from '../domain/employment/offers.js';
import { EmploymentError, type HireDecider } from '../domain/employment/types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Texto da oferta vencida (o mesmo do Validator). */
export const OFFER_EXPIRED_TEXT = 'Essa proposta já expirou. Se quiser, me faz de novo.';

/**
 * O Validator já decidiu aceitar (`job_action: accept_job`) antes de chegar aqui; confirmJobOffer
 * ainda aplica as regras duras. O valor do contrato vem sempre da oferta gravada.
 */
const VALIDATOR_DECIDED: HireDecider = { decideHire: () => ({ outcome: 'accept' }) };

interface LatestRow {
  src: 'job' | 'agent';
  id: string;
  status: string;
  created_virtual: Date;
  expires_at_virtual: Date;
  wage_cents: string | null;
  pay_period: string | null;
  offer: PendingOffer | null;
}

/**
 * Oferta mais recente do NPC com o solicitante (no máximo uma), se ainda pendente. Uma oferta de
 * emprego que o tick lento já marcou 'expired' também volta (o "sim" responde "já expirou").
 */
export async function loadPendingOffers(client: PoolClient, npcId: string, requesterId: string): Promise<PendingOffer[]> {
  const { rows } = await client.query<LatestRow>(
    `SELECT * FROM (
       SELECT 'job' AS src, id::text AS id, status, created_virtual, expires_at_virtual, created_at,
              wage_cents::text AS wage_cents, pay_period, NULL::jsonb AS offer
         FROM job_offers WHERE npc_citizen_id = $1 AND employer_citizen_id = $2
       UNION ALL
       SELECT 'agent', id, status, created_virtual, expires_at_virtual, created_at, NULL, NULL, offer
         FROM agent_offers WHERE npc_citizen_id = $1 AND requester_citizen_id = $2
     ) o
     ORDER BY created_virtual DESC, created_at DESC
     LIMIT 1`,
    [npcId, requesterId],
  );
  const r = rows[0];
  if (!r) return [];
  if (r.src === 'agent') {
    return r.status === 'pending' && r.offer ? [{ ...r.offer, id: r.id }] : [];
  }
  if ((r.status !== 'pending' && r.status !== 'expired') || r.pay_period !== 'daily') return [];
  return [
    {
      id: r.id,
      kind: 'job_wage',
      npc_citizen_id: npcId,
      requester_citizen_id: requesterId,
      amount_cents: Number(r.wage_cents),
      unit: 'day',
      created_at: r.created_virtual.toISOString(),
      expires_at: r.expires_at_virtual.toISOString(),
    },
  ];
}

export interface OfferEffectsInput {
  decision: Decision;
  npcId: string;
  requesterId: string;
  eventId: string;
  decisionId: string;
  vt: Date;
  ttlMinutes: number;
}

/** Recusa por regra de emprego (R14), sem nenhum efeito de oferta, plano ou contrato. */
function jobRulesDecline(d: Decision): Decision {
  return {
    outcome: 'decline',
    reasons: ['R14_JOB_RULES'],
    plan: [],
    reply_facts: d.reply_facts.tone ? { tone: d.reply_facts.tone } : {},
    primary_intent: d.primary_intent,
  };
}

/**
 * Aplica os efeitos de oferta da Decision na transação do turno e devolve a decisão final (igual
 * à recebida, salvo quando uma regra dura do emprego recusa ou a oferta venceu nesse meio tempo).
 * Ordem: encerra/confirma a oferta respondida (o contrato nasce ANTES das tarefas do plano) e
 * depois grava a oferta nova. Idempotente pelo id da oferta (derivado do evento de entrada).
 */
export async function applyOfferEffects(client: PoolClient, input: OfferEffectsInput): Promise<Decision> {
  let d = input.decision;
  const { npcId, requesterId, eventId, decisionId, vt } = input;
  const causedBy = `decision:${decisionId}`;

  if (d.offer_resolution) {
    const { offer_id: offerId, answer } = d.offer_resolution;
    if (d.job_action?.kind === 'accept_job' && answer === 'yes') {
      const r = await confirmJobOffer(
        client,
        { offer_id: d.job_action.offer_id, employer_citizen_id: requesterId, caused_by: causedBy, virtual_time: vt },
        VALIDATOR_DECIDED,
      ).catch((err: unknown) => {
        if (err instanceof EmploymentError) return { outcome: 'declined' as const };
        throw err;
      });
      if (r.outcome === 'expired') {
        d = {
          outcome: 'reply_only',
          reasons: [],
          plan: [],
          reply_facts: { ...(d.reply_facts.tone ? { tone: d.reply_facts.tone } : {}), status_text: OFFER_EXPIRED_TEXT },
          primary_intent: 'CONFIRM_OFFER',
        };
      } else if (r.outcome !== 'hired') {
        d = jobRulesDecline(d);
      }
    } else if (UUID_RE.test(offerId)) {
      await client.query(
        `UPDATE job_offers SET status = 'declined', decline_reason = 'requester_declined', resolved_virtual = $2, resolved_caused_by = $3
          WHERE id = $1::uuid AND status = 'pending'`,
        [offerId, vt, causedBy],
      );
    }
    // Tipos de agent_offers (job_wage confirmado já saiu acima; recusa de job_wage também).
    if (!UUID_RE.test(offerId)) {
      await client.query(
        `UPDATE agent_offers SET status = $2, resolved_virtual = $3, resolved_caused_by = $4 WHERE id = $1 AND status = 'pending'`,
        [offerId, answer === 'yes' ? 'accepted' : 'declined', vt, causedBy],
      );
    }
  }

  const offer = d.pending_offer;
  if (!offer) return d;
  if (offer.kind === 'job_wage') {
    try {
      const { offer: job } = await createJobOffer(client, {
        idempotency_key: offer.id,
        npc_citizen_id: npcId,
        employer_citizen_id: requesterId,
        wage_cents: offer.amount_cents ?? 0,
        pay_period: 'daily',
        ttl_minutes: input.ttlMinutes,
        caused_by: `event:${eventId}`,
        virtual_time: vt,
      });
      await supersedeAgentOffers(client, npcId, requesterId, vt, causedBy);
      return { ...d, pending_offer: { ...offer, id: job.id } };
    } catch (err) {
      // Regra dura do emprego (NPC indisponível, lotado, já contratado por este jogador, valor
      // fora da regra do contrato): o NPC não põe a proposta na mesa.
      if (err instanceof EmploymentError) return jobRulesDecline(d);
      throw err;
    }
  }
  await client.query(
    `UPDATE job_offers SET status = 'superseded', resolved_virtual = $3, resolved_caused_by = $4
      WHERE npc_citizen_id = $1 AND employer_citizen_id = $2 AND status = 'pending'`,
    [npcId, requesterId, vt, causedBy],
  );
  await supersedeAgentOffers(client, npcId, requesterId, vt, causedBy);
  await client.query(
    `INSERT INTO agent_offers (id, npc_citizen_id, requester_citizen_id, kind, offer, created_virtual, expires_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    [offer.id, npcId, requesterId, offer.kind, JSON.stringify(offer), offer.created_at, offer.expires_at, `event:${eventId}`],
  );
  return d;
}

async function supersedeAgentOffers(client: PoolClient, npcId: string, requesterId: string, vt: Date, causedBy: string): Promise<void> {
  await client.query(
    `UPDATE agent_offers SET status = 'superseded', resolved_virtual = $3, resolved_caused_by = $4
      WHERE npc_citizen_id = $1 AND requester_citizen_id = $2 AND status = 'pending'`,
    [npcId, requesterId, vt, causedBy],
  );
}
