// RelationshipEventConsumer (ADR 0010 §4.4, §6.3, §8.3): aplica nos pares o efeito dos eventos
// econômicos e de tarefa DEPOIS do COMMIT de quem os produziu, numa transação própria. A folha
// (C5), o ledger e o TaskEngine não travam par nenhum: eles só gravam o fato (período pago ou
// falho, tarefa falha), e este consumidor lê a fila derivada desses fatos.
//
// Fila reconstruível: um fato está pendente enquanto não existe entrada no livro com a causa dele
// (relationship_entries.caused_by). Fatos mais velhos que LW_REL_SOURCE_MAX_AGE_D dias virtuais,
// ou de sujeito que não é individualizado, nunca entram (efeito descartado, §4.5).
//
// Lote: trava primeiro todos os cidadãos sujeitos por id, depois os pares em ordem de
// (subject_id, object_id) (a escrita de cada um, já ordenada). Nunca um par antes de um cidadão.
//
// Medidas do governo (fonte `politics`, emenda 3 do ADR 0011): com a porta do governo ligada, cada
// lei que entra em vigor, decreto, mudança fiscal (contingenciamento) ou veto vira, para cada
// personagem político com interesses, gratidão ou rancor pelo governador, proporcional ao impacto.
// A fila é a das medidas sem linha em gov_policy_reactions; a linha grava inclusive "nada sentiu".
//
// Também roda, fora do tick: a poda normal (§4.6) e a conferência de drift (§4.3).
import type { Logger } from 'pino';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { errorFingerprint } from '../../observability/error-fingerprint.js';
import { overdueCommitments, pendingAppointments, pendingPayments, pendingTaskOutcomes, pendingVoteOutcomes, resolveCommitment } from './commitments.js';
import type { RelConfig } from './config.js';
import { eventDelta, type Axes } from './math.js';
import type { PolicyEffect, PolicyReaction, PolicyReactionsPort } from './politics.js';
import { checkDrift, lockCitizens, pruneSubject, writeEntry } from './repository.js';

const DAY_MS = 86_400_000;
/** Idade máxima (dias virtuais) de um fato ainda aplicado ao par. */
export const SOURCE_MAX_AGE_D = 7;

export interface PairEvent {
  subject: string;
  object: string;
  kind: string;
  source: 'economy' | 'task' | 'politics';
  causedBy: string;
  points: Partial<Axes>;
}

/** Efeitos base em pontos (§4.4). */
export const SOURCE_EFFECTS = {
  period_paid: { trust: 5, affection: 2 },
  period_failed: { trust: -5, anger: 5 },
  task_no_show: { trust: -6, anger: 4 },
} as const satisfies Record<string, Partial<Axes>>;

/**
 * Medida do governo no par (pontos com |impacto| = 1000; proporcionais abaixo disso): quem ganha
 * confia mais e se aproxima; quem perde se irrita (o rancor sai da raiva, pelo temperamento) e
 * confia menos. Impacto abaixo de POLICY_MIN_IMPACT não grava nada.
 */
export const POLICY_EFFECTS = {
  policy_benefit: { trust: 6, affection: 4 },
  policy_harm: { trust: -5, anger: 10 },
} as const satisfies Record<string, Partial<Axes>>;
export const POLICY_MIN_IMPACT = 100;

const scaled = (p: Partial<Axes>, f: number): Partial<Axes> =>
  Object.fromEntries(Object.entries(p).map(([k, v]) => [k, (v * f) / 1000])) as Partial<Axes>;

/**
 * Pura: o efeito de cada reação e os fatos do par (só benefit e harm gravam). Medida mais velha que
 * SOURCE_MAX_AGE_D dias virtuais em `at`: `stale`, sem efeito (§4.5).
 */
export function policyPairEvents(
  reactions: readonly PolicyReaction[],
  at: Date,
): { events: PairEvent[]; marks: Array<PolicyReaction & { effect: PolicyEffect }> } {
  const since = at.getTime() - SOURCE_MAX_AGE_D * DAY_MS;
  const events: PairEvent[] = [];
  const marks: Array<PolicyReaction & { effect: PolicyEffect }> = [];
  for (const r of reactions) {
    let effect: PolicyEffect;
    if (r.at.getTime() < since) effect = 'stale';
    else if (!r.object || r.object === r.subject) effect = 'no_object';
    else if (Math.abs(r.impact) < POLICY_MIN_IMPACT) effect = 'none';
    else effect = r.impact > 0 ? 'benefit' : 'harm';
    marks.push({ ...r, effect });
    if (effect !== 'benefit' && effect !== 'harm') continue;
    const kind = effect === 'benefit' ? 'policy_benefit' : 'policy_harm';
    events.push({ subject: r.subject, object: r.object!, kind, source: 'politics', causedBy: r.cause, points: scaled(POLICY_EFFECTS[kind], Math.abs(r.impact)) });
  }
  return { events, marks };
}

export interface ConsumerDeps {
  pool: Pool;
  cfg: RelConfig;
  /** Medidas do governo (só com LW_GOV_ENABLED): sem a porta, a fonte politics não roda. */
  policy?: PolicyReactionsPort;
  /** Instante virtual atual (ctx.virtualTime do consumidor). */
  now: (client: PoolClient) => Promise<Date>;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}

/** Fatos pendentes, já com sujeito e objeto (só sujeito NPC individualizado e vivo). */
export async function pendingPairEvents(client: PoolClient, at: Date, limit: number): Promise<PairEvent[]> {
  const since = new Date(at.getTime() - SOURCE_MAX_AGE_D * DAY_MS);
  const periods = await client.query<{ occupation_id: string; period_no: number; status: string; npc: string; employer: string }>(
    `SELECT p.occupation_id, p.period_no, p.status, o.citizen_id AS npc, o.employer_citizen_id AS employer
       FROM contract_pay_periods p
       JOIN occupations o ON o.id = p.occupation_id
       JOIN citizens c ON c.id = o.citizen_id
      WHERE p.status IN ('paid', 'failed') AND o.employer_citizen_id IS NOT NULL AND p.due_virtual >= $1
        AND c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive'
        AND NOT EXISTS (SELECT 1 FROM relationship_entries e
                         WHERE e.caused_by = 'contract:' || p.occupation_id || ':period:' || p.period_no)
      ORDER BY p.due_virtual, p.occupation_id, p.period_no
      LIMIT $2`,
    [since, limit],
  );
  // Tarefas: pela hora VIRTUAL da transição para 'failed' (mesma base dos períodos; índice
  // parcial da 0031), não por finished_at (tempo real).
  const noShows = await client.query<{ id: string; npc: string; requester: string }>(
    `SELECT t.id, t.assignee_citizen_id AS npc, t.requester_citizen_id AS requester
       FROM task_transitions tr
       JOIN tasks t ON t.id = tr.task_id
       JOIN citizens c ON c.id = t.assignee_citizen_id
      WHERE tr.to_status = 'failed' AND tr.virtual_time >= $1 AND tr.virtual_time <= $2
        AND t.failure_reason = 'player_no_show' AND t.requester_citizen_id IS NOT NULL
        AND t.assignee_citizen_id <> t.requester_citizen_id
        AND c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive'
        AND NOT EXISTS (SELECT 1 FROM relationship_entries e WHERE e.caused_by = 'task:' || t.id || ':failed')
      ORDER BY tr.virtual_time, t.id
      LIMIT $3`,
    [since, at, limit],
  );
  return [
    ...periods.rows.map((p) => ({
      subject: p.npc,
      object: p.employer,
      kind: p.status === 'paid' ? 'period_paid' : 'period_failed',
      source: 'economy' as const,
      causedBy: `contract:${p.occupation_id}:period:${p.period_no}`,
      points: p.status === 'paid' ? SOURCE_EFFECTS.period_paid : SOURCE_EFFECTS.period_failed,
    })),
    ...noShows.rows.map((t) => ({
      subject: t.npc,
      object: t.requester,
      kind: 'task_no_show',
      source: 'task' as const,
      causedBy: `task:${t.id}:failed`,
      points: SOURCE_EFFECTS.task_no_show,
    })),
  ];
}

/**
 * Aplica um lote de fatos na ordem global: cidadãos sujeitos por id, depois pares ordenados.
 * Idempotente: a chave de efeito é `<causa>:eff:<sujeito>:<objeto>`.
 */
export async function applyPairEvents(client: PoolClient, cfg: RelConfig, events: readonly PairEvent[], at: Date): Promise<number> {
  if (events.length === 0) return 0;
  await lockCitizens(client, events.map((e) => e.subject));
  const sorted = [...events].sort((a, b) =>
    a.subject !== b.subject ? (a.subject < b.subject ? -1 : 1) : a.object !== b.object ? (a.object < b.object ? -1 : 1) : a.causedBy < b.causedBy ? -1 : 1,
  );
  let applied = 0;
  for (const e of sorted) {
    const r = await writeEntry(client, cfg, {
      subject: e.subject,
      object: e.object,
      kind: e.kind,
      source: e.source,
      idempotencyKey: `${e.causedBy}:eff:${e.subject}:${e.object}`,
      causedBy: e.causedBy,
      at,
      delta: (_cur, temp) => eventDelta(e.points, temp),
    });
    if (r.created) applied++;
  }
  return applied;
}

export class RelationshipEventConsumer {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly deps: ConsumerDeps) {}

  /** Uma passada: fatos pendentes, poda e drift. Devolve quantas entradas gravou. */
  async drain(opts: { batch?: number; prune?: boolean; drift?: boolean } = {}): Promise<{ applied: number; commitments: number; pruned: number; drift: number }> {
    const batch = opts.batch ?? 200;
    let applied = 0;
    for (;;) {
      const n = await withTransaction(this.deps.pool, async (client) => {
        const at = await this.deps.now(client);
        const events = await pendingPairEvents(client, at, batch);
        return { got: events.length, wrote: await applyPairEvents(client, this.deps.cfg, events, at) };
      });
      applied += n.wrote;
      if (n.got < batch || n.wrote === 0) break;
    }
    applied += await this.policies(batch);
    const commitments = await this.commitments();
    let pruned = 0;
    if (opts.prune !== false) pruned = await this.prune();
    let drift = 0;
    if (opts.drift) drift = await this.drift();
    return { applied, commitments, pruned, drift };
  }

  /** Medidas do governo (fonte politics): até `batch` medidas por transação, enquanto houver. */
  async policies(batch = 50): Promise<number> {
    const port = this.deps.policy;
    if (!port) return 0;
    let applied = 0;
    for (let round = 0; round < 100; round++) {
      const n = await withTransaction(this.deps.pool, async (client) => {
        const at = await this.deps.now(client);
        const { causes, reactions } = await port.pending(client, at, batch);
        const { events, marks } = policyPairEvents(reactions, at);
        const wrote = await applyPairEvents(client, this.deps.cfg, events, at);
        await port.record(client, marks);
        return { causes, wrote };
      });
      applied += n.wrote;
      if (n.causes < batch) break;
    }
    return applied;
  }

  /**
   * Compromissos (§6.3): primeiro os verificadores por evento (lançamento no ledger, tarefa), depois
   * o prazo, para um pagamento feito antes do prazo nunca perder para o job de prazo. Um
   * compromisso por transação; cada uma trava credor → par → compromisso.
   */
  async commitments(batch = 100): Promise<number> {
    let n = 0;
    const { pool, cfg } = this.deps;
    // Na mesma leitura, dois compromissos podem casar com o mesmo lançamento: o primeiro leva, o
    // outro fica para a rodada seguinte, em que a consulta já exclui o lançamento usado e entrega o
    // próximo. Repete até não haver progresso, ANTES do prazo: um pagamento válido anterior ao prazo
    // nunca perde para o job de prazo (revisão do #71). O índice único da 0031 em
    // commitment_events (verified_by 'ledger:%') é a garantia no banco.
    for (let round = 0; round < batch; round++) {
      const pays = await withTransaction(pool, (client) => pendingPayments(client, batch));
      const usedTx = new Set<string>();
      let progress = 0;
      for (const p of pays) {
        if (usedTx.has(p.txId)) continue;
        usedTx.add(p.txId);
        const ok = await this.resolvePayment(p.commitmentId, p.txId, p.at);
        if (ok) progress++;
      }
      n += progress;
      if (progress === 0 || pays.length === 0) break;
    }
    const tasks = await withTransaction(pool, (client) => pendingTaskOutcomes(client, batch));
    for (const t of tasks) {
      const ok = await withTransaction(pool, (client) =>
        resolveCommitment(client, cfg, {
          commitmentId: t.commitmentId,
          outcome: t.outcome,
          verifiedBy: `task:${t.taskId}:${t.outcome === 'kept' ? 'completed' : 'failed'}`,
          at: t.at,
        }),
      );
      if (ok) n++;
    }
    // Votos da sessão e posses (ADR 0011 §4.3, §4.4), também antes do prazo.
    const votes = await withTransaction(pool, (client) => pendingVoteOutcomes(client, batch));
    for (const v of votes) {
      const ok = await withTransaction(pool, (client) =>
        resolveCommitment(client, cfg, { commitmentId: v.commitmentId, outcome: v.outcome, verifiedBy: v.verifiedBy, at: v.at }),
      );
      if (ok) n++;
    }
    const appointed = await withTransaction(pool, (client) => pendingAppointments(client, batch));
    for (const a of appointed) {
      const ok = await withTransaction(pool, (client) =>
        resolveCommitment(client, cfg, { commitmentId: a.commitmentId, outcome: 'kept', verifiedBy: `mandate:${a.mandateId}:appointed`, at: a.at }),
      );
      if (ok) n++;
    }
    const overdue = await withTransaction(pool, async (client) => overdueCommitments(client, await this.deps.now(client), batch));
    for (const id of overdue) {
      const ok = await withTransaction(pool, async (client) =>
        resolveCommitment(client, cfg, { commitmentId: id, outcome: 'broken', verifiedBy: `deadline:${id}`, at: await this.deps.now(client) }),
      );
      if (ok) n++;
    }
    return n;
  }

  /**
   * Resolve um `pay` como cumprido pelo lançamento. Se outro processo usou o mesmo lançamento
   * antes (23505 do índice commitment_events_ledger_once_idx), a transação volta e é um no-op:
   * não derruba o drain() do tick.
   */
  private async resolvePayment(commitmentId: string, txId: string, at: Date): Promise<boolean> {
    const { pool, cfg } = this.deps;
    try {
      return await withTransaction(pool, (client) =>
        resolveCommitment(client, cfg, {
          commitmentId,
          outcome: 'kept',
          verifiedBy: `ledger:${txId}`,
          at,
          // Um pagamento, um efeito (§4.4): a mesma chave que a quitação de dívida usará.
          effectKey: (cr, de) => `ledger:${txId}:rel:${cr}:${de}`,
        }),
      );
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e.code === '23505' && e.constraint === 'commitment_events_ledger_once_idx') return false;
      throw err;
    }
  }

  /** Poda normal: um sujeito por transação (cidadão → pares em ordem), teto de 50 pares. */
  async prune(): Promise<number> {
    const subjects = await withTransaction(this.deps.pool, async (client) => {
      const at = await this.deps.now(client);
      const cutoff = new Date(at.getTime() - this.deps.cfg.pruneAfterD * DAY_MS);
      const { rows } = await client.query<{ subject_id: string }>(
        `SELECT DISTINCT subject_id FROM relationship_state
          WHERE last_seq IS NOT NULL AND last_interaction_virtual < $1 ORDER BY subject_id LIMIT 20`,
        [cutoff],
      );
      return rows.map((r) => r.subject_id);
    });
    let pruned = 0;
    for (const s of subjects) {
      pruned += await withTransaction(this.deps.pool, async (client) => pruneSubject(client, this.deps.cfg, s, await this.deps.now(client)));
    }
    return pruned;
  }

  /** Conferência de drift: sem ids no alerta; o total vai para /metrics. */
  async drift(sample = 50): Promise<number> {
    return withTransaction(this.deps.pool, async (client) => {
      const r = await checkDrift(client, sample);
      if (r.drift > 0) {
        this.deps.logger.error({ alert: 'relationship.drift', checked: r.checked, drift: r.drift }, 'ALERTA relações: cache diverge do replay');
        await client.query(
          `INSERT INTO world_events (id, type, payload, occurred_at, caused_by) VALUES (gen_random_uuid(), 'relationship.drift', $1, now(), 'job:relationship_drift')`,
          [JSON.stringify({ checked: r.checked, drift: r.drift })],
        );
      }
      return r.drift;
    });
  }

  start(): void {
    if (!this.deps.cfg.enabled || this.timer) return;
    let n = 0;
    const tick = () => {
      if (this.stopped || this.running) return;
      n++;
      this.running = this.drain({ drift: n % 60 === 0 })
        .then(() => undefined)
        // Sem o erro cru: o detalhe do Postgres pode trazer valores e ids (privacidade do #40).
        .catch((err) => this.deps.logger.error({ alert: 'relationship_consumer_failed', ...errorFingerprint(err) }, 'relações: falha no consumidor'))
        .finally(() => {
          this.running = null;
        });
    };
    this.timer = setInterval(tick, this.deps.cfg.workerPollMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
