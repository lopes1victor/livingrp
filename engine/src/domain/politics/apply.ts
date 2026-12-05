// Execução do ato escolhido (ADR 0015 §6.2, §6.4): cada efeito sai com caused_by `dir:<ato>`, na
// mesma transação da avaliação. O SMS ao governador é o mesmo caminho da assessoria (registro em
// npc_proactive_messages + phone.send_message na outbox), devolvido ao chamador para ser enfileirado
// por último (o INSERT da outbox segura a advisory da ordem até o COMMIT).
import type { EnqueueInput } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import { proposeBillAsDeputy } from '../government/bills.js';
import { governorTitle, type GovernorContact } from '../government/briefing.js';
import { GovernmentPolitics } from '../government/lobby.js';
import { PROACTIVE_DEADLINE_S, recordProactive } from '../government/proactive.js';
import { governorNow } from '../government/vote.js';
import { writeMemory } from '../memory/repository.js';
import { resolveCommitment } from '../relations/commitments.js';
import { lockCitizens, writeEntry, writeKarma } from '../relations/repository.js';
import { DIR_FORMULA } from './config.js';
import { contractConspiracy, formConspiracy } from './conspiracy.js';
import type { DirOption } from './options.js';
import { politicalHolders, type DirectorDeps, type Holder, type TriggerFacts } from './select.js';
import {
  betrayVoteText,
  collectSms,
  conspiracyTipText,
  conspireText,
  leakText,
  lobbyGovernorSms,
  lobbyText,
  orderAttackText,
  positionText,
  promiseLabel,
  proposeText,
  threatSms,
  tipText,
  type BillRef,
  type FactVictim,
  type LeakFact,
} from './templates.js';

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

/** A vítima do fato da opção (R4); opção sem o campo é de antes da DIR-03: o próprio ator. */
const victimOf = (p: Record<string, unknown>): FactVictim => (p.victim === 'third' ? 'third' : 'actor');

const billRef = (f: TriggerFacts): BillRef | null => (f.bill ? { number: f.bill.number, title: f.bill.title } : null);

/**
 * O sexo do governador em exercício pelo cadastro (citizens), não pelo contato online: o vazamento
 * e a traição de segredo não exigem o governador online, e o texto fica nas memórias e na imprensa.
 */
async function governorSex(client: PoolClient): Promise<'f' | 'm' | null> {
  const { rows } = await client.query<{ sex: 'f' | 'm' | null }>(
    `SELECT c.sex FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id WHERE m.office_code = 'state.governor' AND m.status = 'active'`,
  );
  return rows[0]?.sex ?? null;
}

/** O texto do ato (≤ 280), pelos templates `dir_templates_v1`. */
export async function actText(c: Omit<ActContext, 'actId' | 'eventId' | 'now'>): Promise<string> {
  const o = c.option;
  const p = o.params;
  const honorific = governorTitle(await governorSex(c.client));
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
      const lobbyist = (await politicalHolders(c.client, String(p.lobbyist)))[0] ?? { name: 'um deputado', office_kind: 'deputy' as const, sex: null };
      text = p.variant === 'conspiracy' ? conspiracyTipText(c.actor, lobbyist, honorific) : tipText(c.actor, lobbyist, bill, honorific);
      break;
    }
    case 'POL_CONSPIRE':
      text = conspireText(c.actor, ((p.target_names as string[] | undefined) ?? []).map((name) => ({ name })), honorific);
      break;
    case 'POL_ORDER_ATTACK':
      text = orderAttackText(c.actor, honorific);
      break;
    case 'POL_PROPOSE_BILL':
      text = proposeText(c.actor, String(p.title), Number(p.against_bill));
      break;
    case 'POL_LEAK':
      text = leakText(c.actor, p.fact as LeakFact, honorific, victimOf(p));
      break;
    case 'POL_THREATEN':
      text =
        p.variant === 'obstruct'
          ? threatSms(c.actor, honorific, { variant: 'obstruct', bill: bill && bill.number === Number(p.bill_number) ? bill : { number: Number(p.bill_number), title: String(p.bill_title ?? '') } })
          : threatSms(c.actor, honorific, { variant: 'cpi', fact: p.fact as LeakFact, victim: victimOf(p) });
      break;
    case 'POL_BETRAY':
      text =
        p.variant === 'vote'
          ? betrayVoteText(c.actor, p.position as 'yes' | 'no' | 'abstain', { number: Number(p.bill_number), title: String(p.bill_title) }, honorific)
          : leakText(c.actor, p.fact as LeakFact, honorific, victimOf(p));
      break;
    default:
      throw new Error(`diretor: ato ${o.kind} fora do catálogo das DIR-01 a DIR-05`);
  }
  return text.length > 280 ? `${text.slice(0, 279)}…` : text;
}

export interface ActEffects {
  /** Memórias gravadas (posição pública ou vazamento). */
  memories: number;
  /** Resultado do pedido de voto por deputado (lobby entre NPCs). */
  lobby: Record<string, string>;
  /** SMS ao governador, para enfileirar no fim da transação (null se não houve). */
  sms: EnqueueInput<'phone.send_message'> | null;
  /** Projeto aberto pelo contra-projeto (POL_PROPOSE_BILL). */
  bill?: { id: string; number: number } | null;
  /** Compromisso rompido (POL_BETRAY de voto). */
  broken?: string | null;
  /** Conspiração formada (POL_CONSPIRE). */
  conspiracy?: string | null;
  /** Contrato do atentado (POL_ORDER_ATTACK): a conspiração e o executor. */
  contract?: { conspiracy_id: string; executor_id: string } | null;
}

/** O ato torna público um fato (vazamento ou segredo): mexe na relação dos titulares do partido do governador. */
const publishes = (o: DirOption) => o.kind === 'POL_LEAK' || (o.kind === 'POL_BETRAY' && o.params.variant === 'secret');

/** Os titulares do partido do governador que gravam o custo do vazamento (fora o ator e o governador). */
async function governorPartyHolders(client: PoolClient, actorId: string, governorRef: string): Promise<Holder[]> {
  const gov = await governorNow(client);
  if (!gov) return [];
  return (await politicalHolders(client)).filter((h) => h.party.code === gov.party_code && h.citizen_id !== actorId && `citizen:${h.citizen_id}` !== governorRef);
}

/**
 * Passo 2 da ordem de travas (§10): numa chamada só, por id, o ator e todo cidadão que o ato vai
 * tocar: o alvo (o governador, nos atos contra ele), os deputados do lobby e, no vazamento, os
 * titulares do partido do governador. Nenhuma trava de cidadão é pega depois, aos poucos (o
 * `resolveCommitment` e o `publishFact` reencontram as mesmas linhas já travadas), então este passo
 * não fecha ciclo com uma conversa ou com o `verifyVote` (40P01). Chamado depois da escolha, antes
 * de gravar o ato. `extra`: outros cidadãos do mesmo passo (o governador e o chefe da segurança quando o
 * aviso de inteligência da conspiração pode sair, R2).
 */
export async function lockActCitizens(client: PoolClient, option: DirOption, actorId: string, extra: readonly string[] = []): Promise<void> {
  const ids = [actorId, ...extra];
  if (option.target_ref?.startsWith('citizen:')) ids.push(option.target_ref.slice('citizen:'.length));
  const targets = option.params.targets;
  if (Array.isArray(targets)) ids.push(...targets.map(String));
  // POL_ORDER_ATTACK: o executor e o intermediário (o evento `contracted` e a FK do executor).
  if (typeof option.params.executor_id === 'string') ids.push(option.params.executor_id);
  if (typeof option.params.intermediary_id === 'string') ids.push(option.params.intermediary_id);
  if (publishes(option)) ids.push(...(await governorPartyHolders(client, actorId, option.target_ref ?? '')).map((h) => h.citizen_id));
  await lockCitizens(client, ids);
}

/**
 * Torna público um fato que o ator sabe (POL_LEAK e o segredo do POL_BETRAY, §6.1): memória
 * `public:dir:<ato>` com o mesmo `moral_weight` em cada titular de cargo (fora o ator e quem já tem
 * memória da mesma causa: sem contagem dupla na reputação conhecida), e o custo na relação: os
 * titulares do partido do governador gravam `trust` −5 sobre quem vazou (o jogador não tem estado).
 */
async function publishFact(c: ActContext, text: string, cause: string): Promise<number> {
  const p = c.option.params;
  const governor = c.option.target_ref!;
  const factCause = String(p.fact_cause);
  let n = 0;
  const holders = (await politicalHolders(c.client)).filter((h) => h.citizen_id !== c.actor.citizen_id && `citizen:${h.citizen_id}` !== governor);
  const knew = new Set(
    (
      await c.client.query<{ c: string }>(`SELECT DISTINCT citizen_id AS c FROM memories WHERE caused_by = $1 AND citizen_id = ANY($2::uuid[])`, [
        factCause,
        holders.map((h) => h.citizen_id),
      ])
    ).rows.map((r) => r.c),
  );
  for (const h of holders) {
    if (knew.has(h.citizen_id)) continue;
    const r = await writeMemory(c.client, {
      citizen_id: h.citizen_id,
      kind: 'episodic',
      content: text,
      source: `public:${cause}`,
      importance: 6,
      subject_ref: governor as `citizen:${string}`,
      predicate: 'dir_leak',
      caused_by: cause,
      virtual_time: c.at.toISOString(),
      moral_weight: Number(p.moral_weight),
    });
    if (r.created) n++;
  }
  // Os titulares do partido já estão travados (lockActCitizens, antes do ato).
  const party = await governorPartyHolders(c.client, c.actor.citizen_id, governor);
  if (party.length > 0 && c.deps.rel.enabled) {
    for (const h of party) {
      await writeEntry(c.client, c.deps.rel, {
        subject: h.citizen_id,
        object: c.actor.citizen_id,
        kind: 'dir_leak',
        source: 'politics',
        idempotencyKey: `${cause}:trust:${h.citizen_id}`,
        causedBy: cause,
        at: c.at,
        delta: () => ({ affection: 0, trust: DIR_FORMULA.leakTrustPts * 1000, anger: 0, grudge: 0 }),
      });
    }
  }
  return n;
}

/** SMS do ator ao governador pelo canal da opção (pol_lobby, pol_collect, pol_threat). */
async function smsToGovernor(c: ActContext, text: string, cause: string): Promise<EnqueueInput<'phone.send_message'> | null> {
  if (!c.contact || !c.actor.phone) return null;
  const p = c.option.params;
  const key = `${cause}:sms`;
  const fresh = await recordProactive(c.client, {
    channel: String(p.channel),
    npcId: c.actor.citizen_id,
    toId: c.contact.citizen_id,
    subject: String(p.subject),
    text,
    commandKey: key,
    virtualTime: c.at,
    sentAt: c.now,
    causedBy: cause,
  });
  if (!fresh) return null;
  return {
    type: 'phone.send_message',
    payload: { from_number: c.actor.phone, to_citizenid: c.contact.citizenid, to_number: c.contact.phone, text },
    causedBy: cause,
    idempotencyKey: key,
    deadline: new Date(c.now.getTime() + PROACTIVE_DEADLINE_S * 1000),
  };
}

const karma = (c: ActContext, kind: string, weight: number, cause: string) =>
  c.deps.rel.enabled ? writeKarma(c.client, c.deps.rel, { actor: c.actor.citizen_id, kind, weight, idempotencyKey: `${cause}:karma`, causedBy: cause, at: c.at }) : Promise.resolve(false);

/**
 * Aplica o ato (o registro em political_acts já foi gravado pelo chamador).
 * `text` é a fala ou o SMS do ato (o do LLM, quando aprovado); `template` é o texto do template.
 * O fato público e as memórias (fala pública, vazamento, segredo) saem sempre do template (R1 da
 * revisão da #134, que mantém o R4 da #130): o texto do LLM nunca vira memória nem fato do mundo.
 */
export async function applyAct(c: ActContext, text: string, template: string = text): Promise<ActEffects> {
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
        content: template,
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

  if (o.kind === 'POL_LOBBY' || o.kind === 'POL_COLLECT') {
    out.sms = await smsToGovernor(c, text, cause);
    return out;
  }

  if (o.kind === 'POL_PROPOSE_BILL') {
    // O ciclo normal de votação (ADR 0011 §4.2): o projeto nasce com a causa do ato.
    // Recusa = nada fica gravado: o throw desfaz a avaliação inteira (o ato não conta no teto nem
    // trava o projeto com um contra-projeto fantasma) e o job refaz com o mundo de agora.
    const r = await proposeBillAsDeputy(c.client, c.deps.gov, { citizenId: c.actor.citizen_id, title: String(p.title), effects: p.effects, at: c.at, causedBy: cause });
    if (!r.ok) throw new Error(`diretor: contra-projeto recusado (${r.reason}); avaliação desfeita`);
    out.bill = { id: r.bill_id, number: r.number };
    return out;
  }

  if (o.kind === 'POL_LEAK') {
    out.memories = await publishFact(c, template, cause);
    await karma(c, 'leak', DIR_FORMULA.karma.leak, cause);
    return out;
  }

  if (o.kind === 'POL_THREATEN') {
    out.sms = await smsToGovernor(c, text, cause);
    await karma(c, 'threat', DIR_FORMULA.karma.threat, cause);
    return out;
  }

  if (o.kind === 'POL_BETRAY') {
    if (p.variant === 'vote') {
      // Só antecipa a quebra (§6.2): o acordo sai de A e a sessão vota pela S sem ele. O carma −4
      // (`commitment_broken`) sai do próprio resolveCommitment; nenhum voto é escrito aqui.
      // A contrapartida (o `appoint` que o governador devia ao traidor) cai junto: cancelada, sem
      // carma, e o POL_COLLECT só cobra compromisso aberto. Compromissos travados por id (§10, passo 4).
      const id = String(p.commitment_id);
      const counterpart = p.counterpart_id ? String(p.counterpart_id) : null;
      await c.client.query('SELECT 1 FROM commitments WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [counterpart ? [id, counterpart] : [id]]);
      // Já resolvido por outro caminho (sessão, saída do mandato): nada fica gravado (throw e rollback).
      if (!(await resolveCommitment(c.client, c.deps.rel, { commitmentId: id, outcome: 'broken', verifiedBy: cause, at: c.at }))) {
        throw new Error('diretor: o acordo a romper já não está aberto; avaliação desfeita');
      }
      out.broken = id;
      if (counterpart) await resolveCommitment(c.client, c.deps.rel, { commitmentId: counterpart, outcome: 'cancelled', verifiedBy: cause, at: c.at });
      return out;
    }
    out.memories = await publishFact(c, template, cause);
    await karma(c, 'broken', DIR_FORMULA.karma.broken, cause);
    return out;
  }

  if (o.kind === 'POL_CONSPIRE') {
    // Os convidados e o governador já estão travados (lockActCitizens: params.targets e target_ref).
    // O convite é o próprio ato: o gatilho `act:<id>` leva cada convidado ao pol_eval dele.
    out.conspiracy = await formConspiracy(c.client, {
      actId: c.actId,
      leaderId: c.actor.citizen_id,
      targetRef: o.target_ref!,
      invitees: ((p.targets as string[] | undefined) ?? []).map(String),
      at: c.at,
    });
    await karma(c, 'conspire', DIR_FORMULA.karma.conspire, cause);
    return out;
  }

  if (o.kind === 'POL_ORDER_ATTACK') {
    // §6.3: a conspiração `armed` vira `contracted` com o executor; o pagamento é um job próprio depois
    // do COMMIT (dir_contract_pay, pelo ledger) e as tentativas vêm dele (pol_strike). Nenhum dinheiro
    // se move aqui. Já não `armed` (abortada, outro contrato): throw e a avaliação inteira é desfeita.
    const ok = await contractConspiracy(c.client, {
      conspiracyId: String(p.conspiracy_id),
      actId: c.actId,
      executorId: String(p.executor_id),
      intermediaryId: String(p.intermediary_id),
      cents: Number(p.cents),
      at: c.at,
      now: c.now,
    });
    if (!ok) throw new Error('diretor: a conspiração do atentado já não está armada; avaliação desfeita');
    await karma(c, 'attack', DIR_FORMULA.karma.attack, cause);
    await c.client.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
       VALUES ($1, $2, 'dir_contract_pay', $3, $4) ON CONFLICT DO NOTHING`,
      [`dir_contract_pay:${c.actId}`, c.actor.citizen_id, c.at, cause],
    );
    out.contract = { conspiracy_id: String(p.conspiracy_id), executor_id: String(p.executor_id) };
    return out;
  }

  // POL_TIP: o próprio ato é o assunto da assessoria (gov_briefing, `dir:<ato>`).
  return out;
}
