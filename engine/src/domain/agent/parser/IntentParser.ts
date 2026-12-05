import type { AgentContext } from '../context.js';
import type { ParsedTurn } from '../intent.js';

export interface ParseInput {
  context: AgentContext;
  /** Para idempotência/telemetria; também semente determinística das regras. */
  inbound_event_id: string;
  signal?: AbortSignal;
}

export interface IntentParser {
  readonly name: 'rules' | 'llm';
  /** O parser já sabe que vai cair nas regras (ex.: disjuntor do LLM aberto); a fala de espera não sai (VOZ-02). */
  unavailable?(): boolean;
  /** Nunca lança por "não entendi": devolve ASK_CLARIFICATION. */
  parse(input: ParseInput): Promise<ParsedTurn>;
}

/** Logger mínimo (compatível com pino) para os módulos puros não dependerem do logger do app. */
export interface AgentLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export const silentLogger: AgentLogger = { warn: () => {}, error: () => {} };
