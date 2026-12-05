// Execução do ato escolhido (ADR 0015 §6.2, §6.4): cada efeito sai com caused_by `dir:<ato>`, na
// mesma transação da avaliação. O SMS ao governador é o mesmo caminho da assessoria (registro em
// npc_proactive_messages + phone.send_message na outbox), devolvido ao chamador para ser enfileirado
// por último (o INSERT da outbox segura a advisory da ordem até o COMMIT).
import type { EnqueueInput } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import { governorTitle, type GovernorContact } from '../government/briefing.js';
import { GovernmentPolitics } from '../government/lobby.js';
import { PROACTIVE_DEADLINE_S, recordProactive } from '../government/proactive.js';
import { writeMemory } from '../memory/repository.js';
import type { DirOption } from './options.js';
import { politicalHolders, type DirectorDeps, type Holder, type TriggerFacts } from './select.js';
import { collectSms, lobbyGovernorSms, lobbyText, positionText, promiseLabel, tipText, type BillRef } from './templates.js';

export interface ActContext {
  client: PoolClient;
  deps: DirectorDeps;
  option: DirOption;
  actor: Holder;
  facts: TriggerFacts;
  contact: GovernorContact | null;
  actId: string;
  /** O evento sintético da avaliação (politics.eval_due): o eventId dos compromissos. */
  eventId: string;
  at: Date;
  /** Relógio real (intervalo dos SMS). */
  now: Date;
}

const billRef = (f: TriggerFacts): BillRef | null => (f.bill ? { number: f.bill.number, title: f.bill.title } : null);

/** O texto do ato (≤ 280), pelos templates `dir_templates_v1`. */
export async function actText(c: Omit<ActContext, 'actId' | 'eventId' | 'now'>): Promise<string> {
  const o = c.option;
  const p = o.params;
  const honorific = governorTitle(c.contact?.sex ?? null);
  const bill = billRef(c.facts);
  let text: string;
  switch (o.kind) {
    case 'POL_POSITION': {
      const kind = c.facts.trigger.kind === 'decree' || c.facts.trigger.kind === 'rating' || c.facts.trigger.kind === 'poll' ? c.facts.trigger.kind : 'bill_event';
      text = positionText(c.actor, p.position === 'favor' ? 'favor' : 'contra', bill ? { bill, kind } : { kind });
      break;
    }
    case 'POL_LOBBY':
      text =
        p.channel === 'npc'
          ? lobbyText(c.actor, p.desired === 'yes' ? 'yes' : 'no', bill!, ((p.target_names as string[] | undefined) ?? []).map((name) => ({ name })))
          : lobbyGovernorSms(c.actor, p.desired === 'yes' ? 'yes' : 'no', bill!, honorific);
      break;
    case 'POL_COLLECT':
      text = collectSms(c.actor, promiseLabel((p.object as Record<string, unknown>) ?? {}), honorific, p.overdue === true);
      break;
    case 'POL_TIP': {
      const lobbyist = (await politicalHolders(c.client, String(p.lobbyist)))[0];
      text = tipText(c.actor, lobbyist ?? { name: 'um deputado', office_kind: 'deputy', sex: null }, bill, honorific);
      break;
    }
    default:
      throw new Error(`diretor: ato ${o.kind} fora da DIR-01`);
  }
  return text.length > 280 ? `${text.slice(0, 279)}…` : text;
}

export interface ActEffects {
  /** Memórias de posição pública gravadas. */
  memories: number;
  /** Resultado do pedido de voto por deputado (lobby entre NPCs). */
  lobby: Record<string, string>;
  /** SMS ao governador, para enfileirar no fim da transação (null se não houve). */
  sms: EnqueueInput<'phone.send_message'> | null;
}

/** Aplica o ato (o registro em political_acts já foi gravado pelo chamador). */
export async function applyAct(c: ActContext, text: string): Promise<ActEffects> {
  const out: ActEffects = { memories: 0, lobby: {}, sms: null };
  const cause = `dir:${c.actId}`;
  const o = c.option;
  const p = o.params;

  if (o.kind === 'POL_POSITION') {
    // Fala pública: os outros titulares de cargo ficam sabendo (memória com fonte pública do ato).
    for (const h of await politicalHolders(c.client)) {
      if (h.citizen_id === c.actor.citizen_id) continue;
      const r = await writeMemory(c.client, {
        citizen_id: h.citizen_id,
        kind: 'episodic',
        content: text,
        source: `public:${cause}`,
        importance: 5,
        subject_ref: `citizen:${c.actor.citizen_id}`,
        predicate: 'dir_position',
        caused_by: cause,
        virtual_time: c.at.toISOString(),
      });
      if (r.created) out.memories++;
    }
    return out;
  }

  if (o.kind === 'POL_LOBBY' && p.channel === 'npc') {
    // A MESMA S do lobby do jogador (ADR 0011 §4.3): aceito, nasce o compromisso de voto ao ator.
    const politics = new GovernmentPolitics(c.deps.rel, c.deps.gov);
    for (const target of (p.targets as string[] | undefined) ?? []) {
      out.lobby[target] = await politics.lobby(c.client, {
        deputyId: target,
        speakerId: c.actor.citizen_id,
        speakerLabel: c.actor.name,
        bill_ref: String(p.bill_number),
        position: p.desired === 'yes' ? 'yes' : 'no',
        key: `${cause}:commitment:${target}`,
        causedBy: cause,
        eventId: c.eventId,
        at: c.at,
      });
    }
    return out;
  }

  if ((o.kind === 'POL_LOBBY' || o.kind === 'POL_COLLECT') && c.contact && c.actor.phone) {
    const channel = String(p.channel);
    const subject = String(p.subject);
    const key = `${cause}:sms`;
    const fresh = await recordProactive(c.client, {
      channel,
      npcId: c.actor.citizen_id,
      toId: c.contact.citizen_id,
      subject,
      text,
      commandKey: key,
      virtualTime: c.at,
      sentAt: c.now,
      causedBy: cause,
    });
    if (fresh) {
      out.sms = {
        type: 'phone.send_message',
        payload: { from_number: c.actor.phone, to_citizenid: c.contact.citizenid, to_number: c.contact.phone, text },
        causedBy: cause,
        idempotencyKey: key,
        deadline: new Date(c.now.getTime() + PROACTIVE_DEADLINE_S * 1000),
      };
    }
    return out;
  }

  // POL_TIP: o próprio ato é o assunto da assessoria (gov_briefing, `dir:<ato>`).
  return out;
}
