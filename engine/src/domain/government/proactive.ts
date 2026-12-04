import type { Logger } from 'pino';
import type { PoolClient } from '../../db.js';

type Db = Pick<PoolClient, 'query'>;

/**
 * Mensagens proativas de NPC (migração 0048): o que a assessoria e a imprensa mandam ao governador
 * por iniciativa própria. A linha é gravada na mesma transação do phone.send_message e serve para
 * três coisas: o histórico da conversa (readRecentDialogue), o "um assunto por versão do dado" e o
 * limite em segundos reais por destinatário, tudo por índice.
 */

/** Prazo REAL para a ponte começar a entregar um aviso: depois disso ele expira sem chegar. */
export const PROACTIVE_DEADLINE_S = 300;

export async function lastProactiveAt(client: Db, channel: string, toId: string): Promise<Date | null> {
  const { rows } = await client.query<{ at: Date | null }>(
    'SELECT max(sent_at) AS at FROM npc_proactive_messages WHERE channel = $1 AND to_citizen_id = $2',
    [channel, toId],
  );
  return rows[0]?.at ?? null;
}

/** Assuntos deste canal já mandados a este destinatário. */
export async function sentSubjects(client: Db, channel: string, toId: string, subjects: readonly string[]): Promise<Set<string>> {
  if (subjects.length === 0) return new Set();
  const { rows } = await client.query<{ k: string }>(
    'SELECT subject_key AS k FROM npc_proactive_messages WHERE channel = $1 AND to_citizen_id = $2 AND subject_key = ANY($3::text[])',
    [channel, toId, subjects],
  );
  return new Set(rows.map((r) => r.k));
}

export interface ProactiveMessage {
  channel: string;
  npcId: string;
  toId: string;
  subject: string;
  text: string;
  commandKey: string;
  virtualTime: Date;
  sentAt: Date;
  causedBy: string;
}

/** Grava a mensagem; false se o assunto (ou a chave) já foi mandado: não enfileirar de novo. */
export async function recordProactive(client: Db, m: ProactiveMessage): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO npc_proactive_messages (channel, npc_citizen_id, to_citizen_id, subject_key, text, command_key, virtual_time, sent_at, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
    [m.channel, m.npcId, m.toId, m.subject, m.text, m.commandKey, m.virtualTime, m.sentAt, m.causedBy],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Roda um passo cosmético num SAVEPOINT: um erro aqui fica no log e não derruba a transação do
 * tick (tesouro, legislativo e o resto seguem).
 */
export async function isolated(client: PoolClient, name: string, log: Pick<Logger, 'error'>, fn: () => Promise<unknown>): Promise<void> {
  await client.query(`SAVEPOINT ${name}`);
  try {
    await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    log.error({ err, step: name }, 'governo: passo de presença falhou (ignorado neste tick)');
  }
}
