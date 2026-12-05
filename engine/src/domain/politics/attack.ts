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

/**
 * Enfileira a tentativa n do executor (ids estáveis; reenfileirar não duplica). O índice
 * `activity_jobs_one_pending_per_kind` admite um `pol_strike` pendente por cidadão: o que sobrou de um
 * contrato que já acabou (a tentativa seguinte de uma conspiração executada ou abortada, que só daria
 * `stale`) sai como `skipped` antes, senão o executor recontratado perderia a tentativa calado. Se ainda
 * assim a tentativa não entrar, é erro (o contrato ficaria sem fim).
 */
async function enqueueStrike(client: Q, contract: Contract, n: number, virtualTime: Date): Promise<void> {
  const key = strikeKey(contract.act_id, n);
  await client.query(
    `UPDATE activity_jobs j SET status = 'skipped', finished_at = now()
      WHERE j.citizen_id = $1 AND j.kind = 'pol_strike' AND j.status = 'pending' AND j.dedupe_key <> $2
        AND NOT EXISTS (SELECT 1 FROM conspiracy_events e JOIN conspiracies k ON k.id = e.conspiracy_id
                         WHERE e.kind = 'contracted' AND k.status = 'contracted'
                           AND starts_with(j.dedupe_key, 'pol_strike:' || (e.detail->>'act_id') || ':'))`,
    [contract.executor_citizen_id, key],
  );
  await client.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     VALUES ($1, $2, 'pol_strike', $3, $4) ON CONFLICT DO NOTHING`,
    [key, contract.executor_citizen_id, virtualTime, `dir:${contract.act_id}`],
  );
  const ok = await client.query(`SELECT 1 FROM activity_jobs WHERE dedupe_key = $1`, [key]);
  if ((ok.rowCount ?? 0) === 0) throw new Error(`diretor: ${key} não entrou na fila (outro pol_strike pendente do executor)`);
}

export type PayResult = 'paid' | 'already_paid' | 'no_funds' | 'stale' | 'disabled';

/**
 * A chave do atentado (revisão do #136, B3): o diretor e o atentado ligados (LW_DIR_ENABLED e
 * LW_DIR_ATTACK_ENABLED), a agressão ligada (LW_AGR_ENABLED) e a ponte com `confront`. Devolve null com
 * tudo ligado; senão, o retrato das chaves (vai no detalhe do aborto `disabled`).
 */
export function attackSwitchOff(
  cfg: Pick<DirectorConfig, 'enabled' | 'attackEnabled'>,
  agr: Pick<AggressionConfig, 'enabled' | 'bridgeConfront'> | undefined,
): Record<string, boolean> | null {
  const s = { dir_enabled: cfg.enabled, attack_enabled: cfg.attackEnabled, agr_enabled: agr?.enabled ?? false, bridge_confront: agr?.bridgeConfront ?? false };
  return Object.values(s).every(Boolean) ? null : s;
}

/** A comitiva do governador está viva (ESCORT_ACTIVE)? Com ela por perto, a cena nem abre (§6.3). */
export async function governorEscorted(client: Q, governorId: string): Promise<boolean> {
  const r = await client.query(`SELECT 1 FROM motorcades WHERE requester_citizen_id = $1 AND state = ANY($2::text[]) LIMIT 1`, [governorId, [...ESCORT_ACTIVE]]);
  return (r.rowCount ?? 0) > 0;
}

/** As pernas ainda abertas das tentativas do ato (só as da tentativa n, com n), na ordem do plano. */
export async function openStrikeTasks(client: Q, actId: string, n?: number): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM tasks
      WHERE caused_by = $1 AND params ? 'dir_strike' AND ($2::int IS NULL OR (params->'dir_strike'->>'n')::int = $2)
        AND status NOT IN ('completed', 'failed', 'cancelled')
      ORDER BY chain_seq NULLS FIRST, created_at, id`,
    [`dir:${actId}`, n ?? null],
  );
  return rows.map((r) => r.id);
}

/**
 * O executor para de andar (R2 da revisão do #136): as pernas abertas do ato (ou da tentativa n) são
 * canceladas com `contract_ended` (a perna com entidade no mundo manda o npc.dematerialize). Sem o
 * motor de tarefas montado, nada a cancelar daqui (o prazo de 2 h encerra a perna).
 */
export async function cancelStrikeTasks(
  client: PoolClient,
  input: { tasks: Pick<AgrTaskPort, 'signal'> | undefined; actId: string; causedBy: string; n?: number },
): Promise<number> {
  if (!input.tasks) return 0;
  const ids = await openStrikeTasks(client, input.actId, input.n);
  for (const id of ids) await input.tasks.signal(client, id, { kind: 'cancel', reason: 'contract_ended' }, input.causedBy);
  return ids.length;
}

/**
 * O pagamento do contrato (§6.3 itens 6 e 7), depois do COMMIT da avaliação: pelo ledger, em duas pernas
 * com `caused_by = dir:<ato>:contract` (o contrato passa pelo intermediário): do domicílio do mandante
 * ao do intermediário (chave `dir:<ato>:contract`) e dele ao do executor (chave
 * `dir:<ato>:contract:executor`). Nenhum dinheiro criado. Sem saldo, a conspiração aborta (`no_funds`)
 * e nenhum `pol_strike` nasce. Com a chave do atentado desligada, aborta (`disabled`) sem pagar.
 * Reentregue, não lança de novo (o evento `paid` e as chaves do ledger). O chamador pegou a advisory
 * `dir:world`.
 */
export async function payContract(
  client: PoolClient,
  input: {
    actId: string;
    at: Date;
    cfg: Pick<DirectorConfig, 'enabled' | 'attackEnabled'>;
    agr: Pick<AggressionConfig, 'enabled' | 'bridgeConfront'> | undefined;
  },
): Promise<PayResult> {
  const contract = await contractOf(client, input.actId);
  if (!contract) return 'stale';
  const cause = `dir:${input.actId}`;
  const people = [contract.leader_citizen_id, contract.intermediary_citizen_id, contract.executor_citizen_id];
  await lockCitizens(client, people);
  const c = await lockConspiracy(client, contract.conspiracy_id);
  if (!c || c.status !== 'contracted') return 'stale';
  const off = attackSwitchOff(input.cfg, input.agr);
  if (off) {
    await abortConspiracy(client, { conspiracyId: c.id, reason: 'disabled', detail: { act_id: input.actId, tries: 0, ...off }, at: input.at, causedBy: `${cause}:contract` });
    return 'disabled';
  }
  if (await hasEvent(client, c.id, 'paid')) {
    await enqueueStrike(client, contract, 1, input.at);
    return 'already_paid';
  }
  // Domicílios por id (FOR UPDATE OF h, como a indenização do ADR 0013 §6.4), depois as contas por id.
  const { rows } = await client.query<{ citizen_id: string; id: string }>(
    `SELECT DISTINCT ON (m.citizen_id) m.citizen_id, h.id FROM household_members m JOIN households h ON h.id = m.household_id
      WHERE m.citizen_id = ANY($1::uuid[]) AND m.left_at IS NULL ORDER BY m.citizen_id, h.id`,
    [people],
  );
  const hhOf = new Map(rows.map((r) => [r.citizen_id, r.id]));
  const leaderHh = hhOf.get(contract.leader_citizen_id);
  const midHh = hhOf.get(contract.intermediary_citizen_id);
  const execHh = hhOf.get(contract.executor_citizen_id);
  const abort = async (reason: string, detail: Record<string, unknown>) => {
    await abortConspiracy(client, { conspiracyId: c.id, reason, detail: { act_id: input.actId, tries: 0, ...detail }, at: input.at, causedBy: `${cause}:contract` });
  };
  if (!leaderHh || !midHh || !execHh || new Set([leaderHh, midHh, execHh]).size < 3) {
    await abort(leaderHh ? 'no_executor' : 'no_funds', { household: !leaderHh ? 'leader' : !midHh ? 'intermediary' : !execHh ? 'executor' : 'shared' });
    return 'no_funds';
  }
  await client.query('SELECT id FROM households WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[leaderHh, midHh, execHh]]);
  const from = await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: leaderHh });
  const mid = await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: midHh });
  const to = await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: execHh });
  await client.query('SELECT id FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[from.id, mid.id, to.id]]);
  const available = Number((await client.query<{ a: string }>('SELECT lw_account_available_cents($1) AS a', [from.id])).rows[0]!.a);
  if (available < contract.cents) {
    await abort('no_funds', { cents: contract.cents });
    return 'no_funds';
  }
  // Duas pernas, a mesma causa: o mandante paga o intermediário e ele repassa ao executor (§6.3 item 6).
  const toMid = await postTransaction(client, {
    idempotency_key: `${cause}:contract`,
    description: 'Contrato do atentado (o mandante paga o intermediário)',
    caused_by: `${cause}:contract`,
    virtual_time: input.at,
    entries: [
      { account_id: from.id, amount_cents: -contract.cents },
      { account_id: mid.id, amount_cents: contract.cents },
    ],
  });
  const toExec = await postTransaction(client, {
    idempotency_key: `${cause}:contract:executor`,
    description: 'Contrato do atentado (o intermediário paga o executor)',
    caused_by: `${cause}:contract`,
    virtual_time: input.at,
    entries: [
      { account_id: mid.id, amount_cents: -contract.cents },
      { account_id: to.id, amount_cents: contract.cents },
    ],
  });
  await event(client, {
    conspiracyId: c.id,
    kind: 'paid',
    citizenId: contract.executor_citizen_id,
    detail: {
      act_id: input.actId,
      transaction_ids: [toMid.transaction.id, toExec.transaction.id],
      cents: contract.cents,
      intermediary: contract.intermediary_citizen_id,
    },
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
  | { result: 'disabled' | 'expired'; cancelled: number }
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
 * última bloqueada aborta a conspiração. Com janela, o executor ganha duas pernas a pé (revisão do
 * #136, B4): até um ponto escondido a 150–450 m do governador, onde espera (a perna conclui ao chegar),
 * e de lá atrás da posição viva dele (a ponte segue o `target_citizenid`). O gatilho `contract` nasce
 * quando ele chega ao raio da cena (activity), só com a perna desta tentativa aberta.
 *
 * O contrato tem fim (B1): a tentativa `LW_DIR_STRIKE_MAX_TRIES + 1` é o fechamento, no dia seguinte à
 * última, e aborta com `expired` se a conspiração ainda estiver `contracted`. Com a chave do atentado
 * desligada (B3), qualquer tentativa aborta com `disabled`. Nos dois casos as pernas abertas são
 * canceladas (R2). O chamador pegou a advisory `dir:world`; o SMS volta para ser enfileirado por último.
 */
export async function runStrike(
  client: PoolClient,
  input: {
    cfg: Pick<DirectorConfig, 'strikeMaxTries' | 'msgIntervalS' | 'enabled' | 'attackEnabled'>;
    agr: Pick<AggressionConfig, 'enabled' | 'bridgeConfront'> | undefined;
    tasks: Pick<AgrTaskPort, 'insertPlan' | 'signal'> | undefined;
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
  const end = async (reason: 'disabled' | 'expired', detail: Record<string, unknown>): Promise<StrikeResult> => {
    const causedBy = `${cause}:strike:${n}`;
    const cancelled = await cancelStrikeTasks(client, { tasks: input.tasks, actId, causedBy });
    await abortConspiracy(client, { conspiracyId: c.id, reason, detail: { act_id: actId, tries: n - 1, cancelled, ...detail }, at, causedBy });
    return { result: reason, cancelled };
  };
  const off = attackSwitchOff(input.cfg, input.agr);
  if (off) return end('disabled', off);
  if (n > input.cfg.strikeMaxTries) return end('expired', {});
  if (await hasEvent(client, c.id, 'strike', { n })) return { result: 'already' };

  const gov = (await client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [governorId])).rows[0]?.q ?? null;
  const escorted = await governorEscorted(client, governorId);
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
      await cancelStrikeTasks(client, { tasks: input.tasks, actId, causedBy: `${cause}:strike:${n}` });
      await abortConspiracy(client, { conspiracyId: c.id, reason: blocked === 'escorted' ? 'escorted' : 'no_window', detail: { act_id: actId, tries: n }, at, causedBy: `${cause}:strike:${n}` });
    } else {
      await enqueueStrike(client, contract, n + 1, new Date(at.getTime() + DAY));
    }
    return { result: 'blocked', reason: blocked, aborted, warning };
  }

  if (!input.tasks?.insertPlan) throw new Error('diretor: pol_strike sem o motor de tarefas (insertPlan)');
  const spot = strikeSpot(fresh!, actId, n);
  const observedAt = new Date(fresh!.observed).toISOString();
  const deadline = new Date(at.getTime() + 2 * HOUR).toISOString();
  // O solicitante é o governador, como na CONFRONT da agressão (o alvo): a ponte usa o escopo dele
  // (relevant_citizenid) para materializar o executor e o segue na segunda perna. Nenhum aviso da
  // tarefa vai para ele (`dir_strike`, R1). O intermediário fica só no rastro.
  const strike = (leg: 'wait' | 'approach') => ({ act_id: actId, n, intermediary: contract.intermediary_citizen_id, leg });
  const plan = [
    {
      // Perna 1: a pé até o ponto escondido; conclui ao chegar e passa a entidade à perna 2.
      seq: 0,
      intent_index: 0,
      type: 'DRIVE_TO',
      is_movement: true,
      initial_status: 'accepted',
      start_condition: null,
      params: {
        destination: { kind: 'live_position', citizenid: gov!, coords: spot, observed_at: observedAt },
        requester_citizen_id: governorId,
        on_foot: true,
        complete_on_arrival: true,
        dir_strike: strike('wait'),
      },
      eta_minutes: 10,
      deadline_virtual: deadline,
    },
    {
      // Perna 2: do ponto, atrás da posição viva do governador (sem salto: a mesma entidade, andando).
      seq: 1,
      intent_index: 0,
      type: 'DRIVE_TO',
      is_movement: true,
      initial_status: 'pending',
      start_condition: { type: 'after_task', seq: 0, state: 'completed' },
      params: {
        destination: { kind: 'live_position', citizenid: gov!, coords: { x: fresh!.x, y: fresh!.y, z: fresh!.z }, observed_at: observedAt },
        requester_citizen_id: governorId,
        on_foot: true,
        follow_requester: true,
        dir_strike: strike('approach'),
      },
      eta_minutes: 5,
      deadline_virtual: deadline,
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
  // Se ele não chegar ao raio da cena (o governador sai, a perna vence), tenta no dia seguinte; depois
  // da última, o mesmo job do dia seguinte é o fechamento (`expired`, B1).
  await enqueueStrike(client, contract, n + 1, new Date(at.getTime() + DAY));
  return { result: 'dispatched', taskIds };
}

/**
 * Gancho do gatilho `contract` (activity, npc.entity.state): o NPC é o executor de uma conspiração
 * `contracted` com a tentativa mais recente despachada E uma perna dela ainda aberta (revisão do #136,
 * B1: fora da aproximação, o executor é só um morador e nada dispara)? Devolve o ato, a tentativa e o
 * alvo; null se não.
 */
export async function contractStrikeOf(
  client: Q,
  npcId: string,
): Promise<{ actId: string; n: number; targetRef: string; conspiracyId: string } | null> {
  const { rows } = await client.query<{ act_id: string; n: number; target_ref: string; id: string }>(
    `SELECT e.detail->>'act_id' AS act_id, (s.detail->>'n')::int AS n, k.target_ref, k.id
       FROM conspiracies k
       JOIN conspiracy_events e ON e.conspiracy_id = k.id AND e.kind = 'contracted'
       JOIN conspiracy_events s ON s.conspiracy_id = k.id AND s.kind = 'strike' AND (s.detail->>'dispatched')::boolean IS TRUE
      WHERE k.status = 'contracted' AND k.executor_citizen_id = $1
        AND EXISTS (SELECT 1 FROM tasks t
                     WHERE t.caused_by = 'dir:' || (e.detail->>'act_id') AND t.assignee_citizen_id = $1
                       AND (t.params->'dir_strike'->>'n')::int = (s.detail->>'n')::int
                       AND t.status NOT IN ('completed', 'failed', 'cancelled'))
      ORDER BY s.seq DESC LIMIT 1`,
    [npcId],
  );
  const r = rows[0];
  return r ? { actId: r.act_id, n: Number(r.n), targetRef: r.target_ref, conspiracyId: r.id } : null;
}

/**
 * A escolta conferida até a cena (revisão do #136, B2): com a comitiva do governador viva quando o
 * executor chega, a tentativa n fica bloqueada (`strike` com `blocked_reason: escorted` e `late`, uma
 * vez) e as pernas dela são canceladas; o executor desiste e a próxima tentativa (ou o fechamento) segue
 * pelo `pol_strike` do dia seguinte. Devolve true quando bloqueou.
 */
export async function blockLateEscort(
  client: PoolClient,
  input: { strike: { actId: string; n: number; targetRef: string; conspiracyId: string }; npcId: string; tasks: Pick<AgrTaskPort, 'signal'> | undefined; at: Date },
): Promise<boolean> {
  const { strike } = input;
  if (!(await governorEscorted(client, strike.targetRef.slice('citizen:'.length)))) return false;
  const causedBy = `dir:${strike.actId}:strike:${strike.n}`;
  if (!(await hasEvent(client, strike.conspiracyId, 'strike', { n: strike.n, blocked_reason: 'escorted', late: true }))) {
    await event(client, {
      conspiracyId: strike.conspiracyId,
      kind: 'strike',
      citizenId: input.npcId,
      detail: { n: strike.n, blocked_reason: 'escorted', late: true },
      at: input.at,
      causedBy,
    });
  }
  // Causa própria do cancelamento: a do despacho (`dir:<ato>:strike:<n>`) já tem transições nas pernas.
  await cancelStrikeTasks(client, { tasks: input.tasks, actId: strike.actId, causedBy: `${causedBy}:escorted`, n: strike.n });
  return true;
}

/**
 * O executor chegou e a cena não abriu (revisão delta do #136, R3): o `agr_eval` do gatilho `contract`
 * (`dir:<ato>:strike:<n>`) terminou sem `start` (bloqueado, sem motivo bastante, longe, outra cena no
 * mundo). Ele desiste da tentativa, sem ficar parado olhando o governador até o prazo de 2 h: grava
 * `strike` com `abandoned` e o motivo (uma vez) e cancela as pernas abertas da tentativa. A próxima
 * tentativa (ou o fechamento) segue pelo `pol_strike` do dia seguinte. Devolve quantas pernas cancelou.
 */
export async function abandonStrike(
  client: PoolClient,
  input: { npcId: string; eventId: string; reason: string; tasks: Pick<AgrTaskPort, 'signal'> | undefined; at: Date },
): Promise<number> {
  const m = /^dir:([0-9a-f-]{36}):strike:(\d+)$/.exec(input.eventId);
  if (!m) return 0;
  const strike = await contractStrikeOf(client, input.npcId);
  if (!strike || strike.actId !== m[1] || strike.n !== Number(m[2])) return 0;
  const detail = { n: strike.n, blocked_reason: input.reason, abandoned: true };
  if (!(await hasEvent(client, strike.conspiracyId, 'strike', { n: strike.n, abandoned: true }))) {
    await event(client, { conspiracyId: strike.conspiracyId, kind: 'strike', citizenId: input.npcId, detail, at: input.at, causedBy: input.eventId });
  }
  // Causa própria do cancelamento: a do despacho (`dir:<ato>:strike:<n>`) já tem transições nas pernas.
  return cancelStrikeTasks(client, { tasks: input.tasks, actId: strike.actId, causedBy: `${input.eventId}:no_scene`, n: strike.n });
}
