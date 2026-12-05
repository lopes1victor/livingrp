// Opções válidas de uma avaliação (ADR 0015 §6 e §7.2): a regra monta cada opção com os
// parâmetros já resolvidos (alvo, projeto, posição, compromisso, fato) e pré-condições conferidas no
// banco, dentro da transação da avaliação (sob a advisory `dir:world`). Quem escolhe (regra ou, na
// DIR-03, o LLM) só aponta o id de uma delas. DIR-01: N1 e N2 e os atos de apoio (POL_POSITION,
// POL_LOBBY entre NPCs e ao governador, POL_COLLECT e POL_TIP). DIR-02: POL_PROPOSE_BILL e POL_LEAK
// (N2), POL_THREATEN e POL_BETRAY (N3). DIR-04: POL_CONSPIRE (N4) e o POL_TIP de quem recusou o
// convite da conspiração. DIR-05: POL_ORDER_ATTACK (N5), com as pré-condições do §6.3 (attack.ts).
import type { PoolClient } from '../../db.js';
import { openBillsOf } from '../government/bills.js';
import type { GovernorContact } from '../government/briefing.js';
import {
  dealsAt,
  dealValue,
  governorPositionAt,
  latestFiscal,
  voteOf,
  voteTerms,
  type BillEffect,
  type DeputyForVote,
  type FiscalState,
  type GovernorNow,
  type VotePosition,
} from '../government/vote.js';
import { sentSubjects } from '../government/proactive.js';
import { readTone } from '../relations/repository.js';
import { hash32, stableUuid } from '../population/random.js';
import { attackRoom, type AttackStrength } from './attack.js';
import { DIR_FORMULA } from './config.js';
import { ACTIVE_CONSPIRACY, CONSPIRACY_MEMORY_PREDICATE, conspiracyInvitees, conspiracyRoom } from './conspiracy.js';
import { counterEffect, counterTitle } from './counter.js';
import { directionOf, stanceOf, tierOf, type ActStance, type ActTier, type PolKind } from './rules.js';
import { politicalHolders, type DirectorDeps, type Holder, type Participation, type TriggerFacts } from './select.js';
import { factVictimOf, LEAK_FACT_LABEL, leakFactOf, type FactVictim, type LeakFact } from './templates.js';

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
  /** Relógio real (tempo mínimo real da conspiração e intervalo entre atentados; DIR-05). */
  now?: Date;
  /** O motivo do ator sobre o governador (§6.3 item 5; DIR-05). Sem ele, nada de N5. */
  strength?: AttackStrength;
  /** Saída: o diagnóstico do N5 (`inputs.attack` da avaliação). */
  diag?: Record<string, unknown>;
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
  if (t.kind !== 'act' || t.detail.act_kind === 'POL_CONSPIRE' || !i.facts.forced.includes(i.actor.citizen_id)) return null;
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

/**
 * POL_TIP da conspiração (§6.4, DIR-T18): um aliado do governador (relação good ou admired) que
 * SABE da conspiração (memória `told_by` do convite que recusou, predicado `dir_conspiracy`) avisa
 * o governador pela assessoria em qualquer avaliação seguinte, enquanto a conspiração está ativa. Ele
 * sabe quem é: o texto cita o líder. Um aviso por convite.
 */
async function conspiracyTipOption(i: OptionInput): Promise<DirOption | null> {
  if (i.governor?.kind !== 'player' || !i.governor.citizen_id) return null;
  if (i.part.band !== 'good' && i.part.band !== 'admired') return null;
  const { rows } = await i.client.query<{ act_id: string; leader: string; conspiracy_id: string }>(
    `SELECT a.id AS act_id, k.leader_citizen_id AS leader, k.id AS conspiracy_id
       FROM memories m
       JOIN political_acts a ON 'dir:' || a.id = m.caused_by AND a.kind = 'POL_CONSPIRE'
       JOIN conspiracies k ON k.formed_by_act = a.id AND k.status = ANY($3::text[]) AND k.target_ref = 'citizen:' || $2
      WHERE m.citizen_id = $1 AND m.predicate = $4 AND split_part(m.source, ':', 1) = 'told_by' AND NOT m.archived
        AND NOT EXISTS (SELECT 1 FROM political_acts p WHERE p.kind = 'POL_TIP' AND p.option->'params'->>'source_act' = a.id::text)
      ORDER BY a.virtual_time DESC, a.id LIMIT 1`,
    [i.actor.citizen_id, i.governor.citizen_id, ACTIVE_CONSPIRACY, CONSPIRACY_MEMORY_PREDICATE],
  );
  const r = rows[0];
  if (!r) return null;
  return option(i, 'POL_TIP', `act:${r.act_id}`, 'support', 1, {
    target_ref: `citizen:${i.governor.citizen_id}`,
    bill_id: null,
    params: { variant: 'conspiracy', source_act: r.act_id, lobbyist: r.leader, conspiracy_id: r.conspiracy_id },
    summary: 'avisar o governador, pela assessoria, de que há uma conspiração contra ele',
  });
}

// ---------------------------------------------------------------------------------------------
// DIR-02: N2 e N3 (contra-projeto, vazamento, ameaça, traição)
// ---------------------------------------------------------------------------------------------

const FISCAL_SEED_SQL = `SELECT income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps FROM fiscal_params ORDER BY id LIMIT 1`;

/** A primeira linha de fiscal_params (o seed do governo): a referência do "devolve a ...". */
async function seedFiscal(client: Q): Promise<FiscalState> {
  const r = (await client.query<FiscalState & { spending_weekly_cents: string | number }>(FISCAL_SEED_SQL)).rows[0];
  if (!r) throw new Error('diretor: fiscal_params vazio (o seed do governo não rodou)');
  return { ...r, spending_weekly_cents: Number(r.spending_weekly_cents) };
}

/**
 * POL_PROPOSE_BILL (§6.1, §6.2): deputado; o gatilho é um projeto em votação (ou já lei) contra o
 * qual o ator está (direção −1); o efeito é o oposto do mesmo kind (`counterEffect`), sempre no
 * sentido contrário ao da medida (na lei, medido contra a linha fiscal anterior a ela; lei superada
 * não tem contra-projeto), dentro da faixa da alíquota; o ator tem menos de `openBillsMax` projetos em votação; um contra-projeto por projeto
 * (de quem for primeiro). Contra o projeto do governador é hostil (N2 da campanha); contra o da
 * oposição que o governador rejeita, apoio (N2 por Y). Sem lado do governador, não é oferecido.
 */
async function proposeBillOption(i: OptionInput): Promise<DirOption | null> {
  const bill = i.facts.bill;
  if (i.actor.office_kind !== 'deputy' || i.facts.trigger.kind !== 'bill_event' || !bill) return null;
  if (bill.status !== 'voting' && bill.status !== 'enacted') return null;
  if (bill.status === 'voting' && i.at.getTime() >= bill.deadline.getTime()) return null;
  if (bill.author_ref === `mandate:${i.actor.mandate_id}`) return null;
  const dir = directionOf(i.part.D, i.part.G, i.side);
  if (dir >= 0) return null;
  const stance = stanceOf(dir, i.part.G, i.governor?.kind === 'player');
  if (stance === 'neutral' || !allowed(i, stance, 2)) return null;
  if (await hasAct(i.client, null, 'POL_PROPOSE_BILL', 'params.against_bill', String(bill.number))) return null;
  if ((await openBillsOf(i.client, `mandate:${i.actor.mandate_id}`)) >= i.deps.gov.openBillsMax) return null;
  const current = await latestFiscal(i.client);
  const seed = await seedFiscal(i.client);
  // Lei em vigor: a referência do passo é a linha fiscal anterior a ela (sem ela, não há contra-projeto).
  const before = bill.status === 'enacted' ? i.facts.before : undefined;
  if (before === null) return null;
  let effect: BillEffect | null = null;
  for (const e of bill.effects) {
    effect = counterEffect(e, current, seed, i.deps.gov, before);
    if (effect) break;
  }
  if (!effect) return null;
  const title = counterTitle(effect, current, seed);
  return option(i, 'POL_PROPOSE_BILL', `bill:${bill.number}`, stance, 2, {
    target_ref: `bill:${bill.number}`,
    bill_id: bill.id,
    params: { against_bill: bill.number, against_bill_id: bill.id, effects: [effect], title, author_ref: `mandate:${i.actor.mandate_id}` },
    summary: `apresentar um contra-projeto ao PL ${bill.number}`,
  });
}

interface KnownFact {
  memory_id: string;
  cause: string;
  moral_weight: number;
  source: string;
  fact: LeakFact;
  victim: FactVictim;
}

/**
 * Fatos negativos que o ator SABE do governador (§6.1, POL_LEAK): memória dele com o governador de
 * sujeito, `moral_weight < 0`, fonte `witnessed`, `told_by` ou `conversation`, e o fato ainda não é
 * público (nenhuma memória `public:` com a mesma causa, nenhum vazamento ou traição que já o contou).
 * O pior primeiro; no empate, o mais novo. O "já é público" usa o índice memories_caused_by_idx (0061).
 */
async function knownFacts(client: Q, actorId: string, governorId: string, at: Date, sources: readonly string[]): Promise<KnownFact[]> {
  const { rows } = await client.query<{ id: string; caused_by: string; moral_weight: number; source: string; predicate: string | null; content: string }>(
    `SELECT m.id, m.caused_by, m.moral_weight, m.source, m.predicate, m.content
       FROM memories m
      WHERE m.citizen_id = $1 AND m.subject_ref = 'citizen:' || $2 AND m.moral_weight < 0 AND NOT m.archived
        AND m.caused_by IS NOT NULL AND m.virtual_time <= $3
        AND split_part(m.source, ':', 1) = ANY($4::text[])
        AND NOT EXISTS (SELECT 1 FROM memories p WHERE p.caused_by = m.caused_by AND starts_with(p.source, 'public:'))
        AND NOT EXISTS (SELECT 1 FROM political_acts a
                         WHERE a.kind IN ('POL_LEAK', 'POL_BETRAY') AND a.option->'params'->>'fact_cause' = m.caused_by)
      ORDER BY m.moral_weight, m.virtual_time DESC, m.id`,
    [actorId, governorId, at, sources],
  );
  return rows.map((r) => ({ memory_id: r.id, cause: r.caused_by, moral_weight: r.moral_weight, source: r.source, fact: leakFactOf(r), victim: factVictimOf(r) }));
}

const LEAK_SOURCES = ['witnessed', 'told_by', 'conversation'] as const;

/**
 * Os fatos que o ator sabe do governador, lidos UMA vez por avaliação (R6 da revisão do #130): o
 * vazamento, a CPI e o segredo usam a mesma lista (o segredo filtra a fonte `conversation`, na mesma
 * ordem).
 */
const knownCache = new WeakMap<OptionInput, Promise<KnownFact[]>>();
function knownOf(i: OptionInput, governorId: string, onlyConversation = false): Promise<KnownFact[]> {
  let p = knownCache.get(i);
  if (!p) {
    p = knownFacts(i.client, i.actor.citizen_id, governorId, i.at, LEAK_SOURCES);
    knownCache.set(i, p);
  }
  return onlyConversation ? p.then((all) => all.filter((f) => f.source.split(':')[0] === 'conversation')) : p;
}

/** POL_LEAK (§6.1): N2 hostil; quem sabe um fato negativo do governador o torna público. Um por avaliação (o pior). */
async function leakOption(i: OptionInput): Promise<DirOption | null> {
  const gov = i.governor?.kind === 'player' ? i.governor.citizen_id : null;
  if (!gov || !allowed(i, 'hostile', 2)) return null;
  const f = (await knownOf(i, gov))[0];
  if (!f) return null;
  return option(i, 'POL_LEAK', `fact:${f.cause}`, 'hostile', 2, {
    target_ref: `citizen:${gov}`,
    bill_id: null,
    params: { fact_cause: f.cause, fact_memory_id: f.memory_id, fact: f.fact, victim: f.victim, moral_weight: f.moral_weight, source: f.source },
    summary: `vazar em público o que sabe do governador (${LEAK_FACT_LABEL[f.fact]})`,
  });
}

/** Compromissos `vote no` de OUTROS deputados em exercício com o ator de credor, abertos, neste projeto. */
export async function blockVotes(client: Q, actorId: string, billNumber: number): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM commitments c
      WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND c.object->>'bill_ref' = $2 AND c.object->>'position' = 'no'
        AND c.creditor_ref = 'citizen:' || $1 AND c.debtor_ref <> 'citizen:' || $1
        AND EXISTS (SELECT 1 FROM mandates m JOIN offices o ON o.code = m.office_code
                     WHERE 'citizen:' || m.holder_citizen_id = c.debtor_ref AND m.status = 'active' AND o.kind = 'deputy')`,
    [actorId, String(billNumber)],
  );
  return rows[0]!.n;
}

/** O ator tem um acordo `vote yes` aberto com o governador (credor) neste projeto? */
async function promisedYes(client: Q, actorId: string, governorId: string, billNumber: number): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM commitments
      WHERE status = 'open' AND object->>'kind' = 'vote' AND object->>'bill_ref' = $3 AND object->>'position' = 'yes'
        AND debtor_ref = 'citizen:' || $1 AND creditor_ref = 'citizen:' || $2
      LIMIT 1`,
    [actorId, governorId, String(billNumber)],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * POL_THREATEN (§6.1): N3 hostil, deputado, por SMS (`pol_threat`). Obstrução: o projeto do
 * gatilho é do governador, está em votação e o ator já fechou pelo menos `LW_DIR_OBSTRUCT_MIN`
 * compromissos `vote no` de outros deputados nele. CPI: há fato negativo conhecido, como no
 * vazamento. Uma ameaça por projeto e uma por fato (o assunto do canal).
 */
async function threatenOptions(i: OptionInput): Promise<DirOption[]> {
  const gov = i.governor?.kind === 'player' ? i.governor.citizen_id : null;
  if (!gov || i.actor.office_kind !== 'deputy' || !allowed(i, 'hostile', 3)) return [];
  if (!i.contact || !i.actor.phone || !i.smsOk) return [];
  const out: DirOption[] = [];
  const bill = i.facts.bill;
  // R7 da revisão do #130: o SMS diz "os meus" votos contra. O ator precisa estar contra o projeto
  // (direção < 0) e sem acordo `vote yes` aberto com o governador nele.
  if (
    bill &&
    bill.status === 'voting' &&
    i.at.getTime() < bill.deadline.getTime() &&
    bill.author_ref === `mandate:${i.governor!.mandate_id}` &&
    directionOf(i.part.D, i.part.G, i.side) < 0 &&
    !(await promisedYes(i.client, i.actor.citizen_id, gov, bill.number))
  ) {
    const votes = await blockVotes(i.client, i.actor.citizen_id, bill.number);
    const subject = `obstruct:bill:${bill.id}`;
    if (votes >= i.deps.cfg.obstructMin && (await sentSubjects(i.client, 'pol_threat', gov, [subject])).size === 0) {
      out.push(
        option(i, 'POL_THREATEN', `obstruct:bill:${bill.number}`, 'hostile', 3, {
          target_ref: `citizen:${gov}`,
          bill_id: bill.id,
          params: { variant: 'obstruct', bill_number: bill.number, bill_id: bill.id, votes, channel: 'pol_threat', subject },
          summary: `ameaçar o governador, por SMS, de derrubar o PL ${bill.number} com o bloco de votos já fechado`,
        }),
      );
    }
  }
  const f = (await knownOf(i, gov))[0];
  if (f) {
    const subject = `cpi:${f.cause}`;
    if ((await sentSubjects(i.client, 'pol_threat', gov, [subject])).size === 0) {
      out.push(
        option(i, 'POL_THREATEN', `cpi:${f.cause}`, 'hostile', 3, {
          target_ref: `citizen:${gov}`,
          bill_id: null,
          params: { variant: 'cpi', fact_cause: f.cause, fact: f.fact, victim: f.victim, channel: 'pol_threat', subject },
          summary: `ameaçar o governador, por SMS, de pedir uma CPI (${LEAK_FACT_LABEL[f.fact]})`,
        }),
      );
    }
  }
  return out;
}

/**
 * POL_BETRAY (§6.1, §6.2): N3 hostil, devedor de acordo com o governador. Voto: cada compromisso
 * `vote` aberto do ator com o governador de credor, com o projeto ainda em votação, que HOJE conta
 * no termo A e segura o voto (com ele, a S dá o voto prometido; sem ele, não): o
 * diretor só antecipa a quebra e o voto sai da S na sessão; uma quebra que não mudaria o voto não
 * existe (seria um `broken` falso no carma). Segredo: as condições do vazamento para um fato que o
 * governador contou ao ator em conversa, de quem tem ou teve acordo com ele.
 */
async function betrayOptions(i: OptionInput): Promise<DirOption[]> {
  const gov = i.governor?.kind === 'player' ? i.governor.citizen_id : null;
  if (!gov || !allowed(i, 'hostile', 3)) return [];
  const out: DirOption[] = [];
  const { rows } = await i.client.query<{ id: string; position: VotePosition; bill_id: string; number: number; title: string; effects: BillEffect[] }>(
    `SELECT c.id, c.object->>'position' AS position, b.id AS bill_id, b.number, b.title, b.effects
       FROM commitments c JOIN bills b ON b.number::text = c.object->>'bill_ref'
      WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND c.debtor_ref = 'citizen:' || $1 AND c.creditor_ref = 'citizen:' || $2
        AND b.status = 'voting' AND b.voting_deadline_virtual > $3
      ORDER BY b.number, c.created_virtual, c.id`,
    [i.actor.citizen_id, gov, i.at],
  );
  if (rows.length > 0 && i.actor.office_kind === 'deputy') {
    const dep: DeputyForVote = {
      mandate_id: i.actor.mandate_id,
      citizen_id: i.actor.citizen_id,
      office_code: i.actor.office_code,
      party_code: i.actor.party.code,
      region_code: i.actor.region_code ?? '',
    };
    const w = i.deps.gov.voteWeights;
    for (const c of rows) {
      const terms = await voteTerms(i.client, i.deps.rel, i.deps.gov, dep, { id: c.bill_id, number: c.number, effects: c.effects }, i.at);
      if (!terms.deals_counted.includes(c.id)) continue; // o acordo já não conta: quebrá-lo não muda nada
      const deal = (await dealsAt(i.client, i.actor.citizen_id, c.number, i.at)).find((d) => d.commitment_id === c.id);
      const without = terms.S - dealValue(c.position, (deal?.counterpart_id ?? null) !== null, w, i.deps.gov.offerAppoint);
      // O acordo tem de ser o que segura o voto prometido: com ele, vota o prometido; sem ele, não.
      if (terms.vote !== c.position || voteOf(without, w.theta) === c.position) continue;
      out.push(
        option(i, 'POL_BETRAY', `vote:bill:${c.number}`, 'hostile', 3, {
          target_ref: `citizen:${gov}`,
          bill_id: c.bill_id,
          params: { variant: 'vote', commitment_id: c.id, position: c.position, bill_number: c.number, bill_id: c.bill_id, bill_title: c.title, counterpart_id: deal?.counterpart_id ?? null },
          summary: `romper o acordo com o governador sobre o voto no PL ${c.number}`,
        }),
      );
    }
  }
  const deal = await i.client.query(
    `SELECT 1 FROM commitments WHERE debtor_ref = 'citizen:' || $1 AND creditor_ref = 'citizen:' || $2 AND status IN ('open', 'kept') LIMIT 1`,
    [i.actor.citizen_id, gov],
  );
  if ((deal.rowCount ?? 0) > 0) {
    const f = (await knownOf(i, gov, true))[0];
    if (f) {
      out.push(
        option(i, 'POL_BETRAY', `secret:${f.cause}`, 'hostile', 3, {
          target_ref: `citizen:${gov}`,
          bill_id: null,
          params: { variant: 'secret', fact_cause: f.cause, fact_memory_id: f.memory_id, fact: f.fact, victim: f.victim, moral_weight: f.moral_weight, source: f.source },
          summary: `contar em público o que o governador disse em conversa (${LEAK_FACT_LABEL[f.fact]})`,
        }),
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// DIR-04: conspirar (N4)
// ---------------------------------------------------------------------------------------------

/**
 * POL_CONSPIRE (§6.1): N4 hostil, contra o governador jogador. Exige pelo menos um outro titular com
 * `Nh ≥ 450` na última avaliação para convidar (até `LW_DIR_CONSPIRACY_INVITES`), nenhuma
 * conspiração ativa no mundo (o que cobre a do próprio ator) e a última com mais de
 * `LW_DIR_CONSPIRACY_GAP_D` dias virtuais (§19: uma a cada 8 semanas).
 */
async function conspireOption(i: OptionInput): Promise<DirOption | null> {
  const gov = i.governor?.kind === 'player' ? i.governor.citizen_id : null;
  if (!gov || !allowed(i, 'hostile', 4)) return null;
  if ((await conspiracyRoom(i.client, i.deps.cfg, i.at)) !== 'ok') return null;
  const invitees = await conspiracyInvitees(i.client, i.deps.cfg, i.actor.citizen_id, gov);
  if (invitees.length === 0) return null;
  const targets = invitees.map((v) => v.holder.citizen_id);
  return option(i, 'POL_CONSPIRE', `citizen:${gov}`, 'hostile', 4, {
    target_ref: `citizen:${gov}`,
    bill_id: null,
    params: { targets, target_names: invitees.map((v) => v.holder.name), invitee_nets: invitees.map((v) => v.net), invitee_evaluations: invitees.map((v) => v.evaluation_seq) },
    summary: 'chamar outros titulares para uma conspiração contra o governador',
  });
}

/** As opções válidas, na ordem fixa do catálogo (NOOP sempre existe e não entra na lista). */
/**
 * POL_ORDER_ATTACK (§6.1, §6.3): só com LW_DIR_ATTACK_ENABLED, a campanha no N5 (o sorteio do N5 já
 * passou na escada) e todas as pré-condições do §6.3. O ato não toca ninguém na hora: contrata o
 * executor pelo intermediário, e o pagamento e as tentativas vêm depois, em jobs próprios.
 */
async function orderAttackOption(i: OptionInput): Promise<DirOption | null> {
  if (!i.deps.cfg.attackEnabled || !i.strength || !i.now) return null;
  const gov = i.governor?.kind === 'player' ? i.governor.citizen_id : null;
  if (!gov || !allowed(i, 'hostile', 5)) return null;
  const q = (await i.client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [gov])).rows[0]?.q ?? null;
  const room = await attackRoom(i.client, {
    cfg: i.deps.cfg,
    agr: i.deps.agr,
    actorId: i.actor.citizen_id,
    governor: { citizen_id: gov, qbox_citizenid: q },
    strength: i.strength,
    at: i.at,
    now: i.now,
  });
  if (!room.ok) {
    if (i.diag) i.diag.attack = { offered: false, reason: room.reason };
    return null;
  }
  const p = room.plan;
  if (i.diag) i.diag.attack = { offered: true, conspiracy_id: p.conspiracy.id, signal: p.signal.channel };
  return option(i, 'POL_ORDER_ATTACK', `citizen:${gov}`, 'hostile', 5, {
    target_ref: `citizen:${gov}`,
    bill_id: null,
    params: {
      conspiracy_id: p.conspiracy.id,
      executor_id: p.executor.citizen_id,
      intermediary_id: p.intermediary.citizen_id,
      cents: p.cents,
      signal: p.signal,
      members: p.members,
    },
    summary: 'mandar, por um intermediário, alguém atacar o governador',
  });
}

export async function buildOptions(i: OptionInput): Promise<DirOption[]> {
  const out: DirOption[] = [];
  const pos = await positionOption(i);
  if (pos) out.push(pos);
  out.push(...(await lobbyOptions(i)));
  const propose = await proposeBillOption(i);
  if (propose) out.push(propose);
  const collect = await collectOption(i);
  if (collect) out.push(collect);
  const leak = await leakOption(i);
  if (leak) out.push(leak);
  out.push(...(await threatenOptions(i)));
  out.push(...(await betrayOptions(i)));
  const conspire = await conspireOption(i);
  if (conspire) out.push(conspire);
  const attack = await orderAttackOption(i);
  if (attack) out.push(attack);
  const tip = await tipOption(i);
  if (tip) out.push(tip);
  const ctip = await conspiracyTipOption(i);
  if (ctip) out.push(ctip);
  return out;
}
