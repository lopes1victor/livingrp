// Leitor do world_brief (emenda ao ADR 0004 §4.2, docs/adr/0004-emenda-world-brief.md): monta, por
// cargo, os fatos do momento que a pessoa sabe, em palavras e faixas, e corta pelo teto. Fica FORA do
// módulo do LLM (ARC-01): só lê o banco e devolve texto; quem decide o que entra é o cargo e a
// audiência (capBrief). Os tópicos privados do cargo (contas, verba, decreto, agenda e segurança do
// governador) só são lidos quando quem pergunta é de dentro (`insider`); os acordos de um deputado
// com terceiros, só quando quem pergunta é da mesma bancada.
import type { PoolClient } from '../db.js';
import {
  agoWords,
  approvalWords,
  briefTitle,
  capBrief,
  cashWords,
  closeWords,
  deadlineWords,
  lateWords,
  leanWords,
  MAX_BRIEF_LINE,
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
import { governorPositionAt, latestFiscal, partyPrefs, partyTerm, billEffectsSchema } from '../domain/government/vote.js';
import { weekOf } from '../domain/economy/weeks.js';
import type { CivicRead } from './civic.js';

type Db = PoolClient;

const DAY = 86_400_000;
const AREA_NAME: Record<string, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };
const VOTE_PT: Record<string, string> = { yes: 'sim', no: 'não', abstain: 'abstenção' };
const STATUS_PT: Record<string, string> = { voting: 'em votação', passed: 'aprovado, esperando sanção', rejected: 'rejeitado', enacted: 'virou lei', vetoed: 'vetado' };
/** Manchete: o que aconteceu com o projeto, com o verbo. */
const HEADLINE_PT: Record<string, string> = { passed: 'foi aprovado na Assembleia', rejected: 'foi rejeitado', enacted: 'virou lei', vetoed: 'foi vetado' };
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
/** Cargos do executivo: entre eles, as contas e a verba não são segredo. */
const EXECUTIVE = new Set(['governor', 'vice_governor', 'secretary']);

export interface WorldBriefInput {
  npcId: string;
  requesterId: string;
  at: Date;
  civic: CivicRead;
  /** Tom do NPC para quem fala (se as relações estão ligadas). */
  tone?: Tone;
  cap: BriefCap;
  /**
   * Quem pergunta é servido pela pessoa (o governador falando com a própria equipe, o secretariado ou
   * a base): os tópicos privados do cargo podem entrar. Do executivo, também entra quem tem cargo no
   * executivo (lido aqui). Ausente = terceiro: só o público, o vínculo e os compromissos do par.
   */
  insider?: boolean;
}

/** O resumo do mundo para este NPC, já cortado pelo teto e filtrado pelo cargo e pela audiência. */
export async function readWorldBrief(client: Db, input: WorldBriefInput): Promise<string[]> {
  const facts: BriefFact[] = [];
  const { civic } = input;
  const role = civic.civic.role;
  const executive = EXECUTIVE.has(role);
  let insider = input.insider === true || (executive && (await holdsExecutiveOffice(client, input.requesterId)));
  facts.push(...(await commitmentFacts(client, input)));
  if (input.tone) {
    const rel = relationLine(input.tone, civic.requesterIsGovernor);
    if (rel) facts.push({ topic: 'relation', text: rel, priority: 60 });
  }
  switch (role) {
    case 'deputy': {
      // O acordo de voto de um deputado é segredo da bancada: só vai a um deputado do mesmo partido
      // (nem o governador, nem a oposição, nem outro jogador ficam sabendo do acordo com terceiros).
      const dep = await deputyFacts(client, input);
      insider = dep.caucus;
      facts.push(...dep.facts);
      facts.push(...(await approvalFacts(client, 35)));
      break;
    }
    case 'secretary':
    case 'vice_governor':
    case 'governor':
      if (insider) facts.push(...(await cabinetFacts(client, input)));
      facts.push(...(await approvalFacts(client, 55)));
      // A pauta da Assembleia vem antes da nota de crédito e da pesquisa: é política.
      facts.push(...(await agendaFacts(client, input.at, 74)));
      break;
    case 'mayor':
      facts.push(...(await approvalFacts(client, 50)));
      facts.push(...(await agendaFacts(client, input.at, 60)));
      break;
    case 'staff':
      if (insider) facts.push(...(await staffFacts(client, input)));
      facts.push(...(await headlineFacts(client, input.at, 30)));
      break;
    case 'civil':
      facts.push(...(await headlineFacts(client, input.at, 60)));
      facts.push(...(await ownOpinionFacts(client, input)));
      break;
  }
  return capBrief(facts, role, input.cap, { insider });
}

async function holdsExecutiveOffice(client: Db, citizenId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM mandates m JOIN offices o ON o.code = m.office_code
      WHERE m.holder_citizen_id = $1 AND m.status = 'active' AND o.kind IN ('governor', 'vice_governor', 'secretary') LIMIT 1`,
    [citizenId],
  );
  return (rowCount ?? 0) > 0;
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

/**
 * Compromisso que ainda conta (alias `c`): sem contrapartida, ou com a contrapartida aberta ou
 * cumprida. Se a contrapartida foi quebrada ou cancelada, o verificador anula o acordo; até ele
 * rodar, o resumo já não o mostra. Vale para a linha do par e para os acordos do deputado.
 */
const LIVE_COMMITMENT_JOIN = `LEFT JOIN commitments k ON k.id::text = c.object->>'counterpart'`;
const LIVE_COMMITMENT = `(c.object->>'counterpart' IS NULL OR k.status IN ('open', 'kept'))`;

async function commitmentFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const npc = `citizen:${input.npcId}`;
  const other = `citizen:${input.requesterId}`;
  const { rows } = await client.query<{ debtor_ref: string; object: Record<string, unknown>; deadline: Date }>(
    `SELECT c.debtor_ref, c.object, c.deadline_virtual AS deadline FROM commitments c ${LIVE_COMMITMENT_JOIN}
      WHERE c.status = 'open' AND ((c.debtor_ref = $1 AND c.creditor_ref = $2) OR (c.debtor_ref = $2 AND c.creditor_ref = $1))
        AND c.created_virtual <= $3 AND ${LIVE_COMMITMENT}
      ORDER BY c.deadline_virtual, c.id LIMIT 3`,
    [npc, other, input.at],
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

/**
 * A pauta da Assembleia numa linha só ("Em votação na Assembleia: o PL 1 '...' (fecha amanhã); o PL 2
 * ..."): cabe no teto de linhas sem empurrar os outros fatos para fora. Projetos entram enquanto a
 * linha cabe inteira.
 */
async function agendaFacts(client: Db, at: Date, priority: number): Promise<BriefFact[]> {
  const bills = await votingBills(client);
  if (bills.length === 0) return [];
  const head = 'Em votação na Assembleia: ';
  const parts: string[] = [];
  for (const b of bills) {
    const part = `o PL ${b.number}, "${briefTitle(b.title, 40)}" (${closes(new Date(b.deadline), at)})`;
    if ((head + [...parts, part].join('; ') + '.').length > MAX_BRIEF_LINE) break;
    parts.push(part);
  }
  return parts.length > 0 ? [{ topic: 'bill_voting', text: `${head}${parts.join('; ')}.`, priority }] : [];
}

interface DealLine {
  number: number;
  positions: string[];
}

/**
 * Acordos de voto do deputado nos projetos em votação, com OUTRA pessoa (o acordo com quem pergunta
 * já está na linha de compromisso). Só os que ainda contam: a contrapartida, se houver, está aberta ou
 * cumprida (os outros o verificador anula). Todas as posições do projeto, para mostrar conflito.
 */
async function dealLines(client: Db, deputyId: string, requesterId: string, numbers: number[], at: Date): Promise<DealLine[]> {
  if (numbers.length === 0) return [];
  const { rows } = await client.query<{ bill: string; position: string }>(
    `SELECT DISTINCT c.object->>'bill_ref' AS bill, c.object->>'position' AS position
       FROM commitments c ${LIVE_COMMITMENT_JOIN}
      WHERE c.status = 'open' AND c.object->>'kind' = 'vote' AND c.object->>'bill_ref' = ANY($2::text[])
        AND c.debtor_ref = 'citizen:' || $1 AND c.creditor_ref <> 'citizen:' || $3 AND c.created_virtual <= $4
        AND ${LIVE_COMMITMENT}
      ORDER BY 1, 2`,
    [deputyId, numbers.map(String), requesterId, at],
  );
  const by = new Map<number, string[]>();
  for (const r of rows) by.set(Number(r.bill), [...(by.get(Number(r.bill)) ?? []), r.position]);
  return [...by.entries()].map(([number, positions]) => ({ number, positions }));
}

/** Quem pergunta tem mandato ativo de deputado no mesmo partido (a bancada). */
async function sameCaucus(client: Db, requesterId: string, party: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM mandates m JOIN offices o ON o.code = m.office_code
      WHERE m.holder_citizen_id = $1 AND m.status = 'active' AND o.kind = 'deputy' AND m.party_code = $2 LIMIT 1`,
    [requesterId, party],
  );
  return (rowCount ?? 0) > 0;
}

async function deputyFacts(client: Db, input: WorldBriefInput): Promise<{ facts: BriefFact[]; caucus: boolean }> {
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
    // O título é encurtado antes: as posições do partido e do governador sempre cabem na linha.
    out.push({
      topic: 'bill_voting',
      text: `Em votação: o PL ${b.number}, "${briefTitle(b.title, 60)}" (${closes(new Date(b.deadline), input.at)}): ${lean ? `${lean}; ` : ''}${gov}.`,
      priority: 80 - i,
    });
  }
  // Acordos com terceiros: só para a bancada (a consulta do partido de quem pergunta só roda quando há acordo).
  const deals = await dealLines(client, input.npcId, input.requesterId, bills.map((b) => b.number), input.at);
  const caucus = deals.length > 0 && party != null && (await sameCaucus(client, input.requesterId, party));
  if (caucus) {
    for (const d of deals) {
      const words = d.positions.map((p) => VOTE_PT[p] ?? p);
      out.push({
        topic: 'deal',
        text:
          words.length > 1
            ? `Você tem acordos em conflito no PL ${d.number} (votar ${words.join(' e ')}).`
            : `Você tem acordo com outra pessoa para votar ${words[0]} no PL ${d.number}.`,
        priority: 85,
      });
    }
  }
  const votes = await client.query<{ number: number; title: string; vote: string; status: string }>(
    `SELECT b.number, b.title, v.vote, b.status FROM bill_votes v JOIN bills b ON b.id = v.bill_id
      WHERE v.deputy_citizen_id = $1 ORDER BY v.virtual_time DESC, b.number DESC LIMIT 2`,
    [input.npcId],
  );
  for (const v of votes.rows) {
    out.push({
      topic: 'own_vote',
      text: `Você votou ${VOTE_PT[v.vote] ?? v.vote} no PL ${v.number}, "${briefTitle(v.title, 60)}" (${STATUS_PT[v.status] ?? v.status}).`,
      priority: 50,
    });
  }
  return { facts: out, caucus };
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
  // Decreto recente que mudou a verba das áreas (últimos 7 dias virtuais). O decreto vale a partir da
  // semana seguinte (valid_from_week): o texto diz quando passa a valer, para não contradizer a verba
  // desta semana.
  const decree = await recentDecree(client, input.at);
  if (decree) {
    const when = agoWords(new Date(decree.at), input.at);
    const from = decree.from_week > week ? 'a partir da semana que vem' : 'desde esta semana';
    let text = `Um decreto do governador (${when}) mudou a divisão da verba entre as áreas, ${from}.`;
    if (area && decree.prev && decree.shares[area] !== undefined && decree.prev[area] !== undefined && decree.shares[area] !== decree.prev[area]) {
      text = `Um decreto do governador (${when}) ${decree.shares[area]! > decree.prev[area]! ? 'aumentou' : 'cortou'} a verba da ${AREA_NAME[area] ?? area}, ${from}.`;
    }
    out.push({ topic: 'decree', text, priority: 70 });
  }
  return out;
}

interface DecreeRow {
  shares: Record<string, number>;
  prev: Record<string, number> | null;
  from_week: string;
  at: Date;
}

/**
 * O decreto mais recente (últimos 7 dias). A causa `decree:<uuid>` vira o evento SÓ quando é um uuid
 * bem formado (8-4-4-4-12): nada de cast que falhe (22P02) com uma causa malformada.
 */
async function recentDecree(client: Db, at: Date): Promise<DecreeRow | null> {
  const { rows } = await client.query<DecreeRow>(
    `SELECT f.shares_bps AS shares, f.valid_from_week AS from_week,
            (SELECT p.shares_bps FROM fiscal_params p WHERE p.id < f.id ORDER BY p.id DESC LIMIT 1) AS prev,
            w.virtual_time AS at
       FROM fiscal_params f
       JOIN world_events w ON w.id = CASE WHEN f.caused_by ~ '^decree:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                                          THEN substr(f.caused_by, 8)::uuid END
      WHERE starts_with(f.caused_by, 'decree:') AND w.virtual_time >= $1
      ORDER BY f.id DESC LIMIT 1`,
    [new Date(at.getTime() - 7 * DAY)],
  );
  return rows[0] ?? null;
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
  // As corridas do governador são feitas pela equipe dele: o índice do executor (assignee) acha as
  // tarefas sem varrer a tabela inteira.
  const tasks = await client.query<{ type: string; status: string; place: string | null }>(
    `SELECT type, status, coalesce(params->'destination'->>'label', params->'pickup'->>'label') AS place
       FROM tasks
      WHERE assignee_citizen_id IN (SELECT citizen_id FROM gov_staff WHERE principal_office = 'state.governor' AND valid_to IS NULL)
        AND requester_citizen_id = $1 AND type IN ('PICKUP_PLAYER', 'DRIVE_TO')
        AND (status IN ('pending', 'in_progress') OR (status = 'completed' AND virtual_created_at >= $2))
      ORDER BY (status IN ('pending', 'in_progress')) DESC, virtual_created_at DESC, id LIMIT 2`,
    [gov, new Date(input.at.getTime() - DAY)],
  );
  for (const t of tasks.rows) {
    const where = t.place ? ` (${briefTitle(t.place, 40)})` : '';
    const done = t.status === 'completed';
    const text =
      t.type === 'PICKUP_PLAYER'
        ? done
          ? `Agenda do governador: hoje a equipe já buscou o governador${where}.`
          : `Agenda do governador: a equipe vai buscar o governador${where}.`
        : done
          ? `Agenda do governador: hoje a equipe já levou o governador${where}.`
          : `Agenda do governador: a equipe vai levar o governador${where}.`;
    out.push({ topic: 'agenda', text, priority: done ? 55 : 80 });
  }
  const moving = await client.query(`SELECT 1 FROM motorcades WHERE requester_citizen_id = $1 AND state IN ('forming', 'following') LIMIT 1`, [gov]);
  if ((moving.rowCount ?? 0) > 0) out.push({ topic: 'agenda', text: 'A comitiva do governador está em deslocamento agora.', priority: 82 });
  // Só o que a vítima e quem a protege sabem: o que houve e quando (nunca quem foi).
  const incidents = await client.query<{ crime: string; at: Date }>(
    `SELECT crime, occurred_at_virtual AS at FROM incidents
      WHERE victim_citizen_id = $1 AND occurred_at_virtual >= $2 ORDER BY occurred_at_virtual DESC, id LIMIT 2`,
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
  // bill_events é pequena (poucos eventos por projeto, poucos projetos por semana): sem índice próprio.
  const bills = await client.query<{ number: number; title: string; status: string; at: Date }>(
    `SELECT b.number, b.title, e.status, e.virtual_time AS at
       FROM bill_events e JOIN bills b ON b.id = e.bill_id
      WHERE e.status IN ('passed', 'rejected', 'enacted', 'vetoed') AND e.virtual_time >= $1 AND NOT starts_with(e.caused_by, 'seed:')
      ORDER BY e.virtual_time DESC, e.seq DESC LIMIT 3`,
    [since],
  );
  const out: BriefFact[] = bills.rows.map((r, i) => ({
    topic: 'headline' as const,
    text: `Notícia ${agoWords(new Date(r.at), at)}: o PL ${r.number}, "${briefTitle(r.title, 60)}", ${HEADLINE_PT[r.status] ?? STATUS_PT[r.status] ?? r.status}.`,
    priority: priority - i,
  }));
  const decree = await recentDecree(client, at);
  if (decree) {
    out.push({ topic: 'headline', text: `Notícia ${agoWords(new Date(decree.at), at)}: o governador mudou por decreto a verba das áreas.`, priority: priority - 5 });
  }
  return out;
}

async function ownOpinionFacts(client: Db, input: WorldBriefInput): Promise<BriefFact[]> {
  const approval = await approvalOfCitizen(client, input.npcId, input.at);
  if (approval === null) return [];
  return [{ topic: 'own_opinion', text: ownOpinionWords(opinionOf(approval)), priority: 65 }];
}
