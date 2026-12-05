// Tipos do contexto do agente (ADR 0004 §4.2). Só dados próprios do NPC; a montagem
// (ContextAssembler, com acesso a banco) fica fora deste módulo puro.

export interface PersonaCard {
  /** Descrição curta, em pt-BR, de como o NPC fala e age. */
  summary: string;
  traits?: string[];
}

export interface TaskSummary {
  task_id: string;
  type: string;
  status: string;
  /** Como o NPC chama o solicitante desta tarefa. */
  requester_label?: string;
  place_label?: string;
  eta_minutes?: number;
}

export interface MemorySnippet {
  /** Texto já renderizado com fonte e data virtual, ex.: "[contado por ele, 02/12] casa dele: Mirror Park". */
  text: string;
  importance: number;
}

export interface DialogueTurn {
  from: 'npc' | 'contact';
  text: string;
  at: string;
}

/**
 * Proposta que a pessoa pôs na mesa para ESTE contato e que ainda vale (a mais recente; só ela
 * vale). Vai para o parser LLM só para ele entender o rumo da conversa ("bora", "tá caro"): quem
 * resolve a oferta é o Validator, sempre pela oferta gravada.
 */
export interface PendingOfferSummary {
  kind: 'job_wage' | 'overtime_fee' | 'delay' | 'raise' | 'pickup_place';
  amount_cents?: number;
  unit?: 'day' | 'request';
  delay_minutes?: number;
  /** Instante virtual ISO-8601 (UTC) em que a proposta vence. */
  expires_at: string;
}

export interface AgentContext {
  npc: {
    citizen_id: string;
    display_name: string;
    persona: PersonaCard;
    /** Cargo ou ocupação da própria pessoa, em pt-BR ("secretária estadual de Infraestrutura"). */
    role?: string;
  };
  /** Instante virtual ISO-8601 (UTC). */
  now_virtual: string;
  self_state: {
    activity: string;
    logical_place_label: string;
    on_shift: boolean;
    shift_ends_at?: string;
    vehicle_ok: boolean;
    /** O solicitante já está dentro do carro do NPC (pedido de destino vira DRIVE_TO). */
    passageiro_a_bordo?: boolean;
  };
  active_tasks: TaskSummary[];
  requester: { known_as: string; relationship?: string; trust?: number };
  memories: MemorySnippet[];
  /**
   * Resumo do momento do mundo (emenda ao ADR 0004 §4.2): fatos públicos ou do cargo da pessoa, em
   * palavras e faixas, já filtrados pelo cargo e cortados pelo teto (perception/brief.ts).
   */
  world_brief?: string[];
  recent_dialogue: DialogueTurn[];
  /** Proposta viva da pessoa para este contato (no máximo uma). */
  pending_offer?: PendingOfferSummary;
  /** Dado NÃO confiável: o texto do jogador. */
  message: { text: string; received_at: string };
}
