import type { Logger } from 'pino';
import { readCivic, regardOf, titleFor } from '../../../agent/civic.js';
import type { TickRegistry } from '../../../clock/scheduler.js';
import type { EnqueueInput } from '../../../commands/outbox.js';
import type { PoolClient } from '../../../db.js';
import type { SpeechTone } from '../../agent/reply/speech.js';
import { writeMemory } from '../../memory/index.js';
import type { RelConfig } from '../../relations/config.js';
import { eventDelta } from '../../relations/math.js';
import { currentTemperament, lockCitizens, readTone, writeEntry } from '../../relations/repository.js';
import { governorContact } from '../briefing.js';
import type { GovView, PanelSection } from '../panel.js';
import { currentHolder } from '../principal.js';
import { isolated, PROACTIVE_DEADLINE_S, recordProactive } from '../proactive.js';
import { answerOf, hasWhen, isCancel, isMeetingRequest, parseWhen, requestedAt } from './lexicon.js';
import {
  answerOfScore,
  INTEREST_WINDOW_DAYS,
  MEETING_STAY_MIN,
  meetingTerms,
  missedMemory,
  missedText,
  nextFreeSlot,
  NO_SHOW_POINTS,
  panelWhen,
  planMeeting,
  proposalExpiry,
  reminderText,
  replyText,
  slotProblem,
  type MeetingInputs,
  type MeetingReplyKind,
  type MeetingRole,
} from './rules.js';

/**
 * Agenda do governador (ADR 0018): o gancho antes do turno do agente (pedido, proposta, desmarcar e
 * comparecimento pela conversa), o tick (proposta que expira, lembrete, chegada, falta, saída), a
 * leitura da ponte, o comparecimento pela ponte e a visão Agenda do painel.
 */

type Db = Pick<PoolClient, 'query'>;

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

export const AGENDA_TICK = 'gov:agenda';
export const AGENDA_CHANNEL = 'gov_agenda';
export const AGENDA_CAPABILITY = 'gov_agenda';
export const LIVE_STATUSES = ['proposed', 'scheduled', 'waiting'] as const;
export type MeetingStatus = 'proposed' | 'scheduled' | 'waiting' | 'held' | 'missed' | 'declined' | 'cancelled' | 'expired';

const NPC_NUMBER = /^5550\d{6}$/;
/** Modelo do visitante quando o cadastro não tem traits.ped_model (o mesmo padrão do orquestrador). */
export const VISITOR_PED_FALLBACK = { m: 'a_m_y_business_01', f: 'a_f_y_business_01' } as const;
/** Linhas por passada do tick, por etapa. */
const STEP_BATCH = 20;

export interface AgendaConfig {
  /** LW_GOV_AGENDA_ENABLED (com LW_GOV_ENABLED). */
  enabled: boolean;
  /** A ponte tem a capacidade gov_agenda (o NPC aparece no gabinete). Sem ela, falta não custa. */
  physical: boolean;
  /** LW_GOV_AGENDA_REMIND_MIN: lembrete este tanto antes (minutos virtuais). */
  remindMin: number;
  /** LW_GOV_AGENDA_TOLERANCE_MIN: espera no gabinete antes de contar a falta (minutos virtuais). */
  toleranceMin: number;
}

export interface AgendaDeps {
  cfg: AgendaConfig;
  rel: RelConfig;
  logger: Pick<Logger, 'info' | 'warn' | 'debug' | 'error'>;
  /** Relógio real do prazo do SMS (padrão: agora). */
  now?: () => Date;
}

/** O que o AgentService passa ao gancho (ver agent/preTurn.ts). */
export interface PreTurnInput {
  eventId: string;
  npcId: string;
  /** citizenid do Qbox de quem escreveu ou falou. */
  requesterCitizenid: string;
  text: string;
  channel: 'sms' | 'presencial';
  at: Date;
}

export interface PreTurnReply {
  text: string;
  tone: SpeechTone;
  /** Chave curta do que o gancho fez (marcador e idempotência da resposta). */
  by: string;
}

interface MeetingRow {
  id: string;
  governor_citizen_id: string;
  npc_citizen_id: string;
  status: MeetingStatus;
  starts_virtual: Date | null;
  asked_virtual: Date;
  attended_virtual: Date | null;
  reminded_virtual: Date | null;
  closed_virtual: Date | null;
}

interface Governor {
  id: string;
  sex: 'f' | 'm' | null;
}

const COLS = 'id, governor_citizen_id, npc_citizen_id, status, starts_virtual, asked_virtual, attended_virtual, reminded_virtual, closed_virtual';

/** O governador em exercício, se `citizenid` (Qbox) é ele. */
async function governorBy(client: Db, citizenid: string): Promise<Governor | null> {
  const h = await currentHolder(client);
  if (!h || h.qbox_citizenid !== citizenid) return null;
  return { id: h.citizen_id, sex: h.sex ?? null };
}

const MEETING_ROLES: readonly string[] = ['secretary', 'vice_governor', 'deputy'];

/** Cargo do NPC para a agenda (secretário, vice ou deputado), com o bloco do deputado (o mesmo de #125). */
async function meetingRoleOf(client: Db, npcId: string, govId: string, at: Date): Promise<Pick<MeetingInputs, 'role' | 'bloc'> | null> {
  const { civic } = await readCivic(client, npcId, govId, at);
  if (!MEETING_ROLES.includes(civic.role)) return null;
  const role = civic.role as MeetingRole;
  return role === 'deputy' ? { role, bloc: civic.bloc === 'base' ? 'base' : 'outside' } : { role };
}

/** Reunião viva do par, travada. */
async function liveOf(client: Db, govId: string, npcId: string): Promise<MeetingRow | null> {
  const { rows } = await client.query<MeetingRow>(
    `SELECT ${COLS} FROM gov_meetings
      WHERE governor_citizen_id = $1 AND npc_citizen_id = $2 AND status = ANY($3::text[]) FOR UPDATE`,
    [govId, npcId, LIVE_STATUSES],
  );
  return rows[0] ?? null;
}

/** Inícios das outras reuniões vivas do governador ou do NPC (o horário ocupado). */
async function busyStarts(client: Db, govId: string, npcId: string, exceptId: string | null): Promise<Date[]> {
  const { rows } = await client.query<{ s: Date }>(
    `SELECT starts_virtual AS s FROM gov_meetings
      WHERE status = ANY($3::text[]) AND starts_virtual IS NOT NULL
        AND (governor_citizen_id = $1 OR npc_citizen_id = $2 OR npc_citizen_id = $1 OR governor_citizen_id = $2)
        AND ($4::uuid IS NULL OR id <> $4::uuid)`,
    [govId, npcId, LIVE_STATUSES, exceptId],
  );
  return rows.map((r) => r.s);
}

async function event(client: Db, type: string, causedBy: string, payload: object, vt: Date): Promise<void> {
  await client.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES (gen_random_uuid(), $1, $2, now(), $3, $4)`,
    [type, JSON.stringify(payload), vt, causedBy],
  );
}

async function setStatus(client: Db, id: string, status: MeetingStatus, vt: Date, causedBy: string, extra: Record<string, unknown> = {}): Promise<void> {
  const marks: string[] = [];
  if (status === 'waiting') marks.push('waiting_virtual = $3');
  if (status === 'held') marks.push('attended_virtual = $3');
  if (status === 'missed' || status === 'cancelled' || status === 'expired') marks.push('closed_virtual = $3');
  await client.query(`UPDATE gov_meetings SET status = $2, updated_at = now()${marks.map((m) => `, ${m}`).join('')} WHERE id = $1`, [id, status, vt]);
  await event(client, `gov.meeting.${status}`, causedBy, { meeting_id: id, ...extra }, vt);
}

/** Os termos da decisão do NPC, lidos do banco (cargo, relação, interesse, lealdade). */
export async function meetingInputs(client: Db, rel: RelConfig, npcId: string, govId: string, at: Date): Promise<MeetingInputs | null> {
  const role = await meetingRoleOf(client, npcId, govId, at);
  if (!role) return null;
  const tone = await readTone(client as PoolClient, rel, npcId, govId, at);
  const impact = await client.query<{ s: string | null }>(
    `SELECT sum(impact) AS s FROM gov_policy_reactions
      WHERE subject_id = $1 AND effect IN ('benefit', 'harm') AND virtual_time >= $2 AND virtual_time <= $3`,
    [npcId, new Date(at.getTime() - INTEREST_WINDOW_DAYS * DAY_MS), at],
  );
  const temp = await currentTemperament(client as PoolClient, npcId, rel.rules.temperamentVersion);
  return { ...role, regard: regardOf(tone), impact_sum: Number(impact.rows[0]?.s ?? 0), loyalty: temp.loyalty };
}

const TONE_OF: Record<MeetingReplyKind, SpeechTone> = {
  scheduled: 'concordar',
  confirmed: 'concordar',
  proposed: 'neutro',
  counter: 'neutro',
  refused: 'recusar',
  existing: 'neutro',
  dropped: 'neutro',
  cancelled: 'neutro',
  nothing_to_cancel: 'neutro',
  no_slot: 'recusar',
};

export class GovAgenda {
  constructor(private readonly deps: AgendaDeps) {}

  private reply(kind: MeetingReplyKind, gov: Governor, now: Date, at?: Date | null): PreTurnReply {
    return { text: replyText(kind, { sex: gov.sex, now, ...(at ? { at } : {}) }), tone: TONE_OF[kind], by: `meeting_${kind}` };
  }

  /**
   * Gancho antes do turno (ADR 0018 §2.1), na transação que travou o evento. Devolve a resposta quando
   * a mensagem é da agenda; null deixa o turno de sempre seguir (inclusive depois de marcar o
   * comparecimento pela conversa presencial).
   */
  async handle(client: PoolClient, input: PreTurnInput): Promise<PreTurnReply | null> {
    if (!this.deps.cfg.enabled) return null;
    const gov = await governorBy(client, input.requesterCitizenid);
    if (!gov || gov.id === input.npcId) return null;
    const causedBy = `event:${input.eventId}`;
    const now = input.at;
    const live = await liveOf(client, gov.id, input.npcId);

    // Comparecimento pela conversa: o governador falou com o NPC que o espera no gabinete.
    if (live?.status === 'waiting' && input.channel === 'presencial') {
      await setStatus(client, live.id, 'held', now, causedBy, { by: 'talk' });
      this.deps.logger.info({ meeting_id: live.id, caused_by: causedBy }, 'agenda: governador compareceu (conversa)');
      return null;
    }

    const role = await meetingRoleOf(client, input.npcId, gov.id, now);
    if (!role) return null;

    const cancel = isCancel(input.text);
    if (cancel.cancel && (cancel.noun || live)) {
      if (live && (live.status === 'scheduled' || live.status === 'proposed')) {
        await setStatus(client, live.id, 'cancelled', now, causedBy, { by: 'governor' });
        return this.reply('cancelled', gov, now);
      }
      if (live?.status === 'waiting') return this.reply('existing', gov, now, live.starts_virtual);
      return this.reply('nothing_to_cancel', gov, now);
    }

    const when = parseWhen(input.text, now);
    let request = isMeetingRequest(input.text);
    if (live?.status === 'proposed' && !request) {
      if (hasWhen(when)) request = true;
      else {
        const ans = answerOf(input.text);
        if (ans === 'no') {
          await setStatus(client, live.id, 'cancelled', now, causedBy, { by: 'governor_declined_proposal' });
          return this.reply('dropped', gov, now);
        }
        if (ans !== 'yes') return null;
        const busy = await busyStarts(client, gov.id, input.npcId, live.id);
        if (live.starts_virtual && slotProblem(live.starts_virtual, now, busy) === null) {
          await client.query(`UPDATE gov_meetings SET status = 'scheduled', updated_at = now() WHERE id = $1`, [live.id]);
          await event(client, 'gov.meeting.scheduled', causedBy, { meeting_id: live.id, by: 'confirmed' }, now);
          return this.reply('confirmed', gov, now, live.starts_virtual);
        }
        const at = nextFreeSlot(live.starts_virtual ?? now, now, busy);
        if (!at) {
          await setStatus(client, live.id, 'expired', now, causedBy, { reason: 'no_slot' });
          return this.reply('no_slot', gov, now);
        }
        await client.query(`UPDATE gov_meetings SET starts_virtual = $2, asked_virtual = $3, updated_at = now() WHERE id = $1`, [live.id, at, now]);
        await event(client, 'gov.meeting.proposed', causedBy, { meeting_id: live.id, at: at.toISOString(), by: 'slot_taken' }, now);
        return this.reply('counter', gov, now, at);
      }
    }
    if (!request) return null;
    if (live && live.status !== 'proposed') return this.reply('existing', gov, now, live.starts_virtual);

    // A decisão do NPC (§2.2) e o horário (§2.3).
    const inputs = await meetingInputs(client, this.deps.rel, input.npcId, gov.id, now);
    if (!inputs) return null;
    const terms = meetingTerms(inputs);
    const answer = answerOfScore(terms.score);
    const requested = requestedAt(when, now);
    const busy = await busyStarts(client, gov.id, input.npcId, live?.id ?? null);
    const plan = planMeeting(answer, { requested, day: requested ? null : (when.day ?? null) }, now, busy);
    const decision = { inputs, terms, answer, plan: { status: plan.status, counter: plan.counter, ...(plan.why ? { why: plan.why } : {}) } };
    const kind: MeetingReplyKind =
      plan.status === 'declined' ? (answer === 'refuse' ? 'refused' : 'no_slot') : plan.status === 'scheduled' ? 'scheduled' : plan.counter ? 'counter' : 'proposed';

    if (live) {
      // Nova hora para a proposta aberta: a mesma linha.
      if (plan.status === 'declined') await setStatus(client, live.id, 'expired', now, causedBy, { reason: kind });
      else {
        await client.query(
          `UPDATE gov_meetings SET status = $2, starts_virtual = $3, requested_virtual = $4, asked_virtual = $5, decision = $6, updated_at = now() WHERE id = $1`,
          [live.id, plan.status, plan.at, requested, now, JSON.stringify(decision)],
        );
        await event(client, `gov.meeting.${plan.status}`, causedBy, { meeting_id: live.id, at: plan.at!.toISOString(), score: terms.score }, now);
      }
    } else {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO gov_meetings (governor_citizen_id, npc_citizen_id, status, starts_virtual, requested_virtual, asked_virtual, channel, source_event_id, decision, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (source_event_id) DO NOTHING RETURNING id`,
        [gov.id, input.npcId, plan.status, plan.at ?? null, requested, now, input.channel, input.eventId, JSON.stringify(decision), causedBy],
      );
      const id = ins.rows[0]?.id;
      if (id) await event(client, `gov.meeting.${plan.status}`, causedBy, { meeting_id: id, npc_citizen_id: input.npcId, score: terms.score, ...(plan.at ? { at: plan.at.toISOString() } : {}) }, now);
    }
    this.deps.logger.info({ npc: input.npcId, score: terms.score, answer, status: plan.status, caused_by: causedBy }, 'agenda: pedido de reunião');
    return this.reply(kind, gov, now, plan.at ?? null);
  }

  /** Comparecimento pela ponte (o governador chegou perto do NPC no gabinete). */
  async attend(client: PoolClient, citizenid: string, meetingId: string, vt: Date, causedBy: string): Promise<{ ok: boolean; status: MeetingStatus | 'not_found' | 'not_governor' }> {
    const gov = await governorBy(client, citizenid);
    if (!gov) return { ok: false, status: 'not_governor' };
    const { rows } = await client.query<MeetingRow>(`SELECT ${COLS} FROM gov_meetings WHERE id = $1 AND governor_citizen_id = $2 FOR UPDATE`, [meetingId, gov.id]);
    const m = rows[0];
    if (!m) return { ok: false, status: 'not_found' };
    if (m.status !== 'waiting') return { ok: m.status === 'held', status: m.status };
    await setStatus(client, m.id, 'held', vt, causedBy, { by: 'bridge' });
    this.deps.logger.info({ meeting_id: m.id, caused_by: causedBy }, 'agenda: governador compareceu (gabinete)');
    return { ok: true, status: 'held' };
  }

  /** O que a ponte precisa (GET /v1/bridge/agenda): a agenda viva e o visitante do gabinete agora. */
  async bridgeState(client: Db, citizenid: string, vt: Date) {
    const gov = await governorBy(client, citizenid);
    if (!gov) return { governor: false as const, meetings: [], visitor: null };
    const { rows } = await client.query<{
      id: string;
      status: MeetingStatus;
      starts_virtual: Date;
      attended_virtual: Date | null;
      npc: string;
      name: string;
      sex: 'f' | 'm' | null;
      ped: string | null;
      title: string | null;
    }>(
      `SELECT g.id, g.status, g.starts_virtual, g.attended_virtual, c.id AS npc, btrim(c.first_name || ' ' || c.last_name) AS name, c.sex,
              c.traits->>'ped_model' AS ped,
              (SELECT o.title FROM mandates m JOIN offices o ON o.code = m.office_code
                WHERE m.holder_citizen_id = c.id AND m.status = 'active' AND o.kind IN ('vice_governor', 'secretary', 'deputy')
                ORDER BY array_position(ARRAY['vice_governor', 'secretary', 'deputy'], o.kind) LIMIT 1) AS title
         FROM gov_meetings g JOIN citizens c ON c.id = g.npc_citizen_id
        WHERE g.governor_citizen_id = $1 AND g.starts_virtual IS NOT NULL
          AND (g.status = ANY($2::text[]) OR (g.status = 'held' AND g.attended_virtual > $3))
        ORDER BY g.starts_virtual, g.id LIMIT 20`,
      [gov.id, LIVE_STATUSES, new Date(vt.getTime() - MEETING_STAY_MIN * MIN_MS)],
    );
    const title = (r: (typeof rows)[number]) => (r.title ? titleFor(r.title, r.sex) : null);
    const meetings = rows.map((r) => ({
      id: r.id,
      status: r.status,
      starts_virtual: r.starts_virtual.toISOString(),
      npc: { citizen_id: r.npc, name: r.name, title: title(r) },
    }));
    const here = this.deps.cfg.physical ? rows.find((r) => r.status === 'waiting' || r.status === 'held') : undefined;
    const visitor = here
      ? {
          meeting_id: here.id,
          citizen_id: here.npc,
          name: here.name,
          title: title(here),
          ped_model: here.ped && /^[a-z0-9_]{1,40}$/i.test(here.ped) ? here.ped : VISITOR_PED_FALLBACK[here.sex === 'f' ? 'f' : 'm'],
          status: here.status,
        }
      : null;
    return { governor: true as const, now_virtual: vt.toISOString(), meetings, visitor };
  }

  /**
   * Uma passada do tick (ADR 0018 §2.3 e §2.4): proposta que expira, lembrete, chegada ao gabinete,
   * falta e fim da reunião realizada. Devolve quantas linhas mudou.
   */
  async step(client: PoolClient, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<number> {
    if (!this.deps.cfg.enabled) return 0;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:agenda'))`);
    let n = 0;

    // Proposta sem resposta.
    const proposals = await client.query<MeetingRow>(
      `SELECT ${COLS} FROM gov_meetings WHERE status = 'proposed' ORDER BY starts_virtual, id LIMIT ${STEP_BATCH} FOR UPDATE SKIP LOCKED`,
    );
    for (const m of proposals.rows) {
      if (vt.getTime() >= proposalExpiry(m.asked_virtual, m.starts_virtual!).getTime()) {
        await setStatus(client, m.id, 'expired', vt, causedBy, { reason: 'proposal_unanswered' });
        n++;
      }
    }

    // Lembrete por SMS, uma vez.
    const remind = await client.query<MeetingRow & { phone: string | null; sex: 'f' | 'm' | null }>(
      `SELECT g.id, g.governor_citizen_id, g.npc_citizen_id, g.status, g.starts_virtual, g.asked_virtual, g.attended_virtual, g.reminded_virtual, g.closed_virtual,
              c.phone_number AS phone
         FROM gov_meetings g JOIN citizens c ON c.id = g.npc_citizen_id
        WHERE g.status = 'scheduled' AND g.reminded_virtual IS NULL
          AND g.starts_virtual > $1 AND g.starts_virtual <= $1 + make_interval(mins => $2)
        ORDER BY g.starts_virtual, g.id LIMIT ${STEP_BATCH} FOR UPDATE OF g SKIP LOCKED`,
      [vt, this.deps.cfg.remindMin],
    );
    if (remind.rows.length > 0) {
      const contact = await governorContact(client);
      for (const m of remind.rows) {
        if (!contact || contact.citizen_id !== m.governor_citizen_id || !m.phone || !NPC_NUMBER.test(m.phone)) continue;
        const text = reminderText({ sex: contact.sex ?? null, at: m.starts_virtual!, now: vt });
        if (await this.sms(client, m, contact, `meeting:${m.id}:reminder`, text, vt, causedBy, enqueue)) {
          await client.query('UPDATE gov_meetings SET reminded_virtual = $2, updated_at = now() WHERE id = $1', [m.id, vt]);
          await event(client, 'gov.meeting.reminded', causedBy, { meeting_id: m.id }, vt);
          n++;
        }
      }
    }

    // Chegada ao gabinete (ou o NPC não pode vir: expira sem custo).
    const arriving = await client.query<MeetingRow & { available: boolean }>(
      `SELECT g.id, g.governor_citizen_id, g.npc_citizen_id, g.status, g.starts_virtual, g.asked_virtual, g.attended_virtual, g.reminded_virtual, g.closed_virtual,
              (c.status = 'alive' AND c.population_tier = 'individual'
               AND NOT EXISTS (SELECT 1 FROM custody k WHERE k.citizen_id = c.id AND k.status IN ('booking', 'remand', 'serving'))
               AND NOT EXISTS (SELECT 1 FROM custody_arrests a WHERE a.citizen_id = c.id AND a.custody_id IS NULL)) AS available
         FROM gov_meetings g JOIN citizens c ON c.id = g.npc_citizen_id
        WHERE g.status = 'scheduled' AND g.starts_virtual <= $1
        ORDER BY g.starts_virtual, g.id LIMIT ${STEP_BATCH} FOR UPDATE OF g SKIP LOCKED`,
      [vt],
    );
    for (const m of arriving.rows) {
      if (m.available) await setStatus(client, m.id, 'waiting', vt, causedBy);
      else await setStatus(client, m.id, 'expired', vt, causedBy, { reason: 'npc_unavailable' });
      n++;
    }

    // Falta: a tolerância passou sem comparecimento.
    const late = await client.query<MeetingRow>(
      `SELECT ${COLS} FROM gov_meetings
        WHERE status = 'waiting' AND starts_virtual + make_interval(mins => $2) <= $1
        ORDER BY starts_virtual, id LIMIT ${STEP_BATCH} FOR UPDATE SKIP LOCKED`,
      [vt, this.deps.cfg.toleranceMin],
    );
    for (const m of late.rows) {
      if (!this.deps.cfg.physical) await setStatus(client, m.id, 'expired', vt, causedBy, { reason: 'no_bridge' });
      else await this.missed(client, m, vt, causedBy, enqueue);
      n++;
    }

    // Reunião realizada: o NPC vai embora depois de MEETING_STAY_MIN.
    const done = await client.query(
      `UPDATE gov_meetings SET closed_virtual = $1, updated_at = now()
        WHERE status = 'held' AND closed_virtual IS NULL AND attended_virtual + make_interval(mins => $2) <= $1`,
      [vt, MEETING_STAY_MIN],
    );
    return n + (done.rowCount ?? 0);
  }

  /** SMS do NPC ao governador, gravado no histórico da conversa; false se faltou número ou já foi. */
  private async sms(
    client: Db,
    m: Pick<MeetingRow, 'npc_citizen_id' | 'governor_citizen_id'> & { phone: string | null },
    contact: { citizen_id: string; citizenid: string; phone: string },
    subject: string,
    text: string,
    vt: Date,
    causedBy: string,
    enqueue: (c: EnqueueInput) => void,
  ): Promise<boolean> {
    if (!m.phone || !NPC_NUMBER.test(m.phone)) return false;
    const now = (this.deps.now ?? (() => new Date()))();
    const key = `gov:agenda:${subject}`;
    const fresh = await recordProactive(client, {
      channel: AGENDA_CHANNEL,
      npcId: m.npc_citizen_id,
      toId: contact.citizen_id,
      subject,
      text,
      commandKey: key,
      virtualTime: vt,
      sentAt: now,
      causedBy,
    });
    if (!fresh) return false;
    const cmd: EnqueueInput<'phone.send_message'> = {
      type: 'phone.send_message',
      payload: { from_number: m.phone, to_citizenid: contact.citizenid, to_number: contact.phone, text },
      causedBy,
      idempotencyKey: key,
      deadline: new Date(now.getTime() + PROACTIVE_DEADLINE_S * 1000),
    };
    enqueue(cmd as EnqueueInput);
    return true;
  }

  /** A falta (§2.4): relação, memória e SMS, na mesma transação, uma vez (causa meeting:<id>:missed). */
  private async missed(client: PoolClient, m: MeetingRow, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<void> {
    const cause = `meeting:${m.id}:missed`;
    await setStatus(client, m.id, 'missed', vt, causedBy, {});
    const gov = await client.query<{ sex: 'f' | 'm' | null }>('SELECT sex FROM citizens WHERE id = $1', [m.governor_citizen_id]);
    const sex = gov.rows[0]?.sex ?? null;
    if (this.deps.rel.enabled) {
      await lockCitizens(client, [m.npc_citizen_id]);
      await writeEntry(client, this.deps.rel, {
        subject: m.npc_citizen_id,
        object: m.governor_citizen_id,
        kind: 'meeting_no_show',
        source: 'commitment',
        idempotencyKey: `${cause}:eff:${m.npc_citizen_id}:${m.governor_citizen_id}`,
        causedBy: cause,
        at: vt,
        delta: (_cur, temp) => eventDelta(NO_SHOW_POINTS, temp),
      });
    }
    await writeMemory(client, {
      citizen_id: m.npc_citizen_id,
      kind: 'episodic',
      content: missedMemory({ sex, at: m.starts_virtual! }),
      source: `witnessed:meeting:${m.id}`,
      importance: 6,
      subject_ref: `citizen:${m.governor_citizen_id}`,
      caused_by: cause,
      virtual_time: vt.toISOString(),
    });
    const contact = await governorContact(client);
    const phone = (await client.query<{ phone: string | null }>('SELECT phone_number AS phone FROM citizens WHERE id = $1', [m.npc_citizen_id])).rows[0]?.phone ?? null;
    if (contact && contact.citizen_id === m.governor_citizen_id) {
      await this.sms(client, { ...m, phone }, contact, `meeting:${m.id}:missed`, missedText({ sex }), vt, cause, enqueue);
    }
    this.deps.logger.info({ meeting_id: m.id, caused_by: cause }, 'agenda: governador faltou à reunião');
  }

  /** Tick rápido, num savepoint (um erro aqui não derruba o tick). */
  register(ticks: TickRegistry): void {
    ticks.register('fast', AGENDA_TICK, async (ctx) => {
      const cmds: EnqueueInput[] = [];
      let ok = false;
      await isolated(ctx.client, 'gov_agenda', ctx.log, async () => {
        await this.step(ctx.client, ctx.virtualTime, ctx.causedBy, (c) => cmds.push(c));
        ok = true;
      });
      // O savepoint desfez o passo: os SMS dele também não saem.
      if (ok) for (const c of cmds) ctx.enqueueCommand(c);
    });
  }

  /** Visão Agenda do painel (só do governador). */
  view(): GovView {
    return {
      title: 'Agenda',
      public: false,
      build: async ({ client, virtualTime }) => agendaSections(client, virtualTime),
    };
  }
}

export const STATUS_LABEL: Record<MeetingStatus, string> = {
  proposed: 'proposta, falta confirmar',
  scheduled: 'marcada',
  waiting: 'esperando no gabinete',
  held: 'realizada',
  missed: 'você faltou',
  declined: 'recusada',
  cancelled: 'desmarcada',
  expired: 'não aconteceu',
};

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** As seções da visão Agenda: as próximas e as últimas encerradas (7 dias virtuais). */
export async function agendaSections(client: Db, vt: Date): Promise<{ sections: PanelSection[] }> {
  const gov = await currentHolder(client);
  if (!gov) return { sections: [{ title: 'Agenda', rows: [{ label: 'Sem governador em exercício', value: '-' }] }] };
  const { rows } = await client.query<{ status: MeetingStatus; starts_virtual: Date | null; asked_virtual: Date; name: string; sex: 'f' | 'm' | null; title: string | null }>(
    `SELECT g.status, g.starts_virtual, g.asked_virtual, btrim(c.first_name || ' ' || c.last_name) AS name, c.sex,
            (SELECT o.title FROM mandates m JOIN offices o ON o.code = m.office_code
              WHERE m.holder_citizen_id = c.id AND m.status = 'active' AND o.kind IN ('vice_governor', 'secretary', 'deputy')
              ORDER BY array_position(ARRAY['vice_governor', 'secretary', 'deputy'], o.kind) LIMIT 1) AS title
       FROM gov_meetings g JOIN citizens c ON c.id = g.npc_citizen_id
      WHERE g.governor_citizen_id = $1
        AND (g.status = ANY($2::text[]) OR g.updated_at >= now() - interval '7 days' AND g.asked_virtual >= $3)
      ORDER BY coalesce(g.starts_virtual, g.asked_virtual) DESC, g.id LIMIT 40`,
    [gov.citizen_id, LIVE_STATUSES, new Date(vt.getTime() - 7 * DAY_MS)],
  );
  const who = (r: (typeof rows)[number]) => clip(r.title ? `${r.name}, ${titleFor(r.title, r.sex)}` : r.name, 120);
  const live = rows.filter((r) => (LIVE_STATUSES as readonly string[]).includes(r.status)).reverse();
  const past = rows.filter((r) => !(LIVE_STATUSES as readonly string[]).includes(r.status)).slice(0, 10);
  const row = (r: (typeof rows)[number]) => ({ label: clip(`${r.starts_virtual ? panelWhen(r.starts_virtual) : panelWhen(r.asked_virtual)} · ${STATUS_LABEL[r.status]}`, 80), value: who(r) });
  return {
    sections: [
      { title: 'Próximas reuniões', rows: live.length ? live.map(row) : [{ label: 'Nenhuma reunião marcada', value: 'Peça por SMS ou pessoalmente a um secretário ou deputado.' }] },
      ...(past.length ? [{ title: 'Últimas encerradas', rows: past.map(row) }] : []),
    ],
  };
}

/** true se a ponte declara `gov_agenda`; senão grava o alerta gov.agenda_unsupported. */
export async function ensureAgendaSupport(client: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(AGENDA_CAPABILITY)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.agenda_unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: AGENDA_CAPABILITY })],
  );
  return false;
}
