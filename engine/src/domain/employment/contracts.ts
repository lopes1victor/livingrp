import type { PoolClient } from '../../db.js';
import { inTransaction, toCents, type Db } from '../ledger/db.js';
import { chargeContextFor, chargeDuePeriods, directEnqueue, type Enqueue } from './charges.js';
import { EmploymentError, endContractSchema, type Contract, type EndContractInput, type EndReason, type PayPeriod } from './types.js';

export interface NpcEmploymentState {
  id: string;
  kind: string;
  status: string;
  phone_number: string | null;
  display_name: string;
  /** Contratantes com contrato aberto (occupations com employer_citizen_id e valid_to nulo). */
  employers: string[];
  /** Ocupação autônoma vigente (ex.: "Motorista particular autônomo" do Carlos). */
  self_employed_occupation_id: string | null;
  self_employed_schedule: unknown;
  available_for_hire: boolean;
}

/**
 * Trava a linha do NPC (FOR UPDATE) e lê o estado de emprego. Toda operação de emprego
 * começa por aqui, para serializar oferta, confirmação, demissão e folha do mesmo NPC.
 */
export async function lockNpcForEmployment(client: PoolClient, npcId: string): Promise<NpcEmploymentState> {
  const { rows } = await client.query<{ id: string; kind: string; status: string; phone_number: string | null; name: string }>(
    `SELECT id, kind, status, phone_number, btrim(first_name || ' ' || last_name) AS name
       FROM citizens WHERE id = $1 FOR UPDATE`,
    [npcId],
  );
  const c = rows[0];
  if (!c || c.kind !== 'npc') throw new EmploymentError('npc_not_found', `NPC ${npcId} não existe`);
  const open = await client.query<{ id: string; employer_citizen_id: string }>(
    `SELECT id, employer_citizen_id FROM occupations
      WHERE citizen_id = $1 AND employer_citizen_id IS NOT NULL AND valid_to IS NULL
      ORDER BY valid_from, id`,
    [npcId],
  );
  const self = await client.query<{ id: string; available_for_hire: boolean; schedule: unknown }>(
    `SELECT id, available_for_hire, schedule FROM occupations
      WHERE citizen_id = $1 AND employment_type = 'self_employed' AND valid_to IS NULL
      ORDER BY valid_from DESC, id LIMIT 1`,
    [npcId],
  );
  return {
    id: c.id,
    kind: c.kind,
    status: c.status,
    phone_number: c.phone_number,
    display_name: c.name,
    employers: open.rows.map((r) => r.employer_citizen_id),
    self_employed_occupation_id: self.rows[0]?.id ?? null,
    self_employed_schedule: self.rows[0]?.schedule ?? null,
    available_for_hire: self.rows[0]?.available_for_hire ?? false,
  };
}

const CONTRACT_SELECT = `SELECT id AS occupation_id, citizen_id AS npc_citizen_id, employer_citizen_id, job_offer_id, title,
    salary_cents, pay_period, valid_from, valid_to, ended_reason
  FROM occupations`;

type ContractRow = Omit<Contract, 'wage_cents'> & { salary_cents: string };

function toContract(r: ContractRow): Contract {
  const { salary_cents, ...rest } = r;
  return { ...rest, wage_cents: toCents(salary_cents), pay_period: r.pay_period as PayPeriod };
}

export async function contractByOccupation(db: Db, occupationId: string): Promise<Contract | null> {
  const { rows } = await db.query<ContractRow>(`${CONTRACT_SELECT} WHERE id = $1 AND job_offer_id IS NOT NULL`, [occupationId]);
  return rows[0] ? toContract(rows[0]) : null;
}

/** Contrato aberto do NPC com o jogador dado (no máximo um por par) ou null. */
export async function getOpenContract(db: Db, npcId: string, employerId: string): Promise<Contract | null> {
  const { rows } = await db.query<ContractRow>(
    `${CONTRACT_SELECT} WHERE citizen_id = $1 AND employer_citizen_id = $2 AND job_offer_id IS NOT NULL AND valid_to IS NULL`,
    [npcId, employerId],
  );
  return rows[0] ? toContract(rows[0]) : null;
}

/** Todos os contratos abertos do NPC (um por contratante). */
export async function getOpenContracts(db: Db, npcId: string): Promise<Contract[]> {
  const { rows } = await db.query<ContractRow>(
    `${CONTRACT_SELECT} WHERE citizen_id = $1 AND job_offer_id IS NOT NULL AND valid_to IS NULL ORDER BY valid_from, id`,
    [npcId],
  );
  return rows.map(toContract);
}

export async function listOpenContracts(db: Db): Promise<Contract[]> {
  const { rows } = await db.query<ContractRow>(
    `${CONTRACT_SELECT} WHERE job_offer_id IS NOT NULL AND valid_to IS NULL ORDER BY id`,
  );
  return rows.map(toContract);
}

export interface EndContractResult {
  changed: boolean;
  contract: Contract;
  /** Cobranças criadas no encerramento (períodos vencidos + parcial pró-rata). */
  charged: number;
}

/**
 * Encerra o contrato (demissão pelo empregador, pedido do NPC, falta de pagamento ou
 * admin). Antes de fechar, na mesma transação e sob a trava do NPC, cobra os períodos
 * completos vencidos até a saída e o período parcial pró-rata por dia completo (regra em
 * charges.ts). Depois o NPC perde a renda DESTE contrato (a folha só cobra contrato aberto;
 * os outros contratantes seguem) e volta a available_for_hire na ocupação autônoma (criada
 * se não existir), pois abriu vaga. Idempotente: encerrar de
 * novo devolve changed = false. Ordem de travas: NPC → ocupação.
 * `enqueue`: no tick, o ctx.enqueueCommand adiado; fora dele (padrão), enfileira direto.
 */
export async function endContract(db: Db, input: EndContractInput, opts: { enqueue?: Enqueue } = {}): Promise<EndContractResult> {
  const r = endContractSchema.safeParse(input);
  if (!r.success) throw new EmploymentError('invalid_input', r.error.message);
  const req = r.data;
  return inTransaction(db, async (client) => {
    const peek = await contractByOccupation(client, req.occupation_id);
    if (!peek) throw new EmploymentError('contract_not_found', `contrato ${req.occupation_id} não existe`);
    const npc = await lockNpcForEmployment(client, peek.npc_citizen_id);
    const locked = await client.query<ContractRow>(`${CONTRACT_SELECT} WHERE id = $1 FOR UPDATE`, [req.occupation_id]);
    const current = toContract(locked.rows[0]!);
    if (current.valid_to !== null) return { changed: false, contract: current, charged: 0 };

    // valid_to > valid_from (CHECK da 0001): demissão no mesmo instante da contratação vira +1 ms.
    const end = new Date(Math.max(req.virtual_time.getTime(), current.valid_from.getTime() + 1));
    const cx = await chargeContextFor(client, current, req.caused_by, opts.enqueue ?? directEnqueue(client));
    const charged = await chargeDuePeriods(client, current, end, cx, { includePartial: true });
    await client.query(
      `UPDATE occupations SET valid_to = $2, ended_reason = $3, ended_caused_by = $4 WHERE id = $1`,
      [current.occupation_id, end, req.reason satisfies EndReason, req.caused_by],
    );
    if (npc.self_employed_occupation_id) {
      await client.query('UPDATE occupations SET available_for_hire = true WHERE id = $1', [npc.self_employed_occupation_id]);
    } else {
      await client.query(
        `INSERT INTO occupations (citizen_id, title, salary_cents, pay_period, schedule, valid_from, caused_by,
                                  employment_type, available_for_hire)
         SELECT citizen_id, 'Motorista particular autônomo', salary_cents, pay_period, schedule, $2, $3, 'self_employed', true
           FROM occupations WHERE id = $1`,
        [current.occupation_id, end, req.caused_by],
      );
    }
    const after = await contractByOccupation(client, current.occupation_id);
    return { changed: true, contract: after!, charged };
  });
}
