// Leitores do contexto do agente (ADR 0004 §4.2). Cada leitor é FIXADO num cidadão no
// construtor: o ContextAssembler não tem acesso a nenhum outro repositório.
import type { DialogueTurn, PersonaCard } from '../context.js';

export type MemoryKind = 'episodic' | 'fact' | 'commitment' | 'summary';

export interface MemoryRecord {
  id: string;
  /** Dono da lembrança (percepção). O assembler descarta qualquer outro. */
  citizen_id: string;
  kind: MemoryKind;
  content: string;
  /** Versão de uma linha, usada quando o orçamento de tokens aperta. */
  summary: string | null;
  source: string;
  importance: number;
  confidence: number;
  subject_ref: string | null;
  predicate: string | null;
  /** ISO-8601 (hora virtual em que aconteceu ou foi sabido). */
  virtual_time: string;
}

export interface MemoryRetriever {
  readonly citizenId: string;
  /** Memórias ativas (não arquivadas nem substituídas) do próprio cidadão, mais recentes primeiro. */
  active(limit: number): Promise<MemoryRecord[]>;
  /** Fatos vigentes sobre o solicitante (até `factLimit`) e compromissos ativos (ADR §9.4). */
  aboutRequester(subjectRef: string, factLimit: number): Promise<MemoryRecord[]>;
}

export interface SelfView {
  display_name: string;
  persona: PersonaCard;
  activity: string;
  /** Já com a regra de residência privada aplicada (ver `visiblePlaceLabel`). */
  logical_place_label: string;
  on_shift: boolean;
  shift_ends_at?: string;
  vehicle_ok: boolean;
}

export interface SelfStateReader {
  readonly citizenId: string;
  read(nowVirtual: string): Promise<SelfView>;
}

export interface DialogueReader {
  readonly citizenId: string;
  /** Últimas trocas com ESTE contato, mais antigas primeiro. */
  recent(requesterCitizenId: string, limit: number): Promise<DialogueTurn[]>;
}
