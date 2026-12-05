import type { PoolClient } from '../../db.js';
import type { PolicyEffect, PolicyMeasure, PolicyReaction, PolicyReactionsPort } from '../relations/politics.js';
import { ensureNpcInterests, interestTermStates, type Interest } from './interests.js';
import type { GovOptions } from './options.js';
import { applyEffects, billEffectsSchema, type FiscalState } from './vote.js';

/**
 * Leis mexem em relações (emenda 3 do ADR 0011; fonte `politics` do ADR 0010 §4.4). O governo diz,
 * para cada medida, quanto ela atingiu os interesses de cada personagem político; o
 * RelationshipEventConsumer transforma isso em gratidão ou rancor pelo governador em exercício.
 *
 * Medidas (a fila são as que ainda não têm linha em gov_policy_reactions):
 * - `fiscal:<id>`: uma linha nova de fiscal_params que não é do seed, no instante em que passa a
 *   valer (segunda-feira 00:00 da semana `valid_from_week`): lei sancionada (`bill:...`), decreto
 *   (`decree:...`) ou qualquer outra mudança fiscal, como um contingenciamento. O antes é a linha
 *   anterior (maior id menor); o impacto é o I da pessoa entre as duas.
 * - `bill:<id>:vetoed`: o veto, no instante do evento. O impacto é o I do projeto contra a linha
 *   fiscal vigente no veto, com o sinal trocado (quem ganharia com a lei perde com o veto).
 *
 * Votação e rejeição na Assembleia não entram: quem decide ali são os próprios deputados.
 *
 * O objeto é o governador em exercício NO INSTANTE da medida (R1), não o de quando o consumidor
 * passa. Uma medida cujo antes/depois não se reconstrói (sem linha anterior, projeto sumido) é
 * registrada com impacto 0, e o consumidor a marca `none` (R2): não volta à fila.
 */
export class GovPolicyReactions implements PolicyReactionsPort {
  constructor(private readonly o: Pick<GovOptions, 'worldSeed'>) {}

  async pending(client: PoolClient, at: Date, limit: number): Promise<{ causes: number; reactions: PolicyReaction[] }> {
    // Primeiro as causas pendentes (R3): sem medida na fila, nada de semear nem de ler os interesses.
    const { rows } = await client.query<{ cause: string; fiscal_id: string | null; bill_id: string | null; src: string; at: Date }>(
      `SELECT * FROM (
         SELECT 'fiscal:' || f.id AS cause, f.id::text AS fiscal_id, NULL::uuid AS bill_id, f.caused_by AS src,
                (to_date(f.valid_from_week || '-1', 'IYYY-"W"IW-ID')::timestamp AT TIME ZONE 'UTC') AS at
           FROM fiscal_params f
          WHERE f.caused_by NOT LIKE 'seed:%'
            AND NOT EXISTS (SELECT 1 FROM gov_policy_reactions r WHERE r.cause = 'fiscal:' || f.id)
         UNION ALL
         SELECT 'bill:' || e.bill_id || ':vetoed', NULL, e.bill_id, e.caused_by, e.virtual_time
           FROM bill_events e
          WHERE e.status = 'vetoed'
            AND NOT EXISTS (SELECT 1 FROM gov_policy_reactions r WHERE r.cause = 'bill:' || e.bill_id || ':vetoed')
       ) q
       WHERE q.at <= $1
       ORDER BY q.at, q.cause
       LIMIT $2`,
      [at, limit],
    );
    if (rows.length === 0) return { causes: 0, reactions: [] };
    // Quem assumiu um cargo depois do seed (ou mudou de cargo) tem os interesses em dia antes de sentir a medida.
    await ensureNpcInterests(client, this.o.worldSeed);
    const subjects = await politicalSubjects(client);
    if (subjects.size === 0) return { causes: 0, reactions: [] };
    const reactions: PolicyReaction[] = [];
    for (const r of rows) {
      const when = new Date(r.at);
      const object = await governorAt(client, when);
      const states = r.fiscal_id ? await fiscalChange(client, Number(r.fiscal_id)) : await vetoChange(client, r.bill_id!);
      const measure: PolicyMeasure = r.bill_id ? 'veto' : r.src.startsWith('bill:') ? 'law' : r.src.startsWith('decree:') ? 'decree' : 'fiscal';
      for (const [subject, interests] of subjects) {
        if (subject === object) continue;
        const impact = states ? interestTermStates(states.before, states.after, interests) * (r.bill_id ? -1 : 1) : 0;
        reactions.push({ cause: r.cause, measure, subject, object, impact: impact + 0, at: when });
      }
    }
    return { causes: rows.length, reactions };
  }

  async record(client: PoolClient, rows: ReadonlyArray<PolicyReaction & { effect: PolicyEffect }>): Promise<void> {
    for (const r of rows) {
      await client.query(
        `INSERT INTO gov_policy_reactions (cause, subject_id, measure, object_id, impact, effect, virtual_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (cause, subject_id) DO NOTHING`,
        [r.cause, r.subject, r.measure, r.object, r.impact, r.effect, r.at],
      );
    }
  }
}

/**
 * O governador em exercício no instante `at` (R1): o mandato que começou até `at` e não tinha
 * terminado. Sem início gravado, vale desde sempre. Nulo sem titular (cargo reservado ao jogador).
 */
export async function governorAt(client: Pick<PoolClient, 'query'>, at: Date): Promise<string | null> {
  const { rows } = await client.query<{ h: string | null }>(
    `SELECT holder_citizen_id AS h FROM mandates
      WHERE office_code = 'state.governor' AND status IN ('active', 'ended')
        AND (started_virtual IS NULL OR started_virtual <= $1) AND (ended_virtual IS NULL OR ended_virtual > $1)
      ORDER BY started_virtual DESC NULLS LAST, id LIMIT 1`,
    [at],
  );
  return rows[0]?.h ?? null;
}

/** Personagens políticos com interesses: NPC individualizado e vivo (só eles têm estado, ADR 0010 §4.5). */
async function politicalSubjects(client: Pick<PoolClient, 'query'>): Promise<Map<string, Interest[]>> {
  const { rows } = await client.query<Interest & { citizen_id: string }>(
    `SELECT i.citizen_id, i.sector, i.stance, i.weight
       FROM npc_interests i JOIN citizens c ON c.id = i.citizen_id
      WHERE c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive'
      ORDER BY i.citizen_id, array_position(ARRAY['security', 'health', 'education', 'infrastructure', 'taxes'], i.sector)`,
  );
  const out = new Map<string, Interest[]>();
  for (const { citizen_id, ...i } of rows) out.set(citizen_id, [...(out.get(citizen_id) ?? []), i]);
  return out;
}

type FiscalRow = FiscalState & { id: string; spending_weekly_cents: number };

function stateOf(r: FiscalRow): FiscalState {
  return {
    income_tax_bps: r.income_tax_bps,
    consumption_tax_bps: r.consumption_tax_bps,
    spending_weekly_cents: Number(r.spending_weekly_cents),
    shares_bps: r.shares_bps,
  };
}

const FISCAL_COLUMNS = 'id, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps';

/** A linha `id` e a anterior a ela (maior id menor). */
async function fiscalChange(client: Pick<PoolClient, 'query'>, id: number): Promise<{ before: FiscalState; after: FiscalState } | null> {
  const { rows } = await client.query<FiscalRow>(
    `(SELECT ${FISCAL_COLUMNS} FROM fiscal_params WHERE id = $1)
     UNION ALL
     (SELECT ${FISCAL_COLUMNS} FROM fiscal_params WHERE id < $1 ORDER BY id DESC LIMIT 1)`,
    [id],
  );
  const after = rows.find((r) => Number(r.id) === id);
  const before = rows.find((r) => Number(r.id) !== id);
  return after && before ? { before: stateOf(before), after: stateOf(after) } : null;
}

/** O projeto vetado contra a linha fiscal vigente no veto (a de maior id gravada até ele). */
async function vetoChange(client: Pick<PoolClient, 'query'>, billId: string): Promise<{ before: FiscalState; after: FiscalState } | null> {
  const { rows } = await client.query<FiscalRow & { effects: unknown }>(
    `SELECT f.id, f.income_tax_bps, f.consumption_tax_bps, f.spending_weekly_cents, f.shares_bps, b.effects
       FROM bills b
       JOIN bill_events e ON e.bill_id = b.id AND e.status = 'vetoed'
       JOIN LATERAL (SELECT ${FISCAL_COLUMNS} FROM fiscal_params WHERE created_at <= e.created_at ORDER BY id DESC LIMIT 1) f ON true
      WHERE b.id = $1`,
    [billId],
  );
  const r = rows[0];
  if (!r) return null;
  const before = stateOf(r);
  return { before, after: applyEffects(before, billEffectsSchema.parse(r.effects)) };
}
