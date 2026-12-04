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

/** Titular de um cargo, lido do mandato ativo. */
export interface OfficeHolder {
  citizen_id: string;
  kind: 'player' | 'npc';
  /** citizenid do Qbox (só jogador). */
  qbox_citizenid: string | null;
  sex?: 'f' | 'm';
}

/**
 * Quem ocupa o cargo agora: o titular do mandato ATIVO mais recente. É a única leitura de "quem é o
 * governador em exercício" (equipe, assessoria, imprensa e fama passam por aqui).
 */
export async function currentHolder(client: Pick<PoolClient, 'query'>, office: string = GOVERNOR_OFFICE): Promise<OfficeHolder | null> {
  const { rows } = await client.query<{ id: string; kind: 'player' | 'npc'; q: string | null; sex: 'f' | 'm' | null }>(
    `SELECT c.id, c.kind, c.qbox_citizenid AS q, c.sex
       FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code = $1 AND m.status = 'active'
      ORDER BY m.started_virtual DESC LIMIT 1`,
    [office],
  );
  const h = rows[0];
  return h ? { citizen_id: h.id, kind: h.kind, qbox_citizenid: h.q, ...(h.sex ? { sex: h.sex } : {}) } : null;
}

/** O titular atual do cargo, se for `citizenId`; senão null. */
export async function heldBy(client: Pick<PoolClient, 'query'>, office: string, citizenId: string): Promise<OfficeHolder | null> {
  const h = await currentHolder(client, office);
  return h?.citizen_id === citizenId ? h : null;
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
  const holder = await heldBy(client, served.office, requesterId);
  if (!holder) return null;
  const sex = holder.sex;
  return {
    office: served.office,
    role: served.role,
    label: principalLabelFor(PRINCIPAL_BASE_LABEL[served.office] ?? 'chefe', sex),
    ...(sex ? { sex } : {}),
  };
}
