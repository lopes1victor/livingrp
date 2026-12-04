import type { PoolClient } from '../db.js';
import type { ReplyVoice } from '../domain/agent/reply/voice.js';

/**
 * Delegação do turno (F5-18, etapa 2): o NPC endereçado pelo SMS responde, mas a tarefa física é
 * de outro NPC. Caso de hoje: o chefe da segurança do governador atende e o motorista (o Carlos)
 * leva. Sem delegação (o padrão), o turno é o de sempre: quem responde é quem executa.
 *
 * Com delegação, o DecisionCommitter valida o pedido contra o estado do EXECUTOR (carro, tarefas,
 * posição), de plantão para o principal (expediente e atividade não recusam), e cria as tarefas
 * nele; a resposta, as memórias e os atos sociais continuam do NPC endereçado. O vínculo (R01/R02)
 * é o do principal: só quem ocupa o cargo servido tem "contrato" com a equipe.
 */
export interface TurnDelegate {
  /** NPC que executa as tarefas físicas do plano (ex.: o motorista). */
  executorId: string;
  /** O solicitante é o principal servido pelo NPC endereçado (ex.: o governador em exercício). */
  principal: boolean;
  /** Como a equipe chama o principal (ex.: 'governador'); rótulo da resposta e das tarefas. */
  principalLabel?: string;
  /** Task E: o NPC endereçado é segurança do principal (não abandona o posto, R18). */
  duty?: 'guard';
  /** Task E: voz da equipe de segurança (banco de frases e cartão da função), gravada na decisão. */
  voice?: ReplyVoice;
}

export interface DelegatedPlan {
  /** NPC endereçado (quem respondeu); igual a executorId na chamada direta (sem delegação). */
  npcId: string;
  executorId: string;
  requesterId: string;
  decisionId: string;
  taskIds: readonly string[];
  causedBy: string;
  at: Date;
}

export interface TurnDelegation {
  /** Executor do turno, ou null se o NPC endereçado não delega. Roda na transação do turno. */
  resolve(client: PoolClient, input: { npcId: string; requesterId: string; at: Date }): Promise<TurnDelegate | null>;
  /**
   * Depois das tarefas criadas no executor, na mesma transação (ex.: montar a comitiva). Roda em todo
   * turno com tarefas, delegado ou não (chamada direta: npcId === executorId); quem implementa decide
   * se o pedido é dele.
   */
  afterPlan(client: PoolClient, plan: DelegatedPlan): Promise<void>;
}
