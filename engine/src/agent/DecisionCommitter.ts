// Turno do agente (ADR 0004 §4): InboundRouter → ContextAssembler → IntentParser →
// IntentResolver → Validator → DecisionCommitter → resposta.
//
// O turno NÃO roda na transação do evento (pendência do C3, PER-04): a ingestão só grava o
// phone.message.inbound e acorda o AgentTurnWorker (src/agent/TurnWorker.ts), que chama
// processInbound fora dela. Fases de um turno:
//   1. preparo (transação curta): roteia o número, deduplica, confere a ordem do NPC e monta o
//      contexto só com o que o NPC sabe;
//   2. parse FORA de transação (o LLM pode levar segundos sem segurar conexão nem lock);
//   3. decisão (1 transação): relê o estado do NPC com FOR UPDATE, valida e grava decisão,
//      tarefas, memórias e evento de domínio. Nenhum comando sai aqui além dos do TaskEngine;
//   4. resposta (2ª transação, idempotente por 'decision:<id>:reply'): compõe o texto a partir
//      da decisão GRAVADA e marca replied_at. Se o motor cair entre 3 e 4, o worker vê a decisão
//      sem resposta e a compõe de novo, sem reparsear.
//
// IA propõe, regras validam: o parser só devolve intenções; o Validator (puro) decide; este
// módulo só grava o que a Decision mandou. Recusa/pergunta = zero tarefas e zero comandos
// físicos (só a resposta phone.send_message).
import { createHash, randomUUID } from 'node:crypto';
import { errorFingerprint } from '../observability/error-fingerprint.js';
import type { Logger } from 'pino';
import { commandPayloadSchemas, type EventPayload } from '../bridge/contract.js';
import type { VirtualClock } from '../clock/clock.js';
import { classifyTone, sanitizeCaption, type ReplyChannel, type SpeechTone } from '../domain/agent/reply/speech.js';
import { enqueueCommand, InvalidCommandError, logEnqueued, type EnqueueInput } from '../commands/outbox.js';
import { isRetryableTxError, withTransaction, type Pool, type PoolClient } from '../db.js';
import {
  DEFAULT_VALIDATOR_CONFIG,
  RuleBasedIntentParser,
  politicalDecisionWords,
  reasonWords,
  selectReply,
  safeLabel,
  splitMeta,
  type ImmersionMetricsSink,
  validate,
  type AgentContext,
  type Decision,
  type IntentParser,
  type ParsedTurn,
  type ValidatorConfig,
  finalizeReply,
  templateOnly,
  templateReply,
  type ComposedReplyRecord,
  type ReplyMetricsSink,
  type ReplySpeaker,
  type ReplyTextComposer,
  type PoliticalChoice,
  type PoliticalChooser,
} from '../domain/agent/index.js';
import type { NpcSnapshot } from '../domain/agent/validate/types.js';
import { publicRelationship } from '../domain/government/fame.js';
import type { ReplyVoice } from '../domain/agent/reply/voice.js';
import { writeMemory } from '../domain/memory/index.js';
import { DEFAULT_REL_CONFIG, type RelConfig } from '../domain/relations/config.js';
import type { PoliticsPort } from '../domain/relations/politics.js';
import { SocialActRules, type ProvocationHook } from '../domain/relations/SocialActRules.js';
import { eventDelta } from '../domain/relations/math.js';
import { readTone, writeEntry } from '../domain/relations/repository.js';
import { NEUTRAL_TONE, type Tone } from '../domain/agent/social/tone.js';
import type { TaskEngine } from '../tasks/TaskEngine.js';
import { readCivic, regardOf, type CivicRead } from './civic.js';
import { applyPoliticalEffects, choiceInput, messageRegard, withPoliticalStance } from './politicalTurn.js';
import { readWorldBrief } from './worldBrief.js';
import { DEFAULT_BRIEF_CAP } from '../domain/agent/perception/brief.js';
import {
  BasicContextAssembler,
  DEFAULT_MEMORY_CONTEXT,
  type ContextAssembler,
  type MemoryContextConfig,
} from './ContextAssembler.js';
import { IntentResolver } from './IntentResolver.js';
import { readReplyContext } from './ReplyContext.js';
import type { TurnDelegate, TurnDelegation } from './delegation.js';
import { applyOfferEffects, loadPendingOffers } from './offers.js';
import { readNpcSnapshot, readRequesterSnapshot } from './snapshot.js';
import type { FillerPlanner } from './filler.js';
import { afterFiller, toneAfterFiller, type FillerSpoken } from '../domain/agent/reply/filler.js';

/** Classe da chave do advisory lock por NPC (forma de 2 chaves: não colide com as de 1 chave). */
const NPC_LOCK_CLASS = 4100;
/** Classe do advisory lock por evento de entrada: um turno por evento, em qualquer instância. */
export const INBOUND_LOCK_CLASS = 4101;

/**
 * Condição SQL "este phone.message.inbound (alias e) ainda não foi processado": sem decisão e
 * sem marcador terminal (agent.inbound_ignored / agent.turn_failed). É a definição da fila
 * reconstruível a partir de world_events (usa os índices da 0025).
 */
export const PENDING_INBOUND_SQL = `
  NOT EXISTS (SELECT 1 FROM agent_decisions d WHERE d.inbound_event_id = e.id)
  AND NOT EXISTS (
    SELECT 1 FROM world_events m
     WHERE m.type IN ('agent.inbound_ignored', 'agent.turn_failed') AND m.caused_by = 'event:' || e.id::text
  )`;

export interface AgentConfig {
  validator: ValidatorConfig;
  /** LW_POSITION_MAX_AGE_S */
  positionMaxAgeS: number;
  defaultReservationWageCents: number;
  /** LW_AGENT_TURN_TIMEOUT_MS: teto do parse do turno (ADR §5.2). */
  turnTimeoutMs: number;
  /**
   * LW_AGENT_INBOUND_MAX_AGE_S: mensagem recebida há mais que isso e ainda sem turno não é
   * respondida (marcador agent.inbound_ignored, reason inbound_stale). Também é a janela da fila.
   */
  inboundMaxAgeS: number;
  /**
   * Capacidade `talk` da ponte (LW_BRIDGE_CAPABILITIES): só com ela a resposta do canal presencial sai como
   * `npc.say`; sem ela volta pelo SMS normal.
   */
  talkEnabled: boolean;
  /**
   * Governo ligado (LW_GOV_ENABLED): o turno lê o cargo público do NPC (civic.ts) para o contexto do
   * parser e do compositor e para a regra do pedido político.
   */
  civic: boolean;
  /**
   * LW_AGENT_MEMORY_TOKENS: orçamento das memórias do NPC no contexto do parser e do compositor
   * (ranking da percepção). 0 = sem memórias no contexto.
   */
  memoryTokens: number;
  /**
   * LW_AGENT_BRIEF_CHARS: teto do resumo do mundo por cargo (world_brief) no contexto do parser e do
   * compositor. 0 = sem resumo. Só vale com `civic`.
   */
  briefChars: number;
  /**
   * Fala de espera (VOZ-02, LW_VOICE_FILLER_ENABLED + capacidade `voice` da ponte): ao receber a mensagem
   * presencial para um NPC com nome, enfileira antes do turno uma frase curta e pré-gerada (`npc.say` com
   * `filler`). Só vale com o parser LLM (com as regras a resposta já sai na hora) e com `deps.filler`.
   */
  fillerEnabled: boolean;
  /** LW_VOICE_FILLER_DEADLINE_MS: prazo para a ponte começar a falar a frase de espera. */
  fillerDeadlineMs: number;
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  validator: DEFAULT_VALIDATOR_CONFIG,
  positionMaxAgeS: 120,
  defaultReservationWageCents: 15_000,
  turnTimeoutMs: 20_000,
  inboundMaxAgeS: 3600,
  talkEnabled: false,
  civic: false,
  memoryTokens: 0,
  briefChars: 0,
  fillerEnabled: false,
  fillerDeadlineMs: 5000,
};

/** Resposta neutra quando o turno falha por erro de domínio (nada é decidido nem executado). */
export const TURN_FAILED_REPLY = 'Agora não consigo, te respondo já.';
/** Resposta R04 a mensagem para NPC rebaixado (agregado): sem turno do agente. */
export const AGGREGATED_REPLY = 'Agora não consigo. Depois te falo.';

/** Código/classe do erro e hash da mensagem (para casar com o log sem gravar o texto). */
export { errorFingerprint };

/** SQLSTATE transitório (serialização, deadlock, conexão, desligamento, falta de conexões). */
export function isTransientSqlState(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return false;
  return isRetryableTxError(err) || code.startsWith('08') || ['57P01', '57P02', '57P03', '53300'].includes(code);
}

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);
const NETWORK_ERROR_RE =
  /connection terminated|connection (?:timeout|refused|reset)|timeout exceeded when trying to connect|client has encountered a connection error|terminating connection|socket hang up|client was closed|cannot use a pool after calling end/i;

/** Erro de rede ou de conexão com o banco sem SQLSTATE (ex.: "Connection terminated", ECONNRESET). */
export function isNetworkError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (typeof e?.code === 'string' && NETWORK_ERROR_CODES.has(e.code)) return true;
  return typeof e?.message === 'string' && NETWORK_ERROR_RE.test(e.message);
}

/** Erros transitórios de infraestrutura: o evento fica pendente e o worker tenta de novo. */
export function isTransientError(err: unknown): boolean {
  return isTransientSqlState(err) || isNetworkError(err);
}

/**
 * Erro permanente ao enfileirar a resposta: o outbox recusou o comando (InvalidCommandError) ou o
 * payload não passa no contrato (ZodError). Só esses encerram a resposta com agent.reply_failed;
 * qualquer outro (rede, conexão, banco) fica pendente e o worker tenta de novo.
 */
export function isPermanentReplyError(err: unknown): boolean {
  if (err instanceof InvalidCommandError) return true;
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'InvalidCommandError' || name === 'ZodError';
}

/**
 * Resultado de processInbound:
 * - decided: decisão gravada agora (e resposta enfileirada);
 * - duplicate: o evento já tinha decisão ou marcador (nada refeito);
 * - ignored: número que não é de NPC, NPC agregado ou mensagem velha demais (marcador gravado);
 * - failed: erro de domínio no turno (agent.turn_failed + resposta neutra);
 * - deferred: há mensagem anterior do mesmo NPC ainda pendente (ordem por cidadão): tentar depois;
 * - missing: o id não é um phone.message.inbound gravado.
 */
export type InboundStatus = 'decided' | 'duplicate' | 'ignored' | 'failed' | 'deferred' | 'missing';

export interface InboundOutcome {
  status: InboundStatus;
  decision_id?: string;
  outcome?: Decision['outcome'];
  reasons?: string[];
  task_ids?: string[];
}

export interface AgentDeps {
  pool: Pool;
  clock: Pick<VirtualClock, 'peek' | 'stamp'>;
  engine: TaskEngine;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /** Padrão: regras. Com LW_LLM_ENABLED=true e teto efetivo, o LlmIntentParser (createIntentParser). */
  parser?: IntentParser;
  /** Regras usadas quando o parse LLM estoura o teto do turno (padrão: regras sem opções). */
  rulesParser?: IntentParser;
  assembler?: ContextAssembler;
  config?: Partial<AgentConfig>;
  /** Relações, atos sociais e carma (ADR 0010). Padrão: DEFAULT_REL_CONFIG (LW_REL_*). */
  relations?: RelConfig;
  /** Fatos e lobby do governo (ADR 0011 §4.3), só com LW_GOV_ENABLED; sem ele, ask_support de voto não acha o projeto. */
  politics?: PoliticsPort;
  /** Contador de rejeições do ImmersionGuard (immersion_guard_rejections_total). */
  metrics?: ImmersionMetricsSink;
  /**
   * LlmReplyComposer (ADR 0004 §6), construído por createReplyComposer só com LW_LLM_ENABLED,
   * LW_LLM_REPLY_ENABLED e teto global. Ausente: a resposta é só o template, como antes.
   */
  replyComposer?: ReplyTextComposer | null;
  /**
   * Pedido político (governo ligado): a IA que escolhe a resposta dentro das opções válidas da regra
   * (createPoliticalChooser, mesmo orçamento do parser). Ausente: o escore determinístico escolhe.
   */
  politicalChooser?: PoliticalChooser | null;
  /** reply_guard_rejections_total e reply_compose_total. */
  replyMetrics?: ReplyMetricsSink;
  /** Gatilho de provocação da agressão autônoma (ADR 0013 §4.2). Sem ele (agressão desligada), nada acontece. */
  provocation?: ProvocationHook;
  /**
   * Delegação do turno (F5-18): o NPC endereçado responde e outro executa (o chefe da segurança
   * delega ao motorista do governador). Ausente (LW_GOV_ESCORT_ENABLED=false): turno de sempre.
   */
  delegation?: TurnDelegation;
  /**
   * Task F (LW_GOV_DRIVER_STANDBY_ENABLED): prontidão do staff do governador. A busca pedida pelo
   * governador em exercício promete no máximo o teto real de LW_GOV_DRIVER_MAX_ETA_S.
   */
  standby?: { forRequest(client: PoolClient, executorId: string, requesterId: string): Promise<NpcSnapshot['standby'] | null> };
  /** Planejador das falas de espera (VOZ-02); ausente = nenhuma fala de espera. */
  filler?: FillerPlanner | null;
  /**
   * Presença do governador (b): se o NPC reconhece quem fala como o governador (fama cara a cara,
   * mandato ou porque escreveu para ele) e o que acha do governo. Vai para a resposta e para o
   * contexto do parser. Ausente (LW_GOV_PRESENCE_ENABLED=false): nada muda.
   */
  publicRole?: (
    client: PoolClient,
    args: { npcId: string; requesterId: string; at: Date; channel: 'presencial' | 'sms' },
  ) => Promise<NonNullable<ReplySpeaker['public_role']> | null>;
}

/**
 * Estado que o Validator vê num turno delegado: o do executor (carro, tarefas, posição), de
 * plantão para o principal (expediente e atividade não recusam; morto, preso ou incapacitado
 * continua recusando), com o vínculo e as ofertas do NPC endereçado.
 */
export function delegatedSnapshot(exec: NpcSnapshot, addressed: NpcSnapshot): NpcSnapshot {
  const { shift_ends_at: _ignored, pending_offers: _execOffers, ...rest } = exec;
  return {
    ...rest,
    display_name: addressed.display_name,
    activity: { name: exec.activity.name, interruptible: true },
    on_shift: true,
    employer_citizen_id: addressed.employer_citizen_id,
    reservation_wage_cents_per_day: addressed.reservation_wage_cents_per_day,
    ...(addressed.pending_offers ? { pending_offers: addressed.pending_offers } : {}),
  };
}

/** Contexto do template a partir do que foi gravado com a decisão (mesmo texto na entrega). */
function replyCtxOf(decisionId: string, t: Pick<ReplyTarget, 'requester_label' | 'npc_name' | 'voice'>) {
  return { decision_id: decisionId, requester_label: t.requester_label, npc_name: t.npc_name, ...(t.voice ? { voice: t.voice } : {}) };
}

/**
 * O principal (governador em exercício) tem vínculo com a equipe que o serve (R01/R02) e é chamado
 * pelo rótulo do cargo (ex.: 'governador'), não por 'chefe'.
 */
function withPrincipal<R extends { has_active_contract: boolean; label: string }>(req: R, d: TurnDelegate | null): R {
  return d?.principal ? { ...req, has_active_contract: true, label: d.principalLabel ?? req.label } : req;
}

/** Vínculo do principal no contexto do parser: a pessoa sabe quem é e trabalha para ele. */
export function principalRelationship(label: string): string {
  return `${label} em exercício, a quem a pessoa serve no trabalho (chefe dela; ela sabe bem quem é)`;
}

/** Endereço e rótulos da resposta, gravados com a decisão (a recomposição não relê nada). */
interface ReplyTarget {
  from_number: string;
  to_citizenid: string;
  to_number: string;
  requester_label: string;
  npc_name: string;
  /** Canal da conversa ('presencial' = legenda + fala ambiente via npc.say; ausente = 'sms'). */
  channel?: ReplyChannel;
  /** Tom da resposta (regra determinística), usado só no canal presencial. */
  tone?: SpeechTone;
  /** Task E: voz da equipe de segurança do governador (só com LW_GOV_GUARDS_ENABLED). */
  voice?: ReplyVoice;
  /**
   * Texto já composto pelo LlmReplyComposer (ou o template, com o motivo do fallback), gravado
   * antes da 2ª transação: o reprocesso da resposta não chama o LLM de novo.
   */
  composed?: ComposedReplyRecord;
  /** Composição em andamento (instante do banco): reivindicação com expiração (composeClaimS). */
  composing_at?: string;
  /** Cargo público da pessoa (governo ligado), lido uma vez no turno, para o compositor. */
  persona_role?: string;
  /** Fala de espera que o NPC acabou de dizer antes desta resposta (VOZ-02): a resposta não cumprimenta de novo. */
  filler?: FillerSpoken;
  /** O que a pessoa lembrava ao ler a mensagem (o mesmo corte do contexto do parser), para o compositor. */
  memories?: string[];
  /** Resumo do mundo por cargo (world_brief) que o parser viu, para o compositor. */
  world_brief?: string[];
}

type InboundMsg = EventPayload<'phone.message.inbound'>;

interface InboundRow {
  msg: InboundMsg;
  ingest_seq: string;
  received_at: Date;
  stale: boolean;
}

type Routed =
  | { kind: 'done'; result: InboundOutcome }
  | { kind: 'turn'; msg: InboundMsg; npcId: string; ingestSeq: string; receivedAt: Date };

/** Contexto do parser e o cargo lido uma vez no turno (reaproveitado na decisão e na resposta). */
type Prepared = Extract<Routed, { kind: 'turn' }> & {
  context: AgentContext;
  civic: CivicRead | null;
  requesterId: string;
  /** Tom do par lido na fase 1b (com o resumo do mundo): a regra do pedido político reaproveita. */
  tone?: Tone;
  /** Rótulo que o NPC dá a quem fala e se o serve (governador em exercício), para o registro da fala de espera. */
  requesterLabel?: string;
  served?: boolean;
  /** Temperamento da segurança do governador (calmo, tenso, brincalhao), para a fala de espera. */
  temper?: string;
  /** Fala de espera emitida neste turno (gravada com a decisão). */
  filler?: FillerSpoken;
};

/** Texto do contato sem as frases meta (ADR 0013 §3.2); vazio se só havia pergunta meta. */
function spokenText(text: string): string {
  const s = splitMeta(text);
  return s.hadMeta ? (s.empty ? '' : s.rest) : text;
}

/** Turno fixo da pergunta meta (ADR 0013 §3.2): SMALL_TALK, nenhum ato social. */
const META_TURN: ParsedTurn = {
  intents: [{ kind: 'SMALL_TALK', topic: 'meta', urgency: 'normal', when: { type: 'now' } }],
  parser: 'rules',
  confidence: 1,
};

/** O prazo do turno estourou (motivo de fallback 'timeout'). */
export class TurnDeadlineError extends Error {
  constructor(ms: number) {
    super(`turn deadline of ${ms}ms exceeded`);
    this.name = 'TurnDeadlineError';
  }
}

/**
 * Comando de resposta pelo canal da conversa: SMS (phone.send_message, no fio do npwd) ou fala
 * presencial (npc.say: legenda nativa + fala ambiente do ped). O endereço já foi validado.
 */
export function replyCommand(
  channel: ReplyChannel | undefined,
  npcId: string,
  addr: SendAddress,
  text: string,
  tone: SpeechTone = 'neutro',
  speakerName?: string | null,
): Pick<EnqueueInput, 'type' | 'payload'> {
  if (channel === 'presencial') {
    const name = speakerLabel(speakerName);
    return {
      type: 'npc.say',
      payload: { npc_citizen_id: npcId, to_citizenid: addr.to_citizenid, text: sanitizeCaption(text), tone, ...(name ? { speaker_name: name } : {}) },
    };
  }
  return { type: 'phone.send_message', payload: { ...addr, text } };
}

type SendAddress = { from_number: string; to_citizenid: string; to_number: string };

/** Nome do NPC para a legenda (npc.say.speaker_name): uma linha, sem códigos do GTA, até 64; vazio = nenhum. */
function speakerLabel(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null;
  const n = sanitizeCaption(name); // tira os códigos do GTA e junta espaços e quebras de linha
  if (n === '' || n === '...') return null;
  return Array.from(n).slice(0, 64).join('').trim() || null;
}

/**
 * Normaliza e valida o destinatário da resposta contra o contrato de phone.send_message
 * (to_number só dígitos, citizenid alfanumérico). Devolve null se não dá para responder.
 */
export function replyAddress(fromNumber: string | null | undefined, toCitizenid: string | null | undefined, toNumber: string | null | undefined): SendAddress | null {
  const addr = normalizedAddress(fromNumber, toCitizenid, toNumber);
  return commandPayloadSchemas['phone.send_message'].safeParse({ ...addr, text: 'ok' }).success ? addr : null;
}

function normalizedAddress(fromNumber: string | null | undefined, toCitizenid: string | null | undefined, toNumber: string | null | undefined): SendAddress {
  return {
    from_number: String(fromNumber ?? '').replace(/[\s\-().+]/g, ''),
    to_citizenid: String(toCitizenid ?? '').trim(),
    to_number: String(toNumber ?? '').replace(/[\s\-().+]/g, ''),
  };
}

/** UUID qualquer para conferir o endereço do npc.say (o NPC real entra no comando). */
const PROBE_NPC_ID = '00000000-0000-4000-8000-000000000000';

/**
 * Endereço da resposta pelo canal efetivo. Presencial (npc.say): basta o citizenid de quem falou; os
 * números ficam como vieram e podem faltar (NPC fora do diretório da ponte, jogador sem celular). SMS:
 * o contrato inteiro de phone.send_message (replyAddress).
 */
export function replyAddressFor(
  channel: ReplyChannel | undefined,
  fromNumber: string | null | undefined,
  toCitizenid: string | null | undefined,
  toNumber: string | null | undefined,
): SendAddress | null {
  if (channel !== 'presencial') return replyAddress(fromNumber, toCitizenid, toNumber);
  const addr = normalizedAddress(fromNumber, toCitizenid, toNumber);
  return isSendable('presencial', PROBE_NPC_ID, addr, 'ok') ? addr : null;
}

/** O comando de resposta (do canal) passa no contrato? */
function sendableErrors(channel: ReplyChannel | undefined, npcId: string, addr: SendAddress, text: string): string[] {
  const cmd = replyCommand(channel, npcId, addr, text);
  const schema = commandPayloadSchemas[cmd.type as 'npc.say' | 'phone.send_message'];
  const r = schema.safeParse(cmd.payload);
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
}

function isSendable(channel: ReplyChannel | undefined, npcId: string, addr: SendAddress, text: string): boolean {
  return sendableErrors(channel, npcId, addr, text).length === 0;
}

/** Garante que a resposta composta passa no contrato (do canal) antes de gravar a decisão. */
function assertSendable(channel: ReplyChannel | undefined, npcId: string, addr: SendAddress, text: string): void {
  const errors = sendableErrors(channel, npcId, addr, text);
  if (errors.length > 0) throw new Error(`reply payload rejected by contract: ${errors.join(',')}`);
}

export class AgentService {
  private readonly parser: IntentParser;
  private readonly rules: IntentParser;
  private readonly assembler: ContextAssembler;
  private readonly cfg: AgentConfig;

  /** Canal efetivo da resposta: o presencial só vale com a capacidade `talk`; senão volta pelo SMS. */
  private channelOf(msg: { channel?: ReplyChannel | undefined }): ReplyChannel | undefined {
    return msg.channel === 'presencial' && this.cfg.talkEnabled ? 'presencial' : undefined;
  }
  private readonly resolver: IntentResolver;
  private readonly social: SocialActRules;
  private readonly relCfg: RelConfig;
  private readonly memoryCfg: MemoryContextConfig | null;

  constructor(private readonly deps: AgentDeps) {
    // Com o worker de turno, o parse roda fora de qualquer transação: o adaptador LLM é aceito
    // (construído por createIntentParser, que exige o teto global, e sempre sob o orçamento).
    this.rules = deps.rulesParser ?? new RuleBasedIntentParser();
    this.parser = deps.parser ?? this.rules;
    this.cfg = { ...DEFAULT_AGENT_CONFIG, ...deps.config };
    this.memoryCfg = this.cfg.memoryTokens > 0 ? { ...DEFAULT_MEMORY_CONTEXT, maxTokens: this.cfg.memoryTokens } : null;
    this.assembler = deps.assembler ?? new BasicContextAssembler(this.memoryCfg ?? undefined);
    this.resolver = new IntentResolver({ positionMaxAgeS: this.cfg.positionMaxAgeS });
    this.relCfg = deps.relations ?? DEFAULT_REL_CONFIG;
    this.social = new SocialActRules(this.relCfg, deps.provocation, deps.politics);
  }

  get parserName(): IntentParser['name'] {
    return this.parser.name;
  }

  get inboundMaxAgeS(): number {
    return this.cfg.inboundMaxAgeS;
  }

  /**
   * Um turno completo para um phone.message.inbound já gravado: decide e responde.
   * Idempotente por evento (agent_decisions UNIQUE + marcadores + lock por evento): chamar de
   * novo, em qualquer instância, não refaz nada; só completa a resposta que faltar.
   * Erro transitório (deadlock, conexão) sobe: o evento continua pendente e o worker repete.
   */
  async processInbound(eventId: string): Promise<InboundOutcome> {
    const result = await this.decide(eventId);
    if (result.decision_id && (result.status === 'decided' || result.status === 'duplicate')) {
      await this.deliverReply(result.decision_id);
    }
    return result;
  }

  /**
   * Fases 1 a 3 (sem a resposta). Depois de `decide`, a decisão fica com replied_at NULL até
   * `deliverReply` (é o estado que um reinício no meio do turno deixa).
   */
  async decide(eventId: string): Promise<InboundOutcome> {
    const route = await withTransaction(this.deps.pool, (c) => this.route(c, eventId));
    if (route.kind === 'done') return route.result;

    // Daqui em diante, erro de domínio (contexto, parse, decisão) vira turno falho com resposta
    // neutra: o evento sai da fila e as mensagens seguintes do NPC não ficam presas.
    let prep: Prepared;
    try {
      prep = await withTransaction(this.deps.pool, (c) => this.prepareContext(c, route));
    } catch (err) {
      if (isTransientError(err)) throw err;
      return this.fail(eventId, route.msg, route.npcId, err);
    }
    // Fala de espera (VOZ-02): sai junto do parse, que é o que demora, sem segurá-lo; nunca rejeita. Antes de
    // gravar a decisão (ou o turno falho) ela termina: o comando dela entra na outbox antes do da resposta.
    const fillerDone = this.emitFiller(eventId, prep);
    let turn: ParsedTurn;
    try {
      turn = await this.parseWithDeadline(prep.context, eventId);
    } catch (err) {
      await fillerDone;
      if (isTransientError(err)) throw err;
      return this.fail(eventId, prep.msg, prep.npcId, err);
    }
    const spoken = await fillerDone;
    if (spoken) prep = { ...prep, filler: spoken };
    // Pedido político: a IA escolhe a resposta dentro das opções da regra (fora de transação, como o parse).
    let choice: PoliticalChoice | undefined;
    try {
      choice = await this.deliberate(prep, turn, eventId);
    } catch (err) {
      if (isTransientError(err)) throw err;
      this.deps.logger.warn({ err, event_id: eventId }, 'agente: escolha política pela IA falhou; vale a regra');
    }
    try {
      return await withTransaction(this.deps.pool, (c) => this.commit(c, eventId, prep, turn, choice));
    } catch (err) {
      if (isTransientError(err)) throw err;
      return this.fail(eventId, prep.msg, prep.npcId, err);
    }
  }

  /**
   * 2ª transação: enfileira a resposta de uma decisão gravada (chave 'decision:<id>:reply') e
   * marca replied_at. Idempotente: com replied_at preenchido não faz nada; a linha da decisão
   * fica travada durante a transação (dois workers não compõem duas vezes).
   * Ordem de locks: agent_decisions → world_clock → seq.
   */
  async deliverReply(decisionId: string): Promise<boolean> {
    // Outra raia (ou instância) está compondo esta resposta: não envia o template por cima nem paga
    // o LLM de novo. Quem compõe envia; se cair, a reivindicação expira e a resposta volta à fila.
    if (this.deps.replyComposer && (await this.composeReply(decisionId, this.deps.replyComposer)) === 'busy') return false;
    try {
      return await this.enqueueReply(decisionId);
    } catch (err) {
      if (!isPermanentReplyError(err)) throw err;
      return this.replyFailed(decisionId, err);
    }
  }

  /**
   * Erro permanente na resposta (InvalidCommandError/ZodError: payload que o contrato recusa): desfecho final, sem
   * repetir para sempre. Marcador agent.reply_failed (sem texto, só a impressão do erro),
   * replied_at preenchido e alerta no log.
   */
  private async replyFailed(decisionId: string, err: unknown): Promise<boolean> {
    return withTransaction(this.deps.pool, async (client) => {
      const { rows } = await client.query<{ citizen_id: string; inbound_event_id: string }>(
        'SELECT citizen_id, inbound_event_id FROM agent_decisions WHERE id = $1 AND replied_at IS NULL FOR UPDATE',
        [decisionId],
      );
      const row = rows[0];
      if (!row) return false;
      this.deps.logger.error(
        { err, decision_id: decisionId, citizen_id: row.citizen_id, event_id: row.inbound_event_id, caused_by: `decision:${decisionId}` },
        'ALERTA agente: resposta da decisão não pôde ser enfileirada; encerrada sem resposta',
      );
      await this.event(
        client,
        'agent.reply_failed',
        `decision:${decisionId}`,
        { decision_id: decisionId, citizen_id: row.citizen_id, ...errorFingerprint(err) },
        null,
      );
      await client.query('UPDATE agent_decisions SET replied_at = now() WHERE id = $1', [decisionId]);
      return false;
    });
  }

  private async enqueueReply(decisionId: string): Promise<boolean> {
    return withTransaction(this.deps.pool, async (client) => {
      const { rows } = await client.query<{
        decision: Decision | null;
        reply_target: ReplyTarget | null;
        replied_at: Date | null;
        citizen_id: string;
        inbound_event_id: string;
      }>(
        `SELECT decision, reply_target, replied_at, citizen_id, inbound_event_id
           FROM agent_decisions WHERE id = $1 FOR UPDATE`,
        [decisionId],
      );
      const row = rows[0];
      if (!row || row.replied_at) return false;
      if (row.decision && row.reply_target) {
        const t = row.reply_target;
        const ctx = replyCtxOf(decisionId, t);
        // Texto do LLM gravado: confere de novo (função pura, mesmo resultado); senão, template.
        const reply = selectReply(row.decision, ctx, t.composed?.source === 'llm' ? t.composed.text : undefined);
        await this.send(client, {
          // Contrato v0.2: to_number = número npwd de quem escreveu (responde no mesmo fio); conversa-presencial: presencial.
          // Depois de uma fala de espera de cumprimento, a resposta não cumprimenta de novo (VOZ-02).
          ...replyCommand(t.channel, row.citizen_id, { from_number: t.from_number, to_citizenid: t.to_citizenid, to_number: t.to_number }, afterFiller(reply.text, t.filler), toneAfterFiller(t.tone ?? 'neutro', t.filler), t.npc_name),
          causedBy: `decision:${decisionId}`,
          idempotencyKey: `decision:${decisionId}:reply`,
        });
      }
      await client.query('UPDATE agent_decisions SET replied_at = now() WHERE id = $1', [decisionId]);
      this.deps.logger.debug(
        { decision_id: decisionId, citizen_id: row.citizen_id, event_id: row.inbound_event_id, caused_by: `decision:${decisionId}` },
        'agente: resposta enfileirada',
      );
      return true;
    });
  }

  /**
   * LlmReplyComposer (ADR 0004 §6), FORA de transação: lê a decisão gravada e o contexto (só do
   * NPC), pede o texto ao LLM, passa o candidato pelo ReplyGuard/ImmersionGuard e pelo contrato e
   * grava o resultado em reply_target.composed (texto do LLM ou template com o motivo). Com texto
   * já gravado, ou resposta já enviada, não faz nada: o reprocesso nunca chama o LLM duas vezes.
   * O texto nunca altera estado: só a resposta da 2ª transação muda.
   */
  private async composeReply(decisionId: string, composer: ReplyTextComposer): Promise<'done' | 'busy'> {
    const { rows } = await this.deps.pool.query<{
      decision: Decision | null;
      reply_target: ReplyTarget | null;
      replied_at: Date | null;
      citizen_id: string;
      requester_citizen_id: string;
      inbound_event_id: string;
      virtual_time: Date;
    }>(
      `SELECT decision, reply_target, replied_at, citizen_id, requester_citizen_id, inbound_event_id, virtual_time
         FROM agent_decisions WHERE id = $1`,
      [decisionId],
    );
    const row = rows[0];
    if (!row || row.replied_at || !row.decision || !row.reply_target || row.reply_target.composed) return 'done';
    const d = row.decision;
    if (templateOnly(d)) return 'done';
    const t = row.reply_target;

    // Reivindica a composição ANTES de pagar o LLM (composing_at, com expiração): duas raias, a
    // varredura de respostas pendentes ou outra instância nunca chamam o LLM duas vezes.
    const claim = await this.deps.pool.query(
      `UPDATE agent_decisions SET reply_target = reply_target || jsonb_build_object('composing_at', now())
        WHERE id = $1 AND replied_at IS NULL AND NOT (reply_target ? 'composed')
          AND (NOT (reply_target ? 'composing_at')
               OR (reply_target->>'composing_at')::timestamptz < now() - make_interval(secs => $2))`,
      [decisionId, this.composeClaimS],
    );
    if (!claim.rowCount) {
      const again = await this.deps.pool.query<{ busy: boolean }>(
        `SELECT (replied_at IS NULL AND NOT (reply_target ? 'composed')) AS busy FROM agent_decisions WHERE id = $1`,
        [decisionId],
      );
      return again.rows[0]?.busy ? 'busy' : 'done';
    }
    const ctx = replyCtxOf(decisionId, t);

    let composed: ComposedReplyRecord;
    try {
      const data = await withTransaction(this.deps.pool, async (client) => {
        await client.query('SET TRANSACTION READ ONLY');
        const msg = await client.query<{ text: string | null }>(`SELECT payload->>'text' AS text FROM world_events WHERE id = $1`, [row.inbound_event_id]);
        const rc = await readReplyContext(client, {
          npcId: row.citizen_id,
          requesterId: row.requester_citizen_id,
          decisionId,
          virtualTime: row.virtual_time,
          label: t.requester_label,
          ...(d.reply_facts.tone ? { tone: d.reply_facts.tone } : {}),
          ...(t.voice ? { voice: t.voice } : {}),
        });
        // Presença do governador (b): quem não tem vínculo pode reconhecê-lo (fama cara a cara, cargo, contato).
        if (this.deps.publicRole && (rc.speaker.relation === 'stranger' || rc.speaker.relation === 'known')) {
          const role = await this.deps.publicRole(client, {
            npcId: row.citizen_id,
            requesterId: row.requester_citizen_id,
            at: row.virtual_time,
            channel: t.channel === 'presencial' ? 'presencial' : 'sms',
          });
          if (role) rc.speaker.public_role = role;
        }
        const message = msg.rows[0]?.text ?? '';
        // Cargo público, o que a pessoa lembrava e o resumo do mundo: lidos uma vez no turno e gravados com a decisão.
        const persona = t.persona_role ? { ...rc.persona, role: t.persona_role } : rc.persona;
        return { ...rc, persona, message, memories: t.memories ?? [], worldBrief: t.world_brief ?? [] };
      });
      const candidate = await composer.compose(
        {
          decision_id: decisionId,
          inbound_event_id: row.inbound_event_id,
          npc_citizen_id: row.citizen_id,
          now_virtual: row.virtual_time.toISOString(),
          decision: d,
          ...(t.channel ? { channel: t.channel } : {}),
          ...(t.filler ? { already_said: t.filler.text } : {}),
          template: templateReply(d, ctx),
          persona: data.persona,
          speaker: data.speaker,
          dialogue: data.dialogue,
          message: data.message,
          ...(data.memories.length > 0 ? { memories: data.memories } : {}),
          ...(data.worldBrief.length > 0 ? { world_brief: data.worldBrief } : {}),
        },
        AbortSignal.timeout(this.cfg.turnTimeoutMs),
      );
      const sendable = (text: string) =>
        isSendable(t.channel, row.citizen_id, { from_number: t.from_number, to_citizenid: t.to_citizenid, to_number: t.to_number }, text);
      composed = finalizeReply(d, ctx, candidate.ok ? { ...candidate, text: afterFiller(candidate.text, t.filler) } : candidate, sendable, this.deps.metrics);
    } catch (err) {
      // SQLSTATE/rede: solta a reivindicação (melhor esforço; senão ela expira), a resposta fica
      // pendente e o worker repete. Outro erro: template.
      if (isTransientError(err)) {
        await this.deps.pool
          .query(`UPDATE agent_decisions SET reply_target = reply_target - 'composing_at' WHERE id = $1 AND NOT (reply_target ? 'composed')`, [decisionId])
          .catch(() => undefined);
        throw err;
      }
      this.deps.logger.warn({ err, decision_id: decisionId, caused_by: `decision:${decisionId}` }, 'agente: composição da resposta falhou; usando template');
      composed = { text: templateReply(d, ctx), source: 'template', fallback: 'api_error' };
    }
    const upd = await this.deps.pool.query(
      `UPDATE agent_decisions SET reply_target = (reply_target - 'composing_at') || jsonb_build_object('composed', $2::jsonb)
        WHERE id = $1 AND replied_at IS NULL AND NOT (reply_target ? 'composed')`,
      [decisionId, JSON.stringify(composed)],
    );
    if (upd.rowCount) {
      this.deps.replyMetrics?.recordReplyCompose({ source: composed.source, ...(composed.fallback ? { fallback: composed.fallback } : {}), violations: composed.violations ?? [] });
      this.deps.logger.info(
        { decision_id: decisionId, citizen_id: row.citizen_id, caused_by: `decision:${decisionId}`, source: composed.source, fallback: composed.fallback, violations: composed.violations },
        'agente: resposta composta',
      );
    }
    return 'done';
  }

  /**
   * Validade da reivindicação de composição (s): acima do prazo do LLM (turnTimeoutMs já é elevado
   * acima do pior caso do SDK quando ele está ligado), com folga. Depois disso outra raia pode
   * compor (a instância que reivindicou caiu).
   */
  get composeClaimS(): number {
    return Math.ceil(this.cfg.turnTimeoutMs / 1000) * 2 + 5;
  }

  /** Relação para o pedido político: o tom do par e os atos desta mensagem (ofensa junto do pedido). */
  private async politicalRegard(client: PoolClient, npcId: string, requesterId: string, vt: Date, turn: ParsedTurn, text: string, known?: Tone) {
    const tone = known ?? (await this.toneOf(client, npcId, requesterId, vt));
    return messageRegard(regardOf(tone), turn.social_acts, spokenText(text), this.deps.politics !== undefined);
  }

  /** Tom do NPC com quem fala (relações desligadas: neutro). */
  private async toneOf(client: PoolClient, npcId: string, requesterId: string, vt: Date) {
    return this.relCfg.enabled ? readTone(client, this.relCfg, npcId, requesterId, vt) : NEUTRAL_TONE;
  }

  /**
   * Fase 2b (só pedido político, governo ligado e IA disponível): numa transação só de leitura, monta as
   * opções válidas da regra para a pessoa e pede à IA que escolha uma. A decisão (fase 3) relê tudo na
   * própria transação e só aceita a escolha se ela ainda estiver entre as válidas.
   */
  private async deliberate(prep: Prepared, turn: ParsedTurn, eventId: string): Promise<PoliticalChoice | undefined> {
    const chooser = this.deps.politicalChooser;
    if (!chooser || !this.cfg.civic || !prep.civic || !turn.intents.some((i) => i.kind === 'POLITICAL_REQUEST')) return undefined;
    const civicRead = prep.civic;
    const input = await withTransaction(this.deps.pool, async (client) => {
      await client.query('SET TRANSACTION READ ONLY');
      const requesterId = prep.requesterId;
      const vt = await this.deps.clock.peek(client);
      const civic = { ...civicRead.civic, regard: await this.politicalRegard(client, prep.npcId, requesterId, vt, turn, prep.msg.text, prep.tone) };
      const politicalIntents = turn.intents.filter((i) => i.kind === 'POLITICAL_REQUEST');
      const resolved = await this.resolver.resolve(client, politicalIntents.slice(0, 1), { npc_citizen_id: prep.npcId, requester_citizen_id: requesterId, requester_qbox_citizenid: prep.msg.from_citizenid ?? null });
      const withStance = await withPoliticalStance(client, resolved, { npcId: prep.npcId, civic, at: vt, relCfg: this.relCfg, politics: this.deps.politics });
      const ri = withStance[0];
      if (!ri) return null;
      return choiceInput(ri, civic, civicRead.requesterIsGovernor, {
        npc_citizen_id: prep.npcId,
        inbound_event_id: eventId,
        now_virtual: vt.toISOString(),
        persona: { name: prep.context.npc.display_name, summary: prep.context.npc.persona.summary, ...(civicRead.title ? { role: civicRead.title } : {}) },
        message: spokenText(prep.msg.text),
        ...(prep.context.memories.length > 0 ? { memories: prep.context.memories.map((m) => m.text) } : {}),
      });
    });
    if (!input) return undefined;
    const choice = await chooser.choose(input, AbortSignal.timeout(this.cfg.turnTimeoutMs));
    return choice ?? undefined;
  }

  /**
   * Fala de espera (VOZ-02): enfileira, antes do parse, uma frase curta e pré-gerada na voz do NPC
   * (`npc.say` com `filler`), para esconder a latência da IA. A resposta do turno vem depois, pelo mesmo
   * caminho de sempre (e a ponte a toca só quando a frase termina). Só com o canal presencial, o parser
   * LLM e o planejador ligados; pergunta meta (resposta fixa, sem IA) não tem. Sem áudio pronto, o
   * planejador pula. Erro aqui nunca derruba o turno (a frase é cosmética): fica no log.
   * Chave 'event:<id>:filler': repetir o turno não repete a frase.
   */
  private async emitFiller(eventId: string, prep: Prepared): Promise<FillerSpoken | undefined> {
    const planner = this.deps.filler;
    if (!planner || !this.cfg.fillerEnabled || this.channelOf(prep.msg) !== 'presencial' || this.parser.name !== 'llm') return undefined;
    // Disjuntor do LLM aberto: o turno cai nas regras na hora, a frase só atrasaria a resposta.
    if (this.parser.unavailable?.()) return undefined;
    const meta = splitMeta(prep.msg.text);
    if (meta.hadMeta && meta.empty) return undefined;
    try {
      const npc = await withTransaction(this.deps.pool, async (client) => {
        const vt = await this.deps.clock.peek(client);
        const { rows } = await client.query<{ first_name: string }>('SELECT first_name FROM citizens WHERE id = $1', [prep.npcId]);
        const tone = prep.tone ?? (await this.toneOf(client, prep.npcId, prep.requesterId, vt));
        return { name: speakerLabel(rows[0]?.first_name), tone };
      });
      const planned = await planner.plan({
        npcId: prep.npcId,
        npcName: npc.name ?? undefined,
        playerKey: prep.msg.from_citizenid,
        label: prep.requesterLabel,
        tone: npc.tone,
        served: prep.served,
        ...(prep.temper ? { temper: prep.temper } : {}),
        text: spokenText(prep.msg.text),
        civicRole: prep.civic?.civic.role,
        seed: eventId,
      });
      if ('skip' in planned) {
        this.deps.logger.debug({ event_id: eventId, citizen_id: prep.npcId, skip: planned.skip }, 'agente: fala de espera pulada');
        return undefined;
      }
      const { plan } = planned;
      await withTransaction(this.deps.pool, (client) =>
        this.send(client, {
          type: 'npc.say',
          payload: {
            npc_citizen_id: prep.npcId,
            to_citizenid: prep.msg.from_citizenid,
            text: sanitizeCaption(plan.text),
            tone: plan.tone,
            ...(npc.name ? { speaker_name: npc.name } : {}),
            filler: true,
          },
          causedBy: `event:${eventId}`,
          idempotencyKey: `event:${eventId}:filler`,
          deadline: new Date(Date.now() + this.cfg.fillerDeadlineMs),
        }),
      );
      this.deps.logger.debug(
        { event_id: eventId, citizen_id: prep.npcId, kind: plan.kind, register: plan.register, line_id: plan.line_id },
        'agente: fala de espera enfileirada',
      );
      return { kind: plan.kind, text: plan.text, line_id: plan.line_id };
    } catch (err) {
      this.deps.logger.warn({ err, event_id: eventId, caused_by: `event:${eventId}` }, 'agente: fala de espera falhou; o turno segue sem ela');
      return undefined;
    }
  }

  /** Fase 1a: roteamento, deduplicação, destinatário e ordem por NPC (transação curta). */
  private async route(client: PoolClient, eventId: string): Promise<Routed> {
    const ev = await this.lockInbound(client, eventId);
    if (!ev) return { kind: 'done', result: { status: 'missing' } };
    const processed = await this.processed(client, eventId);
    if (processed) return { kind: 'done', result: processed };
    const { msg } = ev;

    if (ev.stale) {
      await this.event(client, 'agent.inbound_ignored', `event:${eventId}`, { reason: 'inbound_stale' }, null);
      this.deps.logger.warn({ event_id: eventId, caused_by: `event:${eventId}` }, 'agente: mensagem velha demais, sem resposta');
      return { kind: 'done', result: { status: 'ignored' } };
    }

    // NPC da conversa: pelo UUID (presencial sem número; o motor já completou to_number na ingestão)
    // ou pelo número (SMS).
    const npc = await client.query<{ id: string; population_tier: string | null; phone_number: string | null; first_name: string }>(
      msg.to_citizen_id
        ? `SELECT id, population_tier, phone_number, first_name FROM citizens WHERE kind = 'npc' AND id = $1`
        : `SELECT id, population_tier, phone_number, first_name FROM citizens WHERE kind = 'npc' AND phone_number = $1`,
      [msg.to_citizen_id ?? msg.to_number],
    );
    const npcId = npc.rows[0]?.id;
    if (!npcId) {
      await this.event(
        client,
        'agent.inbound_ignored',
        `event:${eventId}`,
        { ...(msg.to_number ? { to_number: msg.to_number } : {}), ...(msg.to_citizen_id ? { to_citizen_id: msg.to_citizen_id } : {}), reason: 'not_npc_number' },
        null,
      );
      return { kind: 'done', result: { status: 'ignored' } };
    }
    const npcPhone = npc.rows[0]!.phone_number;
    const channel = this.channelOf(msg);
    if (npc.rows[0]!.population_tier !== 'individual') {
      // Rebaixado (ADR 0006 §8): fora das camadas de atividade. Sem turno, sem decisão e sem
      // tarefa; recusa R04 (indisponível), uma vez por evento (idempotente pela chave).
      await this.event(
        client,
        'agent.inbound_ignored',
        `event:${eventId}`,
        { ...(msg.to_number ? { to_number: msg.to_number } : {}), citizen_id: npcId, reason: 'npc_aggregated', decline: 'R04_NPC_UNAVAILABLE' },
        null,
      );
      const addr = replyAddressFor(channel, npcPhone, msg.from_citizenid, msg.from_number);
      if (addr) {
        await this.send(client, {
          ...replyCommand(channel, npcId, addr, AGGREGATED_REPLY, 'recusar', npc.rows[0]!.first_name),
          causedBy: `event:${eventId}`,
          idempotencyKey: `event:${eventId}:npc_aggregated`,
        });
      }
      return { kind: 'done', result: { status: 'ignored' } };
    }
    // Preso (ADR 0009 §6.4, etapa 2): o celular ficou retido na custódia. Sem turno, sem resposta
    // e sem tarefa; a mensagem fica só no registro (idempotente pela chave do evento).
    const held = await client.query(
      `SELECT 1 FROM custody WHERE citizen_id = $1 AND status IN ('booking', 'remand', 'serving')
       UNION ALL SELECT 1 FROM custody_arrests WHERE citizen_id = $1 AND custody_id IS NULL LIMIT 1`,
      [npcId],
    );
    if (held.rows.length > 0) {
      await this.event(client, 'agent.inbound_ignored', `event:${eventId}`, { citizen_id: npcId, reason: 'recipient_in_custody' }, null);
      return { kind: 'done', result: { status: 'ignored' } };
    }
    // Destinatário que a ponte não aceita (número com letras, citizenid fora do contrato): sem
    // como responder, sem turno e sem tarefa (antes de qualquer parse ou custo de IA).
    if (!replyAddressFor(channel, npcPhone, msg.from_citizenid, msg.from_number)) {
      await this.event(
        client,
        'agent.inbound_ignored',
        `event:${eventId}`,
        { citizen_id: npcId, reason: 'reply_target_invalid' },
        null,
      );
      this.deps.logger.warn({ event_id: eventId, citizen_id: npcId, caused_by: `event:${eventId}` }, 'agente: remetente sem endereço de resposta válido; sem turno');
      return { kind: 'done', result: { status: 'ignored' } };
    }
    if (await this.earlierPending(client, npcId, npcPhone, ev.ingest_seq)) return { kind: 'done', result: { status: 'deferred' } };
    return { kind: 'turn', msg, npcId, ingestSeq: ev.ingest_seq, receivedAt: ev.received_at };
  }

  /**
   * Fase 1b: contexto do parser, só com o que o NPC sabe (percepção, C1). Sem travar a linha do
   * NPC: o Validator relê o estado com FOR UPDATE na fase 3.
   */
  private async prepareContext(client: PoolClient, route: Extract<Routed, { kind: 'turn' }>): Promise<Prepared> {
    const { msg, npcId } = route;
    const requesterId = await this.requester(client, msg.from_citizenid);
    const vt = await this.deps.clock.peek(client);
    const { snapshot } = await readNpcSnapshot(client, npcId, vt, {
      defaultReservationWageCents: this.cfg.defaultReservationWageCents,
      lock: false,
    });
    const delegate = this.deps.delegation ? await this.deps.delegation.resolve(client, { npcId, requesterId, at: vt }) : null;
    const req = withPrincipal(await readRequesterSnapshot(client, snapshot, requesterId, vt), delegate);
    // Turno delegado: o parser vê o estado de quem vai dirigir (carro, plantão).
    const self = delegate
      ? delegatedSnapshot(
          (await readNpcSnapshot(client, delegate.executorId, vt, { defaultReservationWageCents: this.cfg.defaultReservationWageCents, lock: false })).snapshot,
          snapshot,
        )
      : snapshot;
    // Proposta viva (só para o parser entender o rumo da conversa; quem a resolve é o Validator).
    const live = (await loadPendingOffers(client, npcId, requesterId)).find((o) => Date.parse(o.expires_at) > vt.getTime());
    // Presença do governador (b): sem vínculo de trabalho, o NPC pode saber que fala com o governador.
    const served = req.relation === 'governor' || delegate?.principal;
    const role =
      !served && !req.has_active_contract && this.deps.publicRole
        ? await this.deps.publicRole(client, { npcId, requesterId, at: vt, channel: this.channelOf(msg) === 'presencial' ? 'presencial' : 'sms' })
        : null;
    // Cargo público ou ocupação da pessoa (governo ligado): o parser sabe o que ela é na política.
    const civic = this.cfg.civic ? await readCivic(client, npcId, requesterId, vt) : null;
    // Resumo do mundo: os tópicos privados do cargo só para quem a pessoa serve (o governador, ou o
    // principal da equipe); para um terceiro, só o público, o vínculo e os compromissos do par.
    const brief = civic ? await this.worldBrief(client, npcId, requesterId, vt, civic, Boolean(served) || civic.requesterIsGovernor) : { lines: [] };
    const worldBrief = brief.lines;
    const context = await this.assembler.assemble(client, {
      npc_citizen_id: npcId,
      requester_citizen_id: requesterId,
      requester_label: req.label,
      ...(civic?.title ? { npc_role: civic.title } : {}),
      ...(worldBrief.length ? { world_brief: worldBrief } : {}),
      // Equipe do governo: o parser sabe que quem escreve é o governador que a pessoa serve.
      ...(served
        ? { requester_relationship: principalRelationship(req.label) }
        : role
          ? { requester_relationship: publicRelationship(role) }
          : {}),
      message_text: msg.text,
      received_at: route.receivedAt.toISOString(),
      now_virtual: vt.toISOString(),
      self_state: {
        activity: self.activity.name,
        logical_place_label: self.logical_place_label ?? '',
        on_shift: self.on_shift,
        ...(self.shift_ends_at ? { shift_ends_at: self.shift_ends_at } : {}),
        vehicle_ok: self.vehicle?.state === 'ok',
        // Turno delegado: quem está a bordo é do carro do executor (o motorista), não do NPC chamado.
        ...(self.aboard?.requester_citizen_id === requesterId ? { passageiro_a_bordo: true } : {}),
      },
      ...(live
        ? {
            pending_offer: {
              kind: live.kind,
              expires_at: live.expires_at,
              ...(live.amount_cents !== undefined ? { amount_cents: live.amount_cents } : {}),
              ...(live.unit ? { unit: live.unit } : {}),
              ...(live.delay_minutes !== undefined ? { delay_minutes: live.delay_minutes } : {}),
            },
          }
        : {}),
    });
    return { ...route, context, civic, requesterId, requesterLabel: req.label, served: Boolean(served), ...(delegate?.voice?.temperament ? { temper: delegate.voice.temperament } : {}), ...(brief.tone ? { tone: brief.tone } : {}) };
  }

  /**
   * Fase 3: a decisão. Ordem de locks: evento → NPC → world_clock → seq. Turnos do mesmo NPC
   * são serializados (2 mensagens simultâneas nunca criam 2 tarefas) e só passam na ordem de
   * ingestão (mensagem anterior ainda pendente ⇒ deferred).
   */
  private async commit(
    client: PoolClient,
    eventId: string,
    prep: Prepared,
    turn: ParsedTurn,
    choice?: PoliticalChoice,
  ): Promise<InboundOutcome> {
    const { msg, npcId } = prep;
    if (!(await this.lockInbound(client, eventId))) return { status: 'missing' };
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [NPC_LOCK_CLASS, npcId]);
    const processed = await this.processed(client, eventId);
    if (processed) return processed;
    const requesterId = await this.requester(client, msg.from_citizenid);
    const vt = await this.deps.clock.peek(client);
    const { snapshot, phone_number: npcPhone } = await readNpcSnapshot(client, npcId, vt, {
      defaultReservationWageCents: this.cfg.defaultReservationWageCents,
    });
    if (await this.earlierPending(client, npcId, npcPhone, prep.ingestSeq)) return { status: 'deferred' };
    const delegate = this.deps.delegation ? await this.deps.delegation.resolve(client, { npcId, requesterId, at: vt }) : null;
    const req = withPrincipal(await readRequesterSnapshot(client, snapshot, requesterId, vt), delegate);
    // Oferta pendente gravada (só a mais recente do par vale): o "sim" responde a ela.
    snapshot.pending_offers = await loadPendingOffers(client, npcId, requesterId);
    // Turno delegado (F5-18): trava e lê o executor depois do NPC endereçado (ordem fixa
    // endereçado → executor; o turno do próprio executor só trava ele mesmo).
    let validationSnap = snapshot;
    if (delegate) {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [NPC_LOCK_CLASS, delegate.executorId]);
      const exec = await readNpcSnapshot(client, delegate.executorId, vt, { defaultReservationWageCents: this.cfg.defaultReservationWageCents });
      validationSnap = delegatedSnapshot(exec.snapshot, snapshot);
    }
    if (delegate?.duty) validationSnap = { ...validationSnap, duty: delegate.duty };
    const executorId = delegate?.executorId ?? npcId;
    const standby = this.deps.standby ? await this.deps.standby.forRequest(client, executorId, requesterId) : null;
    if (standby) validationSnap = { ...validationSnap, standby };
    let resolved = await this.resolver.resolve(client, turn.intents, {
      npc_citizen_id: executorId,
      requester_citizen_id: requesterId,
      requester_qbox_citizenid: req.qbox_citizenid,
    });
    // Cargo público do NPC endereçado (governo ligado, lido uma vez no contexto): registro da resposta e
    // regra do pedido político. O tom só é lido quando há pedido político (é ele que decide a relação),
    // junto com o que pesa para a pessoa (interesse, persona, conta do voto) e a escolha da IA.
    const political = turn.intents.some((i) => i.kind === 'POLITICAL_REQUEST');
    if (this.cfg.civic && prep.civic) {
      const civic = political ? { ...prep.civic.civic, regard: await this.politicalRegard(client, npcId, requesterId, vt, turn, msg.text, prep.tone) } : prep.civic.civic;
      validationSnap = { ...validationSnap, civic };
      req.governor = prep.civic.requesterIsGovernor;
      if (political) resolved = await withPoliticalStance(client, resolved, { npcId, civic, at: vt, relCfg: this.relCfg, politics: this.deps.politics, choice });
    }
    const validated = validate(resolved, validationSnap, req, { now: vt.toISOString() }, this.cfg.validator, {
      message_text: spokenText(msg.text),
      inbound_event_id: eventId,
    });

    // Destinatário validado e normalizado NESTA transação, antes de qualquer tarefa: sem endereço
    // que a ponte aceite, recusa o turno (sem decisão, sem tarefa, sem comando).
    const channel = this.channelOf(msg);
    const addr = replyAddressFor(channel, npcPhone, req.qbox_citizenid ?? '', msg.from_number);
    if (!addr) {
      await this.event(client, 'agent.inbound_ignored', `event:${eventId}`, { citizen_id: npcId, reason: 'reply_target_invalid' }, null);
      return { status: 'ignored' };
    }
    const replyTarget: ReplyTarget = {
      ...addr,
      requester_label: req.label,
      npc_name: snapshot.display_name,
      ...(delegate?.voice ? { voice: delegate.voice } : {}),
      ...(prep.civic?.title && prep.civic.civic.role !== 'civil' ? { persona_role: prep.civic.title } : {}),
      ...(prep.context.memories.length > 0 ? { memories: prep.context.memories.map((m) => m.text) } : {}),
      ...(prep.context.world_brief?.length ? { world_brief: prep.context.world_brief } : {}),
      ...(prep.filler ? { filler: prep.filler } : {}),
    };
    // ADR 0010 §8.1: atos sociais (social_acts → par → carma → memórias), faixas do tom em
    // decision.reply_facts.tone, R-REL-01 e a pergunta/resposta social. Antes de compor e
    // conferir a resposta: o texto conferido aqui é o mesmo que deliverReply recompõe.
    // Travas: o NPC já está travado (readNpcSnapshot); daqui só o par NPC → falante (§8.3).
    const social = await this.social.apply(client, {
      eventId,
      npcId,
      speakerId: requesterId,
      speakerLabel: req.label,
      // Pergunta meta (ADR 0013 §3.2): nenhum ato social, nem pela detecção por léxico do texto.
      text: turn.intents[0]?.kind === 'SMALL_TALK' && turn.intents[0].topic === 'meta' ? '' : spokenText(msg.text),
      turn,
      decision: validated,
      at: vt,
      ingestSeq: prep.ingestSeq,
      npcPhone,
      speakerQboxId: msg.from_citizenid ?? null,
      // Oferta viva DESTE NPC a ESTE jogador: o "sim" é dela, não da pergunta social.
      liveOffer: (snapshot.pending_offers ?? []).some(
        (o) => o.requester_citizen_id === requesterId && o.npc_citizen_id === npcId && Date.parse(o.expires_at) > vt.getTime(),
      ),
    });
    // O id da decisão nasce aqui porque é a semente da variante do template (a mesma que a 2ª
    // transação vai recompor) e a causa do contrato/oferta.
    const decisionId = randomUUID();
    // Ofertas (ADR 0004 §4.6): encerra/confirma a respondida (contrato em occupations ANTES das
    // tarefas do plano) e grava a nova. Regra dura do emprego que falhar muda a decisão (R14).
    const decision = await applyOfferEffects(client, {
      decision: social,
      npcId,
      requesterId,
      eventId,
      decisionId,
      vt,
      ttlMinutes: this.cfg.validator.offerTtlMinutes,
    });
    // A resposta (template + ReplyGuard) já é composta e conferida contra o contrato aqui: um
    // payload que o outbox recusaria derruba o turno antes de criar tarefa (vira turno falho).
    const reply = selectReply(decision, replyCtxOf(decisionId, replyTarget), undefined, this.deps.metrics);
    assertSendable(channel, npcId, addr, reply.text);
    // Canal e tom da resposta (regra): gravados com a decisão, a recomposição não relê nada.
    if (channel === 'presencial') {
      replyTarget.channel = 'presencial';
      replyTarget.tone = toneAfterFiller(classifyTone(decision, spokenText(msg.text)), prep.filler);
    }

    // 1) Decisão (com o que a resposta vai descrever) + evento de domínio.
    await client.query(
      `INSERT INTO agent_decisions (id, inbound_event_id, citizen_id, requester_citizen_id, parser, fallback_reason, intents,
                                    outcome, reasons, reply_facts, virtual_time, decision, reply_target)
       VALUES ($13, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        eventId,
        npcId,
        requesterId,
        turn.parser,
        turn.fallback_reason ?? null,
        JSON.stringify(turn),
        decision.outcome,
        decision.reasons,
        JSON.stringify(decision.reply_facts),
        vt,
        JSON.stringify(decision),
        JSON.stringify(replyTarget),
        decisionId,
      ],
    );
    await this.event(
      client,
      'agent.decision_made',
      `event:${eventId}`,
      { decision_id: decisionId, citizen_id: npcId, outcome: decision.outcome, reasons: decision.reasons },
      vt,
    );

    // 2) Memórias do próprio NPC (mensagem lida e decisão), idempotentes por caused_by.
    await this.memories(client, npcId, requesterId, eventId, decisionId, msg.text, decision, req.label, vt);
    // 2b) Pedido político: o efeito da opção escolhida (compromisso de voto, compromisso da pessoa, aviso à bancada).
    if (this.cfg.civic && decision.reply_facts.political?.option) {
      await applyPoliticalEffects(client, {
        decision,
        decisionId,
        eventId,
        npcId,
        npcName: snapshot.display_name,
        npcTitle: prep.civic?.title,
        requesterId,
        label: req.label,
        at: vt,
        relCfg: this.relCfg,
        politics: this.deps.politics,
      });
    }

    // 3) Tarefas (só aceite) e cancelamentos validados. Comandos físicos saem do TaskEngine.
    let taskIds: string[] = [];
    if (decision.outcome === 'accept' && decision.plan.length > 0) {
      taskIds = await this.deps.engine.insertPlan(client, {
        npc_citizen_id: executorId,
        requester_citizen_id: requesterId,
        requester_label: req.label,
        decision_id: decisionId,
        caused_by: `event:${eventId}`,
        transition_caused_by: `decision:${decisionId}`,
        plan: decision.plan,
      });
    }
    // Apressar (custo determinístico): cada pedido de pressa irrita um pouco o NPC; acima do teto
    // diário o pedido é negado (ritmo normal) e a irritação é maior, com perda de confiança.
    if (decision.rush_request && this.relCfg.enabled) {
      const refused = decision.rush_request === 'refused';
      await writeEntry(client, this.relCfg, {
        subject: npcId,
        object: requesterId,
        kind: refused ? 'rush_abuse' : 'rush_request',
        source: 'task',
        idempotencyKey: `decision:${decisionId}:rush:${npcId}:${requesterId}`,
        causedBy: `decision:${decisionId}`,
        at: vt,
        delta: (_cur, temp) => eventDelta(refused ? { anger: 5, trust: -2 } : { anger: 2 }, temp),
      });
    }
    // Acordado para o patrão (sobreaviso 24 h): custo determinístico, uma irritação leve por pedido.
    if (decision.reply_facts.woke_up && decision.outcome === 'accept' && this.relCfg.enabled) {
      await writeEntry(client, this.relCfg, {
        subject: npcId,
        object: requesterId,
        kind: 'woken_up',
        source: 'task',
        idempotencyKey: `decision:${decisionId}:woken:${npcId}:${requesterId}`,
        causedBy: `decision:${decisionId}`,
        at: vt,
        delta: (_cur, temp) => eventDelta({ anger: 1 }, temp),
      });
    }
    // Patrão atendido fora do expediente, acordado: custo leve, sem cobrança em dinheiro (BACKLOG).
    if (decision.reply_facts.off_shift && decision.outcome === 'accept' && this.relCfg.enabled) {
      await writeEntry(client, this.relCfg, {
        subject: npcId,
        object: requesterId,
        kind: 'off_shift_call',
        source: 'task',
        idempotencyKey: `decision:${decisionId}:offshift:${npcId}:${requesterId}`,
        causedBy: `decision:${decisionId}`,
        at: vt,
        delta: (_cur, temp) => eventDelta({ anger: 1 }, temp),
      });
    }
    // Também na chamada direta (quem respondeu é quem executa): o governador falando com o motorista
    // dele leva a comitiva como pelo chefe (a delegação decide se o pedido é dela).
    if (this.deps.delegation && taskIds.length > 0) {
      await this.deps.delegation.afterPlan(client, {
        npcId,
        executorId,
        requesterId,
        decisionId,
        taskIds,
        causedBy: `decision:${decisionId}`,
        at: vt,
      });
    }
    if (decision.cancel && decision.cancel.task_ids.length > 0) {
      await this.deps.engine.cancelTasks(client, decision.cancel.task_ids, 'requester_cancel', `decision:${decisionId}`);
    }
    this.deps.logger.info(
      {
        event_id: eventId,
        decision_id: decisionId,
        citizen_id: npcId,
        citizenid: msg.from_citizenid,
        caused_by: `event:${eventId}`,
        outcome: decision.outcome,
        reasons: decision.reasons,
        task_ids: taskIds,
        parser: turn.parser,
        ...(turn.fallback_reason ? { fallback_reason: turn.fallback_reason } : {}),
      },
      'agente: decisão',
    );
    return { status: 'decided', decision_id: decisionId, outcome: decision.outcome, reasons: decision.reasons, task_ids: taskIds };
  }

  /**
   * Erro de domínio/determinístico no turno não pode travar a fila nem o NPC (PLAN §5.6):
   * nada do turno fica, registra-se agent.turn_failed e o jogador recebe uma resposta neutra
   * (sem tarefa nem comando físico). Idempotente pelo lock do evento e pela chave do comando.
   */
  private async fail(eventId: string, msg: InboundMsg, npcId: string, err: unknown): Promise<InboundOutcome> {
    return withTransaction(this.deps.pool, async (client) => {
      if (!(await this.lockInbound(client, eventId))) return { status: 'missing' };
      const processed = await this.processed(client, eventId);
      if (processed) return processed;
      this.deps.logger.error(
        { err, event_id: eventId, citizen_id: npcId, citizenid: msg.from_citizenid, caused_by: `event:${eventId}` },
        'ALERTA agente: turno falhou; resposta neutra',
      );
      // Sem a mensagem crua (erros do pg podem trazer dados da linha, inclusive texto do
      // jogador): só o código/classe e um hash para casar com o log, que tem o texto.
      await this.event(client, 'agent.turn_failed', `event:${eventId}`, { citizen_id: npcId, ...errorFingerprint(err) }, null);
      // Contrato v0.2: to_number = número npwd de quem escreveu. Sem endereço válido, só o marcador.
      const channel = this.channelOf(msg);
      const addr = replyAddressFor(channel, msg.to_number, msg.from_citizenid, msg.from_number);
      if (addr) {
        await this.send(client, {
          ...replyCommand(channel, npcId, addr, TURN_FAILED_REPLY, 'neutro'),
          causedBy: `event:${eventId}`,
          idempotencyKey: `event:${eventId}:turn_failed`,
        });
      }
      return { status: 'failed' };
    });
  }

  /** Trava o evento (um turno por evento, entre instâncias) e o lê. */
  private async lockInbound(client: PoolClient, eventId: string): Promise<InboundRow | null> {
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INBOUND_LOCK_CLASS, eventId]);
    const { rows } = await client.query<{ payload: InboundMsg; ingest_seq: string; received_at: Date; stale: boolean }>(
      `SELECT payload, ingest_seq, received_at, received_at < now() - make_interval(secs => $2) AS stale
         FROM world_events WHERE id = $1 AND type = 'phone.message.inbound'`,
      [eventId, this.cfg.inboundMaxAgeS],
    );
    const r = rows[0];
    return r ? { msg: r.payload, ingest_seq: r.ingest_seq, received_at: r.received_at, stale: r.stale } : null;
  }

  /** Já processado? decisão (duplicate com o id) ou marcador terminal. */
  private async processed(client: PoolClient, eventId: string): Promise<InboundOutcome | null> {
    const d = await client.query<{ id: string; outcome: Decision['outcome']; reasons: string[] }>(
      'SELECT id, outcome, reasons FROM agent_decisions WHERE inbound_event_id = $1',
      [eventId],
    );
    if (d.rows[0]) {
      const e = d.rows[0];
      const t = await client.query<{ id: string }>('SELECT id FROM tasks WHERE decision_id = $1 ORDER BY chain_seq', [e.id]);
      return { status: 'duplicate', decision_id: e.id, outcome: e.outcome, reasons: e.reasons, task_ids: t.rows.map((r) => r.id) };
    }
    const m = await client.query(
      `SELECT 1 FROM world_events WHERE type IN ('agent.inbound_ignored', 'agent.turn_failed') AND caused_by = $1 LIMIT 1`,
      [`event:${eventId}`],
    );
    return m.rowCount ? { status: 'duplicate' } : null;
  }

  /**
   * Há mensagem anterior para o mesmo NPC ainda sem turno (dentro da janela)? Pelo número do NPC
   * (a ingestão completa to_number das conversas presenciais); NPC sem número: pelo UUID.
   */
  private async earlierPending(client: PoolClient, npcId: string, npcPhone: string | null, ingestSeq: string): Promise<boolean> {
    const key = npcPhone ? 'to_number' : 'to_citizen_id';
    const { rowCount } = await client.query(
      `SELECT 1 FROM world_events e
        WHERE e.type = 'phone.message.inbound' AND e.payload->>'${key}' = $1 AND e.ingest_seq < $2
          AND e.received_at >= now() - make_interval(secs => $3)
          AND ${PENDING_INBOUND_SQL}
        LIMIT 1`,
      [npcPhone ?? npcId, ingestSeq, this.cfg.inboundMaxAgeS],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Comando direto nesta transação (relógio antes do comando: world_clock → seq). */
  private async send(client: PoolClient, input: EnqueueInput): Promise<void> {
    await this.deps.clock.stamp(client);
    logEnqueued(this.deps.logger, input, await enqueueCommand(client, input));
  }

  /**
   * Parse com teto de tempo (ADR §5.2): AbortSignal para o parser e corrida contra o prazo.
   * O LLM que falha recai nas regras com o motivo distinguido: timeout (prazo do turno),
   * schema_invalid (saída fora do schema) ou api_error (demais erros). O parser por regras que
   * falha é bug e vira turno falho.
   */
  private async parseWithDeadline(context: AgentContext, eventId: string): Promise<ParsedTurn> {
    // ADR 0013 §3.2: pergunta meta ('você é um NPC?') vira conversa fiada com deflect, sem ato
    // social e sem chamar o parser (nem o LLM). Num pedido misto só as frases meta caem; o resto
    // segue para o parser, e o deflect só acontece se não sobrar nada.
    const split = splitMeta(context.message.text);
    if (split.hadMeta) {
      if (split.empty) return META_TURN;
      context = { ...context, message: { ...context.message, text: split.rest } };
    }
    try {
      return await this.raceDeadline(this.parser, context, eventId);
    } catch (err) {
      // Só SQLSTATE transitório (ex.: orçamento no banco) repete o turno; erro de rede do SDK do
      // LLM recai nas regras (api_error) em vez de repetir a chamada paga.
      if (this.parser.name !== 'llm' || isTransientSqlState(err)) throw err;
      this.deps.logger.warn({ err, event_id: eventId }, 'agente: parse LLM falhou ou estourou o teto do turno; usando regras');
      const reason = err instanceof TurnDeadlineError ? 'timeout' : (err as { name?: unknown } | null)?.name === 'ZodError' ? 'schema_invalid' : 'api_error';
      const t = await this.raceDeadline(this.rules, context, eventId);
      return { ...t, fallback_reason: reason };
    }
  }

  private async raceDeadline(parser: IntentParser, context: AgentContext, eventId: string): Promise<ParsedTurn> {
    const signal = AbortSignal.timeout(this.cfg.turnTimeoutMs);
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      onAbort = () => reject(new TurnDeadlineError(this.cfg.turnTimeoutMs));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([parser.parse({ context, inbound_event_id: eventId, signal }), timeout]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Cidadão do solicitante. Se o jogador ainda não existe como cidadão (o registro completo é
   * do B2 no player.loaded), cria a linha mínima de jogador para a decisão ter referência.
   */
  private async requester(client: PoolClient, citizenid: string): Promise<string> {
    await client.query(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1)
       ON CONFLICT (qbox_citizenid) DO NOTHING`,
      [citizenid],
    );
    const { rows } = await client.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [citizenid]);
    return rows[0]!.id;
  }

  /**
   * Resumo do mundo por cargo (emenda ao ADR 0004 §4.2), com o teto LW_AGENT_BRIEF_CHARS, e o tom do
   * par (o vínculo com quem fala, só com as relações ligadas), lido uma vez por turno. O resumo é
   * contexto, não decisão: roda num SAVEPOINT, e qualquer falha (erro de leitura, SQLSTATE como
   * 57014 ou 22P02) volta até ele e o turno segue sem resumo. Só erro transitório (serialização,
   * conexão) sobe, para o worker tentar de novo.
   */
  private async worldBrief(
    client: PoolClient,
    npcId: string,
    requesterId: string,
    at: Date,
    civic: CivicRead,
    insider: boolean,
  ): Promise<{ lines: string[]; tone?: Tone }> {
    if (this.cfg.briefChars <= 0) return { lines: [] };
    await client.query('SAVEPOINT world_brief');
    try {
      const tone = this.relCfg.enabled ? await readTone(client, this.relCfg, npcId, requesterId, at) : undefined;
      const lines = await readWorldBrief(client, {
        npcId,
        requesterId,
        at,
        civic,
        insider,
        ...(tone ? { tone } : {}),
        cap: { ...DEFAULT_BRIEF_CAP, maxChars: this.cfg.briefChars },
      });
      await client.query('RELEASE SAVEPOINT world_brief');
      return { lines, ...(tone ? { tone } : {}) };
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT world_brief');
      if (isTransientSqlState(err)) throw err;
      this.deps.logger.warn({ npc_id: npcId, ...errorFingerprint(err) }, 'agente: resumo do mundo falhou; turno segue sem ele');
      return { lines: [] };
    }
  }

  private async memories(
    client: PoolClient,
    npcId: string,
    requesterId: string,
    eventId: string,
    decisionId: string,
    text: string,
    d: Decision,
    label: string,
    vt: Date,
  ): Promise<void> {
    const smallTalk = d.primary_intent === 'SMALL_TALK';
    // ADR 0013 §3.2: o texto do contato com trecho meta vira 'falou umas coisas sem sentido'
    // antes de virar memória (só nível 1 e autorreferência; o nível 2 não roda na entrada).
    const split = splitMeta(text);
    const meta = split.hadMeta && split.empty;
    const spoken = split.hadMeta ? split.rest : text;
    const clipped = spoken.length > 160 ? `${spoken.slice(0, 157)}...` : spoken;
    // Em palavras (nunca o código da regra): a memória volta ao contexto do parser e do compositor.
    const pol = d.reply_facts.political;
    const why = reasonWords(d.reasons, d.reply_facts);
    const decided = pol && d.primary_intent === 'POLITICAL_REQUEST'
      ? politicalDecisionWords(pol, label)
      : d.outcome === 'accept'
        ? `Aceitei o pedido de ${label}${d.reply_facts.place_label ? ` (${safeLabel(d.reply_facts.place_label, 'um lugar')})` : ''}.`
        : d.outcome === 'decline'
          ? `Recusei o pedido de ${label}${why ? ` (${why})` : ''}.`
          : `Respondi a ${label}.`;
    const rows: [string, string, number, string][] = [
      [meta ? `${label} falou umas coisas sem sentido.` : `${label} pediu: «${clipped}»`, `event:${eventId}`, smallTalk ? 2 : 3, `conversation:${eventId}`],
      [decided, `decision:${decisionId}`, d.outcome === 'accept' ? 4 : 5, `conversation:${eventId}`],
    ];
    for (const [content, causedBy, importance, source] of rows) {
      // Repositório do C1: idempotência pelo memories_idem com alvo explícito.
      await writeMemory(client, {
        citizen_id: npcId,
        kind: 'episodic',
        content,
        source,
        importance,
        subject_ref: `citizen:${requesterId}`,
        caused_by: causedBy,
        virtual_time: vt.toISOString(),
      });
    }
    // ADR §3.3/§9.2: a busca usou a posição que o jogador compartilhou ("aqui", "vem me
    // buscar"): o NPC passa a SABER dela por ter sido contada — fato com fonte told_by.
    const shared = d.outcome === 'accept'
      ? d.plan.find((t) => t.type === 'PICKUP_PLAYER' && t.params.pickup.kind === 'live_position')
      : undefined;
    if (shared && shared.type === 'PICKUP_PLAYER' && shared.params.pickup.kind === 'live_position') {
      const c = shared.params.pickup.coords;
      await writeMemory(client, {
        citizen_id: npcId,
        kind: 'fact',
        subject_ref: `citizen:${requesterId}`,
        predicate: 'shared_location',
        content: `${label} compartilhou a localização: (${c.x.toFixed(1)}, ${c.y.toFixed(1)}, ${c.z.toFixed(1)}) em ${shared.params.pickup.observed_at}.`,
        source: `told_by:${requesterId}`,
        importance: 2,
        caused_by: `decision:${decisionId}`,
        virtual_time: vt.toISOString(),
      });
    }
  }

  private async event(client: PoolClient, type: string, causedBy: string, payload: object, vt: Date | null): Promise<void> {
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
       VALUES (gen_random_uuid(), $1, $2, now(), $3, $4)`,
      [type, JSON.stringify(payload), vt, causedBy],
    );
  }
}
