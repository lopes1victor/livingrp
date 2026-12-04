import type { PoolClient } from '../../db.js';
import { principalLabelFor } from '../agent/reply/voice.js';
import { GOVERNOR_OFFICE } from './staff.js';

/**
 * Quem o NPC serve no governo (reconhecimento do chefe sem vínculo de emprego).
 *
 * A equipe pessoal do governador (gov_staff) e os nomeados (secretários e o vice) trabalham para o
 * estado: a ocupação deles fica sem employer_citizen_id de propósito (o salário não é cobrado do
 * jogador, domain/employment/charges.ts). Mesmo assim, eles sabem quem é o governador em exercício:
 * o titular do mandato ATIVO do cargo servido. Trocou o mandato, o antigo deixa de ser reconhecido.
 *
 * Só leitura; não dá contrato (R01/R02 seguem pelo vínculo ou pela delegação da escolta).
 */
export interface ServedPrincipal {
  /** Cargo servido (ex.: state.governor). */
  office: string;
  /** Papel de quem serve: o da gov_staff (chefe_seguranca, seguranca, motorista) ou o kind do cargo (secretary, vice_governor). */
  role: string;
  /** Como o NPC chama o principal, no gênero do cadastro (governador/governadora). */
  label: string;
  sex?: 'f' | 'm';
}

/** Rótulo-base do principal por cargo servido. */
export const PRINCIPAL_BASE_LABEL: Record<string, string> = { [GOVERNOR_OFFICE]: 'governador' };

/**
 * O cargo que o NPC serve, se `requesterId` é quem o ocupa agora; senão null. Equipe pessoal
 * (gov_staff vigente) primeiro; depois secretários e vice com mandato ativo, que servem o governador.
 */
export async function servedPrincipal(client: Pick<PoolClient, 'query'>, npcId: string, requesterId: string): Promise<ServedPrincipal | null> {
  if (npcId === requesterId) return null;
  const { rows } = await client.query<{ office: string; role: string }>(
    `SELECT principal_office AS office, role FROM gov_staff WHERE citizen_id = $1 AND valid_to IS NULL
     UNION ALL
     SELECT $2::text AS office, o.kind AS role FROM mandates m JOIN offices o ON o.code = m.office_code
      WHERE m.holder_citizen_id = $1 AND m.status = 'active' AND o.kind IN ('secretary', 'vice_governor')
     LIMIT 1`,
    [npcId, GOVERNOR_OFFICE],
  );
  const served = rows[0];
  if (!served) return null;
  const holder = await client.query<{ sex: 'f' | 'm' | null }>(
    `SELECT c.sex FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code = $1 AND m.status = 'active' AND m.holder_citizen_id = $2 LIMIT 1`,
    [served.office, requesterId],
  );
  if (!holder.rows[0]) return null;
  const sex = holder.rows[0].sex ?? undefined;
  return {
    office: served.office,
    role: served.role,
    label: principalLabelFor(PRINCIPAL_BASE_LABEL[served.office] ?? 'chefe', sex),
    ...(sex ? { sex } : {}),
  };
}
