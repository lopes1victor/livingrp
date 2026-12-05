// ContextAssembler (ADR 0004 §4.2). Interface do C3; a percepção completa (memórias com fonte,
// ranking e orçamento) é a do domínio (domain/agent/perception), ligada aqui pelo PgMemoryRetriever.
import type { AgentContext, DialogueTurn, MemorySnippet, PendingOfferSummary } from '../domain/agent/context.js';
import { selectMemories, type MemoryBudget } from '../domain/agent/perception/ContextAssembler.js';
import { PgMemoryRetriever } from '../domain/memory/repository.js';
import type { PoolClient } from '../db.js';

/** Memórias no contexto do turno: orçamento (LW_AGENT_MEMORY_TOKENS) e quantas ler antes de escolher. */
export interface MemoryContextConfig extends MemoryBudget {
  candidateLimit: number;
}

export const DEFAULT_MEMORY_CONTEXT: MemoryContextConfig = { maxTokens: 200, maxItems: 8, candidateLimit: 60 };

/**
 * Memórias do próprio NPC para o contexto (parser e compositor), já escolhidas pelo ranking da
 * percepção e cortadas pelo orçamento. `excludeSource` tira as da própria conversa (o compositor
 * não precisa ler de novo a mensagem e a decisão que ele vai descrever).
 */
/** Predicado do compromisso de pedido político sobre um projeto (politicalTurn.ts): `commitment_bill_<n>`. */
export const COMMITMENT_BILL_RE = /^commitment_bill_(\d+)$/;

export async function readMemorySnippets(
  client: PoolClient,
  args: { npcId: string; requesterId: string; message: string; now: string; cfg: MemoryContextConfig; excludeSource?: string },
): Promise<MemorySnippet[]> {
  if (args.cfg.maxTokens <= 0 || args.cfg.maxItems <= 0) return [];
  const retriever = new PgMemoryRetriever(client, args.npcId);
  const about = await retriever.aboutRequester(`citizen:${args.requesterId}`, 8);
  const recent = await retriever.active(args.cfg.candidateLimit);
  const records = [...about, ...recent].filter((r) => r.source !== args.excludeSource);
  // Privacidade entre jogadores: o que a pessoa sabe de OUTRO jogador (conversa, pedido, promessa) não
  // vai para a conversa com este. Fica o que é sobre quem fala, sobre NPCs, lugares e o mundo.
  const others = [...new Set(records.flatMap((r) => (r.subject_ref?.startsWith('citizen:') && r.subject_ref !== `citizen:${args.requesterId}` ? [r.subject_ref.slice(8)] : [])))];
  const players = others.length
    ? new Set((await client.query<{ id: string }>(`SELECT id FROM citizens WHERE id = ANY($1::uuid[]) AND kind = 'player'`, [others])).rows.map((r) => `citizen:${r.id}`))
    : new Set<string>();
  const visible = players.size ? records.filter((r) => !r.subject_ref || !players.has(r.subject_ref)) : records;
  // Compromisso ligado a um projeto (pedido político) acaba quando a votação dele fecha: sai do contexto.
  const billOf = (r: (typeof records)[number]) => (r.kind === 'commitment' ? COMMITMENT_BILL_RE.exec(r.predicate ?? '')?.[1] : undefined);
  const billNumbers = [...new Set(visible.flatMap((r) => billOf(r) ?? []))].map(Number);
  const open = billNumbers.length
    ? new Set(
        (
          await client.query<{ number: number }>(
            `SELECT number FROM bills WHERE number = ANY($1::int[]) AND status = 'voting' AND voting_deadline_virtual > $2`,
            [billNumbers, args.now],
          )
        ).rows.map((r) => String(r.number)),
      )
    : new Set<string>();
  const current = billNumbers.length ? visible.filter((r) => billOf(r) === undefined || open.has(billOf(r)!)) : visible;
  return selectMemories(current, { npcId: args.npcId, requesterId: args.requesterId, message: args.message, now: args.now, budget: args.cfg });
}

export interface AssembleInput {
  npc_citizen_id: string;
  requester_citizen_id: string;
  /** Como o NPC chama o contato (nunca o nome Qbox). */
  requester_label: string;
  message_text: string;
  received_at: string;
  now_virtual: string;
  self_state: AgentContext['self_state'];
  /** Vínculo que o NPC sabe ter com o contato sem emprego (ex.: o governador que ele serve). */
  requester_relationship?: string;
  /** Proposta viva do NPC para este solicitante (a mais recente), lida pelo motor. */
  pending_offer?: PendingOfferSummary;
  /** Cargo ou ocupação do NPC, em pt-BR (civic.ts). */
  npc_role?: string;
  /** Resumo do momento do mundo para este NPC (worldBrief.ts), já cortado. */
  world_brief?: string[];
}

/** Trocas recentes do par lidas para o contexto (mensagem do contato + resposta do NPC). */
export const DIALOGUE_TURNS = 4;
/** Janela do histórico em minutos VIRTUAIS (a conversa do mundo, não do relógio da máquina). */
export const DIALOGUE_WINDOW_MINUTES = 120;

/**
 * Últimas trocas DESTE NPC com ESTE solicitante (o que o próprio NPC leu e respondeu): texto da
 * mensagem de entrada e da resposta enfileirada de cada decisão, da mais antiga para a mais nova.
 * Leitura única do histórico do par: o parser (contexto do turno) e o LlmReplyComposer (resposta
 * de uma decisão já gravada, que passa `excludeDecisionId` para não ler a própria mensagem).
 * Entram também as mensagens que o NPC mandou ao solicitante por iniciativa própria (assessoria,
 * imprensa: npc_proactive_messages, migração 0048), na mesma janela: quando o contato responde a um
 * aviso, o NPC sabe o que perguntou.
 */
export async function readRecentDialogue(
  client: PoolClient,
  npcId: string,
  requesterId: string,
  nowVirtual: string | Date,
  opts: { excludeDecisionId?: string } = {},
): Promise<DialogueTurn[]> {
  const { rows } = await client.query<{ at: Date; inbound: string | null; reply: string | null }>(
    `SELECT d.virtual_time AS at, e.payload->>'text' AS inbound, c.payload->>'text' AS reply
       FROM agent_decisions d
       JOIN world_events e ON e.id = d.inbound_event_id
       LEFT JOIN bridge_commands c ON c.idempotency_key = 'decision:' || d.id::text || ':reply'
      WHERE d.citizen_id = $1 AND d.requester_citizen_id = $2 AND ($6::uuid IS NULL OR d.id <> $6::uuid)
        AND d.virtual_time > $4::timestamptz - make_interval(mins => $5) AND d.virtual_time <= $4::timestamptz
      ORDER BY d.virtual_time DESC, d.created_at DESC, d.id DESC
      LIMIT $3`,
    [npcId, requesterId, DIALOGUE_TURNS, nowVirtual, DIALOGUE_WINDOW_MINUTES, opts.excludeDecisionId ?? null],
  );
  const proactive = await client.query<{ at: Date; text: string }>(
    `SELECT virtual_time AS at, text FROM npc_proactive_messages
      WHERE npc_citizen_id = $1 AND to_citizen_id = $2
        AND virtual_time > $4::timestamptz - make_interval(mins => $5) AND virtual_time <= $4::timestamptz
      ORDER BY virtual_time DESC, id DESC LIMIT $3`,
    [npcId, requesterId, DIALOGUE_TURNS, nowVirtual, DIALOGUE_WINDOW_MINUTES],
  );
  const turns: Array<DialogueTurn & { t: number; o: number }> = [];
  let o = 0;
  for (const r of rows.reverse()) {
    const at = r.at.toISOString();
    if (r.inbound) turns.push({ from: 'contact', text: r.inbound.slice(0, 300), at, t: r.at.getTime(), o: o++ });
    if (r.reply) turns.push({ from: 'npc', text: r.reply.slice(0, 300), at, t: r.at.getTime(), o: o++ });
  }
  for (const r of proactive.rows.reverse()) {
    // O aviso vem antes de uma decisão do mesmo instante (foi ele que puxou a conversa).
    turns.push({ from: 'npc', text: r.text.slice(0, 300), at: r.at.toISOString(), t: r.at.getTime(), o: o++ - 1_000_000 });
  }
  if (proactive.rows.length === 0) return turns.map(({ t: _t, o: _o, ...d }) => d);
  turns.sort((a, b) => a.t - b.t || a.o - b.o);
  return turns.slice(-2 * DIALOGUE_TURNS).map(({ t: _t, o: _o, ...d }) => d);
}

/**
 * Monta o contexto do agente SÓ com dados do próprio NPC (percepção, PLAN §5.5).
 * Implementações recebem o client da transação do turno e nunca leem dados de outro cidadão.
 */
export interface ContextAssembler {
  assemble(client: PoolClient, input: AssembleInput): Promise<AgentContext>;
}

/**
 * Implementação mínima até o C1: persona a partir de citizens.traits do NPC, estado
 * próprio, as últimas trocas com o solicitante e a proposta viva, sem memórias. Suficiente para o RuleBasedIntentParser, que só lê
 * a mensagem.
 */
export class BasicContextAssembler implements ContextAssembler {
  /** Sem `memory`, o contexto sai sem memórias (comportamento anterior, usado nos testes). */
  constructor(private readonly memory?: MemoryContextConfig) {}

  async assemble(client: PoolClient, input: AssembleInput): Promise<AgentContext> {
    const { rows } = await client.query<{ first_name: string; last_name: string; tags: string[] | null }>(
      `SELECT first_name, last_name,
              CASE WHEN jsonb_typeof(traits->'tags') = 'array'
                   THEN ARRAY(SELECT jsonb_array_elements_text(traits->'tags')) END AS tags
         FROM citizens WHERE id = $1`,
      [input.npc_citizen_id],
    );
    const npc = rows[0];
    if (!npc) throw new Error(`NPC ${input.npc_citizen_id} não encontrado`);
    const memories = this.memory
      ? await readMemorySnippets(client, {
          npcId: input.npc_citizen_id,
          requesterId: input.requester_citizen_id,
          message: input.message_text,
          now: input.now_virtual,
          cfg: this.memory,
        })
      : [];
    return {
      npc: {
        citizen_id: input.npc_citizen_id,
        display_name: npc.first_name,
        persona: { summary: `${npc.first_name} ${npc.last_name}`.trim(), ...(npc.tags ? { traits: npc.tags } : {}) },
        ...(input.npc_role ? { role: input.npc_role } : {}),
      },
      now_virtual: input.now_virtual,
      self_state: input.self_state,
      active_tasks: [],
      requester: { known_as: input.requester_label, ...(input.requester_relationship ? { relationship: input.requester_relationship } : {}) },
      memories,
      ...(input.world_brief?.length ? { world_brief: input.world_brief } : {}),
      recent_dialogue: await readRecentDialogue(client, input.npc_citizen_id, input.requester_citizen_id, input.now_virtual),
      ...(input.pending_offer ? { pending_offer: input.pending_offer } : {}),
      message: { text: input.message_text.slice(0, 500), received_at: input.received_at },
    };
  }
}
