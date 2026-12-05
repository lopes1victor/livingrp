/**
 * Imprensa (ADR 0016 §2.2): os fatos noticiáveis, lidos de linhas que já existem. Cada fato traz o
 * id da linha (ref) e só campos públicos. Linhas do seed (`caused_by` começando com `seed:`) não são
 * notícia. Ocorrência sem caso não existe aqui: a autoria é a verdade privada do motor (ADR 0009 §3)
 * e não há rastro público.
 */
import type { PoolClient } from '../../db.js';
import { weekOf } from '../economy/weeks.js';
import { freezesSince } from '../government/freeze.js';
import { AREAS, type Area } from '../government/options.js';
import type { NewsFact } from './templates.js';

type Db = Pick<PoolClient, 'query'>;

/** Folha atrasada vira notícia com 8 dias de atraso (o mesmo limiar da penalidade da crise). */
export const PAYROLL_NEWS_DAYS = 8;
const DAY_MS = 86_400_000;

export interface FactDeps {
  /** Região de um ponto do mapa (a mesma do resto do motor). */
  regionOf: (p: { x: number; y: number }) => string;
}

/** Cargo por extenso (masculino, feminino), em minúsculas: "o governador Fulano". */
const OFFICE_LABEL: Record<string, [string, string]> = {
  governor: ['governador', 'governadora'],
  vice_governor: ['vice-governador', 'vice-governadora'],
  secretary: ['secretário de estado', 'secretária de estado'],
  deputy: ['deputado estadual', 'deputada estadual'],
  mayor: ['prefeito', 'prefeita'],
};

const isArea = (a: string): a is Area => (AREAS as readonly string[]).includes(a);

/** Fatos com hora virtual em [since, until], do mais antigo ao mais novo (empate: pela chave). */
export async function newsFacts(client: Db, since: Date, until: Date, deps: FactDeps): Promise<NewsFact[]> {
  const out: NewsFact[] = [];
  const regions = new Set((await client.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code));
  const regionOk = (r: string | null | undefined): string | null => (r && regions.has(r) ? r : null);

  // Projetos: votação, sanção e veto são públicos.
  const bills = await client.query<{ bill_id: string; status: 'passed' | 'rejected' | 'enacted' | 'vetoed'; at: Date; number: number; title: string }>(
    `SELECT e.bill_id::text, e.status, e.virtual_time AS at, b.number, b.title
       FROM bill_events e JOIN bills b ON b.id = e.bill_id
      WHERE e.status IN ('passed', 'rejected', 'enacted', 'vetoed') AND e.virtual_time BETWEEN $1 AND $2
        AND NOT starts_with(e.caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of bills.rows) {
    out.push({ kind: 'bill', ref: `${r.bill_id}:${r.status}`, at: new Date(r.at), region: null, status: r.status, number: r.number, title: r.title });
  }

  // Decreto orçamentário: a hora é a do evento do decreto.
  const decrees = await client.query<{ event_id: string; at: Date; week: string }>(
    `SELECT w.id::text AS event_id, w.virtual_time AS at, f.valid_from_week AS week
       FROM fiscal_params f
       JOIN world_events w
         ON w.id = CASE WHEN f.caused_by ~ '^decree:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                        THEN substr(f.caused_by, 8)::uuid END
      WHERE starts_with(f.caused_by, 'decree:') AND w.virtual_time BETWEEN $1 AND $2`,
    [since, until],
  );
  for (const r of decrees.rows) out.push({ kind: 'decree', ref: r.event_id, at: new Date(r.at), region: null, week: r.week });

  // Contingenciamento: só o decreto que muda alguma área.
  for (const f of await freezesSince(client, since)) {
    const at = new Date(f.created_virtual);
    if (at > until) continue;
    const up = AREAS.filter((a) => f.frozen_bps[a] > f.previous[a]).map((a) => ({ area: a, bps: f.frozen_bps[a] }));
    const down = AREAS.filter((a) => f.frozen_bps[a] < f.previous[a]).map((a) => ({ area: a, from: f.previous[a], to: f.frozen_bps[a] }));
    if (up.length === 0 && down.length === 0) continue;
    out.push({ kind: 'freeze', ref: f.event_id, at, region: null, week: f.valid_from_week, up, down });
  }

  // Crise fiscal: quebra, nota, título e folha atrasada.
  const broke = await client.query<{ first_week: string; at: Date }>(
    `SELECT first_week, virtual_time AS at FROM gov_fiscal_crisis WHERE virtual_time BETWEEN $1 AND $2 AND NOT starts_with(caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of broke.rows) out.push({ kind: 'crisis', sub: 'broke', ref: 'broke', at: new Date(r.at), region: null, firstWeek: r.first_week });

  const ratings = await client.query<{ review_no: number; grade: string; outlook: string; at: Date; prev: string | null }>(
    `SELECT r.review_no, r.grade, r.outlook, r.virtual_time AS at,
            (SELECT p.grade FROM gov_credit_ratings p WHERE p.review_no < r.review_no ORDER BY p.review_no DESC LIMIT 1) AS prev
       FROM gov_credit_ratings r
      WHERE r.virtual_time BETWEEN $1 AND $2 AND NOT starts_with(r.caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of ratings.rows) {
    out.push({ kind: 'crisis', sub: 'rating', ref: `rating.${r.review_no}`, at: new Date(r.at), region: null, grade: r.grade, outlook: r.outlook, prev: r.prev });
  }

  const bonds = await client.query<{ series: string; principal: string; rate: number; grade: string; at: Date }>(
    `SELECT series, principal_cents::text AS principal, rate_bps_week AS rate, grade, issued_virtual AS at
       FROM gov_bonds WHERE issued_virtual BETWEEN $1 AND $2 AND NOT starts_with(caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of bonds.rows) {
    out.push({ kind: 'crisis', sub: 'bond', ref: `bond.${r.series}`, at: new Date(r.at), region: null, principalCents: Number(r.principal), rateBpsWeek: r.rate, grade: r.grade });
  }

  // Folha: pública quando passa de PAYROLL_NEWS_DAYS de atraso e ainda está aberta nesse momento.
  const payroll = await client.query<{ area: string; week: string; amount: string; due: Date }>(
    `SELECT area, week, amount_cents::text AS amount, due_virtual AS due
       FROM gov_payables
      WHERE kind = 'payroll' AND NOT starts_with(caused_by, 'seed:')
        AND due_virtual + make_interval(days => $3) BETWEEN $1 AND $2
        AND (paid_virtual IS NULL OR paid_virtual > due_virtual + make_interval(days => $3))`,
    [since, until, PAYROLL_NEWS_DAYS],
  );
  for (const r of payroll.rows) {
    if (!isArea(r.area)) continue;
    out.push({
      kind: 'crisis',
      sub: 'payroll',
      ref: `payroll.${r.area}.${r.week}`,
      at: new Date(new Date(r.due).getTime() + PAYROLL_NEWS_DAYS * DAY_MS),
      region: null,
      area: r.area,
      week: r.week,
      amountCents: Number(r.amount),
      days: PAYROLL_NEWS_DAYS,
    });
  }

  // Caso aberto: o crime e a região, nunca o suspeito.
  const cases = await client.query<{ id: string; crime: string; at: Date; x: number; y: number }>(
    `SELECT c.id::text, c.crime, c.opened_at_virtual AS at, i.x, i.y
       FROM legal_cases c JOIN incidents i ON i.id = c.incident_id
      WHERE c.opened_at_virtual BETWEEN $1 AND $2 AND NOT starts_with(c.caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of cases.rows) {
    out.push({ kind: 'case', ref: r.id, at: new Date(r.at), region: regionOk(deps.regionOf({ x: r.x, y: r.y })), crime: r.crime });
  }

  // Prisão: nome e cargo só de titular de mandato ativo (figura pública).
  const arrests = await client.query<{
    op: string;
    at: Date;
    region: string | null;
    crime: string | null;
    first_name: string;
    last_name: string;
    sex: 'f' | 'm' | null;
    office_kind: string | null;
  }>(
    `SELECT a.operation_id::text AS op, a.arrested_at_virtual AS at, o.region,
            coalesce(lc.crime, lc2.crime) AS crime, c.first_name, c.last_name, c.sex,
            m.kind AS office_kind
       FROM custody_arrests a
       JOIN police_operations o ON o.id = a.operation_id
       JOIN citizens c ON c.id = a.citizen_id
       LEFT JOIN legal_cases lc ON lc.id = o.case_id
       LEFT JOIN custody cu ON cu.id = a.custody_id
       LEFT JOIN legal_cases lc2 ON lc2.id = cu.legal_case_id
       LEFT JOIN LATERAL (
         SELECT f.kind FROM mandates md JOIN offices f ON f.code = md.office_code
          WHERE md.holder_citizen_id = a.citizen_id AND md.status IN ('active', 'on_leave')
          ORDER BY (f.kind = 'governor') DESC, md.started_virtual DESC NULLS LAST LIMIT 1
       ) m ON true
      WHERE a.arrested_at_virtual BETWEEN $1 AND $2 AND NOT starts_with(a.caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of arrests.rows) {
    const figure = r.office_kind !== null;
    const female = r.sex === 'f';
    out.push({
      kind: 'arrest',
      ref: r.op,
      at: new Date(r.at),
      region: regionOk(r.region),
      crime: r.crime,
      publicName: figure ? `${r.first_name} ${r.last_name}`.trim() : null,
      office: figure ? (OFFICE_LABEL[r.office_kind!]?.[female ? 1 : 0] ?? null) : null,
      female,
      governor: r.office_kind === 'governor',
    });
  }

  return out.sort((a, b) => a.at.getTime() - b.at.getTime() || `${a.kind}:${a.ref}`.localeCompare(`${b.kind}:${b.ref}`));
}

/** Semana ISO da pesquisa em que o efeito de uma matéria publicada em `at` entra. */
export const opinionWeekOf = (at: Date): string => weekOf(at).period;
