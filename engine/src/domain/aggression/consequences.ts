// Consequências da agressão, fatia AGR-04 (ADR 0013 §5, §6): episódio de queda do jogador,
// fechamento da cena com incidente e percepções, notícia do hospital, efeitos no par e carma do
// §5.4, `player.hospitalized`, denúncia do jogador, ganchos da justiça (prisão e condenação) e a
// indenização pelo domicílio do agressor. Tudo por regra; nada aqui chama IA.
//
// Ordem de travas (§10, ADR 0008 §5.3): advisory `agr:world` → cidadãos (NPC da cena, alvo e
// testemunhas, num passo só, por id) → cena → caso da justiça. A indenização: cidadão → domicílio →
// contas.
import type { PoolClient } from '../../db.js';
import { enqueueCommand, type EnqueueInput } from '../../commands/outbox.js';
import {
  DEFAULT_JUSTICE_RULES,
  recordIncident,
  recordPerception,
  reportByPlayer,
  reportPerception,
  type Crime,
  type JusticeHooks,
  type JusticeRules,
  type PlayerReportResult,
  type ReportResult,
} from '../justice/index.js';
import { ensureOwnerAccount, linkMoneyRequestCommand, requestPlayerMoney } from '../ledger/index.js';
import { stableUuid } from '../population/random.js';
import { publicRoleOf } from '../relations/SocialActRules.js';
import type { RelConfig } from '../relations/config.js';
import { eventDelta, ZERO } from '../relations/math.js';
import { currentTemperament, writeEntry, writeKarma } from '../relations/repository.js';
import type { AggressionConfig } from './config.js';

type Q = Pick<PoolClient, 'query'>;

/**
 * Efeitos do §5.4 e do §6, fora de `AGR_FORMULA` (não mudam a escada nem o replay da avaliação).
 * Carma em pontos de `karma_entries`; efeitos no par em pontos, antes dos multiplicadores.
 */
export const AGR_CONSEQUENCES = {
  /** Segundos reais sem queda do alvo, depois do resultado do `npc.confront`, para fechar (§5.1). */
  quietS: 10,
  karmaByStep: { 1: -3, 2: -4, 3: -8, 4: -15, 5: -20 } as Record<number, number>,
  karmaAttemptedHomicide: -25,
  received: { anger: 25, trust: -15, affection: -15 },
  witnessedAggressor: { trust: -10, affection: -8 },
  witnessedVictim: { affection: 3 },
  /** `arrested_after_report`: grudge + 10 × (0,5 + t_grudge). */
  reportGrudge: 10,
  /** Confiança da percepção física de uma testemunha (`npc.perceived`, linha de visão). */
  witnessConfidence: 80,
  /** Confiança da notícia do hospital (sem identificação). */
  hospitalConfidence: 70,
} as const;

/** Causa dos efeitos da cena. */
export const agrCause = (sceneId: string) => `agr:${sceneId}`;

// ---------------------------------------------------------------------------------------------
// Gravidade (regra pura, §5.1)
// ---------------------------------------------------------------------------------------------

export interface GravityInput {
  maxStep: number;
  unrestrained: boolean;
  hitsDealt: number;
  hitsTaken: number;
  firstHitBy: 'npc' | 'target' | null;
  /** Houve queda do alvo atribuída à cena (episódio com `scene_id`). */
  fall: boolean;
}

export interface Gravity {
  crime: Extract<Crime, 'assault' | 'attempted_homicide'>;
  serious: boolean;
  /** Quem é o autor: o NPC, ou o alvo que bateu primeiro (o NPC fica com `legitimate_defense`). */
  author: 'npc' | 'target';
}

/**
 * Crime da cena pela conduta, nunca pelo cronômetro do Qbox. Null sem contato: nenhum golpe relatado
 * pela ponte (de um lado ou do outro) e nenhuma queda atribuída. O jogador que bateu primeiro é o
 * autor de um `assault` simples; o NPC que só reagiu não responde por crime.
 */
export function sceneGravity(g: GravityInput): Gravity | null {
  if (g.hitsDealt <= 0 && g.hitsTaken <= 0 && !g.fall) return null;
  if (g.firstHitBy === 'target') return { crime: 'assault', serious: false, author: 'target' };
  const lethal = g.unrestrained || g.maxStep >= 4;
  if (g.fall && lethal) return { crime: 'attempted_homicide', serious: true, author: 'npc' };
  if (g.fall || lethal) return { crime: 'assault', serious: true, author: 'npc' };
  return { crime: 'assault', serious: false, author: 'npc' };
}

/** Carma do autor pela conduta (§5.4): o degrau, ou a tentativa de homicídio no lugar dele. */
export function authorKarma(maxStep: number, crime: Gravity['crime'] | null): { kind: string; weight: number } {
  if (crime === 'attempted_homicide') return { kind: 'attempted_homicide', weight: AGR_CONSEQUENCES.karmaAttemptedHomicide };
  const step = Math.max(1, Math.min(5, maxStep));
  return { kind: `aggression_d${step}`, weight: AGR_CONSEQUENCES.karmaByStep[step]! };
}

// ---------------------------------------------------------------------------------------------
// Episódio de queda (§5.1, §6.1)
// ---------------------------------------------------------------------------------------------

export type HealthState = 'last_stand' | 'dead' | 'respawned' | 'alive';

export interface EpisodeRow {
  id: string;
  citizenid: string;
  started_at: Date;
  ended_at: Date | null;
  started_virtual: Date | null;
  ended_virtual: Date | null;
  last_state: HealthState;
  last_seq: number;
  scene_id: string | null;
  attacker_citizen_id: string | null;
  x: number | null;
  y: number | null;
  z: number | null;
  fee_source: string | null;
}

const EPISODE_COLS = `id, citizenid, started_at, ended_at, started_virtual, ended_virtual, last_state, last_seq::float8 AS last_seq, scene_id,
  attacker_citizen_id, x, y, z, fee_source`;

/** O episódio atribuído à cena (o mais recente), sem trava. */
export async function sceneEpisode(client: Q, sceneId: string): Promise<EpisodeRow | null> {
  const { rows } = await client.query<EpisodeRow>(`SELECT ${EPISODE_COLS} FROM player_down_episodes WHERE scene_id = $1 ORDER BY started_at DESC LIMIT 1`, [sceneId]);
  return rows[0] ?? null;
}

export interface HealthStateInput {
  /** `citizenid` do Qbox (o jogador). */
  citizenid: string;
  state: HealthState;
  /** Número da transição na ponte (`health:<citizenid>:<seq>`): dedupe e ordem. */
  seq: number;
  /** NPC que a ponte atribuiu ao `last_stand` (ou ao `dead` sem `last_stand` antes); null sem ele. */
  attackerCitizenId?: string | null;
  coords?: { x: number; y: number; z: number } | null;
  /** Hora virtual da transição. */
  at: Date;
  /** Hora REAL da transição, pelo relógio injetado (`cfg.realNowMs`); nunca `new Date()` aqui. */
  realAt: Date;
  /** Só no `respawned`: quem cobrou a conta do hospital (§6.4). */
  feeSource?: 'qbx_ambulancejob';
  causedBy: string;
}

export interface HealthStateResult {
  action: 'duplicate' | 'opened' | 'updated' | 'ended' | 'ignored';
  episodeId: string | null;
  sceneId: string | null;
}

/**
 * Aplica um `player.health_state` (a AGR-03 chama, na transação do evento da ponte). O episódio vai
 * do primeiro `last_stand` (ou `dead` direto) até o `respawned` ou `alive`. A atribuição só nasce na
 * abertura, e só se o NPC indicado pela ponte tem cena ativa ou em fechamento contra este jogador;
 * o `dead` e o `respawned` herdam. No fim de um episódio atribuído: `player.hospitalized` (só no
 * `respawned`) e o fechamento da cena acorda. Transição repetida ou fora de ordem (`seq` ≤ o último
 * aplicado) não muda nada.
 */
export async function recordHealthState(client: PoolClient, input: HealthStateInput): Promise<HealthStateResult> {
  const realAt = input.realAt;
  // O seq da ponte tem base no relógio em ms (contrato, capacidade confront): passa do int de 32 bits.
  const last = await client.query<{ s: string | null }>(`SELECT max(last_seq)::text AS s FROM player_down_episodes WHERE citizenid = $1`, [input.citizenid]);
  const lastSeq = last.rows[0]?.s;
  if (lastSeq !== null && lastSeq !== undefined && input.seq <= Number(lastSeq)) return { action: 'duplicate', episodeId: null, sceneId: null };
  const open = (
    await client.query<EpisodeRow>(`SELECT ${EPISODE_COLS} FROM player_down_episodes WHERE citizenid = $1 AND ended_at IS NULL FOR UPDATE`, [input.citizenid])
  ).rows[0];

  if (!open) {
    if (input.state === 'respawned' || input.state === 'alive') return { action: 'ignored', episodeId: null, sceneId: null };
    const attribution = input.attackerCitizenId ? await attributableScene(client, input.attackerCitizenId, input.citizenid) : null;
    const id = stableUuid(`agr:down:${input.citizenid}:${input.seq}`);
    const c = input.coords ?? null;
    await client.query(
      `INSERT INTO player_down_episodes (id, citizenid, started_at, started_virtual, last_state, last_seq, scene_id, attacker_citizen_id, x, y, z, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (id) DO NOTHING`,
      [id, input.citizenid, realAt, input.at, input.state, input.seq, attribution, attribution ? input.attackerCitizenId : null, c?.x ?? null, c?.y ?? null, c?.z ?? null, input.causedBy],
    );
    return { action: 'opened', episodeId: id, sceneId: attribution };
  }

  if (input.state === 'last_stand' || input.state === 'dead') {
    // Herança (§5.1): o `dead` sem atacante (fim do tempo do last stand) não apaga a atribuição.
    await client.query(`UPDATE player_down_episodes SET last_state = $2, last_seq = $3 WHERE id = $1`, [open.id, input.state, input.seq]);
    return { action: 'updated', episodeId: open.id, sceneId: open.scene_id };
  }

  const fee = input.state === 'respawned' ? (input.feeSource ?? null) : null;
  await client.query(
    `UPDATE player_down_episodes SET last_state = $2, last_seq = $3, ended_at = greatest($4::timestamptz, started_at), ended_virtual = $5, fee_source = $6
      WHERE id = $1`,
    [open.id, input.state, input.seq, realAt, input.at, fee],
  );
  if (open.scene_id) {
    const cause = agrCause(open.scene_id);
    if (input.state === 'respawned') {
      // O hospital (§6.2, §6.4): o fato, sem nenhum lançamento no ledger (a taxa é do Qbox).
      await client.query(
        `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
         VALUES ($1, 'player.hospitalized', $2::jsonb, now(), $3, $4) ON CONFLICT (id) DO NOTHING`,
        [
          stableUuid(`agr:hospitalized:${open.id}`),
          JSON.stringify({ citizenid: input.citizenid, episode_id: open.id, scene_id: open.scene_id, fee_source: fee }),
          input.at,
          cause,
        ],
      );
    }
    // O fechamento da cena esperava o fim do episódio: roda já.
    await client.query(`UPDATE activity_jobs SET not_before = now() WHERE citizen_id = $1 AND kind = 'agr_close' AND status = 'pending'`, [open.attacker_citizen_id]);
  }
  return { action: 'ended', episodeId: open.id, sceneId: open.scene_id };
}

/**
 * A cena ativa ou em fechamento do NPC contra este jogador, com contato físico possível (degrau ≥ 2:
 * empurrão ou briga). A ponte já conferiu o ped, o golpe do NPC, os 4 m e os 10 s; isto é a defesa em
 * profundidade (B1 da revisão do #133): a queda numa cena só de fala nunca vira agressão do NPC.
 */
async function attributableScene(client: Q, npcId: string, citizenid: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM aggression_scenes WHERE npc_citizen_id = $1 AND target_ref = $2 AND status IN ('active', 'closing') AND step >= 2
      ORDER BY started_virtual DESC LIMIT 1`,
    [npcId, `player:${citizenid}`],
  );
  return rows[0]?.id ?? null;
}

// ---------------------------------------------------------------------------------------------
// Testemunhas e observador do hospital
// ---------------------------------------------------------------------------------------------

export interface Witness {
  citizen_id: string;
  kind: 'npc' | 'player';
  /** Primeiro instante virtual em que viu (o `npc.perceived` original). */
  at: Date;
}

/**
 * Quem viu a cena (`npc.perceived` `witnessed_act` da ponte, uma vez por observador e cena), fora o
 * agressor e o alvo, só cidadão vivo. O instante é o primeiro relato de cada um.
 */
export async function sceneWitnesses(client: Q, sceneId: string, exclude: readonly string[]): Promise<Witness[]> {
  const { rows } = await client.query<{ citizen_id: string; kind: 'npc' | 'player'; at: Date }>(
    `SELECT c.id AS citizen_id, c.kind, min(e.virtual_time) AS at
       FROM world_events e JOIN citizens c ON c.id::text = e.payload->>'observer_citizen_id'
      WHERE e.type = 'npc.perceived' AND e.payload->>'scene_id' = $1 AND e.payload->>'kind' = 'witnessed_act'
        AND c.status = 'alive' AND NOT (c.id = ANY($2::uuid[]))
      GROUP BY c.id, c.kind ORDER BY c.id`,
    [sceneId, exclude],
  );
  return rows;
}

/**
 * Os cidadãos que o fechamento da cena trava no passo 2 (por id, numa chamada só): o NPC, o alvo, as
 * testemunhas e, quando o episódio atribuído já terminou no `respawned`, o policial que recebe a
 * notícia do hospital (a memória dele pega KEY SHARE na linha). O worker chama antes de qualquer
 * outra trava de cidadão.
 */
export async function closeLockIds(client: Q, npcId: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string; target_ref: string }>(
    `SELECT id, target_ref FROM aggression_scenes WHERE npc_citizen_id = $1 AND status IN ('active', 'closing')`,
    [npcId],
  );
  const s = rows[0];
  if (!s) return [npcId];
  const ids = [npcId];
  const target = await targetCitizen(client, s.target_ref);
  if (target) ids.push(target);
  for (const w of await sceneWitnesses(client, s.id, ids)) ids.push(w.citizen_id);
  const hospital = await client.query(
    `SELECT 1 FROM player_down_episodes WHERE scene_id = $1 AND ended_at IS NOT NULL AND last_state = 'respawned' AND ended_virtual IS NOT NULL`,
    [s.id],
  );
  if ((hospital.rowCount ?? 0) > 0) {
    const observer = await hospitalObserver(client, target ? [npcId, target] : [npcId]);
    if (observer && !ids.includes(observer)) ids.push(observer);
  }
  return ids;
}

async function targetCitizen(client: Q, ref: string): Promise<string | null> {
  const i = ref.indexOf(':');
  const [kind, id] = [ref.slice(0, i), ref.slice(i + 1)];
  const { rows } = await client.query<{ id: string }>(
    kind === 'player' ? `SELECT id FROM citizens WHERE kind = 'player' AND qbox_citizenid = $1` : `SELECT id FROM citizens WHERE id = $1::uuid`,
    [id],
  );
  return rows[0]?.id ?? null;
}

/**
 * O policial que recebe a notícia do hospital (decisão da AGR-04, ADR 0013 §5.2): um cidadão vivo
 * com ocupação policial vigente, escolhido sem sorteio, o delegado primeiro, depois o de menor id.
 * Nunca o agressor nem a vítima (`exclude`). Null sem policial.
 */
export async function hospitalObserver(client: Q, exclude: readonly string[] = []): Promise<string | null> {
  const { rows } = await client.query<{ id: string; title: string }>(
    `SELECT c.id, o.title FROM occupations o JOIN citizens c ON c.id = o.citizen_id
      WHERE o.valid_to IS NULL AND c.status = 'alive' AND c.kind = 'npc' AND NOT (c.id = ANY($1::uuid[])) ORDER BY c.id`,
    [exclude],
  );
  const police = rows.filter((r) => publicRoleOf([r.title]) === 'police');
  const chief = police.find((r) => /^delegad[oa]/i.test(r.title.normalize('NFD').replace(/[̀-ͯ]/g, '').trim()));
  return (chief ?? police[0])?.id ?? null;
}

// ---------------------------------------------------------------------------------------------
// Fechamento da cena (chamado pelo agr_close)
// ---------------------------------------------------------------------------------------------

export interface CloseScene {
  id: string;
  npc_citizen_id: string;
  max_step: number;
  unrestrained: boolean;
  hits_dealt: number;
  hits_taken: number;
  first_hit_by: 'npc' | 'target' | null;
  started_virtual: Date;
  /** Causa da cena: `dir:<ato>` na cena encomendada pelo diretor político (ADR 0015 §6.3). */
  caused_by?: string;
}

export interface ConsequencesResult {
  incidentId: string | null;
  crime: Gravity['crime'] | null;
  witnesses: number;
  hospital: 'reported' | 'no_police' | 'none';
}

/**
 * As consequências da cena que fecha (§5.1 a §5.4): o incidente (um só, com a gravidade da conduta),
 * as percepções das testemunhas (policial que viu: flagrante pela regra do ADR 0009), a notícia do
 * hospital quando o episódio atribuído terminou no `respawned`, os efeitos no par e o carma do
 * autor. O chamador travou o NPC, o alvo e as testemunhas (closeLockIds) e a cena.
 */
export async function applySceneConsequences(
  client: PoolClient,
  input: {
    cfg: AggressionConfig;
    justice: JusticeRules;
    scene: CloseScene;
    target: { citizenId: string; qboxCitizenid: string | null };
    episode: EpisodeRow | null;
    witnesses: Witness[];
    now: Date;
  },
): Promise<ConsequencesResult> {
  const { scene, target, episode, now } = input;
  const rel = input.cfg.rel;
  const cause = agrCause(scene.id);
  const npc = scene.npc_citizen_id;
  const out: ConsequencesResult = { incidentId: null, crime: null, witnesses: 0, hospital: 'none' };
  const gravity = sceneGravity({
    maxStep: scene.max_step,
    unrestrained: scene.unrestrained,
    hitsDealt: scene.hits_dealt,
    hitsTaken: scene.hits_taken,
    firstHitBy: scene.first_hit_by,
    fall: episode !== null,
  });
  const author = gravity?.author === 'target' ? target.citizenId : npc;
  const victim = author === npc ? target.citizenId : npc;

  if (gravity) {
    const occurred = episode?.started_virtual ?? scene.started_virtual;
    const coords = await sceneCoords(client, episode, npc, target.qboxCitizenid);
    if (coords) {
      const inc = await recordIncident(client, {
        key: `agr:scene:${scene.id}:incident`,
        crime: gravity.crime,
        perpetrator_citizen_id: author,
        victim_citizen_id: victim,
        coords,
        at: occurred,
        caused_by: cause,
        details: {
          scene_id: scene.id,
          serious: gravity.serious,
          max_step: scene.max_step,
          fall: episode !== null,
          ...(gravity.author === 'target' ? { legitimate_defense: npc } : {}),
          // Atentado (ADR 0015 §6.3): o ato que mandou. Só rastro: a polícia NÃO lê este campo para
          // identificar o mandante (só a percepção chega a ele, como o hospital não identifica o autor).
          ...(scene.caused_by?.startsWith('dir:') ? { ordered_by_act: scene.caused_by.slice('dir:'.length) } : {}),
        },
      });
      out.incidentId = inc.id;
      out.crime = gravity.crime;
      await client.query(`UPDATE aggression_scenes SET incident_id = $2 WHERE id = $1 AND incident_id IS NULL`, [scene.id, inc.id]);

      // Testemunhas (§5.2): percepção com o instante original; o policial que viu dá flagrante.
      for (const w of input.witnesses) {
        const at = new Date(Math.max(w.at.getTime(), occurred.getTime()));
        await recordPerception(
          client,
          {
            key: `agr:scene:${scene.id}:witness:${w.citizen_id}`,
            incident_id: inc.id,
            observer_citizen_id: w.citizen_id,
            channel: 'witnessed',
            identified_citizen_id: author,
            confidence: AGR_CONSEQUENCES.witnessConfidence,
            at,
            caused_by: cause,
          },
          input.justice,
        );
        out.witnesses++;
      }

      // Hospital (§5.2): no `respawned` do episódio atribuído, sem identificar ninguém.
      if (episode && episode.ended_at && episode.last_state === 'respawned' && episode.ended_virtual) {
        const observer = await hospitalObserver(client, [npc, target.citizenId]);
        if (!observer) {
          await alertOnce(client, 'agr.hospital_no_police', cause, { scene_id: scene.id, incident_id: inc.id });
          out.hospital = 'no_police';
        } else {
          await recordPerception(
            client,
            {
              key: `agr:scene:${scene.id}:hospital`,
              incident_id: inc.id,
              observer_citizen_id: observer,
              channel: 'informant',
              source_institution: 'hospital',
              confidence: AGR_CONSEQUENCES.hospitalConfidence,
              at: new Date(Math.max(episode.ended_virtual.getTime(), occurred.getTime())),
              caused_by: cause,
            },
            input.justice,
          );
          out.hospital = 'reported';
        }
      }
    } else {
      // Contato sem lugar (nem queda, nem NPC, nem jogador com posição): não há incidente. O alerta
      // deixa a falta visível para a calibração (AGR-05).
      await alertOnce(client, 'agr.incident_no_coords', cause, { scene_id: scene.id });
    }
  }

  // Par (§5.4). O NPC que apanhou primeiro (o jogador é o autor): `aggression_received`.
  if (gravity?.author === 'target') {
    await writeEntry(client, rel, {
      subject: npc,
      object: target.citizenId,
      kind: 'aggression_received',
      source: 'task',
      idempotencyKey: `${cause}:received:${npc}:${target.citizenId}`,
      causedBy: cause,
      at: now,
      delta: (_cur, temp) => eventDelta(AGR_CONSEQUENCES.received, temp),
    });
  }
  for (const w of input.witnesses) {
    if (w.kind !== 'npc') continue; // o jogador não tem estado sobre ninguém (ADR 0010 §3.2)
    await writeEntry(client, rel, {
      subject: w.citizen_id,
      object: author,
      kind: 'aggression_witnessed',
      source: 'task',
      idempotencyKey: `${cause}:witnessed:${w.citizen_id}:${author}`,
      causedBy: cause,
      at: now,
      delta: (_cur, temp) => eventDelta(AGR_CONSEQUENCES.witnessedAggressor, temp),
    });
    await writeEntry(client, rel, {
      subject: w.citizen_id,
      object: victim,
      kind: 'aggression_witnessed',
      source: 'task',
      idempotencyKey: `${cause}:witnessed:${w.citizen_id}:${victim}`,
      causedBy: cause,
      at: now,
      delta: (_cur, temp) => eventDelta(AGR_CONSEQUENCES.witnessedVictim, temp),
    });
  }

  // Carma do autor (§5.4): o degrau da conduta, ou a tentativa de homicídio. A defesa legítima é 0.
  // Sem contato (sem golpe e sem queda atribuída), não há carma: fica só a memória e o efeito no par
  // (§5.1). Com o jogador como autor (bateu primeiro), o degrau é o `max_step` do NPC na cena.
  if (gravity) {
    const k = authorKarma(scene.max_step, gravity.crime);
    await writeKarma(client, rel, { actor: author, kind: k.kind, weight: k.weight, idempotencyKey: `${cause}:karma:${author}`, causedBy: cause, at: now });
  }
  return out;
}

/** Lugar da ocorrência: o da queda, senão a última posição do NPC na cena, senão a do jogador. */
async function sceneCoords(client: Q, episode: EpisodeRow | null, npcId: string, qbox: string | null): Promise<{ x: number; y: number; z: number } | null> {
  if (episode && episode.x !== null && episode.y !== null && episode.z !== null) return { x: episode.x, y: episode.y, z: episode.z };
  const npc = await client.query<{ c: { x: number; y: number; z: number } | null }>(
    `SELECT payload->'coords' AS c FROM world_events WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 ORDER BY ingest_seq DESC LIMIT 1`,
    [npcId],
  );
  const c = npc.rows[0]?.c;
  if (validCoords(c)) return { x: c.x, y: c.y, z: c.z };
  if (qbox) {
    const p = await client.query<{ c: { x: number; y: number; z: number } | null }>(
      `SELECT payload->'coords' AS c FROM world_events WHERE type = 'player.position' AND payload->>'citizenid' = $1 ORDER BY ingest_seq DESC LIMIT 1`,
      [qbox],
    );
    const pc = p.rows[0]?.c;
    if (validCoords(pc)) return { x: pc.x, y: pc.y, z: pc.z };
  }
  return null;
}

function validCoords(c: unknown): c is { x: number; y: number; z: number } {
  if (!c || typeof c !== 'object') return false;
  const v = c as Record<string, unknown>;
  return [v.x, v.y, v.z].every((n) => typeof n === 'number' && Number.isFinite(n));
}

async function alertOnce(client: Q, kind: string, causedBy: string, detail: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail)
     SELECT $1, 'warning', $2, $3::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM system_alerts WHERE kind = $1 AND caused_by = $2 AND acknowledged_at IS NULL)`,
    [kind, causedBy, JSON.stringify(detail)],
  );
}

// ---------------------------------------------------------------------------------------------
// Denúncia do jogador (§5.2)
// ---------------------------------------------------------------------------------------------

/**
 * O jogador liga para a polícia sobre a agressão (a ligação classificada chama). Dentro da janela de
 * flagrante, é a denúncia do ADR 0009 (`reportByPlayer`: o que vale é a posição gravada). Fora dela,
 * é uma percepção `told` do jogador, com o nomeado como identificado (se nomeou), levada à polícia:
 * caso aberto, nunca flagrante.
 */
export async function reportAssaultByPlayer(
  client: PoolClient,
  input: { key: string; incident_id: string; player_citizen_id: string; named_citizen_id?: string; at: Date; caused_by: string },
  rules: JusticeRules = DEFAULT_JUSTICE_RULES,
): Promise<{ mode: 'flagrante_window' | 'told'; perception_id: string; report: ReportResult; player?: PlayerReportResult }> {
  const inc = (await client.query<{ occurred_at_virtual: Date }>('SELECT occurred_at_virtual FROM incidents WHERE id = $1', [input.incident_id])).rows[0];
  if (!inc) throw new Error('agr: ocorrência inexistente');
  const elapsed = input.at.getTime() - new Date(inc.occurred_at_virtual).getTime();
  if (elapsed <= rules.flagranteWindowMin * 60_000) {
    const r = await reportByPlayer(
      client,
      {
        key: input.key,
        incident_id: input.incident_id,
        player_citizen_id: input.player_citizen_id,
        ...(input.named_citizen_id ? { identified_citizen_id: input.named_citizen_id } : {}),
        at: input.at,
        caused_by: input.caused_by,
      },
      rules,
    );
    return { mode: 'flagrante_window', perception_id: r.perception_id, report: r.report, player: r };
  }
  const p = await recordPerception(
    client,
    {
      key: input.key,
      incident_id: input.incident_id,
      observer_citizen_id: input.player_citizen_id,
      channel: 'told',
      ...(input.named_citizen_id ? { identified_citizen_id: input.named_citizen_id } : {}),
      confidence: rules.hearsayConfidence,
      at: input.at,
      caused_by: input.caused_by,
    },
    rules,
  );
  const report = await reportPerception(client, { perception_id: p.id, institution: 'police', at: input.at, caused_by: input.caused_by }, rules);
  return { mode: 'told', perception_id: p.id, report };
}

// ---------------------------------------------------------------------------------------------
// Ganchos da justiça: prisão (arrested_after_report) e condenação (job da indenização)
// ---------------------------------------------------------------------------------------------

/** A cena de agressão do caso, se o caso nasceu de uma (incidente da cena). */
async function sceneOfCase(client: Q, caseId: string): Promise<{ scene_id: string; incident_id: string; perpetrator: string; victim: string | null } | null> {
  const { rows } = await client.query<{ scene_id: string; incident_id: string; perpetrator: string; victim: string | null }>(
    `SELECT s.id AS scene_id, i.id AS incident_id, i.perpetrator_citizen_id AS perpetrator, i.victim_citizen_id AS victim
       FROM legal_cases lc JOIN incidents i ON i.id = lc.incident_id JOIN aggression_scenes s ON s.incident_id = i.id
      WHERE lc.id = $1`,
    [caseId],
  );
  return rows[0] ?? null;
}

/**
 * Ganchos da agressão na justiça (ADR 0013 §5.4, §6.4), ligados pelo runtime com a agressão ativa:
 * - prisão: o agressor preso grava `arrested_after_report` sobre cada um que o identificou numa
 *   percepção que virou evidência do caso (grudge +10 × (0,5 + t_grudge)); o preso já está travado;
 * - condenação: o job `agr_restitution:<caso>` do agressor, depois do COMMIT da sentença.
 */
export function aggressionJusticeHooks(rel: RelConfig): JusticeHooks {
  return {
    async onArrest(client, e) {
      const { rows } = await client.query<{ case_id: string | null }>(
        `SELECT coalesce(f.case_id, w.case_id) AS case_id FROM police_operations o
           LEFT JOIN flagrante_records f ON o.basis_kind = 'flagrante' AND f.id = o.basis_id
           LEFT JOIN warrants w ON o.basis_kind = 'warrant' AND w.id = o.basis_id
          WHERE o.id = $1`,
        [e.operation_id],
      );
      const caseId = rows[0]?.case_id;
      if (!caseId) return;
      const scene = await sceneOfCase(client, caseId);
      if (!scene || scene.perpetrator !== e.target_citizen_id) return;
      const reporters = (
        await client.query<{ id: string }>(
          `SELECT DISTINCT p.observer_citizen_id AS id FROM case_evidence ev JOIN perceptions p ON p.id = ev.perception_id
            WHERE ev.case_id = $1 AND p.identified_citizen_id = $2 AND p.observer_citizen_id <> $2 ORDER BY 1`,
          [caseId, e.target_citizen_id],
        )
      ).rows.map((r) => r.id);
      if (reporters.length === 0) return;
      const temp = await currentTemperament(client, e.target_citizen_id, rel.rules.temperamentVersion);
      const grudge = Math.round(AGR_CONSEQUENCES.reportGrudge * (0.5 + temp.grudge / 100) * 1000);
      for (const r of reporters) {
        await writeEntry(client, rel, {
          subject: e.target_citizen_id,
          object: r,
          kind: 'arrested_after_report',
          source: 'task',
          idempotencyKey: `${agrCause(scene.scene_id)}:arrested:${e.operation_id}:${r}`,
          causedBy: agrCause(scene.scene_id),
          at: e.at,
          delta: () => ({ ...ZERO, grudge }),
        });
      }
    },
    async onSentence(client, e) {
      if (!e.legal_case_id) return;
      const scene = await sceneOfCase(client, e.legal_case_id);
      if (!scene || scene.perpetrator !== e.citizen_id) return;
      await client.query(
        `INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
         VALUES ($1, $2, 'agr_restitution', $3, $4) ON CONFLICT DO NOTHING`,
        [`agr_restitution:${e.legal_case_id}`, e.citizen_id, e.at, `case:${e.legal_case_id}:restitution`],
      );
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Indenização (§6.4): job agr_restitution
// ---------------------------------------------------------------------------------------------

export interface RestitutionResult {
  case_id: string;
  amount_cents: number;
  request_id: string | null;
}

/**
 * Paga ao jogador a indenização de cada caso de agressão em que este cidadão foi condenado e que ainda
 * não tem o marcador `agr.restitution`. Sai da conta `household/checking` do domicílio dele:
 * `min(LW_AGR_RESTITUTION_CENTS, saldo disponível)` em reais inteiros, pelo `money.pay_player` (o pedido
 * reserva o valor; o lançamento só vem com a confirmação da ponte). Nenhum `issueFromWorld`. Sem saldo,
 * nada é pago e nenhuma dívida nasce. O worker travou o cidadão; aqui o domicílio, depois as contas.
 */
export async function runRestitution(
  client: PoolClient,
  input: { cfg: Pick<AggressionConfig, 'restitutionCents'>; citizenId: string; now: Date },
): Promise<RestitutionResult[]> {
  const { rows: cases } = await client.query<{ case_id: string; qbox: string }>(
    `SELECT DISTINCT lc.id AS case_id, v.qbox_citizenid AS qbox
       FROM custody k
       JOIN legal_cases lc ON lc.id = k.legal_case_id
       JOIN incidents i ON i.id = lc.incident_id
       JOIN aggression_scenes s ON s.incident_id = i.id
       JOIN citizens v ON v.id = i.victim_citizen_id AND v.kind = 'player' AND v.qbox_citizenid IS NOT NULL
      WHERE k.citizen_id = $1 AND i.perpetrator_citizen_id = $1 AND k.sentence_days IS NOT NULL
      ORDER BY lc.id`,
    [input.citizenId],
  );
  const out: RestitutionResult[] = [];
  for (const c of cases) {
    const marker = stableUuid(`agr:restitution:${c.case_id}`);
    if ((await client.query('SELECT 1 FROM world_events WHERE id = $1', [marker])).rowCount) continue;
    const key = `case:${c.case_id}:restitution`;
    const hh = (
      await client.query<{ id: string }>(
        `SELECT h.id FROM household_members m JOIN households h ON h.id = m.household_id WHERE m.citizen_id = $1 AND m.left_at IS NULL ORDER BY h.id LIMIT 1 FOR UPDATE OF h`,
        [input.citizenId],
      )
    ).rows[0];
    let amount = 0;
    let requestId: string | null = null;
    if (hh) {
      const account = await ensureOwnerAccount(client, { owner_kind: 'household', owner_id: hh.id });
      await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [account.id]);
      const available = Number((await client.query<{ a: string }>('SELECT lw_account_available_cents($1) AS a', [account.id])).rows[0]!.a);
      amount = Math.floor(Math.max(0, Math.min(input.cfg.restitutionCents, available)) / 100) * 100;
      if (amount > 0) {
        const { request, command } = await requestPlayerMoney(client, {
          kind: 'pay_player',
          idempotency_key: key,
          citizenid: c.qbox,
          account: { account_id: account.id },
          amount_cents: amount,
          reason: 'Indenização por agressão',
          caused_by: key,
          virtual_time: input.now,
        });
        requestId = request.id;
        if (request.status === 'requested' && request.command_id === null) {
          const cmd = await enqueueCommand(client, {
            type: 'money.pay_player',
            payload: command.payload as EnqueueInput<'money.pay_player'>['payload'],
            causedBy: key,
            idempotencyKey: key,
          });
          await linkMoneyRequestCommand(client, request.id, cmd.id);
        }
      }
    }
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
       VALUES ($1, 'agr.restitution', $2::jsonb, now(), $3, $4) ON CONFLICT (id) DO NOTHING`,
      [marker, JSON.stringify({ case_id: c.case_id, amount_cents: amount, request_id: requestId, household: hh ? true : false }), input.now, key],
    );
    out.push({ case_id: c.case_id, amount_cents: amount, request_id: requestId });
  }
  return out;
}
