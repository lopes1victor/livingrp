import type { PoolClient } from '../../db.js';
import {
  ensureCitizenAccount,
  ensureOwnerAccount,
  getBalance,
  issueFromWorld,
  postTransaction,
  sinkToWorld,
} from '../ledger/index.js';
import { writeMemory } from '../memory/repository.js';
import { currentCellOf } from '../population/cells.js';
import { DEFAULT_ECONOMY_PRICES, configVersion, minIncomeFor, type EconomyPrices } from './prices.js';
import { nextWeek, weekByPeriod, weekInstant, weekOf, type Week } from './weeks.js';

/**
 * Fechamento semanal de um domicílio (ADR 0008 §3–§7). Uma transação por (domicílio, semana),
 * nesta ordem: repasse pessoal → domicílio, atrasos e salários abstratos (teto), dote por pessoa,
 * dívidas e despesas, eventos, marcador da semana (economy_household_weeks, em sequência).
 *
 * Determinismo (§5.2): tudo que a semana W usa vem do HISTÓRICO até o fim de W, não do estado
 * atual — membros contados (livro demográfico: Σ movimentos com virtual_time < fim de W),
 * região (a do livro), ocupações vigentes em W (valid_from/valid_to), km com chegada em W, saldo
 * pessoal com transações até o fim de W. Todas as transações da semana têm virtual_time = último
 * ms de W e causa `tick:econ:<semana>`. Assim, fechar W em tempo real ou na recuperação (em
 * qualquer ordem de jobs) grava o mesmo.
 * O congelamento (extinto × rebaixado × vazio) também vem do histórico (última saída de cada
 * membro no livro demográfico), não do status atual.
 * Filiação, pelo histórico nas duas pontas: entrada em hora virtual (joined_virtual_at, 0032) e
 * saída em hora virtual (left_virtual_at, 0030: óbito e migração interna). Pertence a W quem entrou
 * antes do fim de W e não saiu antes do início de W (memberOf). O morto pertence às semanas em que
 * viveu; quem sai na migração interna pertence ao domicílio antigo até a semana da saída, e a
 * unidade nova dele começa na semana seguinte (dueWeek). Vínculo antigo sem hora virtual: entrada
 * desconhecida = desde sempre; saída desconhecida = não pertence mais a nenhuma semana não fechada.
 * Limites conhecidos (estado atual, não histórico): a casa (households.place_id); a proteção do recorte
 * (demotion_locked_reason); o "ocupado" que adia o despejo (inerente: é o estado do jogo agora); e
 * o disponível do repasse e das despesas é limitado pelas reservas atuais.
 *
 * Ordem de travas (§5.3): cidadãos do domicílio (id) → domicílio → contas (pessoais em ordem de
 * id; a do domicílio pelo ledger) → casa (só no despejo) → relógio no COMMIT.
 */

export interface EconomyOptions {
  prices: EconomyPrices;
  wageCapPerWorkerWeek: number;
  netIssueBand: [number, number];
  endowmentWeeks: number;
  evictionWeeks: number;
  hardshipWeeks: number;
  routeFactor: number;
  maxWeeksPerRun: number;
  protectSlice: boolean;
  /**
   * Leis da Leva 1 (ADR 0014, L1-08): os valores vigentes na semana fechada que trocam opções desta
   * (hoje, o prazo de despejo). Fica fora do `optionsVersion`: o que entra é o valor lido, já trocado.
   */
  policyAt?: (client: PoolClient, week: Week) => Promise<Partial<Pick<EconomyOptions, 'evictionWeeks'>>>;
  /** Só para testes: falha injetada depois de um pagamento de dívida (antes do COMMIT). */
  hooks?: { afterDebtPayment?: (debtId: string) => Promise<void> };
}

export const DEFAULT_ECONOMY_OPTIONS: EconomyOptions = {
  prices: DEFAULT_ECONOMY_PRICES,
  wageCapPerWorkerWeek: 250_000,
  netIssueBand: [-10_000, 20_000],
  endowmentWeeks: 4,
  evictionWeeks: 4,
  hardshipWeeks: 6,
  routeFactor: 1.3,
  maxWeeksPerRun: 8,
  protectSlice: true,
};

export function economyOptions(over: Partial<EconomyOptions> = {}): EconomyOptions {
  return { ...DEFAULT_ECONOMY_OPTIONS, ...over };
}

/** Versão da configuração gravada no marcador (o que muda o resultado de uma semana). */
export function optionsVersion(o: EconomyOptions): string {
  const { hooks: _h, maxWeeksPerRun: _m, policyAt: _p, ...rest } = o;
  return configVersion(rest);
}

/** Unidade econômica: domicílio ou "domicílio de um" (cidadão sem domicílio aberto). */
export interface EconomyUnit {
  key: string;
  kind: 'household' | 'solo';
}

interface Member {
  id: string;
  birth_date: string | null;
  status: string;
  population_tier: string | null;
  demotion_locked_reason: string | null;
  /** Vínculo aberto (left_at nulo). */
  open: boolean;
  /** Entrada em hora virtual (0032); null = desconhecida (vínculo antigo fora do livro): desde sempre. */
  joined_vt: Date | null;
  /** Saída em hora virtual (0030), se o vínculo foi fechado; null num vínculo fechado = hora desconhecida. */
  left_vt: Date | null;
  /** Motivo da saída (0024): 'death' ou null. */
  left_reason: string | null;
}

export interface WeekSummary {
  version: string;
  members: number;
  region: string | null;
  income: {
    transfers: number;
    wages: number;
    arrears_paid: number;
    arrears_new: number;
    endowment: number;
    /** Renda mínima paga na semana (F4-01, econ:wage:floor:); ausente nos marcadores antigos. */
    min_income?: number;
    /** Unidade solo: créditos de fora da economia abstrata contados na semana (cumulativo; salary:, money_request:, bridge). */
    external?: number;
  };
  due: Record<string, number>;
  paid: Record<string, number>;
  debts_paid: number;
  debts_new: number;
  eviction: 'none' | 'done' | 'deferred' | 'protected';
  hardship_streak: number;
  hardship: boolean;
  protected: boolean;
  frozen?: 'demoted' | 'extinct' | 'empty';
}

const CATEGORIES = ['food', 'rent', 'transport', 'fuel'] as const;
type Category = (typeof CATEGORIES)[number];
const PERIOD_MS: Record<string, number> = { hourly: 3_600_000, daily: 86_400_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000 };
const floor100 = (v: number) => Math.floor(v / 100) * 100;
const round100 = (v: number) => Math.round(v / 100) * 100;
const causeOf = (w: Week) => `tick:econ:${w.period}`;
/** Dote só para adultos (§3.4): quem faz 18 anos recebe ao virar adulto. */
const ENDOWMENT_MIN_AGE = 18;

function ageAt(birth: string | null, t: Date): number {
  if (!birth) return 40;
  const b = new Date(`${birth}T00:00:00.000Z`);
  let age = t.getUTCFullYear() - b.getUTCFullYear();
  const m = t.getUTCMonth() - b.getUTCMonth();
  if (m < 0 || (m === 0 && t.getUTCDate() < b.getUTCDate())) age--;
  return age;
}

function foodFor(age: number, p: EconomyPrices): number {
  if (age < 5) return p.food.child04;
  if (age < 15) return p.food.child514;
  if (age >= 65) return p.food.elder;
  return p.food.adult;
}

function rentFor(region: string, size: number, p: EconomyPrices): number {
  const row = p.rent[region] ?? p.rent.los_santos!;
  return row[size <= 1 ? 0 : size === 2 ? 1 : size <= 4 ? 2 : 3];
}

/**
 * Vínculos de household_members `m` que ainda pertencem a alguma semana a partir da semana que começa
 * em $2 (NULL = desde sempre): abertos, ou fechados com a saída em hora virtual (0030) que ainda
 * alcança essa semana. A saída por morte alcança a semana da morte (o morto pertence às semanas em
 * que viveu); a saída em vida (migração interna, troca de domicílio) só alcança as semanas que
 * terminaram antes dela: a semana da saída já é da unidade nova (sem contar a pessoa duas vezes).
 * Vínculo fechado sem hora virtual (saída antiga fora do livro) não pertence a mais nenhuma semana;
 * o fechado por MORTE sem hora virtual (morto sem evento `death` no livro, #72) ainda é listado enquanto
 * a unidade não tem semana fechada: não pertence a nenhuma semana (memberOf), e a unidade congela
 * pelo caminho dos mortos.
 * A entrada (0032) é conferida por semana em memberOf. Mesma regra de memberOf.
 */
export const MEMBER_SINCE_SQL = `(m.left_at IS NULL
  OR (m.left_reason = 'death' AND m.left_virtual_at IS NULL AND $2::timestamptz IS NULL)
  OR (m.left_virtual_at IS NOT NULL AND ($2::timestamptz IS NULL
  OR m.left_virtual_at >= $2::timestamptz + CASE WHEN m.left_reason = 'death' THEN interval '0' ELSE interval '7 days' END)))`;

/** Início da próxima semana da unidade (a seguinte à última fechada), ou null sem semana fechada. */
async function nextWeekStart(client: Pick<PoolClient, 'query'>, unit: EconomyUnit): Promise<Date | null> {
  const last = (
    await client.query<{ period: string }>(`SELECT period FROM economy_household_weeks WHERE household_id = $1 ORDER BY seq DESC LIMIT 1`, [unit.key])
  ).rows[0];
  return last ? nextWeek(weekByPeriod(last.period)).start : null;
}

/**
 * Membros candidatos às próximas semanas (travados em ordem de id, inclusive mortos): vínculos
 * abertos e os fechados por morte a partir do início da próxima semana da unidade. O chamador
 * filtra depois pela semana devida (memberOf).
 */
async function lockMembers(client: PoolClient, unit: EconomyUnit): Promise<Member[]> {
  if (unit.kind === 'solo') {
    return (
      await client.query<Member>(
        `SELECT id, birth_date::text AS birth_date, status, population_tier, demotion_locked_reason, true AS open, NULL::timestamptz AS joined_vt, NULL::timestamptz AS left_vt, NULL::text AS left_reason
           FROM citizens WHERE id = $1 AND kind = 'npc' FOR UPDATE`,
        [unit.key],
      )
    ).rows;
  }
  const since = await nextWeekStart(client, unit);
  // FOR UPDATE não aceita DISTINCT: um cidadão com mais de um vínculo no domicílio (saiu e voltou)
  // vem em mais de uma linha; fica a do vínculo aberto, se houver.
  const rows = (
    await client.query<Member>(
      `SELECT c.id, c.birth_date::text AS birth_date, c.status, c.population_tier, c.demotion_locked_reason,
              (m.left_at IS NULL) AS open, m.joined_virtual_at AS joined_vt, m.left_virtual_at AS left_vt, m.left_reason
         FROM household_members m JOIN citizens c ON c.id = m.citizen_id
        WHERE m.household_id = $1 AND c.kind = 'npc' AND ${MEMBER_SINCE_SQL}
        ORDER BY c.id, (m.left_at IS NULL) DESC FOR UPDATE OF c`,
      [unit.key, since],
    )
  ).rows;
  return rows.filter((r, i) => i === 0 || rows[i - 1]!.id !== r.id);
}

/**
 * Pertence à unidade na semana W, pelo histórico nas duas pontas (0032 e 0030):
 * - entrou antes do fim de W (entrada desconhecida = desde sempre): quem chega no meio de W (nascimento,
 *   chegada, troca de domicílio) já é da unidade em W, como a contagem do livro no fim de W;
 * - e ainda estava nela: vínculo aberto; saída por morte a partir do início de W (o morto pertence às
 *   semanas em que viveu, inclusive a da morte: B1 e congelamento); saída em vida só depois do fim
 *   de W (a semana da saída é da unidade nova, para a pessoa não entrar em duas unidades na mesma semana).
 */
function memberOf(m: Member, w: Week): boolean {
  const entered = m.joined_vt === null || m.joined_vt.getTime() < w.end.getTime();
  const until = m.left_reason === 'death' ? w.start : w.end;
  const stayed = m.open || (m.left_vt !== null && m.left_vt.getTime() >= until.getTime());
  return entered && stayed;
}

/** Ids dos membros candidatos, sem trava (pré-checagem barata do worker). */
export async function memberIdsOf(client: Pick<PoolClient, 'query'>, unit: EconomyUnit): Promise<string[]> {
  if (unit.kind === 'solo') {
    return (await client.query<{ id: string }>(`SELECT id FROM citizens WHERE id = $1 AND kind = 'npc'`, [unit.key])).rows.map((r) => r.id);
  }
  const since = await nextWeekStart(client, unit);
  return (
    await client.query<{ id: string }>(
      `SELECT DISTINCT c.id FROM household_members m JOIN citizens c ON c.id = m.citizen_id
        WHERE m.household_id = $1 AND c.kind = 'npc' AND ${MEMBER_SINCE_SQL} ORDER BY c.id`,
      [unit.key, since],
    )
  ).rows.map((r) => r.id);
}

/**
 * Por que ninguém da unidade está contado no fim de W, pelo HISTÓRICO (livro demográfico), não
 * pelo status atual: a última saída de cada membro antes do fim de W. Todos saíram por morte ou
 * emigração → 'extinct'; alguém saiu por rebaixamento → 'demoted'; senão 'empty'. Assim um
 * domicílio rebaixado em W03 que depois morre inteiro fecha W03 como 'demoted' em tempo real e na
 * recuperação.
 */
async function frozenReason(client: PoolClient, ids: string[], t: Date): Promise<'extinct' | 'demoted' | 'empty'> {
  const { rows } = await client.query<{ citizen_id: string; type: string }>(
    `SELECT DISTINCT ON (m.citizen_id) m.citizen_id, e.type
       FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
      WHERE m.citizen_id = ANY($1::uuid[]) AND m.delta = -1 AND e.virtual_time < $2
      ORDER BY m.citizen_id, e.virtual_time DESC, e.id DESC`,
    [ids, t],
  );
  const last = new Map(rows.map((r) => [r.citizen_id, r.type]));
  if (ids.every((id) => ['death', 'emigration'].includes(last.get(id) ?? ''))) return 'extinct';
  if (ids.some((id) => last.get(id) === 'demotion')) return 'demoted';
  return 'empty';
}

interface AbstractOccupation {
  id: string;
  citizen_id: string;
  salary_cents: string;
  pay_period: string;
  valid_from: Date;
  valid_to: Date | null;
}

/** Ocupações com empregador abstrato vigentes em W, de TODOS os membros (inclusive quem morreu ou emigrou em W). */
async function abstractOccupations(client: PoolClient, ids: string[], w: Week): Promise<AbstractOccupation[]> {
  return (
    await client.query<AbstractOccupation>(
      `SELECT id, citizen_id, salary_cents, pay_period, valid_from, valid_to FROM occupations
        WHERE citizen_id = ANY($1::uuid[]) AND employment_type = 'employee'
          AND employer_citizen_id IS NULL AND employer_business_id IS NULL
          AND valid_from < $3 AND (valid_to IS NULL OR valid_to > $2)
        ORDER BY id`,
      [ids, w.start, w.end],
    )
  ).rows;
}

/**
 * Salário de cada período abstrato que TERMINOU em W (§3.3, §7), pela ocupação vigente no fim do
 * período, se a pessoa estava contada nesse instante — inclusive quem morreu ou emigrou depois,
 * ainda em W. O que passar do teto vira atraso. Devolve o teto que sobrou.
 */
async function payEndedPeriods(
  client: PoolClient,
  unit: EconomyUnit,
  occs: AbstractOccupation[],
  w: Week,
  account: string,
  capLeft: number,
  summary: WeekSummary,
): Promise<number> {
  const cause = causeOf(w);
  const vt = weekInstant(w);
  for (const occ of occs) {
    const len = PERIOD_MS[occ.pay_period] ?? PERIOD_MS.weekly!;
    const from = occ.valid_from.getTime();
    const salary = Number(occ.salary_cents);
    if (salary <= 0) continue;
    const nFirst = Math.max(0, Math.ceil((w.start.getTime() - from) / len) - 1);
    for (let n = nFirst; ; n++) {
      const end = from + (n + 1) * len;
      if (end >= w.end.getTime()) break;
      if (end < w.start.getTime()) continue;
      if (occ.valid_to && end > occ.valid_to.getTime()) break;
      const alive = await countedAt(client, [occ.citizen_id], new Date(end));
      if (!alive.has(occ.citizen_id)) continue;
      const pay = Math.min(salary, Math.max(0, capLeft));
      if (pay > 0) {
        await issueFromWorld(client, {
          idempotency_key: `econ:wage:${occ.id}:${n}`,
          description: `Salário de empregador abstrato (período ${n + 1})`,
          caused_by: cause,
          virtual_time: vt,
          account: { account_id: account },
          amount_cents: pay,
        });
        capLeft -= pay;
        summary.income.wages += pay;
      }
      if (pay < salary) {
        const r = await client.query(
          `INSERT INTO abstract_wage_arrears (occupation_id, period_no, household_id, period, amount_cents, caused_by)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
          [occ.id, n, unit.key, w.period, salary - pay, cause],
        );
        if ((r.rowCount ?? 0) > 0) {
          summary.income.arrears_new += salary - pay;
          await client.query(
            `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('economy.wage_cap_exceeded', 'warning', $1, $2::jsonb)`,
            [cause, JSON.stringify({ household_id: unit.key, occupation_id: occ.id, period_no: n, arrears_cents: salary - pay })],
          );
        }
      }
    }
  }
  return capLeft;
}

/** Quem é individual contado no instante t (livro demográfico) e em que região. */
export async function countedAt(client: Pick<PoolClient, 'query'>, ids: string[], t: Date): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await client.query<{ citizen_id: string; region_code: string }>(
    `SELECT m.citizen_id, m.region_code FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
      WHERE m.citizen_id = ANY($1::uuid[]) AND e.virtual_time < $2
      GROUP BY 1, 2 HAVING sum(m.delta) = 1`,
    [ids, t],
  );
  return new Map(rows.map((r) => [r.citizen_id, r.region_code]));
}

/**
 * Primeira semana de um membro num domicílio, pela entrada em hora virtual (0032): a semana da
 * entrada, se a pessoa já estava no mundo antes dela (veio de outra unidade: a semana da troca é da
 * unidade nova, memberOf); senão (entrou no mundo junto com o domicílio: gerador, promoção, seed) a
 * primeira semana inteira (§5.2). `lastEntry` é o último movimento +1 da pessoa no livro até a entrada.
 */
function memberStart(joined: Date, lastEntry: Date | null): Week {
  const w = weekOf(joined);
  return lastEntry !== null && lastEntry.getTime() < w.start.getTime() ? w : nextWeek(w);
}

/** Entrada virtual e último +1 no livro até ela, por vínculo do domicílio (todos, ou só `ids`). */
async function memberEntries(
  client: Pick<PoolClient, 'query'>,
  householdId: string,
  ids: string[] | null,
): Promise<Array<{ citizen_id: string; joined: Date | null; last: Date | null }>> {
  return (
    await client.query<{ citizen_id: string; joined: Date | null; last: Date | null }>(
      `SELECT m.citizen_id, m.joined_virtual_at AS joined,
              (SELECT max(e.virtual_time) FROM demographic_moves dm JOIN demographic_events e ON e.id = dm.event_id
                WHERE dm.citizen_id = m.citizen_id AND dm.delta = 1 AND e.virtual_time <= m.joined_virtual_at) AS last
         FROM household_members m WHERE m.household_id = $1 AND ($2::uuid[] IS NULL OR m.citizen_id = ANY($2::uuid[]))`,
      [householdId, ids],
    )
  ).rows;
}

/** Início do domicílio quando todas as entradas virtuais são conhecidas: o menor início dos membros. */
function knownStart(rows: Array<{ joined: Date | null; last: Date | null }>): Week | null {
  if (rows.length === 0 || !rows.every((r) => r.joined !== null && r.last !== null)) return null;
  return rows.map((r) => memberStart(r.joined!, r.last)).reduce((a, b) => (b.start.getTime() < a.start.getTime() ? b : a));
}

/**
 * Quem, pelo histórico (0030/0032), pertenceu a outro domicílio numa semana que terminou antes de W
 * (e até a saída em vida dele de lá). A primeira semana da pessoa lá segue a regra do dueWeek: o
 * domicílio começa no primeiro marcador dele, ou, sem marcador, no menor início dos membros
 * (knownStart); a pessoa, na semana da entrada dela, se essa for depois. Quem entrou junto com o
 * domicílio e saiu em vida na primeira semana inteira dele nunca pertenceu a semana nenhuma lá: o
 * dote é da unidade nova.
 */
async function belongedBefore(client: PoolClient, unit: EconomyUnit, ids: string[], w: Week): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const links = (
    await client.query<{ citizen_id: string; household_id: string; joined: Date; left_vt: Date | null; left_reason: string | null; left_at: Date | null }>(
      `SELECT citizen_id, household_id, joined_virtual_at AS joined, left_virtual_at AS left_vt, left_reason, left_at
         FROM household_members
        WHERE citizen_id = ANY($1::uuid[]) AND household_id <> $2 AND joined_virtual_at IS NOT NULL`,
      [ids, unit.key],
    )
  ).rows;
  for (const l of links) {
    if (out.has(l.citizen_id)) continue;
    // Saída em vida sem hora virtual (vínculo antigo): sem como saber as semanas de lá; fica de fora.
    if (l.left_at !== null && l.left_vt === null) continue;
    const limit = l.left_vt !== null && l.left_reason !== 'death' && l.left_vt.getTime() < w.start.getTime() ? l.left_vt : w.start;
    const firstMarker = (
      await client.query<{ p: string | null }>('SELECT min(period) AS p FROM economy_household_weeks WHERE household_id = $1', [l.household_id])
    ).rows[0]?.p;
    const entries = await memberEntries(client, l.household_id, null);
    const own = entries.find((e) => e.citizen_id === l.citizen_id);
    const hhStart = firstMarker ? weekByPeriod(firstMarker) : knownStart(entries) ?? memberStart(l.joined, own?.last ?? null);
    const join = weekOf(l.joined);
    const first = join.start.getTime() > hhStart.start.getTime() ? join : hhStart;
    if (first.end.getTime() <= limit.getTime()) out.add(l.citizen_id);
  }
  return out;
}

/** Próxima semana a fechar do domicílio, se já terminou até `now` (§5.2). */
export async function dueWeek(
  client: Pick<PoolClient, 'query'>,
  unit: EconomyUnit,
  memberIds: string[],
  now: Date,
): Promise<{ week: Week; seq: number } | null> {
  const last = (
    await client.query<{ period: string; seq: number; status: string }>(
      `SELECT period, seq, status FROM economy_household_weeks WHERE household_id = $1 ORDER BY seq DESC LIMIT 1`,
      [unit.key],
    )
  ).rows[0];
  const firstEntry = async (after: Date | null) =>
    (
      await client.query<{ t: Date | null }>(
        `SELECT min(e.virtual_time) AS t FROM demographic_moves m JOIN demographic_events e ON e.id = m.event_id
          WHERE m.citizen_id = ANY($1::uuid[]) AND m.delta = 1 AND ($2::timestamptz IS NULL OR e.virtual_time >= $2)`,
        [memberIds, after],
      )
    ).rows[0]?.t ?? null;
  let week: Week;
  if (!last) {
    const t = await firstEntry(null);
    if (!t) return null;
    week = nextWeek(weekOf(t)); // primeira semana inteira
    let known = false;
    if (unit.kind === 'household') {
      // Entrada no domicílio em hora virtual (0032), se todas são conhecidas: a unidade começa no
      // menor início dos membros (memberStart). O "já estava no mundo" é pelo ÚLTIMO +1 até a
      // entrada: quem foi rebaixado e promovido de novo, ou emigrou e voltou, entra no mundo de novo
      // junto com o domicílio novo.
      const start = knownStart(await memberEntries(client, unit.key, memberIds));
      if (start) {
        week = start;
        known = true;
      }
    }
    // Sem as entradas virtuais (vínculos antigos): quem veio de outra unidade (domicílio anterior em
    // household_members, ou "domicílio de um") já teve semanas fechadas lá; a unidade nova começa
    // depois da última delas (sem cobrir duas vezes). Com as entradas conhecidas, quem decide cada
    // semana é a filiação histórica (memberOf), e o que já foi fechado em outra unidade não entra: senão
    // o início dependeria da ordem dos fechamentos. Pelo mesmo motivo, o domicílio de que a pessoa saiu
    // em vida com hora virtual (0030) também fica de fora.
    const covered = known ? null : (
      await client.query<{ p: string | null }>(
        `SELECT max(k.period) AS p FROM economy_household_weeks k
          WHERE k.household_id <> $2 AND (k.household_id = ANY($1::uuid[])
             OR k.household_id IN (SELECT household_id FROM household_members WHERE citizen_id = ANY($1::uuid[])
                                      AND NOT (left_virtual_at IS NOT NULL AND left_reason IS DISTINCT FROM 'death')))`,
        [memberIds, unit.key],
      )
    ).rows[0]?.p;
    if (covered && covered >= week.period) week = nextWeek(weekByPeriod(covered));
    // "Domicílio de um": não tem vínculo próprio; começa quando a pessoa sai em vida do domicílio
    // (0030). Mesmo que o domicílio anterior ainda não tenha fechado essas semanas (recuperação), ele
    // as cobre até a semana anterior à saída (memberOf): a unidade individual começa na semana da saída.
    const leftVt = unit.kind !== 'solo' ? null : (
      await client.query<{ t: Date | null }>(
        `SELECT max(m.left_virtual_at) AS t FROM household_members m
          WHERE m.citizen_id = ANY($1::uuid[]) AND m.household_id <> $2 AND m.left_virtual_at IS NOT NULL
            AND m.left_reason IS DISTINCT FROM 'death'`,
        [memberIds, unit.key],
      )
    ).rows[0]?.t;
    if (leftVt) {
      const from = weekOf(leftVt);
      if (from.start.getTime() > week.start.getTime()) week = from;
    }
  } else if (last.status === 'closed') {
    week = nextWeek(weekByPeriod(last.period));
  } else {
    // Voltou depois do congelamento: alguém entrou no mundo (+1 no livro) ou, em hora virtual (0032),
    // entrou no domicílio depois da semana congelada (a semana da entrada já é da unidade, memberOf).
    const frozenEnd = weekByPeriod(last.period).end;
    const t = await firstEntry(frozenEnd);
    const joined =
      unit.kind !== 'household' ? null : (
        await client.query<{ t: Date | null }>(
          `SELECT min(joined_virtual_at) AS t FROM household_members
            WHERE household_id = $1 AND citizen_id = ANY($2::uuid[]) AND left_at IS NULL AND joined_virtual_at >= $3`,
          [unit.key, memberIds, frozenEnd],
        )
      ).rows[0]?.t ?? null;
    const back = [t, joined].filter((x): x is Date => x !== null);
    if (back.length === 0) return null;
    week = weekOf(new Date(Math.min(...back.map((x) => x.getTime()))));
  }
  return week.end.getTime() <= now.getTime() ? { week, seq: (last?.seq ?? 0) + 1 } : null;
}

async function unitAccount(client: PoolClient, unit: EconomyUnit): Promise<string> {
  return unit.kind === 'household'
    ? (await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: unit.key })).id
    : (await ensureCitizenAccount(client, unit.key)).id;
}

/** Renda ganha na semana (sem o dote, que é estoque, e sem a renda mínima). */
function weekEarned(summary: WeekSummary): number {
  const i = summary.income;
  return i.transfers + i.wages + i.arrears_paid + (i.external ?? 0);
}

/**
 * Renda de fora da economia abstrata da unidade solo, de forma cumulativa (como o repasse do domicílio):
 * créditos na conta com chave fora da família econ: e hora virtual antes do fim da semana, a partir do
 * início da primeira semana da unidade, menos o que os marcadores anteriores já contaram. Assim o crédito
 * liquidado depois que a semana do vencimento fechou (folha atrasada, pedido retryable, jogador offline;
 * chave money_request:<id> com hora virtual do vencimento) entra na semana seguinte, uma só vez. Idempotente:
 * o já contado vem dos marcadores gravados; reprocessar a mesma semana dá o mesmo valor.
 */
async function externalCredits(client: PoolClient, unit: EconomyUnit, accountId: string, w: Week): Promise<number> {
  const first = (
    await client.query<{ p: string | null }>('SELECT min(period) AS p FROM economy_household_weeks WHERE household_id = $1', [unit.key])
  ).rows[0]?.p;
  const from = first && first < w.period ? weekByPeriod(first).start : w.start;
  const counted = (
    await client.query<{ s: string }>(
      `SELECT coalesce(sum((summary->'income'->>'external')::bigint), 0) AS s FROM economy_household_weeks WHERE household_id = $1 AND period < $2`,
      [unit.key, w.period],
    )
  ).rows[0]!.s;
  const { rows } = await client.query<{ s: string }>(
    `SELECT coalesce(sum(e.amount_cents), 0) AS s FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
      WHERE e.account_id = $1 AND e.amount_cents > 0 AND x.virtual_time >= $2 AND x.virtual_time < $3
        AND x.idempotency_key NOT LIKE 'econ:%'`,
    [accountId, from, w.end],
  );
  return Math.max(0, Number(rows[0]!.s) - Number(counted));
}

/** Saldo com as transações até o instante t, limitado ao disponível agora (reservas). */
async function availableAsOf(client: PoolClient, accountId: string, t: Date): Promise<number> {
  const { rows } = await client.query<{ s: string }>(
    `SELECT coalesce(sum(e.amount_cents), 0) AS s FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
      WHERE e.account_id = $1 AND x.virtual_time < $2`,
    [accountId, t],
  );
  const now = await getBalance(client, { account_id: accountId });
  return Math.max(0, Math.min(Number(rows[0]!.s), now.available_cents));
}

/** Membro ocupado (tarefa não terminal ou materializado): adia o despejo (§6.3). */
async function anyBusy(client: PoolClient, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM citizens c
      WHERE c.id = ANY($1::uuid[]) AND (
        EXISTS (SELECT 1 FROM tasks t WHERE t.assignee_citizen_id = c.id AND t.status NOT IN ('completed', 'failed', 'cancelled'))
        OR EXISTS (SELECT 1 FROM bridge_commands b WHERE b.status = 'pending' AND b.type LIKE 'npc.%' AND b.payload->>'citizen_id' = c.id::text)
        OR coalesce((SELECT w.payload->>'state' FROM world_events w
                      WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = c.id::text
                      ORDER BY w.ingest_seq DESC LIMIT 1), 'dematerialized') <> 'dematerialized')
      LIMIT 1`,
    [ids],
  );
  return (rows.length ?? 0) > 0;
}

async function writeOffOpen(client: PoolClient, unit: EconomyUnit, cause: string, reason: string, category?: Category): Promise<number> {
  const r = await client.query(
    `UPDATE household_debts SET status = 'written_off', resolved_by = $2, resolved_reason = $3
      WHERE household_id = $1 AND status = 'open' AND ($4::text IS NULL OR category = $4)`,
    [unit.key, cause, reason, category ?? null],
  );
  return r.rowCount ?? 0;
}

async function releasePlace(client: PoolClient, unit: EconomyUnit): Promise<boolean> {
  if (unit.kind !== 'household') return false;
  const hh = (await client.query<{ place_id: string | null }>('SELECT place_id FROM households WHERE id = $1', [unit.key])).rows[0];
  if (!hh?.place_id) return false;
  await client.query('SELECT 1 FROM places WHERE id = $1 FOR UPDATE', [hh.place_id]);
  await client.query('UPDATE households SET place_id = NULL WHERE id = $1', [unit.key]);
  return true;
}

async function insertMarker(client: PoolClient, unit: EconomyUnit, w: Week, seq: number, status: 'closed' | 'frozen', summary: WeekSummary): Promise<void> {
  await client.query(
    `INSERT INTO economy_household_weeks (household_id, period, seq, status, caused_by, summary) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [unit.key, w.period, seq, status, causeOf(w), JSON.stringify(summary)],
  );
}

/** km (linha reta) dos trechos com os veículos dados, com chegada (eta) na semana. */
async function kmInWeek(client: PoolClient, vehicleIds: string[], w: Week): Promise<number> {
  if (vehicleIds.length === 0) return 0;
  const { rows } = await client.query<{ fx: number; fy: number; tx: number; ty: number }>(
    `WITH legs AS (
       SELECT DISTINCT ON (l.to_position->>'vehicle_id', l.to_position->>'departed_at_virtual')
              l.to_position->'from' AS f, l.to_position->'to' AS t
         FROM citizen_position_log l
        WHERE l.to_position->>'kind' = 'in_transit' AND l.to_position->>'vehicle_id' = ANY($1::text[])
          AND (l.to_position->>'eta_virtual')::timestamptz >= $2 AND (l.to_position->>'eta_virtual')::timestamptz < $3
        ORDER BY l.to_position->>'vehicle_id', l.to_position->>'departed_at_virtual', l.id
     )
     SELECT coalesce((f->>'x')::float8, pf.x) AS fx, coalesce((f->>'y')::float8, pf.y) AS fy,
            coalesce((t->>'x')::float8, pt.x) AS tx, coalesce((t->>'y')::float8, pt.y) AS ty
       FROM legs
       LEFT JOIN places pf ON pf.id = (CASE WHEN jsonb_typeof(f) = 'string' THEN f #>> '{}' END)::uuid
       LEFT JOIN places pt ON pt.id = (CASE WHEN jsonb_typeof(t) = 'string' THEN t #>> '{}' END)::uuid`,
    [vehicleIds, w.start, w.end],
  );
  let m = 0;
  for (const r of rows) {
    if ([r.fx, r.fy, r.tx, r.ty].some((v) => v === null || v === undefined)) continue;
    m += Math.hypot(Number(r.tx) - Number(r.fx), Number(r.ty) - Number(r.fy));
  }
  return m / 1000;
}

function emptySummary(version: string): WeekSummary {
  return {
    version,
    members: 0,
    region: null,
    income: { transfers: 0, wages: 0, arrears_paid: 0, arrears_new: 0, endowment: 0, min_income: 0 },
    due: {},
    paid: {},
    debts_paid: 0,
    debts_new: 0,
    eviction: 'none',
    hardship_streak: 0,
    hardship: false,
    protected: false,
  };
}

/**
 * Fecha a próxima semana devida da unidade, numa transação já aberta pelo chamador.
 * Devolve null se não há semana devida.
 */
export async function closeNextWeek(client: PoolClient, unit: EconomyUnit, now: Date, base: EconomyOptions): Promise<{ week: Week; summary: WeekSummary } | null> {
  const candidates = await lockMembers(client, unit);
  if (unit.kind === 'household') await client.query('SELECT 1 FROM households WHERE id = $1 FOR UPDATE', [unit.key]);
  if (candidates.length === 0) return null;
  const due = await dueWeek(client, unit, candidates.map((m) => m.id), now);
  if (!due) return null;
  const w = due.week;
  // Leis da Leva 1: o prazo de despejo vigente na semana fechada (entra na versão do marcador).
  const o: EconomyOptions = base.policyAt ? { ...base, ...(await base.policyAt(client, w)) } : base;
  // Filiação de W pelo histórico: o morto pertence às semanas em que viveu (inclusive a da morte).
  const members = candidates.filter((m) => memberOf(m, w));
  // Ninguém pertence a W: só sobram vínculos fechados por morte, com a morte antes de W ou sem evento
  // `death` no livro (morto que entrou no livro, mas morreu por ajuste ou fora dele). Sem marcador, a
  // unidade voltaria a cada passada para sempre (revisão do #58); então W congela, pelo histórico
  // desses membros, sem pagar nada (ninguém estava contado em W), e a casa é liberada (todos estão
  // mortos). Depois do marcador, economyUnits() não a lista mais. O morto sem nenhum movimento no livro
  // (morreu antes da 0017, backfill da 0024) nem chega aqui: não tem semana de entrada, e
  // economyUnits() não lista esse domicílio.
  // Com a entrada em hora virtual (0032), ninguém em W também pode ser "ainda não entrou": o domicílio
  // esvaziou (saída em vida) e alguém com vínculo aberto entra nele depois de W. Aí W congela como
  // 'empty', sem pagar nem cobrar e sem liberar a casa (há vínculo aberto); a unidade volta na semana
  // da entrada (dueWeek). Os mortos acima são só o caso em que todos os vínculos já saíram.
  if (members.length === 0 && candidates.some((m) => m.open)) {
    const summary = emptySummary(optionsVersion(o));
    summary.frozen = 'empty';
    summary.protected = o.protectSlice && candidates.some((m) => m.demotion_locked_reason === 'slice_protagonist');
    await insertMarker(client, unit, w, due.seq, 'frozen', summary);
    return { week: w, summary };
  }
  const noneBelongs = members.length === 0;
  const scope = noneBelongs ? candidates : members;
  const ids = scope.map((m) => m.id);
  const cause = causeOf(w);
  const vt = weekInstant(w);
  const version = optionsVersion(o);
  const p = o.prices;
  const summary = emptySummary(version);
  const isProtected = o.protectSlice && scope.some((m) => m.demotion_locked_reason === 'slice_protagonist');
  summary.protected = isProtected;

  const counted = noneBelongs ? new Map<string, string>() : await countedAt(client, ids, w.end);
  // Ocupações abstratas de todos os membros (B1): os períodos que terminaram em W são pagos mesmo
  // para quem morreu, emigrou ou foi rebaixado depois, ainda em W.
  const occs = noneBelongs ? [] : await abstractOccupations(client, ids, w);
  const workers = new Set(occs.map((x) => x.citizen_id)).size;
  if (counted.size === 0) {
    const reason = await frozenReason(client, ids, w.end);
    const extinct = reason === 'extinct';
    summary.frozen = reason;
    if (occs.length > 0) {
      // A unidade congela nesta semana, mas os períodos que terminaram antes da saída são devidos.
      await payEndedPeriods(client, unit, occs, w, await unitAccount(client, unit), o.wageCapPerWorkerWeek * workers, summary);
    }
    if (extinct && !isProtected) {
      summary.debts_paid = 0;
      await writeOffOpen(client, unit, cause, 'domicílio extinto');
      if (await releasePlace(client, unit)) summary.eviction = 'done';
    } else if (noneBelongs && !isProtected) {
      // Todos os vínculos já saíram (o caso de vínculo aberto voltou acima), mesmo com o motivo
      // 'demoted' ou 'empty' pelo livro: a casa é liberada, para não ficar com dois domicílios na mesma
      // casa (o freeResidence já a trata como livre). Dívida não há: nenhuma semana foi fechada antes.
      if (await releasePlace(client, unit)) summary.eviction = 'done';
    }
    await insertMarker(client, unit, w, due.seq, 'frozen', summary);
    return { week: w, summary };
  }
  const live = members.filter((m) => counted.has(m.id));
  const liveIds = live.map((m) => m.id);
  const region = counted.get(liveIds[0]!)!;
  summary.members = live.length;
  summary.region = region;
  const account = await unitAccount(client, unit);

  // 1. Repasse pessoal → domicílio (§3.2), sob a trava da conta pessoal.
  if (unit.kind === 'household') {
    const personal = await client.query<{ id: string; owner_id: string }>(
      `SELECT id, owner_id FROM accounts WHERE owner_kind = 'citizen' AND owner_id = ANY($1::uuid[]) AND type = 'checking'
        ORDER BY id FOR UPDATE`,
      [liveIds],
    );
    for (const a of personal.rows) {
      const amt = await availableAsOf(client, a.id, w.end);
      if (amt <= 0) continue;
      await postTransaction(client, {
        idempotency_key: `econ:transfer:${a.owner_id}:${w.period}`,
        description: 'Repasse semanal da conta pessoal para o domicílio',
        caused_by: cause,
        virtual_time: vt,
        entries: [
          { account_id: a.id, amount_cents: -amt },
          { account_id: account, amount_cents: amt },
        ],
      });
      summary.income.transfers += amt;
    }
  }

  // 2. Atrasos e salários abstratos (§3.3, §3.5): períodos que terminam em W, dentro do teto.
  let capLeft = o.wageCapPerWorkerWeek * workers;
  const arrears = (
    await client.query<{ occupation_id: string; period_no: number; amount_cents: string }>(
      `SELECT occupation_id, period_no, amount_cents FROM abstract_wage_arrears
        WHERE household_id = $1 AND status = 'open' ORDER BY period, occupation_id, period_no`,
      [unit.key],
    )
  ).rows;
  for (const a of arrears) {
    if (capLeft <= 0) break;
    const prefix = `econ:wage:${a.occupation_id}:${a.period_no}:arrears:`;
    const paid = Number(
      (
        await client.query<{ s: string }>(
          `SELECT coalesce(sum(e.amount_cents), 0) AS s FROM ledger_transactions x JOIN ledger_entries e ON e.transaction_id = x.id
             JOIN accounts acc ON acc.id = e.account_id AND acc.code = 'sys:world'
            WHERE x.idempotency_key LIKE $1 || '%'`,
          [prefix],
        )
      ).rows[0]!.s,
    );
    const remaining = Number(a.amount_cents) + paid; // sys:world tem lançamentos negativos na emissão
    const pay = Math.min(remaining, capLeft);
    if (pay <= 0) continue;
    await issueFromWorld(client, {
      idempotency_key: `${prefix}${w.period}`,
      description: 'Salário atrasado de empregador abstrato',
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: account },
      amount_cents: pay,
    });
    capLeft -= pay;
    summary.income.arrears_paid += pay;
    if (pay === remaining) {
      await client.query(`UPDATE abstract_wage_arrears SET status = 'paid' WHERE occupation_id = $1 AND period_no = $2`, [a.occupation_id, a.period_no]);
    }
  }
  capLeft = await payEndedPeriods(client, unit, occs, w, account, capLeft, summary);

  // 2b. Renda mínima (F4-01): unidade com adulto (18+) contado recebe o complemento até o piso: os
  // gastos básicos de um domicílio de 1 adulto na região (aluguel de 1 pessoa + comida de 1 adulto,
  // decisão do guardião) mais a comida dos demais membros (dependentes), sem o aluguel maior da casa
  // de família. A renda da semana é o repasse, os salários e os atrasos pagos (o dote não conta: é
  // estoque). Emissão do mundo na família econ:wage: (lista fechada do §2.1, sem migração), chave por
  // unidade e semana: reprocessar não paga de novo. A E2 confere o valor contra o marcador e o teto.
  // Piso 0 na região desliga a renda mínima ali (sem a parte dos dependentes também).
  const reference = live.find((m) => ageAt(m.birth_date, w.end) >= ENDOWMENT_MIN_AGE);
  const floorBase = reference ? minIncomeFor(region, p) : 0;
  const floorIncome =
    floorBase > 0 ? floorBase + live.filter((m) => m !== reference).reduce((a, m) => a + foodFor(ageAt(m.birth_date, w.end), p), 0) : 0;
  // Unidade solo: a conta é a pessoal e não há repasse; a renda vinda de fora da economia abstrata
  // (salário de emprego real, acertos do bridge, chave salary: ou money_request:<id>) são os créditos na
  // conta com chave fora da família econ: e hora virtual até o fim da semana, ainda não contados nas
  // semanas anteriores (cumulativo: o crédito liquidado atrasado entra na semana seguinte). O mesmo valor entra no piso e no gasto discricionário (passo 4c).
  if (unit.kind === 'solo') summary.income.external = await externalCredits(client, unit, account, w);
  const earned = weekEarned(summary);
  const topUp = floor100(Math.max(0, floorIncome - earned));
  if (topUp > 0) {
    await issueFromWorld(client, {
      idempotency_key: `econ:wage:floor:${unit.key}:${w.period}`,
      description: `Renda mínima da semana (complemento até o piso da região ${region})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: account },
      amount_cents: topUp,
    });
    summary.income.min_income = topUp;
  }

  // 3. Dote por pessoa (§3.4): adultos (18+) contados ainda sem dote. Quem nasceu ou chegou
  // criança recebe a parte dele na semana em que faz 18 anos.
  const hasPlace =
    unit.kind === 'household' &&
    ((await client.query<{ place_id: string | null }>('SELECT place_id FROM households WHERE id = $1', [unit.key])).rows[0]?.place_id ?? null) !== null;
  const size = live.length;
  const endowed = new Set(
    (await client.query<{ citizen_id: string }>('SELECT citizen_id FROM economy_endowments WHERE citizen_id = ANY($1::uuid[])', [liveIds])).rows.map(
      (r) => r.citizen_id,
    ),
  );
  // Quem, pelo histórico (0030/0032), já pertencia a outro domicílio numa semana anterior a W não
  // recebe aqui: o dote é daquele domicílio, na primeira semana dele com a pessoa. Sem isso, na
  // recuperação, a unidade nova que fechasse primeiro levaria o dote (dependeria da ordem dos jobs).
  const eligible = live.filter((m) => !endowed.has(m.id) && ageAt(m.birth_date, w.end) >= ENDOWMENT_MIN_AGE);
  const before = await belongedBefore(client, unit, eligible.map((m) => m.id), w);
  const newcomers = eligible.filter((m) => !before.has(m.id));
  if (newcomers.length > 0) {
    // Parte da pessoa na despesa semanal × semanas, limitada pela faixa de renda dela no fim da
    // semana (célula derivada da ocupação vigente e da idade, como no rebaixamento).
    const share = round100(o.endowmentWeeks * (p.food.adult + Math.round(rentFor(region, size, p) / size)));
    const parts: Array<{ id: string; amount: number }> = [];
    for (const m of newcomers) {
      const band = (await currentCellOf(client, m.id, w.end)).income_band;
      const amount = Math.min(share, p.endowmentCap[band]);
      if (amount > 0) parts.push({ id: m.id, amount });
    }
    const total = parts.reduce((a, x) => a + x.amount, 0);
    if (total > 0) {
      const tx = await issueFromWorld(client, {
        idempotency_key: `econ:endow:${unit.key}:${w.period}`,
        description: `Dote de entrada (${parts.length} pessoa(s))`,
        caused_by: cause,
        virtual_time: vt,
        account: { account_id: account },
        amount_cents: total,
      });
      for (const x of parts) {
        await client.query(
          `INSERT INTO economy_endowments (citizen_id, household_id, ledger_transaction_id, amount_cents, period) VALUES ($1, $2, $3, $4, $5)`,
          [x.id, unit.key, tx.transaction.id, x.amount, w.period],
        );
      }
      summary.income.endowment = total;
    }
  }

  // 4. Despesas da semana (§4).
  const vehicles = (
    await client.query<{ id: string; owner_citizen_id: string }>(`SELECT id, owner_citizen_id FROM vehicles WHERE owner_citizen_id = ANY($1::uuid[]) ORDER BY id`, [liveIds])
  ).rows;
  const owners = new Set(vehicles.map((v) => v.owner_citizen_id));
  const working = (
    await client.query<{ citizen_id: string; days: number }>(
      `SELECT citizen_id, max(coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(schedule->'days') = 'array' THEN schedule->'days' END), 5))::int AS days
         FROM occupations WHERE citizen_id = ANY($1::uuid[]) AND valid_from < $3 AND (valid_to IS NULL OR valid_to > $2)
        GROUP BY citizen_id`,
      [liveIds, w.start, w.end],
    )
  ).rows;
  const km = await kmInWeek(client, vehicles.map((v) => v.id), w);
  const dueBy: Record<Category, number> = {
    food: live.reduce((a, m) => a + foodFor(ageAt(m.birth_date, w.end), p), 0),
    rent: hasPlace ? rentFor(region, size, p) : 0,
    transport: working.filter((x) => !owners.has(x.citizen_id)).reduce((a, x) => a + x.days * p.transportPerDay, 0),
    fuel: round100(km * o.routeFactor * (p.litersPer100Km / 100) * p.fuelPerLiter),
  };
  summary.due = { ...dueBy };
  const startAvail = await availableAsOf(client, account, w.end);
  let avail = startAvail;

  // 4a. Dívidas abertas primeiro (mais antigas), com pagamento só de acréscimo (§6.1).
  const debts = (
    await client.query<{ id: string; amount_cents: string; paid: string }>(
      `SELECT d.id, d.amount_cents, coalesce((SELECT sum(amount_cents) FROM household_debt_payments p WHERE p.debt_id = d.id), 0) AS paid
         FROM household_debts d WHERE d.household_id = $1 AND d.status = 'open'
        ORDER BY d.period, array_position(ARRAY['food','rent','transport','fuel'], d.category) FOR UPDATE`,
      [unit.key],
    )
  ).rows;
  for (const d of debts) {
    const remaining = Number(d.amount_cents) - Number(d.paid);
    const pay = floor100(Math.min(avail, remaining));
    if (pay <= 0) continue;
    const tx = await sinkToWorld(client, {
      idempotency_key: `econ:debt:${d.id}:${w.period}`,
      description: 'Pagamento de dívida com fornecedor abstrato',
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: account },
      amount_cents: pay,
    });
    if (!tx.created) continue;
    await client.query(`INSERT INTO household_debt_payments (debt_id, ledger_transaction_id, amount_cents) VALUES ($1, $2, $3)`, [d.id, tx.transaction.id, pay]);
    await o.hooks?.afterDebtPayment?.(d.id);
    if (pay === remaining) await client.query(`UPDATE household_debts SET status = 'paid', resolved_by = $2 WHERE id = $1`, [d.id, cause]);
    avail -= pay;
    summary.debts_paid += pay;
  }

  // 4b. Categorias na ordem de prioridade; o que faltar vira dívida.
  const description: Record<Category, string> = {
    food: `Comida da semana (${size} pessoa(s))`,
    rent: `Aluguel da semana (${size} pessoa(s), região ${region})`,
    transport: `Transporte da semana (${working.filter((x) => !owners.has(x.citizen_id)).length} trabalhador(es))`,
    fuel: `Combustível da semana (${km.toFixed(1)} km × ${o.routeFactor}; ${p.litersPer100Km} L/100 km; ${p.fuelPerLiter} centavos/L)`,
  };
  for (const cat of CATEGORIES) {
    const d = dueBy[cat];
    if (d <= 0) continue;
    const pay = floor100(Math.min(avail, d));
    if (pay > 0) {
      await sinkToWorld(client, {
        idempotency_key: `econ:expense:${unit.key}:${cat}:${w.period}`,
        description: description[cat],
        caused_by: cause,
        virtual_time: vt,
        account: { account_id: account },
        amount_cents: pay,
      });
      avail -= pay;
    }
    summary.paid[cat] = pay;
    if (d - pay > 0) {
      await client.query(
        `INSERT INTO household_debts (id, household_id, category, period, amount_cents, caused_by)
         VALUES (md5(concat($1::uuid, ':', $2::text, ':', $3::text))::uuid, $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [unit.key, cat, w.period, d - pay, cause],
      );
      summary.debts_new += d - pay;
    }
  }

  // 4c. Consumo discricionário (lazer e bens, F4-01): uma fração da sobra de renda da semana (renda
  // − despesas devidas), só do disponível depois das dívidas e das categorias; nunca vira dívida. Sem
  // ele, quem ganha acima do básico acumula sem fim (inflação de saldo, ADR 0008 §13) e a E5 sai da
  // faixa. A sobra guardada é o que separa as faixas de renda ao longo das semanas (desigualdade).
  const weekIncome = weekEarned(summary) + (summary.income.min_income ?? 0);
  const surplus = weekIncome - CATEGORIES.reduce((a, c) => a + dueBy[c], 0);
  const other = floor100(Math.min(avail, Math.floor((Math.max(0, surplus) * p.discretionaryBps) / 10_000)));
  if (other > 0) {
    await sinkToWorld(client, {
      idempotency_key: `econ:expense:${unit.key}:other:${w.period}`,
      description: `Consumo discricionário da semana (${p.discretionaryBps / 100}% da sobra de renda)`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: account },
      amount_cents: other,
    });
    avail -= other;
    summary.paid.other = other;
  }

  // 5. Eventos (§6.2, §6.3).
  const open = (
    await client.query<{ category: string; n: number }>(
      `SELECT category, count(*)::int AS n FROM household_debts WHERE household_id = $1 AND status = 'open' GROUP BY category`,
      [unit.key],
    )
  ).rows;
  const openBy = Object.fromEntries(open.map((r) => [r.category, r.n])) as Record<string, number>;
  const prev = (
    await client.query<{ summary: WeekSummary }>(
      `SELECT summary FROM economy_household_weeks WHERE household_id = $1 AND seq = $2`,
      [unit.key, due.seq - 1],
    )
  ).rows[0]?.summary;
  const dueTotal = CATEGORIES.reduce((a, c) => a + dueBy[c], 0);
  // Aperto: o disponível da semana (saldo + renda já creditada) não cobre as despesas devidas.
  const tight = startAvail < dueTotal;
  summary.hardship_streak = tight ? (prev?.hardship_streak ?? 0) + 1 : 0;
  const adults = live.filter((m) => ageAt(m.birth_date, w.end) >= 15);
  const remember = async (suffix: string, content: string, importance: number) => {
    for (const m of adults) {
      await writeMemory(client, {
        citizen_id: m.id,
        content,
        source: `economy:${unit.key}:${w.period}`,
        importance,
        caused_by: `econ:${unit.key}:${w.period}:${suffix}`,
        virtual_time: vt.toISOString(),
      });
    }
  };
  if (isProtected) {
    summary.eviction = (openBy.rent ?? 0) >= o.evictionWeeks && hasPlace ? 'protected' : 'none';
  } else {
    summary.hardship = summary.hardship_streak >= o.hardshipWeeks;
    if (Object.keys(openBy).length > 0) {
      await remember('arrears', openBy.rent ? 'O aluguel está atrasado e há contas em aberto.' : 'Ficaram contas da semana em aberto.', openBy.rent ? 6 : 5);
    }
    if ((openBy.food ?? 0) >= 2) await remember('hunger', 'Faz semanas que falta dinheiro para a comida.', 7);
    if ((openBy.rent ?? 0) >= o.evictionWeeks && hasPlace) {
      if (await anyBusy(client, liveIds)) {
        summary.eviction = 'deferred';
      } else {
        await releasePlace(client, unit);
        await writeOffOpen(client, unit, cause, 'despejo', 'rent');
        await remember('eviction', 'Fomos despejados por falta de pagamento do aluguel.', 8);
        summary.eviction = 'done';
      }
    }
  }

  await insertMarker(client, unit, w, due.seq, 'closed', summary);
  return { week: w, summary };
}
