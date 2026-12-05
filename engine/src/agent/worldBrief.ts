// Leitor do world_brief (emenda ao ADR 0004 §4.2, docs/adr/0004-emenda-world-brief.md): monta, por
// cargo, os fatos do momento que a pessoa sabe, em palavras e faixas, e corta pelo teto. Fica FORA do
// módulo do LLM (ARC-01): só lê o banco e devolve texto; quem decide o que entra é o cargo (capBrief).
import type { PoolClient } from '../db.js';
import {
  agoWords,
  approvalWords,
  capBrief,
  cashWords,
  closeWords,
  deadlineWords,
  lateWords,
  leanWords,
  ownOpinionWords,
  shareWords,
  type BriefCap,
  type BriefFact,
} from '../domain/agent/perception/brief.js';
import type { Tone } from '../domain/agent/social/tone.js';
import { crisisState } from '../domain/government/crisis.js';
import { ratingLabel } from '../domain/government/crisisView.js';
import { approvalOfCitizen, opinionOf } from '../domain/government/fame.js';
import { readPoll } from '../domain/government/panel.js';
import { fiscalParamsFor } from '../domain/government/treasury.js';
import { dealsAt, governorPositionAt, latestFiscal, partyPrefs, partyTerm, billEffectsSchema } from '../domain/government/vote.js';
import { weekOf } from '../domain/economy/weeks.js';
import type { CivicRead } from './civic.js';

type Db = PoolClient;

const DAY = 86_400_000;
const AREA_NAME: Record<string, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };
const VOTE_PT: Record<string, string> = { yes: 'sim', no: 'não', abstain: 'abstenção' };
const STATUS_PT: Record<string, string> = { voting: 'em votação', passed: 'aprovado, esperando sanção', rejected: 'rejeitado', enacted: 'virou lei', vetoed: 'vetado' };
const CRIME_PT: Record<string, string> = {
  theft: 'um furto',
  robbery: 'um roubo',
  assault: 'uma agressão',
  kidnapping: 'uma tentativa de sequestro',
  attempted_homicide: 'um atentado',
  homicide: 'um ataque grave',
  corruption: 'um caso de corrupção',
  abuse_of_power: 'um abuso de poder',
  escape: 'uma fuga',
};

export interface WorldBriefInput {
  npcId: string;
  requesterId: string;
  at: Date;
  civic: CivicRead;
  /** Tom do NPC para quem fala (se as relações estão ligadas). */
  tone?: Tone;
  cap: BriefCap;
}

/** O resumo do mundo para este NPC, já cortado pelo teto e filtrado pelo cargo. */
export async function readWorldBrief(client: Db, input: WorldBriefInput): Promise<string[]> {
  const facts: BriefFact[] = [];
  const { civic } = input;
  const role = civic.civic.role;
  facts.push(...(await commitmentFacts(client, input)));
  if (input.tone) {
    const rel = relationLine(input.tone, civic.requesterIsGovernor);
    if (rel) facts.push({ topic: 'relation', text: rel, priority: 60 });
  }
  switch (role) {
    case 'deputy':
      facts.push(...(await deputyFacts(client, input)));
      facts.push(...(await approvalFacts(client, 35)));
      break;
    case 'secretary':
    case 'vice_governor':
    case 'governor':
      facts.push(...(await cabinetFacts(client, input)));
      facts.push(...(await approvalFacts(client, 55)));
      facts.push(...(await votingFacts(client, input.at, 40)));
      break;
    case 'mayor':
      facts.push(...(await approvalFacts(client, 50)));
      facts.push(...(await votingFacts(client, input.at, 40)));
      break;
    case 'staff':
      facts.push(...(await staffFacts(client, input)));
      facts.push(...(await headlineFacts(client, input.at, 30)));
      break;
    case 'civil':
      facts.push(...(await headlineFacts(client, input.at, 60)));
      facts.push(...(await ownOpinionFacts(client, input)));
      break;
  }
  return capBrief(facts, role, input.cap);
}

// ---------------------------------------------------------------------------------------------
// Todos
// ---------------------------------------------------------------------------------------------

function relationLine(t: Tone, governor: boolean): string | null {
  const who = governor ? 'o governador' : 'quem fala';
  const parts: string[] = [];
  if (t.affection === 'warm' || t.affection === 'close') parts.push('você gosta');
  if (t.affection === 'hostile') parts.push('você não gosta');
  if (t.trust === 'trusting') parts.push('confia');
  if (t.trust === 'distrust' || t.trust === 'wary') parts.push('desconfia');
  if (t.anger === 'furious') parts.push('está com raiva');
  if (t.grudge !== 'none') parts.push('guarda mágoa');
  if (parts.length === 0) return null;
  return `Com ${who}: ${parts.join(', ')}.`;
}

async function commitmentFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const npc = `citizen:${input.npcId}`;
  const other = `citizen:${input.requesterId}`;
  const { rows } = await client.query<{ debtor_ref: string; object: Record<string, unknown>; deadline: Date }>(
    `SELECT debtor_ref, object, deadline_virtual AS deadline FROM commitments
      WHERE status = 'open' AND ((debtor_ref = $1 AND creditor_ref = $2) OR (debtor_ref = $2 AND creditor_ref = $1))
      ORDER BY deadline_virtual LIMIT 3`,
    [npc, other],
  );
  return rows.map((r) => {
    const what = commitmentWords(r.object);
    const when = deadlineWords(new Date(r.deadline), input.at);
    const text = r.debtor_ref === npc ? `Você prometeu a quem fala ${what} (${when}).` : `Quem fala prometeu a você ${what} (${when}).`;
    return { topic: 'commitment' as const, text, priority: 90 };
  });
}

function commitmentWords(o: Record<string, unknown>): string {
  switch (o.kind) {
    case 'vote':
      return `votar ${VOTE_PT[String(o.position)] ?? ''} no PL ${String(o.bill_ref)}`.replace('  ', ' ');
    case 'pay':
      return 'um pagamento';
    case 'meet':
      return 'um encontro';
    case 'appoint':
      return 'uma nomeação';
    case 'amend':
      return `uma emenda ao PL ${String(o.bill_ref)}`;
    default:
      return 'um compromisso';
  }
}

// ---------------------------------------------------------------------------------------------
// Assembleia
// ---------------------------------------------------------------------------------------------

interface BillRow {
  id: string;
  number: number;
  title: string;
  effects: unknown;
  deadline: Date;
}

async function votingBills(client: Db): Promise<BillRow[]> {
  const { rows } = await client.query<BillRow>(
    `SELECT id, number, title, effects, voting_deadline_virtual AS deadline FROM bills
      WHERE status = 'voting' ORDER BY voting_deadline_virtual, number LIMIT 3`,
  );
  return rows;
}

const closes = (deadline: Date, at: Date) => closeWords(deadline, at);

async function votingFacts(client: Db, at: Date, priority: number): Promise<BriefFact[]> {
  return (await votingBills(client)).map((b, i) => ({
    topic: 'bill_voting' as const,
    text: `Na Assembleia: o PL ${b.number}, "${b.title}", está em votação e ${closes(new Date(b.deadline), at)}.`,
    priority: priority - i,
  }));
}

async function deputyFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const out: BriefFact[] = [];
  const party = (
    await client.query<{ party: string | null }>(
      `SELECT m.party_code AS party FROM mandates m JOIN offices o ON o.code = m.office_code
        WHERE m.holder_citizen_id = $1 AND m.status = 'active' AND o.kind = 'deputy' LIMIT 1`,
      [input.npcId],
    )
  ).rows[0]?.party;
  const prefs = party ? await partyPrefs(client, party) : null;
  const base = await latestFiscal(client).catch(() => null);
  const bills = await votingBills(client);
  for (const [i, b] of bills.entries()) {
    const parsed = billEffectsSchema.safeParse(b.effects);
    const lean = prefs && base && parsed.success ? leanWords(partyTerm(parsed.data, base, prefs), 'partido') : null;
    const gov = leanWords(await governorPositionAt(client, b.id, input.at), 'governador');
    out.push({
      topic: 'bill_voting',
      text: `Em votação: o PL ${b.number}, "${b.title}" (${closes(new Date(b.deadline), input.at)}): ${lean ? `${lean}; ` : ''}${gov}.`,
      priority: 80 - i,
    });
    const deals = await dealsAt(client, input.npcId, b.number, input.at);
    if (deals.length > 0) {
      out.push({
        topic: 'deal',
        text: `Você tem acordo para votar ${VOTE_PT[deals[0]!.position] ?? deals[0]!.position} no PL ${b.number}.`,
        priority: 85,
      });
    }
  }
  const votes = await client.query<{ number: number; title: string; vote: string; status: string }>(
    `SELECT b.number, b.title, v.vote, b.status FROM bill_votes v JOIN bills b ON b.id = v.bill_id
      WHERE v.deputy_citizen_id = $1 ORDER BY v.virtual_time DESC LIMIT 2`,
    [input.npcId],
  );
  for (const v of votes.rows) {
    out.push({
      topic: 'own_vote',
      text: `Você votou ${VOTE_PT[v.vote] ?? v.vote} no PL ${v.number}, "${v.title}" (${STATUS_PT[v.status] ?? v.status}).`,
      priority: 50,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Governo (secretário, vice)
// ---------------------------------------------------------------------------------------------

async function approvalFacts(client: Db, priority: number): Promise<BriefFact[]> {
  const poll = await readPoll(client);
  if (poll.overall === null) return [];
  const w = approvalWords(poll.overall);
  return [{ topic: 'approval', text: `Pesquisa: ${w}.`, priority }];
}

async function cabinetFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const out: BriefFact[] = [];
  const crisis = await crisisState(client, input.at);
  if (crisis) {
    const parts = [cashWords(crisis.cash_cents, crisis.spending_cents)];
    if (crisis.deficit_cents > 0) parts.push('o estado gasta mais do que arrecada');
    out.push({ topic: 'fiscal', text: `Contas: ${parts.join('; ')}.`, priority: 75 });
    const payroll = lateWords(crisis.payroll_overdue_cents > 0 ? crisis.payroll_max_days : 0);
    const suppliers = lateWords(crisis.supplier_overdue_cents > 0 ? crisis.supplier_max_days : 0);
    if (payroll || suppliers) {
      const bits = [payroll ? `salários dos servidores atrasados ${payroll}` : null, suppliers ? `fornecedores sem receber ${suppliers}` : null].filter(Boolean);
      out.push({ topic: 'fiscal', text: `Atrasos: ${bits.join('; ')}.`, priority: 72 });
    }
    if (crisis.rating) out.push({ topic: 'fiscal', text: `Nota de crédito do estado: ${ratingLabel(crisis.rating)}.`, priority: 60 });
  }
  const area = input.civic.office?.startsWith('state.secretary.') ? input.civic.office.slice('state.secretary.'.length) : null;
  const week = weekOf(input.at).period;
  const fiscal = await fiscalParamsFor(client, week);
  if (area && fiscal && fiscal.shares_bps[area as keyof typeof fiscal.shares_bps] !== undefined) {
    const share = fiscal.shares_bps[area as keyof typeof fiscal.shares_bps];
    out.push({ topic: 'area_budget', text: `A verba da ${AREA_NAME[area] ?? area} nesta semana está ${shareWords(share)}.`, priority: 78 });
  }
  // Decreto recente que mudou a verba das áreas (últimos 7 dias virtuais).
  const decree = await client.query<{ shares: Record<string, number>; prev: Record<string, number> | null; at: Date }>(
    `SELECT f.shares_bps AS shares,
            (SELECT p.shares_bps FROM fiscal_params p WHERE p.id < f.id ORDER BY p.id DESC LIMIT 1) AS prev,
            w.virtual_time AS at
       FROM fiscal_params f
       JOIN world_events w ON w.id = CASE WHEN f.caused_by ~ '^decree:[0-9a-fA-F-]{36}$' THEN substr(f.caused_by, 8)::uuid END
      WHERE starts_with(f.caused_by, 'decree:') AND w.virtual_time >= $1
      ORDER BY f.id DESC LIMIT 1`,
    [new Date(input.at.getTime() - 7 * DAY)],
  );
  const d = decree.rows[0];
  if (d) {
    const when = agoWords(new Date(d.at), input.at);
    let text = `Um decreto do governador mudou ${when} a divisão da verba entre as áreas.`;
    if (area && d.prev && d.shares[area] !== undefined && d.prev[area] !== undefined && d.shares[area] !== d.prev[area]) {
      text = `Um decreto do governador ${d.shares[area]! > d.prev[area]! ? 'aumentou' : 'cortou'} ${when} a verba da ${AREA_NAME[area] ?? area}.`;
    }
    out.push({ topic: 'decree', text, priority: 70 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Equipe pessoal do governador
// ---------------------------------------------------------------------------------------------

async function staffFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const out: BriefFact[] = [];
  const gov = (
    await client.query<{ id: string | null }>(
      `SELECT holder_citizen_id AS id FROM mandates WHERE office_code = 'state.governor' AND status = 'active' LIMIT 1`,
    )
  ).rows[0]?.id;
  if (!gov) return out;
  const tasks = await client.query<{ type: string; status: string; place: string | null; finished: Date | null }>(
    `SELECT type, status, coalesce(params->'destination'->>'label', params->'pickup'->>'label') AS place, finished_at AS finished
       FROM tasks
      WHERE requester_citizen_id = $1 AND type IN ('PICKUP_PLAYER', 'DRIVE_TO')
        AND (status IN ('pending', 'in_progress') OR (status = 'completed' AND virtual_created_at >= $2))
      ORDER BY (status IN ('pending', 'in_progress')) DESC, virtual_created_at DESC LIMIT 2`,
    [gov, new Date(input.at.getTime() - DAY)],
  );
  for (const t of tasks.rows) {
    const where = t.place ? ` (${t.place})` : '';
    const what = t.type === 'PICKUP_PLAYER' ? `buscar o governador${where}` : `levar o governador${where}`;
    const text = t.status === 'completed' ? `Agenda do governador: hoje a equipe já foi ${what.replace('buscar', 'buscá-lo').replace('levar o governador', 'levá-lo')}.` : `Agenda do governador: a equipe vai ${what}.`;
    out.push({ topic: 'agenda', text, priority: t.status === 'completed' ? 55 : 80 });
  }
  const moving = await client.query(`SELECT 1 FROM motorcades WHERE requester_citizen_id = $1 AND state IN ('forming', 'following') LIMIT 1`, [gov]);
  if ((moving.rowCount ?? 0) > 0) out.push({ topic: 'agenda', text: 'A comitiva do governador está em deslocamento agora.', priority: 82 });
  // Só o que a vítima e quem a protege sabem: o que houve e quando (nunca quem foi).
  const incidents = await client.query<{ crime: string; at: Date }>(
    `SELECT crime, occurred_at_virtual AS at FROM incidents
      WHERE victim_citizen_id = $1 AND occurred_at_virtual >= $2 ORDER BY occurred_at_virtual DESC LIMIT 2`,
    [gov, new Date(input.at.getTime() - 3 * DAY)],
  );
  for (const i of incidents.rows) {
    out.push({ topic: 'security', text: `Segurança: houve ${CRIME_PT[i.crime] ?? 'um incidente'} contra o governador ${agoWords(new Date(i.at), input.at)}.`, priority: 88 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Cidadão comum
// ---------------------------------------------------------------------------------------------

async function headlineFacts(client: Db, at: Date, priority: number): Promise<BriefFact[]> {
  const since = new Date(at.getTime() - 7 * DAY);
  const bills = await client.query<{ number: number; title: string; status: string; at: Date }>(
    `SELECT b.number, b.title, e.status, e.virtual_time AS at
       FROM bill_events e JOIN bills b ON b.id = e.bill_id
      WHERE e.status IN ('passed', 'rejected', 'enacted', 'vetoed') AND e.virtual_time >= $1 AND NOT starts_with(e.caused_by, 'seed:')
      ORDER BY e.virtual_time DESC, e.seq DESC LIMIT 3`,
    [since],
  );
  const out: BriefFact[] = bills.rows.map((r, i) => ({
    topic: 'headline' as const,
    text: `Notícia ${agoWords(new Date(r.at), at)}: o PL ${r.number}, "${r.title}", ${r.status === 'passed' ? 'foi aprovado na Assembleia' : STATUS_PT[r.status] ?? r.status}.`,
    priority: priority - i,
  }));
  const decree = await client.query<{ at: Date }>(
    `SELECT w.virtual_time AS at FROM fiscal_params f
       JOIN world_events w ON w.id = CASE WHEN f.caused_by ~ '^decree:[0-9a-fA-F-]{36}$' THEN substr(f.caused_by, 8)::uuid END
      WHERE starts_with(f.caused_by, 'decree:') AND w.virtual_time >= $1 ORDER BY w.virtual_time DESC LIMIT 1`,
    [since],
  );
  if (decree.rows[0]) {
    out.push({ topic: 'headline', text: `Notícia ${agoWords(new Date(decree.rows[0].at), at)}: o governador mudou por decreto a verba das áreas.`, priority: priority - 5 });
  }
  return out;
}

async function ownOpinionFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const approval = await approvalOfCitizen(client, input.npcId, input.at);
  if (approval === null) return [];
  return [{ topic: 'own_opinion', text: ownOpinionWords(opinionOf(approval)), priority: 65 }];
}
