import type { z } from 'zod';
import type { PoolClient } from '../../db.js';
import { inTransaction, toCents, type Db } from '../ledger/db.js';
import { contractByOccupation, lockNpcForEmployment } from './contracts.js';
import {
  confirmJobOfferSchema,
  createJobOfferSchema,
  EmploymentError,
  type ConfirmJobOfferInput,
  type Contract,
  type CreateJobOfferInput,
  type HireDecider,
  type HireSnapshot,
  type JobOffer,
} from './types.js';

/**
 * Contratantes simultâneos por NPC. Um NPC autônomo pode atender vários jogadores (um contrato
 * por par; "um deslocamento por vez" evita conflito físico). Ao lotar, available_for_hire vira
 * false; ao sair um, volta a true.
 */
export const MAX_OPEN_CONTRACTS = 3;

const OFFER_COLUMNS = `id, idempotency_key, npc_citizen_id, employer_citizen_id, role, wage_cents, pay_period, status,
  created_virtual, expires_at_virtual, caused_by, resolved_virtual, resolved_caused_by, decline_reason, occupation_id`;

type OfferRow = Omit<JobOffer, 'wage_cents'> & { wage_cents: string };

function toOffer(row: OfferRow): JobOffer {
  return { ...row, wage_cents: toCents(row.wage_cents) };
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new EmploymentError('invalid_input', r.error.message);
  return r.data;
}

export async function getJobOffer(db: Db, id: string): Promise<JobOffer | null> {
  const { rows } = await db.query<OfferRow>(`SELECT ${OFFER_COLUMNS} FROM job_offers WHERE id = $1`, [id]);
  return rows[0] ? toOffer(rows[0]) : null;
}

export interface CreateJobOfferResult {
  offer: JobOffer;
  /** false quando a idempotency_key já existia com o mesmo conteúdo. */
  created: boolean;
}

/**
 * Registra a oferta pendente que o NPC propôs ("Fechado em R$ X por dia?"). Chamado pelo
 * DecisionCommitter (C3) na transação da decisão. Idempotente por idempotency_key (mesmo
 * conteúdo → a mesma oferta; conteúdo diferente → 'offer_conflict'). Uma oferta pendente
 * anterior do mesmo par NPC ↔ empregador vira 'superseded'.
 *
 * Regras: NPC vivo, disponível para contratação (ocupação autônoma com available_for_hire)
 * sem contrato aberto com ESTE contratante e com vaga (MAX_OPEN_CONTRACTS); empregador é jogador. Trava a linha do NPC (ordem: NPC → oferta).
 */
export async function createJobOffer(db: Db, input: CreateJobOfferInput): Promise<CreateJobOfferResult> {
  const req = parse(createJobOfferSchema, input);
  return inTransaction(db, async (client) => {
    const same = (o: JobOffer): CreateJobOfferResult => {
      const diff =
        o.npc_citizen_id !== req.npc_citizen_id ||
        o.employer_citizen_id !== req.employer_citizen_id ||
        o.wage_cents !== req.wage_cents ||
        o.pay_period !== req.pay_period ||
        o.role !== req.role;
      if (diff) throw new EmploymentError('offer_conflict', `oferta '${req.idempotency_key}' já existe com outro conteúdo`);
      return { offer: o, created: false };
    };
    const byKey = async () => {
      const { rows } = await client.query<OfferRow>(`SELECT ${OFFER_COLUMNS} FROM job_offers WHERE idempotency_key = $1`, [
        req.idempotency_key,
      ]);
      return rows[0] ? toOffer(rows[0]) : null;
    };
    const existing = await byKey();
    if (existing) return same(existing);

    const npc = await lockNpcForEmployment(client, req.npc_citizen_id);
    await assertEmployer(client, req.employer_citizen_id);
    if (npc.status !== 'alive') throw new EmploymentError('npc_not_alive', `NPC ${npc.id} não está vivo`);
    if (npc.employers.includes(req.employer_citizen_id)) {
      throw new EmploymentError('npc_already_employed', `NPC ${npc.id} já tem contrato com ${req.employer_citizen_id}`);
    }
    if (npc.employers.length >= MAX_OPEN_CONTRACTS) {
      throw new EmploymentError('npc_at_capacity', `NPC ${npc.id} já tem ${npc.employers.length} contratantes`);
    }
    if (!npc.available_for_hire) throw new EmploymentError('npc_not_available', `NPC ${npc.id} não está disponível para contratação`);

    await client.query(
      `UPDATE job_offers SET status = 'superseded', resolved_virtual = $3, resolved_caused_by = $4
        WHERE npc_citizen_id = $1 AND employer_citizen_id = $2 AND status = 'pending'`,
      [req.npc_citizen_id, req.employer_citizen_id, req.virtual_time, req.caused_by],
    );
    const expires = new Date(req.virtual_time.getTime() + req.ttl_minutes * 60_000);
    const inserted = await client.query<OfferRow>(
      `INSERT INTO job_offers (idempotency_key, npc_citizen_id, employer_citizen_id, role, wage_cents, pay_period,
                               created_virtual, expires_at_virtual, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${OFFER_COLUMNS}`,
      [
        req.idempotency_key,
        req.npc_citizen_id,
        req.employer_citizen_id,
        req.role,
        req.wage_cents,
        req.pay_period,
        req.virtual_time,
        expires,
        req.caused_by,
      ],
    );
    if (inserted.rows[0]) return { offer: toOffer(inserted.rows[0]), created: true };
    const raced = await byKey();
    if (!raced) throw new Error(`job_offers: conflito na chave '${req.idempotency_key}' sem oferta visível`);
    return same(raced);
  });
}

async function assertEmployer(client: PoolClient, employerId: string): Promise<{ kind: string }> {
  const { rows } = await client.query<{ kind: string }>('SELECT kind FROM citizens WHERE id = $1', [employerId]);
  if (rows[0]?.kind !== 'player') throw new EmploymentError('employer_not_player', `empregador ${employerId} não é jogador`);
  return rows[0];
}

export type ConfirmJobOfferResult =
  | { outcome: 'hired'; contract: Contract; created: boolean; offer: JobOffer }
  | { outcome: 'declined'; reason: string; offer: JobOffer }
  | { outcome: 'expired' | 'superseded'; offer: JobOffer };

/**
 * Segundo turno: o jogador confirma a oferta pendente. Consome a oferta numa transação:
 * - oferta já aceita → devolve o mesmo contrato (created = false): confirmar 2x é seguro;
 * - vencida (hora virtual ≥ expiração) → 'expired'; substituída/recusada → sem contrato;
 * - o decisor (Validator do #17) e as regras duras (NPC vivo, disponível, sem contrato)
 *   decidem; recusa grava o motivo na oferta;
 * - aceite cria o contrato em occupations com o valor e a unidade DA OFERTA e copia a agenda
 *   de trabalho da ocupação autônoma; o NPC só sai de available_for_hire ao lotar
 *   (MAX_OPEN_CONTRACTS contratantes).
 * Ordem de travas: NPC → oferta (igual a createJobOffer).
 */
export async function confirmJobOffer(
  db: Db,
  input: ConfirmJobOfferInput,
  decider: HireDecider,
): Promise<ConfirmJobOfferResult> {
  const req = parse(confirmJobOfferSchema, input);
  return inTransaction(db, async (client) => {
    const peek = await getJobOffer(client, req.offer_id);
    if (!peek) throw new EmploymentError('offer_not_found', `oferta ${req.offer_id} não existe`);
    if (peek.employer_citizen_id !== req.employer_citizen_id) {
      throw new EmploymentError('not_offer_employer', `oferta ${peek.id} não é de ${req.employer_citizen_id}`);
    }
    const npc = await lockNpcForEmployment(client, peek.npc_citizen_id);
    const locked = await client.query<OfferRow>(`SELECT ${OFFER_COLUMNS} FROM job_offers WHERE id = $1 FOR UPDATE`, [peek.id]);
    const offer = toOffer(locked.rows[0]!);

    if (offer.status === 'accepted') {
      const contract = await contractByOccupation(client, offer.occupation_id!);
      return { outcome: 'hired', contract: contract!, created: false, offer };
    }
    if (offer.status === 'declined') return { outcome: 'declined', reason: offer.decline_reason ?? 'declined', offer };
    if (offer.status === 'expired' || offer.status === 'superseded') return { outcome: offer.status, offer };

    const resolve = async (status: 'expired' | 'declined', reason: string | null) => {
      const { rows } = await client.query<OfferRow>(
        `UPDATE job_offers SET status = $2, resolved_virtual = $3, resolved_caused_by = $4, decline_reason = $5
          WHERE id = $1 RETURNING ${OFFER_COLUMNS}`,
        [offer.id, status, req.virtual_time, req.caused_by, reason],
      );
      return toOffer(rows[0]!);
    };

    if (req.virtual_time.getTime() >= offer.expires_at_virtual.getTime()) {
      return { outcome: 'expired', offer: await resolve('expired', null) };
    }

    const employer = await assertEmployer(client, offer.employer_citizen_id);
    const snapshot: HireSnapshot = {
      now: req.virtual_time,
      offer: {
        id: offer.id,
        role: offer.role,
        wage_cents: offer.wage_cents,
        pay_period: offer.pay_period,
        expires_at_virtual: offer.expires_at_virtual,
      },
      npc: {
        citizen_id: npc.id,
        status: npc.status,
        available_for_hire: npc.available_for_hire,
        employers: npc.employers,
      },
      employer: { citizen_id: offer.employer_citizen_id, kind: employer.kind },
    };
    // Regras duras valem qualquer que seja o decisor.
    const hard =
      npc.status !== 'alive'
        ? 'npc_not_alive'
        : npc.employers.includes(offer.employer_citizen_id)
          ? 'npc_already_employed'
          : npc.employers.length >= MAX_OPEN_CONTRACTS
            ? 'npc_at_capacity'
          : !npc.available_for_hire
            ? 'npc_not_available'
            : null;
    const verdict = hard ? { outcome: 'decline' as const, reason: hard } : await decider.decideHire(snapshot);
    if (verdict.outcome === 'decline') {
      return { outcome: 'declined', reason: verdict.reason, offer: await resolve('declined', verdict.reason) };
    }

    const occ = await client.query<{ id: string }>(
      `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, pay_period, schedule, valid_from,
                                caused_by, employment_type, available_for_hire, job_offer_id)
       VALUES ($1, $2, 'Motorista particular', $3, $4, $5::jsonb, $6, $7, 'employee', false, $8)
       RETURNING id`,
      [
        npc.id,
        offer.employer_citizen_id,
        offer.wage_cents,
        offer.pay_period,
        JSON.stringify(npc.self_employed_schedule ?? {}),
        req.virtual_time,
        req.caused_by,
        offer.id,
      ],
    );
    const occupationId = occ.rows[0]!.id;
    // Lotou (MAX_OPEN_CONTRACTS contratantes): deixa de aceitar novos até alguém sair.
    if (npc.self_employed_occupation_id && npc.employers.length + 1 >= MAX_OPEN_CONTRACTS) {
      await client.query('UPDATE occupations SET available_for_hire = false WHERE id = $1', [npc.self_employed_occupation_id]);
    }
    const accepted = await client.query<OfferRow>(
      `UPDATE job_offers SET status = 'accepted', resolved_virtual = $2, resolved_caused_by = $3, occupation_id = $4
        WHERE id = $1 RETURNING ${OFFER_COLUMNS}`,
      [offer.id, req.virtual_time, req.caused_by, occupationId],
    );
    const contract = await contractByOccupation(client, occupationId);
    return { outcome: 'hired', contract: contract!, created: true, offer: toOffer(accepted.rows[0]!) };
  });
}

/** Marca como 'expired' as ofertas pendentes vencidas (tick lento). Devolve quantas. */
export async function expireJobOffers(db: Db, at: Date, causedBy: string): Promise<number> {
  const r = await db.query(
    `UPDATE job_offers SET status = 'expired', resolved_virtual = $1, resolved_caused_by = $2
      WHERE status = 'pending' AND expires_at_virtual <= $1`,
    [at, causedBy],
  );
  return r.rowCount ?? 0;
}
