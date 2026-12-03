import type { PoolClient } from '../../db.js';

/**
 * Trava `office:` (ADR 0011 §3.3). Recalculada, nunca comparada com um id:
 *  - com mandato `pending`, `active` ou `on_leave` → `office:<menor id desses mandatos>`;
 *  - sem mandato vivo e a trava atual começando com `office:` → limpa;
 *  - só escreve se a coluna está nula ou começa com `office:`: outra trava (`slice_protagonist`,
 *    `custody:` do ADR 0009) nunca é sobrescrita.
 *
 * A trava é só informação: o rebaixamento (ADR 0006) já exclui quem tem mandato vivo lendo
 * `mandates` (demotionLocks, `office_mandate`). Roda na transação do chamador, que já travou o
 * cidadão (ordem do §9: cidadão → mandatos); a função trava a linha do cidadão de novo (barato e
 * seguro se o chamador esqueceu). Chamadores: abertura e fim de mandato, vínculo do jogador, e a
 * soltura da custódia (ADR 0009, depois de limpar `custody:`).
 */
export async function recomputeOfficeLock(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<string | null> {
  const cur = await client.query<{ reason: string | null }>('SELECT demotion_locked_reason AS reason FROM citizens WHERE id = $1 FOR UPDATE', [citizenId]);
  if (cur.rowCount === 0) throw new Error(`recomputeOfficeLock: cidadão ${citizenId} não existe`);
  const current = cur.rows[0]!.reason;
  if (current !== null && !current.startsWith('office:')) return current;
  const live = await client.query<{ id: string }>(
    `SELECT id FROM mandates WHERE holder_citizen_id = $1 AND status IN ('pending', 'active', 'on_leave') ORDER BY id LIMIT 1`,
    [citizenId],
  );
  const next = live.rows[0] ? `office:${live.rows[0].id}` : null;
  if (next !== current) await client.query('UPDATE citizens SET demotion_locked_reason = $2 WHERE id = $1', [citizenId, next]);
  return next;
}
