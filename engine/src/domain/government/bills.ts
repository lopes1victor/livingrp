import type { PoolClient } from '../../db.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import type { RelConfig } from '../relations/config.js';
import { MUNICIPALITIES, type GovOptions } from './options.js';
import { ensureNpcInterests, interestsOf, sqlInterestTerm } from './interests.js';
import { ensureGovRulesVersion } from './seed.js';
import { policyEffectOk } from './lawCatalog.js';
import { enactPolicyRows, policyCurrents } from './policy.js';
import {
  applyEffects,
  hasFiscalEffect,
  lawSeedsOf,
  policyEffectsOf,
  baseScore,
  baseTerm,
  billEffectsSchema,
  governorNow,
  latestFiscal,
  partyPrefs,
  partyTerm,
  sqlPartyTerm,
  sqlVote,
  voteTerms,
  type BillEffect,
  type DeputyForVote,
  type GovernorNow,
  type VotePosition,
} from './vote.js';

/**
 * Projeto de lei com um ciclo só (ADR 0011 §4.2): voting → passed → enacted; voting → rejected;
 * passed → vetoed. Cada transição é uma linha de bill_events (só acréscimo), com a causa; o status
 * em bills é cache. Projetos nunca lançam dinheiro: a vigência só grava uma linha nova de
 * fiscal_params (copiada da de maior id, com os efeitos na ordem do array), valendo da semana
 * fiscal seguinte, e as linhas de policy_params dos efeitos de política (ADR 0014 Leva 1).
 *
 * Recusas (§5.3): lista fechada; nenhuma recusa grava efeito.
 */

export type GovRejection =
  | 'not_governor'
  | 'out_of_range'
  | 'wrong_phase'
  | 'deadline_passed'
  | 'decree_limit'
  | 'invalid_appointee'
  | 'too_many_bills'
  | 'rate_limited';

export type GovResult<T> = ({ ok: true } & T) | { ok: false; reason: GovRejection };
export const reject = (reason: GovRejection): { ok: false; reason: GovRejection } => ({ ok: false, reason });

const DAY = 86_400_000;

export type BillStatus = 'voting' | 'passed' | 'rejected' | 'enacted' | 'vetoed';

export interface BillRow {
  id: string;
  number: number;
  author_ref: string;
  title: string;
  effects: BillEffect[];
  status: BillStatus;
  governor_position: number | null;
  voting_deadline_virtual: Date;
  sanction_deadline_virtual: Date | null;
}

const BILL_COLUMNS = 'id, number, author_ref, title, effects, status, governor_position, voting_deadline_virtual, sanction_deadline_virtual';

export async function billByNumber(client: Pick<PoolClient, 'query'>, n: number): Promise<BillRow | null> {
  const { rows } = await client.query<BillRow>(`SELECT ${BILL_COLUMNS} FROM bills WHERE number = $1`, [n]);
  return rows[0] ?? null;
}

/**
 * Lê o projeto com FOR SHARE (o lobby): a sessão trava o projeto com FOR UPDATE, então ela espera o
 * lobby em curso terminar (e conta o acordo dele) e o lobby que chega depois do fechamento vê o status novo.
 */
export async function billByNumberShared(client: Pick<PoolClient, 'query'>, n: number): Promise<BillRow | null> {
  const { rows } = await client.query<BillRow>(`SELECT ${BILL_COLUMNS} FROM bills WHERE number = $1 FOR SHARE`, [n]);
  return rows[0] ?? null;
}

async function lockBill(client: Pick<PoolClient, 'query'>, id: string): Promise<BillRow | null> {
  const { rows } = await client.query<BillRow>(`SELECT ${BILL_COLUMNS} FROM bills WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0] ?? null;
}

/** O status do BillFact do ADR 0010: voting; passed/enacted = closed; rejected/vetoed = archived. */
export function billFactStatus(s: BillStatus): 'voting' | 'closed' | 'archived' {
  return s === 'voting' ? 'voting' : s === 'passed' || s === 'enacted' ? 'closed' : 'archived';
}

async function billEvent(client: Pick<PoolClient, 'query'>, billId: string, status: BillStatus, causedBy: string, vt: Date, detail: object = {}): Promise<void> {
  await client.query(`INSERT INTO bill_events (bill_id, status, detail, caused_by, virtual_time) VALUES ($1, $2, $3::jsonb, $4, $5)`, [
    billId,
    status,
    JSON.stringify(detail),
    causedBy,
    vt,
  ]);
}

/** O cidadão é o governador em exercício? */
export async function governorIs(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<GovernorNow | null> {
  const g = await governorNow(client);
  return g && g.citizen_id === citizenId ? g : null;
}

/** Abre um projeto em votação (número sequencial; prazo LW_GOV_VOTING_DAYS). */
export async function openBill(
  client: Pick<PoolClient, 'query'>,
  o: GovOptions,
  input: { authorRef: string; title: string; effects: BillEffect[]; at: Date; causedBy: string; seedKey?: string; number?: number; governorPosition?: number },
): Promise<{ id: string; number: number }> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:bill_number'))`);
  const number = input.number ?? (await client.query<{ n: number }>('SELECT coalesce(max(number), 0) + 1 AS n FROM bills')).rows[0]!.n;
  const deadline = new Date(input.at.getTime() + o.votingDays * DAY);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO bills (number, seed_key, author_ref, title, effects, status, governor_position, voting_deadline_virtual, caused_by, created_virtual)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'voting', $6, $7, $8, $9) RETURNING id`,
    [number, input.seedKey ?? null, input.authorRef, input.title, JSON.stringify(input.effects), input.governorPosition ?? null, deadline, input.causedBy, input.at],
  );
  const id = rows[0]!.id;
  await billEvent(client, id, 'voting', input.causedBy, input.at, { voting_deadline_virtual: deadline.toISOString() });
  if (input.governorPosition !== undefined) {
    await client.query(`INSERT INTO bill_positions (bill_id, position, caused_by, virtual_time) VALUES ($1, $2, $3, $4)`, [id, input.governorPosition, input.causedBy, input.at]);
  }
  return { id, number };
}

/** `bill.propose` (§5.3): governador em exercício, efeitos da lista fechada, alíquota na faixa, limite de projetos dele. */
export async function proposeBill(
  client: PoolClient,
  o: GovOptions,
  input: { citizenId: string; title: string; effects: unknown; at: Date; causedBy: string },
): Promise<GovResult<{ bill_id: string; number: number }>> {
  const gov = await governorIs(client, input.citizenId);
  if (!gov) return reject('not_governor');
  return proposeAs(client, o, `mandate:${gov.mandate_id}`, input, 1);
}

/** Projetos do autor (`mandate:<id>`) ainda em votação: o limite `openBillsMax` do §5.3. */
export async function openBillsOf(client: Pick<PoolClient, 'query'>, authorRef: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM bills WHERE author_ref = $1 AND status = 'voting'`, [authorRef]);
  return rows[0]!.n;
}

/** Mesmas recusas do `proposeBill` (efeitos da lista fechada, título, alíquota na faixa, limite do autor). */
async function proposeAs(
  client: PoolClient,
  o: GovOptions,
  author: string,
  input: { title: string; effects: unknown; at: Date; causedBy: string },
  governorPosition?: number,
): Promise<GovResult<{ bill_id: string; number: number }>> {
  const parsed = billEffectsSchema.safeParse(input.effects);
  const title = String(input.title ?? '').trim();
  if (!parsed.success || title.length === 0 || title.length > 120) return reject('out_of_range');
  for (const e of parsed.data) {
    if (e.kind === 'set_tax_rate' && (e.rate_bps < o.taxMinBps || e.rate_bps > o.taxMaxBps)) return reject('out_of_range');
    // Leva 1 do ADR 0014 (§4.1): só com LW_LAWS_L1_ENABLED, e só com chave do catálogo, escopo
    // permitido, valor na faixa e múltiplo do passo.
    if (e.kind === 'set_policy_param' && (!o.laws || !policyEffectOk(e))) return reject('out_of_range');
  }
  // O limite é contado depois da trava do número: duas propostas simultâneas não passam dele juntas.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:bill_number'))`);
  if ((await openBillsOf(client, author)) >= o.openBillsMax) return reject('too_many_bills');
  const b = await openBill(client, o, {
    authorRef: author,
    title,
    effects: parsed.data,
    at: input.at,
    causedBy: input.causedBy,
    ...(governorPosition !== undefined ? { governorPosition } : {}),
  });
  return { ok: true, bill_id: b.id, number: b.number };
}

/** O mandato `active` de deputado do cidadão (null se ele não é deputado em exercício). */
export async function deputyMandateOf(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT m.id FROM mandates m JOIN offices o ON o.code = m.office_code
      WHERE m.holder_citizen_id = $1 AND m.status = 'active' AND o.kind = 'deputy'
      ORDER BY m.office_code LIMIT 1`,
    [citizenId],
  );
  return rows[0]?.id ?? null;
}

/**
 * Projeto de deputado (ADR 0015 §6.2, a irmã do `proposeBill`): confere mandato `active` de
 * deputado em vez de `governorIs`; o resto é igual (lista fechada, faixa da alíquota, `openBillsMax`
 * do autor). Sem posição do governador: ele declara depois, se quiser. Hoje só o diretor político
 * chama (`POL_PROPOSE_BILL`, `caused_by = dir:<ato>`).
 */
export async function proposeBillAsDeputy(
  client: PoolClient,
  o: GovOptions,
  input: { citizenId: string; title: string; effects: unknown; at: Date; causedBy: string },
): Promise<GovResult<{ bill_id: string; number: number }> | { ok: false; reason: 'not_deputy' }> {
  const mandate = await deputyMandateOf(client, input.citizenId);
  if (!mandate) return { ok: false, reason: 'not_deputy' };
  return proposeAs(client, o, `mandate:${mandate}`, input);
}

/** `bill.position` (§5.3): grava g(b) a partir de agora. */
export async function setBillPosition(
  client: PoolClient,
  input: { citizenId: string; billId: string; position: number; at: Date; causedBy: string },
): Promise<GovResult<{ position: number }>> {
  if (!(await governorIs(client, input.citizenId))) return reject('not_governor');
  if (![-1, 0, 1].includes(input.position)) return reject('out_of_range');
  const bill = await lockBill(client, input.billId);
  if (!bill || bill.status !== 'voting') return reject('wrong_phase');
  if (input.at.getTime() >= new Date(bill.voting_deadline_virtual).getTime()) return reject('deadline_passed');
  await client.query(`INSERT INTO bill_positions (bill_id, position, caused_by, virtual_time) VALUES ($1, $2, $3, $4)`, [bill.id, input.position, input.causedBy, input.at]);
  await client.query(`UPDATE bills SET governor_position = $2 WHERE id = $1`, [bill.id, input.position]);
  return { ok: true, position: input.position };
}

/**
 * Vigência (§4.2, §6.2), valendo da semana fiscal seguinte a t: com efeito fiscal, linha nova de
 * fiscal_params (enacted_fiscal_id); com efeito de política (ADR 0014 §4.3), uma linha de
 * policy_params por efeito, com caused_by = bill:<id>:enacted. Projeto só de política entra em vigor
 * sem linha fiscal, e com pelo menos uma de policy_params (o CHECK não enxerga a outra tabela).
 */
async function enact(client: Pick<PoolClient, 'query'>, bill: BillRow, t: Date, causedBy: string): Promise<number | null> {
  const validFrom = nextWeek(weekOf(t)).period;
  let fiscalId: number | null = null;
  if (hasFiscalEffect(bill.effects)) {
    // A mesma trava consultiva do decreto do painel (#86): a cópia lê a linha de maior id.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:fiscal_params'))`);
    const ref = await latestFiscal(client);
    const next = applyEffects(ref, bill.effects);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
      [validFrom, next.income_tax_bps, next.consumption_tax_bps, next.spending_weekly_cents, JSON.stringify(next.shares_bps), `bill:${bill.id}:enacted`],
    );
    fiscalId = Number(rows[0]!.id);
  }
  const policy = policyEffectsOf(bill.effects);
  const policyRows = policy.length > 0 ? await enactPolicyRows(client, bill.id, policy, t) : 0;
  if (fiscalId === null && policyRows === 0) throw new Error(`governo: projeto ${bill.number} entraria em vigor sem nenhum efeito gravado`);
  await client.query(`UPDATE bills SET status = 'enacted', enacted_fiscal_id = $2 WHERE id = $1`, [bill.id, fiscalId]);
  await billEvent(client, bill.id, 'enacted', causedBy, t, {
    ...(fiscalId !== null ? { fiscal_id: fiscalId } : {}),
    ...(policy.length > 0 ? { policy_params: policyRows } : {}),
    valid_from_week: validFrom,
  });
  return fiscalId;
}

async function veto(client: Pick<PoolClient, 'query'>, bill: BillRow, t: Date, causedBy: string, detail: object = {}): Promise<void> {
  await client.query(`UPDATE bills SET status = 'vetoed' WHERE id = $1`, [bill.id]);
  await billEvent(client, bill.id, 'vetoed', causedBy, t, detail);
}

/** `bill.sanction` / `bill.veto` (§5.3): governador em exercício; projeto passed e no prazo. */
export async function decideBill(
  client: PoolClient,
  input: { citizenId: string; billId: string; decision: 'sanction' | 'veto'; at: Date; causedBy: string },
): Promise<GovResult<{ status: 'enacted' | 'vetoed'; fiscal_id?: number }>> {
  if (!(await governorIs(client, input.citizenId))) return reject('not_governor');
  const bill = await lockBill(client, input.billId);
  if (!bill || bill.status !== 'passed') return reject('wrong_phase');
  if (input.at.getTime() > new Date(bill.sanction_deadline_virtual!).getTime()) return reject('deadline_passed');
  if (input.decision === 'veto') {
    await veto(client, bill, input.at, input.causedBy);
    return { ok: true, status: 'vetoed' };
  }
  const fiscalId = await enact(client, bill, input.at, input.causedBy);
  return { ok: true, status: 'enacted', ...(fiscalId !== null ? { fiscal_id: fiscalId } : {}) };
}

export interface SessionSummary {
  bill_id: string;
  number: number;
  status: 'passed' | 'rejected';
  tally: Record<VotePosition, number>;
}

async function activeDeputies(client: Pick<PoolClient, 'query'>): Promise<DeputyForVote[]> {
  const { rows } = await client.query<DeputyForVote>(
    `SELECT m.id AS mandate_id, m.holder_citizen_id AS citizen_id, m.office_code, m.party_code, o.region_code
       FROM mandates m JOIN offices o ON o.code = m.office_code
      WHERE o.kind = 'deputy' AND m.status = 'active' AND m.holder_citizen_id IS NOT NULL
      ORDER BY m.office_code`,
  );
  return rows;
}

/**
 * Sessão de votação (§4.2, §4.3): no prazo, os deputados em exercício votam pela S calculada no
 * instante do prazo (a mesma conta do aceite do lobby). Aprova se yes > no; empate (inclusive todos
 * abstendo) rejeita. Trava só o projeto; o verifyVote e o cancelamento dos acordos rodam depois do
 * COMMIT, no RelationshipEventConsumer (ADR 0010). Idempotente: projeto fora de votação não muda.
 * Cada voto confere a conta em SQL (lw_gov_vote_score/lw_gov_party_term) com a do TypeScript.
 */
export async function closeBillSession(client: PoolClient, relCfg: RelConfig, o: GovOptions, billId: string, now: Date): Promise<SessionSummary | null> {
  const bill = await lockBill(client, billId);
  if (!bill || bill.status !== 'voting') return null;
  const t = new Date(bill.voting_deadline_virtual);
  if (t.getTime() > now.getTime()) return null;
  const causedBy = `job:bill_session:${bill.id}`;
  const rulesVersion = await ensureGovRulesVersion(client, o);
  // Quem chegou à cadeira por um caminho sem a semente (ou mudou de cargo) tem os interesses em dia
  // antes de votar (R4: a escrita fica aqui, no fechamento, e não no cálculo do voto).
  await ensureNpcInterests(client, o.worldSeed);
  const tally: Record<VotePosition, number> = { yes: 0, no: 0, abstain: 0 };
  const ref = await latestFiscal(client);
  // Vigente de cada efeito de política no instante do prazo (o mesmo que o voteTerms lê).
  const cur = policyEffectsOf(bill.effects).length > 0 ? await policyCurrents(client, bill.effects, t, lawSeedsOf(o)) : undefined;
  for (const d of await activeDeputies(client)) {
    const inputs = await voteTerms(client, relCfg, o, d, bill, t);
    const sql = await sqlVote(client, inputs, o, d.office_code, bill.number);
    const sqlP = await sqlPartyTerm(client, bill.effects, ref, await partyPrefs(client, d.party_code), cur);
    const sqlI = await sqlInterestTerm(client, bill.effects, ref, await interestsOf(client, d.citizen_id));
    if (sql.S !== inputs.S || sql.vote !== inputs.vote || sql.eps !== inputs.eps || sqlP !== inputs.P || sqlI !== inputs.I) {
      throw new Error(`governo: a conta do voto diverge entre SQL e TypeScript (${d.office_code}, projeto ${bill.number})`);
    }
    tally[inputs.vote]++;
    await client.query(
      `INSERT INTO bill_votes (bill_id, deputy_citizen_id, mandate_id, vote, score, inputs, rules_version, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
      [bill.id, d.citizen_id, d.mandate_id, inputs.vote, inputs.S, JSON.stringify(inputs), rulesVersion, causedBy, t],
    );
  }
  const status = tally.yes > tally.no ? 'passed' : 'rejected';
  const sanction = status === 'passed' ? new Date(t.getTime() + o.sanctionDays * DAY) : null;
  await client.query(`UPDATE bills SET status = $2, sanction_deadline_virtual = $3 WHERE id = $1`, [bill.id, status, sanction]);
  await billEvent(client, bill.id, status, causedBy, t, { tally, ...(sanction ? { sanction_deadline_virtual: sanction.toISOString() } : {}) });
  return { bill_id: bill.id, number: bill.number, status, tally };
}

/**
 * Governador NPC (§4.2): decide por B com o partido dele no lugar do deputado, sem R nem acordos, e
 * com O do estado inteiro. Sanciona se B ≥ 0; veta se não.
 */
export async function npcGovernorScore(
  client: Pick<PoolClient, 'query'>,
  o: GovOptions,
  partyCode: string,
  effects: BillEffect[],
  /** Instante da decisão: o vigente dos efeitos de política (obrigatório com eles). */
  at?: Date,
): Promise<{ B: number; P: number; O: number }> {
  const ref = await latestFiscal(client);
  const seeds = lawSeedsOf(o);
  const withPolicy = policyEffectsOf(effects).length > 0;
  if (withPolicy && !at) throw new Error('governo: decisão sobre lei de política sem o instante');
  const cur = withPolicy && at ? await policyCurrents(client, effects, at, seeds) : undefined;
  const P = partyTerm(effects, ref, await partyPrefs(client, partyCode), cur);
  const O = await baseTerm(client, MUNICIPALITIES, ref, effects, at ? { at, seeds } : undefined);
  return { B: baseScore({ P, R: 0, g: 0, O }, o.voteWeights), P, O };
}

/**
 * Decisões pendentes de projetos aprovados: governador NPC decide no instante da aprovação; prazo
 * vencido sem decisão = sanção tácita (no instante do prazo). Devolve o status novo, ou null.
 */
export async function settlePassedBill(client: PoolClient, o: GovOptions, billId: string, now: Date): Promise<'enacted' | 'vetoed' | null> {
  const bill = await lockBill(client, billId);
  if (!bill || bill.status !== 'passed') return null;
  const gov = await governorNow(client);
  if (gov?.kind === 'npc') {
    const t = new Date(bill.voting_deadline_virtual);
    const s = await npcGovernorScore(client, o, gov.party_code, bill.effects, t);
    const cause = `job:bill_session:${bill.id}`;
    if (s.B >= 0) {
      await enact(client, bill, t, cause);
      return 'enacted';
    }
    await veto(client, bill, t, cause, { npc_governor: true });
    return 'vetoed';
  }
  const deadline = new Date(bill.sanction_deadline_virtual!);
  if (deadline.getTime() > now.getTime()) return null;
  await enact(client, bill, deadline, `bill:${bill.id}:tacit`);
  return 'enacted';
}

/** Os 2 projetos da oposição (§3.5), em votação no início do jogo. Idempotente pela chave do seed. */
export const OPPOSITION_BILLS: ReadonlyArray<{ number: number; author: string; title: string; effects: BillEffect[] }> = [
  {
    number: 1,
    author: 'party:popular',
    title: 'Mais saúde',
    effects: [{ kind: 'set_budget_shares', shares_bps: { security: 2500, health: 3000, education: 2500, infrastructure: 2000 } }],
  },
  { number: 2, author: 'party:mercado', title: 'Alívio no imposto de renda', effects: [{ kind: 'set_tax_rate', tax: 'income', rate_bps: 800 }] },
];

export async function seedOppositionBills(client: PoolClient, o: GovOptions, at: Date): Promise<number> {
  let created = 0;
  for (const b of OPPOSITION_BILLS) {
    const key = `seed:gov:bill:${b.number}`;
    const has = await client.query('SELECT 1 FROM bills WHERE seed_key = $1 OR number = $2', [key, b.number]);
    if ((has.rowCount ?? 0) > 0) continue;
    await openBill(client, o, { authorRef: b.author, title: b.title, effects: b.effects, at, causedBy: key, seedKey: key, number: b.number });
    created++;
  }
  return created;
}
