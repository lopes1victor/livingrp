import type { PoolClient } from '../../db.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import { LAW_CATALOG, policySpec, type PolicyEffect } from './lawCatalog.js';

/**
 * Parâmetros de política vigentes (ADR 0014 §4.3), a tabela `policy_params` da 0065.
 *
 * - Vigente na semana W para (param, scope): a linha de maior id com `valid_from_week <= W`.
 * - Região sem linha própria lê a linha `state`; sem nenhuma, o valor do seed (a configuração LW_*).
 * - Uma leitura devolve todo o catálogo de uma vez (uma consulta pelo índice
 *   `policy_params_lookup_idx`), com o escopo de onde veio cada valor, para os `inputs` gravarem.
 *
 * Só lê `policy_params`; quem grava é a vigência da lei (`enactPolicyRows`). Nenhum indicador é
 * escrito aqui (LEI-10).
 */

type Db = Pick<PoolClient, 'query'>;

export interface PolicyReading {
  value: number;
  /** De onde veio: o código da região, `state` ou `seed`. */
  scope: string;
}

export type PolicySnapshot = Record<string, PolicyReading>;

/** Valores vigentes de todo o catálogo na semana `week` (YYYY-Www) para a região (null = só o estado). */
export async function policySnapshot(client: Db, week: string, region: string | null, seeds: Readonly<Record<string, number>>): Promise<PolicySnapshot> {
  const scopes = region && region !== 'state' ? [region, 'state'] : ['state'];
  const { rows } = await client.query<{ param: string; scope: string; value: string }>(
    `SELECT DISTINCT ON (param) param, scope, value FROM policy_params
      WHERE valid_from_week <= $1 AND scope = ANY($2::text[])
      ORDER BY param, (scope = 'state'), id DESC`,
    [week, scopes],
  );
  const out: PolicySnapshot = {};
  for (const s of LAW_CATALOG) out[s.key] = { value: seeds[s.key]!, scope: 'seed' };
  for (const r of rows) if (policySpec(r.param)) out[r.param] = { value: Number(r.value), scope: r.scope };
  return out;
}

/** `policyAt` do ADR: o vigente de um parâmetro no instante virtual (semana fiscal de `at`). */
export async function policyAt(client: Db, param: string, scope: string, at: Date, seeds: Readonly<Record<string, number>>): Promise<PolicyReading> {
  const snap = await policySnapshot(client, weekOf(at).period, scope === 'state' ? null : scope, seeds);
  const r = snap[param];
  if (!r) throw new Error(`leis: parâmetro fora do catálogo (${param})`);
  return r;
}

/** Só os valores (chave → número). */
export const valuesOf = (s: PolicySnapshot): Record<string, number> => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.value]));

/** Vigente de cada efeito de política no seu escopo em `at`, alinhado com os efeitos (null nos fiscais). */
export async function policyCurrents(
  client: Db,
  effects: ReadonlyArray<{ kind: string } | PolicyEffect>,
  at: Date,
  seeds: Readonly<Record<string, number>>,
): Promise<Array<number | null>> {
  const out: Array<number | null> = [];
  for (const e of effects) {
    if (e.kind !== 'set_policy_param') {
      out.push(null);
      continue;
    }
    const p = e as PolicyEffect;
    out.push((await policyAt(client, p.param, p.scope, at, seeds)).value);
  }
  return out;
}

/**
 * Vigência dos efeitos de política de uma lei (§4.3): uma linha por efeito, valendo da semana fiscal
 * seguinte a `t`, com `caused_by = bill:<id>:enacted`. Reprocessar não duplica (UNIQUE). Devolve as
 * linhas que existem com essa causa (gravadas agora ou antes).
 */
export async function enactPolicyRows(client: Db, billId: string, effects: readonly PolicyEffect[], t: Date): Promise<number> {
  const from = nextWeek(weekOf(t)).period;
  const cause = `bill:${billId}:enacted`;
  for (const e of effects) {
    await client.query(
      `INSERT INTO policy_params (param, scope, value, valid_from_week, caused_by, created_virtual)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (caused_by, param, scope) DO NOTHING`,
      [e.param, e.scope, e.value, from, cause, t],
    );
  }
  const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM policy_params WHERE caused_by = $1', [cause]);
  return rows[0]!.n;
}
