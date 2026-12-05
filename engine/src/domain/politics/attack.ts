// O atentado (ADR 0015 §6.3, DIR-05): as pré-condições do N5 (POL_ORDER_ATTACK), o pagamento do
// contrato (`dir_contract_pay`) e as tentativas do executor (`pol_strike`). O ataque físico é sempre a
// cena do ADR 0013 (gatilho `contract`, agr_eval, npc.confront): aqui nada cria arma, assassino ou
// dano. Ordem de travas (§10): advisory `dir:world` (chamador) → cidadãos num passo só → conspiração
// por id → domicílios → contas. Dinheiro nunca se move na T2 (a avaliação só lê o saldo).
import type { EnqueueInput } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import type { AngerBand, GrudgeBand } from '../agent/social/tone.js';
import type { AggressionConfig } from '../aggression/config.js';
import { lastPlayerPosition, targetProtectedState } from '../aggression/context.js';
import type { AgrTaskPort } from '../aggression/jobs.js';
import type { PlannedTask } from '../agent/validate/types.js';
import { ESCORT_ACTIVE } from '../government/escort.js';
import { STANDBY_POSITION_TTL_S } from '../government/standby.js';
import type { GovernorContact } from '../government/briefing.js';
import { ensureOwnerAccount, postTransaction } from '../ledger/index.js';
import { hash32 } from '../population/random.js';
import { lockCitizens } from '../relations/repository.js';
import { DIR_FORMULA, type DirectorConfig } from './config.js';
import {
  abortConspiracy,
  attackWarningReady,
  contractOf,
  event,
  hasEvent,
  lockConspiracy,
  securityChief,
  sendIntelWarning,
  type Conspiracy,
  type Contract,
} from './conspiracy.js';
import { pickContractor, type Contractor } from './contractors.js';

type Q = Pick<PoolClient, 'query'>;
const DAY = 24 * 3_600_000;
const HOUR = 3_600_000;

export const ATTACK_UNSUPPORTED_ALERT = 'dir.attack_unsupported';

/** O motivo do mandante sobre o governador, como a avaliação já mediu (§6.3 item 5). */
export interface AttackStrength {
  net: number;
  temper: number;
  grudge: GrudgeBand;
  anger: AngerBand;
}

export type AttackBlock =
  | 'unsupported'
  | 'not_player'
  | 'protected'
  | 'custody'
  | 'no_conspiracy'
  | 'too_soon'
  | 'members'
  | 'no_warning'
  | 'weak'
  | 'attack_cap'
  | 'attack_gap'
  | 'no_executor'
  | 'no_funds';

export interface AttackPlan {
  conspiracy: Conspiracy;
  executor: Contractor;
  intermediary: Contractor;
  cents: number;
  members: number;
  signal: { channel: string; subject: string };
}

export type AttackRoom = { ok: true; plan: AttackPlan } | { ok: false; reason: AttackBlock };

/**
 * `dir.attack_unsupported` (§6.3 item 1): o atentado ligado sem a agressão ou sem a capacidade
 * `confront` da ponte. Uma vez: outro só depois que o admin reconhecer o anterior.
 */
async function unsupportedAlert(client: Q, detail: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail)
     SELECT $1, 'warning', 'dir:attack', $2::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM system_alerts WHERE kind = $1 AND acknowledged_at IS NULL)`,
    [ATTACK_UNSUPPORTED_ALERT, JSON.stringify(detail)],
  );
}

/** A hora REAL em que a conspiração ficou `armed` (o evento guarda; sem o campo, a hora de gravação). */
async function armedReal(client: Q, conspiracyId: string): Promise<Date | null> {
  const { rows } = await client.query<{ real: string | null; created_at: Date }>(
    `SELECT detail->>'armed_real' AS real, created_at FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'armed' LIMIT 1`,
    [conspiracyId],
  );
  const r = rows[0];
  if (!r) return null;
  return r.real ? new Date(r.real) : new Date(r.created_at);
}

/** O domicílio atual do cidadão (o primeiro por id), sem trava. */
async function householdOf(client: Q, citizenId: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT household_id AS id FROM household_members WHERE citizen_id = $1 AND left_at IS NULL ORDER BY household_id LIMIT 1`,
    [citizenId],
  );
  return rows[0]?.id ?? null;
}

/** Saldo disponível da conta corrente do domicílio (só leitura: a T2 não cria conta nem move dinheiro). */
async function householdAvailable(client: Q, householdId: string): Promise<number> {
  const { rows } = await client.query<{ a: string | null }>(
    `SELECT lw_account_available_cents(id) AS a FROM accounts WHERE owner_kind = 'household' AND owner_id = $1 AND type = 'checking'`,
    [householdId],
  );
  return rows[0]?.a ? Number(rows[0].a) : 0;
}

/**
 * As pré-condições do N5 (§6.3), conferidas na T2 sob a advisory `dir:world`, na ordem do texto. Só
 * para o líder de uma conspiração `armed` contra o governador jogador, com a campanha no N5. Não
 * escreve nada além do alerta de falta de suporte.
 */
export async function attackRoom(
  client: Q,
  input: {
    cfg: DirectorConfig;
    agr: Pick<AggressionConfig, 'enabled' | 'bridgeConfront' | 'graceMin' | 'realNowMs'> | undefined;
    actorId: string;
    governor: { citizen_id: string; qbox_citizenid: string | null } | null;
    strength: AttackStrength;
    at: Date;
    now: Date;
  },
): Promise<AttackRoom> {
  const { cfg, agr, at, now } = input;
  // 1. A agressão ligada e a ponte com `npc.confront` (v0.7).
  if (!agr?.enabled || !agr.bridgeConfront) {
    await unsupportedAlert(client, { agr_enabled: agr?.enabled ?? false, bridge_confront: agr?.bridgeConfront ?? false });
    return { ok: false, reason: 'unsupported' };
  }
  // 2. O governador é o jogador, fora dos estados protegidos do ADR 0013 §4.5 e de custódia.
  const gov = input.governor;
  if (!gov || !gov.qbox_citizenid) return { ok: false, reason: 'not_player' };
  if (await targetProtectedState(client, agr, gov.qbox_citizenid)) return { ok: false, reason: 'protected' };
  const custody = await client.query(`SELECT 1 FROM custody WHERE citizen_id = $1 AND status IN ('booking', 'remand', 'serving', 'escaped') LIMIT 1`, [gov.citizen_id]);
  if ((custody.rowCount ?? 0) > 0) return { ok: false, reason: 'custody' };
  // 3. A conspiração do ator, `armed` contra este governador há tempo bastante, com dois membros ou mais.
  const { rows } = await client.query<Conspiracy>(
    `SELECT id, leader_citizen_id, target_ref, status, armed_at, warning_sent_at, warnings, formed_by_act, created_virtual, executor_citizen_id, scene_id
       FROM conspiracies WHERE leader_citizen_id = $1 AND status = 'armed' AND target_ref = $2 LIMIT 1`,
    [input.actorId, `citizen:${gov.citizen_id}`],
  );
  const conspiracy = rows[0];
  if (!conspiracy || !conspiracy.armed_at) return { ok: false, reason: 'no_conspiracy' };
  const real = await armedReal(client, conspiracy.id);
  if (at.getTime() - new Date(conspiracy.armed_at).getTime() < cfg.conspiracyMinDays * DAY || !real || now.getTime() - real.getTime() < cfg.attackMinRealH * HOUR) {
    return { ok: false, reason: 'too_soon' };
  }
  const members = Number(
    (await client.query<{ n: string }>(`SELECT count(*) AS n FROM conspiracy_members WHERE conspiracy_id = $1 AND left_at IS NULL`, [conspiracy.id])).rows[0]!.n,
  );
  if (members < 2) return { ok: false, reason: 'members' };
  // 4. Um aviso perceptível desta conspiração já entregue (DIR-T15).
  const warn = await attackWarningReady(client, { conspiracy, now, leadMin: cfg.warningLeadMin });
  if (!warn.ready || !warn.signal) return { ok: false, reason: 'no_warning' };
  // 5. Motivo forte (o sorteio do N5 já passou na escada: hostileLevel 5).
  const s = input.strength;
  if (s.net < DIR_FORMULA.thresholds[4]! || s.temper < DIR_FORMULA.attackTemper || (s.grudge !== 'bitter' && s.anger !== 'furious')) {
    return { ok: false, reason: 'weak' };
  }
  // 8. Tetos do mundo: por 4 semanas virtuais e o intervalo real entre atentados.
  const last = await client.query<{ n: string; real: string | null }>(
    `SELECT count(*) FILTER (WHERE virtual_time > $1::timestamptz - interval '28 days') AS n,
            max(detail->>'real') AS real
       FROM conspiracy_events WHERE kind = 'contracted'`,
    [at],
  );
  if (Number(last.rows[0]!.n) >= cfg.attackMaxPer4w) return { ok: false, reason: 'attack_cap' };
  const lastReal = last.rows[0]!.real;
  if (lastReal && now.getTime() - new Date(lastReal).getTime() < cfg.attackMinRealGapH * HOUR) return { ok: false, reason: 'attack_gap' };
  // 6. Executor e intermediário do conjunto fixo.
  const executor = await pickContractor(client, 'executor', conspiracy.id);
  const intermediary = executor ? await pickContractor(client, 'intermediary', conspiracy.id, [executor.citizen_id]) : null;
  if (!executor || !intermediary) return { ok: false, reason: 'no_executor' };
  // 7. O domicílio do mandante tem o valor (o pagamento sai depois, pelo dir_contract_pay).
  const hh = await householdOf(client, input.actorId);
  if (!hh || (await householdAvailable(client, hh)) < cfg.contractCents) return { ok: false, reason: 'no_funds' };
  return {
    ok: true,
    plan: { conspiracy, executor, intermediary, cents: cfg.contractCents, members, signal: { channel: warn.signal.channel, subject: warn.signal.subject } },
  };
}

// ---------------------------------------------------------------------------------------------
// dir_contract_pay
// ---------------------------------------------------------------------------------------------

export const contractPayKey = (actId: string) => `dir_contract_pay:${actId}`;
export const strikeKey = (actId: string, n: number) => `pol_strike:${actId}:${n}`;

/** Enfileira a tentativa n do executor (ids estáveis; reenfileirar não duplica). */
async function enqueueStrike(client: Q, contract: Contract, n: number, virtualTime: Date): Promise<void> {
  await client.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     VALUES ($1, $2, 'pol_strike', $3, $4) ON CONFLICT DO NOTHING`,
    [strikeKey(contract.act_id, n), contract.executor_citizen_id, virtualTime, `dir:${contract.act_id}`],
  );
}

export type PayResult = 'paid' | 'already_paid' | 'no_funds' | 'stale';

/**
 * O pagamento do contrato (§6.3 item 7), depois do COMMIT da avaliação: pelo ledger, do domicílio do
 * mandante ao do executor, com `caused_by = dir:<ato>:contract` e a chave `dir:<ato>:contract` (nenhum
 * dinheiro criado). Sem saldo, a conspiração aborta (`no_funds`) e nenhum `pol_strike` nasce. Reentregue,
 * não lança de novo (o evento `paid` e a chave do ledger). O chamador pegou a advisory `dir:world`.
 */
export async function payContract(client: PoolClient, input: { actId: string; at: Date }): Promise<PayResult> {
  const contract = await contractOf(client, input.actId);
  if (!contract) return 'stale';
  const cause = `dir:${input.actId}`;
  await lockCitizens(client, [contract.leader_citizen_id, contract.executor_citizen_id]);
  const c = await lockConspiracy(client, contract.conspiracy_id);
  if (!c || c.status !== 'contracted') return 'stale';
  if (await hasEvent(client, c.id, 'paid')) {
    await enqueueStrike(client, contract, 1, input.at);
    return 'already_paid';
  }
  // Domicílios por id (FOR UPDATE OF h, como a indenização do ADR 0013 §6.4), depois as contas por id.
  const { rows } = await client.query<{ citizen_id: string; id: string }>(
    `SELECT DISTINCT ON (m.citizen_id) m.citizen_id, h.id FROM household_members m JOIN households h ON h.id = m.household_id
      WHERE m.citizen_id = ANY($1::uuid[]) AND m.left_at IS NULL ORDER BY m.citizen_id, h.id`,
    [[contract.leader_citizen_id, contract.executor_citizen_id]],
  );
  const hhOf = new Map(rows.map((r) => [r.citizen_id, r.id]));
  const leaderHh = hhOf.get(contract.leader_citizen_id);
  const execHh = hhOf.get(contract.executor_citizen_id);
  const abort = async (reason: string, detail: Record<string, unknown>) => {
    await abortConspiracy(client, { conspiracyId: c.id, reason, detail: { act_id: input.actId, ...detail }, at: input.at, causedBy: `${cause}:contract` });
  };
  if (!leaderHh || !execHh || leaderHh === execHh) {
    await abort(leaderHh ? 'no_executor' : 'no_funds', { household: leaderHh ? 'executor' : 'leader' });
    return 'no_funds';
  }
  await client.query('SELECT id FROM households WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[leaderHh, execHh]]);
  const from = await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: leaderHh });
  const to = await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: execHh });
  await client.query('SELECT id FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[from.id, to.id]]);
  const available = Number((await client.query<{ a: string }>('SELECT lw_account_available_cents($1) AS a', [from.id])).rows[0]!.a);
  if (available < contract.cents) {
    await abort('no_funds', { cents: contract.cents });
    return 'no_funds';
  }
  const tx = await postTransaction(client, {
    idempotency_key: `${cause}:contract`,
    description: 'Contrato do atentado (pago pelo intermediário)',
    caused_by: `${cause}:contract`,
    virtual_time: input.at,
    entries: [
      { account_id: from.id, amount_cents: -contract.cents },
      { account_id: to.id, amount_cents: contract.cents },
    ],
  });
  await event(client, {
    conspiracyId: c.id,
    kind: 'paid',
    citizenId: contract.executor_citizen_id,
    detail: { act_id: input.actId, transaction_id: tx.transaction.id, cents: contract.cents, intermediary: contract.intermediary_citizen_id },
    at: input.at,
    causedBy: `${cause}:contract`,
  });
  await enqueueStrike(client, contract, 1, input.at);
  return 'paid';
}

// ---------------------------------------------------------------------------------------------
// pol_strike
// ---------------------------------------------------------------------------------------------

export type StrikeResult =
  | { result: 'stale' | 'already' }
  | { result: 'blocked'; reason: 'escorted' | 'no_window' | 'en_route'; aborted: boolean; warning: EnqueueInput<'phone.send_message'> | null }
  | { result: 'dispatched'; taskIds: string[] };

/** Ponto escondido a 150–450 m do governador, pelo hash da tentativa (a geometria do standbySpot). */
export function strikeSpot(governor: { x: number; y: number; z: number }, actId: string, n: number): { x: number; y: number; z: number } {
  const [lo, hi] = DIR_FORMULA.strikeSpotM;
  const dist = lo + (hash32(`dir:strike:${actId}:${n}:dist`) % (hi - lo + 1));
  const angle = (hash32(`dir:strike:${actId}:${n}:angle`) / 2 ** 32) * 2 * Math.PI;
  return { x: governor.x + Math.cos(angle) * dist, y: governor.y + Math.sin(angle) * dist, z: governor.z };
}

/**
 * Uma tentativa do executor (§6.3, "A janela e a escolta"), uma por dia virtual, até
 * `LW_DIR_STRIKE_MAX_TRIES`. Com escolta viva, posição velha ou o governador num veículo, fica
 * bloqueada (com escolta, o chefe da segurança avisa de novo, no máximo um aviso por dia virtual); a
 * última bloqueada aborta a conspiração. Com janela, o executor ganha um DRIVE_TO a pé até um ponto
 * escondido perto do governador; o gatilho `contract` nasce quando ele materializa perto (activity).
 * O chamador pegou a advisory `dir:world`; o SMS volta para ser enfileirado por último.
 */
export async function runStrike(
  client: PoolClient,
  input: {
    cfg: Pick<DirectorConfig, 'strikeMaxTries' | 'msgIntervalS'>;
    tasks: Pick<AgrTaskPort, 'insertPlan'> | undefined;
    actId: string;
    n: number;
    contact: GovernorContact | null;
    at: Date;
    now: Date;
  },
): Promise<StrikeResult> {
  const { actId, n, at, now } = input;
  const contract = await contractOf(client, actId);
  if (!contract) return { result: 'stale' };
  const cause = `dir:${actId}`;
  const governorId = contract.target_ref.slice('citizen:'.length);
  const chief = await securityChief(client);
  // Passo 2: o executor, o intermediário, o governador e o chefe (FKs do aviso e da tarefa) num passo só.
  await lockCitizens(client, [contract.executor_citizen_id, contract.intermediary_citizen_id, governorId, ...(chief ? [chief.citizen_id] : [])]);
  const c = await lockConspiracy(client, contract.conspiracy_id);
  if (!c || c.status !== 'contracted') return { result: 'stale' };
  if (await hasEvent(client, c.id, 'strike', { n })) return { result: 'already' };

  const gov = (await client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [governorId])).rows[0]?.q ?? null;
  const escorted =
    ((await client.query(`SELECT 1 FROM motorcades WHERE requester_citizen_id = $1 AND state = ANY($2::text[]) LIMIT 1`, [governorId, [...ESCORT_ACTIVE]])).rowCount ?? 0) > 0;
  const fresh = gov
    ? (
        await client.query<{ x: number; y: number; z: number; in_vehicle: boolean; observed: Date }>(
          `SELECT (payload->'coords'->>'x')::float8 AS x, (payload->'coords'->>'y')::float8 AS y, (payload->'coords'->>'z')::float8 AS z,
                  (payload ? 'in_vehicle_net_id') AS in_vehicle, received_at AS observed
             FROM world_events WHERE type = 'player.position' AND payload->>'citizenid' = $1
              AND received_at >= $2::timestamptz - make_interval(secs => $3)
            ORDER BY ingest_seq DESC LIMIT 1`,
          [gov, now, STANDBY_POSITION_TTL_S],
        )
      ).rows[0]
    : undefined;
  const pending = await client.query(
    `SELECT 1 FROM tasks WHERE caused_by = $1 AND assignee_citizen_id = $2 AND status NOT IN ('completed', 'failed', 'cancelled') LIMIT 1`,
    [cause, contract.executor_citizen_id],
  );
  const blocked: 'escorted' | 'no_window' | 'en_route' | null = escorted
    ? 'escorted'
    : !gov || !fresh || fresh.in_vehicle
      ? 'no_window'
      : (pending.rowCount ?? 0) > 0
        ? 'en_route'
        : null;

  if (blocked) {
    let warning: EnqueueInput<'phone.send_message'> | null = null;
    if (blocked === 'escorted') {
      // O chefe avisa de novo, no máximo uma vez por dia virtual.
      const lastWarn = await client.query<{ at: Date }>(`SELECT max(virtual_time) AS at FROM conspiracy_events WHERE conspiracy_id = $1 AND kind = 'warning'`, [c.id]);
      const lw = lastWarn.rows[0]?.at;
      if (!lw || at.getTime() - new Date(lw).getTime() >= DAY) {
        warning = await sendIntelWarning(client, { cfg: input.cfg, conspiracy: c, contact: input.contact, at, now });
      }
    }
    await event(client, { conspiracyId: c.id, kind: 'strike', citizenId: contract.executor_citizen_id, detail: { n, blocked_reason: blocked, real: now.toISOString() }, at, causedBy: `${cause}:strike:${n}` });
    const aborted = n >= input.cfg.strikeMaxTries;
    if (aborted) {
      await abortConspiracy(client, { conspiracyId: c.id, reason: blocked === 'escorted' ? 'escorted' : 'no_window', detail: { act_id: actId, tries: n }, at, causedBy: `${cause}:strike:${n}` });
    } else {
      await enqueueStrike(client, contract, n + 1, new Date(at.getTime() + DAY));
    }
    return { result: 'blocked', reason: blocked, aborted, warning };
  }

  if (!input.tasks?.insertPlan) throw new Error('diretor: pol_strike sem o motor de tarefas (insertPlan)');
  const spot = strikeSpot(fresh!, actId, n);
  const plan = [
    {
      seq: 0,
      intent_index: 0,
      type: 'DRIVE_TO',
      is_movement: true,
      initial_status: 'accepted',
      start_condition: null,
      params: {
        destination: { kind: 'live_position', citizenid: gov!, coords: spot, observed_at: new Date(fresh!.observed).toISOString() },
        // O solicitante é o governador, como na CONFRONT da agressão (o alvo): a ponte usa o escopo
        // dele (relevant_citizenid) para materializar o executor. O intermediário fica só no rastro.
        requester_citizen_id: governorId,
        on_foot: true,
        dir_strike: { act_id: actId, n, intermediary: contract.intermediary_citizen_id },
      },
      eta_minutes: 10,
      deadline_virtual: new Date(at.getTime() + 2 * HOUR).toISOString(),
    },
  ] as unknown as PlannedTask[];
  const taskIds = await input.tasks.insertPlan(client, {
    npc_citizen_id: contract.executor_citizen_id,
    requester_citizen_id: governorId,
    requester_label: 'Contato',
    decision_id: null,
    caused_by: cause,
    transition_caused_by: `${cause}:strike:${n}`,
    plan,
  });
  await event(client, {
    conspiracyId: c.id,
    kind: 'strike',
    citizenId: contract.executor_citizen_id,
    detail: { n, dispatched: true, task_ids: taskIds, real: now.toISOString() },
    at,
    causedBy: `${cause}:strike:${n}`,
  });
  // Se ele não chegar a materializar perto (o governador sai, a tarefa vence), tenta no dia seguinte.
  if (n < input.cfg.strikeMaxTries) await enqueueStrike(client, contract, n + 1, new Date(at.getTime() + DAY));
  return { result: 'dispatched', taskIds };
}

/**
 * Gancho do gatilho `contract` (activity, npc.entity.state): o NPC é o executor de uma conspiração
 * `contracted` já despachada? Devolve o ato e a tentativa mais recente; null se não.
 */
export async function contractStrikeOf(client: Q, npcId: string): Promise<{ actId: string; n: number; targetRef: string } | null> {
  const { rows } = await client.query<{ act_id: string; n: number; target_ref: string }>(
    `SELECT e.detail->>'act_id' AS act_id, (s.detail->>'n')::int AS n, k.target_ref
       FROM conspiracies k
       JOIN conspiracy_events e ON e.conspiracy_id = k.id AND e.kind = 'contracted'
       JOIN conspiracy_events s ON s.conspiracy_id = k.id AND s.kind = 'strike' AND (s.detail->>'dispatched')::boolean IS TRUE
      WHERE k.status = 'contracted' AND k.executor_citizen_id = $1
      ORDER BY s.seq DESC LIMIT 1`,
    [npcId],
  );
  const r = rows[0];
  return r ? { actId: r.act_id, n: Number(r.n), targetRef: r.target_ref } : null;
}
