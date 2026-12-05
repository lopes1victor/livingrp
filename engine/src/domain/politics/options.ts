// Opções válidas de uma avaliação (ADR 0015 §6 e §7.2): a regra monta cada opção com os
// parâmetros já resolvidos (alvo, projeto, posição, compromisso, fato) e pré-condições conferidas no
// banco, dentro da transação da avaliação (sob a advisory `dir:world`). Quem escolhe (regra ou, na
// DIR-03, o LLM) só aponta o id de uma delas. Nesta fatia: N1 e N2 e os atos de apoio:
// POL_POSITION, POL_LOBBY (entre NPCs e ao governador), POL_COLLECT e POL_TIP.
import type { PoolClient } from '../../db.js';
import type { GovernorContact } from '../government/briefing.js';
import { governorPositionAt, voteTerms, type DeputyForVote, type GovernorNow, type VotePosition } from '../government/vote.js';
import { sentSubjects } from '../government/proactive.js';
import { readTone } from '../relations/repository.js';
import { hash32, stableUuid } from '../population/random.js';
import { DIR_FORMULA } from './config.js';
import { directionOf, stanceOf, tierOf, type ActStance, type ActTier, type PolKind } from './rules.js';
import { politicalHolders, type DirectorDeps, type Holder, type Participation, type TriggerFacts } from './select.js';

type Q = Pick<PoolClient, 'query'>;
const HOUR = 3_600_000;

export interface DirOption {
  /**
   * stableUuid('dir:opt:' || chave da avaliação || ':' || kind || ':' || alvo). O alvo usa o NÚMERO do
   * projeto (não o uuid, que é aleatório): dois bancos com a mesma semente dão as mesmas opções.
   */
  id: string;
  kind: PolKind;
  /** Nível do ato (N1, N2; apoio usa o nível de Y). */
  level: number;
  stance: ActStance;
  tier: ActTier;
  target_ref: string | null;
  bill_id: string | null;
  params: Record<string, unknown>;
  /** Resumo curto do ato, sem número além do projeto (o que o LLM verá na DIR-03). */
  summary: string;
}

export interface OptionInput {
  client: PoolClient;
  deps: DirectorDeps;
  facts: TriggerFacts;
  actor: Holder;
  part: Participation;
  governor: GovernorNow | null;
  /** O governador jogador online e com celular (o mesmo contato da assessoria); null sem ele. */
  contact: GovernorContact | null;
  side: 'hostile' | 'support' | null;
  /** Nível da campanha hostil depois do passo (0 sem campanha). */
  hostileLevel: number;
  /** Nível de apoio (Y). */
  supportLevel: number;
  /** A trava de intervalo dos SMS do diretor ao governador permite mandar agora. */
  smsOk: boolean;
  at: Date;
  /** Chave da avaliação ('dir:<cidadão>:<source_key>'). */
  evalKey: string;
}

const optionId = (evalKey: string, kind: PolKind, target: string) => stableUuid(`dir:opt:${evalKey}:${kind}:${target}`);

/** O ato desse lado e nível pode ser oferecido? (hostil pela campanha, apoio por Y, neutro pelo interesse) */
function allowed(i: OptionInput, stance: ActStance, level: number): boolean {
  if (stance === 'hostile') return i.side === 'hostile' && i.hostileLevel >= level;
  if (stance === 'support') return i.side === 'support' && i.supportLevel >= level;
  return Math.abs(i.part.D) >= i.deps.cfg.minStake;
}

function option(i: OptionInput, kind: PolKind, target: string, stance: ActStance, level: number, rest: Pick<DirOption, 'target_ref' | 'bill_id' | 'params' | 'summary'>): DirOption {
  return { id: optionId(i.evalKey, kind, target), kind, level, stance, tier: tierOf(stance, level), ...rest };
}

async function hasAct(client: Q, actor: string | null, kind: PolKind, path: string, value: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM political_acts WHERE kind = $1 AND ($2::uuid IS NULL OR actor_citizen_id = $2::uuid) AND option #>> $3::text[] = $4 LIMIT 1`,
    [kind, actor, path.split('.'), value],
  );
  return (rowCount ?? 0) > 0;
}

/** POL_POSITION (§6.1): há projeto em votação ou aprovado, ou o fato tem menos de 48 h virtuais. */
async function positionOption(i: OptionInput): Promise<DirOption | null> {
  const t = i.facts.trigger;
  if (t.kind === 'act' || t.kind === 'commitment_due') return null;
  const dir = directionOf(i.part.D, i.part.G, i.side);
  if (dir === 0) return null;
  const stance = stanceOf(dir, i.part.G, i.governor?.kind === 'player');
  if (!allowed(i, stance, 1)) return null;
  const bill = i.facts.bill;
  const fresh = i.at.getTime() - t.virtual_time.getTime() <= DIR_FORMULA.positionWindowH * HOUR;
  if (bill ? !(bill.status === 'voting' || bill.status === 'passed' || fresh) : !fresh) return null;
  // Uma posição por projeto (ou por fato, sem projeto).
  if (bill ? await hasAct(i.client, i.actor.citizen_id, 'POL_POSITION', 'bill_id', bill.id) : await hasAct(i.client, i.actor.citizen_id, 'POL_POSITION', 'params.source_key', t.source_key)) {
    return null;
  }
  const position = dir > 0 ? 'favor' : 'contra';
  return option(i, 'POL_POSITION', bill ? `bill:${bill.number}` : t.source_key, stance, 1, {
    target_ref: null,
    bill_id: bill?.id ?? null,
    params: { position, source_key: t.source_key, fact: t.kind, ...(bill ? { bill_number: bill.number, bill_id: bill.id } : {}) },
    summary: bill ? `declarar em público posição ${position === 'favor' ? 'a favor do' : 'contra o'} PL ${bill.number}` : `declarar em público posição ${position} sobre o fato`,
  });
}

/**
 * POL_LOBBY entre NPCs (§6.1, §6.2): projeto em votação; até LW_DIR_LOBBY_TARGETS deputados NPC
 * em exercício que hoje não votam como o ator quer, mas aceitariam o acordo pela MESMA S (sem
 * contrapartida, só w_deal), não confiam mal no ator (trust ≠ distrust) e ainda não têm acordo de
 * voto com ele neste projeto.
 */
async function lobbyDeputiesOption(i: OptionInput, desired: VotePosition, stance: ActStance): Promise<DirOption | null> {
  const bill = i.facts.bill!;
  const deputies = (await politicalHolders(i.client)).filter(
    (h) => h.office_kind === 'deputy' && h.citizen_id !== i.actor.citizen_id && h.citizen_id !== i.governor?.citizen_id,
  );
  const picked: Holder[] = [];
  const ordered = deputies.sort((a, b) => hash32(`dir:lobby:${bill.id}:${a.citizen_id}`) - hash32(`dir:lobby:${bill.id}:${b.citizen_id}`));
  for (const d of ordered) {
    if (picked.length >= i.deps.cfg.lobbyTargets) break;
    const open = await i.client.query(
      `SELECT 1 FROM commitments WHERE status = 'open' AND object->>'kind' = 'vote' AND object->>'bill_ref' = $1
          AND debtor_ref = 'citizen:' || $2 AND creditor_ref = 'citizen:' || $3 LIMIT 1`,
      [String(bill.number), d.citizen_id, i.actor.citizen_id],
    );
    if ((open.rowCount ?? 0) > 0) continue;
    if ((await readTone(i.client, i.deps.rel, d.citizen_id, i.actor.citizen_id, i.at)).trust === 'distrust') continue;
    const dep: DeputyForVote = { mandate_id: d.mandate_id, citizen_id: d.citizen_id, office_code: d.office_code, party_code: d.party.code, region_code: d.region_code ?? '' };
    const b = { id: bill.id, number: bill.number, effects: bill.effects };
    const now = await voteTerms(i.client, i.deps.rel, i.deps.gov, dep, b, i.at);
    if (now.vote === desired) continue;
    const withDeal = await voteTerms(i.client, i.deps.rel, i.deps.gov, dep, b, i.at, { position: desired, withOffer: false });
    if (withDeal.vote !== desired) continue;
    picked.push(d);
  }
  if (picked.length === 0) return null;
  const targets = picked.map((p) => p.citizen_id);
  return option(i, 'POL_LOBBY', `bill:${bill.number}:${targets.join(',')}`, stance, 1, {
    target_ref: `bill:${bill.number}`,
    bill_id: bill.id,
    params: { desired, targets, target_names: picked.map((p) => p.name), bill_number: bill.number, bill_id: bill.id, channel: 'npc' },
    summary: `pedir voto ${desired === 'yes' ? 'sim' : 'não'} no PL ${bill.number} a ${picked.length} deputado(s)`,
  });
}

/** POL_LOBBY ao governador (SMS `pol_lobby`): ele ainda não está do lado que o ator quer. */
async function lobbyGovernorOption(i: OptionInput, desired: VotePosition, dir: number): Promise<DirOption | null> {
  const bill = i.facts.bill!;
  if (!i.contact || !i.actor.phone || !i.smsOk || i.governor?.kind !== 'player') return null;
  const g = await governorPositionAt(i.client, bill.id, i.at);
  if (g === dir) return null;
  // Um pedido por projeto ao governador (de quem for primeiro): o assunto é o do canal pol_lobby.
  if ((await sentSubjects(i.client, 'pol_lobby', i.contact.citizen_id, [`bill:${bill.id}`])).size > 0) return null;
  const stance: ActStance = g === 0 ? 'neutral' : 'hostile';
  if (!allowed(i, stance, 1)) return null;
  return option(i, 'POL_LOBBY', `citizen:${i.contact.citizen_id}:bill:${bill.number}`, stance, 1, {
    target_ref: `citizen:${i.contact.citizen_id}`,
    bill_id: bill.id,
    params: { desired, bill_number: bill.number, bill_id: bill.id, channel: 'pol_lobby', subject: `bill:${bill.id}` },
    summary: `pedir ao governador, por SMS, ${desired === 'yes' ? 'apoio ao' : 'que reveja a posição sobre o'} PL ${bill.number}`,
  });
}

async function lobbyOptions(i: OptionInput): Promise<DirOption[]> {
  const bill = i.facts.bill;
  if (!bill || bill.status !== 'voting' || i.at.getTime() >= bill.deadline.getTime() || i.facts.trigger.kind !== 'bill_event') return [];
  const dir = directionOf(i.part.D, i.part.G, i.side);
  if (dir === 0) return [];
  const desired: VotePosition = dir > 0 ? 'yes' : 'no';
  const stance = stanceOf(dir, i.part.G, i.governor?.kind === 'player');
  const out: DirOption[] = [];
  if (allowed(i, stance, 1)) {
    const npc = await lobbyDeputiesOption(i, desired, stance);
    if (npc) out.push(npc);
  }
  const gov = await lobbyGovernorOption(i, desired, dir);
  if (gov) out.push(gov);
  return out;
}

/**
 * POL_COLLECT (§6.1): o credor de um compromisso aberto do governador, no prazo de
 * LW_DIR_COLLECT_WINDOW_H ou vencido há menos de 24 h; um aviso por compromisso. Cobrar o que foi
 * prometido não depende da escada (o gatilho já é o prazo): é um ato neutro de N2.
 */
async function collectOption(i: OptionInput): Promise<DirOption | null> {
  const t = i.facts.trigger;
  if (t.kind !== 'commitment_due' || !i.facts.forced.includes(i.actor.citizen_id)) return null;
  if (!i.contact || !i.actor.phone || !i.smsOk || i.governor?.kind !== 'player') return null;
  const id = String(t.detail.commitment_id);
  const { rows } = await i.client.query<{ object: Record<string, unknown>; deadline: Date }>(
    `SELECT object, deadline_virtual AS deadline FROM commitments
      WHERE id = $1 AND status = 'open' AND creditor_ref = 'citizen:' || $2 AND debtor_ref = 'citizen:' || $3`,
    [id, i.actor.citizen_id, i.contact.citizen_id],
  );
  const c = rows[0];
  if (!c) return null;
  const deadline = new Date(c.deadline).getTime();
  if (deadline > i.at.getTime() + i.deps.cfg.collectWindowH * HOUR || deadline <= i.at.getTime() - 24 * HOUR) return null;
  if (await hasAct(i.client, null, 'POL_COLLECT', 'params.commitment_id', id)) return null;
  if ((await sentSubjects(i.client, 'pol_collect', i.contact.citizen_id, [`commitment:${id}`])).size > 0) return null;
  return option(i, 'POL_COLLECT', `commitment:${id}`, 'neutral', 2, {
    target_ref: `citizen:${i.contact.citizen_id}`,
    bill_id: null,
    params: { commitment_id: id, object: c.object, overdue: deadline <= i.at.getTime(), channel: 'pol_collect', subject: `commitment:${id}` },
    summary: 'cobrar do governador, por SMS, o compromisso que vence',
  });
}

/**
 * POL_TIP (§6.4): um aliado do governador (relação good ou admired) que recebeu o pedido de voto
 * de um lobby hostil avisa o governador pela assessoria (gov_briefing, assunto `dir:<ato>`). Um
 * aviso por ato.
 */
async function tipOption(i: OptionInput): Promise<DirOption | null> {
  const t = i.facts.trigger;
  if (t.kind !== 'act' || !i.facts.forced.includes(i.actor.citizen_id)) return null;
  if (i.governor?.kind !== 'player' || !i.governor.citizen_id) return null;
  if (i.part.band !== 'good' && i.part.band !== 'admired') return null;
  const source = String(t.detail.act_id);
  if (await hasAct(i.client, null, 'POL_TIP', 'params.source_act', source)) return null;
  const { rows } = await i.client.query<{ actor: string }>(`SELECT actor_citizen_id AS actor FROM political_acts WHERE id = $1`, [source]);
  if (!rows[0]) return null;
  return option(i, 'POL_TIP', `act:${source}`, 'support', 1, {
    target_ref: `citizen:${i.governor.citizen_id}`,
    bill_id: i.facts.bill?.id ?? null,
    params: { source_act: source, lobbyist: rows[0].actor, ...(i.facts.bill ? { bill_number: i.facts.bill.number, bill_id: i.facts.bill.id } : {}) },
    summary: 'avisar o governador, pela assessoria, do pedido de votos contra ele',
  });
}

/** As opções válidas, na ordem fixa do catálogo (NOOP sempre existe e não entra na lista). */
export async function buildOptions(i: OptionInput): Promise<DirOption[]> {
  const out: DirOption[] = [];
  const pos = await positionOption(i);
  if (pos) out.push(pos);
  out.push(...(await lobbyOptions(i)));
  const collect = await collectOption(i);
  if (collect) out.push(collect);
  const tip = await tipOption(i);
  if (tip) out.push(tip);
  return out;
}
