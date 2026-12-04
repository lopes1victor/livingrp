import type { GovPanelBlock } from '../../bridge/contract.js';
import type { PoolClient } from '../../db.js';
import { tdiv } from './math.js';
import { AREAS, MUNICIPALITIES, POLL_BANDS, type Area, type GovOptions } from './options.js';
import { cohortTaxOf } from './treasury.js';
import {
  bandSizes,
  baseScore,
  baseTermOf,
  latestFiscal,
  partyTerm,
  populationNow,
  seedOpinionSnapshot,
  voteOf,
  type BillEffect,
  type FiscalState,
  type PartyPrefs,
  type VotePosition,
} from './vote.js';

/**
 * Gabinete v2: leituras do painel em forma estruturada (o campo opcional `data` do `gov.panel`).
 * Só leitura (SELECT) e só dado real do mundo: semanas fechadas pelo gov_treasury, bases e alíquotas
 * gravadas em gov_cohort_tax_bases, consumo das coortes, pesquisas gravadas, projetos e votos.
 * Quando o mundo não tem o dado, o campo fica de fora (a NUI mostra "sem dado"); nada é estimado,
 * exceto a previsão de voto, que diz a sua base (só os termos públicos da função S, §4.3).
 */

type Db = Pick<PoolClient, 'query'>;
type Point = { x: string; v: number };

export const AREA_LABEL: Record<Area, string> = {
  security: 'Segurança',
  health: 'Saúde',
  education: 'Educação',
  infrastructure: 'Infraestrutura',
};
export const REGION_LABEL: Record<string, string> = { los_santos: 'Los Santos', sandy_shores: 'Sandy Shores', paleto_bay: 'Paleto Bay' };
export const BAND_LABEL: Record<string, string> = { low: 'Renda baixa', mid: 'Renda média', high: 'Renda alta' };
export const TAX_LABEL: Record<'income' | 'consumption', string> = { income: 'Imposto de renda', consumption: 'Imposto de consumo' };
export const regionLabel = (code: string) => REGION_LABEL[code] ?? code;

/** Texto de uma linha com limite (code points), para caber no contrato. */
export const clip = (s: string, n: number) => {
  const one = s.replace(/[\r\n\t]+/g, ' ').trim();
  const cps = [...one];
  return cps.length <= n ? one : `${cps.slice(0, n - 1).join('')}…`;
};
/** "2027-W02" → "W02" (rótulo curto de eixo). */
export const shortWeek = (w: string) => w.replace(/^\d{4}-/, '');
const ddmm = (d: Date) => `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
/** a × 10000 / b, truncado (0 se b = 0). */
export const bpsOf = (a: number, b: number) => (b === 0 ? 0 : tdiv(BigInt(a) * 10_000n, BigInt(b)));

// --------------------------------------------------------------------------------------------
// Semanas fechadas do tesouro
// --------------------------------------------------------------------------------------------

export interface TaxWeek {
  income: number;
  consumption: number;
  income_base: number;
  consumption_base: number;
  income_capped: boolean;
  consumption_capped: boolean;
  income_bps: number;
  consumption_bps: number;
  people: number;
  workers: number;
  by_region: Record<string, number>;
}

export interface WeekFacts {
  week: string;
  /** Receita das coortes lançada no tesouro (gov:cohort_tax). */
  revenue: number;
  /** Gasto lançado (gov:spend), total e por área. */
  spend: number;
  spend_by_area: Record<Area, number>;
  /** Saldo do tesouro no fim da semana (todos os lançamentos até o instante de fechamento). */
  balance_end: number | null;
  /** Receita por imposto, recalculada das bases gravadas (null sem linha de bases). */
  tax: TaxWeek | null;
  /** Consumo agregado das coortes na semana (cohort_consumption). */
  consumption: number | null;
}

/** As últimas `n` semanas fechadas pelo gov_treasury, da mais antiga para a mais nova. */
export async function weekFacts(client: Db, accountId: string | null, n: number): Promise<WeekFacts[]> {
  const weeks = (
    await client.query<{ week: string; closed_virtual: Date }>('SELECT week, closed_virtual FROM gov_treasury_weeks ORDER BY week DESC LIMIT $1', [n])
  ).rows.reverse();
  if (weeks.length === 0) return [];
  const list = weeks.map((w) => w.week);
  const out = new Map<string, WeekFacts>(
    weeks.map((w) => [
      w.week,
      { week: w.week, revenue: 0, spend: 0, spend_by_area: Object.fromEntries(AREAS.map((a) => [a, 0])) as Record<Area, number>, balance_end: null, tax: null, consumption: null },
    ]),
  );
  if (accountId) {
    const flows = await client.query<{ kind: string; week: string; part: string; amount: string }>(
      `SELECT split_part(t.idempotency_key, ':', 2) AS kind, split_part(t.idempotency_key, ':', 3) AS week,
              split_part(t.idempotency_key, ':', 4) AS part, sum(e.amount_cents) AS amount
         FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
        WHERE e.account_id = $1 AND (starts_with(t.idempotency_key, 'gov:cohort_tax:') OR starts_with(t.idempotency_key, 'gov:spend:'))
          AND split_part(t.idempotency_key, ':', 3) = ANY($2::text[])
        GROUP BY 1, 2, 3`,
      [accountId, list],
    );
    for (const f of flows.rows) {
      const w = out.get(f.week);
      if (!w) continue;
      const amount = Number(f.amount);
      if (f.kind === 'cohort_tax') w.revenue += amount;
      else {
        w.spend -= amount;
        if ((AREAS as readonly string[]).includes(f.part)) w.spend_by_area[f.part as Area] -= amount;
      }
    }
    // Saldo no fim de cada semana numa passada só: o movimento entre um fechamento e o anterior (a
    // primeira semana leva todo o histórico até ela) e, aqui, o total corrente.
    const moves = await client.query<{ week: string; delta: string }>(
      `WITH w AS (SELECT week, closed_virtual, lag(closed_virtual) OVER (ORDER BY closed_virtual, week) AS prev
                   FROM gov_treasury_weeks WHERE week = ANY($2::text[]))
       SELECT w.week, coalesce(sum(m.amount_cents), 0) AS delta
         FROM w LEFT JOIN (SELECT e.amount_cents, t.virtual_time FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
                            WHERE e.account_id = $1) m
                ON m.virtual_time <= w.closed_virtual AND (w.prev IS NULL OR m.virtual_time > w.prev)
        GROUP BY w.week, w.closed_virtual ORDER BY w.closed_virtual, w.week`,
      [accountId, list],
    );
    let running = 0;
    for (const m of moves.rows) {
      running += Number(m.delta);
      out.get(m.week)!.balance_end = running;
    }
  }
  const bases = await client.query<{
    region_code: string;
    week: string;
    consumption_cents: string;
    income_cents: string;
    consumption_tax_bps: number;
    income_tax_bps: number;
    cap_consumption_per_capita_cents: string;
    cap_wage_per_worker_cents: string;
    amount_cents: string;
    people: number;
    workers: number;
  }>(
    `SELECT region_code, week, consumption_cents, income_cents, consumption_tax_bps, income_tax_bps,
            cap_consumption_per_capita_cents, cap_wage_per_worker_cents, amount_cents, people, workers
       FROM gov_cohort_tax_bases WHERE week = ANY($1::text[]) ORDER BY week, region_code`,
    [list],
  );
  for (const b of bases.rows) {
    const w = out.get(b.week)!;
    const tax = cohortTaxOf(
      { consumption: Number(b.consumption_cents), income: Number(b.income_cents), people: b.people, workers: b.workers },
      { consumption_tax_bps: b.consumption_tax_bps, income_tax_bps: b.income_tax_bps },
      { consumptionPerCapita: Number(b.cap_consumption_per_capita_cents), wagePerWorker: Number(b.cap_wage_per_worker_cents) },
    );
    const t = (w.tax ??= {
      income: 0,
      consumption: 0,
      income_base: 0,
      consumption_base: 0,
      income_capped: false,
      consumption_capped: false,
      income_bps: b.income_tax_bps,
      consumption_bps: b.consumption_tax_bps,
      people: 0,
      workers: 0,
      by_region: {},
    });
    t.income += Math.min(tax.part_income, tax.cap_income_cents);
    t.consumption += Math.min(tax.part_consumption, tax.cap_consumption_cents);
    t.income_base += tax.income_cents;
    t.consumption_base += tax.consumption_cents;
    t.income_capped ||= tax.exceeded.includes('income');
    t.consumption_capped ||= tax.exceeded.includes('consumption');
    t.people += b.people;
    t.workers += b.workers;
    t.by_region[b.region_code] = Number(b.amount_cents);
  }
  const cons = await client.query<{ period: string; amount: string }>(
    'SELECT period, sum(amount_cents) AS amount FROM cohort_consumption WHERE period = ANY($1::text[]) GROUP BY period',
    [list],
  );
  for (const c of cons.rows) out.get(c.period)!.consumption = Number(c.amount);
  return [...out.values()];
}

export const trendOf = (weeks: readonly WeekFacts[], f: (w: WeekFacts) => number | null | undefined): Point[] =>
  weeks.flatMap((w) => {
    const v = f(w);
    return v === null || v === undefined ? [] : [{ x: shortWeek(w.week), v }];
  });

// --------------------------------------------------------------------------------------------
// População e emprego (coortes, agora)
// --------------------------------------------------------------------------------------------

export async function labourNow(client: Db): Promise<{ employed: number; unemployed: number; rate_bps: number | null }> {
  const { rows } = await client.query<{ employed: string; unemployed: string }>(
    `SELECT coalesce(sum(size) FILTER (WHERE work_status = 'employed'), 0) AS employed,
            coalesce(sum(size) FILTER (WHERE work_status = 'unemployed'), 0) AS unemployed
       FROM population_cohorts`,
  );
  const employed = Number(rows[0]?.employed ?? 0);
  const unemployed = Number(rows[0]?.unemployed ?? 0);
  return { employed, unemployed, rate_bps: employed + unemployed > 0 ? bpsOf(unemployed, employed + unemployed) : null };
}

// --------------------------------------------------------------------------------------------
// Pesquisas (opinion_snapshots), com histórico
// --------------------------------------------------------------------------------------------

export interface PollHistory {
  weeks: string[];
  /** semana → geral / por região / por faixa (ponderados pelas coortes atuais de cada célula). */
  overall: Record<string, number>;
  region: Record<string, Record<string, number>>;
  band: Record<string, Record<string, number>>;
  /** Última semana: região → faixa → aprovação. */
  cells: Record<string, Record<string, number>>;
  /** Última semana: termos da pesquisa (milésimos de ponto), ponderados. */
  drivers: Record<string, number>;
}

function wavg(items: { v: number; w: number }[]): number | null {
  if (items.length === 0) return null;
  const tw = items.reduce((s, i) => s + i.w, 0);
  if (tw <= 0) return tdiv(items.reduce((s, i) => s + i.v, 0), items.length);
  return tdiv(
    items.reduce((s, i) => s + BigInt(i.v) * BigInt(i.w), 0n),
    BigInt(tw),
  );
}

export async function pollHistory(client: Db, n: number): Promise<PollHistory> {
  const weeks = (await client.query<{ week: string }>('SELECT DISTINCT week FROM opinion_snapshots ORDER BY week DESC LIMIT $1', [n])).rows
    .map((r) => r.week)
    .reverse();
  const out: PollHistory = { weeks, overall: {}, region: {}, band: {}, cells: {}, drivers: {} };
  if (weeks.length === 0) return out;
  const sizes = new Map(
    (
      await client.query<{ region_code: string; income_band: string; n: string }>(
        'SELECT region_code, income_band, sum(size) AS n FROM population_cohorts GROUP BY 1, 2',
      )
    ).rows.map((r) => [`${r.region_code}:${r.income_band}`, Number(r.n)]),
  );
  const { rows } = await client.query<{ week: string; region_code: string; income_band: string; approval: number; inputs: Record<string, unknown> }>(
    'SELECT week, region_code, income_band, approval, inputs FROM opinion_snapshots WHERE week = ANY($1::text[]) ORDER BY week, region_code, income_band',
    [weeks],
  );
  const last = weeks[weeks.length - 1]!;
  const group = <K extends string>(key: (r: (typeof rows)[number]) => K) => {
    const m = new Map<K, { v: number; w: number }[]>();
    for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), { v: r.approval, w: sizes.get(`${r.region_code}:${r.income_band}`) ?? 0 }]);
    return m;
  };
  for (const [w, items] of group((r) => r.week)) out.overall[w] = wavg(items)!;
  for (const [k, items] of group((r) => `${r.week}|${r.region_code}`)) {
    const [w, region] = k.split('|') as [string, string];
    (out.region[region] ??= {})[w] = wavg(items)!;
  }
  for (const [k, items] of group((r) => `${r.week}|${r.income_band}`)) {
    const [w, band] = k.split('|') as [string, string];
    (out.band[band] ??= {})[w] = wavg(items)!;
  }
  const drivers = new Map<string, { v: number; w: number }[]>();
  for (const r of rows.filter((x) => x.week === last)) {
    (out.cells[r.region_code] ??= {})[r.income_band] = r.approval;
    const w = sizes.get(`${r.region_code}:${r.income_band}`) ?? 0;
    const inp = r.inputs ?? {};
    const push = (k: string, v: unknown) => {
      if (typeof v === 'number' && Number.isInteger(v)) drivers.set(k, [...(drivers.get(k) ?? []), { v, w }]);
    };
    if (typeof inp.base === 'number') push('base', inp.base * 1000);
    const parts = inp.fiscal_parts;
    if (parts && typeof parts === 'object') for (const [k, v] of Object.entries(parts as Record<string, unknown>)) push(k, v);
    if (typeof inp.public_facts === 'number') push('public_facts', inp.public_facts * 1000);
  }
  for (const [k, items] of drivers) out.drivers[k] = wavg(items)!;
  return out;
}

const DRIVER_LABEL: Record<string, string> = {
  base: 'Base eleitoral',
  income: 'Imposto de renda',
  consumption: 'Imposto de consumo',
  security: 'Gasto em Segurança',
  health: 'Gasto em Saúde',
  education: 'Gasto em Educação',
  infrastructure: 'Gasto em Infraestrutura',
  public_facts: 'Fatos públicos',
};

export function approvalBlock(p: PollHistory, title: string): GovPanelBlock {
  const last = p.weeks[p.weeks.length - 1];
  const series = (m: Record<string, number> | undefined): Point[] => p.weeks.flatMap((w) => (m?.[w] === undefined ? [] : [{ x: shortWeek(w), v: m[w]! }]));
  const regions = MUNICIPALITIES.filter((r) => last && p.region[r]?.[last] !== undefined).map((r) => ({
    key: r,
    label: regionLabel(r),
    v: p.region[r]![last!]!,
    trend: series(p.region[r]),
  }));
  const groups = POLL_BANDS.filter((b) => last && p.band[b]?.[last] !== undefined).map((b) => ({ key: b, label: BAND_LABEL[b]!, v: p.band[b]![last!]!, trend: series(p.band[b]) }));
  const cells = Object.entries(p.cells).flatMap(([region, bands]) => Object.entries(bands).map(([group, v]) => ({ region, group, v })));
  const drivers = Object.entries(DRIVER_LABEL).flatMap(([k, label]) => (p.drivers[k] === undefined ? [] : [{ key: k, label, v: p.drivers[k]! }]));
  return {
    kind: 'approval',
    title,
    ...(last ? { week: last, overall: p.overall[last]!, trend: series(p.overall) } : {}),
    regions,
    groups,
    ...(cells.length ? { cells: cells.slice(0, 40) } : {}),
    ...(drivers.length ? { drivers } : {}),
    note:
      p.weeks.length <= 1
        ? 'Só há a pesquisa de abertura do mandato: a pesquisa semanal ainda não roda no mundo.'
        : `${p.weeks.length} pesquisas; peso de cada célula = tamanho atual das coortes.`,
  };
}

// --------------------------------------------------------------------------------------------
// Partidos, autores e previsão de voto
// --------------------------------------------------------------------------------------------

export interface PartyRow extends PartyPrefs {
  name: string;
  seats: number;
}

export async function partiesWithSeats(client: Db): Promise<PartyRow[]> {
  const { rows } = await client.query<PartyRow>(
    `SELECT p.code, p.name, p.tax_pref, p.spend_pref, p.preferred_areas,
            (SELECT count(*)::int FROM mandates m WHERE m.party_code = p.code AND m.status = 'active' AND m.office_code LIKE 'state.deputy.%') AS seats
       FROM parties p ORDER BY p.position`,
  );
  return rows;
}

const fullName = `btrim(c.first_name || ' ' || c.last_name)`;

export interface Author {
  name: string;
  role: string;
  party?: string;
  party_key?: string;
}

/** Quem propôs: `party:<code>` (bancada), `mandate:<id>` (titular do cargo) ou `citizen:<id>`. */
export async function authorOf(client: Db, ref: string, parties: readonly PartyRow[]): Promise<Author> {
  const party = (code: string | null | undefined) => {
    const p = code ? parties.find((x) => x.code === code) : undefined;
    return p ? { party: p.name, party_key: p.code } : {};
  };
  const [kind, id] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
  if (kind === 'party') {
    const p = parties.find((x) => x.code === id);
    return { name: p ? `Bancada ${p.name}` : `Bancada ${id}`, role: 'Bancada na assembleia', ...party(id) };
  }
  if (kind === 'mandate' && /^[0-9a-f-]{36}$/i.test(id)) {
    const { rows } = await client.query<{ title: string; kind: string; region_code: string | null; party_code: string | null; name: string | null }>(
      `SELECT o.title, o.kind, o.region_code, m.party_code, ${fullName} AS name
         FROM mandates m JOIN offices o ON o.code = m.office_code LEFT JOIN citizens c ON c.id = m.holder_citizen_id WHERE m.id = $1`,
      [id],
    );
    const r = rows[0];
    if (r) {
      const role = r.kind === 'deputy' && r.region_code ? `${r.title} (${regionLabel(r.region_code)})` : r.title;
      return { name: clip(r.name || r.title, 80), role: clip(role, 60), ...party(r.party_code) };
    }
  }
  if (kind === 'citizen' && /^[0-9a-f-]{36}$/i.test(id)) {
    const { rows } = await client.query<{ name: string; party_code: string | null }>(
      `SELECT ${fullName} AS name, (SELECT a.party_code FROM party_affiliations a WHERE a.citizen_id = c.id AND a.valid_to IS NULL) AS party_code
         FROM citizens c WHERE c.id = $1`,
      [id],
    );
    if (rows[0]) return { name: clip(rows[0].name, 80), role: 'Cidadão', ...party(rows[0].party_code) };
  }
  return { name: 'Autor desconhecido', role: 'Sem registro' };
}

export interface Forecast {
  basis: string;
  parties: { key: string; name: string; seats: number; line: 'favor' | 'contra' | 'neutra'; yes: number; no: number; abstain: number }[];
  /** Previsão por deputado (nome público, partido, voto previsto). */
  deputies: { name: string; party?: string; party_key?: string; vote: VotePosition }[];
  yes: number;
  no: number;
  abstain: number;
}

/**
 * Orientação de cada bancada (sinal do termo de partido P): pública para todos (ADR 0011 §5.2), ao
 * contrário da previsão de voto, que só vai ao governador.
 */
export function partyLinesOf(effects: readonly BillEffect[], parties: readonly PartyRow[], base: FiscalState): { key: string; name: string; seats: number; line: 'favor' | 'contra' | 'neutra' }[] {
  return parties.map((p) => {
    const P = partyTerm(effects, base, p);
    return { key: p.code, name: p.name, seats: p.seats, line: P > 0 ? 'favor' : P < 0 ? 'contra' : 'neutra' };
  });
}

export const FORECAST_BASIS = 'Só termos públicos: orientação do partido e efeito na base do deputado. Acordos e relação mudam votos.';

/**
 * Previsão de voto só com os termos PÚBLICOS da função S (§4.3): a orientação do partido (P) e a
 * base eleitoral do deputado (O). R (reputação), A (acordos) e ε ficam de fora: são privados.
 */
export async function forecastOf(client: Db, effects: readonly BillEffect[], parties: readonly PartyRow[], o: GovOptions, ref?: FiscalState): Promise<Forecast | null> {
  const base = ref ?? (await latestFiscal(client).catch(() => null));
  if (!base) return null;
  const deputies = await client.query<{ party_code: string | null; region_code: string; name: string | null }>(
    `SELECT m.party_code, o.region_code, ${fullName} AS name FROM mandates m JOIN offices o ON o.code = m.office_code
       LEFT JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.status = 'active' AND o.kind = 'deputy' ORDER BY m.office_code`,
  );
  // População e referência do seed são as mesmas para toda região: lidas uma vez.
  const O = new Map<string, number>();
  try {
    const pop = await populationNow(client);
    const snap = await seedOpinionSnapshot(client);
    for (const r of new Set(deputies.rows.map((d) => d.region_code))) O.set(r, baseTermOf(await bandSizes(client, [r]), base, effects, pop, snap).O);
  } catch {
    return null;
  }
  const out: Forecast = {
    basis: FORECAST_BASIS,
    parties: parties.map((p) => {
      const P = partyTerm(effects, base, p);
      return { key: p.code, name: p.name, seats: p.seats, line: P > 0 ? 'favor' : P < 0 ? 'contra' : 'neutra', yes: 0, no: 0, abstain: 0 };
    }),
    deputies: [],
    yes: 0,
    no: 0,
    abstain: 0,
  };
  for (const d of deputies.rows) {
    const p = parties.find((x) => x.code === d.party_code);
    const P = p ? partyTerm(effects, base, p) : 0;
    const vote: VotePosition = voteOf(baseScore({ P, R: 0, g: 0, O: O.get(d.region_code) ?? 0 }, o.voteWeights), o.voteWeights.theta);
    const row = out.parties.find((x) => x.key === d.party_code);
    if (row) row[vote] += 1;
    out[vote] += 1;
    out.deputies.push({ name: clip(d.name || 'Deputado', 80), ...(p ? { party: clip(p.name, 40), party_key: p.code } : {}), vote });
  }
  return out;
}

// --------------------------------------------------------------------------------------------
// Acontecimentos (projetos, decretos, nomeações)
// --------------------------------------------------------------------------------------------

export const BILL_EVENT_TEXT: Record<string, [string, 'ok' | 'bad' | 'info']> = {
  voting: ['entrou em votação', 'info'],
  passed: ['aprovado pela assembleia', 'ok'],
  rejected: ['rejeitado pela assembleia', 'bad'],
  enacted: ['sancionado: vira lei', 'ok'],
  vetoed: ['vetado', 'bad'],
};

export async function feedItems(client: Db, n: number): Promise<{ date: string; text: string; tone: 'ok' | 'bad' | 'info' }[]> {
  const items: { t: number; date: string; text: string; tone: 'ok' | 'bad' | 'info' }[] = [];
  const bills = await client.query<{ t: Date; number: number; title: string; status: string }>(
    `SELECT e.virtual_time AS t, b.number, b.title, e.status FROM bill_events e JOIN bills b ON b.id = e.bill_id
      ORDER BY e.virtual_time DESC, e.seq DESC LIMIT $1`,
    [n],
  );
  for (const b of bills.rows) {
    const [what, tone] = BILL_EVENT_TEXT[b.status] ?? [b.status, 'info' as const];
    const t = new Date(b.t);
    items.push({ t: t.getTime(), date: ddmm(t), text: clip(`Projeto ${b.number} (${b.title}) ${what}`, 120), tone });
  }
  const decrees = await client.query<{ t: Date }>(
    `SELECT created_virtual AS t FROM gov_actions WHERE action = 'budget.decree' AND result = 'ok' ORDER BY created_virtual DESC LIMIT $1`,
    [n],
  );
  for (const d of decrees.rows) {
    const t = new Date(d.t);
    items.push({ t: t.getTime(), date: ddmm(t), text: 'Decreto do governador: remanejamento do gasto por área', tone: 'info' });
  }
  const offices = await client.query<{ t: Date; kind: string; title: string; name: string | null }>(
    `SELECT e.virtual_time AS t, e.kind, o.title, ${fullName} AS name
       FROM mandate_events e JOIN mandates m ON m.id = e.mandate_id JOIN offices o ON o.code = m.office_code LEFT JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE o.kind = 'secretary' AND e.kind IN ('opened', 'ended') AND NOT starts_with(e.caused_by, 'seed:')
      ORDER BY e.virtual_time DESC, e.seq DESC LIMIT $1`,
    [n],
  );
  for (const m of offices.rows) {
    const t = new Date(m.t);
    const who = m.name ?? 'titular';
    items.push({
      t: t.getTime(),
      date: ddmm(t),
      text: clip(m.kind === 'opened' ? `${who} nomeado: ${m.title}` : `${who} deixa o cargo: ${m.title}`, 120),
      tone: m.kind === 'opened' ? 'ok' : 'bad',
    });
  }
  return items
    .sort((a, b) => b.t - a.t)
    .slice(0, n)
    .map(({ date, text, tone }) => ({ date, text, tone }));
}

// --------------------------------------------------------------------------------------------
// Pessoas
// --------------------------------------------------------------------------------------------

export interface PanelOfficeHolder {
  office_code: string;
  kind: string;
  title: string;
  region_code: string | null;
  party_code: string | null;
  role: string | null;
  name: string | null;
  phone: string | null;
}

export async function officeHolders(client: Db): Promise<PanelOfficeHolder[]> {
  const { rows } = await client.query<PanelOfficeHolder>(
    `SELECT m.office_code, o.kind, o.title, o.region_code, m.party_code, m.role, ${fullName} AS name, c.phone_number AS phone
       FROM mandates m JOIN offices o ON o.code = m.office_code LEFT JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.status = 'active'
      ORDER BY o.kind, o.region_code NULLS FIRST, m.office_code`,
  );
  return rows;
}

