// Atos da fala no commit do turno (ADR 0010 §5, §8.1). Roda na 3ª transação do turno (#51),
// depois do Validator e ANTES de selectReply/assertSendable e do INSERT da decisão:
//   social_acts → relationship_entries/estado → karma_entries → memórias → faixas do tom
//   (decision.reply_facts.tone) → R-REL-01 → pergunta/resposta social.
// A IA só propõe (ParsedTurn.social_acts); a regra confirma (léxico, padrão fixo ou pergunta de
// confirmação ao jogador), confere o objeto contra o mundo (R-REL-02) e decide o efeito.
// Travas: o cidadão NPC já está travado (readNpcSnapshot FOR UPDATE); daqui só o par NPC → falante.
import type { PoolClient } from '../../db.js';
import {
  ACT_RULES,
  LEXICAL_ACTS,
  OBJECT_ACTS,
  PROMISE_WHAT_QUESTION,
  SOCIAL_LEXICON_VERSION,
  socialPatternsVersion,
  checkSocialObject,
  classifySocial,
  confirmAct,
  confirmationQuestion,
  extractMoneyCents,
  isAffirmative,
  normalizeActs,
  normalizeText,
  NEUTRAL_TONE,
  SocialObject,
  type BillFact,
  type Decision,
  type DetectedAct,
  type ParsedTurn,
  type PublicRole,
  type SocialAct,
  type SocialActKind,
  type SocialAnswer,
  type SocialRejection,
  type SocialWorldFacts,
} from '../agent/index.js';
import { writeMemory } from '../memory/index.js';
import type { RelConfig } from './config.js';
import { actDelta, MILLI, type Axes } from './math.js';
import { createCommitment } from './commitments.js';
import type { PoliticsPort } from './politics.js';
import { ensureRulesVersion, readTone, writeEntry, writeKarma } from './repository.js';

const HOUR_MS = 3_600_000;
const lexiconVersion = (gov: boolean) => `${SOCIAL_LEXICON_VERSION}+${socialPatternsVersion(gov)}`;

// Lista FECHADA de títulos (revisão do #68): nada de "agente", "cabo", "soldado", "guarda" ou
// "fiscal" soltos ("agente de viagens", "cabo eleitoral", "guarda-volumes", "fiscal de loja").
// TODO(ADR 0009): trocar pelos códigos de ocupação policiais/públicos quando o 0009 entrar.
const POLICE_RE =
  /^(?:policial(?: (?:militar|civil|federal|rodoviario|penal))?|policia (?:militar|civil|federal)|delegad[oa](?: de policia)?|xerife|investigador[a]? de policia|agente de policia(?: federal)?|escrivao de policia|guarda (?:municipal|civil)(?: metropolitan[oa])?|(?:soldado|cabo|sargento|tenente|capitao|major|coronel) (?:da )?(?:pm|policia militar))$/;
const OFFICIAL_RE =
  /^(?:juiz[a]?(?: de direito)?|desembargador[a]?|promotor[a]?(?: de justica)?|vereador[a]?|deputad[oa](?: estadual| federal)?|senador[a]?|prefeit[oa]|vice-prefeit[oa]|governador[a]?|vice-governador[a]?|secretari[oa] (?:municipal|estadual|de estado)(?: [a-z ]+)?|ministr[oa](?: de estado)?|fiscal (?:da prefeitura|de obras|de tributos|da receita|sanitari[oa]|municipal|estadual)|auditor[a]? fiscal|servidor[a]? public[oa]|chefe de gabinete)$/;

/** Função pública pela ocupação vigente (ADR 0009 ainda não está no main: título da ocupação). */
export function publicRoleOf(titles: readonly string[]): PublicRole {
  const norm = titles.map((t) => normalizeText(t).replace(/[^a-z -]/g, '').replace(/\s+/g, ' ').trim());
  if (norm.some((t) => POLICE_RE.test(t))) return 'police';
  if (norm.some((t) => OFFICIAL_RE.test(t))) return 'official';
  return null;
}

/** Provocação confirmada (ADR 0013 §4.2): insulto ou ameaça do jogador ao NPC, no turno. */
export interface ProvocationEvent {
  npcId: string;
  speakerId: string;
  speakerQboxId: string | null;
  act: 'insult' | 'threat';
  /** Intensidade aplicada (já com o teto e a corroboração). */
  intensity: number;
  /** `msg:<id>` do evento do turno. */
  eventId: string;
  at: Date;
}

/** Gancho da agressão autônoma; roda na transação do turno (quem injeta cuida de SAVEPOINT e de erro). */
export type ProvocationHook = (client: PoolClient, e: ProvocationEvent) => Promise<void>;

export interface SocialTurnInput {
  eventId: string;
  npcId: string;
  speakerId: string;
  /** Como o NPC chama o falante (memórias por template). */
  speakerLabel: string;
  text: string;
  turn: ParsedTurn;
  decision: Decision;
  at: Date;
  /** ingest_seq do phone.message.inbound deste turno (janela da pergunta de confirmação). */
  ingestSeq: string;
  /**
   * Número do NPC (a janela conta só mensagens do jogador para o MESMO NPC). Null: NPC sem número
   * (conversa presencial), e a janela conta pelo UUID (to_citizen_id).
   */
  npcPhone: string | null;
  speakerQboxId: string | null;
  /**
   * Há oferta VIVA deste NPC a este jogador (ADR 0004 §4.6): o "sim" é da oferta, nunca da
   * pergunta social, e o NPC não abre pergunta social enquanto ela estiver de pé.
   */
  liveOffer?: boolean;
}

interface ActRow {
  key: string;
  n: number;
  act: SocialActKind;
  proposed: number;
  applied: number;
  confirmed: boolean;
  via: 'lexicon' | 'pattern' | 'question' | null;
  status: 'applied' | 'registered' | 'awaiting_confirmation';
  reason: SocialRejection | 'not_asked' | 'offer_pending' | 'daily_cap' | 'disabled' | 'no_effect' | null;
  object?: SocialObject;
  confirmsActId?: string;
}

const MEMORY_TEXT: Partial<Record<SocialActKind, (label: string) => string>> = {
  threat: (l) => `${l} me ameaçou.`,
  offer_bribe: (l) => `${l} me ofereceu dinheiro em troca de um favor do cargo.`,
  pressure_arrest: (l) => `${l} me pressionou para prender alguém sem base.`,
};

const ANSWER: Partial<Record<SocialActKind, SocialAnswer>> = {
  offer_bribe: 'bribe_refused',
  pressure_arrest: 'pressure_refused',
  promise: 'noted',
  offer_appointment: 'noted_political',
  offer_amendment: 'noted_political',
  ask_support: 'noted_political',
};

/** Fatos do mundo para o R-REL-02, lidos nesta transação e entregues prontos à função pura. */
async function worldFacts(
  client: PoolClient,
  npcId: string,
  speakerId: string,
  amounts: number[],
  objects: Array<SocialObject | undefined>,
  politics?: PoliticsPort,
): Promise<SocialWorldFacts> {
  const occ = await client.query<{ title: string }>('SELECT title FROM occupations WHERE citizen_id = $1 AND valid_to IS NULL', [npcId]);
  const places = new Set<string>();
  const tasks = new Map<string, { debtor_is_assignee: boolean }>();
  const persons = new Map<string, string>();
  for (const o of objects) {
    if (o?.kind === 'meet') {
      const { rowCount } = await client.query(
        `SELECT 1 FROM places p WHERE lower(p.name) = $1 OR EXISTS (SELECT 1 FROM place_aliases a WHERE a.place_id = p.id AND a.alias_norm = $1) LIMIT 1`,
        [o.place],
      );
      if (rowCount) places.add(o.place);
    }
    if (o?.kind === 'deliver_task') {
      const t = await client.query<{ assignee_citizen_id: string | null }>('SELECT assignee_citizen_id FROM tasks WHERE id = $1', [o.task_id]);
      if (t.rows[0]) tasks.set(o.task_id, { debtor_is_assignee: t.rows[0].assignee_citizen_id === speakerId });
    }
    if (o?.kind === 'arrest') {
      const { rows: who } = await client.query<{ label: string }>(
        `SELECT btrim(first_name || ' ' || coalesce(last_name, '')) AS label FROM citizens WHERE status = 'alive' AND kind = 'npc'
            AND (translate(lower(first_name), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') = $1
              OR translate(lower(coalesce(last_name, '')), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') = $1) ORDER BY id LIMIT 1`,
        [o.person],
      );
      // Na pergunta vai só o primeiro nome do cadastro, com a grafia dele ("Zé", não "ze").
      if (who[0]) persons.set(o.person, who[0].label.split(' ')[0]!);
    }
  }
  // Fase 5 (ADR 0011): projetos e cargos pela porta do governo; sem ela, nenhum existe.
  const pol = politics ? await politics.facts(client, speakerId, objects) : null;
  return {
    target_public_role: publicRoleOf(occ.rows.map((r) => r.title)),
    message_amounts_cents: amounts,
    gov: politics !== undefined,
    ...(pol ? { speaker_is_deputy: pol.speaker_is_deputy } : {}),
    bill: (ref): BillFact | null => pol?.bill(ref) ?? null,
    office: (text) => pol?.office(text) ?? null,
    place_known: (t) => places.has(t),
    task: (id) => tasks.get(id) ?? null,
    person_known: (p) => persons.has(p),
    person_label: (p) => persons.get(p),
  };
}

/** O que o lobby do turno decidiu, por projeto e posição (a função S já gravou ou negou o voto). */
export interface LobbyResult {
  answer: 'support_accepted' | 'support_refused';
  bill_ref: string;
  position: 'yes' | 'no' | 'abstain';
}

const POLITICAL_POSITION: Partial<Record<string, 'yes' | 'no'>> = { obstruct: 'no', delay: 'no', support: 'yes' };

/**
 * Turno com pedido político e atos confirmados. O lobby (a função S, que já gravou ou negou o
 * compromisso de voto) vale para o voto do deputado QUANDO é sobre o mesmo projeto e a mesma posição
 * do pedido político: aí a resposta política passa a dizer o mesmo (aceite = comprometeu o voto;
 * recusa = a conta do voto não fecha). Lobby sobre outro projeto, ou na posição contrária, não mexe na
 * resposta política. A recusa a suborno ou a pressão confirmados vai junto da resposta política; as
 * outras respostas sociais, não.
 */
export function withPoliticalAnswer(d: Decision, lobbies: readonly LobbyResult[], answer: SocialAnswer | undefined): Decision {
  let political = d.reply_facts.political!;
  let out: Decision = d;
  const position = POLITICAL_POSITION[political.action];
  const lobby =
    political.role === 'deputy' && political.bill_number !== undefined && position
      ? lobbies.findLast((l) => l.bill_ref === String(political.bill_number) && l.position === position)?.answer
      : undefined;
  if (lobby) {
    const accepted = lobby === 'support_accepted';
    const { why: _why, choice_reason: _r, counterpart: _c, ...rest } = political;
    political = accepted
      ? { ...rest, answer: 'accepted', option: 'commit', chosen_by: 'regra' }
      : { ...rest, answer: 'refused', option: 'refuse', chosen_by: 'regra', why: 'vote' };
    if (d.primary_intent === 'POLITICAL_REQUEST') {
      const reasons = d.reasons.filter((r) => r !== 'R20_POLITICAL_REFUSED');
      out = accepted ? { ...d, outcome: 'accept', reasons } : { ...d, outcome: 'decline', reasons: [...reasons, 'R20_POLITICAL_REFUSED'] };
    }
  }
  const keep = answer === 'bribe_refused' || answer === 'pressure_refused' ? { social: { answer } } : {};
  const { social: _s, ...facts } = out.reply_facts;
  return { ...out, reply_facts: { ...facts, political, ...keep } };
}

export class SocialActRules {
  constructor(
    private readonly cfg: RelConfig,
    private readonly onProvocation?: ProvocationHook,
    /** Projetos, cargos e o aceite do lobby (ADR 0011); só com LW_GOV_ENABLED. */
    private readonly politics?: PoliticsPort,
  ) {}

  /**
   * Aplica os atos do turno e devolve a decisão com o tom (e, se for o caso, R-REL-01 e a
   * pergunta/resposta social). Idempotente pelas chaves `msg:<id>:act:<n>`; o reprocessamento
   * do mesmo evento nem chega aqui (agent_decisions é único por evento).
   */
  async apply(client: PoolClient, input: SocialTurnInput): Promise<Decision> {
    const { eventId, npcId, speakerId, at } = input;
    const causedBy = `msg:${eventId}`;
    // Versão das regras antes de qualquer par (§8.3): a trava consultiva nunca espera segurando par.
    // A mesma versão vale para todas as escritas do turno (uma leitura só, não uma por escrita).
    const rulesVersion = await ensureRulesVersion(client, this.cfg.rules);
    const detected = classifySocial(input.text, { gov: this.politics !== undefined });
    const proposals = normalizeActs(input.turn.social_acts ?? []);
    const rows: ActRow[] = [];
    let question: string | undefined;
    let answer: SocialAnswer | undefined;
    // Turno com pedido político: a resposta é a do pedido. Nenhum ato vira pergunta de confirmação
    // (um "sim" depois confirmaria algo que ninguém perguntou): os que precisariam dela ficam not_asked.
    const politicalTurn = input.decision.reply_facts.political !== undefined;

    // 1) Resposta a uma pergunta de confirmação pendente ("sim" na próxima mensagem ao MESMO NPC).
    // Com oferta viva do mesmo NPC, o "sim" é da oferta (ADR 0004): a pendência social nem é lida.
    const pending = input.liveOffer ? null : await this.pendingConfirmation(client, input);
    if (pending && isAffirmative(input.text)) {
      const facts = await worldFacts(client, npcId, speakerId, pending.amounts, [pending.object], this.politics);
      // R-REL-02 de novo, contra o mundo DESTE instante (o projeto pode ter saído de votação).
      const check = checkSocialObject(pending.act, pending.object, facts);
      const capped = check.ok && pending.act === 'pressure_arrest' && (await this.overDailyCap(client, speakerId, at));
      rows.push({
        key: `${causedBy}:confirm:${pending.id}`,
        n: 0,
        act: pending.act,
        proposed: pending.intensity,
        applied: check.ok && !capped ? Math.min(pending.intensity, ACT_RULES[pending.act].cap) : 0,
        confirmed: check.ok && !capped,
        via: check.ok && !capped ? 'question' : null,
        status: check.ok && !capped ? 'applied' : 'registered',
        reason: check.ok ? (capped ? 'daily_cap' : null) : check.reason,
        ...(pending.object ? { object: pending.object } : {}),
        confirmsActId: pending.id,
      });
    }

    // 2) Atos propostos nesta mensagem.
    if (proposals.length > 0) {
      const confirmations = proposals.map((p) => confirmAct(p, detected));
      const facts = await worldFacts(client, npcId, speakerId, extractMoneyCents(input.text), confirmations.map((c) => c.object), this.politics);
      let asked = false;
      for (const [n, p] of proposals.entries()) {
        const conf = confirmations[n]!;
        // Desligado (§10: só registra) ou com oferta viva, nunca pergunta: o ato fica not_asked.
        const mayAsk = this.cfg.enabled && !input.liveOffer && !politicalTurn;
        const row = await this.classify(client, n, p, conf, facts, causedBy, speakerId, at, asked || !mayAsk);
        if (!mayAsk && row.reason === 'not_asked' && !politicalTurn) row.reason = this.cfg.enabled ? 'offer_pending' : 'disabled';
        if (row.status === 'awaiting_confirmation') {
          asked = true;
          const person = row.object?.kind === 'arrest' ? facts.person_label?.(row.object.person) : undefined;
          question = confirmationQuestion(p.act, row.object, person ? { person } : {});
        }
        if (mayAsk && p.act === 'promise' && row.reason === 'no_object' && !question) question = PROMISE_WHAT_QUESTION;
        rows.push(row);
      }
    }

    if (!this.cfg.enabled) {
      for (const r of rows) {
        if (r.status === 'applied') Object.assign(r, { status: 'registered', applied: 0, reason: 'disabled' });
      }
    }

    // 3) social_acts → par → carma → memórias (nesta ordem, mesma transação).
    const lobbyAsks: ActRow[] = [];
    let offeredOffice: string | undefined;
    for (const r of rows) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO social_acts (idempotency_key, inbound_event_id, speaker_id, target_id, act, n, intensity_proposed, intensity_applied,
                                  confirmed, confirmed_via, status, rejected_reason, object, confirms_act_id, parser, lexicon_version,
                                  applied_virtual, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [r.key, eventId, speakerId, npcId, r.act, r.n, r.proposed, r.applied, r.confirmed, r.via, r.status, r.reason,
          r.object ? JSON.stringify(r.object) : null, r.confirmsActId ?? null, input.turn.parser, lexiconVersion(this.politics !== undefined), at, causedBy],
      );
      if (!ins.rows[0] || r.status !== 'applied') continue;
      if (r.applied > 0 && hasEffect(r.act)) {
        const repeat = await this.repeatFactor(client, speakerId, npcId, r.act, eventId, at);
        // O teto só corta afeto positivo: ato sem afeto positivo não precisa da soma da janela.
        const capLeft = (ACT_RULES[r.act].effect.affection ?? 0) > 0 ? await this.positiveCapLeft(client, npcId, speakerId, at) : Infinity;
        await writeEntry(client, this.cfg, {
          rulesVersion,
          subject: npcId,
          object: speakerId,
          kind: r.act,
          source: 'speech',
          idempotencyKey: `${r.key}:eff:${npcId}:${speakerId}`,
          causedBy,
          at,
          delta: (cur, temp) => capPositive(actDelta(r.act, r.applied, repeat, temp, cur), capLeft),
        });
      }
      if (r.confirmed) {
        await writeKarma(client, this.cfg, { actor: speakerId, kind: r.act, weight: ACT_RULES[r.act].karma, idempotencyKey: `${r.key}:karma`, causedBy, at, rulesVersion });
        // Promessa confirmada com objeto conferido → compromisso (§6): credor = NPC, devedor = quem
        // prometeu. Depois do par e do carma, na ordem do §8.1 (social_acts → par → carma →
        // commitments → memórias).
        if (r.act === 'promise' && r.object && this.cfg.enabled) {
          await createCommitment(client, this.cfg, {
            creditor: npcId,
            debtor: speakerId,
            object: r.object,
            idempotencyKey: `${r.key}:commitment`,
            causedBy,
            at,
            debtorLabel: input.speakerLabel,
            eventId,
          });
        }
        const text = MEMORY_TEXT[r.act];
        if (text) await this.moralMemory(client, input, r, text(input.speakerLabel));
        if (this.onProvocation && (r.act === 'insult' || r.act === 'threat') && r.applied > 0) {
          await this.onProvocation(client, {
            npcId,
            speakerId,
            speakerQboxId: input.speakerQboxId,
            act: r.act,
            intensity: r.applied,
            eventId: causedBy,
            at,
          });
        }
        if (OBJECT_ACTS.has(r.act)) answer = ANSWER[r.act] ?? answer;
        if (r.act === 'ask_support' && r.object?.kind === 'vote') lobbyAsks.push(r);
        if (r.act === 'offer_appointment' && r.object?.kind === 'appoint') offeredOffice = r.object.office;
      }
    }

    // 3b) Lobby (ADR 0011 §4.3): o pedido de voto confirmado, com o objeto conferido, é decidido
    // pela MESMA função S da sessão, com o acordo proposto já incluído. A IA não decide nada.
    const lobbies: LobbyResult[] = [];
    if (this.politics && this.cfg.enabled) {
      for (const r of lobbyAsks) {
        if (r.object?.kind !== 'vote') continue;
        const out = await this.politics.lobby(client, {
          deputyId: npcId,
          speakerId,
          speakerLabel: input.speakerLabel,
          bill_ref: r.object.bill_ref,
          position: r.object.position,
          ...(offeredOffice ? { offerOffice: offeredOffice } : {}),
          key: r.key,
          causedBy,
          eventId,
          at,
        });
        const res = out === 'accepted' ? 'support_accepted' : out === 'refused' ? 'support_refused' : undefined;
        if (res) {
          answer = res;
          lobbies.push({ answer: res, bill_ref: r.object.bill_ref, position: r.object.position });
        }
      }
    }

    // 4) Tom depois dos atos, R-REL-01 e a parte social da resposta.
    const tone = this.cfg.enabled ? await readTone(client, this.cfg, npcId, speakerId, at) : NEUTRAL_TONE;
    let d: Decision = { ...input.decision, reply_facts: { ...input.decision.reply_facts, tone } };
    if (this.cfg.enabled && this.cfg.upsetDecline && tone.anger === 'furious') d = upsetDecline(d, input.turn);
    // Pedido político respondido pela regra do cargo: a pergunta/resposta social não toma o lugar dele.
    if (d.reply_facts.political) return withPoliticalAnswer(d, lobbies, answer);
    if (question) {
      d = { ...d, reply_facts: { ...d.reply_facts, social: { question } } };
      if (d.outcome === 'reply_only') d = { ...d, outcome: 'clarify', clarify: ['intent'] };
    } else if (answer && d.outcome === 'reply_only' && !d.offer_resolution && !d.offer_acceptance) {
      d = { ...d, reply_facts: { ...d.reply_facts, social: { answer } } };
    }
    return d;
  }

  private async classify(
    client: PoolClient,
    n: number,
    p: SocialAct,
    conf: ReturnType<typeof confirmAct>,
    facts: SocialWorldFacts,
    causedBy: string,
    speakerId: string,
    at: Date,
    asked: boolean,
  ): Promise<ActRow> {
    const base = { key: `${causedBy}:act:${n}`, n, act: p.act, proposed: p.intensity, ...(conf.object ? { object: conf.object } : {}) };
    const cap = ACT_RULES[p.act].cap;
    if (LEXICAL_ACTS.has(p.act)) {
      // Sem corroboração do léxico: intensidade 1 no par, sem carma (§5.3).
      const applied = Math.min(p.intensity, cap, conf.corroboration);
      return { ...base, applied, confirmed: conf.confirmed, via: conf.via, status: 'applied', reason: null };
    }
    if (!OBJECT_ACTS.has(p.act)) return { ...base, applied: 0, confirmed: false, via: null, status: 'registered', reason: 'no_effect' };
    const check = checkSocialObject(p.act, conf.object, facts);
    if (!check.ok) return { ...base, applied: 0, confirmed: false, via: null, status: 'registered', reason: check.reason };
    if (conf.confirmed) {
      if (p.act === 'pressure_arrest' && (await this.overDailyCap(client, speakerId, at))) {
        return { ...base, applied: 0, confirmed: false, via: null, status: 'registered', reason: 'daily_cap' };
      }
      return { ...base, applied: Math.min(p.intensity, cap, conf.corroboration), confirmed: true, via: conf.via, status: 'applied', reason: null };
    }
    // Só a IA viu: uma pergunta fechada por mensagem, sobre o 1º ato na ordem normalizada (§5.4).
    if (asked) return { ...base, applied: 0, confirmed: false, via: null, status: 'registered', reason: 'not_asked' };
    return { ...base, applied: 0, confirmed: false, via: null, status: 'awaiting_confirmation', reason: null };
  }

  /**
   * Pendência da pergunta de confirmação: a linha 'awaiting_confirmation' mais recente deste
   * falante para ESTE NPC, ainda sem resposta, criada por uma mensagem do jogador a ESTE NPC que
   * está dentro da janela (LW_REL_CONFIRM_WINDOW_MSGS mensagens do jogador para o mesmo NPC,
   * contando a atual). Mensagens a outros NPCs não contam nem confirmam.
   */
  private async pendingConfirmation(
    client: PoolClient,
    input: SocialTurnInput,
  ): Promise<{ id: string; act: SocialActKind; intensity: number; object?: SocialObject; amounts: number[] } | null> {
    const { rows } = await client.query<{ id: string; act: SocialActKind; intensity_proposed: number; object: unknown; ingest_seq: string }>(
      `SELECT s.id, s.act, s.intensity_proposed, s.object, e.ingest_seq
         FROM social_acts s JOIN world_events e ON e.id = s.inbound_event_id
        WHERE s.status = 'awaiting_confirmation' AND s.target_id = $1 AND s.speaker_id = $2
          AND s.applied_virtual > $3 AND s.applied_virtual <= $4
          AND NOT EXISTS (SELECT 1 FROM social_acts c WHERE c.confirms_act_id = s.id)
        ORDER BY s.id DESC LIMIT 1`,
      [input.npcId, input.speakerId, new Date(input.at.getTime() - this.cfg.confirmWindowH * HOUR_MS), input.at],
    );
    const p = rows[0];
    if (!p || BigInt(p.ingest_seq) >= BigInt(input.ingestSeq)) return null;
    const key = input.npcPhone ? 'to_number' : 'to_citizen_id';
    const { rows: between } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM world_events
        WHERE type = 'phone.message.inbound' AND payload->>'${key}' = $1 AND payload->>'from_citizenid' = $2
          AND ingest_seq > $3 AND ingest_seq <= $4`,
      [input.npcPhone ?? input.npcId, input.speakerQboxId ?? '', p.ingest_seq, input.ingestSeq],
    );
    if (Number(between[0]!.n) > this.cfg.confirmWindowMsgs) return null;
    const obj = p.object === null ? undefined : SocialObject.safeParse(p.object);
    if (obj && !obj.success) return null;
    const object = obj?.data;
    const amounts = object && (object.kind === 'pay' || object.kind === 'bribe') && object.amount_cents !== undefined ? [object.amount_cents] : [];
    return { id: p.id, act: p.act, intensity: p.intensity_proposed, ...(object ? { object } : {}), amounts };
  }

  private async overDailyCap(client: PoolClient, speakerId: string, at: Date): Promise<boolean> {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM social_acts
        WHERE speaker_id = $1 AND act = 'pressure_arrest' AND status = 'applied' AND applied_virtual > $2 AND applied_virtual <= $3`,
      [speakerId, new Date(at.getTime() - 24 * HOUR_MS), at],
    );
    return Number(rows[0]!.n) >= this.cfg.pressureArrestMaxPerDay;
  }

  /** Retorno decrescente (§5.3): fator^n, n = atos iguais do mesmo falante ao mesmo NPC na janela. */
  private async repeatFactor(client: PoolClient, speakerId: string, npcId: string, act: SocialActKind, eventId: string, at: Date): Promise<number> {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM social_acts
        WHERE speaker_id = $1 AND target_id = $2 AND act = $3 AND status = 'applied' AND intensity_applied > 0
          AND inbound_event_id <> $4 AND applied_virtual > $5 AND applied_virtual <= $6`,
      [speakerId, npcId, act, eventId, new Date(at.getTime() - this.cfg.actWindowH * HOUR_MS), at],
    );
    const n = Number(rows[0]!.n);
    const polarity = ACT_RULES[act].polarity;
    const factor = polarity === 'positive' ? this.cfg.repeatFactorPos : this.cfg.repeatFactorNeg;
    return Math.pow(factor, n);
  }

  /** Teto de afeto positivo por par e janela (§5.3), em milésimos ainda disponíveis. */
  private async positiveCapLeft(client: PoolClient, npcId: string, speakerId: string, at: Date): Promise<number> {
    const { rows } = await client.query<{ s: string | null }>(
      `SELECT sum(d_affection) AS s FROM relationship_entries
        WHERE subject_id = $1 AND object_id = $2 AND source = 'speech' AND d_affection > 0 AND applied_virtual > $3`,
      [npcId, speakerId, new Date(at.getTime() - this.cfg.actWindowH * HOUR_MS)],
    );
    return Math.max(0, this.cfg.positiveCap * MILLI - Number(rows[0]!.s ?? 0));
  }

  /** Memória do alvo para ato com peso moral (§7.2: moral_weight na unidade do carma). */
  private async moralMemory(client: PoolClient, input: SocialTurnInput, r: ActRow, content: string): Promise<void> {
    const res = await writeMemory(client, {
      citizen_id: input.npcId,
      kind: 'episodic',
      content,
      source: `conversation:${input.eventId}`,
      importance: 6,
      subject_ref: `citizen:${input.speakerId}`,
      predicate: `social_act_${r.n}`,
      caused_by: `msg:${input.eventId}`,
      virtual_time: input.at.toISOString(),
      moral_weight: ACT_RULES[r.act].karma,
    });
    void res;
  }
}

function hasEffect(act: SocialActKind): boolean {
  return Object.keys(ACT_RULES[act].effect).length > 0;
}

function capPositive(d: Axes, left: number): Axes {
  return d.affection > 0 ? { ...d, affection: Math.min(d.affection, left) } : d;
}

/** R-REL-01 (§8.1): com raiva `furious`, recusa pedidos não urgentes (motivo R16_UPSET). */
function upsetDecline(d: Decision, turn: ParsedTurn): Decision {
  if (d.outcome !== 'accept' || d.plan.length === 0 || d.job_action || d.cancel || d.offer_acceptance) return d;
  if (turn.intents.some((i) => i.urgency === 'high' || i.urgency === 'emergency')) return d;
  const { plan: _plan, ...rest } = d;
  void _plan;
  return { ...rest, outcome: 'decline', reasons: ['R16_UPSET'], plan: [] };
}

export type { DetectedAct };
