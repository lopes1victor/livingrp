// Turno do agente (ADR 0004 §4): InboundRouter → ContextAssembler → IntentParser →
// IntentResolver → Validator → DecisionCommitter. Tudo numa transação (a do evento):
// decisão, tarefas, comandos e resposta gravam juntos ou nada grava.
//
// IA propõe, regras validam: o parser só devolve intenções; o Validator (puro) decide; este
// módulo só grava o que a Decision mandou. Recusa/pergunta = zero tarefas e zero comandos
// físicos (só a resposta phone.send_message).
import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { EventPayload } from '../bridge/contract.js';
import type { VirtualClock } from '../clock/clock.js';
import { enqueueCommand, type EnqueueInput } from '../commands/outbox.js';
import { isRetryableTxError, type PoolClient } from '../db.js';
import {
  DEFAULT_VALIDATOR_CONFIG,
  RuleBasedIntentParser,
  selectReply,
  validate,
  type Decision,
  type IntentParser,
  type ValidatorConfig,
} from '../domain/agent/index.js';
import { writeMemory } from '../domain/memory/index.js';
import type { EventHandlerRegistry } from '../events/registry.js';
import type { TaskEngine } from '../tasks/TaskEngine.js';
import { BasicContextAssembler, type ContextAssembler } from './ContextAssembler.js';
import { IntentResolver } from './IntentResolver.js';
import { readNpcSnapshot, readRequesterSnapshot } from './snapshot.js';

/** Classe da chave do advisory lock por NPC (forma de 2 chaves: não colide com as de 1 chave). */
const NPC_LOCK_CLASS = 4100;

export interface AgentConfig {
  validator: ValidatorConfig;
  /** LW_POSITION_MAX_AGE_S */
  positionMaxAgeS: number;
  defaultReservationWageCents: number;
  /** LW_AGENT_TURN_TIMEOUT_MS: teto do parse do turno (ADR §5.2). */
  turnTimeoutMs: number;
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  validator: DEFAULT_VALIDATOR_CONFIG,
  positionMaxAgeS: 120,
  defaultReservationWageCents: 15_000,
  turnTimeoutMs: 12_000,
};

/** Resposta neutra quando o turno falha por erro de domínio (nada é decidido nem executado). */
export const TURN_FAILED_REPLY = 'Agora não consigo, te respondo já.';
/** Resposta R04 a mensagem para NPC rebaixado (agregado): sem turno do agente. */
export const AGGREGATED_REPLY = 'Agora não consigo. Depois te falo.';

/** Erros transitórios de infraestrutura: só esses viram 503 (a ponte reenvia o lote). */
/** Código/classe do erro e hash da mensagem (para casar com o log sem gravar o texto). */
export function errorFingerprint(err: unknown): { error_code: string; error_hash: string } {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'Error';
  const message = typeof e?.message === 'string' ? e.message : String(err);
  return { error_code: code.slice(0, 64), error_hash: createHash('sha256').update(message).digest('hex').slice(0, 16) };
}

export function isTransientError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return false;
  return isRetryableTxError(err) || code.startsWith('08') || ['57P01', '57P02', '57P03', '53300'].includes(code);
}

export interface TurnResult {
  decision_id: string;
  outcome: Decision['outcome'];
  reasons: string[];
  task_ids: string[];
  /** false = decisão já existia para este evento (reentrega): nada foi refeito. */
  created: boolean;
}

export interface AgentDeps {
  clock: Pick<VirtualClock, 'peek' | 'stamp'>;
  engine: TaskEngine;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  parser?: IntentParser;
  assembler?: ContextAssembler;
  config?: Partial<AgentConfig>;
}

export class AgentService {
  private readonly parser: IntentParser;
  private readonly assembler: ContextAssembler;
  private readonly cfg: AgentConfig;
  private readonly resolver: IntentResolver;

  constructor(private readonly deps: AgentDeps) {
    // Até existir o worker de turno (BACKLOG), o turno roda na transação do evento: um parser
    // lento (LLM) seguraria a ponte e o pool. Só o parser por regras é aceito aqui.
    if (deps.parser && deps.parser.name !== 'rules') {
      throw new Error(`AgentService: parser '${deps.parser.name}' exige o worker de turno; use o parser por regras`);
    }
    this.parser = deps.parser ?? new RuleBasedIntentParser();
    this.assembler = deps.assembler ?? new BasicContextAssembler();
    this.cfg = { ...DEFAULT_AGENT_CONFIG, ...deps.config };
    this.resolver = new IntentResolver({ positionMaxAgeS: this.cfg.positionMaxAgeS });
  }

  /** InboundRouter: liga phone.message.inbound ao turno do agente (na transação do evento). */
  register(events: EventHandlerRegistry): void {
    events.on('phone.message.inbound', 'agent', async (event, ctx) => {
      await this.handleInbound(ctx.client, event.id, event.payload, ctx.enqueueCommand);
    });
  }

  /**
   * Um turno. Idempotente por inbound_event_id (agent_decisions UNIQUE): reentrega não
   * refaz nada. Turnos do mesmo NPC são serializados por advisory lock (2 mensagens
   * simultâneas nunca criam 2 tarefas). Ordem de locks: NPC → world_clock → seq.
   */
  async handleInbound(
    client: PoolClient,
    eventId: string,
    msg: EventPayload<'phone.message.inbound'>,
    enqueue?: (input: EnqueueInput) => void,
  ): Promise<TurnResult | null> {
    const npc = await client.query<{ id: string; population_tier: string | null }>(
      `SELECT id, population_tier FROM citizens WHERE kind = 'npc' AND phone_number = $1`, [
      msg.to_number,
    ]);
    const npcId = npc.rows[0]?.id;
    if (!npcId) {
      await this.event(client, 'agent.inbound_ignored', `event:${eventId}`, { to_number: msg.to_number, reason: 'not_npc_number' }, null);
      return null;
    }
    if (npc.rows[0]!.population_tier !== 'individual') {
      // Rebaixado (ADR 0006 §8): fora das camadas de atividade. Sem turno, sem decisão e sem
      // tarefa; recusa R04 (indisponível), uma vez por evento (idempotente pela chave).
      await this.event(
        client,
        'agent.inbound_ignored',
        `event:${eventId}`,
        { to_number: msg.to_number, citizen_id: npcId, reason: 'npc_aggregated', decline: 'R04_NPC_UNAVAILABLE' },
        null,
      );
      await this.dispatch(
        client,
        [
          {
            type: 'phone.send_message',
            payload: { from_number: msg.to_number, to_citizenid: msg.from_citizenid, to_number: msg.from_number, text: AGGREGATED_REPLY },
            causedBy: `event:${eventId}`,
            idempotencyKey: `event:${eventId}:npc_aggregated`,
          },
        ],
        enqueue,
      );
      return null;
    }
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [NPC_LOCK_CLASS, npcId]);

    const existing = await client.query<{ id: string; outcome: Decision['outcome']; reasons: string[] }>(
      'SELECT id, outcome, reasons FROM agent_decisions WHERE inbound_event_id = $1',
      [eventId],
    );
    if (existing.rows[0]) {
      const e = existing.rows[0];
      const t = await client.query<{ id: string }>('SELECT id FROM tasks WHERE decision_id = $1 ORDER BY chain_seq', [e.id]);
      return { decision_id: e.id, outcome: e.outcome, reasons: e.reasons, task_ids: t.rows.map((r) => r.id), created: false };
    }

    // Erro de domínio/determinístico no turno não pode devolver 503 nem travar o lote da ponte
    // (PLAN §5.6): o turno roda num SAVEPOINT; se falhar, nada dele fica, o evento é gravado,
    // registra-se agent.turn_failed e o jogador recebe uma resposta neutra (sem tarefa nem
    // comando físico). Só erros transitórios (40P01/40001, conexão) sobem e viram 503.
    const queued: EnqueueInput[] = [];
    await client.query('SAVEPOINT lw_agent_turn');
    let result: TurnResult;
    try {
      result = await this.runTurn(client, eventId, msg, npcId, (c) => queued.push(c));
      await client.query('RELEASE SAVEPOINT lw_agent_turn');
    } catch (err) {
      if (isTransientError(err)) throw err;
      await client.query('ROLLBACK TO SAVEPOINT lw_agent_turn');
      await client.query('RELEASE SAVEPOINT lw_agent_turn');
      this.deps.logger.error(
        { err, event_id: eventId, citizen_id: npcId, citizenid: msg.from_citizenid, caused_by: `event:${eventId}` },
        'ALERTA agente: turno falhou; resposta neutra',
      );
      // Sem a mensagem crua (erros do pg podem trazer dados da linha, inclusive texto do
      // jogador): só o código/classe e um hash para casar com o log, que tem o texto.
      await this.event(client, 'agent.turn_failed', `event:${eventId}`, { citizen_id: npcId, ...errorFingerprint(err) }, null);
      queued.length = 0;
      queued.push({
        type: 'phone.send_message',
        // Contrato v0.2: to_number = número npwd de quem escreveu.
        payload: { from_number: msg.to_number, to_citizenid: msg.from_citizenid, to_number: msg.from_number, text: TURN_FAILED_REPLY },
        causedBy: `event:${eventId}`,
        idempotencyKey: `event:${eventId}:turn_failed`,
      });
      await this.dispatch(client, queued, enqueue);
      return null;
    }
    await this.dispatch(client, queued, enqueue);
    return result;
  }

  /**
   * Resposta pelo enfileiramento ADIADO do evento (ctx.enqueueCommand: o INSERT sai no fim da
   * transação, depois do stamp do relógio). Chamada direta (sem ctx): relógio e INSERT aqui.
   */
  private async dispatch(client: PoolClient, queued: EnqueueInput[], enqueue?: (input: EnqueueInput) => void): Promise<void> {
    if (queued.length === 0) return;
    if (enqueue) {
      for (const c of queued) enqueue(c);
      return;
    }
    await this.deps.clock.stamp(client); // world_clock → seq
    for (const c of queued) await enqueueCommand(client, c);
  }

  private async runTurn(
    client: PoolClient,
    eventId: string,
    msg: EventPayload<'phone.message.inbound'>,
    npcId: string,
    enqueue: (input: EnqueueInput) => void,
  ): Promise<TurnResult> {
    const requesterId = await this.requester(client, msg.from_citizenid);
    const vt = await this.deps.clock.peek(client);
    const { snapshot, phone_number: npcPhone } = await readNpcSnapshot(client, npcId, vt, {
      defaultReservationWageCents: this.cfg.defaultReservationWageCents,
    });
    const req = await readRequesterSnapshot(client, snapshot, requesterId, vt);

    const context = await this.assembler.assemble(client, {
      npc_citizen_id: npcId,
      requester_citizen_id: requesterId,
      requester_label: req.label,
      message_text: msg.text,
      received_at: new Date().toISOString(),
      now_virtual: vt.toISOString(),
      self_state: {
        activity: snapshot.activity.name,
        logical_place_label: snapshot.logical_place_label ?? '',
        on_shift: snapshot.on_shift,
        ...(snapshot.shift_ends_at ? { shift_ends_at: snapshot.shift_ends_at } : {}),
        vehicle_ok: snapshot.vehicle?.state === 'ok',
      },
    });
    const turn = await this.parseWithDeadline(context, eventId);
    const resolved = await this.resolver.resolve(client, turn.intents, {
      npc_citizen_id: npcId,
      requester_citizen_id: requesterId,
      requester_qbox_citizenid: req.qbox_citizenid,
    });
    const decision = validate(resolved, snapshot, req, { now: vt.toISOString() }, this.cfg.validator, { message_text: msg.text });

    // 1) Decisão + evento de domínio.
    const ins = await client.query<{ id: string }>(
      `INSERT INTO agent_decisions (inbound_event_id, citizen_id, requester_citizen_id, parser, fallback_reason, intents,
                                    outcome, reasons, reply_facts, virtual_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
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
      ],
    );
    const decisionId = ins.rows[0]!.id;
    await this.event(client, 'agent.decision_made', `event:${eventId}`, {
      decision_id: decisionId,
      citizen_id: npcId,
      outcome: decision.outcome,
      reasons: decision.reasons,
    }, vt);

    // 2) Memórias do próprio NPC (mensagem lida e decisão), idempotentes por caused_by.
    await this.memories(client, npcId, requesterId, eventId, decisionId, msg.text, decision, req.label, vt);

    // 3) Tarefas (só aceite) e cancelamentos validados. Comandos físicos saem do TaskEngine.
    let taskIds: string[] = [];
    if (decision.outcome === 'accept' && decision.plan.length > 0) {
      taskIds = await this.deps.engine.insertPlan(client, {
        npc_citizen_id: npcId,
        requester_citizen_id: requesterId,
        requester_label: req.label,
        decision_id: decisionId,
        caused_by: `event:${eventId}`,
        transition_caused_by: `decision:${decisionId}`,
        plan: decision.plan,
      });
    }
    if (decision.cancel && decision.cancel.task_ids.length > 0) {
      await this.deps.engine.cancelTasks(client, decision.cancel.task_ids, 'requester_cancel', `decision:${decisionId}`);
    }

    // 4) Resposta: template validado pelo ReplyGuard, que DESCREVE a decisão já gravada.
    if (npcPhone && req.qbox_citizenid) {
      const reply = selectReply(decision, { decision_id: decisionId, requester_label: req.label, npc_name: snapshot.display_name });
      enqueue({
        type: 'phone.send_message',
        // Contrato v0.2: to_number = número npwd de quem escreveu (responde no mesmo fio).
        payload: { from_number: npcPhone, to_citizenid: req.qbox_citizenid, to_number: msg.from_number, text: reply.text },
        causedBy: `decision:${decisionId}`,
        idempotencyKey: `decision:${decisionId}:reply`,
      });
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
      },
      'agente: decisão',
    );
    return { decision_id: decisionId, outcome: decision.outcome, reasons: decision.reasons, task_ids: taskIds, created: true };
  }

  /** Parse com teto de tempo (ADR §5.2): AbortSignal para o parser e corrida contra o prazo. */
  private async parseWithDeadline(context: Awaited<ReturnType<ContextAssembler['assemble']>>, eventId: string) {
    const signal = AbortSignal.timeout(this.cfg.turnTimeoutMs);
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error(`parse excedeu ${this.cfg.turnTimeoutMs} ms`));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([this.parser.parse({ context, inbound_event_id: eventId, signal }), timeout]);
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
    const quoted = text.length > 160 ? `${text.slice(0, 157)}...` : text;
    const decided =
      d.outcome === 'accept'
        ? `Aceitei o pedido de ${label}${d.reply_facts.place_label ? ` (${d.reply_facts.place_label})` : ''}.`
        : d.outcome === 'decline'
          ? `Recusei o pedido de ${label} (${d.reasons[0] ?? 'sem motivo'}).`
          : `Respondi a ${label} (${d.outcome}).`;
    const rows: [string, string, number, string][] = [
      [`${label} pediu: «${quoted}»`, `event:${eventId}`, smallTalk ? 2 : 3, `conversation:${eventId}`],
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
