import type { PoolClient } from '../../db.js';
import { activeCustodyOf, isHeld } from '../justice/operations.js';
import { governorIs, reject, type GovResult } from './bills.js';
import { ensureNpcInterests } from './interests.js';
import { recomputeOfficeLock } from './officeLock.js';
import { assignAssemblyPresident, promoteOfficeHolder } from './seed.js';
import { governorNow } from './vote.js';

/**
 * Nomeações, licença, suplência e sucessão (ADR 0011 §3.3, §3.4, §4.4).
 *
 *  - Sem cumulação: deputado nomeado secretário entra em licença (`on_leave`) na POSSE, e o
 *    suplente apto da lista do partido na região assume a cadeira. Exonerado, ele volta, o suplente
 *    sai (`replaced`) e volta ao topo dos suplentes da lista.
 *  - Posse adiada: se o nomeado tem compromisso `vote` aberto num projeto em votação, o mandato de
 *    secretário nasce `pending` e a posse espera o fechamento da última dessas sessões
 *    (appointment_waits). Um acordo novo durante a espera adia UMA vez (deferrals = 1).
 *  - Ordem de travas (§9): cidadãos (por id) → mandatos. recomputeOfficeLock em todo cidadão que
 *    ganha, muda ou perde mandato, na mesma transação.
 */

const LIVE = `('pending', 'active', 'on_leave')`;

/**
 * Apto (ADR 0009, §3.4): vivo, fora de custódia e não afastado por condenação ou impeachment. A
 * custódia vem do estado real do #85 (`isHeld`: booking, remand, serving ou condução; mais o
 * foragido, `escaped`, cuja custódia continua devida), não da trava `custody:`, que é só
 * informativa e não é gravada em quem já tem mandato (`office:`) ou outra trava.
 */
export async function isApt(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<boolean> {
  const { rows } = await client.query<{ ok: boolean }>(
    `SELECT c.status = 'alive'
            AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id AND m.ended_reason IN ('criminal_conviction', 'impeachment')) AS ok
       FROM citizens c WHERE c.id = $1`,
    [citizenId],
  );
  if (!(rows[0]?.ok ?? false)) return false;
  return !(await isHeld(client, citizenId)) && (await activeCustodyOf(client, citizenId)) === undefined;
}

async function lockCitizenIds(client: Pick<PoolClient, 'query'>, ids: ReadonlyArray<string | null | undefined>): Promise<void> {
  const sorted = [...new Set(ids.filter((x): x is string => !!x))].sort();
  if (sorted.length) await client.query('SELECT id FROM citizens WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [sorted]);
}

interface MandateRow {
  id: string;
  office_code: string;
  holder_citizen_id: string | null;
  party_code: string | null;
  role: string | null;
  status: 'pending' | 'active' | 'on_leave' | 'ended';
  started_virtual: Date | null;
  ends_virtual: Date | null;
  deferrals: number;
}

const MANDATE_COLUMNS = 'id, office_code, holder_citizen_id, party_code, role, status, started_virtual, ends_virtual, deferrals';

async function mandateEvent(client: Pick<PoolClient, 'query'>, id: string, kind: string, detail: object, causedBy: string, vt: Date): Promise<void> {
  await client.query(`INSERT INTO mandate_events (mandate_id, kind, detail, caused_by, virtual_time) VALUES ($1, $2, $3::jsonb, $4, $5)`, [
    id,
    kind,
    JSON.stringify(detail),
    causedBy,
    vt,
  ]);
}

async function setStatus(client: Pick<PoolClient, 'query'>, m: MandateRow, status: 'active' | 'on_leave', causedBy: string, vt: Date): Promise<void> {
  const clearRole = status === 'on_leave' && m.role !== null;
  await client.query(
    `UPDATE mandates SET status = $2, role = CASE WHEN $3 THEN NULL ELSE role END,
            started_virtual = CASE WHEN status = 'pending' THEN $4 ELSE started_virtual END
      WHERE id = $1`,
    [m.id, status, clearRole, vt],
  );
  await mandateEvent(client, m.id, 'status_changed', { from: m.status, to: status, ...(clearRole ? { role_cleared: m.role } : {}) }, causedBy, vt);
}

async function endMandate(client: Pick<PoolClient, 'query'>, m: MandateRow, reason: string, causedBy: string, vt: Date): Promise<void> {
  await client.query(`UPDATE mandates SET status = 'ended', ended_reason = $2, ended_virtual = $3, role = NULL WHERE id = $1`, [m.id, reason, vt]);
  await mandateEvent(client, m.id, 'ended', { reason, from: m.status }, causedBy, vt);
}

async function openMandateRow(
  client: Pick<PoolClient, 'query'>,
  m: { office: string; holder: string; party: string | null; status: 'active' | 'pending'; start: Date | null; end: Date | null; causedBy: string; vt: Date; detail?: object },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO mandates (office_code, holder_citizen_id, party_code, status, started_virtual, ends_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [m.office, m.holder, m.party, m.status, m.start, m.end, m.causedBy],
  );
  const id = rows[0]!.id;
  await mandateEvent(client, id, 'opened', { office_code: m.office, party_code: m.party, holder_citizen_id: m.holder, status: m.status, ...m.detail }, m.causedBy, m.vt);
  return id;
}

async function mandatesOf(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<MandateRow[]> {
  const { rows } = await client.query<MandateRow>(
    `SELECT ${MANDATE_COLUMNS} FROM mandates WHERE holder_citizen_id = $1 AND status IN ${LIVE} ORDER BY id FOR UPDATE`,
    [citizenId],
  );
  return rows;
}

async function partyOf(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<string | null> {
  const { rows } = await client.query<{ party_code: string }>(`SELECT party_code FROM party_affiliations WHERE citizen_id = $1 AND valid_to IS NULL`, [citizenId]);
  return rows[0]?.party_code ?? null;
}

async function governorParty(client: Pick<PoolClient, 'query'>): Promise<'renova' | 'popular' | 'mercado'> {
  return ((await governorNow(client))?.party_code ?? 'renova') as 'renova' | 'popular' | 'mercado';
}

// ---------------------------------------------------------------------------------------------
// Suplência (§3.3)
// ---------------------------------------------------------------------------------------------

async function regionOfOffice(client: Pick<PoolClient, 'query'>, office: string): Promise<string> {
  return (await client.query<{ region_code: string }>('SELECT region_code FROM offices WHERE code = $1', [office])).rows[0]!.region_code;
}

/**
 * O suplente apto assume a cadeira (§3.3): o próximo da lista do partido na região que está apto e
 * sem mandato vivo; quem não está apto é pulado e fica na mesma posição. Posição ainda não
 * individualizada (citizen_id nulo) é preenchida por um NPC promovido da coorte da região e filiado
 * no mesmo COMMIT; se a lista acabou, um promovido entra numa posição nova no fim.
 */
export async function seatSubstitute(
  client: PoolClient,
  seat: { office: string; party: string; ends: Date | null },
  vt: Date,
  causedBy: string,
): Promise<{ mandate_id: string; citizen_id: string; rank: number }> {
  const region = await regionOfOffice(client, seat.office);
  // Ordem de travas (§9): os cidadãos da lista (por id) antes dos mandatos e da própria party_lists.
  const listed = await client.query<{ citizen_id: string | null }>('SELECT citizen_id FROM party_lists WHERE region_code = $1 AND party_code = $2', [region, seat.party]);
  await lockCitizenIds(client, listed.rows.map((r) => r.citizen_id));
  const list = (
    await client.query<{ rank: number; citizen_id: string | null; legislative_votes: number }>(
      `SELECT rank, citizen_id, legislative_votes FROM party_lists WHERE region_code = $1 AND party_code = $2 ORDER BY rank FOR UPDATE`,
      [region, seat.party],
    )
  ).rows;
  let holder: string | null = null;
  let rank = 0;
  for (const r of list) {
    if (r.citizen_id === null) {
      holder = await promoteOfficeHolder(client, { code: seat.office, title: 'Deputado estadual' }, region, seat.party, vt, {
        causedBy,
        subject: `office_sub:${region}.${seat.party}.${r.rank}`,
      });
      await client.query('UPDATE party_lists SET citizen_id = $4 WHERE region_code = $1 AND party_code = $2 AND rank = $3', [region, seat.party, r.rank, holder]);
      rank = r.rank;
      break;
    }
    const live = await client.query(`SELECT 1 FROM mandates WHERE holder_citizen_id = $1 AND status IN ${LIVE}`, [r.citizen_id]);
    if ((live.rowCount ?? 0) === 0 && (await isApt(client, r.citizen_id))) {
      holder = r.citizen_id;
      rank = r.rank;
      break;
    }
  }
  if (!holder) {
    rank = (list.at(-1)?.rank ?? 0) + 1;
    holder = await promoteOfficeHolder(client, { code: seat.office, title: 'Deputado estadual' }, region, seat.party, vt, {
      causedBy,
      subject: `office_sub:${region}.${seat.party}.${rank}`,
    });
    await client.query(`INSERT INTO party_lists (region_code, party_code, rank, citizen_id, legislative_votes) VALUES ($1, $2, $3, $4, $5)`, [
      region,
      seat.party,
      rank,
      holder,
      list[0]?.legislative_votes ?? 0,
    ]);
  }
  await lockCitizenIds(client, [holder]);
  const id = await openMandateRow(client, { office: seat.office, holder, party: seat.party, status: 'active', start: vt, end: seat.ends, causedBy, vt, detail: { substitute: true, rank } });
  await recomputeOfficeLock(client, holder);
  return { mandate_id: id, citizen_id: holder, rank };
}

/** Licença do deputado (§3.3): on_leave, a presidência passa adiante (e não volta), o suplente assume. */
async function deputyLeave(client: PoolClient, m: MandateRow, vt: Date, causedBy: string): Promise<void> {
  const wasPresident = m.role === 'assembly_president';
  await setStatus(client, m, 'on_leave', causedBy, vt);
  await seatSubstitute(client, { office: m.office_code, party: m.party_code!, ends: m.ends_virtual }, vt, causedBy);
  if (wasPresident) await assignAssemblyPresident(client, await governorParty(client), causedBy, vt);
}

/**
 * Volta do deputado licenciado (§3.3): o suplente em exercício sai (`replaced`) e volta ao topo
 * dos suplentes da lista (à frente dos que ainda não assumiram); o mandato dele volta a `active`.
 */
async function deputyReturn(client: PoolClient, m: MandateRow, vt: Date, causedBy: string): Promise<void> {
  const sub = (
    await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code = $1 AND status = 'active' FOR UPDATE`, [m.office_code])
  ).rows[0];
  const wasPresident = sub?.role === 'assembly_president';
  if (sub) {
    await endMandate(client, sub, 'replaced', causedBy, vt);
    await recomputeOfficeLock(client, sub.holder_citizen_id!);
    await moveToTopOfSubstitutes(client, m.office_code, m.party_code!, sub.holder_citizen_id!);
  }
  // A presidência que estava com o suplente passa adiante ANTES da volta: ainda em licença, quem
  // volta não é candidato, e a função não volta com ele (§3.3).
  if (wasPresident) await assignAssemblyPresident(client, await governorParty(client), causedBy, vt);
  await setStatus(client, m, 'active', causedBy, vt);
  await recomputeOfficeLock(client, m.holder_citizen_id!);
}

/** Reordena a lista: titulares (mandato de deputado vivo) primeiro, o suplente que devolveu, o resto. */
async function moveToTopOfSubstitutes(client: Pick<PoolClient, 'query'>, office: string, party: string, citizenId: string): Promise<void> {
  const region = await regionOfOffice(client, office);
  const rows = (
    await client.query<{ rank: number; citizen_id: string | null; seated: boolean }>(
      `SELECT l.rank, l.citizen_id,
              EXISTS (SELECT 1 FROM mandates m JOIN offices o ON o.code = m.office_code
                       WHERE m.holder_citizen_id = l.citizen_id AND o.kind = 'deputy' AND m.status IN ('active', 'on_leave')) AS seated
         FROM party_lists l WHERE l.region_code = $1 AND l.party_code = $2 ORDER BY l.rank FOR UPDATE`,
      [region, party],
    )
  ).rows;
  const order = [...rows.filter((r) => r.seated), ...rows.filter((r) => r.citizen_id === citizenId && !r.seated), ...rows.filter((r) => !r.seated && r.citizen_id !== citizenId)];
  await client.query('UPDATE party_lists SET rank = rank + 10000 WHERE region_code = $1 AND party_code = $2', [region, party]);
  for (const [i, r] of order.entries()) {
    await client.query('UPDATE party_lists SET rank = $4 WHERE region_code = $1 AND party_code = $2 AND rank = $3', [region, party, r.rank + 10000, i + 1]);
  }
}

// ---------------------------------------------------------------------------------------------
// Nomeação e exoneração de secretários (§3.3, §4.4, §5.3)
// ---------------------------------------------------------------------------------------------

/** Exonera o titular (ativo ou pendente) de uma secretaria; o deputado licenciado volta à cadeira. */
async function dismissMandate(client: PoolClient, m: MandateRow, vt: Date, causedBy: string): Promise<void> {
  await endMandate(client, m, 'dismissed', causedBy, vt);
  if (m.status === 'active') {
    const onLeave = (
      await client.query<MandateRow>(
        `SELECT ${MANDATE_COLUMNS} FROM mandates WHERE holder_citizen_id = $1 AND status = 'on_leave' AND office_code LIKE 'state.deputy.%' FOR UPDATE`,
        [m.holder_citizen_id],
      )
    ).rows[0];
    if (onLeave) await deputyReturn(client, onLeave, vt, causedBy);
  }
  await recomputeOfficeLock(client, m.holder_citizen_id!);
}

/** Projetos em votação em que o cidadão tem voto prometido (compromisso `vote` aberto, devedor). */
async function promisedVoteBills(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT DISTINCT b.id FROM commitments c JOIN bills b ON b.number::text = c.object->>'bill_ref'
      WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND c.debtor_ref = 'citizen:' || $1 AND b.status = 'voting'
      ORDER BY b.id`,
    [citizenId],
  );
  return rows.map((r) => r.id);
}

/**
 * `office.appoint` (§4.4, §5.3). Secretaria com titular: exonera primeiro, na mesma transação.
 * Secretaria com nomeação pendente: invalid_appointee. O nomeado é NPC individualizado e apto, sem
 * outro mandato vivo exceto o de deputado em exercício (que vai para licença na posse).
 */
export async function appointSecretary(
  client: PoolClient,
  input: { citizenId: string; officeCode: string; appointeeId: string; at: Date; causedBy: string },
): Promise<GovResult<{ mandate_id: string; status: 'active' | 'pending'; dismissed?: string }>> {
  if (!(await governorIs(client, input.citizenId))) return reject('not_governor');
  if (!/^state\.secretary\.[a-z_]+$/.test(input.officeCode)) return reject('invalid_appointee');
  const office = (await client.query<{ title: string }>(`SELECT title FROM offices WHERE code = $1 AND kind = 'secretary'`, [input.officeCode])).rows[0];
  if (!office) return reject('invalid_appointee');
  const who = (await client.query<{ kind: string; tier: string }>(`SELECT kind, population_tier AS tier FROM citizens WHERE id = $1`, [input.appointeeId])).rows[0];
  if (!who || who.kind !== 'npc' || who.tier !== 'individual' || !(await isApt(client, input.appointeeId))) return reject('invalid_appointee');
  const current = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code = $1 AND status IN ('active', 'pending')`, [input.officeCode])).rows[0];
  if (current?.status === 'pending' || current?.holder_citizen_id === input.appointeeId) return reject('invalid_appointee');

  // Travas: cidadãos por id (nomeado e titular atual) → mandatos.
  await lockCitizenIds(client, [input.appointeeId, current?.holder_citizen_id]);
  const own = await mandatesOf(client, input.appointeeId);
  const deputy = own.find((m) => m.office_code.startsWith('state.deputy.') && m.status === 'active');
  if (own.some((m) => m !== deputy)) return reject('invalid_appointee');

  let dismissed: string | undefined;
  if (current) {
    const locked = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE id = $1 FOR UPDATE`, [current.id])).rows[0]!;
    await dismissMandate(client, locked, input.at, input.causedBy);
    dismissed = locked.id;
  }
  const waits = deputy ? await promisedVoteBills(client, input.appointeeId) : [];
  const party = await partyOf(client, input.appointeeId);
  if (waits.length > 0) {
    const id = await openMandateRow(client, { office: input.officeCode, holder: input.appointeeId, party, status: 'pending', start: null, end: null, causedBy: input.causedBy, vt: input.at, detail: { scheduled: true } });
    for (const b of waits) {
      await client.query(`INSERT INTO appointment_waits (mandate_id, bill_id, reason, caused_by) VALUES ($1, $2, 'vote', $3)`, [id, b, input.causedBy]);
    }
    await recomputeOfficeLock(client, input.appointeeId);
    return { ok: true, mandate_id: id, status: 'pending', ...(dismissed ? { dismissed } : {}) };
  }
  if (deputy) await deputyLeave(client, deputy, input.at, input.causedBy);
  const id = await openMandateRow(client, { office: input.officeCode, holder: input.appointeeId, party, status: 'active', start: input.at, end: null, causedBy: input.causedBy, vt: input.at });
  await occupationFor(client, input.appointeeId, office.title, input.at, input.causedBy);
  await recomputeOfficeLock(client, input.appointeeId);
  return { ok: true, mandate_id: id, status: 'active', ...(dismissed ? { dismissed } : {}) };
}

/** Ocupação com o título do cargo (o publicRoleOf do ADR 0010 o reconhece como `official`). */
async function occupationFor(client: Pick<PoolClient, 'query'>, citizenId: string, title: string, vt: Date, causedBy: string): Promise<void> {
  const has = await client.query(`SELECT 1 FROM occupations WHERE citizen_id = $1 AND title = $2 AND valid_to IS NULL`, [citizenId, title]);
  if ((has.rowCount ?? 0) > 0) return;
  await client.query(
    `INSERT INTO occupations (citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
     VALUES ($1, $2, 0, 'weekly', $3, $4, 'employee')`,
    [citizenId, title, vt, causedBy],
  );
}

/** `office.dismiss` (§5.3): exonera o titular ou encerra a nomeação pendente (sem posse). */
export async function dismissSecretary(
  client: PoolClient,
  input: { citizenId: string; officeCode: string; at: Date; causedBy: string },
): Promise<GovResult<{ mandate_id: string }>> {
  if (!(await governorIs(client, input.citizenId))) return reject('not_governor');
  const cur = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code = $1 AND status IN ('active', 'pending')`, [input.officeCode])).rows[0];
  if (!cur || !input.officeCode.startsWith('state.secretary.')) return reject('wrong_phase');
  await lockCitizenIds(client, [cur.holder_citizen_id]);
  const locked = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE id = $1 FOR UPDATE`, [cur.id])).rows[0]!;
  if (locked.status !== 'active' && locked.status !== 'pending') return reject('wrong_phase');
  await dismissMandate(client, locked, input.at, input.causedBy);
  return { ok: true, mandate_id: locked.id };
}

/**
 * Posse de uma nomeação pendente (§4.4, job gov_appointment:<mandate_id>): o deputado entra em
 * licença, o suplente assume, o mandato de secretário vira `active`. Idempotente pelo status. Com a
 * semente do mundo, os interesses de quem assumiu (e do suplente) são semeados ou revistos (R4, R5).
 */
export async function takeOffice(client: PoolClient, mandateId: string, vt: Date, worldSeed?: string): Promise<boolean> {
  const causedBy = `job:gov_appointment:${mandateId}`;
  const head = (await client.query<{ holder: string }>(`SELECT holder_citizen_id AS holder FROM mandates WHERE id = $1`, [mandateId])).rows[0];
  if (!head) return false;
  await lockCitizenIds(client, [head.holder]);
  const own = await mandatesOf(client, head.holder);
  const m = own.find((x) => x.id === mandateId);
  if (!m || m.status !== 'pending') return false;
  const deputy = own.find((x) => x.office_code.startsWith('state.deputy.') && x.status === 'active');
  if (deputy) await deputyLeave(client, deputy, vt, causedBy);
  await setStatus(client, m, 'active', causedBy, vt);
  const title = (await client.query<{ title: string }>('SELECT title FROM offices WHERE code = $1', [m.office_code])).rows[0]!.title;
  await occupationFor(client, head.holder, title, vt, causedBy);
  await recomputeOfficeLock(client, head.holder);
  if (worldSeed !== undefined) await ensureNpcInterests(client, worldSeed);
  return true;
}

/** Nomeações pendentes que não esperam mais nenhuma sessão, com o instante da posse (o fechamento da última). */
export async function duePossessions(client: Pick<PoolClient, 'query'>): Promise<Array<{ mandate_id: string; at: Date }>> {
  const { rows } = await client.query<{ id: string; at: Date | null; created: Date }>(
    `SELECT m.id,
            (SELECT max(b.voting_deadline_virtual) FROM appointment_waits w JOIN bills b ON b.id = w.bill_id WHERE w.mandate_id = m.id) AS at,
            (SELECT e.virtual_time FROM mandate_events e WHERE e.mandate_id = m.id AND e.kind = 'opened') AS created
       FROM mandates m
      WHERE m.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM appointment_waits w JOIN bills b ON b.id = w.bill_id WHERE w.mandate_id = m.id AND b.status = 'voting')
      ORDER BY 2 NULLS FIRST, m.id`,
  );
  return rows.map((r) => ({ mandate_id: r.id, at: r.at && r.at > r.created ? r.at : r.created }));
}

/**
 * Acordo novo de voto durante a espera (§4.4): adia a posse até o fechamento desse projeto, UMA vez
 * por nomeação (deferrals 0 → 1). Depois disso, nenhum acordo adia de novo: a posse acontece no
 * fechamento já previsto e o `vote` em sessão aberta vira `cancelled` (verificador do ADR 0010).
 */
export async function deferPendingAppointment(
  client: Pick<PoolClient, 'query'>,
  deputyId: string,
  billId: string,
  causedBy: string,
  vt: Date,
): Promise<'deferred' | 'already_waiting' | 'no_more_deferrals' | 'none'> {
  const m = (
    await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE holder_citizen_id = $1 AND status = 'pending' FOR UPDATE`, [deputyId])
  ).rows[0];
  if (!m) return 'none';
  const waiting = await client.query('SELECT 1 FROM appointment_waits WHERE mandate_id = $1 AND bill_id = $2', [m.id, billId]);
  if ((waiting.rowCount ?? 0) > 0) return 'already_waiting';
  if (m.deferrals >= 1) return 'no_more_deferrals';
  await client.query(`INSERT INTO appointment_waits (mandate_id, bill_id, reason, caused_by) VALUES ($1, $2, 'deferral', $3)`, [m.id, billId, causedBy]);
  await client.query('UPDATE mandates SET deferrals = 1 WHERE id = $1', [m.id]);
  await mandateEvent(client, m.id, 'status_changed', { from: 'pending', to: 'pending', deferral: billId }, causedBy, vt);
  return 'deferred';
}

// ---------------------------------------------------------------------------------------------
// Linha de sucessão do estado (§3.4)
// ---------------------------------------------------------------------------------------------

export type SuccessionReason = 'criminal_conviction' | 'impeachment' | 'death' | 'resignation';

/**
 * O governador deixa o cargo: vice → presidente da assembleia → deputado apto mais antigo do
 * partido do governador → deputado apto mais antigo de qualquer partido. O sucessor assume até a
 * data original; o cargo que ele deixa termina (`resignation`, causa = a sucessão) e, se era de
 * deputado, o suplente assume. Secretários continuam.
 */
export async function succeedGovernor(
  client: PoolClient,
  input: { reason: SuccessionReason; at: Date; causedBy: string; worldSeed?: string },
): Promise<{ successor: string; from: 'vice' | 'president' | 'deputy_party' | 'deputy_any'; mandate_id: string } | null> {
  const gov = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0];
  if (!gov) return null;
  const candidates: Array<{ from: 'vice' | 'president' | 'deputy_party' | 'deputy_any'; sql: string; params: unknown[] }> = [
    { from: 'vice', sql: `SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code = 'state.vice_governor' AND status = 'active'`, params: [] },
    { from: 'president', sql: `SELECT ${MANDATE_COLUMNS} FROM mandates WHERE role = 'assembly_president' AND status = 'active'`, params: [] },
    {
      from: 'deputy_party',
      sql: `SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active' AND party_code = $1 ORDER BY started_virtual, office_code`,
      params: [gov.party_code],
    },
    { from: 'deputy_any', sql: `SELECT ${MANDATE_COLUMNS} FROM mandates WHERE office_code LIKE 'state.deputy.%' AND status = 'active' ORDER BY started_virtual, office_code`, params: [] },
  ];
  let pick: { from: (typeof candidates)[number]['from']; m: MandateRow } | null = null;
  for (const c of candidates) {
    for (const m of (await client.query<MandateRow>(c.sql, c.params)).rows) {
      if (m.holder_citizen_id && (await isApt(client, m.holder_citizen_id))) {
        pick = { from: c.from, m };
        break;
      }
    }
    if (pick) break;
  }
  await lockCitizenIds(client, [gov.holder_citizen_id, pick?.m.holder_citizen_id]);
  const lockedGov = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE id = $1 FOR UPDATE`, [gov.id])).rows[0]!;
  await endMandate(client, lockedGov, input.reason, input.causedBy, input.at);
  if (lockedGov.holder_citizen_id) await recomputeOfficeLock(client, lockedGov.holder_citizen_id);
  if (!pick) return null;
  const prev = (await client.query<MandateRow>(`SELECT ${MANDATE_COLUMNS} FROM mandates WHERE id = $1 FOR UPDATE`, [pick.m.id])).rows[0]!;
  const wasPresident = prev.role === 'assembly_president';
  await endMandate(client, prev, 'resignation', input.causedBy, input.at);
  const id = await openMandateRow(client, {
    office: 'state.governor',
    holder: prev.holder_citizen_id!,
    party: prev.party_code,
    status: 'active',
    start: input.at,
    end: lockedGov.ends_virtual,
    causedBy: input.causedBy,
    vt: input.at,
    detail: { succession: pick.from, previous_mandate: lockedGov.id },
  });
  if (prev.office_code.startsWith('state.deputy.')) {
    await seatSubstitute(client, { office: prev.office_code, party: prev.party_code!, ends: prev.ends_virtual }, input.at, input.causedBy);
  }
  if (wasPresident) await assignAssemblyPresident(client, (prev.party_code ?? 'renova') as 'renova', input.causedBy, input.at);
  await occupationFor(client, prev.holder_citizen_id!, 'Governador', input.at, input.causedBy);
  await recomputeOfficeLock(client, prev.holder_citizen_id!);
  if (input.worldSeed !== undefined) await ensureNpcInterests(client, input.worldSeed);
  return { successor: prev.holder_citizen_id!, from: pick.from, mandate_id: id };
}
