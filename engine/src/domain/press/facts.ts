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

  // Crise fiscal: nota, título e folha atrasada. A quebra em si (gov_fiscal_crisis) não é notícia: ela
  // só nasce do seed (o mundo já começa quebrado, ADR 0016 §2.2).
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

  // Vazamento do diretor político (ADR 0015 §6.1): o POL_LEAK e o segredo contado pelo POL_BETRAY
  // (variant 'secret'), com o texto do ato, que já é a fala pública de quem vazou. A traição de um
  // acordo de voto não entra: o acordo era privado. Quem vazou é titular de mandato (figura pública);
  // sem mandato, o fato fica de fora.
  const leaks = await client.query<{ id: string; at: Date; text: string; first_name: string; last_name: string; sex: 'f' | 'm' | null; office_kind: string | null }>(
    `SELECT a.id::text, a.virtual_time AS at, a.text, c.first_name, c.last_name, c.sex, m.kind AS office_kind
       FROM political_acts a
       JOIN citizens c ON c.id = a.actor_citizen_id
       LEFT JOIN LATERAL (
         SELECT f.kind FROM mandates md JOIN offices f ON f.code = md.office_code
          WHERE md.holder_citizen_id = a.actor_citizen_id AND md.status IN ('active', 'on_leave')
          ORDER BY md.started_virtual DESC NULLS LAST LIMIT 1
       ) m ON true
      WHERE (a.kind = 'POL_LEAK' OR (a.kind = 'POL_BETRAY' AND a.option->'params'->>'variant' = 'secret'))
        AND a.text IS NOT NULL AND a.virtual_time BETWEEN $1 AND $2 AND NOT starts_with(a.caused_by, 'seed:')`,
    [since, until],
  );
  for (const r of leaks.rows) {
    const office = r.office_kind ? OFFICE_LABEL[r.office_kind]?.[r.sex === 'f' ? 1 : 0] : undefined;
    if (!office) continue;
    out.push({
      kind: 'leak',
      ref: r.id,
      at: new Date(r.at),
      region: null,
      text: r.text,
      actorName: `${r.first_name} ${r.last_name}`.trim(),
      actorOffice: office,
      governorFemale: /\ba governadora\b/i.test(r.text),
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
    citizen_kind: 'npc' | 'player';
    office_kind: string | null;
  }>(
    `SELECT a.operation_id::text AS op, a.arrested_at_virtual AS at, o.region,
            coalesce(lc.crime, lc2.crime) AS crime, c.first_name, c.last_name, c.sex, c.kind AS citizen_kind,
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
  // O jogador não tem nome no banco (só o genérico, por privacidade): a matéria diz o cargo, sem nome.
  for (const r of arrests.rows) {
    const figure = r.office_kind !== null;
    const female = r.sex === 'f';
    out.push({
      kind: 'arrest',
      ref: r.op,
      at: new Date(r.at),
      region: regionOk(r.region),
      crime: r.crime,
      publicName: figure && r.citizen_kind === 'npc' ? `${r.first_name} ${r.last_name}`.trim() : null,
      office: figure ? (OFFICE_LABEL[r.office_kind!]?.[female ? 1 : 0] ?? null) : null,
      female,
      governor: r.office_kind === 'governor',
    });
  }

  return out.sort((a, b) => a.at.getTime() - b.at.getTime() || `${a.kind}:${a.ref}`.localeCompare(`${b.kind}:${b.ref}`));
}

/** Semana ISO da pesquisa em que o efeito de uma matéria publicada em `at` entra. */
export const opinionWeekOf = (at: Date): string => weekOf(at).period;
