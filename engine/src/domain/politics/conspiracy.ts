// Conspiração contra o governador jogador (ADR 0015 §6.1 POL_CONSPIRE, §6.3 item 4, §6.4): só regras.
// `conspiracies` muda só por estas funções, sempre com a linha da mudança em `conspiracy_events` na
// mesma transação (§10). Ordem de travas: as funções que escrevem pegam a conspiração `FOR UPDATE`
// por id (passo 5 do §10), depois dos cidadãos (passo 2) e dos compromissos (passo 4) do chamador.
import type { EnqueueInput } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import { governorTitle, type GovernorContact } from '../government/briefing.js';
import { PROACTIVE_DEADLINE_S, lastProactiveAt, recordProactive } from '../government/proactive.js';
import { writeMemory } from '../memory/repository.js';
import { hash32, stableUuid } from '../population/random.js';
import { createCommitment } from '../relations/commitments.js';
import { DIR_FORMULA, type DirectorConfig } from './config.js';
import { politicalHolders, type Holder, type TriggerRow } from './select.js';
import { conspiracyRefusalText, intelWarningSms } from './templates.js';

type Q = Pick<PoolClient, 'query'>;
const DAY = 24 * 3_600_000;

/** Canal do aviso de inteligência do chefe da segurança (§6.4). */
export const SECURITY_CHANNEL = 'gov_security';
/** Predicado da memória `told_by` de quem recusou o convite (o que o POL_TIP lê). */
export const CONSPIRACY_MEMORY_PREDICATE = 'dir_conspiracy';
/** Estados de uma conspiração ativa (uma no mundo). */
export const ACTIVE_CONSPIRACY = ['forming', 'armed', 'contracted'] as const;

export type ConspiracyStatus = 'forming' | 'armed' | 'contracted' | 'executed' | 'aborted' | 'exposed';

export interface Conspiracy {
  id: string;
  leader_citizen_id: string;
  target_ref: string;
  status: ConspiracyStatus;
  armed_at: Date | null;
  warning_sent_at: Date | null;
  warnings: number;
  formed_by_act: string;
  created_virtual: Date;
  /** DIR-05: o executor contratado (status `contracted` em diante) e a cena do ADR 0013 (`executed`). */
  executor_citizen_id: string | null;
  scene_id: string | null;
}

const COLUMNS = 'id, leader_citizen_id, target_ref, status, armed_at, warning_sent_at, warnings, formed_by_act, created_virtual, executor_citizen_id, scene_id';

export type ConspiracyEventKind = 'formed' | 'joined' | 'refused' | 'armed' | 'warning' | 'aborted' | 'contracted' | 'paid' | 'strike' | 'executed';

/** O id da conspiração que um POL_CONSPIRE forma. */
export const conspiracyIdOf = (actId: string) => stableUuid(`dir:conspiracy:${actId}`);

export async function activeConspiracy(client: Q, forUpdate = false): Promise<Conspiracy | null> {
  const { rows } = await client.query<Conspiracy>(
    `SELECT ${COLUMNS} FROM conspiracies WHERE status = ANY($1::text[]) ORDER BY created_virtual DESC, id LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [ACTIVE_CONSPIRACY],
  );
  return rows[0] ?? null;
}

export async function lockConspiracy(client: Q, id: string): Promise<Conspiracy | null> {
  const { rows } = await client.query<Conspiracy>(`SELECT ${COLUMNS} FROM conspiracies WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0] ?? null;
}

/** A conspiração mais nova do mundo (hora virtual), para o teto de uma a cada N dias (§19). */
export async function lastConspiracyAt(client: Q): Promise<Date | null> {
  const { rows } = await client.query<{ at: Date | null }>('SELECT max(created_virtual) AS at FROM conspiracies');
  return rows[0]?.at ?? null;
}

/** Ainda cabe uma conspiração nova: nenhuma ativa e a última tem mais de `conspiracyGapD` dias virtuais. */
export async function conspiracyRoom(client: Q, cfg: Pick<DirectorConfig, 'conspiracyGapD'>, at: Date): Promise<'ok' | 'active' | 'gap'> {
  if (await activeConspiracy(client)) return 'active';
  const last = await lastConspiracyAt(client);
  if (last && at.getTime() - new Date(last).getTime() < cfg.conspiracyGapD * DAY) return 'gap';
  return 'ok';
}

/** A ambição do titular (npc_interests.ambition, 0 a 1000; 0 sem interesses). */
export async function ambitionOf(client: Q, citizenId: string): Promise<number> {
  const { rows } = await client.query<{ a: number | null }>('SELECT max(ambition)::int AS a FROM npc_interests WHERE citizen_id = $1', [citizenId]);
  return rows[0]?.a ?? 0;
}

export interface Invitee {
  holder: Holder;
  /** Nh da última avaliação dele (a hostilidade com que o líder conta). */
  net: number;
  evaluation_seq: number;
}

/**
 * Quem o líder convida (§6.1): outros titulares (fora ele e o governador) cuja última avaliação deu
 * `Nh ≥ thresholds[2]` (450). Maior Nh primeiro; no empate, hash32('dir:conspire:<líder>:<id>');
 * até `conspiracyInvites`.
 */
export async function conspiracyInvitees(
  client: Q,
  cfg: Pick<DirectorConfig, 'conspiracyInvites'>,
  leaderId: string,
  governorId: string,
): Promise<Invitee[]> {
  const holders = (await politicalHolders(client)).filter((h) => h.citizen_id !== leaderId && h.citizen_id !== governorId);
  if (holders.length === 0) return [];
  const { rows } = await client.query<{ citizen_id: string; net: number; seq: string }>(
    `SELECT DISTINCT ON (e.citizen_id) e.citizen_id, e.net, e.seq
       FROM political_evaluations e
      WHERE e.citizen_id = ANY($1::uuid[])
      ORDER BY e.citizen_id, e.seq DESC`,
    [holders.map((h) => h.citizen_id)],
  );
  const byId = new Map(holders.map((h) => [h.citizen_id, h]));
  const key = (id: string) => hash32(`dir:conspire:${leaderId}:${id}`);
  return rows
    .filter((r) => r.net >= DIR_FORMULA.thresholds[2]!)
    .map((r) => ({ holder: byId.get(r.citizen_id)!, net: r.net, evaluation_seq: Number(r.seq) }))
    .sort((a, b) => b.net - a.net || key(a.holder.citizen_id) - key(b.holder.citizen_id) || (a.holder.citizen_id < b.holder.citizen_id ? -1 : 1))
    .slice(0, cfg.conspiracyInvites);
}

export async function event(
  client: Q,
  e: { conspiracyId: string; kind: ConspiracyEventKind; citizenId?: string | null; detail: Record<string, unknown>; at: Date; causedBy: string },
): Promise<void> {
  await client.query(
    `INSERT INTO conspiracy_events (conspiracy_id, kind, citizen_id, detail, virtual_time, caused_by) VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [e.conspiracyId, e.kind, e.citizenId ?? null, JSON.stringify(e.detail), e.at, e.causedBy],
  );
}

/** POL_CONSPIRE executado: a conspiração nasce `forming`, com o líder de membro (caused_by `dir:<ato>`). */
export async function formConspiracy(
  client: Q,
  input: { actId: string; leaderId: string; targetRef: string; invitees: readonly string[]; at: Date },
): Promise<string> {
  const id = conspiracyIdOf(input.actId);
  const cause = `dir:${input.actId}`;
  await client.query(
    `INSERT INTO conspiracies (id, leader_citizen_id, target_ref, status, formed_by_act, caused_by, created_virtual, updated_virtual)
     VALUES ($1, $2, $3, 'forming', $4, $5, $6, $6)`,
    [id, input.leaderId, input.targetRef, input.actId, cause, input.at],
  );
  await client.query(
    `INSERT INTO conspiracy_members (conspiracy_id, citizen_id, role, joined_by_act, joined_virtual, caused_by) VALUES ($1, $2, 'leader', $3, $4, $5)`,
    [id, input.leaderId, input.actId, input.at, cause],
  );
  await event(client, { conspiracyId: id, kind: 'formed', citizenId: input.leaderId, detail: { invitees: input.invitees }, at: input.at, causedBy: cause });
  return id;
}

export interface Invite {
  act_id: string;
  conspiracy: Conspiracy;
  leader: Holder | null;
}

/** O gatilho é o convite de um POL_CONSPIRE para este cidadão? (devolve a conspiração do ato) */
export async function inviteOf(client: Q, trigger: Pick<TriggerRow, 'kind' | 'detail'>, citizenId: string): Promise<Invite | null> {
  if (trigger.kind !== 'act' || trigger.detail.act_kind !== 'POL_CONSPIRE') return null;
  const targets = Array.isArray(trigger.detail.targets) ? (trigger.detail.targets as unknown[]).map(String) : [];
  if (!targets.includes(citizenId)) return null;
  const actId = String(trigger.detail.act_id);
  const { rows } = await client.query<Conspiracy>(`SELECT ${COLUMNS} FROM conspiracies WHERE formed_by_act = $1`, [actId]);
  const c = rows[0];
  if (!c) return null;
  const leader = (await politicalHolders(client, c.leader_citizen_id))[0] ?? null;
  return { act_id: actId, conspiracy: c, leader };
}

/**
 * A base da conta do convidado (§6.1, "pela mesma conta"): o convite não é fato novo sobre o
 * governador, então a participação (D, G) é a do último fato que o convidado avaliou (gatilho que
 * não é `act`); a relação, o tom e o temperamento são os de agora. Null sem avaliação anterior.
 */
export async function standingBasis(client: Q, citizenId: string): Promise<{ D: number; G: number; evaluation_seq: number } | null> {
  const { rows } = await client.query<{ d: string | null; g: string | null; seq: string }>(
    `SELECT e.inputs->>'D' AS d, e.inputs->>'G' AS g, e.seq
       FROM political_evaluations e JOIN political_triggers t ON t.seq = e.trigger_seq
      WHERE e.citizen_id = $1 AND t.kind <> 'act' AND e.inputs ? 'D'
      ORDER BY e.seq DESC LIMIT 1`,
    [citizenId],
  );
  const r = rows[0];
  if (!r) return null;
  return { D: Number(r.d ?? 0), G: Number(r.g ?? 0), evaluation_seq: Number(r.seq) };
}

export interface InviteDecision {
  accept: boolean;
  /** Código do motivo: `accepted`, `low_hostility`, `distrust_leader`, `closed`, `governor_not_player`. */
  reason: string;
}

/** Aceita com Nh ≥ 450 e trust do par convidado → líder ≥ neutral (§6.1). */
export function decideInvite(i: { net: number; trust: 'distrust' | 'wary' | 'neutral' | 'trusting'; active: boolean; governorIsPlayer: boolean }): InviteDecision {
  if (!i.active) return { accept: false, reason: 'closed' };
  if (!i.governorIsPlayer) return { accept: false, reason: 'governor_not_player' };
  if (i.net < DIR_FORMULA.thresholds[2]!) return { accept: false, reason: 'low_hostility' };
  if (i.trust !== 'neutral' && i.trust !== 'trusting') return { accept: false, reason: 'distrust_leader' };
  return { accept: true, reason: 'accepted' };
}

export interface InviteResult {
  joined: boolean;
  armed: boolean;
  /** Compromissos `vote no` do bloco criados para o membro. */
  commitments: string[];
  /** O aviso de inteligência da transição para `armed` (para enfileirar no fim da transação). */
  warning: EnqueueInput<'phone.send_message'> | null;
  /** A recusa fechou a conspiração `forming` (todos recusaram: `aborted`, `no_members`). */
  aborted?: boolean;
}

/** Convidados do ato que formou a conspiração (detalhe do evento `formed`). */
async function inviteesOf(client: Q, conspiracyId: string): Promise<string[]> {
  const { rows } = await client.query<{ invitees: unknown }>(
    `SELECT detail->'invitees' AS invitees FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'formed'`,
    [conspiracyId],
  );
  const list = rows[0]?.invitees;
  return Array.isArray(list) ? list.map(String) : [];
}

/** Todos os convidados recusaram (evento `refused` de cada um) e não há membro além do líder. */
async function allRefused(client: Q, conspiracyId: string): Promise<boolean> {
  const invitees = await inviteesOf(client, conspiracyId);
  if (invitees.length === 0) return false;
  const { rows } = await client.query<{ refused: string; members: string }>(
    `SELECT (SELECT count(DISTINCT citizen_id) FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'refused' AND citizen_id = ANY($2::uuid[])) AS refused,
            (SELECT count(*) FROM conspiracy_members WHERE conspiracy_id = $1 AND role <> 'leader' AND left_at IS NULL) AS members`,
    [conspiracyId, invitees],
  );
  return Number(rows[0]!.refused) === invitees.length && Number(rows[0]!.members) === 0;
}

/**
 * R3: a conspiração `forming` vive `LW_DIR_CONSPIRACY_FORMING_TTL_D` dias virtuais. Depois disso o convite
 * caduca (convidado preso, sem camada de atividade ou que nunca avaliou) e ela é encerrada.
 */
export function formingExpired(c: Pick<Conspiracy, 'status' | 'created_virtual'>, cfg: Pick<DirectorConfig, 'conspiracyFormingTtlD'>, at: Date): boolean {
  return c.status === 'forming' && at.getTime() - new Date(c.created_virtual).getTime() >= cfg.conspiracyFormingTtlD * 86_400_000;
}

/**
 * Encerra a conspiração `forming` vencida (`aborted`, `no_members`), em qualquer avaliação do diretor.
 * Não grava nada com FK de cidadão (o evento não tem citizen_id): nenhuma trava de cidadão.
 */
export async function expireForming(
  client: Q,
  input: { cfg: Pick<DirectorConfig, 'conspiracyFormingTtlD'>; at: Date; causedBy: string; evaluationSeq: number },
): Promise<string | null> {
  const peek = await activeConspiracy(client);
  if (!peek || !formingExpired(peek, input.cfg, input.at)) return null;
  const ok = await abortConspiracy(client, {
    conspiracyId: peek.id,
    reason: 'no_members',
    detail: { evaluation_seq: input.evaluationSeq, ttl_d: input.cfg.conspiracyFormingTtlD },
    at: input.at,
    causedBy: input.causedBy,
  });
  return ok ? peek.id : null;
}

/**
 * R2: os cidadãos que o aviso de inteligência toca pela FK de `npc_proactive_messages` (o governador e
 * o chefe da segurança), quando um aviso PODE sair nesta avaliação: um aceite que pode armar a
 * conspiração, ou a conspiração `armed` com o último aviso `none` ou `failed`. O chamador os põe no
 * `lockCitizens` do passo 2 (§10), junto com o ator: nenhuma trava de cidadão depois, aos poucos.
 */
export async function warningLockIds(client: Q, input: { contact: GovernorContact | null; accepting: boolean }): Promise<string[]> {
  if (!input.contact) return [];
  const c = await activeConspiracy(client);
  if (!c || c.target_ref !== `citizen:${input.contact.citizen_id}`) return [];
  let may = false;
  if (input.accepting && (c.status === 'forming' || c.status === 'armed')) may = true;
  else if (c.status === 'armed') {
    const s = await lastWarningState(client, c.id);
    may = s.state === 'none' || s.state === 'failed';
  }
  if (!may) return [];
  const chief = await securityChief(client);
  return chief ? [input.contact.citizen_id, chief.citizen_id] : [];
}

/**
 * Resposta ao convite, já decidida. O chamador travou o convidado e o líder (passo 2 do §10).
 * Aceito: compromissos `vote no` do membro, devedor, com o líder, credor, em cada projeto do governador em
 * `voting` (chave `dir:<convite>:commitment:<membro>:<PL>`; deputado só, porque só ele vota; um projeto em que o
 * membro já tem voto comprometido fica de fora), depois a conspiração `FOR UPDATE` (passo 5), o
 * membro, e com dois ou mais membros `armed` e o aviso de inteligência. Recusado: memória `told_by`
 * do convidado (ele agora sabe) e o evento `refused`. Tudo com caused_by `dir:<convite>`.
 */
export async function applyInvite(
  client: PoolClient,
  input: {
    cfg: Pick<DirectorConfig, 'msgIntervalS'>;
    rel: Parameters<typeof createCommitment>[1];
    invite: Invite;
    invitee: Holder;
    decision: InviteDecision;
    governor: { citizen_id: string; mandate_id: string; sex: 'f' | 'm' | null };
    contact: GovernorContact | null;
    evaluationSeq: number;
    eventId: string;
    at: Date;
    now: Date;
  },
): Promise<InviteResult> {
  const { invite, invitee, decision, at } = input;
  const cause = `dir:${invite.act_id}`;
  const out: InviteResult = { joined: false, armed: false, commitments: [], warning: null };
  const leaderId = invite.conspiracy.leader_citizen_id;
  const detail = { reason: decision.reason, evaluation_seq: input.evaluationSeq };

  if (!decision.accept) {
    // Conspiração já encerrada ou governador que não é jogador: o convite caducou, nada a gravar.
    if (decision.reason === 'closed' || decision.reason === 'governor_not_player') return out;
    // Quem recusa fica sabendo (§6.1 risco): memória told_by, com o líder de sujeito.
    const leader = invite.leader ?? { name: 'um político', office_kind: 'deputy' as const, sex: null };
    await writeMemory(client, {
      citizen_id: invitee.citizen_id,
      kind: 'episodic',
      content: conspiracyRefusalText(leader, governorTitle(input.governor.sex)),
      source: `told_by:citizen:${leaderId}`,
      importance: 8,
      subject_ref: `citizen:${leaderId}`,
      predicate: CONSPIRACY_MEMORY_PREDICATE,
      caused_by: cause,
      virtual_time: at.toISOString(),
    });
    const c = await lockConspiracy(client, invite.conspiracy.id);
    if (c) {
      await event(client, { conspiracyId: c.id, kind: 'refused', citizenId: invitee.citizen_id, detail, at, causedBy: cause });
      // R3: todos os convidados responderam e ninguém aceitou: a conspiração `forming` não segura o N4.
      if (c.status === 'forming' && (await allRefused(client, c.id))) {
        await abortConspiracy(client, { conspiracyId: c.id, reason: 'no_members', detail: { evaluation_seq: input.evaluationSeq, all_refused: true }, at, causedBy: cause });
        out.aborted = true;
      }
    }
    return out;
  }

  // Bloco de votos (passo 4: compromissos novos, sem trava de outro).
  if (invitee.office_kind === 'deputy') {
    const { rows } = await client.query<{ number: number; deadline: Date }>(
      `SELECT b.number, b.voting_deadline_virtual AS deadline FROM bills b
        WHERE b.status = 'voting' AND b.author_ref = 'mandate:' || $1 AND b.voting_deadline_virtual > $2
          AND NOT EXISTS (SELECT 1 FROM commitments c
                           WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND c.object->>'bill_ref' = b.number::text
                             AND c.debtor_ref = 'citizen:' || $3)
        ORDER BY b.number`,
      [input.governor.mandate_id, at, invitee.citizen_id],
    );
    for (const b of rows) {
      const id = await createCommitment(client, input.rel, {
        creditor: leaderId,
        debtor: invitee.citizen_id,
        object: { kind: 'vote', bill_ref: String(b.number), position: 'no' },
        stored: { kind: 'vote', bill_ref: String(b.number), position: 'no', counterpart: null },
        deadline: new Date(b.deadline),
        idempotencyKey: `${cause}:commitment:${invitee.citizen_id}:${b.number}`,
        causedBy: cause,
        at,
        debtorLabel: invitee.name,
        eventId: input.eventId,
      });
      if (id) out.commitments.push(id);
    }
  }

  const c = await lockConspiracy(client, invite.conspiracy.id);
  if (!c || (c.status !== 'forming' && c.status !== 'armed')) return out;
  await client.query(
    `INSERT INTO conspiracy_members (conspiracy_id, citizen_id, role, joined_by_act, joined_virtual, caused_by)
     VALUES ($1, $2, 'member', $3, $4, $5) ON CONFLICT DO NOTHING`,
    [c.id, invitee.citizen_id, invite.act_id, at, cause],
  );
  out.joined = true;
  await event(client, { conspiracyId: c.id, kind: 'joined', citizenId: invitee.citizen_id, detail: { ...detail, commitments: out.commitments }, at, causedBy: cause });
  const members = Number(
    (await client.query<{ n: string }>('SELECT count(*) AS n FROM conspiracy_members WHERE conspiracy_id = $1 AND left_at IS NULL', [c.id])).rows[0]!.n,
  );
  if (c.status === 'forming' && members >= 2) {
    await client.query(`UPDATE conspiracies SET status = 'armed', armed_at = $2, updated_virtual = $2 WHERE id = $1`, [c.id, at]);
    // A hora REAL da transição (`armed_real`): o N5 exige LW_DIR_ATTACK_MIN_REAL_H horas reais de `armed`.
    await event(client, { conspiracyId: c.id, kind: 'armed', detail: { members, evaluation_seq: input.evaluationSeq, armed_real: input.now.toISOString() }, at, causedBy: cause });
    out.armed = true;
    // Na transição para armed, o chefe da segurança avisa SEMPRE (§6.3 item 4); sem o governador
    // online ou dentro do intervalo do canal, o aviso sai na próxima avaliação (pendingWarning).
    out.warning = await sendIntelWarning(client, { cfg: input.cfg, conspiracy: { ...c, status: 'armed', armed_at: at }, contact: input.contact, at, now: input.now });
  }
  return out;
}

/** O chefe da segurança do governador (gov_staff), com o número. Null sem ele. */
export async function securityChief(client: Q): Promise<{ citizen_id: string; phone: string } | null> {
  const { rows } = await client.query<{ citizen_id: string; phone: string | null }>(
    `SELECT s.citizen_id, c.phone_number AS phone FROM gov_staff s JOIN citizens c ON c.id = s.citizen_id
      WHERE s.principal_office = 'state.governor' AND s.role = 'chefe_seguranca' AND s.valid_to IS NULL AND c.status = 'alive'
      ORDER BY s.slot LIMIT 1`,
  );
  const r = rows[0];
  return r && r.phone ? { citizen_id: r.citizen_id, phone: r.phone } : null;
}

export type WarningState = 'none' | 'pending' | 'delivered' | 'failed';

/** Estado do último aviso de inteligência da conspiração, pelo resultado do phone.send_message. */
export async function lastWarningState(client: Q, conspiracyId: string): Promise<{ state: WarningState; n: number }> {
  const { rows } = await client.query<{ subject_key: string; status: string | null }>(
    `SELECT m.subject_key, b.status FROM npc_proactive_messages m
       LEFT JOIN bridge_commands b ON b.idempotency_key = m.command_key
      WHERE m.channel = $1 AND starts_with(m.subject_key, $2)
      ORDER BY m.id DESC LIMIT 1`,
    [SECURITY_CHANNEL, `conspiracy:${conspiracyId}:`],
  );
  const r = rows[0];
  if (!r) return { state: 'none', n: 0 };
  const n = Number(r.subject_key.split(':').pop());
  if (r.status === 'ok') return { state: 'delivered', n };
  if (r.status === 'failed' || r.status === 'rejected') return { state: 'failed', n };
  return { state: 'pending', n };
}

/**
 * Manda o aviso de inteligência n+1 (canal `gov_security`, assunto `conspiracy:<id>:<n>`, do chefe da
 * segurança), sem nome de ninguém. Exige o governador online e o intervalo real do canal. A
 * conspiração deve estar travada pelo chamador. Devolve o comando para enfileirar por último.
 */
export async function sendIntelWarning(
  client: Q,
  input: { cfg: Pick<DirectorConfig, 'msgIntervalS'>; conspiracy: Conspiracy; contact: GovernorContact | null; at: Date; now: Date },
): Promise<EnqueueInput<'phone.send_message'> | null> {
  const { conspiracy: c, contact, now } = input;
  if (!contact || c.target_ref !== `citizen:${contact.citizen_id}`) return null;
  const chief = await securityChief(client);
  if (!chief) return null;
  const last = await lastProactiveAt(client, SECURITY_CHANNEL, contact.citizen_id);
  if (last && now.getTime() - new Date(last).getTime() < input.cfg.msgIntervalS * 1000) return null;
  const n = c.warnings + 1;
  const cause = `dir:${c.formed_by_act}`;
  const key = `${cause}:warning:${n}`;
  const text = intelWarningSms(governorTitle(contact.sex ?? null));
  const fresh = await recordProactive(client, {
    channel: SECURITY_CHANNEL,
    npcId: chief.citizen_id,
    toId: contact.citizen_id,
    subject: `conspiracy:${c.id}:${n}`,
    text,
    commandKey: key,
    virtualTime: input.at,
    sentAt: now,
    causedBy: cause,
  });
  if (!fresh) return null;
  await client.query(`UPDATE conspiracies SET warnings = $2, warning_sent_at = $3, updated_virtual = $4 WHERE id = $1`, [c.id, n, now, input.at]);
  await event(client, { conspiracyId: c.id, kind: 'warning', detail: { n, command_key: key }, at: input.at, causedBy: cause });
  return {
    type: 'phone.send_message',
    payload: { from_number: chief.phone, to_citizenid: contact.citizenid, to_number: contact.phone, text },
    causedBy: cause,
    idempotencyKey: key,
    deadline: new Date(now.getTime() + PROACTIVE_DEADLINE_S * 1000),
  };
}

/**
 * Reenvio do aviso (§6.3 item 4: "um SMS expirado não conta, e a conspiração espera o próximo
 * envio"): na conspiração `armed`, sem aviso ainda ou com o último já final e não entregue (expirou
 * ou a ponte recusou), manda o seguinte. Com o último pendente ou entregue, nada.
 */
export async function pendingWarning(
  client: Q,
  input: { cfg: Pick<DirectorConfig, 'msgIntervalS'>; contact: GovernorContact | null; at: Date; now: Date },
): Promise<EnqueueInput<'phone.send_message'> | null> {
  if (!input.contact) return null;
  const peek = await activeConspiracy(client);
  if (!peek || peek.status !== 'armed') return null;
  const state = await lastWarningState(client, peek.id);
  if (state.state === 'pending' || state.state === 'delivered') return null;
  const c = await lockConspiracy(client, peek.id);
  if (!c || c.status !== 'armed') return null;
  return sendIntelWarning(client, { cfg: input.cfg, conspiracy: c, contact: input.contact, at: input.at, now: input.now });
}

/**
 * A conspiração ativa liderada por este cidadão (forming ou armed), sem trava. A `contracted` (o N5
 * já aplicado) não volta atrás pelo motivo do líder: o contrato segue pelo `pol_strike` (DIR-05).
 */
export async function ledConspiracy(client: Q, leaderId: string): Promise<Conspiracy | null> {
  const { rows } = await client.query<Conspiracy>(
    `SELECT ${COLUMNS} FROM conspiracies WHERE leader_citizen_id = $1 AND status IN ('forming', 'armed') ORDER BY created_virtual DESC LIMIT 1`,
    [leaderId],
  );
  return rows[0] ?? null;
}

/** DIR-T05: o motivo do líder caiu abaixo do N4 menos a histerese. */
export function shouldAbort(net: number, cfg: Pick<DirectorConfig, 'hysteresis'>): boolean {
  return net < DIR_FORMULA.thresholds[3]! - cfg.hysteresis;
}

/**
 * Aborta a conspiração (DIR-T05): `aborted`, com o motivo e a avaliação que o mediu. O chamador travou
 * o líder (passo 2); a conspiração é travada aqui (passo 5). Os votos `no` do bloco já comprometidos
 * seguem como compromissos (o `verifyVote` confere na sessão). DIR-05: a `contracted` também acaba
 * aqui (`no_funds`, `escorted`, `no_window`), pelo `dir_contract_pay` e pelo `pol_strike`.
 */
export async function abortConspiracy(
  client: Q,
  input: { conspiracyId: string; reason: string; detail: Record<string, unknown>; at: Date; causedBy: string },
): Promise<boolean> {
  const c = await lockConspiracy(client, input.conspiracyId);
  if (!c || (c.status !== 'forming' && c.status !== 'armed' && c.status !== 'contracted')) return false;
  await client.query(
    `UPDATE conspiracies SET status = 'aborted', ended_reason = $2, ended_virtual = $3, updated_virtual = $3 WHERE id = $1`,
    [c.id, input.reason, input.at],
  );
  await event(client, { conspiracyId: c.id, kind: 'aborted', detail: { reason: input.reason, ...input.detail }, at: input.at, causedBy: input.causedBy });
  return true;
}

export interface WarningReady {
  ready: boolean;
  /** O sinal entregue que vale (o mais novo que já cumpriu o tempo mínimo). */
  signal: { channel: string; subject: string; completed_at: Date } | null;
}

/**
 * §6.3 item 4 (a pré-condição do N5 que a DIR-05 chama): algum aviso perceptível já ENTREGUE (resultado
 * `ok` do phone.send_message, não só enfileirado) há pelo menos `warningLeadMin` minutos reais,
 * registrado DEPOIS da formação desta conspiração (hora virtual do registro ≥ `created_virtual`):
 * o aviso de inteligência desta conspiração (`gov_security`), uma ameaça do próprio líder
 * (`pol_threat`) ou o aviso de aliado da variante `conspiracy` do `POL_TIP` (`gov_briefing` `dir:<ato>`)
 * com `source_act` = o ato que formou a conspiração. Não contam: uma ameaça do líder anterior à
 * conspiração, o boato de lobby da DIR-01 (`POL_TIP` com `lobbyist` = líder) e um SMS que expirou
 * na ponte (`failed`).
 */
export async function attackWarningReady(
  client: Q,
  input: { conspiracy: Pick<Conspiracy, 'id' | 'leader_citizen_id' | 'target_ref' | 'formed_by_act' | 'created_virtual'>; now: Date; leadMin: number },
): Promise<WarningReady> {
  const governorId = input.conspiracy.target_ref.slice('citizen:'.length);
  const { rows } = await client.query<{ channel: string; subject: string; completed_at: Date }>(
    `SELECT m.channel, m.subject_key AS subject, b.completed_at
       FROM npc_proactive_messages m
       JOIN bridge_commands b ON b.idempotency_key = m.command_key
      WHERE m.to_citizen_id = $1 AND b.status = 'ok'
        AND b.completed_at <= $2::timestamptz - make_interval(mins => $3::int)
        AND m.virtual_time >= $7::timestamptz
        AND (   (m.channel = 'gov_security' AND starts_with(m.subject_key, 'conspiracy:' || $4 || ':'))
             OR (m.channel = 'pol_threat' AND m.npc_citizen_id = $5)
             OR (m.channel = 'gov_briefing' AND m.subject_key IN (
                   SELECT 'dir:' || a.id FROM political_acts a
                    WHERE a.kind = 'POL_TIP' AND a.option->'params'->>'variant' = 'conspiracy'
                      AND a.option->'params'->>'source_act' = $6::text)))
      ORDER BY b.completed_at DESC LIMIT 1`,
    [governorId, input.now, input.leadMin, input.conspiracy.id, input.conspiracy.leader_citizen_id, input.conspiracy.formed_by_act, input.conspiracy.created_virtual],
  );
  const r = rows[0];
  return r ? { ready: true, signal: { channel: r.channel, subject: r.subject, completed_at: new Date(r.completed_at) } } : { ready: false, signal: null };
}

// ---------------------------------------------------------------------------------------------
// DIR-05: o atentado (§6.3)
// ---------------------------------------------------------------------------------------------

/**
 * POL_ORDER_ATTACK aplicado: a conspiração `armed` vira `contracted`, com o executor, e o evento
 * `contracted` (o intermediário, o valor e a hora real, que conta no intervalo entre atentados). O
 * chamador travou o líder, o governador, o executor e o intermediário (passo 2); a conspiração é
 * travada aqui (passo 5). Devolve false se ela já não está `armed` (o chamador desfaz a avaliação).
 */
export async function contractConspiracy(
  client: Q,
  input: { conspiracyId: string; actId: string; executorId: string; intermediaryId: string; cents: number; at: Date; now: Date },
): Promise<boolean> {
  const c = await lockConspiracy(client, input.conspiracyId);
  if (!c || c.status !== 'armed') return false;
  const cause = `dir:${input.actId}`;
  await client.query(
    `UPDATE conspiracies SET status = 'contracted', executor_citizen_id = $2, updated_virtual = $3 WHERE id = $1`,
    [c.id, input.executorId, input.at],
  );
  await event(client, {
    conspiracyId: c.id,
    kind: 'contracted',
    citizenId: input.executorId,
    detail: { act_id: input.actId, intermediary: input.intermediaryId, cents: input.cents, real: input.now.toISOString() },
    at: input.at,
    causedBy: cause,
  });
  return true;
}

/** O contrato de um ato POL_ORDER_ATTACK (o evento `contracted` com a causa do ato). */
export interface Contract {
  conspiracy_id: string;
  act_id: string;
  leader_citizen_id: string;
  executor_citizen_id: string;
  intermediary_citizen_id: string;
  target_ref: string;
  cents: number;
}

export async function contractOf(client: Q, actId: string): Promise<Contract | null> {
  const { rows } = await client.query<{ conspiracy_id: string; leader: string; executor: string; detail: { intermediary: string; cents: number }; target_ref: string }>(
    `SELECT e.conspiracy_id, k.leader_citizen_id AS leader, e.citizen_id AS executor, e.detail, k.target_ref
       FROM conspiracy_events e JOIN conspiracies k ON k.id = e.conspiracy_id
      WHERE e.kind = 'contracted' AND e.caused_by = $1`,
    [`dir:${actId}`],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    conspiracy_id: r.conspiracy_id,
    act_id: actId,
    leader_citizen_id: r.leader,
    executor_citizen_id: r.executor,
    intermediary_citizen_id: String(r.detail.intermediary),
    target_ref: r.target_ref,
    cents: Number(r.detail.cents),
  };
}

/** Já houve um evento deste tipo na conspiração (com o filtro do detalhe, opcional)? */
export async function hasEvent(client: Q, conspiracyId: string, kind: ConspiracyEventKind, detail?: Record<string, unknown>): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = $2 AND ($3::jsonb IS NULL OR detail @> $3::jsonb) LIMIT 1`,
    [conspiracyId, kind, detail ? JSON.stringify(detail) : null],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * A cena do ADR 0013 aberta pelo gatilho `contract` (causa `dir:<ato>`): a conspiração `contracted`
 * desse ato vira `executed`, com a cena e o evento `executed`. O `agr_eval` chama dentro da transação
 * dele, com o executor já travado; a conspiração é travada aqui por id. Reprocessar não muda nada.
 */
export async function markContractScene(client: Q, input: { sceneId: string; npcId: string; causedBy: string; at: Date }): Promise<boolean> {
  if (!input.causedBy.startsWith('dir:')) return false;
  const contract = await contractOf(client, input.causedBy.slice('dir:'.length));
  if (!contract || contract.executor_citizen_id !== input.npcId) return false;
  const c = await lockConspiracy(client, contract.conspiracy_id);
  if (!c || c.status !== 'contracted') return false;
  await client.query(
    `UPDATE conspiracies SET status = 'executed', scene_id = $2, ended_reason = 'scene', ended_virtual = $3, updated_virtual = $3 WHERE id = $1`,
    [c.id, input.sceneId, input.at],
  );
  await event(client, { conspiracyId: c.id, kind: 'executed', citizenId: input.npcId, detail: { scene_id: input.sceneId }, at: input.at, causedBy: input.causedBy });
  return true;
}
