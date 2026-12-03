import type { PoolClient } from '../../db.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import { governorIs, reject, type GovResult } from './bills.js';
import { AREAS, type Area, type GovOptions } from './options.js';
import { billEffectSchema, latestFiscal } from './vote.js';

/**
 * `budget.decree` (ADR 0011 §5.3, §6.2): o governador remaneja o gasto entre as áreas, sem mudar o
 * total, até LW_GOV_DECREE_SHIFT_BPS por área em relação à ÚLTIMA LEI VIGENTE (a linha de maior id
 * causada por lei ou pelo seed, com valid_from_week ≤ a semana do decreto). Decretos anteriores não
 * abrem espaço. Um decreto por semana fiscal (a seguinte à do ato, em que ele passa a valer).
 * Grava uma linha nova de fiscal_params copiada da de maior id, com causa decree:<id>.
 */
export async function decreeBudget(
  client: PoolClient,
  o: GovOptions,
  input: { citizenId: string; shares: unknown; at: Date; causedBy: string },
): Promise<GovResult<{ decree_id: string; fiscal_id: number; valid_from_week: string }>> {
  if (!(await governorIs(client, input.citizenId))) return reject('not_governor');
  const parsed = billEffectSchema.safeParse({ kind: 'set_budget_shares', shares_bps: input.shares });
  if (!parsed.success || parsed.data.kind !== 'set_budget_shares') return reject('out_of_range');
  const shares = parsed.data.shares_bps as Record<Area, number>;
  const week = nextWeek(weekOf(input.at)).period;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:decree:' || $1))`, [week]);
  const taken = await client.query('SELECT 1 FROM budget_decrees WHERE valid_from_week = $1', [week]);
  if ((taken.rowCount ?? 0) > 0) return reject('decree_limit');
  const law = await client.query<{ id: string; shares_bps: Record<Area, number> }>(
    `SELECT id, shares_bps FROM fiscal_params
      WHERE (caused_by LIKE 'bill:%' OR caused_by LIKE 'seed:%') AND valid_from_week <= $1
      ORDER BY id DESC LIMIT 1`,
    [week],
  );
  const lawRow = law.rows[0];
  if (!lawRow) return reject('wrong_phase');
  if (AREAS.some((a) => Math.abs(shares[a] - lawRow.shares_bps[a]) > o.decreeShiftBps)) return reject('decree_limit');
  const ref = await latestFiscal(client);
  const id = (await client.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
  const fiscal = await client.query<{ id: string }>(
    `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
    [week, ref.income_tax_bps, ref.consumption_tax_bps, ref.spending_weekly_cents, JSON.stringify(shares), `decree:${id}`],
  );
  const fiscalId = Number(fiscal.rows[0]!.id);
  await client.query(
    `INSERT INTO budget_decrees (id, valid_from_week, shares_bps, law_fiscal_id, fiscal_id, governor_citizen_id, caused_by, virtual_time)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)`,
    [id, week, JSON.stringify(shares), lawRow.id, fiscalId, input.citizenId, input.causedBy, input.at],
  );
  return { ok: true, decree_id: id, fiscal_id: fiscalId, valid_from_week: week };
}
