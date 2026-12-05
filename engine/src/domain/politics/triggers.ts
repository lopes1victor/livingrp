// Gatilhos do diretor político (ADR 0015 §3.1): o handler `dir.enqueue` do tick médio só faz SQL.
// Uma consulta por fonte grava os fatos novos em political_triggers (ON CONFLICT DO NOTHING, até
// LW_DIR_TRIGGER_BATCH por fonte) e, se há gatilho sem seleção, enfileira UM job `pol_select` de
// mundo (o cidadão técnico do diretor). Tudo dentro de withLocalTimeouts (trava 200 ms, comando 2 s):
// nada de LLM, HTTP, ponte ou laço por NPC com I/O. Seleção e avaliação rodam no worker.
import type { TickContext, TickRegistry } from '../../clock/scheduler.js';
import { withLocalTimeouts, type LocalTimeouts } from '../../activity/ticks.js';
import type { DirectorConfig } from './config.js';
import { DIR_FORMULA } from './config.js';
import { DIRECTOR_CITIZEN_ID } from './store.js';

export const DIR_TICK = 'dir.enqueue';

export type TriggerKind = 'bill_event' | 'decree' | 'rating' | 'poll' | 'commitment_due' | 'act';

/** Fatos mais velhos que isto (horas virtuais) não viram gatilho: ligar o diretor não reage ao passado. */
export const TRIGGER_MAX_AGE_H = DIR_FORMULA.positionWindowH;

const SOURCES: Record<TriggerKind, string> = {
  // Fase de projeto (voting, passed, rejected, enacted, vetoed), fora os do seed.
  bill_event: `
    INSERT INTO political_triggers (source_key, kind, bill_id, detail, virtual_time, caused_by)
    SELECT 'bill_event:' || e.seq, 'bill_event', e.bill_id, jsonb_build_object('status', e.status), e.virtual_time, e.caused_by
      FROM bill_events e
     WHERE e.virtual_time <= $1::timestamptz AND e.virtual_time > $1::timestamptz - make_interval(hours => $3::int)
       AND NOT starts_with(e.caused_by, 'seed:')
       AND NOT EXISTS (SELECT 1 FROM political_triggers t WHERE t.source_key = 'bill_event:' || e.seq)
     ORDER BY e.seq
     LIMIT $2::int
    ON CONFLICT (source_key) DO NOTHING`,
  // Decreto orçamentário (ação budget.decree): a hora virtual é a do evento do painel.
  decree: `
    INSERT INTO political_triggers (source_key, kind, detail, virtual_time, caused_by)
    SELECT 'decree:' || f.id, 'decree', jsonb_build_object('fiscal_id', f.id), w.virtual_time, f.caused_by
      FROM fiscal_params f
      JOIN world_events w
        ON w.id = CASE WHEN f.caused_by ~ '^decree:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                       THEN substr(f.caused_by, 8)::uuid END
     WHERE starts_with(f.caused_by, 'decree:') AND w.virtual_time <= $1::timestamptz AND w.virtual_time > $1::timestamptz - make_interval(hours => $3::int)
       AND NOT EXISTS (SELECT 1 FROM political_triggers t WHERE t.source_key = 'decree:' || f.id)
     ORDER BY f.id
     LIMIT $2::int
    ON CONFLICT (source_key) DO NOTHING`,
  // Revisão da nota com nota ou perspectiva diferente da anterior.
  rating: `
    INSERT INTO political_triggers (source_key, kind, detail, virtual_time, caused_by)
    SELECT 'rating:' || r.review_no, 'rating',
           jsonb_build_object('grade', r.grade, 'outlook', r.outlook, 'prev_grade', p.grade, 'prev_outlook', p.outlook),
           r.virtual_time, r.caused_by
      FROM gov_credit_ratings r
      JOIN gov_credit_ratings p ON p.review_no = r.review_no - 1
     WHERE (r.grade <> p.grade OR r.outlook <> p.outlook)
       AND r.virtual_time <= $1::timestamptz AND r.virtual_time > $1::timestamptz - make_interval(hours => $3::int)
       AND NOT EXISTS (SELECT 1 FROM political_triggers t WHERE t.source_key = 'rating:' || r.review_no)
     ORDER BY r.review_no
     LIMIT $2::int
    ON CONFLICT (source_key) DO NOTHING`,
  // Pesquisa: só a semana mais nova, fora a do seed (a primeira vez que o tick a vê).
  poll: `
    INSERT INTO political_triggers (source_key, kind, detail, virtual_time, caused_by)
    SELECT 'poll:' || s.week, 'poll', jsonb_build_object('week', s.week), $1::timestamptz, min(s.caused_by)
      FROM opinion_snapshots s
     WHERE s.week = (SELECT max(week) FROM opinion_snapshots)
       AND NOT starts_with(s.caused_by, 'seed:')
       AND NOT EXISTS (SELECT 1 FROM political_triggers t WHERE t.source_key = 'poll:' || s.week)
     GROUP BY s.week
     LIMIT $2::int
    ON CONFLICT (source_key) DO NOTHING`,
  // Compromisso do governador jogador com credor NPC, perto do prazo (ou vencido há menos de 24 h).
  commitment_due: `
    INSERT INTO political_triggers (source_key, kind, detail, virtual_time, caused_by)
    SELECT 'commitment_due:' || c.id, 'commitment_due',
           jsonb_build_object('commitment_id', c.id, 'creditor_id', substr(c.creditor_ref, 9)), $1::timestamptz, c.caused_by
      FROM commitments c
      JOIN mandates m ON m.office_code = 'state.governor' AND m.status = 'active' AND c.debtor_ref = 'citizen:' || m.holder_citizen_id
      JOIN citizens g ON g.id = m.holder_citizen_id AND g.kind = 'player'
      JOIN citizens n ON 'citizen:' || n.id = c.creditor_ref AND n.kind = 'npc'
     WHERE c.status = 'open'
       AND c.deadline_virtual <= $1::timestamptz + make_interval(hours => $3::int) AND c.deadline_virtual > $1::timestamptz - interval '24 hours'
       AND NOT EXISTS (SELECT 1 FROM political_triggers t WHERE t.source_key = 'commitment_due:' || c.id)
     ORDER BY c.deadline_virtual, c.id
     LIMIT $2::int
    ON CONFLICT (source_key) DO NOTHING`,
  // Ato político anterior que atinge outro NPC: o lobby hostil ao governador (quem recebeu o pedido
  // pode avisar o governador, §6.4) e o convite da conspiração (o convidado responde, §6.1).
  act: `
    INSERT INTO political_triggers (source_key, kind, bill_id, detail, virtual_time, caused_by)
    SELECT 'act:' || a.id, 'act', a.bill_id, jsonb_build_object('act_id', a.id, 'act_kind', a.kind, 'targets', a.option->'params'->'targets'),
           a.virtual_time, 'dir:' || a.id
      FROM political_acts a
     WHERE ((a.kind = 'POL_LOBBY' AND a.stance = 'hostile') OR a.kind = 'POL_CONSPIRE')
       AND jsonb_array_length(coalesce(a.option->'params'->'targets', '[]'::jsonb)) > 0
       AND a.virtual_time <= $1::timestamptz AND a.virtual_time > $1::timestamptz - make_interval(hours => $3::int)
       AND NOT EXISTS (SELECT 1 FROM political_triggers t WHERE t.source_key = 'act:' || a.id)
     ORDER BY a.virtual_time, a.id
     LIMIT $2::int
    ON CONFLICT (source_key) DO NOTHING`,
};

export const TRIGGER_KINDS = Object.keys(SOURCES) as TriggerKind[];

/**
 * Uma passada: grava os gatilhos novos de cada fonte e enfileira o pol_select (um pendente por vez:
 * o índice activity_jobs_one_pending_per_kind junta os gatilhos num job só, que lê todos os sem
 * seleção). A chave leva o número do tick: um select morto não prende o gatilho para sempre.
 * Devolve quantos gatilhos novos por fonte.
 */
export async function enqueueDirector(
  ctx: Pick<TickContext, 'client' | 'virtualTime' | 'causedBy' | 'tickNo'>,
  cfg: Pick<DirectorConfig, 'triggerBatch' | 'collectWindowH'>,
  timeouts: LocalTimeouts,
): Promise<Record<TriggerKind, number>> {
  return withLocalTimeouts(ctx.client, timeouts, async () => {
    const out = {} as Record<TriggerKind, number>;
    for (const kind of TRIGGER_KINDS) {
      // $1 hora do tick, $2 lote, $3 idade máxima do fato (no compromisso, a janela antes do prazo).
      const third = kind === 'commitment_due' ? cfg.collectWindowH : TRIGGER_MAX_AGE_H;
      const params = kind === 'poll' ? [ctx.virtualTime, cfg.triggerBatch] : [ctx.virtualTime, cfg.triggerBatch, third];
      const r = await ctx.client.query(SOURCES[kind], params);
      out[kind] = r.rowCount ?? 0;
    }
    await ctx.client.query(
      `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
       SELECT 'dir:select:' || t.source_key || ':' || $3::text, $1::uuid, 'pol_select', $2::timestamptz, $4::text
         FROM political_triggers t
        WHERE NOT EXISTS (SELECT 1 FROM political_selections s WHERE s.trigger_seq = t.seq)
        ORDER BY t.seq
        LIMIT 1
       ON CONFLICT DO NOTHING`,
      [DIRECTOR_CITIZEN_ID, ctx.virtualTime, ctx.tickNo.toString(), ctx.causedBy],
    );
    return out;
  });
}

export function registerDirectorTicks(
  ticks: TickRegistry,
  cfg: Pick<DirectorConfig, 'triggerBatch' | 'collectWindowH'>,
  timeouts: LocalTimeouts,
  onTriggers?: (counts: Record<TriggerKind, number>) => void,
): void {
  ticks.register('medium', DIR_TICK, async (ctx) => {
    const counts = await enqueueDirector(ctx, cfg, timeouts);
    onTriggers?.(counts);
  });
}
