import { z } from 'zod';
import type { EventHandlerRegistry, StoredEvent } from '../../events/registry.js';
import type { PoolClient } from '../../db.js';
import { govPanelDataSchema, type GovPanel } from '../../bridge/contract.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import { billsView } from './billsView.js';
import { LAW_ACTIONS } from './lawActions.js';
import { AREAS, DEFAULT_GOV_OPTIONS, type Area, type GovOptions } from './options.js';
import { DEFAULT_GOV_VIEWS, VIEW_ORDER, fmtBps, fmtMoney, headOf, lastLawFiscal, type GovView, type PanelBody, type PanelOption, type PanelViewContext } from './panel.js';
import { frozenOf, freezeOf, latestFreezes, sumAreas, type FreezeBps } from './freeze.js';
import { fiscalParamsFor, spendOf } from './treasury.js';

/**
 * Despacho do painel do governador (ADR 0011 §5): o evento `gov.action` (v0.5) vira uma ação do
 * registro por nome e a resposta é sempre um comando `gov.panel` para o jogador que clicou.
 *
 * - **Quem age** é o `citizenid` do evento, que o servidor da ponte resolveu pelo `source` (§5.1).
 *   Governador em exercício = titular do mandato `state.governor` com status `active`; afastado
 *   (`on_leave`), derrotado ou outro personagem do Qbox não é.
 * - **Leitura** (`panel.view`) não grava ação e não conta no limite de taxa (§5.3); a única escrita
 *   possível é o alerta `gov.panel_data_invalid` (bug do motor), no máximo um por visão por hora.
 * - **Ação de mudança** grava uma linha em `gov_actions` (o id do evento é a chave: o mesmo id não
 *   executa duas vezes e devolve o mesmo painel), com `result` ok ou rejected. Recusa não grava
 *   efeito de jogo: só a linha de auditoria, que também alimenta o limite de taxa e a métrica.
 * - **Extensível por tipo:** `bill.*` e `office.*` (parte 2, `LAW_ACTIONS`) entram em `defaultGovRegistry`.
 *   Ação sem registro é recusada com `not_governor` para quem não governa (a regra de todas as ações do §5.3) e com
 *   `unsupported_action` para o governador.
 *
 * O handler não roda no replay: responde ao jogador (comando) e grava auditoria em hora real.
 */

type Db = Pick<PoolClient, 'query'>;

/** Códigos de recusa: lista fechada do §5.3, mais `unsupported_action` (ação sem registro). */
export const GOV_REJECT_CODES = [
  'not_governor',
  'out_of_range',
  'wrong_phase',
  'deadline_passed',
  'decree_limit',
  'invalid_appointee',
  'too_many_bills',
  'rate_limited',
  'unsupported_action',
] as const;
export type GovRejectCode = (typeof GOV_REJECT_CODES)[number];

const REJECT_TEXT: Record<GovRejectCode, string> = {
  not_governor: 'Você não é o governador em exercício: o painel fica só de leitura.',
  out_of_range: 'Valor fora da faixa permitida. Nada foi alterado.',
  wrong_phase: 'Esta ação não cabe na fase atual. Nada foi alterado.',
  deadline_passed: 'O prazo desta ação já passou. Nada foi alterado.',
  decree_limit: 'O decreto passa do limite permitido. Nada foi alterado.',
  invalid_appointee: 'Nomeação inválida. Nada foi alterado.',
  too_many_bills: 'Você já tem o máximo de projetos em votação.',
  rate_limited: 'Muitas ações seguidas. Espere alguns segundos.',
  unsupported_action: 'Esta ação ainda não está disponível.',
};

export class GovReject extends Error {
  constructor(
    readonly code: GovRejectCode,
    readonly text: string = REJECT_TEXT[code],
  ) {
    super(code);
  }
}

export interface GovActor {
  citizenid: string;
  /** Cidadão do motor com este citizenid (null se o jogador ainda não tem registro). */
  citizenId: string | null;
  /** Mandato de governador em exercício deste jogador (null se não governa agora). */
  governorMandateId: string | null;
}

export interface GovActionContext {
  client: PoolClient;
  actor: GovActor;
  params: Record<string, unknown>;
  eventId: string;
  causedBy: string;
  virtualTime: Date;
  options: GovPanelOptions;
}

export interface GovActionResult {
  /** Visão mostrada depois da ação (padrão: a `view` da definição). */
  view?: string;
  /** Aviso de sucesso para o jogador. */
  text: string;
}

export interface GovActionDef {
  /** Mudança: grava gov_actions e conta no limite de taxa. Leitura: não grava nada. */
  mutating: boolean;
  /** Só o governador em exercício (todas as ações de mudança do §5.3). */
  governorOnly: boolean;
  /** Visão devolvida depois da ação. */
  view: string;
  run(ctx: GovActionContext): Promise<GovActionResult>;
}

export interface GovPanelOptions {
  decreeShiftBps: number;
  /** Limite de taxa do motor para ações de mudança (defesa: a ponte corta antes). */
  actionRate: { max: number; windowS: number };
  /** Opções do governo para as ações de lei (`bill.*`, `office.*`); sem elas, as padrão. */
  law?: GovOptions;
}

export class GovRegistry {
  readonly actions = new Map<string, GovActionDef>();
  readonly views = new Map<string, GovView>();

  registerAction(name: string, def: GovActionDef): this {
    if (this.actions.has(name)) throw new Error(`ação de governo duplicada: ${name}`);
    this.actions.set(name, def);
    return this;
  }

  /** Troca ou acrescenta uma visão (a parte 2 troca `bills`). */
  setView(name: string, view: GovView): this {
    this.views.set(name, view);
    return this;
  }

  viewNames(): string[] {
    const known = VIEW_ORDER.filter((v) => this.views.has(v)) as string[];
    return [...known, ...[...this.views.keys()].filter((v) => !known.includes(v))];
  }
}

// --------------------------------------------------------------------------------------------
// Quem age
// --------------------------------------------------------------------------------------------

export async function resolveActor(client: Db, citizenid: string): Promise<GovActor> {
  const { rows } = await client.query<{ citizen_id: string; mandate_id: string | null }>(
    `SELECT c.id AS citizen_id,
            (SELECT m.id FROM mandates m WHERE m.office_code = 'state.governor' AND m.status = 'active' AND m.holder_citizen_id = c.id LIMIT 1) AS mandate_id
       FROM citizens c WHERE c.qbox_citizenid = $1`,
    [citizenid],
  );
  const r = rows[0];
  return { citizenid, citizenId: r?.citizen_id ?? null, governorMandateId: r?.mandate_id ?? null };
}

// --------------------------------------------------------------------------------------------
// Ações embutidas (parte 1): panel.view e budget.decree
// --------------------------------------------------------------------------------------------

/** Inteiro em [min, max] vindo do painel (número ou texto numérico); senão out_of_range. */
export function intParam(params: Record<string, unknown>, name: string, min: number, max: number): number {
  const raw = params[name];
  const v = typeof raw === 'string' && /^-?\d{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new GovReject('out_of_range');
  return v;
}

/**
 * Decreto orçamentário (§5.3, §6.2): remaneja o gasto entre áreas, até `decreeShiftBps` por área em
 * relação à última lei vigente, sem mudar o total (as fatias somam 10000). Uma linha nova de
 * `fiscal_params`, cópia da de maior id, valendo da semana seguinte, causa `decree:<event_id>`. Um
 * decreto por semana fiscal.
 */
export const budgetDecree: GovActionDef = {
  mutating: true,
  governorOnly: true,
  view: 'fiscal',
  async run({ client, params, eventId, virtualTime, options }) {
    const shares = Object.fromEntries(AREAS.map((a) => [a, intParam(params, a, 0, 10_000)])) as Record<Area, number>;
    if (AREAS.reduce((s, a) => s + shares[a], 0) !== 10_000) throw new GovReject('out_of_range', 'As fatias precisam somar 100,00%. Nada foi alterado.');
    // Serializa decretos e leis concorrentes sobre fiscal_params (a cópia lê a linha de maior id).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:fiscal_params'))`);
    const target = nextWeek(weekOf(virtualTime)).period;
    const done = await client.query(`SELECT 1 FROM fiscal_params WHERE valid_from_week = $1 AND starts_with(caused_by, 'decree:') LIMIT 1`, [target]);
    if (done.rows[0]) throw new GovReject('decree_limit', `Já existe um decreto para a semana ${target}. Nada foi alterado.`);
    const law = await lastLawFiscal(client);
    if (!law) throw new GovReject('wrong_phase', 'O orçamento ainda não foi definido. Nada foi alterado.');
    if (AREAS.some((a) => Math.abs(shares[a] - law.shares_bps[a]) > options.decreeShiftBps)) throw new GovReject('decree_limit');
    if (AREAS.every((a) => shares[a] === law.shares_bps[a])) {
      const latest = await client.query<{ shares_bps: Record<Area, number> }>('SELECT shares_bps FROM fiscal_params ORDER BY id DESC LIMIT 1');
      if (AREAS.every((a) => shares[a] === latest.rows[0]!.shares_bps[a])) throw new GovReject('out_of_range', 'O decreto não muda nada. Nada foi alterado.');
    }
    await client.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       SELECT $1, income_tax_bps, consumption_tax_bps, spending_weekly_cents, $2::jsonb, $3 FROM fiscal_params ORDER BY id DESC LIMIT 1`,
      [target, JSON.stringify(shares), `decree:${eventId}`],
    );
    return { text: `Decreto assinado: o novo gasto por área vale a partir de ${target}.` };
  },
};

const AREA_NAME: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };

/** "Saúde $ 1.000 e Segurança $ 500": áreas com valor > 0, na ordem fixa. */
export function areaMoneyList(v: Record<Area, number>): string {
  const parts = AREAS.filter((a) => v[a] > 0).map((a) => `${AREA_NAME[a]} ${fmtMoney(v[a])}`);
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} e ${parts[parts.length - 1]}`;
}

/** bps de uma área: inteiro (ou texto de dígitos, como o menu manda) de 0 a 10000; vazio = mantém. */
const freezeBpsParam = z
  .union([z.number(), z.string().trim().regex(/^\d{1,5}$/).transform(Number), z.literal(''), z.null()])
  .transform((v) => (v === '' || v === null ? undefined : v))
  .pipe(z.number().int().min(0).max(10_000).optional());

/** Params do `budget.freeze`: só as quatro áreas (chave desconhecida é recusa). */
export const budgetFreezeParamsSchema = z.strictObject(
  Object.fromEntries(AREAS.map((a) => [a, freezeBpsParam.optional()])) as Record<Area, z.ZodOptional<typeof freezeBpsParam>>,
);

/**
 * Decreto de contingenciamento (freeze.ts; LRF, art. 9): congela parte do gasto semanal de uma ou
 * mais áreas, sem a Assembleia. Os params são o NOVO estado, em bps do gasto da área (0 = nada
 * congelado; área ausente fica como está); descongelar é pedir menos. Cada área vai até
 * `law.freezeMaxBps` (30% por padrão). Uma linha nova em gov_budget_freezes, valendo da semana
 * seguinte, causa `decree:<event_id>`; um decreto de contingenciamento por semana fiscal (separado
 * do decreto de remanejamento, que é outro ato). O congelado fica no tesouro (spendFor).
 */
export const budgetFreeze: GovActionDef = {
  mutating: true,
  governorOnly: true,
  view: 'fiscal',
  async run({ client, params, eventId, virtualTime, options }) {
    const max = (options.law ?? DEFAULT_GOV_OPTIONS).freezeMaxBps;
    const parsed = budgetFreezeParamsSchema.safeParse(params);
    if (!parsed.success) throw new GovReject('out_of_range', 'Valor de contingenciamento inválido: use de 0 a 10000 centésimos de % por área. Nada foi alterado.');
    const given = AREAS.filter((a) => parsed.data[a] !== undefined);
    if (given.length === 0) throw new GovReject('out_of_range', 'Diga quanto congelar em pelo menos uma área. Nada foi alterado.');
    const asked = Object.fromEntries(given.map((a) => [a, parsed.data[a]!])) as Partial<FreezeBps>;
    const over = given.filter((a) => asked[a]! > max);
    if (over.length > 0) {
      throw new GovReject('decree_limit', `O contingenciamento passa do limite de ${fmtBps(max)} do gasto da área (${over.map((a) => AREA_NAME[a]).join(', ')}). Nada foi alterado.`);
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:budget_freeze'))`);
    const target = nextWeek(weekOf(virtualTime)).period;
    const done = await client.query('SELECT 1 FROM gov_budget_freezes WHERE valid_from_week = $1 LIMIT 1', [target]);
    if (done.rows[0]) throw new GovReject('decree_limit', `Já existe um decreto de contingenciamento para a semana ${target}. Nada foi alterado.`);
    const fiscal = (await fiscalParamsFor(client, target)) ?? null;
    if (!fiscal) throw new GovReject('wrong_phase', 'O orçamento ainda não foi definido. Nada foi alterado.');
    const [latest] = await latestFreezes(client, 1);
    const before: FreezeBps = latest ? latest.frozen_bps : freezeOf(null);
    const next: FreezeBps = { ...before, ...asked };
    if (AREAS.every((a) => next[a] === before[a])) throw new GovReject('out_of_range', 'O decreto não muda nada no contingenciamento. Nada foi alterado.');
    const law = spendOf(fiscal);
    const frozen = frozenOf(law, next);
    const was = frozenOf(law, before);
    await client.query(
      `INSERT INTO gov_budget_freezes (valid_from_week, frozen_bps, detail, event_id, created_virtual, caused_by)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6)`,
      [
        target,
        JSON.stringify(next),
        JSON.stringify({ previous_bps: before, law_cents: law, frozen_cents: frozen, previous_frozen_cents: was, fiscal_id: fiscal.id, max_bps: max }),
        eventId,
        virtualTime,
        `decree:${eventId}`,
      ],
    );
    const total = sumAreas(frozen);
    const delta = total - sumAreas(was);
    if (total === 0) return { text: `Decreto assinado: todo o gasto volta a ser liberado a partir de ${target}.` };
    const head = `Contingenciamento assinado: ${fmtMoney(total)} por semana ficam no caixa a partir de ${target}`;
    const diff = delta === 0 ? 'o mesmo total de hoje' : `${fmtMoney(Math.abs(delta))} ${delta > 0 ? 'a mais' : 'a menos'} que hoje`;
    const full = `${head} (${areaMoneyList(frozen)}; ${diff}).`;
    return { text: full.length <= 200 ? full : `${head} (${diff}).` };
  },
};

export function defaultGovRegistry(): GovRegistry {
  const r = new GovRegistry();
  for (const v of VIEW_ORDER) r.setView(v, DEFAULT_GOV_VIEWS[v]);
  r.registerAction('budget.decree', budgetDecree);
  r.registerAction('budget.freeze', budgetFreeze);
  // Parte 2 (F5-14): projetos de lei e nomeações. A recusa do domínio vira GovReject; o savepoint
  // do despacho desfaz o que a ação já tinha gravado.
  r.setView('bills', billsView);
  for (const [name, a] of Object.entries(LAW_ACTIONS)) {
    r.registerAction(name, {
      mutating: true,
      governorOnly: true,
      view: a.view,
      async run(ctx) {
        const out = await a.run(ctx.client, ctx.options.law ?? DEFAULT_GOV_OPTIONS, {
          citizenId: ctx.actor.citizenId!,
          params: ctx.params,
          at: ctx.virtualTime,
          causedBy: ctx.causedBy,
        });
        if (!out.ok) throw new GovReject(out.reason);
        return { text: out.text };
      },
    });
  }
  return r;
}

// --------------------------------------------------------------------------------------------
// Montagem do painel
// --------------------------------------------------------------------------------------------

export async function buildPanel(
  registry: GovRegistry,
  ctx: { client: PoolClient; virtualTime: Date; actor: GovActor; options: GovPanelOptions; causedBy?: string },
  requested: string | undefined,
  notice?: GovPanel['notice'],
): Promise<PanelBody> {
  const inOffice = ctx.actor.governorMandateId !== null;
  const allowed = registry.viewNames().filter((v) => inOffice || registry.views.get(v)!.public);
  let view = requested && allowed.includes(requested) ? requested : allowed[0]!;
  // Quem não governa e pede uma visão do governo: a primeira pública, com not_governor (§5.2).
  if (!inOffice && !notice) notice = { code: 'not_governor', text: REJECT_TEXT.not_governor };
  if (requested && !registry.views.has(requested)) notice ??= { code: 'out_of_range', text: 'Visão desconhecida.' };
  const vctx: PanelViewContext = {
    client: ctx.client,
    virtualTime: ctx.virtualTime,
    inOffice,
    decreeShiftBps: ctx.options.decreeShiftBps,
    law: ctx.options.law ?? DEFAULT_GOV_OPTIONS,
    governorMandateId: ctx.actor.governorMandateId,
  };
  const def = registry.views.get(view)!;
  const built = await def.build(vctx);
  const nav: PanelOption[] = allowed
    .filter((v) => v !== view)
    .map((v) => ({ label: `Ver: ${registry.views.get(v)!.title}`, action: 'panel.view', params: { view: v } }));
  view = def.title;
  // Barra do topo (Gabinete v2), em toda visão que já manda `data`.
  const data = built.data ? { ...built.data, head: await headOf(ctx.client, ctx.virtualTime, inOffice, vctx.law, vctx.decreeShiftBps) } : undefined;
  const checked = data ? govPanelDataSchema.safeParse(data) : null;
  if (checked && !checked.success) {
    // Fora do contrato: o painel segue só com o texto, mas fica registrado (bug do motor, não do jogador).
    // Um alerta por visão por hora enquanto ninguém reconhecer: leituras repetidas não inundam a tabela.
    await ctx.client.query(
      `INSERT INTO system_alerts (kind, severity, caused_by, detail)
       SELECT 'gov.panel_data_invalid', 'warning', $1, $2::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM system_alerts WHERE kind = 'gov.panel_data_invalid' AND acknowledged_at IS NULL
                             AND detail->>'view' = $3 AND created_at > now() - interval '1 hour')`,
      [
        ctx.causedBy ?? `gov_panel:${def.title}`,
        JSON.stringify({ view: data!.view, issues: checked.error.issues.slice(0, 5).map((i) => ({ path: i.path.join('.'), message: i.message })) }),
        String(data!.view),
      ],
    );
  }
  return {
    title: inOffice ? `Governo de San Andreas: ${view}` : `Governo de San Andreas: ${view} (leitura)`,
    sections: built.sections.slice(0, 8).map((s) => ({ title: s.title, rows: s.rows.slice(0, 40) })),
    // As abas nunca saem pelo limite de 20 opções: o corte é nas ações.
    options: [...(built.options ?? []).slice(0, Math.max(0, 20 - nav.length)), ...nav].slice(0, 20),
    ...(notice ? { notice } : {}),
    // Gabinete v2: o campo estruturado é opcional; se sair do contrato, o painel segue só com o texto.
    // Vai o resultado do parse, não o objeto montado: campo fora do esquema nunca chega ao jogador.
    ...(checked?.success ? { data: checked.data } : {}),
  };
}

// --------------------------------------------------------------------------------------------
// Despacho do evento
// --------------------------------------------------------------------------------------------

export interface GovActionOutcome {
  kind: 'view' | 'ok' | 'rejected' | 'duplicate';
  reason?: GovRejectCode;
  panel: PanelBody;
}

async function recentActions(client: Db, citizenid: string, windowS: number): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM gov_actions WHERE citizenid = $1 AND created_at > now() - make_interval(secs => $2)`,
    [citizenid, windowS],
  );
  return rows[0]!.n;
}

/**
 * Processa um `gov.action` na transação do evento e devolve o painel de resposta. Não enfileira:
 * quem chama (o handler) decide se emite, pelo portão de versão do contrato.
 */
export async function handleGovAction(
  registry: GovRegistry,
  client: PoolClient,
  event: { id: string; citizenid: string; action: string; params: Record<string, unknown>; virtualTime: Date },
  options: GovPanelOptions,
): Promise<GovActionOutcome> {
  const prior = await client.query<{ panel: PanelBody; result: string; reason_code: GovRejectCode | null }>(
    'SELECT panel, result, reason_code FROM gov_actions WHERE event_id = $1',
    [event.id],
  );
  if (prior.rows[0]) return { kind: 'duplicate', panel: prior.rows[0].panel, ...(prior.rows[0].reason_code ? { reason: prior.rows[0].reason_code } : {}) };

  const actor = await resolveActor(client, event.citizenid);
  const pctx = { client, virtualTime: event.virtualTime, actor, options, causedBy: `event:${event.id}` };

  if (event.action === 'panel.view') {
    const view = typeof event.params.view === 'string' ? event.params.view : undefined;
    const inOffice = actor.governorMandateId !== null;
    const notice =
      view && registry.views.has(view) && !inOffice && !registry.views.get(view)!.public
        ? { code: 'not_governor', text: REJECT_TEXT.not_governor }
        : undefined;
    return { kind: 'view', panel: await buildPanel(registry, pctx, view, notice) };
  }

  const def = registry.actions.get(event.action);
  const inOffice = actor.governorMandateId !== null;
  let reason: GovRejectCode | undefined;
  let text = '';
  let view = def?.view;

  if ((await recentActions(client, event.citizenid, options.actionRate.windowS)) >= options.actionRate.max) reason = 'rate_limited';
  else if (!inOffice && (def?.governorOnly ?? true)) reason = 'not_governor';
  else if (!def) reason = 'unsupported_action';
  else {
    // Savepoint: a recusa no meio da ação desfaz o que ela já tinha gravado ("nenhuma recusa grava efeito").
    await client.query('SAVEPOINT gov_action');
    try {
      const r = await def.run({ client, actor, params: event.params, eventId: event.id, causedBy: `event:${event.id}`, virtualTime: event.virtualTime, options });
      await client.query('RELEASE SAVEPOINT gov_action');
      text = r.text;
      view = r.view ?? def.view;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT gov_action');
      if (!(err instanceof GovReject)) throw err;
      reason = err.code;
      text = err.text;
    }
  }
  const notice = reason ? { code: reason, text: text || REJECT_TEXT[reason] } : { code: 'ok', text };
  const panel = await buildPanel(registry, pctx, view, notice);
  await client.query(
    `INSERT INTO gov_actions (event_id, citizenid, citizen_id, action, params, result, reason_code, panel, caused_by, created_virtual)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9, $10)`,
    [event.id, event.citizenid, actor.citizenId, event.action, JSON.stringify(event.params), reason ? 'rejected' : 'ok', reason ?? null,
      JSON.stringify(panel), `event:${event.id}`, event.virtualTime],
  );
  return reason ? { kind: 'rejected', reason, panel } : { kind: 'ok', panel };
}

/** Versão `<maior>.<menor>` ≥ outra. */
export function contractAtLeast(version: string, min: string): boolean {
  const [a = 0, b = 0] = version.split('.').map(Number);
  const [c = 0, d = 0] = min.split('.').map(Number);
  return a !== c ? a > c : b >= d;
}
export const GOV_PANEL_MIN_CONTRACT = '0.5';

/**
 * Handler do `gov.action` (só com LW_GOV_ENABLED; não roda no replay). Com a ponte abaixo da v0.5
 * nada do painel é emitido (o alerta `gov.panel_unsupported` é do boot: ensureGovPanelSupport).
 */
export function registerGovPanel(
  registry: EventHandlerRegistry,
  opts: GovPanelOptions & { contractVersion: string; gov?: GovRegistry },
): GovRegistry {
  const gov = opts.gov ?? defaultGovRegistry();
  const supported = contractAtLeast(opts.contractVersion, GOV_PANEL_MIN_CONTRACT);
  registry.on('gov.action', 'government.panel', async (event: StoredEvent<'gov.action'>, ctx) => {
    // citizenid fora do formato de comando (A-Za-z0-9, até 32): não há a quem responder.
    if (!/^[A-Za-z0-9]{1,32}$/.test(event.payload.citizenid)) {
      ctx.log.warn({ caused_by: ctx.causedBy }, 'governo: gov.action com citizenid fora do formato; ignorado');
      return;
    }
    if (!supported) {
      ctx.log.warn({ caused_by: ctx.causedBy }, 'governo: gov.action com a ponte abaixo da v0.5; painel não emitido');
      return;
    }
    const vt = event.virtual_time ?? (await ctx.client.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
    const out = await handleGovAction(gov, ctx.client, { id: event.id, ...event.payload, params: event.payload.params ?? {}, virtualTime: vt }, opts);
    ctx.enqueueCommand({
      type: 'gov.panel',
      payload: { citizenid: event.payload.citizenid, reply_to: event.id, ...out.panel },
      causedBy: ctx.causedBy,
      idempotencyKey: `gov:panel:${event.id}`,
    });
  });
  return gov;
}

/** Portão do boot (§5.1): com o governo ligado e a ponte abaixo da v0.5, um alerta por boot. */
export async function ensureGovPanelSupport(client: Db, contractVersion: string, bootId: string): Promise<boolean> {
  if (contractAtLeast(contractVersion, GOV_PANEL_MIN_CONTRACT)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.panel_unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ contract_version: contractVersion, required: GOV_PANEL_MIN_CONTRACT })],
  );
  return false;
}
