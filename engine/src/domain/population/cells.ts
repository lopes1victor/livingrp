import type { PoolClient } from '../../db.js';
import { cellIsValid, type AgeBand, type CellKey, type IncomeBand, type Sex, type WorkStatus } from './ledger.js';

/**
 * Célula ATUAL de um cidadão individual (ADR 0006 §7.3 e §8), derivada do que o banco sabe dele:
 *  - faixa etária pela data de nascimento na hora virtual (sem data: 25_34);
 *  - situação e renda pela ocupação vigente (salário convertido para semana);
 *    sem ocupação: 0_4 child, 5_14 e 15_24 student, 65+ retired/low, demais unemployed/none.
 * Determinística: o rebaixamento e a re-promoção do mesmo cidadão chegam à mesma célula enquanto
 * nada mudou; se ele envelheceu, a célula acompanha (DEM-05).
 */

export function ageBandAt(birthDate: string | Date | null, at: Date): AgeBand {
  if (birthDate === null) return '25_34';
  const b = typeof birthDate === 'string' ? new Date(`${birthDate.slice(0, 10)}T00:00:00Z`) : birthDate;
  let age = at.getUTCFullYear() - b.getUTCFullYear();
  if (at.getUTCMonth() < b.getUTCMonth() || (at.getUTCMonth() === b.getUTCMonth() && at.getUTCDate() < b.getUTCDate())) age--;
  if (age < 5) return '0_4';
  if (age < 15) return '5_14';
  if (age < 25) return '15_24';
  if (age < 35) return '25_34';
  if (age < 45) return '35_44';
  if (age < 55) return '45_54';
  if (age < 65) return '55_64';
  return '65_plus';
}

const WEEKS_PER: Record<string, number> = { hourly: 1 / 40, daily: 1 / 5, weekly: 1, monthly: 52 / 12 };

/** Faixa de renda pelo salário semanal (limites no meio das faixas do gerador). */
export function incomeBandOfWeekly(weeklyCents: number): IncomeBand {
  if (weeklyCents <= 0) return 'none';
  if (weeklyCents < 67_500) return 'low';
  if (weeklyCents < 145_000) return 'mid';
  return 'high';
}

export async function currentCellOf(client: Pick<PoolClient, 'query'>, citizenId: string, at: Date): Promise<CellKey> {
  const { rows } = await client.query<{ region: string; sex: Sex; birth_date: string | null }>(
    `SELECT region, sex, to_char(birth_date, 'YYYY-MM-DD') AS birth_date FROM citizens WHERE id = $1`,
    [citizenId],
  );
  const c = rows[0];
  if (!c) throw new Error(`população: cidadão ${citizenId} não existe`);
  const age = ageBandAt(c.birth_date, at);
  let work: WorkStatus;
  let income: IncomeBand;
  if (age === '0_4') [work, income] = ['child', 'none'];
  else if (age === '5_14') [work, income] = ['student', 'none'];
  else {
    const occ = await client.query<{ salary_cents: string; pay_period: string }>(
      `SELECT salary_cents, pay_period FROM occupations
        WHERE citizen_id = $1 AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2)
        ORDER BY salary_cents DESC LIMIT 1`,
      [citizenId, at],
    );
    const o = occ.rows[0];
    const weekly = o ? Number(o.salary_cents) * (WEEKS_PER[o.pay_period] ?? 1) : 0;
    if (o && weekly > 0) [work, income] = ['employed', incomeBandOfWeekly(weekly)];
    else if (age === '65_plus') [work, income] = ['retired', 'low'];
    else if (age === '15_24') [work, income] = ['student', 'none'];
    else [work, income] = ['unemployed', 'none'];
  }
  const cell: CellKey = { region_code: c.region, age_band: age, sex: c.sex, income_band: income, work_status: work };
  if (!cellIsValid(cell)) throw new Error(`população: célula derivada inválida para ${citizenId}: ${JSON.stringify(cell)}`);
  return cell;
}
