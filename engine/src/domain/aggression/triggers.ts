// Gatilhos da agressão (ADR 0013 §4.2). Cada gatilho grava uma linha em `aggression_triggers` e
// tenta inserir o job `agr_eval` do NPC com `dedupe_key = 'agr_eval:<citizen_id>:<event_id>'`.
// Pelo índice `activity_jobs_one_pending_per_kind`, só existe um `agr_eval` pendente por NPC: um
// segundo gatilho com um job já pendente junta-se a ele (o INSERT não grava nada), e o job, ao
// rodar, usa o gatilho de maior P. Desligado (`LW_AGR_ENABLED=false`), nada enfileira.
import type { PoolClient } from '../../db.js';
import type { ProvocationHook } from '../relations/SocialActRules.js';
import { AGR_FORMULA, type AggressionConfig } from './config.js';
import { nearness, resolveTarget } from './context.js';

type Q = Pick<PoolClient, 'query'>;

/** `contract`: o executor contratado pelo diretor político chega perto do governador (ADR 0015 §6.3). */
export type TriggerKind = 'provocation' | 'encounter' | 'scene_step' | 'contract';

export interface TriggerInput {
  npcId: string;
  /** `player:<citizenid>`. */
  targetRef: string;
  kind: TriggerKind;
  /** Evento de origem (`msg:<id>` na provocação, o `npc.entity.state` no encontro, `agr:<cena>:<n>`). */
  eventId: string;
  /** Peso da provocação P em pontos (§4.2). */
  p: number;
  virtualTime: Date;
  /** Causa do job, `<tipo>:<id>`. */
  causedBy: string;
}

export interface TriggerResult {
  registered: boolean;
  /** Por que não registrou. */
  reason?: 'disabled' | 'not_individual' | 'unknown_target' | 'not_near' | 'duplicate';
  /** O gatilho se juntou a um job `agr_eval` já pendente. */
  merged?: boolean;
}

/** P do ato social confirmado: insulto 5 × intensidade, ameaça 8 × intensidade (§4.2). */
export function provocationP(act: 'insult' | 'threat', intensityApplied: number): number {
  return (act === 'insult' ? AGR_FORMULA.provocationInsult : AGR_FORMULA.provocationThreat) * intensityApplied;
}

/** P do gatilho `scene_step`: 30 se o jogador bateu no NPC dentro da cena, senão 0. */
export function sceneStepP(hitsTakenByTarget: number): number {
  return hitsTakenByTarget > 0 ? AGR_FORMULA.sceneStepHit : 0;
}

/**
 * Registra o gatilho e enfileira o `agr_eval`. A regra só roda com o NPC materializado e a pé e o
 * alvo a até `LW_AGR_TRIGGER_RADIUS_M` pela última posição conhecida (no gatilho `scene_step`, que
 * vem de uma cena em curso, a distância fica para a avaliação). O job refaz as conferências.
 */
export async function registerTrigger(client: Q, cfg: AggressionConfig, t: TriggerInput): Promise<TriggerResult> {
  if (!cfg.enabled) return { registered: false, reason: 'disabled' };
  const active = await client.query(
    `SELECT 1 FROM citizen_activity a JOIN citizens c ON c.id = a.citizen_id
      WHERE a.citizen_id = $1 AND c.kind = 'npc' AND c.status = 'alive'`,
    [t.npcId],
  );
  if ((active.rowCount ?? 0) === 0) return { registered: false, reason: 'not_individual' };
  const target = await resolveTarget(client, t.targetRef);
  if (!target) return { registered: false, reason: 'unknown_target' };
  if (t.kind !== 'scene_step') {
    const n = await nearness(client, t.npcId, target, cfg.triggerRadiusM);
    if (!n.near) return { registered: false, reason: 'not_near' };
  }
  const ins = await client.query(
    `INSERT INTO aggression_triggers (npc_citizen_id, target_ref, kind, event_id, p_milli, virtual_time, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (npc_citizen_id, event_id) DO NOTHING`,
    [t.npcId, t.targetRef, t.kind, t.eventId, Math.round(t.p * 1000), t.virtualTime, t.causedBy],
  );
  if ((ins.rowCount ?? 0) === 0) return { registered: false, reason: 'duplicate' };
  const job = await client.query(
    `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
     VALUES ($1, $2, 'agr_eval', $3, $4) ON CONFLICT DO NOTHING`,
    [`agr_eval:${t.npcId}:${t.eventId}`, t.npcId, t.virtualTime, t.causedBy],
  );
  return { registered: true, merged: (job.rowCount ?? 0) === 0 };
}

const BAND = { furiousAnger: 50, bitterGrudge: 60 } as const;

/**
 * Gatilho `encounter` (§4.2): o NPC materializa (ou chega perto) com `anger` furioso ou `grudge`
 * amargo sobre um jogador a até o raio. No máximo uma verificação por `LW_AGR_ENCOUNTER_CHECK_S`
 * (tempo real) por par: a janela vem do `bucket` da chave. P = 0. `readAxes` devolve os eixos do
 * NPC sobre o jogador (em pontos); quem chama passa `readPair` esfriado até a hora do evento.
 */
export async function maybeEncounter(
  client: Q,
  cfg: AggressionConfig,
  input: {
    npcId: string;
    /** Jogadores com posição conhecida (qbox citizenid). */
    playerCitizenids: readonly string[];
    eventId: string;
    virtualTime: Date;
    causedBy: string;
    axes: (playerCitizenId: string) => Promise<{ anger: number; grudge: number }>;
  },
): Promise<TriggerResult[]> {
  if (!cfg.enabled) return [{ registered: false, reason: 'disabled' }];
  const out: TriggerResult[] = [];
  // Janela em tempo VIRTUAL: o id não carrega relógio real e o scene_id sai determinista do gatilho.
  const bucket = Math.floor(input.virtualTime.getTime() / (cfg.encounterCheckS * 1000));
  for (const cid of input.playerCitizenids) {
    const target = await resolveTarget(client, `player:${cid}`);
    if (!target) continue;
    const a = await input.axes(target.citizenId);
    if (a.anger < BAND.furiousAnger && a.grudge < BAND.bitterGrudge) continue;
    out.push(
      await registerTrigger(client, cfg, {
        npcId: input.npcId,
        targetRef: `player:${cid}`,
        kind: 'encounter',
        // Chave por (NPC, jogador, janela virtual); o NPC no id mantém o scene_id único por NPC: no máximo um gatilho de encontro por par e janela,
        // quaisquer que sejam os eventos de origem.
        eventId: `enc:${input.npcId}:${cid}:${bucket}`,
        p: 0,
        virtualTime: input.virtualTime,
        causedBy: input.causedBy,
      }),
    );
  }
  return out;
}

/**
 * Gatilho `scene_step` (§4.2): o resultado de um degrau em curso. P = 30 se o resultado traz golpe
 * do jogador no NPC, senão 0. O evento de origem é o resultado do `npc.confront` (AGR-03 chama).
 */
export async function registerSceneStep(
  client: Q,
  cfg: AggressionConfig,
  s: { npcId: string; targetRef: string; sceneId: string; resultEventId: string; hitsTaken: number; virtualTime: Date },
): Promise<TriggerResult> {
  return registerTrigger(client, cfg, {
    npcId: s.npcId,
    targetRef: s.targetRef,
    kind: 'scene_step',
    eventId: s.resultEventId,
    p: sceneStepP(s.hitsTaken),
    virtualTime: s.virtualTime,
    causedBy: `agr:${s.sceneId}`,
  });
}

/**
 * Roda `fn` dentro de um SAVEPOINT: um gatilho que falha nunca derruba a transação do turno nem a
 * do evento que o chamou (a agressão é secundária a elas). Devolve null se falhou.
 */
export async function guarded<T>(client: Q, log: { warn: (o: object, m: string) => void }, fn: () => Promise<T>): Promise<T | null> {
  await client.query('SAVEPOINT agr_trigger');
  try {
    const r = await fn();
    await client.query('RELEASE SAVEPOINT agr_trigger');
    return r;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT agr_trigger');
    log.warn({ err, alert: 'agr_trigger_failed' }, 'agressão: gatilho falhou; ignorado');
    return null;
  }
}

/**
 * Gancho de provocação para o `SocialActRules`: insulto ou ameaça confirmados do jogador ao NPC
 * viram o gatilho `provocation` (P = 5 ou 8 × intensidade). Desligada, a função devolve `undefined`
 * e o turno nem o chama. Falha nunca derruba o turno (SAVEPOINT).
 */
export function provocationHook(cfg: AggressionConfig, log: { warn: (o: object, m: string) => void }): ProvocationHook | undefined {
  if (!cfg.enabled) return undefined;
  return async (client, e) => {
    if (!e.speakerQboxId) return;
    await guarded(client, log, () =>
      registerTrigger(client, cfg, {
        npcId: e.npcId,
        targetRef: `player:${e.speakerQboxId}`,
        kind: 'provocation',
        // Insulto e ameaça da mesma mensagem não colidem: o job usa o de maior P (§4.2).
        eventId: `${e.eventId}:${e.act}`,
        p: provocationP(e.act, e.intensity),
        virtualTime: e.at,
        causedBy: e.eventId,
      }),
    );
  };
}
