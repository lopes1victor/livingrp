// Tarefa CONFRONT, falas da cena (`agr_bark`) e a porta do comando para a ponte (ADR 0013 §4.5,
// §4.6, §7.1). O comando `npc.confront` é da capacidade `confront` da ponte (AGR-03): a regra chama
// a porta `ConfrontEmitter` (a implementação real é `bridgeConfrontEmitter`, em bridge.ts). Sem porta,
// ou sem a capacidade na ponte, a cena nem nasce (`bridge_unsupported`, AGR-T17).
import { AGR_SPEECH_CODES } from '../../bridge/contract.js';
import type { PoolClient } from '../../db.js';
import { hash32 } from '../population/random.js';
import type { Xyz } from '../routine/plan.js';
import { stepName, type StepName } from './rules.js';

type Q = Pick<PoolClient, 'query'>;

/** Falas ambientes permitidas: a lista fechada é do contrato (a ponte confere de novo pela convar `lw_agr_speech_codes`). */
export { AGR_SPEECH_CODES };

/**
 * Templates do mundo por degrau (§4.6), sem vocabulário de jogo nem de sistema (ImmersionGuard).
 * D3 não tem texto: só a voz ambiente. A escolha é por semente da cena, sem sorteio novo.
 */
export const AGR_BARKS: Readonly<Record<'verbal' | 'shove', readonly string[]>> = {
  verbal: ['Repete isso na minha cara!', 'Fala de novo, vai!', 'Você não sabe com quem está falando.'],
  shove: ['Sai da minha frente!', 'Chega pra lá!', 'Não me provoca!'],
};

export interface Bark {
  text: string;
  speech: (typeof AGR_SPEECH_CODES)[number];
}

/** Fala da cena para o degrau (null em D3 e acima), escolhida por hash da cena. */
export function barkFor(sceneId: string, step: number): Bark | null {
  const name = stepName(step);
  if (name !== 'verbal' && name !== 'shove') return null;
  const list = AGR_BARKS[name];
  const text = list[hash32(`agr:bark:${sceneId}:${name}`) % list.length]!;
  return { text, speech: name === 'verbal' ? 'GENERIC_INSULT_MED' : 'GENERIC_INSULT_HIGH' };
}

/** Os dados do `npc.confront` (§7.1). */
export interface ConfrontCommand {
  sceneId: string;
  taskId: string;
  npcId: string;
  /** citizenid do Qbox do alvo. */
  targetCitizenid: string;
  step: StepName;
  weapon: 'none';
  bark: Bark | null;
  /** Vida absoluta do ped do jogador em que a briga para; 0 = sem freio. Só vale em `brawl`. */
  stopHp: number;
  maxDistanceM: number;
  timeoutS: number;
}

/**
 * Porta do comando físico. A AGR-03 implementa (tipo no CHECK de `bridge_commands`, payload do
 * contrato v0.7, ponte Lua). Roda na transação do job; deve ser idempotente pela chave da cena e
 * do degrau (`agr:<scene_id>:step:<n>`).
 */
export interface ConfrontEmitter {
  confront(client: PoolClient, cmd: ConfrontCommand, idempotencyKey: string): Promise<void>;
}

export interface CreateConfrontInput {
  sceneId: string;
  npcId: string;
  requesterCitizenId: string;
  targetRef: string;
  step: number;
  at: Date;
  /** Região física e âncora herdadas da tarefa encerrada (mantêm a vaga da densidade). */
  inherit?: { physical_region?: string; materialize_anchor?: Xyz };
}

/**
 * Cria a tarefa CONFRONT (sem deslocamento: `is_movement = false`), já em andamento, com a situação
 * física `materialized` (o NPC está no mundo; sem isso a vaga da região deixaria de contar). Não
 * muda a posição lógica nem a camada do NPC.
 */
export async function createConfrontTask(client: Q, i: CreateConfrontInput): Promise<string> {
  const params = {
    requester_citizen_id: i.requesterCitizenId,
    scene_id: i.sceneId,
    target_ref: i.targetRef,
    step: i.step,
    physical: 'materialized',
    ever_materialized: true,
    ...(i.inherit?.physical_region ? { physical_region: i.inherit.physical_region } : {}),
    ...(i.inherit?.materialize_anchor ? { materialize_anchor: i.inherit.materialize_anchor } : {}),
  };
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO tasks (type, is_movement, assignee_citizen_id, requester_citizen_id, params, status, caused_by, virtual_created_at, started_at)
     VALUES ('CONFRONT', false, $1, $2, $3::jsonb, 'in_progress', $4, $5, now()) RETURNING id`,
    [i.npcId, i.requesterCitizenId, JSON.stringify(params), `agr:${i.sceneId}`, i.at],
  );
  const id = rows[0]!.id;
  await client.query(
    `INSERT INTO task_transitions (task_id, step, from_status, to_status, caused_by, virtual_time) VALUES ($1, 1, NULL, 'in_progress', $2, $3)`,
    [id, `agr:${i.sceneId}`, i.at],
  );
  return id;
}

/** Região física e âncora da última tarefa do NPC que o materializou (a vaga continua dele). */
export async function physicalInheritance(client: Q, npcId: string): Promise<CreateConfrontInput['inherit']> {
  const { rows } = await client.query<{ region: string | null; anchor: Xyz | null }>(
    `SELECT params ->> 'physical_region' AS region, params -> 'materialize_anchor' AS anchor FROM tasks
      WHERE assignee_citizen_id = $1 AND params ? 'physical_region' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [npcId],
  );
  const r = rows[0];
  if (!r) return {};
  return { ...(r.region ? { physical_region: r.region } : {}), ...(r.anchor ? { materialize_anchor: r.anchor } : {}) };
}

/** Atualiza o degrau na tarefa CONFRONT (informativo; a verdade é a cena). */
export async function setConfrontStep(client: Q, taskId: string, step: number): Promise<void> {
  await client.query(`UPDATE tasks SET params = params || jsonb_build_object('step', $2::int), version = version + 1 WHERE id = $1`, [taskId, step]);
}
