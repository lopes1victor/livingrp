// Contingenciamento do orçamento (decreto budget.freeze, LRF art. 9): limites e recusas da ação, o
// dinheiro congelado fica no tesouro (gov:spend cai, E6 confere), descongelamento parcial e total,
// verba de segurança menor, painel (bloco budget com congelado/efetivo e a opção), reação do
// secretário (assessoria) e pergunta da imprensa, e o custo político no fechamento em modo crise
// (contas a pagar sem o congelado, pesquisa perde pontos por faixa e metade volta depois).
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { govPanelSchema, type GovPanel } from '../src/bridge/contract.js';
import { withTransaction, type Pool } from '../src/db.js';
import { closeCohortWeek, economyOptions } from '../src/domain/economy/index.js';
import { weekByPeriod } from '../src/domain/economy/weeks.js';
import {
  applyBps,
  approvalPenalty,
  bindPlayerGovernor,
  briefingTopics,
  budgetFreezeParamsSchema,
  closeTreasuryWeek,
  computeTreasuryCheck,
  defaultGovRegistry,
  fiscalParamsFor,
  freezeFor,
  freezeOpinionMilli,
  frozenOf,
  frozenWeeks,
  govOptions,
  OPINION_RULES,
  PAYROLL_SHARE_BPS,
  pressFacts,
  registerGovPanel,
  seedFiscalCrisis,
  seedGovernment,
  spendFor,
  spendOf,
  treasuryAccountId,
  withFiscalCrisis,
  AREAS,
  type GovOptions,
} from '../src/domain/government/index.js';
import { securityBudget } from '../src/domain/government/security-budget.js';
import { getBalance } from '../src/domain/ledger/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const HOUR = 3_600_000;
const WEEK = 7 * 86_400_000;
/** Segunda-feira, início da semana ISO 2027-W01 (P(0)). */
const W0 = new Date('2027-01-04T00:00:00.000Z');
const P = (n: number) => `2027-W${String(n + 1).padStart(2, '0')}`;
const at = (weeks: number) => new Date(W0.getTime() + weeks * WEEK);
const ECON = economyOptions();
const GOV: GovOptions = govOptions({ fiscalCrisis: true });
const GOVERNOR = 'QBXGOV';
const OPTIONS = { decreeShiftBps: 500, actionRate: { max: 1000, windowS: 10 } };

let db: TestDatabase;
let pool: Pool;
let registry: EventHandlerRegistry;

const count = async (sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
const balance = async () => Number((await getBalance(pool, { account_id: await treasuryAccountId(pool) })).balance_cents);
const setClock = (t: Date) => pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [t]);
const close = () => withTransaction(pool, (c) => closeTreasuryWeek(c, at(12), GOV));
const spendLines = async (week: string) =>
  Object.fromEntries(
    (
      await pool.query<{ key: string; amount: string }>(
        `SELECT x.idempotency_key AS key, sum(e.amount_cents) AS amount FROM ledger_entries e JOIN ledger_transactions x ON x.id = e.transaction_id
           JOIN accounts a ON a.id = e.account_id AND a.owner_kind = 'government'
          WHERE x.idempotency_key LIKE $1 GROUP BY 1`,
        [`gov:spend:${week}:%`],
      )
    ).rows.map((r) => [r.key.split(':').pop()!, -Number(r.amount)]),
  ) as Record<string, number>;

async function payablesByKind(week: string): Promise<Record<string, { payroll: number; supplier: number }>> {
  const out: Record<string, { payroll: number; supplier: number }> = {};
  const rows = (await pool.query<{ area: string; kind: 'payroll' | 'supplier'; s: string }>(
    `SELECT area, kind, sum(amount_cents) AS s FROM gov_payables WHERE week = $1 GROUP BY area, kind`,
    [week],
  )).rows;
  for (const r of rows) (out[r.area] ??= { payroll: 0, supplier: 0 })[r.kind] = Number(r.s);
  return out;
}

async function act(action: string, params: Record<string, unknown> = {}, citizenid = GOVERNOR, reg = registry): Promise<GovPanel> {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry: reg, logger }, [
    { id, type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid, action, params } },
  ]);
  expect(r.rejected).toEqual([]);
  const cmd = await pool.query<{ payload: GovPanel }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [`gov:panel:${id}`]);
  const panel = cmd.rows[0]!.payload;
  expect(govPanelSchema.safeParse(panel).success).toBe(true);
  return panel;
}
type BudgetItem = { key: string; cents: number; frozen_bps?: number; frozen_cents?: number; effective_cents: number; freeze_next_bps?: number; freeze_base_cents: number };
type BudgetBlock = { kind: 'budget'; items: BudgetItem[]; freeze_max_bps?: number; freeze_opinion?: boolean; freeze_target: string; freeze_used: boolean; frozen_total_cents: number; freeze_next_from?: string };
const budgetOf = (p: GovPanel) => p.data!.blocks.find((b) => b.kind === 'budget') as unknown as BudgetBlock;

beforeAll(async () => {
  db = await createTestDatabase('govfreeze');
  pool = db.pool;
  await runMigrations(pool);
  await setClock(new Date(W0.getTime() + HOUR));
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: new Date(W0.getTime() + HOUR) }));
  expect(bound.outcome).toBe('bound');
  for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) {
    while (await withTransaction(pool, (c) => closeCohortWeek(c, r, at(8), ECON)));
  }
  registry = new EventHandlerRegistry();
  registerGovPanel(registry, { ...OPTIONS, contractVersion: '0.5', law: GOV, gov: withFiscalCrisis(defaultGovRegistry()) });
});

afterAll(async () => {
  await db?.drop();
});

describe('contingenciamento (budget.freeze)', () => {
  it('zod: só as quatro áreas, inteiros 0..10000 (texto de dígitos vale, vazio mantém)', () => {
    expect(budgetFreezeParamsSchema.safeParse({ health: 3000, security: '1000', education: '' }).data).toEqual({ health: 3000, security: 1000, education: undefined });
    expect(budgetFreezeParamsSchema.safeParse({ health: -1 }).success).toBe(false);
    expect(budgetFreezeParamsSchema.safeParse({ health: 10_001 }).success).toBe(false);
    expect(budgetFreezeParamsSchema.safeParse({ health: 1.5 }).success).toBe(false);
    expect(budgetFreezeParamsSchema.safeParse({ health: '30%' }).success).toBe(false);
    expect(budgetFreezeParamsSchema.safeParse({ pensions: 100 }).success).toBe(false);
  });

  it('recusas: não governador, nada pedido, valor inválido, acima do limite, nada muda; nada gravado', async () => {
    expect((await act('budget.freeze', { health: 1000 }, 'QBXOUTRO')).notice?.code).toBe('not_governor');
    expect((await act('budget.freeze', {})).notice?.code).toBe('out_of_range');
    expect((await act('budget.freeze', { health: 'muito' })).notice?.code).toBe('out_of_range');
    expect((await act('budget.freeze', { health: 2000, pensions: 1 })).notice?.code).toBe('out_of_range');
    const over = await act('budget.freeze', { health: 3001, security: 1000 });
    expect(over.notice?.code).toBe('decree_limit');
    expect(over.notice?.text).toContain('30,00%');
    expect(over.notice?.text).toContain('Saúde');
    expect((await act('budget.freeze', { health: 0 })).notice?.code).toBe('out_of_range');
    expect(await count('SELECT count(*) AS n FROM gov_budget_freezes')).toBe(0);
  });

  it('congela a partir da semana seguinte; um decreto por semana', async () => {
    const p = await act('budget.freeze', { health: 3000, security: 1000 });
    expect(p.notice?.code).toBe('ok');
    expect(p.notice?.text).toContain('ficam no caixa a partir de ' + P(1));
    const rows = (await pool.query(`SELECT valid_from_week, frozen_bps, caused_by, detail FROM gov_budget_freezes`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ valid_from_week: P(1), frozen_bps: { security: 1000, health: 3000, education: 0, infrastructure: 0 } });
    expect(rows[0].caused_by).toMatch(/^decree:[0-9a-f-]{36}$/);
    expect(rows[0].detail.max_bps).toBe(3000);
    // O decreto não vale na semana corrente; vale da seguinte.
    expect(await freezeFor(pool, P(0))).toEqual({ security: 0, health: 0, education: 0, infrastructure: 0 });
    expect((await freezeFor(pool, P(1))).health).toBe(3000);
    // Um por semana (separado do decreto de fatias).
    const again = await act('budget.freeze', { health: 1000 });
    expect(again.notice?.code).toBe('decree_limit');
    expect(await count('SELECT count(*) AS n FROM gov_budget_freezes')).toBe(1);
    // Append-only.
    await expect(pool.query(`UPDATE gov_budget_freezes SET frozen_bps = '{}'::jsonb`)).rejects.toThrow();
  });

  it('fechamento: o congelado não sai do tesouro (gov:spend cai), E6 ok e verba de segurança menor', async () => {
    const fiscal = (await fiscalParamsFor(pool, P(1)))!;
    const law = spendOf(fiscal);
    const frozen = frozenOf(law, await freezeFor(pool, P(1)));
    expect(frozen.health).toBe(applyBps(law.health, 3000));
    expect(frozen.security).toBe(applyBps(law.security, 1000));
    // Fecha até P(1) (P(0) é anterior à semana inicial do tesouro ou fecha sem congelamento).
    let s = await close();
    while (s && s.week !== P(1)) s = await close();
    expect(s?.week).toBe(P(1));
    expect(s!.freeze).toEqual({ frozen_bps: { security: 1000, health: 3000, education: 0, infrastructure: 0 }, frozen_cents: frozen });
    const lines = await spendLines(P(1));
    expect(lines).toEqual({
      security: law.security - frozen.security,
      health: law.health - frozen.health,
      education: law.education,
      infrastructure: law.infrastructure,
    });
    expect(spendFor(fiscal, 1, false, await freezeFor(pool, P(1)))).toEqual(lines);
    expect((await withTransaction(pool, (c) => computeTreasuryCheck(c, P(1)))).ok).toBe(true);
    // Escolta e patrulha: a verba da semana é a da lei menos o congelado.
    const sec = await securityBudget(pool, new Date(at(1).getTime() + HOUR));
    expect(sec).toMatchObject({ week: P(1), weekly_cents: law.security - frozen.security, frozen_cents: frozen.security });
  });

  it('painel: bloco budget com congelado, efetivo, limite e opção budget.freeze; esquema válido', async () => {
    await setClock(new Date(at(1).getTime() + HOUR));
    const p = await act('panel.view', { view: 'fiscal' });
    const b = budgetOf(p);
    const health = b.items.find((i) => i.key === 'health')!;
    expect(health.frozen_bps).toBe(3000);
    expect(health.effective_cents).toBe(health.cents - health.frozen_cents!);
    expect(b.items.find((i) => i.key === 'education')!.frozen_bps).toBeUndefined();
    // Fora do modo crise não há pesquisa semanal: a tela não promete queda de aprovação.
    expect(b).toMatchObject({ freeze_max_bps: 3000, freeze_target: P(2), freeze_used: false, freeze_opinion: false });
    expect(b.frozen_total_cents).toBe(b.items.reduce((t, i) => t + (i.frozen_cents ?? 0), 0));
    const opt = p.options.find((o) => o.action === 'budget.freeze')!;
    expect(opt.inputs!.map((i) => [i.name, i.max, i.default])).toEqual([
      ['security', 3000, 1000],
      ['health', 3000, 3000],
      ['education', 3000, 0],
      ['infrastructure', 3000, 0],
    ]);
    expect(p.sections.find((s) => s.title.startsWith('Contingenciamento'))!.rows.map((r) => r.label)).toContain('Total congelado por semana');
    expect(await count(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.panel_data_invalid'`)).toBe(0);
  });

  it('LW_GOV_FREEZE_MAX_BPS=0: a opção não é oferecida, o bloco não traz o limite e o pedido é recusado', async () => {
    const off = new EventHandlerRegistry();
    registerGovPanel(off, { ...OPTIONS, contractVersion: '0.5', law: { ...GOV, freezeMaxBps: 0 }, gov: withFiscalCrisis(defaultGovRegistry()) });
    const p = await act('panel.view', { view: 'fiscal' }, GOVERNOR, off);
    expect(p.options.some((o) => o.action === 'budget.freeze')).toBe(false);
    const b = budgetOf(p);
    expect(b.freeze_max_bps).toBeUndefined();
    expect(b.freeze_opinion).toBeUndefined();
    expect(b.items.every((i) => i.freeze_base_cents === undefined)).toBe(true);
    const n = await count('SELECT count(*) AS n FROM gov_budget_freezes');
    expect((await act('budget.freeze', { education: 100 }, GOVERNOR, off)).notice?.code).toBe('decree_limit');
    expect(await count('SELECT count(*) AS n FROM gov_budget_freezes')).toBe(n);
  });

  it('descongela em parte (e tudo numa área); o painel mostra o próximo estado; a semana seguinte gasta mais', async () => {
    const p = await act('budget.freeze', { health: 1000, security: 0 });
    expect(p.notice?.code).toBe('ok');
    expect(p.notice?.text).toContain('a menos que hoje');
    const b = budgetOf(p);
    expect(b).toMatchObject({ freeze_used: true, freeze_next_from: P(2) });
    expect(b.items.find((i) => i.key === 'health')).toMatchObject({ frozen_bps: 3000, freeze_next_bps: 1000 });
    const fiscal = (await fiscalParamsFor(pool, P(2)))!;
    const law = spendOf(fiscal);
    const s = await close();
    expect(s?.week).toBe(P(2));
    const lines = await spendLines(P(2));
    expect(lines.health).toBe(law.health - applyBps(law.health, 1000));
    expect(lines.security).toBe(law.security);
    expect((await withTransaction(pool, (c) => computeTreasuryCheck(c, P(2)))).ok).toBe(true);
  });

  it('o dinheiro congelado fica no caixa: saldo = antes + receita − (lei − congelado)', async () => {
    const before = await balance();
    // Novo decreto na semana P(2) (vale de P(3)): a Educação também entra no contingenciamento.
    await setClock(new Date(at(2).getTime() + HOUR));
    expect((await act('budget.freeze', { education: 2000 })).notice?.code).toBe('ok');
    const fiscal = (await fiscalParamsFor(pool, P(3)))!;
    const law = spendOf(fiscal);
    const freeze = await freezeFor(pool, P(3));
    expect(freeze).toEqual({ security: 0, health: 1000, education: 2000, infrastructure: 0 });
    const s = await close();
    expect(s?.week).toBe(P(3));
    const revenue = Object.values(s!.cohort_tax).reduce((t, v) => t + v, 0);
    const frozen = frozenOf(law, freeze);
    const spent = AREAS.reduce((t, a) => t + law[a] - frozen[a], 0);
    expect(await balance()).toBe(before + revenue - spent);
    // Semanas seguidas congeladas (a Saúde desde P(1)).
    expect(await frozenWeeks(pool, P(3), 'health')).toBe(3);
    expect(await frozenWeeks(pool, P(3), 'security')).toBe(0);
    expect(await frozenWeeks(pool, P(3), 'education')).toBe(1);
  });

  it('assessoria: o secretário reage ao decreto (primeiro da fila) e a verba da área diz o contingenciado', async () => {
    const vt = new Date(at(2).getTime() + 2 * HOUR);
    const topics = await withTransaction(pool, (c) => briefingTopics(c, vt));
    expect(topics[0]!.key).toBe('area_freeze:education');
    expect(topics[0]!.office).toBe('state.secretary.education');
    expect(topics[0]!.body).toContain('20% da verba da Educação fica congelada a partir de ' + P(3));
    expect(topics[0]!.subject).toMatch(/^freeze:\d+:education$/);
    // Saúde e Segurança não mudaram neste decreto: sem nova reação.
    expect(topics.filter((t) => t.key.startsWith('area_freeze:'))).toHaveLength(1);
    const health = topics.find((t) => t.key === 'area_budget:health')!;
    expect(health.body).toContain('contingenciados (2 semanas seguidas)');
    for (const t of topics) expect(t.body.length).toBeLessThanOrEqual(400);
  });

  it('imprensa: pergunta sobre cada decreto (congelou ou liberou)', async () => {
    const facts = await withTransaction(pool, (c) => pressFacts(c, W0, 'o senhor'));
    const freeze = facts.filter((f) => f.key.startsWith('freeze:'));
    expect(freeze).toHaveLength(3);
    expect(freeze[0]!.body).toBe(`O senhor contingenciou o gasto da Segurança (10%) e da Saúde (30%) a partir da semana ${P(1)}. Onde vai faltar dinheiro e por que cortar agora?`);
    expect(freeze[1]!.body).toBe(`O senhor liberou o gasto contingenciado da Segurança (de 10% para 0%) e da Saúde (de 30% para 10%) a partir da semana ${P(2)}. O caixa do estado melhorou?`);
    expect(freeze[2]!.body).toContain('o gasto da Educação (20%)');
  });

  it('calibração do custo político: 30% de tudo = 6 pontos por semana em cada faixa; 10% da Saúde < 1 ponto', () => {
    expect(freezeOpinionMilli({ security: 3000, health: 3000, education: 3000, infrastructure: 3000 })).toEqual({ low: -6000, mid: -6000, high: -6000 });
    const health10 = freezeOpinionMilli({ security: 0, health: 1000, education: 0, infrastructure: 0 });
    for (const band of ['low', 'mid', 'high'] as const) {
      expect(health10[band]).toBe(-Math.floor((1000 * OPINION_RULES.pref[band].health * 2) / 1000));
      expect(health10[band]).toBeGreaterThan(-1000);
    }
    expect(freezeOpinionMilli({ security: 0, health: 0, education: 0, infrastructure: 0 })).toEqual({ low: 0, mid: 0, high: 0 });
  });

  it('modo crise: contas a pagar sem o congelado (só do fornecedor; a folha é a da lei); pesquisa cai por faixa e metade volta depois de descongelar', async () => {
    // A crise liga com o relógio em P(3); o primeiro fechamento em crise é P(4).
    await setClock(new Date(at(3).getTime() + HOUR));
    const seeded = await seedFiscalCrisis(pool, GOV);
    expect(seeded).toMatchObject({ already: false, first_week: P(4) });
    const decreed = await act('budget.freeze', { security: 3000, health: 3000, education: 3000, infrastructure: 3000 });
    expect(decreed.notice?.code).toBe('ok');
    // No modo crise a pesquisa semanal roda: a tela avisa do custo em aprovação.
    expect(budgetOf(decreed).freeze_opinion).toBe(true);
    const fiscal = (await fiscalParamsFor(pool, P(4)))!;
    const law = spendOf(fiscal);
    const frozen = frozenOf(law, await freezeFor(pool, P(4)));
    const s = await close();
    expect(s?.week).toBe(P(4));
    expect(s!.crisis).toBeDefined();
    const payables = Object.fromEntries(
      (await pool.query<{ area: string; s: string }>(`SELECT area, sum(amount_cents) AS s FROM gov_payables WHERE week = $1 GROUP BY area`, [P(4)])).rows.map((r) => [r.area, Number(r.s)]),
    );
    for (const a of AREAS) expect(payables[a]).toBe(law[a] - frozen[a]);
    // O contingenciamento não alcança a folha: folha = parte da lei; o congelado sai do fornecedor.
    expect(await payablesByKind(P(4))).toEqual(
      Object.fromEntries(AREAS.map((a) => [a, { payroll: applyBps(law[a], PAYROLL_SHARE_BPS), supplier: law[a] - frozen[a] - applyBps(law[a], PAYROLL_SHARE_BPS) }])),
    );
    expect(s!.crisis!.freeze_opinion).toMatchObject({ points: { low: -6, mid: -6, high: -6 }, applied: true });
    const polls = (await pool.query(`SELECT inputs FROM opinion_snapshots WHERE week = $1`, [P(4)])).rows;
    expect(polls.length).toBeGreaterThan(0);
    expect(polls.every((r) => r.inputs.crisis_freeze === -6 && r.inputs.freeze_owed === 3)).toBe(true);
    expect((await withTransaction(pool, (c) => computeTreasuryCheck(c, P(4)))).ok).toBe(true);

    // Descongela tudo (vale P(5)): a partir dela, 1 ponto por semana volta até devolver a metade (3).
    await setClock(new Date(at(4).getTime() + HOUR));
    const free = await act('budget.freeze', { security: 0, health: 0, education: 0, infrastructure: 0 });
    expect(free.notice?.text).toBe(`Decreto assinado: todo o gasto volta a ser liberado a partir de ${P(5)}.`);
    const s5 = await close();
    expect(s5?.week).toBe(P(5));
    expect(s5!.freeze).toBeUndefined();
    const p5 = (await pool.query(`SELECT inputs FROM opinion_snapshots WHERE week = $1`, [P(5)])).rows;
    expect(p5.length).toBeGreaterThan(0);
    expect(p5.every((r) => r.inputs.freeze_recovered === 1 && r.inputs.freeze_owed === 2 && r.inputs.crisis_freeze === 0)).toBe(true);
  });

  it('lei que muda total e fatias depois do decreto: o congelado acompanha a lei nova (bps), folha intacta, E6 ok', async () => {
    await setClock(new Date(at(5).getTime() + HOUR));
    expect((await act('budget.freeze', { security: 3000, health: 2000 })).notice?.code).toBe('ok');
    const decreeLaw = (await pool.query(`SELECT detail FROM gov_budget_freezes ORDER BY id DESC LIMIT 1`)).rows[0].detail.law_cents as Record<string, number>;
    // Lei sancionada depois do decreto, valendo na mesma semana: total +20% e fatias novas.
    const old = (await fiscalParamsFor(pool, P(6)))!;
    const total = Math.floor((old.spending_weekly_cents * 12) / 1000) * 100;
    await pool.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'bill:lei_teste:enacted')`,
      [P(6), old.income_tax_bps, old.consumption_tax_bps, total, JSON.stringify({ security: 4000, health: 2000, education: 2000, infrastructure: 2000 })],
    );
    const law = spendOf((await fiscalParamsFor(pool, P(6)))!);
    expect(law.security).not.toBe(decreeLaw.security);
    const frozen = frozenOf(law, await freezeFor(pool, P(6)));
    expect(frozen.security).toBe(applyBps(law.security, 3000));
    expect(frozen.health).toBe(applyBps(law.health, 2000));
    const s = await close();
    expect(s?.week).toBe(P(6));
    expect(s!.freeze!.frozen_cents).toEqual(frozen);
    expect(await payablesByKind(P(6))).toEqual(
      Object.fromEntries(AREAS.map((a) => [a, { payroll: applyBps(law[a], PAYROLL_SHARE_BPS), supplier: law[a] - frozen[a] - applyBps(law[a], PAYROLL_SHARE_BPS) }])),
    );
    expect((await withTransaction(pool, (c) => computeTreasuryCheck(c, P(6)))).ok).toBe(true);
  });

  it('gancho direto: sem pontos inteiros ainda, nada muda; com pontos, crisis_freeze por faixa', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const week = P(9);
      const vt = weekByPeriod(week).end;
      expect(await approvalPenalty(c, { week, vt, penalties: [{ kind: 'budget_freeze', days: 0, amount_cents: 1, points_by_band: { low: 0, mid: 0, high: 0 } }] })).toBeUndefined();
      const effect = await approvalPenalty(c, { week, vt, penalties: [{ kind: 'budget_freeze', days: 0, amount_cents: 1, points_by_band: { low: -2, mid: -1, high: 0 } }] });
      expect(effect).toMatchObject({ freeze_by_band: { low: -2, mid: -1, high: 0 } });
      const rows = (await c.query(`SELECT income_band, inputs FROM opinion_snapshots WHERE week = $1`, [week])).rows;
      const want = { low: -2, mid: -1, high: 0 } as Record<string, number>;
      expect(rows.every((r) => r.inputs.crisis_freeze === want[r.income_band])).toBe(true);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
