import type { Logger } from 'pino';
import { enqueueCommand, type EnqueueInput } from '../commands/outbox.js';
import { withTransaction, type Pool, type PoolClient } from '../db.js';
import type { DirectorChoice, DirectorChoiceInput, DirectorChooser } from '../domain/agent/plan/chooser.js';
import { NEUTRAL_TONE } from '../domain/agent/social/tone.js';
import { governorContact } from '../domain/government/briefing.js';
import { governorNow } from '../domain/government/vote.js';
import { stableUuid } from '../domain/population/random.js';
import { actText, applyAct, lockActCitizens } from '../domain/politics/apply.js';
import { attackSwitchOff, payContract, runStrike } from '../domain/politics/attack.js';
import { buildOptions, type DirOption } from '../domain/politics/options.js';
import { DIR_FORMULA, type DirectorConfig } from '../domain/politics/config.js';
import { directorBands, directorChoiceInput, fallbackOutcome, guardDirectorText, type ChooserOutcome, type LlmTextViolation } from '../domain/politics/llm.js';
import {
  abortConspiracy,
  ambitionOf,
  applyInvite,
  decideInvite,
  expireForming,
  formingExpired,
  inviteOf,
  ledConspiracy,
  pendingWarning,
  shouldAbort,
  standingBasis,
  warningLockIds,
} from '../domain/politics/conspiracy.js';
import { ambitionBonus, chooseByRules, motive, rollMilli, sideOf, stepCampaign, supportLevel } from '../domain/politics/rules.js';
import {
  loadTriggerFacts,
  participationOf,
  politicalHolders,
  selectCandidates,
  TRIGGER_COLUMNS,
  type DirectorDeps,
  type TriggerRow,
} from '../domain/politics/select.js';
import { countActs, DIR_WORLD_LOCK, ensureDirRulesVersion, lastDirectorSmsAt, openCampaign, saveCampaign } from '../domain/politics/store.js';
import { currentTemperament, lockCitizens, readTone } from '../domain/relations/repository.js';
import type { JobRow } from './jobs.js';
import { POL_INTENT_KINDS, uuidv5, validatePlan, type ProposedIntent } from './plan.js';
import { getActivity } from './store.js';
import type { LeaseLost as LeaseLostT } from './worker.js';

/**
 * Jobs do diretor político (ADR 0015 §3, §7). Sem LLM (DIR-01 e DIR-02): cada job é uma transação só.
 *
 * pol_select (cidadão técnico do diretor): lê os gatilhos sem seleção (até LW_DIR_TRIGGER_BATCH),
 *   calcula a participação de cada titular, grava political_selections e enfileira um pol_eval por
 *   candidato (chave `dir:<cidadão>:<source_key>`; um pendente por cidadão, que lê todos os
 *   gatilhos dele ainda não avaliados).
 *
 * pol_eval (o NPC): advisory `dir:world` → trava do cidadão → o gatilho de maior participação
 *   ainda não avaliado → evento sintético `politics.eval_due` (uuidv5) → H, Y, escada da campanha
 *   (sorteio guardado), opções válidas, tetos, escolha pela regra, Validator em modo plan com as
 *   opções oferecidas (R19) → political_evaluations, political_acts, agent_decisions (channel
 *   'plan', parser 'rules', sem solicitante) e os efeitos do ato. O SMS sai por último.
 *
 * DIR-03 (escolhedor com LLM, §7 e §8.2): com `politics.llm` e duas opções ou mais, a avaliação roda
 *   em duas passadas. A primeira refaz a conta até as opções e desfaz tudo (NeedChoice), sem segurar
 *   trava nenhuma durante a chamada; o LLM roda fora de transação, com LW_DIR_LLM_TIMEOUT_MS e
 *   heartbeat do lease; a segunda passada refaz a conta (as opções têm id estável) e usa a escolha,
 *   que passa pelo validatePlan (R19). Sem chave, sem orçamento, com erro, tempo esgotado ou escolha
 *   fora da lista: a regra escolhe. O texto do LLM passa pelo ImmersionGuard e pelo
 *   DirectorTextGuard; reprovado, vale o template e o ato fica o escolhido.
 *
 * DIR-04 (conspiração): o gatilho `act:<POL_CONSPIRE>` é o convite; a avaliação do convidado é a
 *   resposta (sem opções; aceita ou recusa pela regra do §6.1, com a participação do último fato
 *   que ele avaliou). O líder cujo Nh cai abaixo do N4 menos a histerese aborta a conspiração
 *   (DIR-T05). Toda avaliação confere o aviso de inteligência pendente da conspiração armada.
 *   A conspiração é travada por id depois dos cidadãos e dos compromissos (passo 5 do §10).
 *
 * DIR-05 (atentado, §6.3): com LW_DIR_ATTACK_ENABLED a escada vai até o N5 e o líder da conspiração
 *   armada pode ganhar o POL_ORDER_ATTACK (pré-condições em domain/politics/attack.ts). O ato contrata
 *   o executor; o dir_contract_pay (o mandante) paga pelo ledger depois do COMMIT e enfileira o
 *   pol_strike (o executor), que confere a janela uma vez por dia virtual e manda o DRIVE_TO a pé. O
 *   ataque é a cena do ADR 0013, aberta pelo gatilho `contract` (activity/index.ts).
 */

/** Namespace fixo dos ids de `politics.eval_due` (uuidv5). Mudar quebra a idempotência. */
export const LW_UUID_NS_DIRECTOR = '9d3b6c1e-7a2f-5c4d-8e1b-2f3a4b5c6d7e';

/** Evento sintético da avaliação: é do motor (não está no contrato da ponte) e não tem handler. */
export const EVAL_DUE_EVENT_TYPE = 'politics.eval_due';

export interface PoliticsJobDeps {
  pool: Pool;
  clock: { now(): Date };
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  politics: DirectorDeps;
  /** Relógio real (intervalo dos SMS, teto por hora real). Padrão: o do diretor, ou agora. */
  realNow?: () => Date;
}

const realNowOf = (deps: PoliticsJobDeps) => (deps.realNow ?? deps.politics.realNow ?? (() => new Date()))();

interface WorkerLike {
  finish(client: Pick<PoolClient, 'query'>, jobId: string, status: 'done' | 'skipped'): Promise<void>;
  /** Devolve o job a pending para daqui a `seconds` s reais, sem contar tentativa (pol_strike adiantado). */
  defer?(client: Pick<PoolClient, 'query'>, jobId: string, seconds: number): Promise<void>;
  fail(job: JobRow, err: unknown): Promise<'failed' | 'dead'>;
  /** Renova o lease durante a chamada ao LLM (§8.2); false: o lease já é de outro. */
  heartbeat?(jobId: string): Promise<boolean>;
}

type JobResult = 'done' | 'skipped' | 'failed' | 'dead' | 'lease_lost';

async function guarded(worker: WorkerLike, job: JobRow, fn: () => Promise<'done' | 'skipped'>): Promise<JobResult> {
  try {
    return await fn();
  } catch (err) {
    if ((err as LeaseLostT | undefined)?.name === 'LeaseLost') return 'lease_lost';
    return worker.fail(job, err);
  }
}

// ---------------------------------------------------------------------------------------------
// pol_select
// ---------------------------------------------------------------------------------------------

export async function runPolSelect(worker: WorkerLike, job: JobRow, deps: PoliticsJobDeps): Promise<JobResult> {
  return guarded(worker, job, () =>
    withTransaction(deps.pool, async (client) => {
      const cfg = deps.politics.cfg;
      const at = deps.clock.now();
      const version = await ensureDirRulesVersion(client, cfg);
      // Outro select da mesma leva (dois motores): a advisory da seleção serializa.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('dir:select'))`);
      const { rows } = await client.query<TriggerRow>(
        `SELECT ${TRIGGER_COLUMNS} FROM political_triggers t
          WHERE NOT EXISTS (SELECT 1 FROM political_selections s WHERE s.trigger_seq = t.seq)
          ORDER BY t.seq LIMIT $1`,
        [cfg.triggerBatch],
      );
      let candidates = 0;
      for (const t of rows) {
        const facts = await loadTriggerFacts(client, t, at);
        const sel = await selectCandidates(client, deps.politics, facts, at);
        await client.query(
          `INSERT INTO political_selections (trigger_seq, candidates, skipped, rules_version, virtual_time, caused_by)
           VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6)`,
          [t.seq, JSON.stringify(sel.candidates), JSON.stringify(sel.skipped), version, at, `dir:trigger:${t.seq}`],
        );
        for (const c of sel.candidates) {
          await client.query(
            `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
             VALUES ($1, $2, 'pol_eval', $3, $4) ON CONFLICT DO NOTHING`,
            [`dir:${c.citizen_id}:${t.source_key}`, c.citizen_id, at, `dir:trigger:${t.seq}`],
          );
        }
        candidates += sel.candidates.length;
        deps.log.info({ source_key: t.source_key, candidates: sel.candidates.length, skipped: sel.skipped }, 'diretor: seleção');
      }
      await worker.finish(client, job.id, 'done');
      deps.log.debug({ triggers: rows.length, candidates }, 'diretor: pol_select');
      return 'done' as const;
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// pol_eval
// ---------------------------------------------------------------------------------------------

export type EvalResult = 'noop' | 'act' | 'blocked_limit' | 'blocked_state' | 'not_individual' | 'stale';

interface PendingTrigger extends TriggerRow {
  stake: number;
}

/** O gatilho de maior participação ainda não avaliado para o cidadão (os mais velhos ficam vencidos). */
async function pendingTrigger(client: PoolClient, citizenId: string): Promise<PendingTrigger | null> {
  const { rows } = await client.query<PendingTrigger>(
    `SELECT t.seq::int AS seq, t.source_key, t.kind, t.bill_id, t.detail, t.virtual_time, t.caused_by, (c->>'stake')::int AS stake
       FROM political_selections s
       JOIN political_triggers t ON t.seq = s.trigger_seq
      CROSS JOIN LATERAL jsonb_array_elements(s.candidates) c
      WHERE s.candidates @> jsonb_build_array(jsonb_build_object('citizen_id', $1::text))
        AND c->>'citizen_id' = $1::text
        AND s.trigger_seq > coalesce((SELECT max(e.trigger_seq) FROM political_evaluations e WHERE e.citizen_id = $1::uuid), 0)
      ORDER BY (c->>'stake')::int DESC, t.seq DESC
      LIMIT 1`,
    [citizenId],
  );
  return rows[0] ?? null;
}

/** Intervalo do heartbeat do lease durante a chamada ao LLM. */
const LLM_HEARTBEAT_MS = 5_000;

/**
 * O ato cujo texto é só o do template: o fato público (POL_LEAK e o segredo do POL_BETRAY) e o
 * POL_ORDER_ATTACK, que é um registro interno sem fala, SMS nem memória (o texto do LLM não tem onde ir).
 */
const templateOnlyAct = (o: DirOption) => o.kind === 'POL_LEAK' || o.kind === 'POL_ORDER_ATTACK' || (o.kind === 'POL_BETRAY' && o.params.variant === 'secret');

/** A primeira passada achou uma escolha para o LLM: desfaz a transação e leva a entrada para fora. */
class NeedChoice extends Error {
  constructor(readonly input: DirectorChoiceInput) {
    super('diretor: escolha do LLM');
    this.name = 'NeedChoice';
  }
}

/** A escolha do LLM para a segunda passada, presa ao evento da avaliação em que foi pedida. */
interface LlmPick {
  eventId: string;
  choice: DirectorChoice;
}

/** null: só regras; 'probe': a primeira passada; LlmPick: a segunda, com a escolha. */
type EvalMode = null | 'probe' | LlmPick;

/** O rastro do escolhedor em political_evaluations.inputs.chooser (sem texto do jogador nem números). */
interface ChooserTrace {
  by: 'rules' | 'llm';
  /** Rótulo do dir_chooser_total{by} quando o LLM foi pedido (null: não foi). */
  outcome: ChooserOutcome | null;
  reason?: string;
  /** As intenções que o LLM propôs, quando o validatePlan as recusou (R19). */
  proposed?: ProposedIntent[];
  /** O texto que valeu: o do LLM ou o template. */
  text?: 'llm' | 'template';
  text_rejected?: LlmTextViolation[];
}

/**
 * O lease do job passou para outro worker durante a chamada ao LLM (heartbeat false). Tem o nome
 * `LeaseLost`: o `guarded` devolve 'lease_lost', sem contar falha nem rodar a segunda passada (R6).
 */
class LlmLeaseLost extends Error {
  override readonly name = 'LeaseLost';
}

/**
 * O LLM fora de transação, com prazo e heartbeat do lease. Não lança, exceto LlmLeaseLost: o
 * heartbeat que devolve false não é erro do LLM (não conta api_error) e a segunda passada não roda,
 * porque o job já é de outro worker (R6 da revisão da #134). O heartbeat que lança (banco fora) é
 * ignorado: o finish da segunda passada confere o lease de novo.
 */
async function askLlm(worker: WorkerLike, job: JobRow, deps: PoliticsJobDeps, llm: DirectorChooser, input: DirectorChoiceInput): Promise<DirectorChoice> {
  if (worker.heartbeat && !(await worker.heartbeat(job.id))) throw new LlmLeaseLost(`lease do job ${job.id} perdido antes do LLM`);
  const ctl = new AbortController();
  const timeoutMs = deps.politics.cfg.llmTimeoutMs;
  let timer: NodeJS.Timeout | undefined;
  let lost = false;
  let onLost: (() => void) | undefined;
  const lostSignal = new Promise<'lease_lost'>((resolve) => {
    onLost = () => resolve('lease_lost');
  });
  const beat = worker.heartbeat
    ? setInterval(() => {
        worker.heartbeat!(job.id).then(
          (ok) => {
            if (ok || lost) return;
            lost = true;
            ctl.abort();
            onLost!();
          },
          () => {},
        );
      }, LLM_HEARTBEAT_MS)
    : null;
  let result: DirectorChoice | 'lease_lost';
  try {
    // O prazo vale mesmo que o escolhedor ignore o signal.
    const deadline = new Promise<DirectorChoice>((resolve) => {
      timer = setTimeout(() => {
        ctl.abort();
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
    });
    result = await Promise.race([llm.choose(input, ctl.signal), deadline, lostSignal]);
  } catch (err) {
    if (!lost) {
      deps.log.warn({ err, job_id: job.id }, 'diretor: escolhedor LLM falhou; escolha pela regra');
      result = { ok: false, reason: 'api_error' };
    } else result = 'lease_lost';
  } finally {
    if (timer) clearTimeout(timer);
    if (beat) clearInterval(beat);
  }
  if (lost || result === 'lease_lost') throw new LlmLeaseLost(`lease do job ${job.id} perdido durante o LLM`);
  return result;
}

export async function runPolEval(worker: WorkerLike, job: JobRow, deps: PoliticsJobDeps): Promise<JobResult> {
  const started = Date.now();
  return guarded(worker, job, async () => {
    const llm = deps.politics.llm;
    if (!llm) return evalOnce(worker, job, deps, started, null);
    let input: DirectorChoiceInput;
    try {
      return await evalOnce(worker, job, deps, started, 'probe');
    } catch (err) {
      if (!(err instanceof NeedChoice)) throw err;
      input = err.input;
    }
    const choice = await askLlm(worker, job, deps, llm, input);
    return evalOnce(worker, job, deps, started, { eventId: input.eventId, choice });
  });
}

/** Uma passada da avaliação, numa transação só. */
function evalOnce(worker: WorkerLike, job: JobRow, deps: PoliticsJobDeps, started: number, mode: EvalMode): Promise<'done'> {
  return withTransaction(deps.pool, async (client) => {
    const { cfg, gov, rel } = deps.politics;
    const citizen = job.citizen_id;
    // Ordem das travas (§10): advisory do mundo antes de qualquer cidadão. Os cidadãos (o ator e
    // os que o ato toca) são travados num passo só, logo depois da escolha (lockActCitizens) e
    // ANTES de gravar a campanha e a avaliação: as FKs delas pegam FOR KEY SHARE na linha do ator,
    // e essa trava não pode vir antes do FOR UPDATE do passo 2 (R13 da revisão do #130). Até lá a
    // avaliação só lê, e todo o diretor está serializado pela advisory.
    await client.query(DIR_WORLD_LOCK);
    const at = deps.clock.now();
    const now = realNowOf(deps);

    const trigger = await pendingTrigger(client, citizen);
    if (!trigger) {
      await worker.finish(client, job.id, 'done'); // outro pol_eval já consumiu os gatilhos
      return 'done' as const;
    }
    const version = await ensureDirRulesVersion(client, cfg);
    const evalKey = `dir:${citizen}:${trigger.source_key}`;
    const eventId = uuidv5(evalKey, LW_UUID_NS_DIRECTOR);
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
       VALUES ($1, $2, $3, now(), $4, $5) ON CONFLICT (id) DO NOTHING`,
      [eventId, EVAL_DUE_EVENT_TYPE, JSON.stringify({ citizen_id: citizen, source_key: trigger.source_key, trigger_seq: trigger.seq }), at, `dir:trigger:${trigger.seq}`],
    );
    const causedBy = `event:${eventId}`;

    const record = async (r: {
      result: EvalResult;
      reason?: string;
      inputs?: Record<string, unknown>;
      options?: DirOption[];
      h?: number;
      y?: number;
      net?: number;
      level?: number;
      roll?: number | null;
      campaign?: string | null;
    }): Promise<number> => {
      const ins = await client.query<{ seq: string }>(
        `INSERT INTO political_evaluations (idempotency_key, citizen_id, trigger_seq, campaign_id, inputs, options, h, y, net, level, roll_milli,
                                            result, blocked_reason, duration_ms, virtual_time, caused_by, rules_version)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING seq`,
        [
          evalKey,
          citizen,
          trigger.seq,
          r.campaign ?? null,
          JSON.stringify(r.inputs ?? {}),
          JSON.stringify(r.options ?? []),
          r.h ?? 0,
          r.y ?? 0,
          r.net ?? 0,
          r.level ?? 0,
          r.roll ?? null,
          r.result,
          r.reason ?? null,
          Math.max(0, Date.now() - started),
          at,
          causedBy,
          version,
        ],
      );
      return Number(ins.rows[0]!.seq);
    };
    const close = async (result: EvalResult, extra?: Record<string, unknown>) => {
      await worker.finish(client, job.id, 'done');
      deps.log.info({ citizen_id: citizen, source_key: trigger.source_key, result, ...extra }, 'diretor: avaliação');
      return 'done' as const;
    };

    const done = await client.query('SELECT 1 FROM political_evaluations WHERE idempotency_key = $1', [evalKey]);
    if ((done.rowCount ?? 0) > 0) return close('stale', { reason: 'already_evaluated' });
    // Só NPC individualizado com camada de atividade (os outros não agem por conta própria).
    if (!(await getActivity(client, citizen))) {
      await record({ result: 'not_individual' });
      return close('not_individual');
    }
    const actor = (await politicalHolders(client, citizen))[0];
    if (!actor) {
      await record({ result: 'stale', reason: 'not_holder' });
      return close('stale', { reason: 'not_holder' });
    }

    const facts = await loadTriggerFacts(client, trigger, at);
    const governor = await governorNow(client);
    const govIsPlayer = governor?.kind === 'player' && governor.citizen_id !== null;
    const contact = govIsPlayer ? await governorContact(client) : null;
    let part = await participationOf(client, deps.politics, facts, actor, governor, at);
    // Convite de conspiração: não é fato novo sobre o governador; a conta usa a participação do
    // último fato que o convidado avaliou (§6.1, "pela mesma conta").
    const invite = await inviteOf(client, trigger, citizen);
    const basis = invite ? await standingBasis(client, citizen) : null;
    if (basis) part = { ...part, D: basis.D, G: basis.G };
    const tone = governor?.citizen_id ? await readTone(client, rel, citizen, governor.citizen_id, at) : NEUTRAL_TONE;
    const temper = await currentTemperament(client, citizen, rel.rules.temperamentVersion);
    const rec = (await client.query('SELECT 1 FROM custody WHERE citizen_id = $1 LIMIT 1', [citizen])).rowCount ? 1 : 0;
    const same = governor && actor.party.code === governor.party_code ? 1 : 0;
    const m = motive({ D: part.D, G: part.G, R: part.R, grudge: tone.grudge, anger: tone.anger, temper: temper.temper, warmth: temper.warmth, loyalty: temper.loyalty, same, rec });
    const side = sideOf(m);

    // O vice soma a ambição ao sorteio do N4 (§6.1).
    const ambBonus = actor.office_kind === 'vice_governor' ? ambitionBonus(actor.office_kind, await ambitionOf(client, citizen)) : 0;
    // Escada da campanha contra o governador jogador (§5.3): um passo por avaliação.
    // O passo é só conta aqui; a campanha é gravada depois das travas (persistCampaign).
    let campaignId: string | null = null;
    let hostileLevel = 0;
    let step: ReturnType<typeof stepCampaign> | null = null;
    let persistCampaign = async (): Promise<void> => {};
    if (govIsPlayer) {
      const targetRef = `citizen:${governor!.citizen_id}`;
      const cur = await openCampaign(client, citizen, targetRef);
      const id = cur?.id ?? stableUuid(`dir:campaign:${citizen}:${trigger.source_key}`);
      // DIR-05: o N5 só com LW_DIR_ATTACK_ENABLED, com a chance limitada por LW_DIR_ATTACK_P.
      const s = stepCampaign(cur, m.Nh, at, cfg, (k) => rollMilli(gov.worldSeed, id, k), cfg.attackEnabled ? 5 : undefined, ambBonus, Math.round(cfg.attackP * 1000));
      step = s;
      campaignId = cur || s.state ? id : null;
      hostileLevel = s.state?.level ?? 0;
      persistCampaign = async () => {
        await saveCampaign(client, { current: cur, next: s.state, citizenId: citizen, targetRef, sourceKey: trigger.source_key, causedBy, at, rulesVersion: version });
      };
    }
    const supLevel = supportLevel(m.Y);
    const lastSms = contact ? await lastDirectorSmsAt(client, contact.citizen_id) : null;
    const smsOk = contact !== null && (!lastSms || now.getTime() - lastSms.getTime() >= cfg.msgIntervalS * 1000);

    // A resposta ao convite é a avaliação inteira (nenhuma opção). O líder que perdeu o motivo num
    // fato novo (não num ato de outro NPC) aborta a conspiração (DIR-T05).
    const inviteDecision = invite
      ? decideInvite({
          net: m.Nh,
          trust: (await readTone(client, rel, citizen, invite.conspiracy.leader_citizen_id, at)).trust,
          active: (invite.conspiracy.status === 'forming' && !formingExpired(invite.conspiracy, cfg, at)) || invite.conspiracy.status === 'armed',
          governorIsPlayer: govIsPlayer && invite.conspiracy.target_ref === `citizen:${governor!.citizen_id}`,
        })
      : null;
    const led = trigger.kind !== 'act' ? await ledConspiracy(client, citizen) : null;
    const abort = led && shouldAbort(m.Nh, cfg) ? led : null;
    const diag: Record<string, unknown> = {};
    const offered = invite
      ? []
      : await buildOptions({
          client,
          deps: deps.politics,
          facts,
          actor,
          part,
          governor,
          contact,
          side,
          hostileLevel,
          supportLevel: supLevel,
          smsOk,
          at,
          evalKey,
          now,
          strength: { net: m.Nh, temper: temper.temper, grudge: tone.grudge, anger: tone.anger },
          diag,
        });
    const counts = await countActs(client, at);
    const inputs = {
      trigger: { source_key: trigger.source_key, kind: trigger.kind, stake: trigger.stake },
      D: part.D,
      G: part.G,
      I: part.I,
      P: part.P,
      R: part.R,
      band: part.band,
      K: m.K,
      L: m.L,
      Gr: m.Gr,
      C: m.C,
      tone: { grudge: tone.grudge, anger: tone.anger },
      temperament: { temper: temper.temper, warmth: temper.warmth, loyalty: temper.loyalty },
      same,
      rec,
      side,
      support_level: supLevel,
      campaign_step: step?.step ?? 'none',
      roll: step?.roll ?? null,
      sms_ok: smsOk,
      counts,
      ...(ambBonus > 0 ? { conspire_bonus: ambBonus } : {}),
      ...(invite
        ? { invite: { act_id: invite.act_id, conspiracy_id: invite.conspiracy.id, basis_seq: basis?.evaluation_seq ?? null, decision: inviteDecision!.accept ? 'accept' : 'refuse', reason: inviteDecision!.reason } }
        : {}),
      ...(abort ? { conspiracy_abort: { conspiracy_id: abort.id, threshold: DIR_FORMULA.thresholds[3]! - cfg.hysteresis } } : {}),
      ...(diag.attack ? { attack: diag.attack } : {}),
    };
    const base = { inputs, options: offered, h: m.H, y: m.Y, net: m.Nh, level: hostileLevel, roll: step?.roll?.milli ?? null, campaign: campaignId };

    // Tetos (§8.3), contados sob a advisory do mundo.
    let options = offered;
    let blocked: string | null = null;
    if (counts.day >= cfg.maxActsPerDay) blocked = 'acts_per_day';
    else if (counts.realHour >= cfg.maxActsPerRealH) blocked = 'acts_per_real_hour';
    else if (counts.hostileDay >= cfg.maxHostilePerDay) {
      options = offered.filter((o) => o.stance !== 'hostile');
      if (options.length === 0 && offered.length > 0) blocked = 'hostile_per_day';
    }
    // R2: quando um aviso de inteligência pode sair nesta avaliação, o governador e o chefe da
    // segurança (FKs de npc_proactive_messages) entram no passo 2, junto com o ator.
    const warnLock = await warningLockIds(client, { contact, accepting: inviteDecision?.accept === true });
    // Passo 2 do §10 quando não há ato: o convidado e o líder (resposta ao convite) ou o líder
    // (aborto), mais o governador e o chefe quando o aviso pode sair.
    const lockNonAct = async () => {
      if (invite) await lockCitizens(client, [citizen, invite.conspiracy.leader_citizen_id, ...warnLock]);
      else if (abort || warnLock.length > 0) await lockCitizens(client, [citizen, ...warnLock]);
    };
    // Passo 5 do §10: a conspiração, por id, depois dos cidadãos e dos compromissos.
    const conspiracySteps = async (seq: number): Promise<{ sms: EnqueueInput<'phone.send_message'>[]; extra: Record<string, unknown> }> => {
      const sms: EnqueueInput<'phone.send_message'>[] = [];
      const extra: Record<string, unknown> = {};
      let armedNow = false;
      // R3: a conspiração `forming` vencida (ninguém aceitou no prazo) é encerrada antes do convite.
      const expired = await expireForming(client, { cfg, at, causedBy, evaluationSeq: seq });
      if (expired) extra.expired = expired;
      if (invite && inviteDecision) {
        // O tratamento sai do cadastro (a memória de quem recusa não exige o governador online).
        const govSex = governor?.citizen_id
          ? ((await client.query<{ sex: 'f' | 'm' | null }>('SELECT sex FROM citizens WHERE id = $1', [governor.citizen_id])).rows[0]?.sex ?? null)
          : null;
        const r = await applyInvite(client, {
          cfg,
          rel,
          invite,
          invitee: actor,
          decision: inviteDecision,
          governor: { citizen_id: governor?.citizen_id ?? '', mandate_id: governor?.mandate_id ?? '', sex: govSex },
          contact,
          evaluationSeq: seq,
          eventId,
          at,
          now,
        });
        if (r.warning) sms.push(r.warning);
        armedNow = r.armed;
        Object.assign(extra, { invite: inviteDecision.reason, joined: r.joined, armed: r.armed, bloc: r.commitments.length, ...(r.aborted ? { aborted: true } : {}) });
      }
      if (abort) {
        const ok = await abortConspiracy(client, {
          conspiracyId: abort.id,
          reason: 'motive_dropped',
          detail: { evaluation_seq: seq, net: m.Nh, threshold: DIR_FORMULA.thresholds[3]! - cfg.hysteresis },
          at,
          causedBy,
        });
        extra.aborted = ok;
      }
      // Só com o governador e o chefe já travados (warnLock): nenhuma FK de cidadão depois do passo 2.
      if (!armedNow && warnLock.length > 0) {
        const w = await pendingWarning(client, { cfg, contact, at, now });
        if (w) sms.push(w);
      }
      extra.warnings = sms.length;
      return { sms, extra };
    };

    if (blocked && offered.length > 0) {
      await lockNonAct();
      await persistCampaign();
      const seq = await record({ ...base, result: 'blocked_limit', reason: blocked });
      const cs = await conspiracySteps(seq);
      for (const s of cs.sms) await enqueueCommand(client, s);
      return close('blocked_limit', { reason: blocked, ...cs.extra });
    }

    // DIR-03 (§7.1, §8.1): o LLM só é chamado quando há escolha (duas opções ou mais, fora o convite).
    const asks = mode !== null && !invite && options.length >= 2;
    if (mode === 'probe' && asks) {
      throw new NeedChoice(
        directorChoiceInput({
          citizenId: citizen,
          eventId,
          at,
          actor,
          facts,
          options,
          bands: directorBands({ net: m.Nh, supportLevel: supLevel, grudge: tone.grudge, anger: tone.anger, temper: temper.temper }),
        }),
      );
    }
    let chosen = (deps.politics.choose ?? chooseByRules)(options);
    let llmText: string | undefined;
    let llmReasons: string[] = [];
    let trace: ChooserTrace | null = mode === null ? null : { by: 'rules', outcome: null, ...(asks ? {} : { reason: options.length < 2 ? 'single_option' : 'invite' }) };
    if (mode !== null && mode !== 'probe') {
      const pick = mode.choice;
      if (mode.eventId !== eventId || !asks) {
        // O mundo mudou entre as passadas (outro gatilho, outras opções): a escolha não vale aqui.
        trace = { by: 'rules', outcome: 'llm_rejected', reason: 'stale' };
      } else if (!pick.ok) {
        trace = { by: 'rules', outcome: fallbackOutcome(pick.reason), reason: pick.reason };
      } else {
        // Só {kind, option_id} vai ao validatePlan: o texto é conferido à parte (§7.4).
        const proposed = pick.intents.map((i): ProposedIntent => (typeof i.option_id === 'string' ? { kind: String(i.kind), option_id: i.option_id } : { kind: String(i.kind) }));
        const ids = new Set(options.map((o) => o.id));
        // Nada além de NOOP e de uma opção oferecida (um kind do plano periódico também é recusado).
        const offList = proposed.some(
          (p) => p.kind !== 'NOOP' && (!(POL_INTENT_KINDS as readonly string[]).includes(p.kind) || typeof p.option_id !== 'string' || !ids.has(p.option_id)),
        );
        const d = offList ? { outcome: 'decline' as const, reasons: ['R19_OPTION_NOT_OFFERED'], intents: [] } : validatePlan(proposed, options);
        if (d.outcome === 'decline') {
          llmReasons = d.reasons;
          trace = { by: 'rules', outcome: 'llm_rejected', reason: d.reasons.join(','), proposed };
        } else {
          const pol = d.intents.find((i): i is Extract<typeof i, { option_id: string }> => 'option_id' in i);
          chosen = pol ? (options.find((o) => o.id === pol.option_id) ?? null) : null;
          const raw = pol ? pick.intents.find((i) => i.option_id === pol.option_id) : undefined;
          llmText = typeof raw?.text === 'string' ? raw.text : undefined;
          trace = { by: 'llm', outcome: 'llm' };
        }
      }
    }
    const intent: ProposedIntent = chosen ? { kind: chosen.kind, option_id: chosen.id } : { kind: 'NOOP' };
    const decision = validatePlan([intent], options);
    const acting = chosen !== null && decision.outcome === 'accept';
    // Passo 2 do §10 antes de qualquer escrita com FK no ator (campanha, avaliação, decisão, ato).
    if (acting) await lockActCitizens(client, chosen!, citizen, warnLock);
    else await lockNonAct();
    await persistCampaign();
    // O texto sai antes da avaliação (só acréscimo): o rastro do escolhedor diz se o do LLM valeu.
    const ctx = acting ? { client, deps: deps.politics, option: chosen!, actor, facts, contact, at } : null;
    let text = '';
    let template = '';
    if (ctx) {
      template = await actText(ctx);
      text = template;
      if (trace?.by === 'llm' && templateOnlyAct(ctx.option)) {
        // O vazamento e o segredo do POL_BETRAY são o fato público (imprensa, assessoria, memórias):
        // o texto é sempre o do template, e o do LLM não tem onde ir (R1 da revisão da #134). O
        // POL_ORDER_ATTACK também: não tem fala nem SMS.
        trace.text = 'template';
      } else if (trace?.by === 'llm') {
        const worldNames = (await politicalHolders(client)).map((h) => h.name);
        const g = guardDirectorText({
          candidate: llmText,
          template,
          option: ctx.option,
          actor,
          facts,
          worldNames,
          ...(deps.politics.metrics ? { metrics: deps.politics.metrics } : {}),
        });
        text = g.text;
        trace.text = g.source;
        if (g.rejected.length > 0) {
          trace.outcome = 'llm_rejected';
          trace.text_rejected = g.rejected;
        }
      }
    }
    const seq = await record({
      ...base,
      ...(trace ? { inputs: { ...inputs, chooser: trace } } : {}),
      result: acting ? 'act' : 'noop',
      ...(decision.outcome === 'decline' ? { reason: decision.reasons.join(',') } : {}),
    });
    const parser = trace?.by === 'llm' ? 'llm' : 'rules';
    const fallback = trace && trace.by === 'rules' && trace.outcome !== null ? trace.outcome : null;
    await client.query(
      `INSERT INTO agent_decisions (inbound_event_id, citizen_id, requester_citizen_id, parser, fallback_reason, intents, outcome, reasons, virtual_time, channel)
       VALUES ($1, $2, NULL, $7, $8, $3, $4, $5, $6, 'plan')
       ON CONFLICT (inbound_event_id) DO NOTHING`,
      [eventId, citizen, JSON.stringify(decision.outcome === 'decline' ? [intent] : decision.intents), decision.outcome, [...llmReasons, ...decision.reasons], at, parser, fallback],
    );
    if (!ctx) {
      const cs = await conspiracySteps(seq);
      for (const s of cs.sms) await enqueueCommand(client, s);
      return close('noop', { options: offered.length, ...(trace ? { chooser: trace.outcome ?? trace.by } : {}), ...cs.extra });
    }
    chosen = ctx.option;

    const actId = stableUuid(`dir:act:${evalKey}`);
    await client.query(
      `INSERT INTO political_acts (id, idempotency_key, evaluation_seq, actor_citizen_id, kind, stance, tier, target_ref, bill_id, option, text, chosen_by, virtual_time, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $14, $12, $13)`,
      [actId, `dir:${seq}:act`, seq, citizen, chosen.kind, chosen.stance, chosen.tier, chosen.target_ref, chosen.bill_id, JSON.stringify(chosen), text, at, causedBy, parser],
    );
    const effects = await applyAct({ ...ctx, actId, eventId, now }, text, template);
    const cs = await conspiracySteps(seq);
    // A outbox por último: o INSERT segura a advisory da ordem até o COMMIT.
    if (effects.sms) await enqueueCommand(client, effects.sms);
    for (const s of cs.sms) await enqueueCommand(client, s);
    return close('act', {
      act_id: actId,
      kind: chosen.kind,
      stance: chosen.stance,
      tier: chosen.tier,
      memories: effects.memories,
      lobby: effects.lobby,
      sms: effects.sms !== null,
      bill: effects.bill?.number ?? null,
      broken: effects.broken ?? null,
      conspiracy: effects.conspiracy ?? null,
      ...(effects.contract ? { contract: effects.contract } : {}),
      ...(trace ? { chooser: trace.outcome ?? trace.by } : {}),
      ...cs.extra,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// DIR-05: dir_contract_pay e pol_strike (§6.3)
// ---------------------------------------------------------------------------------------------

/**
 * Como o runtime monta o diretor no worker (revisão delta do #136, R1): `full` com LW_DIR_ENABLED, o
 * governo e as camadas; sem o diretor, mas com as camadas, `contract_only`: só os jobs do contrato em
 * curso (pol_strike, dir_contract_pay), com a configuração desligada, para abortarem com `disabled`.
 * Sem as camadas não há worker (`none`).
 */
export function directorMount(cfg: Pick<DirectorConfig, 'enabled'>, env: { gov: boolean; activity: boolean }): 'full' | 'contract_only' | 'none' {
  if (!env.activity) return 'none';
  return cfg.enabled && env.gov ? 'full' : 'contract_only';
}

/** O ato do job pela chave (`dir_contract_pay:<ato>` ou `pol_strike:<ato>:<n>`). */
function actOfKey(dedupeKey: string): { actId: string; n: number } {
  const parts = dedupeKey.split(':');
  return { actId: parts[1] ?? '', n: Number(parts[2] ?? 0) };
}

/** O pagamento do contrato do atentado, depois do COMMIT da avaliação (o mandante; DIR-T19, DIR-T20). */
export async function runDirContractPay(worker: WorkerLike, job: JobRow, deps: PoliticsJobDeps): Promise<JobResult> {
  return guarded(worker, job, () =>
    withTransaction(deps.pool, async (client) => {
      await client.query(DIR_WORLD_LOCK);
      const { actId } = actOfKey(job.dedupe_key);
      const r = await payContract(client, { actId, at: deps.clock.now(), cfg: deps.politics.cfg, agr: deps.politics.agr });
      await worker.finish(client, job.id, 'done');
      deps.log.info({ act_id: actId, result: r }, 'diretor: pagamento do contrato');
      return 'done' as const;
    }),
  );
}

/** Uma tentativa do executor (DIR-T21): janela, escolta e as duas pernas a pé; ou o fechamento do contrato. */
export async function runPolStrike(worker: WorkerLike, job: JobRow, deps: PoliticsJobDeps): Promise<JobResult> {
  return guarded(worker, job, () =>
    withTransaction(deps.pool, async (client) => {
      await client.query(DIR_WORLD_LOCK);
      const at = deps.clock.now();
      const { actId, n } = actOfKey(job.dedupe_key);
      // Uma tentativa por dia virtual: a seguinte nasce com a hora virtual dela e espera chegar. Com a
      // chave do atentado desligada não espera: aborta já com `disabled` (revisão delta do #136, R1).
      const off = attackSwitchOff(deps.politics.cfg, deps.politics.agr);
      if (!off && at.getTime() < new Date(job.virtual_time).getTime() && worker.defer) {
        await worker.defer(client, job.id, 60);
        return 'done' as const;
      }
      const contact = await governorContact(client);
      const r = await runStrike(client, {
        cfg: deps.politics.cfg,
        agr: deps.politics.agr,
        tasks: deps.politics.tasks,
        actId,
        n,
        contact,
        at,
        now: realNowOf(deps),
      });
      // A outbox por último: o INSERT segura a advisory da ordem até o COMMIT.
      if (r.result === 'blocked' && r.warning) await enqueueCommand(client, r.warning);
      await worker.finish(client, job.id, 'done');
      const extra =
        r.result === 'blocked'
          ? { reason: r.reason, aborted: r.aborted, warning: r.warning !== null }
          : r.result === 'dispatched'
            ? { task_ids: r.taskIds }
            : r.result === 'disabled' || r.result === 'expired'
              ? { cancelled: r.cancelled }
              : {};
      deps.log.info({ act_id: actId, n, result: r.result, ...extra }, 'diretor: tentativa do executor');
      return 'done' as const;
    }),
  );
}
