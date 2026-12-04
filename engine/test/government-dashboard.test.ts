// Gabinete v2: o campo estruturado `data` do gov.panel (contrato v0.5, opcional). Cada visão manda
// os números reais do mundo (semanas fechadas pelo gov_treasury, bases gravadas, pesquisas, projetos,
// mandatos) e nada inventado: os testes conferem os números contra o ledger e as tabelas.
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { govPanelSchema, type GovPanel, type GovPanelBlock } from '../src/bridge/contract.js';
import { withTransaction, type Pool } from '../src/db.js';
import { closeCohortWeek, economyOptions } from '../src/domain/economy/index.js';
import {
  bindPlayerGovernor,
  closeTreasuryWeek,
  FORECAST_BASIS,
  govOptions,
  registerGovPanel,
  seedGovernment,
  treasuryAccountId,
} from '../src/domain/government/index.js';
import { ROLL_BUDGET } from '../src/domain/government/billsView.js';
import { weekFacts } from '../src/domain/government/dashboard.js';
import { headOf } from '../src/domain/government/panel.js';
import { dealsAt } from '../src/domain/government/vote.js';
import { getBalance, issueFromWorld } from '../src/domain/ledger/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const DAY = 86_400_000;
/** Segunda-feira de 2027-W01 (como o government.test.ts). */
const W0 = new Date('2027-01-04T00:00:00.000Z');
const SEED_VT = new Date(W0.getTime() + 3_600_000);
const NOW = new Date(W0.getTime() + 21 * DAY + 3_600_000); // 2027-W04, segunda: W02 e W03 fechadas
const GOVERNOR = 'QBXGOV2';
const OPTIONS = { decreeShiftBps: 500, actionRate: { max: 1000, windowS: 10 } };

let db: TestDatabase;
let pool: Pool;
let registry: EventHandlerRegistry;

async function act(citizenid: string, action: string, params: Record<string, unknown> = {}): Promise<GovPanel> {
  const id = randomUUID();
  const r = await ingestEvents({ pool, registry, logger }, [{ id, type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid, action, params } }]);
  expect(r.rejected).toEqual([]);
  const cmd = await pool.query<{ payload: GovPanel }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [`gov:panel:${id}`]);
  const panel = cmd.rows[0]!.payload;
  expect(govPanelSchema.safeParse(panel).success).toBe(true);
  return panel;
}
const view = (v: string) => act(GOVERNOR, 'panel.view', { view: v });
function block<K extends GovPanelBlock['kind']>(p: GovPanel, kind: K, title?: string): Extract<GovPanelBlock, { kind: K }> {
  const b = p.data!.blocks.find((x) => x.kind === kind && (title === undefined || x.title === title));
  expect(b, `bloco ${kind} ${title ?? ''}`).toBeDefined();
  return b as Extract<GovPanelBlock, { kind: K }>;
}
const num = async (sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

beforeAll(async () => {
  db = await createTestDatabase('govdash');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: SEED_VT }));
  expect(bound.outcome).toBe('bound');
  // Duas semanas fechadas de verdade: consumo das coortes e o job do tesouro (receita e gasto).
  const econ = economyOptions();
  for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) while (await withTransaction(pool, (c) => closeCohortWeek(c, r, NOW, econ)));
  while (await withTransaction(pool, (c) => closeTreasuryWeek(c, NOW, govOptions())));
  expect(await num('SELECT count(*) AS n FROM gov_treasury_weeks')).toBe(2);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [NOW]);
  registry = new EventHandlerRegistry();
  registerGovPanel(registry, { ...OPTIONS, contractVersion: '0.5' });
});

afterAll(async () => {
  await db?.drop();
});

describe('Gabinete v2: data estruturado por visão', () => {
  it('abas: Resumo, Receita, Orçamento, Projetos, Opinião e Pessoas, todas com data válido', async () => {
    const summary = await act(GOVERNOR, 'panel.view');
    expect(summary.options.filter((o) => o.action === 'panel.view').map((o) => o.params.view)).toEqual(['revenue', 'fiscal', 'bills', 'poll', 'people']);
    for (const v of ['summary', 'revenue', 'fiscal', 'bills', 'poll', 'people']) {
      const p = await view(v);
      expect(p.data?.view).toBe(v);
      expect(p.sections.length).toBeGreaterThan(0); // o texto continua (menu do ox_lib)
    }
  });

  it('Receita: cada imposto com a alíquota atual, a arrecadação da última semana (bate com o ledger) e a participação', async () => {
    const p = await view('revenue');
    const taxes = block(p, 'taxes');
    expect(taxes.week).toBe('2027-W03');
    expect(taxes.items.map((i) => [i.key, i.rate_bps])).toEqual([
      ['income', 1000],
      ['consumption', 800],
    ]);
    const treasury = await treasuryAccountId(pool);
    const ledger = await num(
      `SELECT sum(e.amount_cents) AS n FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
        WHERE e.account_id = $1 AND starts_with(t.idempotency_key, 'gov:cohort_tax:2027-W03:')`,
      [treasury],
    );
    expect(ledger).toBeGreaterThan(0);
    expect(taxes.items.reduce((s, i) => s + i.revenue_cents!, 0)).toBe(ledger);
    expect(taxes.total_cents).toBe(ledger);
    const shares = taxes.items.map((i) => i.share_bps!);
    expect(shares.reduce((s, v) => s + v, 0)).toBeGreaterThanOrEqual(9998);
    for (const i of taxes.items) {
      expect(i.base_cents).toBeGreaterThan(0);
      expect(i.trend!.map((t) => t.x)).toEqual(['W02', 'W03']);
      // Faixa da lei para o controle de alíquota; média de 4 semanas só com 4 semanas fechadas.
      expect([i.min_bps, i.max_bps]).toEqual([govOptions().taxMinBps, govOptions().taxMaxBps]);
      expect(i.avg4_cents).toBeUndefined();
    }
    // Fazenda: o orçamento por área e o resultado semanal também vêm na Receita.
    expect(block(p, 'budget').items).toHaveLength(4);
    expect(block(p, 'series', 'Resultado por semana (receita menos despesa)').lines[0]!.points).toHaveLength(2);
    // O texto também mostra a alíquota atual, e o governador recebe o projeto para mudar cada uma.
    expect(p.sections[0]!.rows).toEqual([
      { label: 'Imposto de renda', value: '10,00%' },
      { label: 'Imposto de consumo', value: '8,00%' },
    ]);
    const props = p.options.filter((o) => o.action === 'bill.propose');
    expect(props.map((o) => [o.params.tax, o.inputs!.find((i) => i.name === 'rate_bps')!.default])).toEqual([
      ['income', 1000],
      ['consumption', 800],
    ]);
  });

  it('Orçamento: área por área, lei vigente contra o gasto lançado na semana anterior, com o saldo por semana', async () => {
    const p = await view('fiscal');
    const budget = block(p, 'budget');
    expect(budget.items.map((i) => [i.key, i.share_bps])).toEqual([
      ['security', 3000],
      ['health', 2500],
      ['education', 2500],
      ['infrastructure', 2000],
    ]);
    const treasury = await treasuryAccountId(pool);
    for (const i of budget.items) {
      const spent = await num(
        `SELECT -sum(e.amount_cents) AS n FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
          WHERE e.account_id = $1 AND t.idempotency_key = $2`,
        [treasury, `gov:spend:2027-W03:${i.key}`],
      );
      expect(i.prev_cents).toBe(spent);
      expect(i.cents).toBe(spent); // a lei não mudou: o gasto lançado é o da lei
    }
    expect(budget.prev_label).toBe('Gasto em 2027-W03');
    // Controle do decreto: fatia da última lei (base do limite), semana-alvo livre, gasto por semana.
    for (const i of budget.items) {
      expect(i.law_bps).toBe(i.share_bps);
      expect(i.trend!.map((t) => t.x)).toEqual(['W02', 'W03']);
    }
    expect(budget.decree_target).toBe('2027-W05');
    expect(budget.decree_used).toBe(false);
    // Barra do topo: saldo do ledger, receita/resultado da última semana e da anterior, eleição, prazos.
    const head = p.data!.head!;
    expect(head.balance_cents).toBe((await getBalance(pool, { account_id: treasury })).balance_cents);
    expect(head.revenue_cents).toBe(block(p, 'series', 'Receita e despesa por semana').lines[0]!.points[1]!.v);
    expect(head.revenue_prev_cents).toBe(block(p, 'series', 'Receita e despesa por semana').lines[0]!.points[0]!.v);
    expect(head.election).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect(head.vote_days).toBe(govOptions().votingDays);
    expect(head.decree_shift_bps).toBe(500);
    expect(head.governor?.name).toBeTruthy();
    expect(head.opposition!.total).toBe(15);
    expect(head.opposition!.key).not.toBe(head.governor!.party_key);
    const bal = block(p, 'series', 'Saldo do tesouro no fim da semana').lines[0]!.points;
    expect(bal).toHaveLength(2);
    expect(bal[1]!.v).toBe((await getBalance(pool, { account_id: treasury })).balance_cents);
    expect(p.options.map((o) => o.action)).toContain('budget.decree');
  });

  it('Resumo: indicadores com tendência semanal real (saldo, receita, desemprego das coortes)', async () => {
    const p = await view('summary');
    const kpis = block(p, 'kpis').items;
    const k = (key: string) => kpis.find((x) => x.key === key)!;
    const treasury = await treasuryAccountId(pool);
    expect(k('balance').value).toBe((await getBalance(pool, { account_id: treasury })).balance_cents);
    expect(k('balance').trend).toHaveLength(2);
    expect(k('revenue').trend!.map((t) => t.x)).toEqual(['W02', 'W03']);
    expect(k('revenue').prev).toBe(k('revenue').trend![0]!.v);
    const employed = await num(`SELECT sum(size) AS n FROM population_cohorts WHERE work_status = 'employed'`);
    const unemployed = await num(`SELECT sum(size) AS n FROM population_cohorts WHERE work_status = 'unemployed'`);
    expect(k('unemployment').value).toBe(Math.trunc((unemployed * 10_000) / (employed + unemployed)));
    expect(k('approval').value).toBeTypeOf('number');
    expect(block(p, 'facts').items.some((i) => i.label === 'Próxima eleição')).toBe(true);
  });

  it('Opinião: geral, por região e por faixa de renda, com os termos da pesquisa e o aviso de que só há a pesquisa de abertura', async () => {
    const a = block(await view('poll'), 'approval');
    expect(a.regions.map((r) => r.key)).toEqual(['los_santos', 'sandy_shores', 'paleto_bay']);
    expect(a.groups.map((g) => g.key)).toEqual(['low', 'mid', 'high']);
    expect(a.cells).toHaveLength(9);
    expect(a.drivers!.map((d) => d.key)).toContain('base');
    expect(a.trend).toHaveLength(1);
    expect(a.note).toMatch(/abertura/);
  });

  it('Projetos: autor com nome e partido, previsão por partido que soma as cadeiras, data da votação', async () => {
    let bills = block(await view('bills'), 'bills');
    // Os 2 projetos da oposição do seed: autor é a bancada.
    expect(bills.items.length).toBeGreaterThanOrEqual(2);
    for (const b of bills.items) {
      expect(b.author.party).toBeDefined();
      expect(b.author.name).toMatch(/^Bancada /);
      expect(b.vote_by).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
      expect(b.forecast!.basis).toBe(FORECAST_BASIS);
      expect(b.forecast!.yes + b.forecast!.no + b.forecast!.abstain).toBe(15);
      for (const f of b.forecast!.parties) expect(f.yes + f.no + f.abstain).toBe(f.seats);
    }
    // Projeto do governador: autor é o governador (nome do personagem e partido).
    const ok = await act(GOVERNOR, 'bill.propose', { title: 'Consumo menor', kind: 'set_tax_rate', tax: 'consumption', rate_bps: 700 });
    expect(ok.notice?.code).toBe('ok');
    bills = block(ok, 'bills');
    const mine = bills.items.find((b) => b.title === 'Consumo menor')!;
    expect(mine.author.role).toBe('Governador');
    const gov = (
      await pool.query<{ name: string; party: string }>(
        `SELECT btrim(c.first_name || ' ' || c.last_name) AS name, p.name AS party FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
           JOIN parties p ON p.code = m.party_code WHERE m.office_code = 'state.governor' AND m.status = 'active'`,
      )
    ).rows[0]!;
    expect(mine.author.name).toBe(gov.name);
    expect(mine.author.party).toBe(gov.party);
    expect(mine.gov_position).toBe(1);
    expect(mine.effects).toEqual(['Imposto de consumo para 7,00%']);
    // Tema, resumo e objetivo saem do tipo e dos parâmetros; a estimativa, da base real da W03.
    expect(mine.mine).toBe(true);
    expect(mine.theme).toBe('Imposto de consumo');
    expect(mine.category).toBe('tax');
    expect(mine.summary).toBe('Imposto de consumo: 8,00% → 7,00%');
    expect(mine.objective![0]).toBe('Reduz a alíquota do imposto de consumo de 8,00% para 7,00%.');
    expect(mine.proposal).toEqual({ label: 'Alíquota proposta', unit: 'bps', value: 700, from: 800, min: govOptions().taxMinBps, max: govOptions().taxMaxBps });
    const base = (await view('revenue')).data!.blocks.find((b) => b.kind === 'taxes') as Extract<GovPanelBlock, { kind: 'taxes' }>;
    const cons = base.items.find((i) => i.key === 'consumption')!;
    const est = Math.trunc((cons.base_cents! * 700) / 10_000);
    expect(mine.expected![0]).toContain('Arrecadação estimada:');
    expect(mine.expected![0]).toContain(`$ ${String(Math.trunc(est / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`);
    expect(mine.events![0]!.text).toBe('Proposto');
    expect(mine.events!.map((e) => e.text)).toContain('Entrou em votação');
    // Previsão por deputado: um por cadeira, somando o mesmo que a previsão por partido.
    expect(mine.forecast!.deputies).toHaveLength(15);
    expect(mine.forecast!.deputies!.filter((d) => d.vote === 'yes')).toHaveLength(mine.forecast!.yes);
    for (const b of bills.items.filter((x) => x !== mine)) expect(b.mine).toBeUndefined();
    expect(ok.sections.some((s) => s.rows.some((r) => r.label === 'Autor' && r.value.startsWith(gov.name)))).toBe(true);
  });

  it('Pessoas: gabinete com governador e as 4 secretarias (pasta e orçamento), assembleia com 15 cadeiras', async () => {
    const p = await view('people');
    const cab = block(p, 'people', 'Gabinete').items;
    expect(cab[0]!.role).toBe('Governador');
    const secs = cab.filter((c) => c.portfolio);
    expect(secs.map((s) => s.portfolio)).toEqual(['security', 'health', 'education', 'infrastructure']);
    for (const s of secs) expect(s.budget_cents).toBeGreaterThan(0);
    expect(block(p, 'seats').total).toBe(15);
    expect(block(p, 'people', 'Deputados').items).toHaveLength(15);
  });

  it('quem não governa: só as visões públicas, sem os números do governo', async () => {
    const p = await act('QBXOUTRO', 'panel.view', { view: 'revenue' });
    expect(p.notice?.code).toBe('not_governor');
    expect(p.data?.view).toBe('bills');
    expect(p.options.some((o) => o.action === 'bill.propose')).toBe(false);
    // A barra do topo de quem não governa: só o público (sem tesouro nem pesquisa do governo).
    expect(p.data!.head!.election).toBeDefined();
    expect(p.data!.head!.balance_cents).toBeUndefined();
    expect(p.data!.head!.approval).toBeUndefined();
    expect(block(p, 'bills').items.every((b) => b.mine === undefined)).toBe(true);
    // Sem números do tesouro na leitura: nada de arrecadação estimada nem resultado da semana; o que
    // sobra em `expected` sai só da lei vigente (fatias por área).
    const ro = block(p, 'bills').items;
    expect(ro.some((b) => b.category === 'tax' && (b.status === 'voting' || b.status === 'passed'))).toBe(true);
    for (const b of ro) {
      for (const e of b.expected ?? []) expect(e).not.toMatch(/Arrecadação estimada|Resultado de/);
      if (b.expected) expect(b.category).toBe('budget');
    }
    // Previsão de voto é só do governador (ADR 0011 §5.2): na leitura, nenhuma contagem prevista nem
    // voto previsto por deputado, no data e no texto; a orientação das bancadas continua pública.
    for (const b of ro) expect(b.forecast).toBeUndefined();
    const voting = ro.filter((b) => b.status === 'voting');
    expect(voting.length).toBeGreaterThan(0);
    for (const b of voting) {
      expect(b.lines!.length).toBeGreaterThan(0);
      for (const l of b.lines!) expect(Object.keys(l).sort()).toEqual(['key', 'line', 'name', 'seats']);
    }
    const text = p.sections.flatMap((s) => s.rows.map((r) => `${s.title} ${r.label} ${r.value}`));
    expect(text.some((t) => /Previs/i.test(t))).toBe(false);
    expect(text.some((t) => /Bancada .*\(\d+\)/.test(t))).toBe(true);
    // O governador vê a estimativa e a previsão do mesmo projeto.
    const gbills = block(await view('bills'), 'bills').items;
    const gv = gbills.find((b) => b.title === 'Consumo menor')!;
    expect(gv.expected![0]).toContain('Arrecadação estimada:');
    expect(gv.forecast!.deputies!.length).toBeGreaterThan(0);
    expect(gv.lines!.map((l) => l.line)).toEqual(gv.forecast!.parties.map((x) => x.line));
  });

  it('Projetos: o data fica abaixo do limite de nós da ponte e respeita o teto de nomes', async () => {
    const p = await view('bills');
    const nodes = (v: unknown): number => (v !== null && typeof v === 'object' ? 1 + Object.values(v).reduce<number>((s, x) => s + nodes(x), 0) : 1);
    expect(nodes(p.data)).toBeLessThan(4000);
    const names = block(p, 'bills').items.reduce((s, b) => s + (b.forecast?.deputies?.length ?? 0) + (b.votes?.length ?? 0), 0);
    expect(names).toBeLessThanOrEqual(ROLL_BUDGET);
  });

  it('previsão: acordo de voto aberto (termo privado) não muda a previsão pública', async () => {
    const before = block(await view('bills'), 'bills').items.find((b) => b.status === 'voting')!;
    expect(before).toBeDefined();
    const gov = (await pool.query<{ id: string }>(`SELECT holder_citizen_id AS id FROM mandates WHERE office_code = 'state.governor' AND status = 'active'`)).rows[0]!.id;
    const deps = (
      await pool.query<{ id: string }>(
        `SELECT m.holder_citizen_id AS id FROM mandates m JOIN offices o ON o.code = m.office_code WHERE m.status = 'active' AND o.kind = 'deputy'`,
      )
    ).rows;
    // Um acordo "sim" com cada deputado: no voto real ele conta (A), na previsão não pode aparecer.
    for (const d of deps) {
      await pool.query(
        `INSERT INTO commitments (idempotency_key, creditor_ref, debtor_ref, object, deadline_virtual, caused_by, created_virtual)
         VALUES ($1, $2, $3, $4::jsonb, $5, 'test:deal-forecast', $6)`,
        [
          `test:deal:${before.number}:${d.id}`,
          `citizen:${gov}`,
          `citizen:${d.id}`,
          JSON.stringify({ kind: 'vote', bill_ref: String(before.number), position: before.forecast!.yes >= 8 ? 'no' : 'yes', counterpart: null }),
          new Date(NOW.getTime() + DAY),
          new Date(NOW.getTime() - 3_600_000),
        ],
      );
    }
    try {
      expect(await dealsAt(pool, deps[0]!.id, before.number, NOW)).toHaveLength(1);
      const after = block(await view('bills'), 'bills').items.find((b) => b.number === before.number)!;
      expect(after.forecast).toEqual(before.forecast);
    } finally {
      await pool.query(`DELETE FROM commitments WHERE caused_by = 'test:deal-forecast'`);
    }
  });

  it('data fora do contrato: o painel sai só com o texto e fica um alerta', async () => {
    const reg = new EventHandlerRegistry();
    const gov = registerGovPanel(reg, { ...OPTIONS, contractVersion: '0.5' });
    gov.setView('quebrada', {
      title: 'Quebrada',
      public: true,
      async build() {
        return {
          sections: [{ title: 'Texto', rows: [{ label: 'a', value: 'b' }] }],
          data: { view: 'quebrada', blocks: [{ kind: 'kpis', title: 'x'.repeat(500), items: [] }] } as never,
        };
      },
    });
    const id = randomUUID();
    const r = await ingestEvents({ pool, registry: reg, logger }, [
      { id, type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid: GOVERNOR, action: 'panel.view', params: { view: 'quebrada' } } },
    ]);
    expect(r.rejected).toEqual([]);
    const panel = (await pool.query<{ payload: GovPanel }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [`gov:panel:${id}`])).rows[0]!.payload;
    expect(govPanelSchema.safeParse(panel).success).toBe(true);
    expect(panel.data).toBeUndefined();
    expect(panel.sections[0]!.title).toBe('Texto');
    const alert = (
      await pool.query<{ severity: string; detail: { view: string; issues: { path: string }[] } }>(
        `SELECT severity, detail FROM system_alerts WHERE kind = 'gov.panel_data_invalid' AND caused_by = $1`,
        [`event:${id}`],
      )
    ).rows;
    expect(alert).toHaveLength(1);
    expect(alert[0]!.severity).toBe('warning');
    expect(alert[0]!.detail.view).toBe('quebrada');
    expect(alert[0]!.detail.issues.length).toBeGreaterThan(0);
    // Leituras repetidas da mesma visão quebrada não inundam system_alerts (um por visão por hora).
    for (let i = 0; i < 3; i++) {
      await ingestEvents({ pool, registry: reg, logger }, [
        { id: randomUUID(), type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid: GOVERNOR, action: 'panel.view', params: { view: 'quebrada' } } },
      ]);
    }
    expect(await num(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.panel_data_invalid'`)).toBe(1);
  });

  it('data: campo fora do esquema não chega ao jogador (vai a saída do parse)', async () => {
    const reg = new EventHandlerRegistry();
    const gov = registerGovPanel(reg, { ...OPTIONS, contractVersion: '0.5' });
    gov.setView('extra', {
      title: 'Extra',
      public: true,
      async build() {
        return {
          sections: [{ title: 'Texto', rows: [{ label: 'a', value: 'b' }] }],
          data: { view: 'summary', blocks: [{ kind: 'facts', title: 'Fatos', items: [{ label: 'x', value: 'y', segredo: 'nao' }], privado: 1 }] } as never,
        };
      },
    });
    const id = randomUUID();
    await ingestEvents({ pool, registry: reg, logger }, [
      { id, type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid: GOVERNOR, action: 'panel.view', params: { view: 'extra' } } },
    ]);
    const panel = (await pool.query<{ payload: GovPanel }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [`gov:panel:${id}`])).rows[0]!.payload;
    const facts = panel.data!.blocks[0] as Record<string, unknown> & { items: Record<string, unknown>[] };
    expect(facts.privado).toBeUndefined();
    expect(facts.items[0]).toEqual({ label: 'x', value: 'y' });
  });

  it('Orçamento: depois de um decreto aceito, decree_used fica true e o segundo decreto da semana é recusado', async () => {
    const before = block(await view('fiscal'), 'budget');
    expect(before.decree_used).toBe(false);
    const shares = Object.fromEntries(before.items.map((i) => [i.key, i.law_bps!]));
    const [a, b] = before.items.map((i) => i.key);
    shares[a!] = shares[a!]! + 100;
    shares[b!] = shares[b!]! - 100;
    const ok = await act(GOVERNOR, 'budget.decree', shares);
    expect(ok.notice?.code).toBe('ok');
    const after = block(ok, 'budget');
    expect(after.decree_used).toBe(true);
    expect(after.decree_target).toBe(before.decree_target);
    const again = await act(GOVERNOR, 'budget.decree', shares);
    expect(again.notice?.code).toBe('decree_limit');
  });

  it('4 semanas fechadas: média de 4 semanas por imposto e saldo acumulado por semana (lançamento depois do fechamento fica fora)', async () => {
    const LATER = new Date(NOW.getTime() + 14 * DAY);
    const econ = economyOptions();
    for (const r of ['los_santos', 'paleto_bay', 'sandy_shores']) while (await withTransaction(pool, (c) => closeCohortWeek(c, r, LATER, econ)));
    while (await withTransaction(pool, (c) => closeTreasuryWeek(c, LATER, govOptions())));
    expect(await num('SELECT count(*) AS n FROM gov_treasury_weeks')).toBe(4);
    await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [LATER]);
    const acc = await treasuryAccountId(pool);
    // Lançamento depois do último fechamento: entra no saldo de agora, não no de nenhuma semana fechada.
    await issueFromWorld(pool, {
      idempotency_key: 'test:govdash:after-close',
      description: 'lançamento depois do fechamento',
      caused_by: 'admin:test',
      virtual_time: new Date(LATER.getTime() + 3_600_000),
      account: { account_id: acc! },
      amount_cents: 12_345,
    });
    const facts = await weekFacts(pool, acc!, 12);
    expect(facts).toHaveLength(4);
    for (const w of facts) {
      const direct = await num(
        `SELECT coalesce(sum(e.amount_cents), 0) AS n FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
          WHERE e.account_id = $1 AND t.virtual_time <= (SELECT closed_virtual FROM gov_treasury_weeks WHERE week = $2)`,
        [acc, w.week],
      );
      expect(w.balance_end).toBe(direct);
    }
    const bal = Number((await getBalance(pool, { account_id: acc! })).balance_cents);
    expect(bal - facts[3]!.balance_end!).toBeGreaterThanOrEqual(12_345);

    const taxes = block(await view('revenue'), 'taxes');
    for (const it of taxes.items) {
      expect(it.avg4_cents).toBeDefined();
      const pts = it.trend!.slice(-4).map((p) => p.v);
      expect(pts).toHaveLength(4);
      expect(it.avg4_cents).toBe(Math.trunc(pts.reduce((s, v) => s + v, 0) / 4));
    }
  });
});

describe('Gabinete v2: barra do topo sem dados', () => {
  let fresh: TestDatabase;
  afterAll(async () => {
    await fresh?.drop();
  });

  it('sem governo, sem semana fechada e sem pesquisa: os campos ficam fora (nada de zero inventado)', async () => {
    fresh = await createTestDatabase('govdash_head');
    await runMigrations(fresh.pool);
    const law = { votingDays: 2, sanctionDays: 2 };
    const empty = await withTransaction(fresh.pool, (c) => headOf(c, NOW, true, law, 500));
    expect(empty).toEqual({ week: '2027-W04', vote_days: 2, sanction_days: 2, decree_shift_bps: 500 });
    // Com governo empossado e nenhuma semana fechada: eleição, governador e saldo, mas sem receita/resultado.
    await fresh.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
    await seedPopulationMvp(fresh.pool);
    await seedGovernment(fresh.pool, govOptions());
    await withTransaction(fresh.pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: SEED_VT }));
    const head = await withTransaction(fresh.pool, (c) => headOf(c, SEED_VT, true, law, 500));
    expect(head.election).toBeDefined();
    expect(head.governor?.name).toBeTruthy();
    expect(head.opposition).toBeDefined();
    expect(head.revenue_cents).toBeUndefined();
    expect(head.result_cents).toBeUndefined();
    expect(head.balance_prev_cents).toBeUndefined();
    expect(head.revenue_prev_cents).toBeUndefined();
  });
});
