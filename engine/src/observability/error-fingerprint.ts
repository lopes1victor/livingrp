// Código/classe do erro e hash da mensagem: casa com o log sem gravar o texto do erro (que pode
// trazer valores e ids do Postgres). Usado pelo turno do agente (#51) e pelo consumidor de
// relações (ADR 0010).
import { createHash } from 'node:crypto';

export function errorFingerprint(err: unknown): { error_code: string; error_hash: string } {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'Error';
  const message = typeof e?.message === 'string' ? e.message : String(err);
  return { error_code: code.slice(0, 64), error_hash: createHash('sha256').update(message).digest('hex').slice(0, 16) };
}
