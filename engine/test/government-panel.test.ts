// Governo jogável: painel do governador (ADR 0011 §5, F5-02). gov.action → gov.panel pela ingestão
// real, gov_actions (idempotência, auditoria, limite de taxa), portão de versão do contrato e a
// métrica gov_actions_total. GOV-02 (painel de leitura com not_governor), GOV-06, GOV-11 (parte do
// motor; a do source/citizenid e a do limite da ponte estão no busted), GOV-12 (portão) e GOV-19.
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { govPanelSchema, type GovPanel } from '../src/bridge/contract.js';
import { withTransaction, type Pool } from '../src/db.js';
import { nextWeek, weekOf } from '../src/domain/economy/weeks.js';
import {
  bindPlayerGovernor,
  contractAtLeast,
  defaultGovRegistry,
  ensureGovPanelSupport,
  fmtBps,
  fmtMoney,
  govOptions,
  handleGovAction,
  registerGovPanel,
  seedGovernment,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { collectMetrics } from '../src/http/admin/metrics.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
/** Segunda-feira de 2027-W01, mais 1 h (como o government.test.ts). */
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const GOVERNOR = 'QBXGOV';
const OPTIONS = { decreeShiftBps: 500, actionRate: { max: 1000, windowS: 10 } };

let db: TestDatabase;
let pool: Pool;
let registry: EventHandlerRegistry;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}

/** Um clique: ingere o gov.action e devolve o gov.panel enfileirado para ele (ou null). */
async function act(
  citizenid: string,
  action: string,
  params: Record<string, unknown> = {},
  opts: { id?: string; reg?: EventHandlerRegistry } = {},
): Promise<{ id: string; panel: GovPanel | null; duplicate: boolean }> {
  const id = opts.id ?? randomUUID();
  const r = await ingestEvents({ pool, registry: opts.reg ?? registry, logger }, [
    { id, type: 'gov.action', occurred_at: new Date().toISOString(), payload: { citizenid, action, params } },
  ]);
  expect(r.rejected).toEqual([]);
  const cmd = await pool.query<{ payload: GovPanel }>(`SELECT payload FROM bridge_commands WHERE idempotency_key = $1`, [`gov:panel:${id}`]);
  return { id, panel: cmd.rows[0]?.payload ?? null, duplicate: r.duplicates.includes(id) };
}

const rowsOf = (p: GovPanel) => p.sections.flatMap((s) => s.rows.map((r) => `${r.label}: ${r.value}`));
const decreeShares = (over: Partial<Record<'security' | 'health' | 'education' | 'infrastructure', unknown>>) => ({
  security: 3000,
  health: 2500,
  education: 2500,
  infrastructure: 2000,
  ...over,
});

beforeAll(async () => {
  db = await createTestDatabase('govpanel');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  // O governador semeado: o jogador QBXGOV vinculado ao mandato reservado (GOV-01).
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: SEED_VT }));
  expect(bound.outcome).toBe('bound');
  registry = new EventHandlerRegistry();
  registerGovPanel(registry, { ...OPTIONS, contractVersion: '0.5' });
});

afterAll(async () => {
  await db?.drop();
});

describe('painel do governador (§5.2)', () => {
  it('o governador semeado abre /governo e vê aprovação, tesouro, assembleia 5×5×5 e alíquotas', async () => {
    const summary = await act(GOVERNOR, 'panel.view');
    expect(summary.panel).not.toBeNull();
    const p = summary.panel!;
    expect(govPanelSchema.safeParse(p).success).toBe(true);
    expect(p.citizenid).toBe(GOVERNOR);
    expect(p.reply_to).toBe(summary.id);
    expect(p.title).toBe('Governo de San Andreas: Resumo');
    expect(p.notice).toBeUndefined();
    const rows = rowsOf(p);
    expect(rows.some((r) => /^Geral: [+-]?\d+$/.test(r))).toBe(true);
    for (const region of ['Los Santos', 'Sandy Shores', 'Paleto Bay']) expect(rows.some((r) => r.startsWith(`${region}: `))).toBe(true);
    expect(rows).toContain(`Saldo: ${fmtMoney(0)}`);
    expect(rows.some((r) => r.startsWith('Próxima eleição: '))).toBe(true);
    // Navegação para as outras visões, todas como panel.view.
    expect(p.options.filter((o) => o.action === 'panel.view').map((o) => o.params.view)).toEqual(['revenue', 'fiscal', 'bills', 'poll', 'people']);

    const fiscal = (await act(GOVERNOR, 'panel.view', { view: 'fiscal' })).panel!;
    const frows = rowsOf(fiscal);
    expect(frows).toContain(`Imposto de renda: ${fmtBps(1000)}`);
    expect(frows).toContain(`Imposto de consumo: ${fmtBps(800)}`);
    expect(frows.some((r) => r.startsWith('Segurança: 30,00% ($ '))).toBe(true);
    // O governador recebe o decreto com as fatias atuais como padrão.
    const decree = fiscal.options.find((o) => o.action === 'budget.decree')!;
    expect(decree.inputs!.map((i) => [i.name, i.default])).toEqual([
      ['security', 3000],
      ['health', 2500],
      ['education', 2500],
      ['infrastructure', 2000],
    ]);

    const people = (await act(GOVERNOR, 'panel.view', { view: 'people' })).panel!;
    const prows = rowsOf(people);
    expect(people.sections[0]!.title).toBe('Assembleia (15 deputados)');
    expect(prows.filter((r) => r.endsWith(': 5 cadeiras'))).toHaveLength(3);
    expect(prows.some((r) => r.startsWith('Presidente da assembleia: '))).toBe(true);
    expect(people.sections.find((s) => s.title === 'Deputados (contato)')!.rows).toHaveLength(15);

    const poll = (await act(GOVERNOR, 'panel.view', { view: 'poll' })).panel!;
    expect(poll.sections).toHaveLength(3);
    expect(poll.sections[0]!.rows.map((r) => r.label)).toEqual(['Renda baixa', 'Renda média', 'Renda alta']);

    // Leitura não grava gov_actions (§5.3).
    expect(await count('SELECT count(*) AS n FROM gov_actions')).toBe(0);
  });

  it('GOV-02: o 2º personagem do Qbox recebe o painel só de leitura com not_governor', async () => {
    const second = (await act('QBXSEGUNDO', 'panel.view')).panel!;
    expect(govPanelSchema.safeParse(second).success).toBe(true);
    expect(second.notice?.code).toBe('not_governor');
    expect(second.title).toBe('Governo de San Andreas: Projetos (leitura)');
    expect(second.options.map((o) => [o.action, o.params.view])).toEqual([['panel.view', 'people']]);
    // Pedir uma visão do governo devolve a primeira pública, com not_governor.
    for (const view of ['summary', 'fiscal', 'poll']) {
      const p = (await act('QBXSEGUNDO', 'panel.view', { view })).panel!;
      expect(p.notice?.code).toBe('not_governor');
      expect(p.title).toMatch(/\(leitura\)$/);
      expect(rowsOf(p).some((r) => r.startsWith('Imposto') || r.startsWith('Saldo') || r.startsWith('Renda'))).toBe(false);
    }
    const people = (await act('QBXSEGUNDO', 'panel.view', { view: 'people' })).panel!;
    expect(people.sections[0]!.title).toBe('Assembleia (15 deputados)');
    expect(await count('SELECT count(*) AS n FROM gov_actions')).toBe(0);
  });
});

describe('ações de mudança (§5.3)', () => {
  it('GOV-11: alíquota/fatia fora da faixa → out_of_range; o mesmo id reentregue executa uma vez', async () => {
    const fiscalBefore = await count('SELECT count(*) AS n FROM fiscal_params');
    for (const params of [decreeShares({ security: 20_000 }), decreeShares({ security: 'muito' }), decreeShares({ security: 3100 })]) {
      const r = await act(GOVERNOR, 'budget.decree', params);
      expect(r.panel!.notice?.code).toBe('out_of_range');
    }
    expect(await count('SELECT count(*) AS n FROM fiscal_params')).toBe(fiscalBefore);

    const id = randomUUID();
    const first = await act(GOVERNOR, 'budget.decree', decreeShares({ security: 3400, infrastructure: 1600 }), { id });
    expect(first.panel!.notice?.code).toBe('ok');
    expect(first.panel!.title).toBe('Governo de San Andreas: Fiscal');
    const again = await act(GOVERNOR, 'budget.decree', decreeShares({ security: 3400, infrastructure: 1600 }), { id });
    expect(again.duplicate).toBe(true);
    expect(again.panel).toEqual(first.panel);
    // A defesa dentro do despacho: chamado de novo com o mesmo id, devolve o painel gravado.
    const direct = await withTransaction(pool, (c) =>
      handleGovAction(defaultGovRegistry(), c, { id, citizenid: GOVERNOR, action: 'budget.decree', params: {}, virtualTime: SEED_VT }, OPTIONS),
    );
    expect(direct.kind).toBe('duplicate');
    const { reply_to: _r, citizenid: _c, ...body } = first.panel!;
    expect(direct.panel).toEqual(body);

    const target = nextWeek(weekOf(SEED_VT)).period;
    const decrees = await pool.query(`SELECT valid_from_week, shares_bps, caused_by FROM fiscal_params WHERE starts_with(caused_by, 'decree:')`);
    expect(decrees.rows).toEqual([
      { valid_from_week: target, shares_bps: { security: 3400, health: 2500, education: 2500, infrastructure: 1600 }, caused_by: `decree:${id}` },
    ]);
    const audit = await pool.query(`SELECT citizenid, action, result, reason_code FROM gov_actions WHERE event_id = $1`, [id]);
    expect(audit.rows).toEqual([{ citizenid: GOVERNOR, action: 'budget.decree', result: 'ok', reason_code: null }]);
  });

  it('GOV-21 (decreto): passar de 500 bps da última lei ou um 2º decreto na semana → decree_limit', async () => {
    const before = await count('SELECT count(*) AS n FROM fiscal_params');
    const over = await act(GOVERNOR, 'budget.decree', decreeShares({ security: 3600, infrastructure: 1400 }));
    expect(over.panel!.notice?.code).toBe('decree_limit');
    const second = await act(GOVERNOR, 'budget.decree', decreeShares({ health: 2700, education: 2300 }));
    expect(second.panel!.notice?.code).toBe('decree_limit');
    expect(await count('SELECT count(*) AS n FROM fiscal_params')).toBe(before);
  });

  it('ação ainda não registrada: unsupported_action para o governador', async () => {
    const r = await act(GOVERNOR, 'bill.inexistente', { title: 'Projeto' });
    expect(r.panel!.notice?.code).toBe('unsupported_action');
  });

  it('F5-14 (#88) painel → ação → efeito: bill.propose/position pelo painel, visão Projetos com prazo e bancadas, recusas da lista fechada, bill.* e office.* não são mais unsupported_action', async () => {
    const before = await count('SELECT count(*) AS n FROM bills');
    // Sem projetos do governo: a visão mostra os 2 da oposição do seed, em votação, com prazo e orientação das bancadas.
    const view = await act(GOVERNOR, 'panel.view', { view: 'bills' });
    expect(govPanelSchema.safeParse({ citizenid: GOVERNOR, ...view.panel }).success).toBe(true);
    const rows = rowsOf(view.panel!);
    expect(rows.some((r) => r.startsWith('Votação até:'))).toBe(true);
    expect(rows.some((r) => r.startsWith('Bancada '))).toBe(true);
    expect(view.panel!.options.some((o) => o.action === 'bill.propose')).toBe(true);
    // Recusa sem efeito: alíquota fora da faixa.
    const bad = await act(GOVERNOR, 'bill.propose', { title: 'Imposto alto', kind: 'set_tax_rate', tax: 'income', rate_bps: 9000 });
    expect(bad.panel!.notice?.code).toBe('out_of_range');
    expect(await count('SELECT count(*) AS n FROM bills')).toBe(before);
    // Proposta válida: o projeto nasce em votação e a visão o mostra.
    const ok = await act(GOVERNOR, 'bill.propose', { title: 'Imposto de renda menor', kind: 'set_tax_rate', tax: 'income', rate_bps: '900' });
    expect(ok.panel!.notice?.code).toBe('ok');
    expect(await count('SELECT count(*) AS n FROM bills')).toBe(before + 1);
    const created = (await pool.query<{ number: number; status: string; governor_position: number }>(`SELECT number, status, governor_position FROM bills ORDER BY number DESC LIMIT 1`)).rows[0]!;
    expect(created).toMatchObject({ status: 'voting', governor_position: 1 });
    expect(ok.panel!.sections.map((s) => s.title).join(' | ')).toContain('Imposto de renda menor');
    // Posição do governo pelo painel.
    const pos = await act(GOVERNOR, 'bill.position', { bill: created.number, position: -1 });
    expect(pos.panel!.notice?.code).toBe('ok');
    expect((await pool.query('SELECT governor_position AS p FROM bills WHERE number = $1', [created.number])).rows[0]).toEqual({ p: -1 });
    // Sanção de projeto que não foi aprovado: wrong_phase; office.dismiss sem nomeação válida não é unsupported.
    const wrong = await act(GOVERNOR, 'bill.sanction', { bill: created.number });
    expect(wrong.panel!.notice?.code).toBe('wrong_phase');
    const off = await act(GOVERNOR, 'office.appoint', { office: 'state.secretary.health', appointee: 'nao-uuid' });
    expect(off.panel!.notice?.code).toBe('invalid_appointee');
    // Auditoria: ok e rejected em gov_actions.
    const audit = await pool.query(`SELECT action, result, reason_code FROM gov_actions WHERE (action LIKE 'bill.%' OR action LIKE 'office.%') AND action <> 'bill.inexistente' ORDER BY created_at`);
    expect(audit.rows.map((r) => `${r.action}:${r.result}:${r.reason_code}`)).toEqual([
      'bill.propose:rejected:out_of_range',
      'bill.propose:ok:null',
      'bill.position:ok:null',
      'bill.sanction:rejected:wrong_phase',
      'office.appoint:rejected:invalid_appointee',
    ]);
  });

  it('GOV-06: o governador afastado tenta bill.sanction → not_governor, nada muda, painel de leitura', async () => {
    await pool.query(`UPDATE mandates SET status = 'on_leave' WHERE office_code = 'state.governor'`);
    try {
      const fiscalBefore = await count('SELECT count(*) AS n FROM fiscal_params');
      const sanction = await act(GOVERNOR, 'bill.sanction', { bill_id: randomUUID() });
      expect(sanction.panel!.notice?.code).toBe('not_governor');
      expect(sanction.panel!.title).toMatch(/\(leitura\)$/);
      expect(sanction.panel!.options.some((o) => o.action !== 'panel.view')).toBe(false);
      const decree = await act(GOVERNOR, 'budget.decree', decreeShares({ health: 2600, education: 2400 }));
      expect(decree.panel!.notice?.code).toBe('not_governor');
      expect(await count('SELECT count(*) AS n FROM fiscal_params')).toBe(fiscalBefore);
      const audit = await pool.query(`SELECT result, reason_code FROM gov_actions WHERE event_id = $1`, [sanction.id]);
      expect(audit.rows).toEqual([{ result: 'rejected', reason_code: 'not_governor' }]);
    } finally {
      await pool.query(`UPDATE mandates SET status = 'active' WHERE office_code = 'state.governor'`);
    }
  });

  it('GOV-11 (motor): a 6ª ação de mudança em 10 s → rate_limited; 10 panel.view seguidos respondem e não gravam', async () => {
    const limited = new EventHandlerRegistry();
    registerGovPanel(limited, { decreeShiftBps: 500, actionRate: { max: 5, windowS: 10 }, contractVersion: '0.5' });
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) codes.push((await act('QBXSPAM', 'bill.sanction', {}, { reg: limited })).panel!.notice!.code);
    expect(codes).toEqual(['not_governor', 'not_governor', 'not_governor', 'not_governor', 'not_governor', 'rate_limited']);
    const before = await count('SELECT count(*) AS n FROM gov_actions');
    for (let i = 0; i < 10; i++) expect((await act('QBXSPAM', 'panel.view', { view: 'people' }, { reg: limited })).panel).not.toBeNull();
    expect(await count('SELECT count(*) AS n FROM gov_actions')).toBe(before);
  });
});

describe('portão de versão do contrato (§5.1)', () => {
  it('GOV-12: ponte na v0.4 → nenhum gov.panel emitido e o alerta gov.panel_unsupported no boot', async () => {
    expect(contractAtLeast('0.4', '0.5')).toBe(false);
    expect(contractAtLeast('0.5', '0.5')).toBe(true);
    expect(contractAtLeast('1.0', '0.5')).toBe(true);
    expect(contractAtLeast('0.10', '0.5')).toBe(true);

    const old = new EventHandlerRegistry();
    registerGovPanel(old, { ...OPTIONS, contractVersion: '0.4' });
    const r = await act(GOVERNOR, 'panel.view', {}, { reg: old });
    expect(r.panel).toBeNull();
    const decree = await act(GOVERNOR, 'budget.decree', decreeShares({ health: 2600, education: 2400 }), { reg: old });
    expect(decree.panel).toBeNull();
    expect(await count('SELECT count(*) AS n FROM gov_actions WHERE event_id = $1', [decree.id])).toBe(0);

    expect(await ensureGovPanelSupport(pool, '0.4', 'boot-teste')).toBe(false);
    expect(await ensureGovPanelSupport(pool, '0.5', 'boot-teste-2')).toBe(true);
    const alerts = await pool.query(`SELECT severity, caused_by, detail FROM system_alerts WHERE kind = 'gov.panel_unsupported'`);
    expect(alerts.rows).toEqual([{ severity: 'warning', caused_by: 'boot:boot-teste', detail: { contract_version: '0.4', required: '0.5' } }]);
  });
});

describe('/metrics (§9)', () => {
  it('GOV-19: só gov_actions_total{result}, sem pessoa, tipo de ação nem valor', async () => {
    const m = await collectMetrics(pool, { windowS: 3600, virtualDays: 1 });
    const total = await pool.query<{ result: string; n: string }>('SELECT result, count(*) AS n FROM gov_actions GROUP BY 1');
    const by = Object.fromEntries(total.rows.map((r) => [r.result, Number(r.n)]));
    expect(m.government).toMatchObject({ window_s: 3600, gov_actions_total: { ok: by.ok ?? 0, rejected: by.rejected ?? 0 } });
    expect(m.government.gov_actions_total.ok).toBeGreaterThan(0);
    expect(m.government.gov_actions_total.rejected).toBeGreaterThan(0);
    const text = JSON.stringify({ window_s: m.government.window_s, gov_actions_total: m.government.gov_actions_total });
    for (const leak of ['QBX', 'budget', 'bill', 'decree', 'security', 'citizen']) expect(text).not.toContain(leak);
  });
});
