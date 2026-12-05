import { z } from 'zod';
import type { Pool } from '../../db.js';
import { sqlKnownCode } from '../../observability/codes.js';
import type { EngineMetrics } from '../../observability/metrics.js';
import { DENSITY_DEFERRED_CODE, PhysicalDensity, type DensityWatch } from '../../tasks/density.js';
import type { AdminExtension } from '../routes/admin.js';
import { collectEconomyMetrics } from './economy-metrics.js';

/**
 * GET /v1/admin/metrics — métricas básicas do motor (F1-14/D2), protegidas pelo token admin
 * (gancho `extensions` do painel). JSON simples, sem Prometheus por ora.
 *
 * Quase tudo sai do BANCO na hora (fonte de verdade, vale com várias instâncias). Só a duração
 * e o atraso dos ticks e os contadores de ingestão vêm da memória deste processo
 * (EngineMetrics): os ticks são do líder, então um seguidor mostra `ticks.process` vazio.
 *
 * `window_s` (padrão 3600, máx. 7 dias) é a janela das contagens "recentes". Custo por NPC e
 * por dia virtual (documento §15) vem de ai_usage.virtual_day.
 *
 * Privacidade: só tipos, status, códigos da lista fechada (KNOWN_DETAIL_CODES do #38 mais os
 * motivos de falha de tarefa; o código base, antes do primeiro ':'; o resto vira 'other') e ids
 * de NPC. Nada de payload, texto, telefone ou nome.
 *
 * Cache: a resposta fica `cacheMs` (padrão 5 s) em memória por combinação de parâmetros, para
 * várias abas ou um coletor não multiplicarem as ~19 consultas agregadas. LRU de no máximo
 * `cacheMax` (padrão 50) entradas; as vencidas saem a cada inserção.
 */

const query = z.strictObject({
  window_s: z.coerce.number().int().min(60).max(7 * 86_400).default(3600),
  /** Quantos dias virtuais (mais recentes) entram no custo por NPC/dia. */
  virtual_days: z.coerce.number().int().min(1).max(90).default(7),
});

/** Código base de um detail/motivo, só da lista fechada (codes.ts); texto livre vira 'other'. */
const detailBase = sqlKnownCode;

const FAILURE_STATES = ['stuck', 'vehicle_destroyed', 'ped_dead', 'player_unreachable'];

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

/** Padrão sem o motor de tarefas (testes, app montado à parte): teto padrão, sem extensão. */
const DEFAULT_DENSITY = new PhysicalDensity();

export async function collectMetrics(
  pool: Pool,
  opts: { windowS: number; virtualDays: number; metrics?: EngineMetrics; physical?: { density: PhysicalDensity; watch?: DensityWatch } },
) {
  const w = opts.windowS;
  const q = async <T extends object>(sql: string, params: unknown[] = []) => (await pool.query<T & Record<string, unknown>>(sql, params)).rows;

  const [
    eventRates,
    eventsByType,
    commandsOpen,
    results,
    reconciliations,
    ticksDb,
    tasks,
    cmdFailures,
    stateFailures,
    taskFailures,
    stuckRate,
    money,
    aiCounters,
    aiUsage,
    aiOpen,
    costPerNpcDay,
    costTop,
    calls,
    ledgerErrors,
  ] = await Promise.all([
    q<{ last_60s: string; last_300s: string; window: string }>(
      `SELECT count(*) FILTER (WHERE received_at > now() - interval '60 seconds') AS last_60s,
              count(*) FILTER (WHERE received_at > now() - interval '300 seconds') AS last_300s,
              count(*) AS window
         FROM world_events WHERE received_at > now() - make_interval(secs => $1)`,
      [w],
    ),
    q<{ type: string; n: string }>(
      `SELECT type, count(*) AS n FROM world_events WHERE received_at > now() - make_interval(secs => $1)
        GROUP BY type ORDER BY type`,
      [w],
    ),
    q<{ type: string; pending: string; in_flight: string; oldest_pending_s: string | null }>(
      `SELECT type,
              count(*) FILTER (WHERE delivered_at IS NULL) AS pending,
              count(*) FILTER (WHERE delivered_at IS NOT NULL) AS in_flight,
              extract(epoch FROM now() - min(issued_at))::int AS oldest_pending_s
         FROM bridge_commands WHERE status = 'pending' GROUP BY type ORDER BY type`,
    ),
    q<{ type: string; status: string; detail: string | null; n: string }>(
      `SELECT type, status, ${detailBase("result->>'detail'")} AS detail, count(*) AS n
         FROM bridge_commands
        WHERE status <> 'pending' AND completed_at > now() - make_interval(secs => $1)
        GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
      [w],
    ),
    q<{ n: string }>(
      `SELECT count(*) AS n FROM bridge_commands
        WHERE reconciliation IS NOT NULL AND completed_at > now() - make_interval(secs => $1)`,
      [w],
    ),
    q<{ kind: string; interval_ms: string; last_tick_no: string | null; last_virtual_time: Date | null; last_run_at: Date | null }>(
      `SELECT kind, interval_ms, last_tick_no, last_virtual_time, last_run_at FROM world_ticks ORDER BY interval_ms`,
    ),
    q<{ type: string; status: string; n: string }>(
      `SELECT type, status, count(*) AS n FROM tasks
        WHERE status NOT IN ('completed', 'failed', 'cancelled') OR finished_at > now() - make_interval(secs => $1)
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [w],
    ),
    q<{ type: string; status: string; detail: string | null; n: string }>(
      `SELECT type, status, ${detailBase("result->>'detail'")} AS detail, count(*) AS n
         FROM bridge_commands
        WHERE type LIKE 'npc.%' AND type <> 'npc.say' AND status IN ('failed', 'rejected') AND completed_at > now() - make_interval(secs => $1)
        GROUP BY 1, 2, 3 ORDER BY 4 DESC`,
      [w],
    ),
    q<{ state: string; detail: string | null; n: string }>(
      `SELECT payload->>'state' AS state, ${detailBase("payload->>'detail'")} AS detail, count(*) AS n
         FROM world_events
        WHERE type = 'npc.entity.state' AND received_at > now() - make_interval(secs => $1)
          AND (payload->>'state' = ANY($2::text[]) OR payload->>'detail' = 'bridge_restart')
        GROUP BY 1, 2 ORDER BY 3 DESC`,
      [w, FAILURE_STATES],
    ),
    q<{ reason: string | null; n: string }>(
      `SELECT ${detailBase('failure_reason')} AS reason, count(*) AS n FROM tasks
        WHERE status = 'failed' AND finished_at > now() - make_interval(secs => $1)
        GROUP BY 1 ORDER BY 2 DESC`,
      [w],
    ),
    q<{ finished: string; stuck: string }>(
      `SELECT count(*) AS finished,
              count(*) FILTER (WHERE split_part(result->>'detail', ':', 1) = 'stuck') AS stuck
         FROM bridge_commands
        WHERE type = 'npc.drive_to' AND status <> 'pending' AND completed_at > now() - make_interval(secs => $1)`,
      [w],
    ),
    q<{ kind: string; status: string; n: string; amount_cents: string }>(
      `SELECT kind, status, count(*) AS n, coalesce(sum(amount_cents), 0) AS amount_cents
         FROM money_requests WHERE status IN ('requested', 'uncertain') GROUP BY 1, 2 ORDER BY 1, 2`,
    ),
    q<{ scope: string; cap_tokens: string; cap_micro_usd: string; used_tokens: string; used_micro_usd: string }>(
      `SELECT scope, cap_tokens, cap_micro_usd, used_tokens, used_micro_usd FROM ai_budget_counters
        WHERE scope IN ('global:' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'),
                        'plan:global:' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'),
                        'voice:global:' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'))
        ORDER BY scope`,
    ),
    q<{ purpose: string; status: string; calls: string; tokens: string; cost_micro_usd: string }>(
      `SELECT purpose, status, count(*) AS calls,
              coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) AS tokens,
              coalesce(sum(coalesce(cost_micro_usd, est_cost_micro_usd)), 0) AS cost_micro_usd
         FROM ai_usage WHERE created_at > now() - make_interval(secs => $1)
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [w],
    ),
    q<{ n: string; oldest_s: string | null }>(
      `SELECT count(*) AS n, extract(epoch FROM now() - min(created_at))::int AS oldest_s
         FROM ai_usage WHERE status = 'reserved'`,
    ),
    q<{ virtual_day: string; npcs: string; calls: string; tokens: string; cost_micro_usd: string }>(
      `WITH days AS (
         SELECT DISTINCT virtual_day FROM ai_usage WHERE virtual_day IS NOT NULL AND citizen_id IS NOT NULL
          ORDER BY virtual_day DESC LIMIT $1)
       SELECT to_char(u.virtual_day, 'YYYY-MM-DD') AS virtual_day,
              count(DISTINCT u.citizen_id) AS npcs,
              count(*) AS calls,
              coalesce(sum(coalesce(u.input_tokens, 0) + coalesce(u.output_tokens, 0)), 0) AS tokens,
              coalesce(sum(CASE WHEN u.status = 'released' THEN 0 ELSE coalesce(u.cost_micro_usd, u.est_cost_micro_usd) END), 0) AS cost_micro_usd
         FROM ai_usage u JOIN days d ON d.virtual_day = u.virtual_day
         JOIN citizens c ON c.id = u.citizen_id AND c.kind = 'npc'
        GROUP BY u.virtual_day ORDER BY u.virtual_day DESC`,
      [opts.virtualDays],
    ),
    q<{ citizen_id: string; virtual_day: string; calls: string; cost_micro_usd: string }>(
      `WITH days AS (
         SELECT DISTINCT virtual_day FROM ai_usage WHERE virtual_day IS NOT NULL AND citizen_id IS NOT NULL
          ORDER BY virtual_day DESC LIMIT $1)
       SELECT u.citizen_id, to_char(u.virtual_day, 'YYYY-MM-DD') AS virtual_day, count(*) AS calls,
              coalesce(sum(CASE WHEN u.status = 'released' THEN 0 ELSE coalesce(u.cost_micro_usd, u.est_cost_micro_usd) END), 0) AS cost_micro_usd
         FROM ai_usage u JOIN days d ON d.virtual_day = u.virtual_day
         JOIN citizens c ON c.id = u.citizen_id AND c.kind = 'npc'
        GROUP BY 1, 2 ORDER BY 4 DESC, 1 LIMIT 20`,
      [opts.virtualDays],
    ),
    q<{ type: string; n: string }>(
      `SELECT type, count(*) AS n FROM world_events
        WHERE type IN ('phone.message.inbound', 'phone.call.inbound') AND received_at > now() - make_interval(secs => $1)
        GROUP BY 1 ORDER BY 1`,
      [w],
    ),
    q<{ handler_errors: string; finalize_failures: string }>(
      `SELECT count(*) FILTER (WHERE handler_error IS NOT NULL) AS handler_errors,
              count(*) FILTER (WHERE split_part(result->>'detail', ':', 1) = 'handler_error') AS finalize_failures
         FROM bridge_commands WHERE completed_at > now() - make_interval(secs => $1)`,
      [w],
    ),
  ]);

  // Densidade física (F3-08): physical_npcs{region} do banco, pedidos adiados por região e, do
  // processo líder, desde quando cada região está com o teto cheio.
  const density = opts.physical?.density ?? DEFAULT_DENSITY;
  const [occupancy, deferred] = await Promise.all([
    density.occupancy(pool),
    q<{ region: string; n: string }>(
      `SELECT params->'materialize_deferred'->>'region' AS region, count(*) AS n FROM tasks
        WHERE status = 'en_route' AND params->'materialize_deferred'->>'code' = $1
        GROUP BY 1 ORDER BY 1`,
      [DENSITY_DEFERRED_CODE],
    ),
  ]);
  const watch = opts.physical?.watch?.snapshot();

  // Relações (ADR 0010 §9): contadores globais, SEM rótulo de pessoa nem de tipo de ato (com um
  // único jogador, "offer_bribe = 1" já diria o que ele fez). Nenhum valor de eixo, carma ou par.
  // Sem count(*) sobre tabelas que só crescem (revisão do #68): contagens na JANELA (BRIN da 0031
  // em created_at), totais aproximados pelo maior seq, e compromissos abertos pelo índice parcial.
  const win = 'created_at > now() - make_interval(secs => $1)';
  const [socialActs, relEntries, openCommitments, outcomes, prunes, drift, totals] = await Promise.all([
    q<{ parser: string; confirmed: boolean; n: string }>(`SELECT parser, confirmed, count(*) AS n FROM social_acts WHERE ${win} GROUP BY 1, 2 ORDER BY 1, 2`, [w]),
    q<{ source: string; n: string }>(`SELECT source, count(*) AS n FROM relationship_entries WHERE ${win} GROUP BY 1 ORDER BY 1`, [w]),
    q<{ n: string }>(`SELECT count(*) AS n FROM commitments WHERE status = 'open'`),
    q<{ status: string; n: string }>(`SELECT status, count(*) AS n FROM commitment_events WHERE ${win} GROUP BY 1 ORDER BY 1`, [w]),
    q<{ forced: string; n: string }>(
      `SELECT coalesce(params->>'forced', 'false') AS forced, count(*) AS n FROM relationship_entries WHERE kind = 'prune' AND ${win} GROUP BY 1 ORDER BY 1`,
      [w],
    ),
    q<{ n: string | null }>(
      `SELECT sum((payload->>'drift')::int) AS n FROM world_events WHERE type = 'relationship.drift' AND received_at > now() - make_interval(secs => $1)`,
      [w],
    ),
    q<{ acts: string | null; entries: string | null }>(
      `SELECT (SELECT max(id) FROM social_acts) AS acts, (SELECT max(seq) FROM relationship_entries) AS entries`,
    ),
  ]);
  // Governo (ADR 0011 §9): só a contagem global das ações de mudança do painel por resultado, sem
  // pessoa nem tipo de ação. A tabela PODE crescer: as recusas de quem não governa também são
  // auditadas (até 5 por 10 s por jogador). Por isso a contagem é só da janela `window_s`, pelo
  // índice gov_actions_created_idx, e não uma varredura da tabela inteira a cada scrape.
  const govActions = await q<{ result: string; n: string }>(
    `SELECT result, count(*) AS n FROM gov_actions WHERE ${win} GROUP BY 1 ORDER BY 1`,
    [w],
  );

  // Governo (ADR 0011 §9): só contagens globais, sem id, nome, voto nominal nem valor. As tabelas
  // são pequenas (projetos por semana, um voto por deputado e projeto). gov_actions_total{result}
  // vem do painel (#86).
  const [govBills, govVotes, govCap] = await Promise.all([
    q<{ status: string; n: string }>(`SELECT status, count(*) AS n FROM bills GROUP BY 1 ORDER BY 1`),
    q<{ vote: string; n: string }>(`SELECT vote, count(*) AS n FROM bill_votes GROUP BY 1 ORDER BY 1`),
    q<{ n: string }>(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.cohort_tax_cap_exceeded'`),
  ]);

  // Economia dos NPCs e tesouro (ADR 0008 §9, ADR 0011; F4-01): última semana fechada e conferências.
  const economy = await collectEconomyMetrics(pool);
  // Agressão (ADR 0013 §8): só contagens globais, sem pessoa, região nem degrau por pessoa. Com um
  // único jogador, um rótulo de degrau por cena diria o que aconteceu com ele: o rótulo é só
  // `contact` (D2 ou mais). Nenhum eixo, valor de impulso ou texto de fala.
  const [agrEvals, agrActive] = await Promise.all([
    q<{ result: string; n: string }>(
      `SELECT CASE WHEN action = 'blocked' AND blocked_reason IN ('protected_state', 'not_near', 'unknown_target') THEN 'blocked_state'
                   WHEN action = 'blocked' THEN 'blocked_limit'
                   WHEN decided_step >= 2 THEN 'contact'
                   WHEN decided_step = 1 THEN 'verbal'
                   ELSE 'none' END AS result, count(*) AS n
         FROM aggression_evaluations WHERE ${win} GROUP BY 1 ORDER BY 1`,
      [w],
    ),
    q<{ n: string }>(`SELECT count(*) AS n FROM aggression_scenes WHERE status IN ('active', 'closing')`),
  ]);
  // Diretor político (ADR 0015 §11): só contagens por rótulo fixo e a duração da avaliação; nenhum
  // id, nome, texto ou alvo.
  const [dirTriggers, dirEvals, dirActs, dirChooser, dirDuration, dirConspiracies] = await Promise.all([
    q<{ kind: string; n: string }>(`SELECT kind, count(*) AS n FROM political_triggers WHERE ${win} GROUP BY 1 ORDER BY 1`, [w]),
    q<{ result: string; n: string }>(`SELECT result, count(*) AS n FROM political_evaluations WHERE ${win} GROUP BY 1 ORDER BY 1`, [w]),
    q<{ tier: string; n: string }>(`SELECT tier, count(*) AS n FROM political_acts WHERE ${win} GROUP BY 1 ORDER BY 1`, [w]),
    // dir_chooser_total{by}: uma contagem por avaliação, com um rótulo só (R7 da revisão da #134).
    // Queda do LLM (llm_rejected, llm_timeout, budget, llm_error) vale sobre o ato que a regra fez
    // no lugar; o LLM que escolheu conta como llm, com ato ou com NOOP; sem LLM, o ato conta como rules.
    // O texto do LLM reprovado conta como llm_rejected (o ato do LLM fica, com o template).
    q<{ chosen_by: string; n: string }>(
      `SELECT chosen_by, count(*) AS n FROM (
         SELECT CASE
                  WHEN inputs->'chooser'->>'outcome' IN ('llm_rejected', 'llm_timeout', 'budget', 'llm_error') THEN inputs->'chooser'->>'outcome'
                  WHEN inputs->'chooser'->>'by' = 'llm' THEN 'llm'
                  WHEN result = 'act' THEN 'rules'
                END AS chosen_by
           FROM political_evaluations WHERE ${win}
       ) e WHERE chosen_by IS NOT NULL GROUP BY 1 ORDER BY 1`,
      [w],
    ),
    q<{ p50: string | null; p95: string | null }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95
         FROM political_evaluations WHERE ${win}`,
      [w],
    ),
    // Conspirações ativas (DIR-04): só a contagem (no máximo 1 no mundo).
    q<{ n: string }>(`SELECT count(*) AS n FROM conspiracies WHERE status IN ('forming', 'armed', 'contracted')`),
  ]);

  const rate = eventRates[0]!;
  const proc = opts.metrics?.snapshot();
  const stuck = stuckRate[0]!;
  const perDay = costPerNpcDay.map((d) => ({
    virtual_day: d.virtual_day,
    npcs: num(d.npcs),
    calls: num(d.calls),
    tokens: num(d.tokens),
    cost_micro_usd: num(d.cost_micro_usd),
    cost_usd_per_npc: num(d.npcs) > 0 ? round6(num(d.cost_micro_usd) / num(d.npcs) / 1_000_000) : 0,
  }));

  return {
    generated_at: new Date().toISOString(),
    window_s: w,
    process: proc ? { started_at: proc.started_at, uptime_s: proc.uptime_s, ingest: proc.ingest, immersion_guard_rejections_total: proc.immersion_guard_rejections_total, reply_compose_total: proc.reply_compose_total, reply_guard_rejections_total: proc.reply_guard_rejections_total } : null,
    events: {
      per_s_last_60s: round3(num(rate.last_60s) / 60),
      per_s_last_300s: round3(num(rate.last_300s) / 300),
      in_window: num(rate.window),
      by_type: Object.fromEntries(eventsByType.map((r) => [r.type, num(r.n)])),
      calls_and_messages: Object.fromEntries(calls.map((r) => [r.type, num(r.n)])),
    },
    commands: {
      open_by_type: commandsOpen.map((r) => ({
        type: r.type,
        pending: num(r.pending),
        in_flight: num(r.in_flight),
        oldest_pending_s: r.oldest_pending_s === null ? null : num(r.oldest_pending_s),
      })),
      results: results.map((r) => ({ type: r.type, status: r.status, detail: r.detail, count: num(r.n) })),
      reconciliations: num(reconciliations[0]?.n),
    },
    ticks: {
      // Do banco: último tick feito por QUALQUER instância.
      db: ticksDb.map((t) => ({
        kind: t.kind,
        interval_ms: num(t.interval_ms),
        last_tick_no: t.last_tick_no,
        last_virtual_time: t.last_virtual_time,
        last_run_at: t.last_run_at,
      })),
      // Deste processo (só o líder roda ticks): duração e atraso.
      process: proc?.ticks ?? {},
    },
    tasks: {
      by_type_status: tasks.map((r) => ({ type: r.type, status: r.status, count: num(r.n) })),
    },
    physical: {
      max_per_region: density.cfg.maxPerRegion,
      physical_npcs: Object.fromEntries([...occupancy].sort(([a], [b]) => (a < b ? -1 : 1))),
      deferred_requests: Object.fromEntries(deferred.map((r) => [r.region, num(r.n)])),
      full_since: watch?.full_since ?? {},
    },
    physical_failures: {
      commands_by_detail: cmdFailures.map((r) => ({ type: r.type, status: r.status, detail: r.detail, count: num(r.n) })),
      entity_states: stateFailures.map((r) => ({ state: r.state, detail: r.detail, count: num(r.n) })),
      tasks_by_reason: taskFailures.map((r) => ({ reason: r.reason, count: num(r.n) })),
      drive_to_stuck_rate: num(stuck.finished) > 0 ? round3(num(stuck.stuck) / num(stuck.finished)) : null,
    },
    money: {
      open: money.map((r) => ({ kind: r.kind, status: r.status, count: num(r.n), amount_cents: num(r.amount_cents) })),
      uncertain_total: money.filter((r) => r.status === 'uncertain').reduce((a, r) => a + num(r.n), 0),
      ledger_errors: { handler_errors: num(ledgerErrors[0]?.handler_errors), finalize_failures: num(ledgerErrors[0]?.finalize_failures) },
    },
    ai_budget: {
      counters: aiCounters.map((c) => ({
        scope: c.scope,
        cap_tokens: num(c.cap_tokens),
        used_tokens: num(c.used_tokens),
        cap_micro_usd: num(c.cap_micro_usd),
        used_micro_usd: num(c.used_micro_usd),
        used_pct:
          num(c.cap_micro_usd) > 0
            ? round3((num(c.used_micro_usd) / num(c.cap_micro_usd)) * 100)
            : num(c.cap_tokens) > 0
              ? round3((num(c.used_tokens) / num(c.cap_tokens)) * 100)
              : null,
      })),
      usage_in_window: aiUsage.map((r) => ({
        purpose: r.purpose,
        status: r.status,
        calls: num(r.calls),
        tokens: num(r.tokens),
        cost_micro_usd: num(r.cost_micro_usd),
      })),
      open_reservations: num(aiOpen[0]?.n),
      oldest_open_reservation_s: aiOpen[0]?.oldest_s === null || aiOpen[0]?.oldest_s === undefined ? null : num(aiOpen[0].oldest_s),
    },
    relationships: {
      window_s: w,
      social_acts_window: socialActs.map((r) => ({ parser: r.parser, confirmed: r.confirmed, count: num(r.n) })),
      relationship_entries_window: Object.fromEntries(relEntries.map((r) => [r.source, num(r.n)])),
      commitments_open: num(openCommitments[0]?.n),
      commitment_outcomes_window: Object.fromEntries(outcomes.map((r) => [r.status, num(r.n)])),
      relationship_prunes_window: Object.fromEntries(prunes.map((r) => [r.forced === 'true' ? 'forced' : 'normal', num(r.n)])),
      relationship_drift_window: num(drift[0]?.n),
      // Aproximados (maior seq; a sequência pode ter buracos): para tendência, não para auditoria.
      social_acts_total_approx: num(totals[0]?.acts),
      relationship_entries_total_approx: num(totals[0]?.entries),
    },
    economy,
    government: {
      window_s: w,
      gov_actions_total: {
        ok: num(govActions.find((r) => r.result === 'ok')?.n),
        rejected: num(govActions.find((r) => r.result === 'rejected')?.n),
      },
      gov_bills_total: Object.fromEntries(govBills.map((r) => [r.status, num(r.n)])),
      gov_votes_total: Object.fromEntries(govVotes.map((r) => [r.vote, num(r.n)])),
      gov_cohort_tax_cap_exceeded_total: num(govCap[0]?.n),
    },
    aggression: {
      window_s: w,
      agr_evaluations_total: Object.fromEntries(agrEvals.map((r) => [r.result, num(r.n)])),
      agr_scenes_active: num(agrActive[0]?.n),
    },
    politics: {
      window_s: w,
      dir_triggers_total: Object.fromEntries(dirTriggers.map((r) => [r.kind, num(r.n)])),
      dir_evaluations_total: Object.fromEntries(dirEvals.map((r) => [r.result, num(r.n)])),
      dir_acts_total: Object.fromEntries(dirActs.map((r) => [r.tier, num(r.n)])),
      dir_chooser_total: Object.fromEntries(dirChooser.map((r) => [r.chosen_by, num(r.n)])),
      dir_eval_duration_ms: { p50: Math.round(num(dirDuration[0]?.p50)), p95: Math.round(num(dirDuration[0]?.p95)) },
      dir_conspiracies_active: num(dirConspiracies[0]?.n),
    },
    // Documento §15: custo por NPC e por dia virtual.
    cost_per_npc_virtual_day: {
      days: perDay,
      top_npc_days: costTop.map((r) => ({
        citizen_id: r.citizen_id,
        virtual_day: r.virtual_day,
        calls: num(r.calls),
        cost_micro_usd: num(r.cost_micro_usd),
      })),
    },
  };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

/** Extensão do painel: GET /v1/admin/metrics. */
export function adminMetrics(
  metrics?: EngineMetrics,
  opts: { cacheMs?: number; cacheMax?: number; physical?: { density: PhysicalDensity; watch?: DensityWatch } } = {},
): AdminExtension {
  const cacheMs = opts.cacheMs ?? 5000;
  // LRU limitado: variar window_s × virtual_days não cresce a memória sem fim.
  const cacheMax = opts.cacheMax ?? 50;
  const cache = new Map<string, { value: ReturnType<typeof collectMetrics>; expiresAt: number }>();
  const ext: AdminExtension = async (scope, { pool }) => {
    scope.get('/metrics', async (request, reply) => {
      const parsed = query.safeParse(request.query ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'invalid_input',
          message: parsed.error.issues.map((i) => `${i.path.join('.') || '(query)'}: ${i.message}`).join('; '),
        });
      }
      reply.header('cache-control', 'no-store');
      const key = `${parsed.data.window_s}:${parsed.data.virtual_days}`;
      const now = Date.now();
      const hit = cache.get(key);
      if (hit && hit.expiresAt > now) {
        cache.delete(key);
        cache.set(key, hit); // mais recente no fim (ordem do Map = LRU)
        return hit.value;
      }
      // Guarda a PROMESSA: chamadas simultâneas esperam a mesma consulta.
      const value = collectMetrics(pool, {
        windowS: parsed.data.window_s,
        virtualDays: parsed.data.virtual_days,
        ...(metrics ? { metrics } : {}),
        ...(opts.physical ? { physical: opts.physical } : {}),
      });
      cache.delete(key);
      cache.set(key, { value, expiresAt: now + cacheMs });
      for (const [k, e] of cache) if (e.expiresAt <= now) cache.delete(k);
      while (cache.size > cacheMax) cache.delete(cache.keys().next().value as string);
      value.catch(() => cache.delete(key));
      return value;
    });
  };
  return ext;
}
