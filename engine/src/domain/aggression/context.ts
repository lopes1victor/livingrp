// Leitura do contexto físico e dos estados protegidos da agressão (ADR 0013 §4.2, §4.3, §4.5).
// Só leituras (nenhuma trava, nenhuma escrita). A aproximação do §4.3 vale: quem está a poucos
// metros, num lugar aberto, costuma ser visto; a linha de visão fica para a percepção da justiça.
import type { PoolClient } from '../../db.js';
import { LATEST_PLAYER_POSITIONS_SQL } from '../routine/guards.js';
import { distanceM, type Xyz } from '../routine/plan.js';
import { publicRoleOf } from '../relations/SocialActRules.js';
import type { AggressionConfig } from './config.js';

type Q = Pick<PoolClient, 'query'>;

/** Estados do `npc.entity.state` que ainda deixam uma entidade no mundo. */
const GONE_STATES = new Set(['dematerialized', 'left_relevance']);

export interface EntityPos {
  state: string;
  coords: Xyz | null;
}

const coordsOf = (x: unknown, y: unknown, z: unknown): Xyz | null =>
  typeof x === 'number' && typeof y === 'number' && typeof z === 'number' ? { x, y, z } : null;

/** Último `npc.entity.state` do cidadão (índice da 0009). */
export async function lastNpcState(client: Q, citizenId: string): Promise<EntityPos | null> {
  const { rows } = await client.query<{ state: string; x: number | null; y: number | null; z: number | null }>(
    `SELECT e.payload ->> 'state' AS state, (e.payload -> 'coords' ->> 'x')::float8 AS x,
            (e.payload -> 'coords' ->> 'y')::float8 AS y, (e.payload -> 'coords' ->> 'z')::float8 AS z
       FROM world_events e
      WHERE e.type = 'npc.entity.state' AND e.payload ->> 'citizen_id' = $1::text
      ORDER BY e.payload ->> 'citizen_id', e.ingest_seq DESC LIMIT 1`,
    [citizenId],
  );
  const r = rows[0];
  return r ? { state: r.state, coords: coordsOf(r.x, r.y, r.z) } : null;
}

/** Última posição conhecida do jogador (índice da 0009). */
export async function lastPlayerPosition(client: Q, qboxCitizenid: string): Promise<Xyz | null> {
  const { rows } = await client.query<{ x: number | null; y: number | null; z: number | null }>(
    `SELECT (e.payload -> 'coords' ->> 'x')::float8 AS x, (e.payload -> 'coords' ->> 'y')::float8 AS y,
            (e.payload -> 'coords' ->> 'z')::float8 AS z
       FROM world_events e
      WHERE e.type = 'player.position' AND e.payload ->> 'citizenid' = $1
      ORDER BY e.payload ->> 'citizenid', e.ingest_seq DESC LIMIT 1`,
    [qboxCitizenid],
  );
  const r = rows[0];
  return r ? coordsOf(r.x, r.y, r.z) : null;
}

export interface TargetInfo {
  /** `player:<citizenid>` ou `citizen:<uuid>`. */
  ref: string;
  citizenId: string;
  qboxCitizenid: string | null;
  firstName: string;
}

/** Resolve o alvo de uma referência (no MVP só o jogador, `player:<citizenid>`). */
export async function resolveTarget(client: Q, ref: string): Promise<TargetInfo | null> {
  const [kind, id] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
  const { rows } = await client.query<{ id: string; qbox_citizenid: string | null; first_name: string; status: string }>(
    kind === 'player'
      ? `SELECT id, qbox_citizenid, first_name, status FROM citizens WHERE kind = 'player' AND qbox_citizenid = $1`
      : `SELECT id, qbox_citizenid, first_name, status FROM citizens WHERE id = $1::uuid`,
    [id],
  );
  const r = rows[0];
  if (!r || r.status !== 'alive') return null;
  return { ref, citizenId: r.id, qboxCitizenid: r.qbox_citizenid, firstName: r.first_name };
}

export interface NearResult {
  near: boolean;
  /** O NPC está materializado (último estado deixa a entidade no mundo)? */
  materialized: boolean;
  npc: Xyz | null;
  target: Xyz | null;
  distanceM: number | null;
}

/** NPC materializado e alvo a até `radiusM` pelas últimas posições conhecidas (§4.2). */
export async function nearness(client: Q, npcId: string, target: TargetInfo, radiusM: number): Promise<NearResult> {
  const npc = await lastNpcState(client, npcId);
  const materialized = !!npc && !GONE_STATES.has(npc.state) && npc.state !== 'ped_dead' && npc.coords !== null;
  const targetPos = target.qboxCitizenid ? await lastPlayerPosition(client, target.qboxCitizenid) : null;
  if (!materialized || !npc?.coords || !targetPos) return { near: false, materialized, npc: npc?.coords ?? null, target: targetPos, distanceM: null };
  const d = distanceM(npc.coords, targetPos);
  return { near: d <= radiusM, materialized, npc: npc.coords, target: targetPos, distanceM: d };
}

export interface MovementTask {
  id: string;
  type: string;
  status: string;
  physical: string;
  onFoot: boolean;
  /** A tarefa envolve o jogador (PICKUP_PLAYER, ou o solicitante é jogador). */
  involvesPlayer: boolean;
}

/** Tarefas de deslocamento ativas do NPC (accepted a in_progress). */
export async function activeMovementTasks(client: Q, npcId: string): Promise<MovementTask[]> {
  const { rows } = await client.query<{ id: string; type: string; status: string; params: Record<string, unknown>; requester_kind: string | null }>(
    `SELECT t.id, t.type, t.status, t.params, r.kind AS requester_kind
       FROM tasks t LEFT JOIN citizens r ON r.id = t.requester_citizen_id
      WHERE t.assignee_citizen_id = $1 AND t.is_movement AND t.status IN ('accepted', 'en_route', 'arrived', 'in_progress')
      ORDER BY t.created_at, t.id`,
    [npcId],
  );
  return rows.map((t) => ({
    id: t.id,
    type: t.type,
    status: t.status,
    physical: typeof t.params.physical === 'string' ? t.params.physical : 'none',
    onFoot: t.params.on_foot === true,
    // A aproximação do executor contratado (DRIVE_TO com `dir_strike`, ADR 0015 §6.3) tem o governador
    // de solicitante só pelo escopo da ponte: não é serviço ao jogador e a cena pode encerrá-la.
    involvesPlayer: (t.type === 'PICKUP_PLAYER' || t.requester_kind === 'player') && t.params.dir_strike === undefined,
  }));
}

export type ProtectedReason =
  | 'target_down'
  | 'target_recovering'
  | 'target_login_grace'
  | 'npc_in_vehicle'
  | 'npc_task_with_player';

export interface ProtectedResult {
  reason: ProtectedReason | null;
  /** Tarefas de deslocamento ativas que o `CONFRONT` precisa encerrar (sem o jogador, a pé). */
  interruptible: MovementTask[];
}

/**
 * Estados protegidos (§4.5): o jogador num episódio de queda, no hospital ou em carência (login,
 * respawn); o NPC dentro de um veículo ou numa tarefa de deslocamento com o jogador. Custódia
 * (jogador ou NPC) espera a custódia do ADR 0009: não existe estado de custódia no `main` ainda.
 * Hora real pelo relógio injetado em `cfg.realNowMs`.
 */
export async function protectedState(client: Q, cfg: AggressionConfig, npcId: string, target: TargetInfo): Promise<ProtectedResult> {
  const cid = target.qboxCitizenid;
  if (cid) {
    const reason = await targetProtectedState(client, cfg, cid);
    if (reason) return { reason, interruptible: [] };
  }
  const tasks = await activeMovementTasks(client, npcId);
  if (tasks.some((t) => t.involvesPlayer)) return { reason: 'npc_task_with_player', interruptible: [] };
  const last = await lastNpcState(client, npcId);
  const physical = (t: MovementTask) => t.physical === 'materialize_sent' || t.physical === 'materialized';
  if (last?.state === 'player_entered_vehicle' || tasks.some((t) => !t.onFoot && physical(t))) {
    return { reason: 'npc_in_vehicle', interruptible: [] };
  }
  return { reason: null, interruptible: tasks };
}

/**
 * A parte do alvo nos estados protegidos (§4.5): o jogador num episódio de queda, no hospital ou em
 * carência (login, respawn). Também é a pré-condição do atentado do diretor (ADR 0015 §6.3 item 2).
 */
export async function targetProtectedState(
  client: Q,
  cfg: Pick<AggressionConfig, 'graceMin' | 'realNowMs'>,
  qboxCitizenid: string,
): Promise<'target_down' | 'target_recovering' | 'target_login_grace' | null> {
  const graceMs = cfg.graceMin * 60_000;
  const realNow = new Date(cfg.realNowMs());
  const ep = await client.query<{ open: boolean }>(
    `SELECT (ended_at IS NULL) AS open FROM player_down_episodes
      WHERE citizenid = $1 AND (ended_at IS NULL OR ended_at >= $2::timestamptz - make_interval(secs => $3::float8 / 1000))
      ORDER BY (ended_at IS NULL) DESC, ended_at DESC LIMIT 1`,
    [qboxCitizenid, realNow, graceMs],
  );
  if (ep.rows[0]) return ep.rows[0].open ? 'target_down' : 'target_recovering';
  const login = await client.query(
    `SELECT 1 FROM world_events
      WHERE type = 'player.loaded' AND payload ->> 'citizenid' = $1
        AND received_at >= $2::timestamptz - make_interval(secs => $3::float8 / 1000) LIMIT 1`,
    [qboxCitizenid, realNow, graceMs],
  );
  return (login.rowCount ?? 0) > 0 ? 'target_login_grace' : null;
}

export interface WorldContext {
  witnesses: number;
  police: 0 | 1;
  authority: 0 | 1;
  custody: 0 | 1;
}

/**
 * Contexto pela proximidade (§4.3). Testemunhas: outros cidadãos NPC materializados a até
 * `witnessRadiusM` do NPC (teto de 3, aplicado na regra). Polícia: policial cidadão materializado a
 * até `policeRadiusM`, ou delegacia (`places.kind = 'police_station'`) a essa distância (as viaturas
 * paradas do ADR 0012 não contam). Autoridade: o alvo exerce cargo público e o NPC tem memória
 * `public:` ou `witnessed` do cargo (predicado `public_office`). Custódia: sem a custódia do ADR 0009
 * no `main`, sempre 0 (nova versão de agr_rules_versions quando entrar).
 */
export async function worldContext(
  client: Q,
  cfg: AggressionConfig,
  npcId: string,
  npcPos: Xyz,
  target: TargetInfo,
  presenceTimeoutMs: number,
): Promise<WorldContext> {
  const { rows } = await client.query<{ id: string; state: string; x: number | null; y: number | null; z: number | null }>(
    `SELECT DISTINCT ON (e.payload ->> 'citizen_id') e.payload ->> 'citizen_id' AS id, e.payload ->> 'state' AS state,
            (e.payload -> 'coords' ->> 'x')::float8 AS x, (e.payload -> 'coords' ->> 'y')::float8 AS y,
            (e.payload -> 'coords' ->> 'z')::float8 AS z
       FROM world_events e
      WHERE e.type = 'npc.entity.state' AND e.received_at >= now() - make_interval(secs => $2::float8 / 1000)
        AND e.payload ->> 'citizen_id' <> $1::text
      ORDER BY e.payload ->> 'citizen_id', e.ingest_seq DESC`,
    [npcId, presenceTimeoutMs],
  );
  const nearby = rows.flatMap((r) => {
    const c = coordsOf(r.x, r.y, r.z);
    if (!c || GONE_STATES.has(r.state) || r.state === 'ped_dead') return [];
    const d = distanceM(c, npcPos);
    return d <= Math.max(cfg.witnessRadiusM, cfg.policeRadiusM) ? [{ id: r.id, d }] : [];
  });
  let police: 0 | 1 = 0;
  if (nearby.length > 0) {
    const occ = await client.query<{ citizen_id: string; title: string }>(
      `SELECT citizen_id, title FROM occupations WHERE citizen_id = ANY($1::uuid[]) AND valid_to IS NULL`,
      [nearby.map((n) => n.id)],
    );
    const titles = new Map<string, string[]>();
    for (const o of occ.rows) titles.set(o.citizen_id, [...(titles.get(o.citizen_id) ?? []), o.title]);
    for (const n of nearby) {
      if (n.d <= cfg.policeRadiusM && publicRoleOf(titles.get(n.id) ?? []) === 'police') police = 1;
    }
  }
  if (police === 0) {
    const st = await client.query(
      `SELECT 1 FROM places
        WHERE kind = 'police_station' AND sqrt(power(x - $1::float8, 2) + power(y - $2::float8, 2) + power(z - $3::float8, 2)) <= $4::float8
        LIMIT 1`,
      [npcPos.x, npcPos.y, npcPos.z, cfg.policeRadiusM],
    );
    if ((st.rowCount ?? 0) > 0) police = 1;
  }
  const witnesses = nearby.filter((n) => n.d <= cfg.witnessRadiusM).length;
  const authority = await knowsAuthority(client, npcId, target);
  return { witnesses, police, authority, custody: 0 };
}

async function knowsAuthority(client: Q, npcId: string, target: TargetInfo): Promise<0 | 1> {
  const occ = await client.query<{ title: string }>(`SELECT title FROM occupations WHERE citizen_id = $1 AND valid_to IS NULL`, [target.citizenId]);
  if (publicRoleOf(occ.rows.map((o) => o.title)) === null) return 0;
  const mem = await client.query(
    `SELECT 1 FROM memories
      WHERE citizen_id = $1 AND subject_ref = $2 AND NOT archived
        AND (source LIKE 'public:%' OR (source LIKE 'witnessed%' AND predicate = 'public_office')) LIMIT 1`,
    [npcId, `citizen:${target.citizenId}`],
  );
  return (mem.rowCount ?? 0) > 0 ? 1 : 0;
}

/** Jogadores com posição recente a até `radiusM` do ponto (qbox citizenid), para o gatilho `encounter`. */
export async function playersNear(client: Q, at: Xyz, radiusM: number, maxAgeMs: number): Promise<string[]> {
  const { rows } = await client.query<{ cid: string }>(
    `SELECT pp.cid FROM (${LATEST_PLAYER_POSITIONS_SQL}) pp
      WHERE pp.received_at >= now() - make_interval(secs => $4::float8 / 1000)
        AND sqrt(power(pp.x - $1::float8, 2) + power(pp.y - $2::float8, 2) + power(coalesce(pp.z, 0) - $3::float8, 2)) <= $5::float8
      ORDER BY pp.cid`,
    [at.x, at.y, at.z, maxAgeMs, radiusM],
  );
  return rows.map((r) => r.cid);
}
