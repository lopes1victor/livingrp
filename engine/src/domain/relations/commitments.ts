// Compromissos tipados (ADR 0010 §6). Nascem de uma promessa CONFIRMADA com objeto conferido
// (R-REL-02), na mesma transação do turno; são verificados depois do COMMIT de quem produziu o
// evento (consumidor) ou pelo prazo, e o desfecho mexe no par credor → devedor e no carma do
// devedor. A verificação nunca usa IA nem o texto da conversa.
//
// Ordem de travas (§8.3): cidadão credor → par credor → devedor → compromisso. Toda resolução
// trava o credor antes, então duas resoluções do mesmo compromisso se serializam ali.
import type { PoolClient } from '../../db.js';
import type { DeadlineCode, SocialObject } from '../agent/index.js';
import { writeMemory } from '../memory/index.js';
import type { RelConfig } from './config.js';
import { commitmentDelta } from './math.js';
import { ensureRulesVersion, lockCitizens, writeEntry, writeKarma } from './repository.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Objetos que viram compromisso (§6.2). `meet` fica para quando houver o verificador de posição. */
export const COMMITMENT_KINDS = new Set<SocialObject['kind']>(['pay', 'deliver_task', 'vote', 'amend', 'appoint']);

/** Carma do devedor no desfecho (§6.4). */
export const COMMITMENT_KARMA = { kept: 2, broken: -4, cancelled: 0 } as const;
export type CommitmentOutcome = keyof typeof COMMITMENT_KARMA;

const WEEKDAY: Partial<Record<DeadlineCode, number>> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

/**
 * Prazo em hora virtual: fim do dia (UTC do mundo) do dia citado. "até sexta" numa sexta é hoje;
 * "até o fim da semana" é o domingo.
 */
export function deadlineOf(code: DeadlineCode, at: Date): Date {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  let add = 0;
  if (code === 'tomorrow') add = 1;
  else if (code === 'end_of_week') add = (7 - day.getUTCDay()) % 7;
  else if (code !== 'today') add = (WEEKDAY[code]! - day.getUTCDay() + 7) % 7;
  return new Date(day.getTime() + add * DAY_MS + DAY_MS - 1);
}

const brl = (cents: number) => `R$ ${Math.floor(cents / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${String(cents % 100).padStart(2, '0')}`;

function promiseText(label: string, o: SocialObject): string {
  switch (o.kind) {
    case 'pay':
      return `${label} prometeu me pagar ${brl(o.amount_cents)}.`;
    case 'deliver_task':
      return `${label} prometeu terminar uma tarefa.`;
    case 'vote':
      return `${label} prometeu votar no projeto ${o.bill_ref}.`;
    case 'amend':
      return `${label} prometeu apresentar uma emenda ao projeto ${o.bill_ref}.`;
    case 'appoint':
      return `${label} prometeu uma nomeação.`;
    default:
      return `${label} me prometeu uma coisa.`;
  }
}

export interface CreateCommitmentInput {
  creditor: string;
  debtor: string;
  object: SocialObject;
  idempotencyKey: string;
  causedBy: string;
  at: Date;
  /** Como o credor chama o devedor (memória por template). */
  debtorLabel: string;
  /** Evento da conversa (fonte da memória). */
  eventId: string;
  /** Prazo explícito (o lobby do ADR 0011: fim da votação, ou fechamento + prazo padrão). */
  deadline?: Date;
  /** Objeto gravado, quando a regra acrescenta campos verificáveis (cargo, nomeado, contrapartida). */
  stored?: Record<string, unknown>;
}

/**
 * Grava o compromisso aberto e a memória `commitment` do credor (se for NPC). Idempotente pela
 * chave. Devolve o id, ou null quando o objeto não vira compromisso.
 */
export async function createCommitment(client: PoolClient, cfg: RelConfig, input: CreateCommitmentInput): Promise<string | null> {
  const o = input.object;
  if (!COMMITMENT_KINDS.has(o.kind)) return null;
  const deadline =
    input.deadline ??
    (o.kind === 'pay' && o.deadline ? deadlineOf(o.deadline, input.at) : new Date(input.at.getTime() + cfg.commitmentDefaultDeadlineH * HOUR_MS));
  const stored = input.stored ?? (o.kind === 'pay' ? { kind: 'pay', amount_cents: o.amount_cents, to_ref: `citizen:${input.creditor}` } : o);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO commitments (idempotency_key, creditor_ref, debtor_ref, object, deadline_virtual, caused_by, created_virtual)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key RETURNING id`,
    [input.idempotencyKey, `citizen:${input.creditor}`, `citizen:${input.debtor}`, JSON.stringify(stored), deadline, input.causedBy, input.at],
  );
  const id = rows[0]!.id;
  if (await isNpc(client, input.creditor)) {
    await writeMemory(client, {
      citizen_id: input.creditor,
      kind: 'commitment',
      content: promiseText(input.debtorLabel, o),
      source: `conversation:${input.eventId}`,
      importance: 7,
      subject_ref: `citizen:${input.debtor}`,
      predicate: 'commitment',
      caused_by: input.causedBy,
      virtual_time: input.at.toISOString(),
    });
  }
  return id;
}

async function isNpc(client: PoolClient, id: string): Promise<boolean> {
  const { rows } = await client.query<{ ok: boolean }>(
    `SELECT kind = 'npc' AND status = 'alive' AS ok FROM citizens WHERE id = $1`,
    [id],
  );
  return rows[0]?.ok ?? false;
}

const uuidOf = (ref: string) => ref.slice('citizen:'.length);

export interface ResolveInput {
  commitmentId: string;
  outcome: CommitmentOutcome;
  /** Causa do evento verificador (`ledger:<tx>`, `task:<id>:failed`, `deadline:<id>`, `vote:<id>`). */
  verifiedBy: string;
  at: Date;
  /** Chave do efeito no par. Padrão `commitment:<id>:<desfecho>`; o `pay` usa a do lançamento (§4.4). */
  effectKey?: (creditor: string, debtor: string) => string;
}

/**
 * Resolve um compromisso aberto: par credor → devedor (§6.4), commitment_events, status, carma
 * do devedor e as memórias do credor (arquiva a `commitment`, grava a episódica do desfecho).
 * Idempotente: um compromisso já resolvido não muda (UNIQUE em commitment_events).
 */
export async function resolveCommitment(client: PoolClient, cfg: RelConfig, input: ResolveInput): Promise<boolean> {
  const head = await client.query<{ creditor_ref: string; debtor_ref: string; status: string; caused_by: string }>(
    'SELECT creditor_ref, debtor_ref, status, caused_by FROM commitments WHERE id = $1',
    [input.commitmentId],
  );
  const c = head.rows[0];
  if (!c || c.status !== 'open') return false;
  const creditor = uuidOf(c.creditor_ref);
  const debtor = uuidOf(c.debtor_ref);
  const rulesVersion = await ensureRulesVersion(client, cfg.rules);
  // 1) cidadão credor (serializa as resoluções do mesmo compromisso), 2) par, 3) compromisso.
  await lockCitizens(client, [creditor]);
  const again = await client.query<{ status: string }>('SELECT status FROM commitments WHERE id = $1', [input.commitmentId]);
  if (again.rows[0]?.status !== 'open') return false;
  const cause = `commitment:${input.commitmentId}`;
  const creditorIsNpc = await isNpc(client, creditor);
  if (creditorIsNpc && input.outcome !== 'cancelled' && cfg.enabled) {
    const outcome = input.outcome;
    await writeEntry(client, cfg, {
      rulesVersion,
      subject: creditor,
      object: debtor,
      kind: `commitment_${outcome}`,
      source: 'commitment',
      idempotencyKey: input.effectKey?.(creditor, debtor) ?? `${cause}:${outcome}:eff:${creditor}:${debtor}`,
      // A causa no par é o compromisso: a memória do desfecho (mesma causa) não conta de novo
      // na reputação conhecida do credor (§7.2, sem contagem dupla).
      causedBy: cause,
      at: input.at,
      delta: (_cur, temp) => commitmentDelta(outcome, temp),
    });
  }
  await client.query('SELECT 1 FROM commitments WHERE id = $1 FOR UPDATE', [input.commitmentId]);
  const ev = await client.query(
    `INSERT INTO commitment_events (commitment_id, status, verified_by, virtual_time) VALUES ($1, $2, $3, $4)
     ON CONFLICT (commitment_id) DO NOTHING`,
    [input.commitmentId, input.outcome, input.verifiedBy, input.at],
  );
  if (!ev.rowCount) return false;
  await client.query('UPDATE commitments SET status = $2 WHERE id = $1', [input.commitmentId, input.outcome]);
  const weight = COMMITMENT_KARMA[input.outcome];
  if (weight !== 0 && cfg.enabled) {
    await writeKarma(client, cfg, { actor: debtor, kind: `commitment_${input.outcome}`, weight, idempotencyKey: `${cause}:karma`, causedBy: cause, at: input.at, rulesVersion });
  }
  if (creditorIsNpc) {
    await client.query(
      `UPDATE memories SET archived = true
        WHERE citizen_id = $1 AND kind = 'commitment' AND caused_by = $2 AND subject_ref = $3 AND NOT archived`,
      [creditor, c.caused_by, c.debtor_ref],
    );
    if (input.outcome !== 'cancelled') {
      const label = await labelOf(client, debtor);
      await writeMemory(client, {
        citizen_id: creditor,
        kind: 'episodic',
        content: input.outcome === 'kept' ? `${label} cumpriu o que me prometeu.` : `${label} não cumpriu o que me prometeu.`,
        source: 'witnessed',
        importance: 6,
        subject_ref: c.debtor_ref,
        predicate: 'commitment_outcome',
        caused_by: cause,
        virtual_time: input.at.toISOString(),
        moral_weight: weight,
      });
    }
  }
  return true;
}

async function labelOf(client: PoolClient, id: string): Promise<string> {
  const { rows } = await client.query<{ first_name: string | null; kind: string }>('SELECT first_name, kind FROM citizens WHERE id = $1', [id]);
  const r = rows[0];
  // Jogador: nunca o nome do Qbox numa memória (o template trata por "o patrão"/"ele").
  if (!r || r.kind === 'player') return 'Ele';
  return r.first_name?.trim() || 'Ele';
}

// ---------------------------------------------------------------------------------------------
// Verificadores (consumidor pós-COMMIT) e prazo
// ---------------------------------------------------------------------------------------------

export interface PayFact {
  commitmentId: string;
  txId: string;
  at: Date;
}

/**
 * `pay` cumprido: lançamento no ledger do devedor para o credor, com valor ≥ o prometido, entre
 * a promessa e o prazo. O devedor jogador paga pelo Qbox: vale a cobrança `charge_player`
 * confirmada com o citizenid dele creditada na conta do credor.
 *
 * Cada compromisso recebe só o lançamento elegível mais antigo ainda não usado. Dois compromissos
 * podem receber o mesmo; o consumidor repete a consulta até não haver progresso (revisão do #71).
 */
export async function pendingPayments(client: PoolClient, limit: number): Promise<PayFact[]> {
  const { rows } = await client.query<{ id: string; tx: string; vt: Date }>(
    `SELECT c.id, p.tx, p.vt FROM commitments c
       CROSS JOIN LATERAL (
         SELECT lt.id AS tx, lt.virtual_time AS vt
           FROM accounts ac
           JOIN ledger_entries ec ON ec.account_id = ac.id AND ec.amount_cents >= (c.object->>'amount_cents')::bigint
           JOIN ledger_transactions lt ON lt.id = ec.transaction_id
          WHERE ac.owner_kind = 'citizen' AND ac.owner_id = substr(c.creditor_ref, 9)::uuid
            AND lt.virtual_time >= c.created_virtual AND lt.virtual_time <= c.deadline_virtual
            AND (
              EXISTS (SELECT 1 FROM ledger_entries ed JOIN accounts ad ON ad.id = ed.account_id
                       WHERE ed.transaction_id = lt.id AND ed.amount_cents < 0
                         AND ad.owner_kind = 'citizen' AND ad.owner_id = substr(c.debtor_ref, 9)::uuid)
              OR EXISTS (SELECT 1 FROM money_requests mr JOIN citizens d ON d.id = substr(c.debtor_ref, 9)::uuid
                          WHERE mr.ledger_transaction_id = lt.id AND mr.kind = 'charge_player' AND mr.status = 'confirmed'
                            AND mr.citizenid = d.qbox_citizenid)
            )
            -- um lançamento resolve no máximo UM compromisso pay (revisão do #71)
            -- (o LIKE deixa o planejador usar o índice parcial commitment_events_ledger_once_idx)
            AND NOT EXISTS (SELECT 1 FROM commitment_events ce
                             WHERE ce.verified_by LIKE 'ledger:%' AND ce.verified_by = 'ledger:' || lt.id::text)
          ORDER BY lt.virtual_time, lt.id
          LIMIT 1) p
      WHERE c.status = 'open' AND c.object->>'kind' = 'pay'
      -- escolha gulosa: o compromisso de prazo mais curto leva o lançamento mais antigo
      ORDER BY c.deadline_virtual, c.created_virtual, c.id
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ commitmentId: r.id, txId: r.tx, at: r.vt }));
}

export interface TaskFact {
  commitmentId: string;
  taskId: string;
  outcome: 'kept' | 'broken';
  at: Date;
}

/** `deliver_task`: tarefa concluída cumpre; tarefa falha quebra (hora virtual da transição). */
export async function pendingTaskOutcomes(client: PoolClient, limit: number): Promise<TaskFact[]> {
  const { rows } = await client.query<{ id: string; task: string; to_status: string; vt: Date }>(
    `SELECT c.id, tr.task_id AS task, tr.to_status, tr.virtual_time AS vt
       FROM commitments c
       JOIN task_transitions tr ON tr.task_id = (c.object->>'task_id')::uuid AND tr.to_status IN ('completed', 'failed')
      WHERE c.status = 'open' AND c.object->>'kind' = 'deliver_task'
      ORDER BY c.created_virtual, c.id
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ commitmentId: r.id, taskId: r.task, outcome: r.to_status === 'completed' ? 'kept' : 'broken', at: r.vt }));
}

/** Compromissos vencidos (prazo ≤ agora), mais antigos primeiro. */
export async function overdueCommitments(client: PoolClient, at: Date, limit: number): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT c.id FROM commitments c
      WHERE c.status = 'open' AND c.deadline_virtual <= $1
        -- vote de projeto ainda em votação: quem resolve é o voto da sessão (ADR 0011 §4.3), não o prazo
        AND NOT (c.object->>'kind' = 'vote' AND EXISTS (SELECT 1 FROM bills b WHERE b.number::text = c.object->>'bill_ref'
                                                         AND (b.status = 'voting' OR EXISTS (SELECT 1 FROM bill_votes v
                                                               WHERE v.bill_id = b.id AND c.debtor_ref = 'citizen:' || v.deputy_citizen_id))))
      ORDER BY c.deadline_virtual, c.id LIMIT $2`,
    [at, limit],
  );
  return rows.map((r) => r.id);
}

/**
 * Voto registrado (F5): resolve os compromissos `vote` abertos do devedor para o projeto. A F5
 * chama isto no consumidor, depois do COMMIT do voto, com a causa do voto.
 */
export async function verifyVote(
  client: PoolClient,
  cfg: RelConfig,
  vote: { voter: string; billRef: string; position: 'yes' | 'no' | 'abstain'; causedBy: string; at: Date },
): Promise<number> {
  const { rows } = await client.query<{ id: string; position: string; creditor_ref: string }>(
    `SELECT id, object->>'position' AS position, creditor_ref FROM commitments
      WHERE status = 'open' AND object->>'kind' = 'vote' AND debtor_ref = $1 AND object->>'bill_ref' = $2
      ORDER BY creditor_ref, id`,
    [`citizen:${vote.voter}`, vote.billRef],
  );
  // Vários credores: trava todos por id ANTES do primeiro par (§8.3); os pares saem em ordem.
  await lockCitizens(client, rows.map((r) => uuidOf(r.creditor_ref)));
  let n = 0;
  for (const r of rows) {
    const ok = await resolveCommitment(client, cfg, {
      commitmentId: r.id,
      outcome: r.position === vote.position ? 'kept' : 'broken',
      verifiedBy: vote.causedBy,
      at: vote.at,
    });
    if (ok) n++;
  }
  return n;
}

export interface VoteOutcomeFact {
  commitmentId: string;
  outcome: 'kept' | 'broken' | 'cancelled';
  verifiedBy: string;
  at: Date;
}

/**
 * `vote` (ADR 0010 §6.2 com o ADR 0011 §4.3, §4.4), depois do COMMIT da sessão:
 *  - o devedor votou no projeto: `kept` se o voto é o prometido, `broken` se não (abster quando
 *    prometeu yes também quebra); `cancelled` se a contrapartida do credor já não valia na sessão
 *    (o acordo não contou: inputs.deals_void do voto) ou o acordo nem entrou na conta da sessão
 *    (não está em inputs.deals_counted: gravado depois do fechamento), sem efeito para ninguém;
 *  - o devedor deixou a cadeira (mandato de deputado em licença ou encerrado) sem votar: `cancelled`,
 *    porque o devedor deixou a cadeira (posse adiada do §4.4).
 */
export async function pendingVoteOutcomes(client: PoolClient, limit: number): Promise<VoteOutcomeFact[]> {
  const { rows } = await client.query<{ id: string; position: string; vote: string | null; void: boolean | null; bill_id: string; deputy: string; vt: Date | null; left_mandate: string | null; left_vt: Date | null }>(
    `SELECT c.id, c.object->>'position' AS position, v.vote, ((v.inputs->'deals_void') ? c.id::text OR NOT ((v.inputs->'deals_counted') ? c.id::text)) AS void,
            b.id AS bill_id, substr(c.debtor_ref, 9) AS deputy, v.virtual_time AS vt, l.id AS left_mandate, l.vt AS left_vt
       FROM commitments c
       JOIN bills b ON b.number::text = c.object->>'bill_ref'
       LEFT JOIN bill_votes v ON v.bill_id = b.id AND c.debtor_ref = 'citizen:' || v.deputy_citizen_id
       LEFT JOIN LATERAL (
         SELECT m.id, (SELECT max(e.virtual_time) FROM mandate_events e WHERE e.mandate_id = m.id) AS vt
           FROM mandates m
          WHERE m.holder_citizen_id = substr(c.debtor_ref, 9)::uuid AND m.office_code LIKE 'state.deputy.%'
            AND m.status IN ('on_leave', 'ended')
            AND NOT EXISTS (SELECT 1 FROM mandates a WHERE a.holder_citizen_id = m.holder_citizen_id
                             AND a.office_code LIKE 'state.deputy.%' AND a.status = 'active')
          ORDER BY m.id LIMIT 1) l ON v.vote IS NULL
      WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND (v.vote IS NOT NULL OR l.id IS NOT NULL)
      ORDER BY c.created_virtual, c.id
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) =>
    r.vote !== null
      ? {
          commitmentId: r.id,
          outcome: r.void ? 'cancelled' : r.vote === r.position ? 'kept' : 'broken',
          verifiedBy: `vote:${r.bill_id}:${r.deputy}`,
          at: r.vt!,
        }
      : { commitmentId: r.id, outcome: 'cancelled', verifiedBy: `mandate:${r.left_mandate}:left_seat`, at: r.left_vt! },
  );
}

export interface AppointFact {
  commitmentId: string;
  mandateId: string;
  at: Date;
}

/**
 * `appoint` cumprido (ADR 0011 §4.4): a posse do nomeado no cargo prometido (mandato `active` com
 * início entre a promessa e o prazo). Lido depois do COMMIT da posse; o prazo vencido sem posse
 * fica para o job de prazo (`broken`).
 */
export async function pendingAppointments(client: PoolClient, limit: number): Promise<AppointFact[]> {
  const { rows } = await client.query<{ id: string; mandate: string; vt: Date }>(
    `SELECT c.id, m.id AS mandate, m.started_virtual AS vt
       FROM commitments c
       JOIN mandates m ON m.office_code = c.object->>'office_code' AND 'citizen:' || m.holder_citizen_id = c.object->>'appointee_ref'
      WHERE c.status = 'open' AND c.object->>'kind' = 'appoint' AND c.object ? 'office_code'
        AND m.status IN ('active', 'ended') AND m.started_virtual IS NOT NULL
        AND m.started_virtual >= c.created_virtual AND m.started_virtual <= c.deadline_virtual
      ORDER BY c.created_virtual, c.id
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ commitmentId: r.id, mandateId: r.mandate, at: r.vt }));
}
