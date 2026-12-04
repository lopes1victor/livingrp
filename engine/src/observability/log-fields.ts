/**
 * Campos de correlação dos logs (F1-14/D2). Todo log dos caminhos principais (ingestão,
 * outbox, tick, turno do agente, TaskEngine) leva `caused_by` e, quando houver, os ids
 * `event_id`, `command_id`, `task_id` e `citizen_id`, com estes mesmos nomes, para que uma
 * busca por um id junte a história inteira (evento → decisão → tarefa → comando → resultado).
 *
 * Nunca entram texto de mensagem, telefone ou nome (o payload não é copiado para o log).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids de correlação presentes num payload do contrato (só ids, nunca texto). */
export function correlationFromPayload(payload: unknown): { citizen_id?: string; task_id?: string; command_id?: string; citizenid?: string } {
  if (payload === null || typeof payload !== 'object') return {};
  const p = payload as Record<string, unknown>;
  const out: { citizen_id?: string; task_id?: string; command_id?: string; citizenid?: string } = {};
  if (typeof p.citizen_id === 'string' && UUID.test(p.citizen_id)) out.citizen_id = p.citizen_id;
  // npc.say usa npc_citizen_id (para não entrar nas consultas de comando físico em voo, que filtram citizen_id).
  else if (typeof p.npc_citizen_id === 'string' && UUID.test(p.npc_citizen_id)) out.citizen_id = p.npc_citizen_id;
  if (typeof p.task_id === 'string' && UUID.test(p.task_id)) out.task_id = p.task_id;
  if (typeof p.command_id === 'string' && UUID.test(p.command_id)) out.command_id = p.command_id;
  // citizenid do Qbox (jogador): identificador do jogo, não dado pessoal; ajuda a juntar eventos do jogador.
  const cid = p.citizenid ?? p.from_citizenid ?? p.to_citizenid;
  if (typeof cid === 'string' && /^[A-Za-z0-9]{1,32}$/.test(cid)) out.citizenid = cid;
  return out;
}

/** Campos de log de um comando da outbox. */
export function commandLogFields(row: { id: string; type: string; caused_by: string; payload?: unknown }) {
  return { command_id: row.id, command_type: row.type, caused_by: row.caused_by, ...correlationFromPayload(row.payload) };
}
