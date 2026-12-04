import type { PoolClient } from '../../db.js';
import { currentCellOf } from '../population/cells.js';
import { readPoll } from './panel.js';
import { bandOf, chanceBps, GOVERNOR_OFFICE_CODE, hashInt } from './recognition.js';

type Db = Pick<PoolClient, 'query'>;

/**
 * Presença do governador, item (b): um cidadão comum que fala com o governador cara a cara sabe que é o
 * governador quando a regra do reconhecimento na rua (recognition.ts, PR 98) diz que o conhece, e
 * responde com a opinião que tem do governo. Determinístico e só com inteiros:
 *
 * - aprovação do NPC = a da coorte dele na pesquisa mais recente (região do cadastro × faixa de renda
 *   pela ocupação, como a população conta); sem faixa (sem renda) ou sem a célula, a da região;
 * - reconhece se `sha256('fame:<npc>:<governador>') % 10000 < chanceBps(aprovação)`: a mesma pessoa
 *   reconhece (ou não) sempre, e quanto mais polarizada a coorte, mais gente sabe quem ele é;
 * - opinião: faixa da aprovação (alta → apoia, neutra, baixa → critica).
 *
 * Só para quem não tem vínculo com ele (desconhecido ou alguém que já falou): família, patrão e equipe
 * já sabem quem ele é por outro caminho. Quem tem mandato (vice, secretários, deputados) fica de fora:
 * conhece o governador pelo cargo, não pela fama. Sem pesquisa, ninguém reconhece (como na rua).
 * Nunca dado de outro jogador: só o cargo e o sexo do próprio governador.
 */

export type GovOpinion = 'apoia' | 'neutra' | 'critica';

export interface PublicRole {
  /** Como a pessoa chama o contato: 'governador' ou 'governadora'. */
  title: string;
  /** O que a pessoa acha do governo dele. */
  opinion: GovOpinion;
}

export const FAME_SEED_PREFIX = 'fame:';

const OPINION: Readonly<Record<ReturnType<typeof bandOf>, GovOpinion>> = { alta: 'apoia', neutra: 'neutra', baixa: 'critica' };

export function opinionOf(approval: number): GovOpinion {
  return OPINION[bandOf(approval)];
}

/** A regra pura: o NPC reconhece o governador, dada a aprovação da coorte dele? */
export function knowsGovernor(npcId: string, governorId: string, approval: number): boolean {
  return hashInt(`${FAME_SEED_PREFIX}${npcId}:${governorId}`) % 10_000 < chanceBps(approval);
}

/** Aprovação do governo na coorte do NPC (null sem pesquisa ou sem a região). */
export async function approvalOfCitizen(client: Db, citizenId: string, at: Date): Promise<number | null> {
  const poll = await readPoll(client);
  if (!poll.week) return null;
  const home = await client.query<{ region: string | null }>('SELECT region FROM citizens WHERE id = $1', [citizenId]);
  let region = home.rows[0]?.region ?? null;
  let band: string | null = null;
  try {
    const cell = await currentCellOf(client, citizenId, at);
    region = cell.region_code;
    band = cell.income_band === 'none' ? null : cell.income_band;
  } catch (err) {
    // Célula inválida (cadastro incompleto, erro de JS): fica a região do cadastro. Erro do banco
    // (tem `code`) sobe: a transação está abortada e não pode seguir em silêncio.
    if ((err as { code?: unknown }).code !== undefined) throw err;
  }
  if (!region) return null;
  const v = (band ? poll.cells[region]?.[band] : undefined) ?? poll.byRegion[region];
  return v === undefined || v === null ? null : Number(v);
}

/**
 * O NPC `npcId` sabe que `requesterId` é o governador em exercício? Devolve o tratamento e a opinião,
 * ou null (não é o governador, o NPC tem mandato, sem pesquisa ou a regra diz que não reconhece).
 */
export async function publicRoleOf(client: Db, args: { npcId: string; requesterId: string; at: Date }): Promise<PublicRole | null> {
  const gov = await client.query<{ sex: 'f' | 'm' | null }>(
    `SELECT c.sex FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code = $1 AND m.status = 'active' AND m.holder_citizen_id = $2 LIMIT 1`,
    [GOVERNOR_OFFICE_CODE, args.requesterId],
  );
  if (!gov.rows[0]) return null;
  const office = await client.query(`SELECT 1 FROM mandates WHERE holder_citizen_id = $1 AND status = 'active' LIMIT 1`, [args.npcId]);
  if ((office.rowCount ?? 0) > 0) return null;
  const approval = await approvalOfCitizen(client, args.npcId, args.at);
  if (approval === null || !knowsGovernor(args.npcId, args.requesterId, approval)) return null;
  return { title: gov.rows[0].sex === 'f' ? 'governadora' : 'governador', opinion: opinionOf(approval) };
}
