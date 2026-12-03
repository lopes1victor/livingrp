// Turno do agente (ADR 0004 §4): InboundRouter → ContextAssembler → IntentParser →
// IntentResolver → Validator → DecisionCommitter. Tudo numa transação (a do evento):
// decisão, tarefas, comandos e resposta gravam juntos ou nada grava.
//
// IA propõe, regras validam: o parser só devolve intenções; o Validator (puro) decide; este
// módulo só grava o que a Decision mandou. Recusa/pergunta = zero tarefas e zero comandos
// físicos (só a resposta phone.send_message).
import type { Logger } from 'pino';
import type { EventPayload } from '../bridge/contract.js';
import type { VirtualClock } from '../clock/clock.js';
import { enqueueCommand } from '../commands/outbox.js';
import type { PoolClient } from '../db.js';
import {
  DEFAULT_VALIDATOR_CONFIG,
  RuleBasedIntentParser,
  selectReply,
  validate,
  type Decision,
  type IntentParser,
  type ValidatorConfig,
} from '../domain/agent/index.js';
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
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  validator: DEFAULT_VALIDATOR_CONFIG,
  positionMaxAgeS: 120,
  defaultReservationWageCents: 15_000,
};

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
    this.parser = deps.parser ?? new RuleBasedIntentParser();
    this.assembler = deps.assembler ?? new BasicContextAssembler();
    this.cfg = { ...DEFAULT_AGENT_CONFIG, ...deps.config };
    this.resolver = new IntentResolver({ positionMaxAgeS: this.cfg.positionMaxAgeS });
  }

  /** InboundRouter: liga phone.message.inbound ao turno do agente (na transação do evento). */
  register(events: EventHandlerRegistry): void {
    events.on('phone.message.inbound', 'agent', async (event, ctx) => {
      await this.handleInbound(ctx.client, event.id, event.payload);
    });
  }

  /**
   * Um turno. Idempotente por inbound_event_id (agent_decisions UNIQUE): reentrega não
   * refaz nada. Turnos do mesmo NPC são serializados por advisory lock (2 mensagens
   * simultâneas nunca criam 2 tarefas). Ordem de locks: NPC → world_clock → seq.
   */
  async handleInbound(client: PoolClient, eventId: string, msg: EventPayload<'phone.message.inbound'>): Promise<TurnResult | null> {
    const npc = await client.query<{ id: string }>(`SELECT id FROM citizens WHERE kind = 'npc' AND phone_number = $1`, [
      msg.to_number,
    ]);
    const npcId = npc.rows[0]?.id;
    if (!npcId) {
      await this.event(client, 'agent.inbound_ignored', `event:${eventId}`, { to_number: msg.to_number, reason: 'not_npc_number' }, null);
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
    const turn = await this.parser.parse({ context, inbound_event_id: eventId });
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
    await this.memories(client, npcId, eventId, decisionId, msg.text, decision, req.label, vt);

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
      await this.deps.clock.stamp(client, vt); // relógio antes do comando (world_clock → seq)
      await enqueueCommand(client, {
        type: 'phone.send_message',
        payload: { from_number: npcPhone, to_citizenid: req.qbox_citizenid, text: reply.text },
        causedBy: `decision:${decisionId}`,
        idempotencyKey: `decision:${decisionId}:reply`,
      });
    }
    this.deps.logger.info({ decision_id: decisionId, npc: npcId, outcome: decision.outcome, reasons: decision.reasons }, 'agente: decisão');
    return { decision_id: decisionId, outcome: decision.outcome, reasons: decision.reasons, task_ids: taskIds, created: true };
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
      await client.query(
        `INSERT INTO memories (citizen_id, content, source, importance, caused_by, virtual_time)
         SELECT $1, $2, $3, $4, $5, $6
          WHERE NOT EXISTS (SELECT 1 FROM memories WHERE citizen_id = $1 AND caused_by = $5)`,
        [npcId, content, source, importance, causedBy, vt],
      );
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
