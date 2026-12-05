// Gancho antes do turno do agente (ADR 0018 §2.1). Roda na transação do roteamento, com o evento e o
// NPC travados, depois de todas as checagens de destinatário e de ordem. Devolve a resposta quando a
// mensagem é dele (sem parser, sem compositor, sem decisão): o AgentService manda a resposta pelo canal
// da conversa e grava o marcador agent.inbound_ignored com reason `pre_turn` (o mesmo marcador da
// resposta ao NPC rebaixado, coberto pelo índice da 0025). null: o turno de sempre segue.
import type { PoolClient } from '../db.js';
import type { PreTurnInput, PreTurnReply } from '../domain/government/agenda/service.js';

export type { PreTurnInput, PreTurnReply };

export interface PreTurnHook {
  handle(client: PoolClient, input: PreTurnInput): Promise<PreTurnReply | null>;
}
