import type { TickContext } from '../../clock/scheduler.js';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { currentCellOf } from './cells.js';
import { populationConfig } from './config.js';
import { regionState } from './generator.js';
import { ensureCell, lockCellsInOrder, moveCell, moveCitizen, openEvent, REGIONS } from './ledger.js';

/**
 * Rebaixamento (ADR 0006 §8, F3-06). Nunca apaga: o cidadão vira 'aggregated', guarda nome,
 * família, memórias, contas e histórico, e volta a ser contado na célula atual dele.
 *
 * Rebaixa-se o DOMICÍLIO inteiro num evento só (ou ninguém). Proteções (qualquer uma impede):
 * ocupação vigente com jogador; qualquer contrato vigente (empregado ou empregador cidadão);
 * conversa com jogador nos últimos `recentDays` (memória 'told_by:<jogador>' ou
 * 'conversation:<inbound de jogador>', ou decisão do agente pedida por jogador); tarefa não terminada; conta pessoal com saldo ≠ 0; memória
 * importance ≥ 8 nos últimos 30 dias virtuais ou citado (nome completo) em memória recente de
 * outro individualizado; pedido de promoção aberto, ou promovido nos últimos 30 dias;
 * `demotion_locked_reason`; mandato `pending`, `active` ou `on_leave` (ADR 0011); jogador no domicílio.
 *
 * Chaves: `demote:<household_id>:tick:<N>` (tick `demographic` N) e
 * `demote:<household_id>:admin:<request_id>` (painel); sem domicílio, `citizen:<id>` no lugar
 * do household_id. Repetir a mesma chave não rebaixa de novo.
 */

export interface DemotionConfig {
  ratio: number;
  margin: number;
  perDay: number;
  recentDays: number;
  scan: number;
}

/** Padrões vindos de LW_POP_* (./config.ts), lidos na hora da chamada. */
export function demotionDefaults(): DemotionConfig {
  const c = populationConfig();
  return { ratio: c.ratio, margin: c.margin, perDay: c.demotionsPerDay, recentDays: c.demotionRecentDays, scan: 50 };
}

export type DemotionLock =
  | 'player_employment'
  | 'active_contract'
  | 'player_conversation'
  | 'active_task'
  | 'nonzero_balance'
  | 'important_memory'
  | 'cited_in_memory'
  | 'promotion_pending'
  | 'recent_promotion'
  | 'locked_reason'
  /** Preso, foragido, sendo conduzido ou alvo de operação policial aberta (ADR 0009 etapa 2). */
  | 'in_custody'
  | 'office_mandate'
  | 'player_in_household'
  | 'household_has_other_members';

export interface DemotionTarget {
  householdId?: string;
  citizenId?: string;
}

export interface DemoteInput extends DemotionTarget {
  /** 'tick:<N>' ou 'admin:<request_id>' — completa a chave `demote:<alvo>:<source>`. */
  source: string;
  causedBy: string;
  reason?: string;
  virtualTime: Date;
}

export type DemotionOutcome =
  | { outcome: 'demoted'; key: string; event_id: string; citizens: string[] }
  | { outcome: 'already'; key: string; citizens: string[] }
  | { outcome: 'locked'; key: string; citizens: string[]; locks: Record<string, DemotionLock[]> }
  | { outcome: 'nothing'; key: string | null; citizens: string[] }
  | { outcome: 'not_found'; key: null; citizens: string[] };

/** Proteções de cada cidadão (vazio = pode rebaixar). */
export async function demotionLocks(
  client: Pick<PoolClient, 'query'>,
  citizenIds: string[],
  at: Date,
  recentDays = demotionDefaults().recentDays,
): Promise<Record<string, DemotionLock[]>> {
  const { rows } = await client.query<{ id: string; locks: DemotionLock[] }>(
    `SELECT c.id, array_remove(ARRAY[
        CASE WHEN EXISTS (SELECT 1 FROM occupations o JOIN citizens e ON e.id = o.employer_citizen_id
                           WHERE o.citizen_id = c.id AND e.kind = 'player' AND o.valid_from <= $2
                             AND (o.valid_to IS NULL OR o.valid_to > $2)) THEN 'player_employment' END,
        CASE WHEN EXISTS (SELECT 1 FROM occupations o WHERE (o.citizen_id = c.id OR o.employer_citizen_id = c.id)
                             AND o.employer_citizen_id IS NOT NULL AND o.valid_from <= $2
                             AND (o.valid_to IS NULL OR o.valid_to > $2)) THEN 'active_contract' END,
        -- Fontes reais do agente (DecisionCommitter): 'told_by:<citizen_id do jogador>' e
        -- 'conversation:<id do phone.message.inbound>', cujo payload traz o citizenid Qbox de quem escreveu.
        CASE WHEN EXISTS (SELECT 1 FROM memories m JOIN citizens p ON p.kind = 'player' AND m.source = 'told_by:' || p.id::text
                           WHERE m.citizen_id = c.id AND m.virtual_time >= $2::timestamptz - make_interval(days => $3))
               OR EXISTS (SELECT 1 FROM memories m
                            JOIN world_events w ON m.source LIKE 'conversation:%'
                                 AND w.id::text = substr(m.source, length('conversation:') + 1)
                                 AND w.type = 'phone.message.inbound'
                            JOIN citizens p ON p.kind = 'player' AND p.qbox_citizenid = w.payload->>'from_citizenid'
                           WHERE m.citizen_id = c.id AND m.virtual_time >= $2::timestamptz - make_interval(days => $3))
               OR EXISTS (SELECT 1 FROM agent_decisions d JOIN citizens p ON p.id = d.requester_citizen_id AND p.kind = 'player'
                           WHERE d.citizen_id = c.id AND d.virtual_time >= $2::timestamptz - make_interval(days => $3))
             THEN 'player_conversation' END,
        CASE WHEN EXISTS (SELECT 1 FROM tasks t WHERE (t.assignee_citizen_id = c.id OR t.requester_citizen_id = c.id)
                             AND t.status NOT IN ('completed', 'failed', 'cancelled')) THEN 'active_task' END,
        -- ADR 0008 §6.4: só a conta pessoal de quem está vivo/desaparecido trava; a de um morto fica
        -- congelada à parte (herança) e não impede o rebaixamento do domicílio.
        CASE WHEN c.status IN ('alive', 'missing') AND EXISTS (SELECT 1 FROM accounts a WHERE a.owner_kind = 'citizen' AND a.owner_id = c.id
                             AND coalesce((SELECT sum(amount_cents) FROM ledger_entries le WHERE le.account_id = a.id), 0) <> 0)
             THEN 'nonzero_balance' END,
        CASE WHEN EXISTS (SELECT 1 FROM memories m WHERE m.citizen_id = c.id AND m.importance >= 8
                             AND m.virtual_time >= $2::timestamptz - make_interval(days => $3)) THEN 'important_memory' END,
        CASE WHEN EXISTS (SELECT 1 FROM memories m JOIN citizens o ON o.id = m.citizen_id
                           WHERE m.citizen_id <> c.id AND o.kind = 'npc' AND o.population_tier = 'individual'
                             AND m.virtual_time >= $2::timestamptz - make_interval(days => $3)
                             AND position(lower(c.first_name || ' ' || c.last_name) IN lower(m.content)) > 0) THEN 'cited_in_memory' END,
        CASE WHEN EXISTS (SELECT 1 FROM promotion_requests p
                           WHERE p.status IN ('open', 'deferred')
                             AND p.subject_key IN (SELECT q.subject_key FROM promotion_requests q WHERE q.citizen_id = c.id))
             THEN 'promotion_pending' END,
        CASE WHEN EXISTS (SELECT 1 FROM promotion_requests p WHERE p.citizen_id = c.id AND p.status = 'promoted'
                             AND p.virtual_time >= $2::timestamptz - make_interval(days => $3)) THEN 'recent_promotion' END,
        CASE WHEN c.demotion_locked_reason IS NOT NULL THEN 'locked_reason' END,
        CASE WHEN EXISTS (SELECT 1 FROM custody k WHERE k.citizen_id = c.id AND k.status IN ('booking', 'remand', 'serving', 'escaped'))
               OR EXISTS (SELECT 1 FROM custody_arrests a WHERE a.citizen_id = c.id AND a.custody_id IS NULL)
               OR EXISTS (SELECT 1 FROM police_operations o WHERE o.target_citizen_id = c.id AND o.state <> 'closed')
             THEN 'in_custody' END,
        -- ADR 0011 §3.3: quem tem mandato vivo não é rebaixado, lendo mandates (a trava office: é
        -- só informação e pode ter sido sobrescrita ou limpa).
        CASE WHEN EXISTS (SELECT 1 FROM mandates md WHERE md.holder_citizen_id = c.id
                             AND md.status IN ('pending', 'active', 'on_leave')) THEN 'office_mandate' END
      ], NULL)::text[] AS locks
       FROM citizens c WHERE c.id = ANY($1::uuid[])`,
    [citizenIds, at, recentDays],
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.locks]));
}

/** Rebaixa na transação do chamador (o tick usa savepoint por domicílio). */
export async function demoteInTx(client: PoolClient, input: DemoteInput): Promise<DemotionOutcome> {
  let householdId = input.householdId ?? null;
  if (!householdId && input.citizenId) {
    const hh = await client.query<{ household_id: string; n: number }>(
      `SELECT m.household_id, (SELECT count(*)::int FROM household_members x WHERE x.household_id = m.household_id AND x.left_at IS NULL) AS n
         FROM household_members m WHERE m.citizen_id = $1 AND m.left_at IS NULL`,
      [input.citizenId],
    );
    const h = hh.rows[0];
    if (h && h.n > 1) {
      // §8: rebaixa-se o domicílio inteiro, ou ninguém (DEM-04).
      return { outcome: 'locked', key: '', citizens: [input.citizenId], locks: { [input.citizenId]: ['household_has_other_members'] } };
    }
    if (h) householdId = h.household_id;
  }
  const target = householdId ?? `citizen:${input.citizenId}`;
  const key = `demote:${target}:${input.source}`;

  const members = householdId
    ? (
        await client.query<{ id: string; kind: string; population_tier: string | null; status: string }>(
          `SELECT c.id, c.kind, c.population_tier, c.status FROM household_members m JOIN citizens c ON c.id = m.citizen_id
            WHERE m.household_id = $1 AND m.left_at IS NULL ORDER BY c.id FOR UPDATE OF c`,
          [householdId],
        )
      ).rows
    : (
        await client.query<{ id: string; kind: string; population_tier: string | null; status: string }>(
          `SELECT id, kind, population_tier, status FROM citizens WHERE id = $1 FOR UPDATE`,
          [input.citizenId],
        )
      ).rows;
  if (members.length === 0) return { outcome: 'not_found', key: null, citizens: [] };

  const done = await client.query('SELECT 1 FROM demographic_events WHERE idempotency_key = $1', [key]);
  if ((done.rowCount ?? 0) > 0) return { outcome: 'already', key, citizens: members.map((m) => m.id) };

  const players = members.filter((m) => m.kind === 'player');
  const targets = members.filter((m) => m.kind === 'npc' && m.population_tier === 'individual' && (m.status === 'alive' || m.status === 'missing'));
  if (players.length > 0) {
    return { outcome: 'locked', key, citizens: targets.map((m) => m.id), locks: { household: ['player_in_household'] } }; // sem expor o id do jogador
  }
  if (targets.length === 0) return { outcome: 'nothing', key, citizens: [] };
  const ids = targets.map((m) => m.id);
  const locks = Object.fromEntries(Object.entries(await demotionLocks(client, ids, input.virtualTime)).filter(([, l]) => l.length > 0));
  if (Object.keys(locks).length > 0) return { outcome: 'locked', key, citizens: ids, locks };

  const ev = await openEvent(client, {
    idempotency_key: key,
    type: 'demotion',
    caused_by: input.causedBy,
    ...(input.reason ? { reason: input.reason } : {}),
    virtual_time: input.virtualTime,
  });
  if (!ev) return { outcome: 'already', key, citizens: ids };
  // Células primeiro, travadas na ordem única do domínio (lockCellsInOrder), depois os movimentos.
  const plan: Array<{ id: string; cellId: string }> = [];
  for (const m of targets) plan.push({ id: m.id, cellId: await ensureCell(client, await currentCellOf(client, m.id, input.virtualTime)) });
  await lockCellsInOrder(client, plan.map((p) => p.cellId));
  for (const m of plan) {
    const cellId = m.cellId;
    const region = (await client.query<{ region: string }>('SELECT region FROM citizens WHERE id = $1', [m.id])).rows[0]!.region;
    await moveCitizen(client, ev, m.id, region, -1);
    await moveCell(client, ev, cellId, 1);
    await client.query(`UPDATE citizens SET population_tier = 'aggregated', aggregated_in_cohort = $2 WHERE id = $1`, [m.id, cellId]);
  }
  return { outcome: 'demoted', key, event_id: ev, citizens: ids };
}

export async function demote(pool: Pool, input: DemoteInput): Promise<DemotionOutcome> {
  return withTransaction(pool, (client) => demoteInTx(client, input));
}

/**
 * Handler do tick `demographic` (§8/§9): em cada região acima de meta × (1 + margem), rebaixa até
 * `perDay` domicílios dos menos relevantes (sem memória recente primeiro). Cada domicílio num
 * savepoint: proteção ou erro não derrubam o tick (erro vira log de alerta).
 */
export function demotionsTickHandler(cfgIn: Partial<DemotionConfig> = {}) {
  return async (ctx: TickContext): Promise<void> => {
    const cfg = { ...demotionDefaults(), ...cfgIn };
    for (const region of REGIONS) {
      let st: { total: number; individuals: number };
      try {
        await ctx.client.query('SAVEPOINT lw_population_demotions');
        st = await regionState(ctx.client, region);
        await ctx.client.query('RELEASE SAVEPOINT lw_population_demotions');
      } catch (err) {
        await ctx.client.query('ROLLBACK TO SAVEPOINT lw_population_demotions');
        await ctx.client.query('RELEASE SAVEPOINT lw_population_demotions');
        ctx.log.error({ err, alert: 'population.demotions_tick_failed', region }, 'população: falha ao ler a região; tick segue');
        continue;
      }
      const ceiling = cfg.ratio * st.total * (1 + cfg.margin);
      if (st.individuals <= ceiling) continue;
      const cands = await ctx.client.query<{ household_id: string | null; citizen_id: string }>(
        `WITH ind AS (
           SELECT c.id, (SELECT m.household_id FROM household_members m WHERE m.citizen_id = c.id AND m.left_at IS NULL) AS household_id,
                  (SELECT max(virtual_time) FROM memories mm WHERE mm.citizen_id = c.id) AS last_mem
             FROM citizens c
            WHERE c.kind = 'npc' AND c.population_tier = 'individual' AND c.status IN ('alive', 'missing') AND c.region = $1
         )
         SELECT household_id, min(id::text)::uuid AS citizen_id FROM ind
          GROUP BY household_id, CASE WHEN household_id IS NULL THEN id END
          ORDER BY max(last_mem) NULLS FIRST, household_id NULLS LAST, min(id::text)
          LIMIT $2`,
        [region, cfg.scan],
      );
      let individuals = st.individuals;
      let demoted = 0;
      for (const c of cands.rows) {
        if (demoted >= cfg.perDay || individuals <= ceiling) break;
        await ctx.client.query('SAVEPOINT lw_population_demote');
        try {
          const r = await demoteInTx(ctx.client, {
            ...(c.household_id ? { householdId: c.household_id } : { citizenId: c.citizen_id }),
            source: `tick:${ctx.tickNo}`,
            causedBy: ctx.causedBy,
            virtualTime: ctx.virtualTime,
          });
          await ctx.client.query('RELEASE SAVEPOINT lw_population_demote');
          if (r.outcome === 'demoted') {
            demoted++;
            individuals -= r.citizens.length;
          }
        } catch (err) {
          await ctx.client.query('ROLLBACK TO SAVEPOINT lw_population_demote');
          await ctx.client.query('RELEASE SAVEPOINT lw_population_demote');
          ctx.log.error({ err, alert: 'population.demotion_failed', region, household_id: c.household_id }, 'população: falha ao rebaixar; tick segue');
        }
      }
    }
  };
}
