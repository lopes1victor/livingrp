import type { PoolClient } from '../../db.js';
import { currentCellOf } from '../population/cells.js';
import { readPoll } from './panel.js';
import { heldBy, servedPrincipal } from './principal.js';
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
 * Além da fama (só cara a cara), dois caminhos que valem também por SMS (`via`):
 * - 'cargo': quem tem mandato ativo (deputado, prefeito) conhece o governador da política. Opinião:
 *   apoia se é do partido do governador; senão a da coorte (sem pesquisa, neutra);
 * - 'contato': quem mandou SMS ao governador por iniciativa própria (npc_proactive_messages: pedido de
 *   deputado, imprensa) sabe com quem fala. Opinião neutra (fala profissional).
 *
 * Só para quem não tem vínculo com ele (desconhecido ou alguém que já falou): família e patrão já
 * sabem quem ele é por outro caminho, e quem o serve (equipe, vice, secretários: servedPrincipal, PR
 * 103) fica de fora. O governador é o titular atual do cargo (heldBy). Sem pesquisa, ninguém reconhece
 * pela fama (como na rua). Nunca dado de outro jogador: só o cargo e o sexo do próprio governador.
 */

export type GovOpinion = 'apoia' | 'neutra' | 'critica';

export type PublicRoleVia = 'fama' | 'cargo' | 'contato';

/** Canal da conversa: a fama só vale cara a cara (pelo número, ninguém reconhece o rosto). */
export type PublicRoleChannel = 'presencial' | 'sms';

export interface PublicRole {
  /** Como a pessoa chama o contato: 'governador' ou 'governadora'. */
  title: string;
  /** O que a pessoa acha do governo dele. */
  opinion: GovOpinion;
  /** Como ela sabe quem é: o rosto (fama), a política (cargo) ou porque escreveu para ele (contato). */
  via: PublicRoleVia;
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
 * O NPC `npcId` sabe que `requesterId` é o governador em exercício? Devolve o tratamento, a opinião e
 * como sabe, ou null (não é o governador, o NPC o serve, por SMS sem cargo nem contato, sem pesquisa
 * ou a regra da fama diz que não reconhece). Sem `channel`, presencial.
 */
export async function publicRoleOf(
  client: Db,
  args: { npcId: string; requesterId: string; at: Date; channel?: PublicRoleChannel },
): Promise<PublicRole | null> {
  if (args.npcId === args.requesterId) return null;
  const gov = await heldBy(client, GOVERNOR_OFFICE_CODE, args.requesterId);
  if (!gov) return null;
  if (await servedPrincipal(client, args.npcId, args.requesterId)) return null;
  // Família da casa: sabe quem é por outro caminho (a resposta já a trata como família).
  const home = await client.query(
    `SELECT 1 FROM household_members s
       JOIN household_members o ON o.household_id = s.household_id AND o.left_at IS NULL
      WHERE s.citizen_id = $1 AND s.left_at IS NULL AND o.citizen_id = $2 LIMIT 1`,
    [args.npcId, args.requesterId],
  );
  if ((home.rowCount ?? 0) > 0) return null;
  const title = gov.sex === 'f' ? 'governadora' : 'governador';

  // Cargo: mandato ativo (deputado, prefeito...), em qualquer canal.
  const office = await client.query<{ same: boolean }>(
    `SELECT coalesce(m.party_code IS NOT NULL AND m.party_code = g.party_code, false) AS same
       FROM mandates m
       LEFT JOIN mandates g ON g.office_code = $2 AND g.status = 'active' AND g.holder_citizen_id = $3
      WHERE m.holder_citizen_id = $1 AND m.status = 'active'
      ORDER BY same DESC LIMIT 1`,
    [args.npcId, GOVERNOR_OFFICE_CODE, args.requesterId],
  );
  if (office.rows[0]) {
    if (office.rows[0].same) return { title, opinion: 'apoia', via: 'cargo' };
    const approval = await approvalOfCitizen(client, args.npcId, args.at);
    return { title, opinion: approval === null ? 'neutra' : opinionOf(approval), via: 'cargo' };
  }

  // Contato: ele mesmo escreveu ao governador antes (assessoria fica de fora: serve o governador).
  const wrote = await client.query(`SELECT 1 FROM npc_proactive_messages WHERE npc_citizen_id = $1 AND to_citizen_id = $2 LIMIT 1`, [
    args.npcId,
    args.requesterId,
  ]);
  if ((wrote.rowCount ?? 0) > 0) return { title, opinion: 'neutra', via: 'contato' };

  // Fama: só cara a cara.
  if ((args.channel ?? 'presencial') !== 'presencial') return null;
  const approval = await approvalOfCitizen(client, args.npcId, args.at);
  if (approval === null || !knowsGovernor(args.npcId, args.requesterId, approval)) return null;
  return { title, opinion: opinionOf(approval), via: 'fama' };
}

/** Vínculo de quem reconhece o governador, para o contexto do parser (ele não trabalha para o governador). */
export function publicRelationship(role: Pick<PublicRole, 'title'> & { via?: PublicRoleVia }): string {
  const how =
    role.via === 'cargo' ? 'conhece da política, por ter mandato' : role.via === 'contato' ? 'foi ela quem escreveu para ele antes' : 'reconhece o rosto';
  return `${role.title} do estado (a pessoa ${how}; não trabalha para ${role.title === 'governadora' ? 'ela' : 'ele'} e não é próxima)`;
}
