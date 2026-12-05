import type { PoolClient } from '../../db.js';
import { nextWeek, weekByPeriod, weekInstant, weekOf, type Week } from '../economy/weeks.js';
import { getBalance, issueFromWorld, sinkToWorld } from '../ledger/index.js';
import { worldVirtualTime } from '../population/index.js';
import { applyBps, floor100, mulDiv, tdiv } from './math.js';
import { AREAS, MUNICIPALITIES, type Area, type GovOptions } from './options.js';
import { anyFreeze, freezeFor, freezeOpinionMilli, frozenOf, NO_FREEZE, sumAreas, type FreezeBps } from './freeze.js';
import { cohortBases, currentCells, treasuryAccountId } from './seed.js';
import { withTransaction, type Pool } from '../../db.js';
import { treasuryBalance } from './panel.js';

/**
 * Estado quebrado, base econômica (roteiro v1, §2 e §10.1 itens 1 a 3; flag LW_GOV_FISCAL_CRISIS).
 *
 *  1. Caixa e folha: o tesouro aceita saldo negativo até o limite do cheque especial. O custeio de
 *     cada área vira contas a pagar por semana de competência: fornecedores vencem no fechamento da
 *     semana; a folha é mensal, vence no dia de pagamento (o fechamento da semana que contém o dia 5
 *     do mês). O tesouro paga o que já venceu, na ordem folha → fornecedores, da mais antiga para a
 *     mais nova, enquanto cabe no limite. A que não cabe fica aberta: atraso em dias, no ledger só
 *     quando paga (gov:pay:).
 *  2. Dívida e juros: estoque de títulos (gov_bonds), juros semanais pela taxa gravada na emissão,
 *     pagos sempre no fechamento (serviço da dívida, gov:interest:); título novo entra no caixa no
 *     fechamento da semana em que foi emitido (gov:bond:), com a taxa de mercado da nota. A soma
 *     emitida entre duas revisões tem teto pela nota (ISSUE_CAP_WEEKS); com D, mercado fechado.
 *  3. Nota de crédito (A a D) com perspectiva, revista a cada 14 dias virtuais; muda a taxa dos
 *     títulos novos. A nota-alvo é a PIOR de quatro leituras: déficit sobre a receita, juros sobre a
 *     receita, estoque da dívida em semanas de receita e liquidez (atrasados e dias de atraso).
 *     Dinheiro de título paga atrasados, mas sobe juros, déficit e estoque: emitir não melhora a nota.
 *     Índice de saúde fiscal 0 a 100 (caixa, atrasados, déficit, juros, estoque e nota).
 *
 * Tudo em centavos inteiros. Os valores do roteiro estão em milhões de dólares sobre uma receita de
 * $ 9,3 mi por semana; o motor mantém AS PROPORÇÕES sobre a receita semanal do modelo (as coortes
 * atuais com as alíquotas da crise), para a crise ter o mesmo peso em qualquer população.
 */

export const CRISIS_CAUSE = 'seed:gov:crisis';
export const GRADES = ['A', 'B+', 'B', 'B-', 'C', 'D'] as const;
export type Grade = (typeof GRADES)[number];
export type Outlook = 'positive' | 'stable' | 'negative';

/** Taxa semanal de título novo por nota (bps por semana); perspectiva negativa soma 15 (0,15 pp). */
export const GRADE_RATE_BPS: Record<Grade, number> = { A: 20, 'B+': 30, B: 38, 'B-': 45, C: 60, D: 90 };
export const NEGATIVE_OUTLOOK_BPS = 15;
const GRADE_PART: Record<Grade, number> = { A: 20, 'B+': 16, B: 12, 'B-': 8, C: 4, D: 0 };
/**
 * Teto da soma emitida desde a última revisão da nota, em semanas da receita atual. Na B- cabe uma
 * emissão do tamanho do K15-C do roteiro ($ 200 mi sobre $ 9,3 mi por semana); com D, nada.
 */
export const ISSUE_CAP_WEEKS: Record<Grade, number> = { A: 30, 'B+': 26, B: 24, 'B-': 22, C: 8, D: 0 };
/** Dia do mês do pagamento da folha: vence no fechamento da semana que contém esse dia. */
export const PAYDAY_DOM = 5;
/**
 * Peso da penalidade de folha atrasada por faixa de renda da pesquisa (bps): os servidores de saúde e
 * segurança estão na renda média e, em parte, na baixa; a renda alta quase não tem servidor.
 */
export const SERVANT_WEIGHT_BPS: Record<'low' | 'mid' | 'high', number> = { low: 5000, mid: 10000, high: 0 };

/** Roteiro §2: imposto de renda 14%, consumo 12%; custeio por área (saúde 3,9; segurança 3,6; educação 3,4; infra 2,9). */
export const CRISIS_INCOME_TAX_BPS = 1400;
export const CRISIS_CONSUMPTION_TAX_BPS = 1200;
/** As alíquotas do roteiro: o "antes" do custo de opinião na primeira semana da crise (B4). */
export const CRISIS_TAX_RATES = { income_tax_bps: CRISIS_INCOME_TAX_BPS, consumption_tax_bps: CRISIS_CONSUMPTION_TAX_BPS } as const;
export const CRISIS_SHARES_BPS: Record<Area, number> = { security: 2609, health: 2826, education: 2464, infrastructure: 2101 };

/**
 * Proporções do roteiro, em décimos de milhão sobre a receita semanal (93 = $ 9,3 mi): custeio 13,8;
 * caixa -18; dívida 620; fornecedores vencidos 11; folha atrasada 2,2; limite do cheque especial 25.
 */
export const CRISIS_SCALE = { revenue: 93, spending: 138, cash: 180, debt: 6200, suppliers: 110, payroll: 22, overdraft: 250 } as const;
export const PAYROLL_SHARE_BPS = 6000;
export const SEED_BOND_RATE_BPS = 45;
export const SEED_PAYROLL_LATE_DAYS = 9;
export const SEED_SUPPLIER_LATE_DAYS = 15;
export const REVIEW_FIRST_DAYS = 12;
export const REVIEW_EVERY_DAYS = 14;
/**
 * Atraso de folha (dias) a partir do qual a aprovação cai (gancho mínimo de penalidade). Conta só o
 * atraso do governo do jogador: a partir do início da primeira semana da crise (o atraso herdado
 * do seed já está na pesquisa). Pagar a folha herdada no primeiro fechamento não custa aprovação.
 */
export const PAYROLL_PENALTY_DAYS = 8;

/**
 * Resposta da base ao imposto no modo crise (revisão do PR 113, B3): acima da alíquota do roteiro
 * (renda 14%, consumo 12%), a base encolhe com o QUADRADO da alta: fator = 1 − 16 × alta²
 * (alta em fração), com piso de 25%. Calibrada no K15-A: consumo de 12% para 17% derruba o consumo
 * em 4% (16 × 0,05² = 0,04). A receita tem pico perto de 23% (curva de Laffer): de 12% a 17% ela sobe,
 * no teto de 40% ela cai abaixo da de hoje. Alíquota abaixo da referência não aumenta a base.
 */
export const TAX_BASE_CURVE = 16;
export const TAX_BASE_FLOOR_BPS = 2_500;

/** Fator (bps) da base com a alíquota `rateBps` sobre a de referência. */
export function taxBaseFactorBps(rateBps: number, refBps: number): number {
  const d = Math.max(0, rateBps - refBps);
  return Math.max(TAX_BASE_FLOOR_BPS, 10_000 - Math.floor((TAX_BASE_CURVE * d * d) / 10_000));
}

/** Alíquota de referência do roteiro para o imposto (a curva da base parte dela). */
export const crisisTaxRefBps = (tax: 'income' | 'consumption'): number => (tax === 'income' ? CRISIS_INCOME_TAX_BPS : CRISIS_CONSUMPTION_TAX_BPS);

/**
 * Base sem resposta ao imposto (revisão do PR 113, B5 e B6): a base gravada numa semana da crise já
 * respondeu à alíquota daquela semana, então volta ao que seria na alíquota de referência. Semana
 * antes da crise: a base não respondeu e fica como está.
 */
export function unresponsiveTaxBase(tax: 'income' | 'consumption', base: number, baseRateBps: number, baseWeek: string, firstWeek: string): number {
  return baseWeek >= firstWeek ? mulDiv(base, 10_000, taxBaseFactorBps(baseRateBps, crisisTaxRefBps(tax))) : base;
}

/** As bases de consumo e renda de uma região depois da resposta ao imposto (só no modo crise). */
export function taxResponsiveBases(
  bases: { consumption: number; income: number },
  rates: { consumption_tax_bps: number; income_tax_bps: number },
): { consumption: number; income: number; consumption_factor_bps: number; income_factor_bps: number } {
  const cf = taxBaseFactorBps(rates.consumption_tax_bps, CRISIS_CONSUMPTION_TAX_BPS);
  const inf = taxBaseFactorBps(rates.income_tax_bps, CRISIS_INCOME_TAX_BPS);
  return { consumption: applyBps(bases.consumption, cf), income: applyBps(bases.income, inf), consumption_factor_bps: cf, income_factor_bps: inf };
}

/**
 * Custo de opinião de mudar o imposto (B3), em milipontos por ponto percentual, por faixa: o consumo
 * pesa mais na renda baixa (K15-A: +5 pp no consumo = −5 na renda baixa), a renda pesa mais na média
 * e na alta. Cobrado na semana em que a alíquota muda; baixar o imposto devolve metade. O que não
 * fecha ponto inteiro fica pendente (milipontos) para a semana seguinte (B4): subir aos poucos custa
 * o mesmo que subir de uma vez.
 */
export const TAX_OPINION_MILLI_PER_PP: Record<'consumption' | 'income', Record<'low' | 'mid' | 'high', number>> = {
  consumption: { low: 1000, mid: 600, high: 300 },
  income: { low: 300, mid: 800, high: 1000 },
};

export type BandMilli = Record<'low' | 'mid' | 'high', number>;
const BANDS = ['low', 'mid', 'high'] as const;

/** Milipontos de aprovação (com sinal) por faixa pela mudança de alíquota de uma semana para a outra. */
export function taxOpinionMilli(
  prev: { consumption_tax_bps: number; income_tax_bps: number },
  next: { consumption_tax_bps: number; income_tax_bps: number },
): BandMilli {
  const out = { low: 0, mid: 0, high: 0 };
  for (const band of ['low', 'mid', 'high'] as const) {
    let milli = 0;
    for (const [tax, d] of [
      ['consumption', next.consumption_tax_bps - prev.consumption_tax_bps],
      ['income', next.income_tax_bps - prev.income_tax_bps],
    ] as const) {
      const cost = Math.floor((TAX_OPINION_MILLI_PER_PP[tax][band] * Math.abs(d)) / 100);
      milli += d > 0 ? -cost : Math.floor(cost / 2);
    }
    out[band] = milli;
  }
  return out;
}

/**
 * Divide o custo acumulado (pendente + desta semana) em pontos inteiros, que a pesquisa aplica, e o
 * resto em milipontos, que fica para a seguinte (trunca para zero: o resto tem o sinal do custo).
 */
export function splitTaxMilli(total: BandMilli): { points: BandMilli; rest: BandMilli } {
  const points = { low: 0, mid: 0, high: 0 };
  const rest = { low: 0, mid: 0, high: 0 };
  for (const b of BANDS) {
    points[b] = tdiv(total[b], 1000) + 0;
    rest[b] = total[b] - points[b] * 1000 + 0;
  }
  return { points, rest };
}

const addMilli = (a: BandMilli, b: BandMilli): BandMilli => ({ low: a.low + b.low, mid: a.mid + b.mid, high: a.high + b.high });
const anyMilli = (a: BandMilli) => BANDS.some((b) => a[b] !== 0);

/**
 * O custo de opinião ainda pendente (imposto ou contingenciamento) da última semana fechada em crise
 * antes de `week`. Semana sem o registro: nada pendente.
 */
async function pendingMilli(client: Db, week: string, key: 'tax_opinion' | 'freeze_opinion'): Promise<BandMilli> {
  const { rows } = await client.query<{ p: Partial<BandMilli> | null }>(
    `SELECT detail->$2->'pending_milli' AS p FROM gov_crisis_weeks WHERE week < $1 ORDER BY week DESC LIMIT 1`,
    [week, key],
  );
  const p = rows[0]?.p ?? {};
  return { low: Number(p.low ?? 0), mid: Number(p.mid ?? 0), high: Number(p.high ?? 0) };
}

const DAY = 86_400_000;
type Db = Pick<PoolClient, 'query'>;

export const scaled = (revenue: number, n: number) => floor100(mulDiv(revenue, n, CRISIS_SCALE.revenue));

// --------------------------------------------------------------------------------------------
// Leituras
// --------------------------------------------------------------------------------------------

export interface CrisisMarker {
  first_week: string;
  revenue_ref_cents: number;
  overdraft_limit_cents: number;
  payroll_share_bps: number;
  opening_cents: number;
  virtual_time: Date;
}

export async function crisisMarker(client: Db): Promise<CrisisMarker | null> {
  const { rows } = await client.query<{
    first_week: string;
    revenue_ref_cents: string;
    overdraft_limit_cents: string;
    payroll_share_bps: number;
    opening_cents: string;
    virtual_time: Date;
  }>('SELECT first_week, revenue_ref_cents, overdraft_limit_cents, payroll_share_bps, opening_cents, virtual_time FROM gov_fiscal_crisis');
  const r = rows[0];
  return r
    ? {
        first_week: r.first_week,
        revenue_ref_cents: Number(r.revenue_ref_cents),
        overdraft_limit_cents: Number(r.overdraft_limit_cents),
        payroll_share_bps: r.payroll_share_bps,
        opening_cents: Number(r.opening_cents),
        virtual_time: r.virtual_time,
      }
    : null;
}

export interface Rating {
  review_no: number;
  grade: Grade;
  outlook: Outlook;
  fiscal_health: number;
  week: string;
  next_review_virtual: Date;
  /** Instante da revisão (do seed, na nota inicial). */
  virtual_time: Date;
}

export async function currentRating(client: Db): Promise<Rating | null> {
  const { rows } = await client.query<Rating>(
    'SELECT review_no, grade, outlook, fiscal_health, week, next_review_virtual, virtual_time FROM gov_credit_ratings ORDER BY id DESC LIMIT 1',
  );
  return rows[0] ?? null;
}

export interface Bond {
  id: number;
  series: string;
  principal_cents: number;
  rate_bps_week: number;
  issued_week: string;
}

/** Títulos em circulação até a semana `week` (inclusive). Sem resgate nesta versão. */
export async function bondsUpTo(client: Db, week: string | null): Promise<Bond[]> {
  const { rows } = await client.query<{ id: string; series: string; principal_cents: string; rate_bps_week: number; issued_week: string }>(
    `SELECT id, series, principal_cents, rate_bps_week, issued_week FROM gov_bonds WHERE $1::text IS NULL OR issued_week <= $1 ORDER BY id`,
    [week],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), principal_cents: Number(r.principal_cents) }));
}

export interface Payable {
  id: number;
  kind: 'payroll' | 'supplier';
  area: Area;
  week: string;
  amount_cents: number;
  due_virtual: Date;
}

export async function openPayables(client: Db): Promise<Payable[]> {
  const { rows } = await client.query<Payable & { id: string; amount_cents: string }>(
    `SELECT id, kind, area, week, amount_cents, due_virtual FROM gov_payables WHERE paid_virtual IS NULL
      ORDER BY CASE kind WHEN 'payroll' THEN 0 ELSE 1 END, due_virtual, id`,
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), amount_cents: Number(r.amount_cents) }));
}

export const daysLate = (due: Date, at: Date) => Math.max(0, Math.floor((at.getTime() - due.getTime()) / DAY));

export interface HealthInputs {
  cash_cents: number;
  debt_cents: number;
  /** Contas vencidas e não pagas (folha e fornecedores); a folha que ainda não venceu não entra. */
  arrears_cents: number;
  revenue_cents: number;
  /** Juros por semana do estoque (taxa gravada em cada título). */
  interest_cents: number;
  /** Custeio por semana (a lei vigente). */
  spending_cents: number;
  /** Maior atraso (dias) entre as contas vencidas e abertas. */
  payroll_late_days: number;
  supplier_late_days: number;
}

/** Leituras em bps da receita semanal: déficit (custeio + juros - receita), juros, estoque e atrasados. */
export interface FiscalRatios {
  deficit_bps: number;
  interest_bps: number;
  /** Estoque da dívida em semanas de receita × 10000 (66,7 semanas = 666.666). */
  debt_bps: number;
  arrears_bps: number;
  cash_neg_bps: number;
}

export function fiscalRatios(h: HealthInputs): FiscalRatios {
  const r = Math.max(1, h.revenue_cents);
  return {
    deficit_bps: tdiv(BigInt(h.spending_cents + h.interest_cents - h.revenue_cents) * 10_000n, r),
    interest_bps: mulDiv(h.interest_cents, 10_000, r),
    debt_bps: mulDiv(h.debt_cents, 10_000, r),
    arrears_bps: mulDiv(h.arrears_cents, 10_000, r),
    cash_neg_bps: mulDiv(Math.max(0, -h.cash_cents), 10_000, r),
  };
}

/** `max` pontos com x ≤ lo, zero com x ≥ hi, linear (truncado) entre os dois. */
function falling(x: number, lo: number, hi: number, max: number): number {
  if (x <= lo) return max;
  if (x >= hi) return 0;
  return max - mulDiv(x - lo, max, hi - lo);
}

export interface HealthParts {
  cash: number;
  arrears: number;
  deficit: number;
  interest: number;
  debt: number;
  grade: number;
  total: number;
}

/**
 * Índice de saúde fiscal (0 a 100), em seis partes:
 *  - caixa (0 a 10): 10 com saldo ≥ 0, zero com o negativo de 2 semanas de receita;
 *  - atrasados (0 a 10): zero com 2 semanas de receita vencidas;
 *  - déficit (0 a 25): 25 sem déficit, zero com déficit de 80% da receita;
 *  - juros (0 a 20): 20 até 10% da receita, zero com 36%;
 *  - estoque (0 a 15): 15 até 26 semanas de receita (meio ano), zero com 80;
 *  - nota (0 a 20): A 20, B+ 16, B 12, B- 8, C 4, D 0.
 * Liquidez vale no máximo 20: o dinheiro de um título paga atrasados e enche o caixa, mas o déficit,
 * os juros e o estoque pioram, e a nota cai. No estado inicial do roteiro: 1 + 3 + 1 + 5 + 4 + 8 = 22.
 */
export function healthParts(h: HealthInputs, grade: Grade): HealthParts {
  const q = fiscalRatios(h);
  const p = {
    cash: falling(q.cash_neg_bps, 0, 20_000, 10),
    arrears: falling(q.arrears_bps, 0, 20_000, 10),
    deficit: falling(q.deficit_bps, 0, 8_000, 25),
    interest: falling(q.interest_bps, 1_000, 3_600, 20),
    debt: falling(q.debt_bps, 260_000, 800_000, 15),
    grade: GRADE_PART[grade],
  };
  return { ...p, total: p.cash + p.arrears + p.deficit + p.interest + p.debt + p.grade };
}

/** Nota pelo primeiro limite (A, B+, B, B-, C) que a leitura não passa; acima do último, D. */
const gradeBy = (x: number, limits: readonly [number, number, number, number, number]): Grade => {
  const i = limits.findIndex((l) => x <= l);
  return GRADES[i < 0 ? 5 : i]!;
};
/** Déficit sobre a receita: superávit de 15% dá A; até 65% (o roteiro segura B- com o ajuste do K15) ainda B-; acima de 100%, D. */
export const DEFICIT_LIMITS_BPS = [-1_500, 0, 2_500, 6_500, 10_000] as const;
/** Juros sobre a receita: o estado inicial (30%) é B-; acima de 50%, D. */
export const INTEREST_LIMITS_BPS = [1_000, 1_800, 2_500, 3_500, 5_000] as const;
/** Estoque em semanas de receita (× 10000): o inicial (66,7) é B-; acima de 90 (≈ $ 840 mi no roteiro), D. */
export const DEBT_LIMITS_BPS = [260_000, 400_000, 550_000, 700_000, 900_000] as const;

export interface TargetReads {
  deficit: Grade;
  interest: Grade;
  debt: Grade;
  liquidity: Grade;
  target: Grade;
}

/**
 * Nota-alvo: a PIOR das quatro leituras. Liquidez: D com folha 45 dias atrasada ou 6 semanas de
 * receita vencidas; C com folha mais de 14 dias atrasada, fornecedor mais de 30 dias (K14-A) ou 2
 * semanas de receita vencidas; B com qualquer atrasado; A sem atrasado.
 */
export function targetGrade(h: HealthInputs): TargetReads {
  const q = fiscalRatios(h);
  const liquidity: Grade =
    h.payroll_late_days >= 45 || q.arrears_bps >= 60_000
      ? 'D'
      : h.payroll_late_days > 14 || h.supplier_late_days > 30 || q.arrears_bps > 20_000
        ? 'C'
        : h.arrears_cents > 0
          ? 'B'
          : 'A';
  const reads = {
    deficit: gradeBy(q.deficit_bps, DEFICIT_LIMITS_BPS),
    interest: gradeBy(q.interest_bps, INTEREST_LIMITS_BPS),
    debt: gradeBy(q.debt_bps, DEBT_LIMITS_BPS),
    liquidity,
  };
  const worst = Math.max(...Object.values(reads).map((g) => GRADES.indexOf(g)));
  return { ...reads, target: GRADES[worst]! };
}

/** Revisão: a nota anda no máximo um degrau em direção ao alvo; a perspectiva aponta o que falta. */
export function reviewGrade(current: Grade, target: Grade): { grade: Grade; outlook: Outlook } {
  const ci = GRADES.indexOf(current);
  const ti = GRADES.indexOf(target);
  const ni = ti < ci ? ci - 1 : ti > ci ? ci + 1 : ci;
  const grade = GRADES[ni]!;
  return { grade, outlook: ti < ni ? 'positive' : ti > ni ? 'negative' : 'stable' };
}

export const marketRateBps = (r: Pick<Rating, 'grade' | 'outlook'>) => GRADE_RATE_BPS[r.grade] + (r.outlook === 'negative' ? NEGATIVE_OUTLOOK_BPS : 0);

/** Teto da soma emitida entre duas revisões (centavos, múltiplo de 100): semanas de receita pela nota. */
export const issueCapCents = (grade: Grade, revenueCents: number) => floor100(Math.max(0, revenueCents) * ISSUE_CAP_WEEKS[grade]);

export interface CrisisState {
  marker: CrisisMarker;
  rating: Rating | null;
  cash_cents: number;
  debt_cents: number;
  interest_week_cents: number;
  avg_rate_bps: number;
  /** Custeio da semana corrente já sem o contingenciamento; `frozen_cents` é o que ficou congelado. */
  spending_cents: number;
  frozen_cents: number;
  /** Custeio + juros - receita, por semana (positivo = déficit). */
  deficit_cents: number;
  /** Folha aberta (vencida ou não) e a parte já vencida. */
  payroll_open_cents: number;
  payroll_overdue_cents: number;
  supplier_open_cents: number;
  supplier_overdue_cents: number;
  payroll_max_days: number;
  supplier_max_days: number;
  revenue_cents: number;
  health: number;
  parts: HealthParts;
  reads: TargetReads;
  /** Soma emitida desde a última revisão e o teto da nota atual (0 com D). */
  issued_since_review_cents: number;
  issue_cap_cents: number;
}

/**
 * Custeio semanal da lei vigente na semana `week`, menos o contingenciamento vigente nela (o que o
 * fechamento de fato transforma em contas a pagar) e o valor congelado.
 */
async function spendingFor(client: Db, week: string): Promise<{ spending: number; frozen: number }> {
  const { rows } = await client.query<{ s: string; shares_bps: Record<Area, number> }>(
    'SELECT spending_weekly_cents AS s, shares_bps FROM fiscal_params WHERE valid_from_week <= $1 ORDER BY id DESC LIMIT 1',
    [week],
  );
  const r = rows[0];
  if (!r) return { spending: 0, frozen: 0 };
  const total = Number(r.s);
  const frozen = sumAreas(frozenOf(Object.fromEntries(AREAS.map((a) => [a, applyBps(total, r.shares_bps[a])])) as Record<Area, number>, await freezeFor(client, week)));
  return { spending: total - frozen, frozen };
}

/** Soma emitida (fora o estoque do seed) desde a revisão em vigor. */
async function issuedSince(client: Db, rating: Rating): Promise<number> {
  const { rows } = await client.query<{ s: string }>(
    `SELECT coalesce(sum(principal_cents), 0) AS s FROM gov_bonds WHERE series <> 'seed' AND issued_virtual >= $1`,
    [rating.virtual_time],
  );
  return Number(rows[0]!.s);
}

/** Retrato da crise agora (só SELECT; o painel usa). Null sem o marcador. */
export async function crisisState(client: Db, at: Date): Promise<CrisisState | null> {
  const marker = await crisisMarker(client);
  if (!marker) return null;
  const rating = await currentRating(client);
  const cash = (await treasuryBalance(client)).balance;
  const bonds = await bondsUpTo(client, null);
  const debt = bonds.reduce((s, b) => s + b.principal_cents, 0);
  const interest = bonds.reduce((s, b) => s + applyBps(b.principal_cents, b.rate_bps_week), 0);
  const weighted = bonds.reduce((s, b) => s + BigInt(b.principal_cents) * BigInt(b.rate_bps_week), 0n);
  const open = await openPayables(client);
  let payroll = 0;
  let payrollDue = 0;
  let supplier = 0;
  let overdue = 0;
  let pDays = 0;
  let sDays = 0;
  for (const p of open) {
    const due = p.due_virtual.getTime() <= at.getTime();
    const d = daysLate(p.due_virtual, at);
    if (p.kind === 'payroll') {
      payroll += p.amount_cents;
      if (due) payrollDue += p.amount_cents;
      pDays = Math.max(pDays, d);
    } else {
      supplier += p.amount_cents;
      if (due) overdue += p.amount_cents;
      sDays = Math.max(sDays, d);
    }
  }
  const revenue = await lastRevenue(client, marker);
  const now = weekOf(at).period;
  const { spending, frozen } = await spendingFor(client, now > marker.first_week ? now : marker.first_week);
  const inputs: HealthInputs = {
    cash_cents: cash,
    debt_cents: debt,
    arrears_cents: payrollDue + overdue,
    revenue_cents: revenue,
    interest_cents: interest,
    spending_cents: spending,
    payroll_late_days: pDays,
    supplier_late_days: sDays,
  };
  const parts = healthParts(inputs, rating?.grade ?? 'B-');
  return {
    marker,
    rating,
    cash_cents: cash,
    debt_cents: debt,
    interest_week_cents: interest,
    avg_rate_bps: debt > 0 ? Number(weighted / BigInt(debt)) : 0,
    spending_cents: spending,
    frozen_cents: frozen,
    deficit_cents: spending + interest - revenue,
    payroll_open_cents: payroll,
    payroll_overdue_cents: payrollDue,
    supplier_open_cents: supplier,
    supplier_overdue_cents: overdue,
    payroll_max_days: pDays,
    supplier_max_days: sDays,
    revenue_cents: revenue,
    health: parts.total,
    parts,
    reads: targetGrade(inputs),
    issued_since_review_cents: rating ? await issuedSince(client, rating) : 0,
    issue_cap_cents: rating ? issueCapCents(rating.grade, revenue) : 0,
  };
}

/** Receita das coortes da última semana fechada em modo crise; antes disso, a de referência do seed. */
async function lastRevenue(client: Db, marker: CrisisMarker): Promise<number> {
  const { rows } = await client.query<{ revenue: string | null }>(
    `SELECT (detail->>'revenue') AS revenue FROM gov_crisis_weeks ORDER BY week DESC LIMIT 1`,
  );
  const r = Number(rows[0]?.revenue ?? 0);
  return r > 0 ? r : marker.revenue_ref_cents;
}

// --------------------------------------------------------------------------------------------
// Seed do estado inicial (idempotente pelo marcador gov_fiscal_crisis)
// --------------------------------------------------------------------------------------------

export interface CrisisSeedReport {
  already: boolean;
  skipped?: 'no_government';
  first_week?: string;
  revenue_ref_cents?: number;
  opening_cents?: number;
  /** Saldo do tesouro antes do seed e as linhas de fiscal_params que a crise passa a cobrir. */
  previous_balance_cents?: number;
  shadowed_fiscal_params?: number;
}

/** Há crise semeada (o marcador existe)? Uma leitura só, para o boot. */
export async function crisisSeeded(client: Db): Promise<boolean> {
  return (await client.query('SELECT 1 FROM gov_fiscal_crisis LIMIT 1')).rows.length > 0;
}

/** Receita semanal do modelo com as alíquotas da crise: as coortes atuais, como o gasto_seed. */
export async function modelWeeklyRevenue(client: Db, o: GovOptions): Promise<number> {
  let revenue = 0;
  for (const r of MUNICIPALITIES) {
    const b = cohortBases(r, await currentCells(client, r), o);
    revenue += applyBps(b.consumption, CRISIS_CONSUMPTION_TAX_BPS) + applyBps(b.income, CRISIS_INCOME_TAX_BPS);
  }
  return revenue;
}

/** Divide `total` (múltiplo de 100) pelas fatias, em múltiplos de 100; o resto fica na última. */
function splitByShares(total: number, shares: Array<[Area, number]>): Array<[Area, number]> {
  const out: Array<[Area, number]> = [];
  let left = total;
  shares.forEach(([a, s], i) => {
    const v = i === shares.length - 1 ? left : applyBps(total, s);
    left -= v;
    out.push([a, v]);
  });
  return out;
}

/**
 * Semeia o estado inicial da crise, uma vez (o marcador fica com os valores semeados). Exige o
 * governo semeado (fiscal_params). Grava, com a causa seed:gov:crisis:
 *  - a linha de fiscal_params da crise (alíquotas 14%/12%, custeio e fatias do roteiro), valendo da
 *    semana seguinte (a primeira semana em modo crise);
 *  - o caixa inicial: `gov:opening:<primeira semana>:cash` leva o saldo a -caixa do roteiro;
 *  - o título do estoque inicial (série `seed`, 0,45% por semana), sem lançamento (dívida antiga);
 *  - os atrasados: folha de saúde e segurança com 9 dias e fornecedores das quatro áreas com 15;
 *  - a nota inicial B- com perspectiva negativa e saúde fiscal 22; revisão em 12 dias;
 *  - o alerta `gov.fiscal_crisis_seeded`: o saldo anterior do tesouro, o `opening` lançado e as
 *    linhas de fiscal_params que a linha da crise passa a cobrir (lei ou decreto aprovado antes do
 *    seed e valendo da primeira semana da crise em diante deixa de valer: a crise é a lei nova).
 */
export async function seedFiscalCrisis(pool: Pool, o: GovOptions): Promise<CrisisSeedReport> {
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:treasury'))`);
    if (await crisisMarker(client)) return { already: true };
    const fiscal = await client.query('SELECT 1 FROM fiscal_params LIMIT 1');
    if (!fiscal.rows[0]) return { already: false, skipped: 'no_government' };
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:fiscal_params'))`);

    const vt = await worldVirtualTime(client);
    const seedWeek = weekOf(vt);
    const firstWeek = nextWeek(seedWeek).period;
    const revenue = await modelWeeklyRevenue(client, o);
    if (revenue <= 0) throw new Error('crise fiscal: receita do modelo zero (sem coortes)');
    const spending = scaled(revenue, CRISIS_SCALE.spending);
    const cashTarget = scaled(revenue, CRISIS_SCALE.cash);
    const debt = scaled(revenue, CRISIS_SCALE.debt);
    const suppliers = scaled(revenue, CRISIS_SCALE.suppliers);
    const payroll = scaled(revenue, CRISIS_SCALE.payroll);
    const overdraft = scaled(revenue, CRISIS_SCALE.overdraft);

    const shadowed = (
      await client.query<{ id: string; valid_from_week: string; caused_by: string }>(
        'SELECT id, valid_from_week, caused_by FROM fiscal_params WHERE valid_from_week >= $1 ORDER BY id',
        [firstWeek],
      )
    ).rows.map((r) => ({ id: Number(r.id), valid_from_week: r.valid_from_week, caused_by: r.caused_by }));
    await client.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [firstWeek, CRISIS_INCOME_TAX_BPS, CRISIS_CONSUMPTION_TAX_BPS, spending, JSON.stringify(CRISIS_SHARES_BPS), CRISIS_CAUSE],
    );

    const treasury = await treasuryAccountId(client);
    const balance = Number((await getBalance(client, { account_id: treasury })).balance_cents);
    const opening = Math.max(0, balance + cashTarget);
    if (opening > 0) {
      await sinkToWorld(client, {
        idempotency_key: `gov:opening:${firstWeek}:cash`,
        description: 'Caixa inicial do estado quebrado (roteiro v1, §2)',
        caused_by: CRISIS_CAUSE,
        virtual_time: vt,
        account: { account_id: treasury },
        amount_cents: opening,
      });
    }

    await client.query(
      `INSERT INTO gov_bonds (series, principal_cents, rate_bps_week, grade, issued_week, issued_virtual, caused_by)
       VALUES ('seed', $1, $2, 'B-', $3, $4, $5)`,
      [debt, SEED_BOND_RATE_BPS, seedWeek.period, vt, CRISIS_CAUSE],
    );

    // Folha atrasada: saúde e segurança, na proporção do custeio das duas (3,9 : 3,6).
    const payrollHealth = floor100(mulDiv(payroll, 39, 75));
    const late: Array<{ kind: 'payroll' | 'supplier'; area: Area; amount: number; days: number }> = [
      { kind: 'payroll', area: 'health', amount: payrollHealth, days: SEED_PAYROLL_LATE_DAYS },
      { kind: 'payroll', area: 'security', amount: payroll - payrollHealth, days: SEED_PAYROLL_LATE_DAYS },
      ...splitByShares(
        suppliers,
        AREAS.map((a) => [a, CRISIS_SHARES_BPS[a]] as [Area, number]),
      ).map(([area, amount]) => ({ kind: 'supplier' as const, area, amount, days: SEED_SUPPLIER_LATE_DAYS })),
    ];
    for (const p of late) {
      if (p.amount <= 0) continue;
      await client.query(
        `INSERT INTO gov_payables (kind, area, week, amount_cents, due_virtual, caused_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [p.kind, p.area, seedWeek.period, p.amount, new Date(vt.getTime() - p.days * DAY), CRISIS_CAUSE],
      );
    }

    const inputs: HealthInputs = {
      cash_cents: -cashTarget,
      debt_cents: debt,
      arrears_cents: payroll + suppliers,
      revenue_cents: revenue,
      interest_cents: applyBps(debt, SEED_BOND_RATE_BPS),
      spending_cents: spending,
      payroll_late_days: SEED_PAYROLL_LATE_DAYS,
      supplier_late_days: SEED_SUPPLIER_LATE_DAYS,
    };
    const health = healthParts(inputs, 'B-');
    await client.query(
      `INSERT INTO gov_credit_ratings (review_no, grade, outlook, fiscal_health, week, next_review_virtual, inputs, virtual_time, caused_by)
       VALUES (0, 'B-', 'negative', $1, $2, $3, $4::jsonb, $5, $6)`,
      [
        health.total,
        seedWeek.period,
        new Date(vt.getTime() + REVIEW_FIRST_DAYS * DAY),
        JSON.stringify({ ...inputs, parts: health, reads: targetGrade(inputs), seed: true }),
        vt,
        CRISIS_CAUSE,
      ],
    );
    await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.fiscal_crisis_seeded', 'warning', $1, $2::jsonb)`, [
      CRISIS_CAUSE,
      JSON.stringify({ first_week: firstWeek, previous_balance_cents: balance, opening_cents: opening, cash_cents: -cashTarget, shadowed_fiscal_params: shadowed }),
    ]);

    await client.query(
      `INSERT INTO gov_fiscal_crisis (first_week, revenue_ref_cents, overdraft_limit_cents, payroll_share_bps, opening_cents, detail, virtual_time, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        firstWeek,
        revenue,
        overdraft,
        PAYROLL_SHARE_BPS,
        opening,
        JSON.stringify({ scale: CRISIS_SCALE, spending_weekly_cents: spending, cash_cents: -cashTarget, debt_cents: debt, suppliers_cents: suppliers, payroll_cents: payroll, seed_week: seedWeek.period }),
        vt,
        CRISIS_CAUSE,
      ],
    );
    return {
      already: false,
      first_week: firstWeek,
      revenue_ref_cents: revenue,
      opening_cents: opening,
      previous_balance_cents: balance,
      shadowed_fiscal_params: shadowed.length,
    };
  });
}

// --------------------------------------------------------------------------------------------
// Fechamento da semana em modo crise (chamado pelo closeTreasuryWeek, na mesma transação)
// --------------------------------------------------------------------------------------------

export interface CrisisPenalty {
  kind: 'payroll_late' | 'supplier_late' | 'tax_change' | 'budget_freeze';
  /**
   * tax_change e budget_freeze: pontos de aprovação por faixa (com sinal): os inteiros do custo
   * acumulado (splitTaxMilli). budget_freeze vem em TODA semana com área congelada (mesmo com zero
   * pontos): é o que diz ao gancho que a recuperação ainda não começou.
   */
  points_by_band?: Record<'low' | 'mid' | 'high', number>;
  /**
   * Folha: o atraso do governo do jogador (contado do início da primeira semana da crise, ver
   * PAYROLL_PENALTY_DAYS). Fornecedor: o atraso total.
   */
  days: number;
  amount_cents: number;
}

/**
 * Afinidade das leis da Leva 1 (ADR 0014 §4.5) por município e faixa, em milipontos: `total` com o
 * teto (AFF_CAP), `sum` antes do teto e `parts` por parâmetro. Quem calcula é o tesouro
 * (policyReaders.affinityByRegion), com os valores vigentes na semana da pesquisa.
 */
export type AffinityCells = Record<string, Record<'low' | 'mid' | 'high', { total: number; sum: number; parts: Record<string, number> }>>;

/** Gancho das penalidades do atraso (a parte seguinte do roteiro liga serviços, greve, etc.). */
export type CrisisPenaltyHook = (
  client: PoolClient,
  ctx: { week: string; vt: Date; penalties: CrisisPenalty[]; affinity?: AffinityCells },
) => Promise<Record<string, unknown> | void>;

/**
 * Efeito mínimo na aprovação, "entre servidores" (roteiro §10.1 item 1): com a folha atrasada 8 dias
 * ou mais pelo governo do jogador (aberta, ou paga atrasada nesta semana), a pesquisa da semana
 * repete a última de cada região e faixa menos 1 ponto por semana de atraso (no máximo 3), pesado
 * pela presença de servidores na faixa (SERVANT_WEIGHT_BPS: média inteira, baixa metade, alta nada).
 *
 * Hoje o fechamento da crise é o único escritor semanal de `opinion_snapshots`. Se a semana já tiver
 * pesquisa (uma pesquisa semanal de verdade que rodou antes), a penalidade NÃO é aplicada em silêncio
 * por cima: nada é gravado e fica o alerta `gov.crisis_penalty_not_applied` (a pesquisa semanal,
 * quando existir, deve somar o termo da crise: crisis_penalty_points por faixa).
 *
 * Contingenciamento (`budget_freeze`, freeze.ts): com área congelada na semana, a pesquisa também
 * tira os pontos inteiros do custo do congelamento (crisis_freeze, ≤ 0). Metade do que ele tirou
 * (arredondada para cima) fica em freeze_owed e volta 1 ponto por semana a partir da primeira semana
 * sem nada congelado; a outra metade não volta (o serviço que faltou não volta).
 */
export const approvalPenalty: CrisisPenaltyHook = async (client, { week, penalties, affinity }) => {
  const payroll = penalties.find((p) => p.kind === 'payroll_late');
  const tax = penalties.find((p) => p.kind === 'tax_change')?.points_by_band ?? null;
  const freeze = penalties.find((p) => p.kind === 'budget_freeze');
  const freezePts = freeze?.points_by_band ?? null;
  const points = payroll && payroll.days >= PAYROLL_PENALTY_DAYS ? Math.min(3, Math.floor(payroll.days / 7)) : 0;
  const byBand = Object.fromEntries(Object.entries(SERVANT_WEIGHT_BPS).map(([b, w]) => [b, Math.floor((points * w) / 10_000)])) as Record<'low' | 'mid' | 'high', number>;
  const taxOn = tax !== null && Object.values(tax).some((v) => v !== 0);
  const freezeOn = freezePts !== null && Object.values(freezePts).some((v) => v !== 0);
  // Quantas células da última pesquisa ainda têm algo a devolver (crisis_owed ou freeze_owed).
  const owing = async (key: 'crisis_owed' | 'freeze_owed') =>
    Number(
      (
        await client.query<{ n: string }>(
          `SELECT count(*) AS n FROM (SELECT DISTINCT ON (region_code, income_band) inputs FROM opinion_snapshots WHERE week < $1
              ORDER BY region_code, income_band, week DESC) l WHERE coalesce((l.inputs->>$2)::int, 0) > 0`,
          [week, key],
        )
      ).rows[0]!.n,
    );
  // Folha em dia (nenhum atraso nesta semana): a pesquisa devolve 1 ponto por semana do que a folha
  // atrasada tirou (crisis_owed, levado de pesquisa em pesquisa pelo próprio fechamento). O mesmo
  // para o contingenciamento, na primeira semana sem nada congelado (freeze_owed).
  const recovering = !payroll;
  const owed = recovering ? await owing('crisis_owed') : 0;
  const freezeRecovering = !freeze;
  const freezeOwed = freezeRecovering ? await owing('freeze_owed') : 0;
  // Afinidade das leis (ADR 0014 §4.5): a pesquisa soma a variação dos pontos inteiros da afinidade
  // (a de agora menos a gravada na última). Conta enquanto alguma célula tem afinidade, agora ou antes.
  const affOn =
    affinity !== undefined &&
    (Object.values(affinity).some((r) => Object.values(r).some((c) => c.total !== 0)) ||
      Number(
        (
          await client.query<{ n: string }>(
            `SELECT count(*) AS n FROM (SELECT DISTINCT ON (region_code, income_band) inputs FROM opinion_snapshots WHERE week < $1
                ORDER BY region_code, income_band, week DESC) l WHERE coalesce((l.inputs->>'affinity')::int, 0) <> 0`,
            [week],
          )
        ).rows[0]!.n,
      ) > 0);
  if (points === 0 && !taxOn && owed === 0 && !freezeOn && freezeOwed === 0 && !affOn) return;
  const effect = (extra: Record<string, unknown>) => ({
    approval_points: -points,
    by_band: byBand,
    ...(taxOn ? { tax_by_band: tax } : {}),
    ...(owed > 0 ? { recovering: owed } : {}),
    ...(freezeOn ? { freeze_by_band: freezePts } : {}),
    ...(freezeOwed > 0 ? { freeze_recovering: freezeOwed } : {}),
    ...(affOn ? { affinity: true } : {}),
    ...extra,
  });
  const existing = Number((await client.query<{ n: string }>('SELECT count(*) AS n FROM opinion_snapshots WHERE week = $1', [week])).rows[0]!.n);
  if (existing > 0) {
    await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.crisis_penalty_not_applied', 'warning', $1, $2::jsonb)`, [
      `tick:gov:${week}`,
      JSON.stringify({ week, points, by_band: byBand, ...(taxOn ? { tax_by_band: tax } : {}), ...(freezeOn ? { freeze_by_band: freezePts } : {}), existing }),
    ]);
    return effect({ snapshots: 0, skipped_existing: existing });
  }
  // Por faixa: a pesquisa anterior, menos a folha atrasada, mais o que volta (folha em dia), mais a
  // mudança do imposto, mais o contingenciamento (≤ 0) e o que volta dele. crisis_owed acumula o que a
  // folha tirou e ainda não voltou; freeze_owed, a metade do contingenciamento que ainda volta.
  const r = await client.query(
    `WITH last AS (
       SELECT DISTINCT ON (region_code, income_band) region_code, income_band, week, approval, rules_version,
              coalesce((inputs->>'crisis_owed')::int, 0) AS owed,
              coalesce((inputs->>'freeze_owed')::int, 0) AS fowed,
              coalesce((inputs->>'affinity')::int, 0) AS aprev
         FROM opinion_snapshots WHERE week < $1
        ORDER BY region_code, income_band, week DESC
     ), step AS (
       SELECT l.*, ($2::jsonb->>income_band)::int AS pen,
              CASE WHEN $5::boolean THEN least(1, owed) ELSE 0 END AS back,
              coalesce(($6::jsonb->>income_band)::int, 0) AS tax,
              least(0, coalesce(($7::jsonb->>income_band)::int, 0)) AS frz,
              CASE WHEN $8::boolean THEN least(1, fowed) ELSE 0 END AS fback,
              CASE WHEN $9::jsonb IS NULL THEN aprev ELSE coalesce(($9::jsonb->region_code->income_band->>'total')::int, 0) END AS aff,
              $9::jsonb->region_code->income_band AS acell
         FROM last l
     )
     INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
     SELECT region_code, income_band, $1,
            greatest(-100, least(100, approval - pen + back + tax + frz + fback + aff / 1000 - aprev / 1000)),
            jsonb_build_object('from_week', week, 'crisis_payroll_days_late', $3::int, 'crisis_penalty', pen,
                               'crisis_owed', owed + pen - back, 'crisis_recovered', back, 'crisis_tax', tax,
                               'crisis_freeze', frz, 'freeze_owed', fowed + (1 - frz) / 2 - fback, 'freeze_recovered', fback)
              || CASE WHEN aff <> 0 OR aprev <> 0 OR acell IS NOT NULL
                      THEN jsonb_build_object('affinity', aff, 'affinity_points', aff / 1000 - aprev / 1000)
                           || CASE WHEN acell IS NOT NULL THEN jsonb_build_object('affinity_sum', acell->'sum', 'affinity_parts', acell->'parts') ELSE '{}'::jsonb END
                      ELSE '{}'::jsonb END,
            rules_version, $4
       FROM step`,
    [
      week,
      JSON.stringify(byBand),
      payroll?.days ?? 0,
      `tick:gov:${week}`,
      recovering,
      JSON.stringify(tax ?? {}),
      JSON.stringify(freezePts ?? {}),
      freezeRecovering,
      affOn ? JSON.stringify(affinity) : null,
    ],
  );
  return effect({ snapshots: r.rowCount ?? 0 });
};

export interface CrisisWeekSummary {
  revenue: number;
  interest: number;
  bonds_cash: number;
  paid: number[];
  paid_cents: number;
  /** Folha aberta no fechamento (vencida ou ainda antes do dia de pagamento) e a parte vencida. */
  open_payroll_cents: number;
  payroll_overdue_cents: number;
  open_supplier_cents: number;
  /** Maior atraso (dias) das contas que ficaram abertas no fechamento. */
  payroll_max_days: number;
  supplier_max_days: number;
  /** Maior atraso (dias) das contas pagas neste fechamento (pagas depois do vencimento). */
  payroll_paid_late_days: number;
  supplier_paid_late_days: number;
  /** Atraso de folha do governo do jogador (desde o início da primeira semana da crise). */
  payroll_penalty_days: number;
  balance: number;
  health: number;
  health_parts?: HealthParts;
  reads?: TargetReads;
  penalties: CrisisPenalty[];
  penalty_effect?: Record<string, unknown>;
  /**
   * Custo de opinião do imposto (B4), em milipontos por faixa: o que veio pendente, o desta semana, os
   * pontos que a pesquisa aplicou e o que fica para a seguinte (tudo, se a semana já tinha pesquisa).
   */
  tax_opinion?: { carried_milli: BandMilli; delta_milli: BandMilli; points: BandMilli; applied: boolean; pending_milli: BandMilli };
  /**
   * Custo de opinião do contingenciamento (freeze.ts), só nas semanas com área congelada: os bps
   * congelados, o valor que ficou no tesouro e os milipontos como no imposto (o resto que não fecha
   * ponto passa para a semana seguinte enquanto houver congelamento).
   */
  freeze_opinion?: {
    frozen_bps: FreezeBps;
    frozen_cents: number;
    carried_milli: BandMilli;
    delta_milli: BandMilli;
    points: BandMilli;
    applied: boolean;
    pending_milli: BandMilli;
  };
  /** Fator da base (Laffer) com as alíquotas da semana, para a E6 conferir a curva. */
  tax_base_factor_bps?: { consumption: number; income: number };
  review?: { review_no: number; grade: Grade; outlook: Outlook; target: Grade };
}

/** A semana contém o dia de pagamento (PAYDAY_DOM) de algum mês. */
export function isPaydayWeek(w: Week): boolean {
  const last = new Date(w.end.getTime() - 1);
  return [w.start, last].some((d) => {
    const p = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), PAYDAY_DOM);
    return p >= w.start.getTime() && p < w.end.getTime();
  });
}

/** Primeira semana de pagamento a partir de `w` (inclusive). */
export function paydayWeekFrom(w: Week): Week {
  let x = w;
  while (!isPaydayWeek(x)) x = nextWeek(x);
  return x;
}

export async function closeCrisisWeek(
  client: PoolClient,
  ctx: {
    w: Week;
    vt: Date;
    cause: string;
    treasury: string;
    revenue: number;
    spend: Record<Area, number>;
    marker: CrisisMarker;
    /** Alíquotas de W e da semana anterior (custo de opinião da mudança; na primeira semana da crise, o "antes" é CRISIS_TAX_RATES). */
    rates?: { now: { consumption_tax_bps: number; income_tax_bps: number }; prev: { consumption_tax_bps: number; income_tax_bps: number } | null };
    /** Contingenciamento vigente em W (freeze.ts): `spend` já vem sem ele; aqui entra o custo de opinião. */
    freeze?: FreezeBps;
    /** Valor congelado em W (o que ficou no tesouro), só para o registro da semana. */
    frozenCents?: number;
    /** Congelado de cada área em W: a folha é calculada sobre o gasto da lei (spend + congelado). */
    frozenByArea?: Record<Area, number>;
    /** Leis da Leva 1 ligadas: a afinidade de cada município e faixa em W (ADR 0014 §4.5). */
    affinity?: AffinityCells;
  },
  hook: CrisisPenaltyHook = approvalPenalty,
): Promise<CrisisWeekSummary> {
  const { w, vt, cause, treasury, marker } = ctx;
  const s: CrisisWeekSummary = {
    revenue: ctx.revenue,
    interest: 0,
    bonds_cash: 0,
    paid: [],
    paid_cents: 0,
    open_payroll_cents: 0,
    payroll_overdue_cents: 0,
    open_supplier_cents: 0,
    payroll_max_days: 0,
    supplier_max_days: 0,
    payroll_paid_late_days: 0,
    supplier_paid_late_days: 0,
    payroll_penalty_days: 0,
    balance: 0,
    health: 0,
    penalties: [],
  };
  const crisisStart = weekByPeriod(marker.first_week).start;
  const penaltyDays = (due: Date) => daysLate(due.getTime() > crisisStart.getTime() ? due : crisisStart, vt);
  const bonds = await bondsUpTo(client, w.period);
  // 2. Juros dos títulos anteriores à semana (sempre pagos: serviço da dívida).
  for (const b of bonds) {
    if (b.issued_week >= w.period) continue;
    const amount = applyBps(b.principal_cents, b.rate_bps_week);
    if (amount <= 0) continue;
    s.interest += amount;
    await sinkToWorld(client, {
      idempotency_key: `gov:interest:${w.period}:${b.id}`,
      description: `Juros do título ${b.series} (${w.period})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: amount,
    });
  }
  // 3. Títulos emitidos na semana: o dinheiro entra no fechamento.
  for (const b of bonds) {
    if (b.issued_week !== w.period) continue;
    s.bonds_cash += b.principal_cents;
    await issueFromWorld(client, {
      idempotency_key: `gov:bond:${w.period}:${b.series}`,
      description: `Emissão do título ${b.series} (${w.period})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: b.principal_cents,
    });
  }
  // 4. Custeio da semana vira contas a pagar por área: fornecedores vencem agora; a folha, no dia
  //    de pagamento do mês (o fechamento da semana que contém o dia PAYDAY_DOM). Contingenciamento
  //    não alcança a folha (despesa obrigatória, como na LRF): a folha é a parte da lei e o congelado
  //    sai só do fornecedor (o teto LW_GOV_FREEZE_MAX_BPS, até 40%, cabe nela).
  const payday = weekInstant(paydayWeekFrom(w));
  for (const a of AREAS) {
    const spend = ctx.spend[a];
    if (spend <= 0) continue;
    const payroll = Math.min(spend, applyBps(spend + (ctx.frozenByArea?.[a] ?? 0), marker.payroll_share_bps));
    for (const [kind, amount, due] of [['payroll', payroll, payday], ['supplier', spend - payroll, vt]] as const) {
      if (amount <= 0) continue;
      await client.query(
        `INSERT INTO gov_payables (kind, area, week, amount_cents, due_virtual, caused_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [kind, a, w.period, amount, due, cause],
      );
    }
  }
  // 5. Pagamentos do que já venceu: folha antes de fornecedor, a mais antiga primeiro; para na
  //    primeira que não cabe no limite do cheque especial (a fila não pula ninguém).
  let balance = Number((await getBalance(client, { account_id: treasury })).balance_cents);
  for (const p of await openPayables(client)) {
    if (p.due_virtual.getTime() > vt.getTime()) continue;
    if (balance - p.amount_cents < -marker.overdraft_limit_cents) break;
    await sinkToWorld(client, {
      idempotency_key: `gov:pay:${w.period}:${p.id}`,
      description: `Pagamento de ${p.kind === 'payroll' ? 'folha' : 'fornecedores'} de ${p.area} (${p.week})`,
      caused_by: cause,
      virtual_time: vt,
      account: { account_id: treasury },
      amount_cents: p.amount_cents,
    });
    await client.query(`UPDATE gov_payables SET paid_virtual = $2, paid_week = $3 WHERE id = $1`, [p.id, vt, w.period]);
    balance -= p.amount_cents;
    const late = daysLate(p.due_virtual, vt);
    if (p.kind === 'payroll') {
      s.payroll_paid_late_days = Math.max(s.payroll_paid_late_days, late);
      s.payroll_penalty_days = Math.max(s.payroll_penalty_days, penaltyDays(p.due_virtual));
    } else s.supplier_paid_late_days = Math.max(s.supplier_paid_late_days, late);
    s.paid.push(p.id);
    s.paid_cents += p.amount_cents;
  }
  s.balance = balance;
  for (const p of await openPayables(client)) {
    const overdue = p.due_virtual.getTime() <= vt.getTime();
    const d = daysLate(p.due_virtual, vt);
    if (p.kind === 'payroll') {
      s.open_payroll_cents += p.amount_cents;
      if (overdue) {
        s.payroll_overdue_cents += p.amount_cents;
        s.payroll_penalty_days = Math.max(s.payroll_penalty_days, penaltyDays(p.due_virtual));
      }
      s.payroll_max_days = Math.max(s.payroll_max_days, d);
    } else {
      s.open_supplier_cents += p.amount_cents;
      s.supplier_max_days = Math.max(s.supplier_max_days, d);
    }
  }
  // 7. Penalidades (gancho): o maior atraso da semana, de conta aberta ou paga atrasada agora.
  const supplierDays = Math.max(s.supplier_max_days, s.supplier_paid_late_days);
  if (s.payroll_penalty_days > 0) s.penalties.push({ kind: 'payroll_late', days: s.payroll_penalty_days, amount_cents: s.payroll_overdue_cents });
  if (supplierDays > 0) s.penalties.push({ kind: 'supplier_late', days: supplierDays, amount_cents: s.open_supplier_cents });
  // Custo de opinião do imposto (B3, B4): em milipontos, somado ao que ficou pendente; a pesquisa leva
  // os pontos inteiros e o resto passa para a semana seguinte. Na primeira semana da crise o "antes" é
  // a alíquota do roteiro (14/12): a lei que já vale ali também custa.
  const before = w.period === marker.first_week ? CRISIS_TAX_RATES : (ctx.rates?.prev ?? null);
  const carried = await pendingMilli(client, w.period, 'tax_opinion');
  const delta = ctx.rates && before ? taxOpinionMilli(before, ctx.rates.now) : { low: 0, mid: 0, high: 0 };
  const taxTotal = addMilli(carried, delta);
  const taxSplit = splitTaxMilli(taxTotal);
  if (anyMilli(taxSplit.points)) s.penalties.push({ kind: 'tax_change', days: 0, amount_cents: 0, points_by_band: taxSplit.points });
  // Custo de opinião do contingenciamento (freeze.ts): toda semana com área congelada, na proporção do
  // corte e do peso da área em cada faixa; o resto em milipontos passa para a semana seguinte enquanto
  // houver congelamento. A penalidade vai mesmo com zero pontos: o gancho só devolve depois dela sumir.
  const freeze = ctx.freeze ?? NO_FREEZE;
  const frozenOn = anyFreeze(freeze);
  const freezeCarried = frozenOn ? await pendingMilli(client, w.period, 'freeze_opinion') : { low: 0, mid: 0, high: 0 };
  const freezeDelta = frozenOn ? freezeOpinionMilli(freeze) : { low: 0, mid: 0, high: 0 };
  const freezeTotal = addMilli(freezeCarried, freezeDelta);
  const freezeSplit = splitTaxMilli(freezeTotal);
  if (frozenOn) s.penalties.push({ kind: 'budget_freeze', days: 0, amount_cents: ctx.frozenCents ?? 0, points_by_band: freezeSplit.points });
  if (ctx.rates) {
    s.tax_base_factor_bps = {
      consumption: taxBaseFactorBps(ctx.rates.now.consumption_tax_bps, CRISIS_CONSUMPTION_TAX_BPS),
      income: taxBaseFactorBps(ctx.rates.now.income_tax_bps, CRISIS_INCOME_TAX_BPS),
    };
  }
  // O gancho roda toda semana: sem penalidade, ainda pode devolver o que a folha atrasada tirou.
  const effect = await hook(client, { week: w.period, vt, penalties: s.penalties, ...(ctx.affinity ? { affinity: ctx.affinity } : {}) });
  if (effect) s.penalty_effect = effect;
  if (anyMilli(taxTotal)) {
    // Semana que já tinha pesquisa: nada foi gravado, o custo inteiro fica pendente (não se perde).
    const applied = !(effect && 'skipped_existing' in effect);
    s.tax_opinion = { carried_milli: carried, delta_milli: delta, points: taxSplit.points, applied, pending_milli: applied ? taxSplit.rest : taxTotal };
  }
  if (frozenOn) {
    const applied = !(effect && 'skipped_existing' in effect);
    s.freeze_opinion = {
      frozen_bps: freeze,
      frozen_cents: ctx.frozenCents ?? 0,
      carried_milli: freezeCarried,
      delta_milli: freezeDelta,
      points: freezeSplit.points,
      applied,
      pending_milli: applied ? freezeSplit.rest : freezeTotal,
    };
  }
  // 8. Saúde fiscal e revisão da nota (quando vencida). Juros e estoque com os títulos da semana.
  const inputs: HealthInputs = {
    cash_cents: balance,
    debt_cents: bonds.reduce((t, b) => t + b.principal_cents, 0),
    arrears_cents: s.payroll_overdue_cents + s.open_supplier_cents,
    revenue_cents: s.revenue > 0 ? s.revenue : marker.revenue_ref_cents,
    interest_cents: bonds.reduce((t, b) => t + applyBps(b.principal_cents, b.rate_bps_week), 0),
    spending_cents: AREAS.reduce((t, a) => t + ctx.spend[a], 0),
    payroll_late_days: s.payroll_max_days,
    supplier_late_days: s.supplier_max_days,
  };
  const reads = targetGrade(inputs);
  s.reads = reads;
  let rating = await currentRating(client);
  if (rating && rating.next_review_virtual.getTime() <= vt.getTime()) {
    const next = reviewGrade(rating.grade, reads.target);
    const health = healthParts(inputs, next.grade);
    const review_no = rating.review_no + 1;
    await client.query(
      `INSERT INTO gov_credit_ratings (review_no, grade, outlook, fiscal_health, week, next_review_virtual, inputs, virtual_time, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        review_no,
        next.grade,
        next.outlook,
        health.total,
        w.period,
        new Date(rating.next_review_virtual.getTime() + REVIEW_EVERY_DAYS * DAY),
        JSON.stringify({ ...inputs, parts: health, reads, target: reads.target, previous: rating.grade }),
        vt,
        cause,
      ],
    );
    s.review = { review_no, grade: next.grade, outlook: next.outlook, target: reads.target };
    rating = await currentRating(client);
  }
  s.health_parts = healthParts(inputs, rating?.grade ?? 'B-');
  s.health = s.health_parts.total;
  await client.query(`INSERT INTO gov_crisis_weeks (week, detail, closed_virtual, caused_by) VALUES ($1, $2::jsonb, $3, $4)`, [
    w.period,
    JSON.stringify(s),
    vt,
    cause,
  ]);
  return s;
}

/** Semana em que um título emitido agora entra no caixa: a corrente, nunca antes da primeira em crise. */
export function issueWeekFor(vt: Date, marker: CrisisMarker): string {
  const w = weekOf(vt).period;
  return w < marker.first_week ? marker.first_week : w;
}

/**
 * A semana aberta em que a emissão entra: `issueWeekFor`, ou a seguinte se o tesouro já fechou essa
 * semana (a virada da semana virtual acontece antes do fechamento rodar). Chamar com o lock
 * `gov:treasury` (o do fechamento): assim nenhum fechamento lê gov_bonds no meio da emissão.
 */
export async function openIssueWeek(client: Db, vt: Date, marker: CrisisMarker): Promise<string> {
  let w = weekByPeriod(issueWeekFor(vt, marker));
  while ((await client.query('SELECT 1 FROM gov_treasury_weeks WHERE week = $1', [w.period])).rows.length > 0) w = nextWeek(w);
  return w.period;
}
