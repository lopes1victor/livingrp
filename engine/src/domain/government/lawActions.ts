import type { PoolClient } from '../../db.js';
import { appointSecretary, dismissSecretary } from './appointments.js';
import { billByNumber, decideBill, proposeBill, reject, setBillPosition, type GovResult } from './bills.js';
import type { GovOptions } from './options.js';
import { scopeOfIndex } from './lawPanel.js';

/**
 * Ações do painel da parte 2 (ADR 0011 §5.3): projetos de lei e nomeações, prontas para o despacho
 * do painel (#86, F5-02) registrar por nome com `registerAction`. Este módulo não conhece o
 * despacho nem o contrato: cada ação lê os `params` do `gov.action`, chama a regra do domínio e
 * devolve `{ ok: true, text }` ou a recusa da lista fechada do §5.3 (`{ ok: false, reason }`).
 * Nenhuma recusa grava efeito.
 *
 * O decreto (`budget.decree`) é do #86. O voto dos deputados não é ação do painel: sai da sessão.
 *
 * Uso esperado no painel (o adaptador troca a recusa pela exceção de recusa do despacho):
 *
 *   for (const [name, a] of Object.entries(LAW_ACTIONS)) {
 *     registry.registerAction(name, { mutating: true, governorOnly: true, view: a.view, run: async (ctx) => {
 *       const r = await a.run(ctx.client, govOptions, { citizenId: ctx.actor.citizenId!, params: ctx.params, at: ctx.virtualTime, causedBy: ctx.causedBy });
 *       if (!r.ok) throw new GovReject(r.reason);
 *       return { text: r.text };
 *     } });
 *   }
 */

export interface LawActionInput {
  /** Cidadão do motor de quem age (o painel resolve pelo citizenid do servidor da ponte). */
  citizenId: string;
  params: Record<string, unknown>;
  at: Date;
  causedBy: string;
}

export interface LawActionSpec {
  /** Visão do painel mostrada depois da ação. */
  view: 'bills' | 'people';
  run(client: PoolClient, o: GovOptions, input: LawActionInput): Promise<GovResult<{ text: string }>>;
}

export type LawActionName = 'bill.propose' | 'bill.position' | 'bill.sanction' | 'bill.veto' | 'office.appoint' | 'office.dismiss';

/** Inteiro vindo do painel (número ou texto numérico); null se não for inteiro. */
export function intOf(raw: unknown): number | null {
  const v = typeof raw === 'string' && /^-?\d{1,13}$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}

/**
 * Efeitos do projeto: `params.effects` (lista), ou um efeito só com os campos soltos do formulário
 * (`kind` mais `tax`/`rate_bps`, `weekly_cents` ou as 4 fatias). Números em texto viram inteiros; o
 * schema do §4.1 confere o resto (proposeBill).
 */
export function effectsFromParams(params: Record<string, unknown>): unknown {
  const norm = (e: unknown): unknown => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return e;
    const o = e as Record<string, unknown>;
    if (o.kind === 'set_tax_rate') return { kind: o.kind, tax: o.tax, rate_bps: intOf(o.rate_bps) ?? o.rate_bps };
    if (o.kind === 'set_spending_total') return { kind: o.kind, weekly_cents: intOf(o.weekly_cents) ?? o.weekly_cents };
    if (o.kind === 'set_budget_shares') {
      const src = (o.shares_bps && typeof o.shares_bps === 'object' ? o.shares_bps : o) as Record<string, unknown>;
      const shares = Object.fromEntries(['security', 'health', 'education', 'infrastructure'].map((a) => [a, intOf(src[a]) ?? src[a]]));
      return { kind: o.kind, shares_bps: shares };
    }
    if (o.kind === 'set_policy_param') {
      // Do formulário: `region` é o índice da entrada "Onde" (0 estado, 1..3 municípios); sem ele,
      // `scope` explícito ou o estado. Índice fora da lista vira escopo vazio (recusa no schema).
      const idx = o.region === undefined ? null : intOf(o.region);
      const scope = typeof o.scope === 'string' ? o.scope : o.region === undefined ? 'state' : idx === null ? '' : (scopeOfIndex(idx) ?? '');
      return { kind: o.kind, param: o.param, scope, value: intOf(o.value) ?? o.value };
    }
    return e;
  };
  if (Array.isArray(params.effects)) return params.effects.map(norm);
  return [norm(params)];
}

async function billIdOf(client: PoolClient, params: Record<string, unknown>): Promise<string | null> {
  const n = intOf(params.bill);
  if (n === null || n < 1) return null;
  return (await billByNumber(client, n))?.id ?? null;
}

const fail = <T>(r: { ok: false; reason: Parameters<typeof reject>[0] }): GovResult<T> => r;

export const LAW_ACTIONS: Record<LawActionName, LawActionSpec> = {
  'bill.propose': {
    view: 'bills',
    async run(client, o, i) {
      const r = await proposeBill(client, o, { citizenId: i.citizenId, title: String(i.params.title ?? ''), effects: effectsFromParams(i.params), at: i.at, causedBy: i.causedBy });
      return r.ok ? { ok: true, text: `Projeto ${r.number} enviado à assembleia: em votação.` } : fail(r);
    },
  },
  'bill.position': {
    view: 'bills',
    async run(client, _o, i) {
      const id = await billIdOf(client, i.params);
      const position = intOf(i.params.position);
      if (!id || position === null) return reject('out_of_range');
      const r = await setBillPosition(client, { citizenId: i.citizenId, billId: id, position, at: i.at, causedBy: i.causedBy });
      return r.ok ? { ok: true, text: 'Posição do governo registrada.' } : fail(r);
    },
  },
  'bill.sanction': {
    view: 'bills',
    async run(client, _o, i) {
      const id = await billIdOf(client, i.params);
      if (!id) return reject('out_of_range');
      const r = await decideBill(client, { citizenId: i.citizenId, billId: id, decision: 'sanction', at: i.at, causedBy: i.causedBy });
      return r.ok ? { ok: true, text: 'Lei sancionada: vale a partir da próxima semana fiscal.' } : fail(r);
    },
  },
  'bill.veto': {
    view: 'bills',
    async run(client, _o, i) {
      const id = await billIdOf(client, i.params);
      if (!id) return reject('out_of_range');
      const r = await decideBill(client, { citizenId: i.citizenId, billId: id, decision: 'veto', at: i.at, causedBy: i.causedBy });
      return r.ok ? { ok: true, text: 'Projeto vetado.' } : fail(r);
    },
  },
  'office.appoint': {
    view: 'people',
    async run(client, _o, i) {
      const office = typeof i.params.office === 'string' ? i.params.office : '';
      const appointee = typeof i.params.appointee === 'string' && /^[0-9a-f-]{36}$/i.test(i.params.appointee) ? i.params.appointee : null;
      if (!appointee) return reject('invalid_appointee');
      const r = await appointSecretary(client, { citizenId: i.citizenId, officeCode: office, appointeeId: appointee, at: i.at, causedBy: i.causedBy });
      if (!r.ok) return fail(r);
      return { ok: true, text: r.status === 'pending' ? 'Nomeação registrada: a posse espera o fim da votação.' : 'Nomeação feita: posse imediata.' };
    },
  },
  'office.dismiss': {
    view: 'people',
    async run(client, _o, i) {
      const office = typeof i.params.office === 'string' ? i.params.office : '';
      const r = await dismissSecretary(client, { citizenId: i.citizenId, officeCode: office, at: i.at, causedBy: i.causedBy });
      return r.ok ? { ok: true, text: 'Exoneração feita.' } : fail(r);
    },
  },
};
