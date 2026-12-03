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

export interface AgentContext {
  npc: { citizen_id: string; display_name: string; persona: PersonaCard };
  /** Instante virtual ISO-8601 (UTC). */
  now_virtual: string;
  self_state: {
    activity: string;
    logical_place_label: string;
    on_shift: boolean;
    shift_ends_at?: string;
    vehicle_ok: boolean;
  };
  active_tasks: TaskSummary[];
  requester: { known_as: string; relationship?: string; trust?: number };
  memories: MemorySnippet[];
  recent_dialogue: DialogueTurn[];
  /** Dado NÃO confiável: o texto do jogador. */
  message: { text: string; received_at: string };
}
