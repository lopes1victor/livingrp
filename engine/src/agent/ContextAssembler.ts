// ContextAssembler (ADR 0004 §4.2). Interface do C3; a implementação completa (memórias
// com fonte, diálogo recente, corte por orçamento de tokens) é do C1 (migração 0007).
import type { AgentContext } from '../domain/agent/index.js';
import type { PoolClient } from '../db.js';

export interface AssembleInput {
  npc_citizen_id: string;
  requester_citizen_id: string;
  /** Como o NPC chama o contato (nunca o nome Qbox). */
  requester_label: string;
  message_text: string;
  received_at: string;
  now_virtual: string;
  self_state: AgentContext['self_state'];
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
 * próprio, sem memórias nem diálogo. Suficiente para o RuleBasedIntentParser, que só lê
 * a mensagem.
 */
export class BasicContextAssembler implements ContextAssembler {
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
    return {
      npc: {
        citizen_id: input.npc_citizen_id,
        display_name: npc.first_name,
        persona: { summary: `${npc.first_name} ${npc.last_name}`.trim(), ...(npc.tags ? { traits: npc.tags } : {}) },
      },
      now_virtual: input.now_virtual,
      self_state: input.self_state,
      active_tasks: [],
      requester: { known_as: input.requester_label },
      memories: [],
      recent_dialogue: [],
      message: { text: input.message_text.slice(0, 500), received_at: input.received_at },
    };
  }
}
