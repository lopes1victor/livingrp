import type { SceneActor, SceneOp } from '../../bridge/contract.js';
import type { Pool, PoolClient } from '../../db.js';

type Db = Pool | PoolClient;
import type { PlannedTask, ResolvedLocation } from '../agent/validate/types.js';
import { stableUuid } from '../population/random.js';
import { GOVERNOR_OFFICE } from '../government/staff.js';
import { sceneDoneSeq, type Next, type StepDef, type StepEnv, type StoryDef, type Vec3 } from './types.js';

/**
 * Prólogo "A Posse" (roteiro v1 §4), parte (a): P1 (estacionamento do tribunal) e P2 (a porta do
 * carro) até o embarque, que é o CP1. O comboio, a posse e as decisões entram nas partes (b) e (c).
 *
 * O carro é o de verdade: a busca do motorista do governador (PICKUP_PLAYER seguida de DRIVE_TO até a
 * Legion Square), com a comitiva da escolta quando ligada. Com a prontidão (Task F), ele nasce escondido
 * perto e chega em até 60 s reais. Roberto e os dois seguranças do estacionamento são peds de cena
 * (locais do cliente): nascem com a tela escura e somem quando o jogador não os vê.
 */

export const PROLOGUE = 'prologo';

/** Lugares da cena (places.code). O admin ajusta a coordenada na linha do lugar, sem mudar código. */
export const PROLOGUE_PLACES = {
  parking: 'story:tribunal_estacionamento',
  posse: 'story:posse_legion_square',
} as const;

interface PlaceSeed {
  id: string;
  code: string;
  name: string;
  kind: 'parking' | 'landmark';
  x: number;
  y: number;
  z: number;
  heading: number;
  source: string;
}

// Coordenadas aproximadas: validar in-game e ajustar a linha em `places` (o seed não sobrescreve).
export const PROLOGUE_PLACE_SEED: PlaceSeed[] = [
  {
    id: stableUuid('place:story:tribunal_estacionamento'),
    code: PROLOGUE_PLACES.parking,
    name: 'Estacionamento do Tribunal (Rockford Hills)',
    kind: 'parking',
    x: -520.3,
    y: -262.1,
    z: 35.4,
    heading: 205,
    source: 'prólogo A Posse (roteiro v1 §4 P1): estacionamento do prédio da prefeitura de Rockford Hills; validar in-game',
  },
  {
    id: stableUuid('place:story:posse_legion_square'),
    code: PROLOGUE_PLACES.posse,
    name: 'Legion Square (posse)',
    kind: 'landmark',
    x: 195.2,
    y: -934.0,
    z: 30.7,
    heading: 145,
    source: 'prólogo A Posse (roteiro v1 §4 P4): Legion Square; validar in-game',
  },
];

/** Cria os lugares da cena que faltam (idempotente; não mexe no que o admin ajustou). */
export async function ensureProloguePlaces(db: Db): Promise<number> {
  let n = 0;
  for (const p of PROLOGUE_PLACE_SEED) {
    const r = await db.query(
      `INSERT INTO places (id, code, name, kind, region, x, y, z, heading, source)
       VALUES ($1, $2, $3, $4, 'los_santos', $5, $6, $7, $8, $9)
       ON CONFLICT DO NOTHING`,
      [p.id, p.code, p.name, p.kind, p.x, p.y, p.z, p.heading, p.source],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

export interface Place {
  id: string;
  code: string;
  name: string;
  coords: Vec3;
  heading: number;
}

async function place(client: PoolClient, code: string): Promise<Place> {
  const { rows } = await client.query<{ id: string; code: string; name: string; x: number; y: number; z: number; heading: number }>(
    'SELECT id, code, name, x, y, z, heading FROM places WHERE code = $1',
    [code],
  );
  const r = rows[0];
  if (!r) throw new Error(`prólogo: lugar ${code} ausente (ensureProloguePlaces no boot)`);
  return { id: r.id, code: r.code, name: r.name, coords: { x: r.x, y: r.y, z: r.z }, heading: r.heading };
}

/** Ponto a `fwd` metros à frente e `right` à direita de quem olha para `heading` (graus do GTA). */
export function offset(p: { coords: Vec3; heading: number }, fwd: number, right: number): Vec3 {
  const h = (p.heading * Math.PI) / 180;
  const fx = -Math.sin(h);
  const fy = Math.cos(h);
  // Direita = frente girada 90° no sentido horário.
  const rx = fy;
  const ry = -fx;
  return { x: round2(p.coords.x + fx * fwd + rx * right), y: round2(p.coords.y + fy * fwd + ry * right), z: p.coords.z };
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const norm = (h: number) => ((h % 360) + 360) % 360;
export const dist2d = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y);

/** Raio (m) do estacionamento: o primeiro player.position dentro dele confirma o teleporte. */
export const ARRIVE_RADIUS_M = 40;
/** Roberto repete o pedido a cada 30 s sem embarque (roteiro P2), no máximo 3 vezes. */
export const BOARD_REMINDER_S = 30;
export const BOARD_REMINDERS_MAX = 3;
/**
 * Sem o player.position no estacionamento em 45 s E com a cena perdida (falhou, expirou ou o cliente não a
 * aceitou), a cena é mandada de novo (no máximo 2 vezes). Cena aceita não se reenvia: o cliente pode estar
 * esperando a criação do personagem terminar.
 */
export const ARRIVE_RETRY_S = 45;
/**
 * Revisão do PR 115, B4: a posição só leva do P1 ao carro depois de a abertura rodar até o fim no cliente
 * (scene_done) e de um tempo mínimo no passo. Sem o aviso (ponte antiga, aviso perdido), a posição volta a
 * valer depois de OPENING_DONE_WAIT_S no passo.
 */
export const OPENING_MIN_S = 8;
export const OPENING_DONE_WAIT_S = 120;
export const ARRIVE_RETRIES_MAX = 2;
/** Busca que falhou ou foi cancelada: replaneja até 2 vezes; depois, o jogador vai por conta própria. */
export const PLAN_RETRIES_MAX = 2;

const GUARD_MODEL = 's_m_m_highsec_01';
const CHIEF_MODEL = 's_m_m_highsec_02';

/** Atores do estacionamento: Roberto ao lado do jogador e os dois seguranças junto ao meio-fio. */
export function parkingActors(p: Place): SceneActor[] {
  return [
    { id: 'roberto', model: CHIEF_MODEL, coords: offset(p, 1.6, 0.9), heading: norm(p.heading + 180), name: 'Roberto', anim: 'talk' },
    { id: 'seg_1', model: GUARD_MODEL, coords: offset(p, 8.5, 2.2), heading: norm(p.heading + 180), name: 'Tavares', anim: 'guard' },
    { id: 'seg_2', model: GUARD_MODEL, coords: offset(p, 8.5, -2.2), heading: norm(p.heading), name: 'Segurança', anim: 'guard' },
  ];
}

/** Ponto de embarque: o meio-fio à frente do jogador. */
export const curbOf = (p: Place) => offset(p, 10, 0);

const line = (actor: string | undefined, name: string, text: string, tone: 'saudacao' | 'neutro' | 'concordar' = 'neutro'): SceneOp => ({
  op: 'line',
  ...(actor ? { actor } : {}),
  name,
  text,
  tone,
});

/** Texto das falas do prólogo (roteiro v1 §4.1). */
export const LINES = {
  robertoBomDia: 'Bom dia, senhor. A posse é às dez. O trânsito lá embaixo já travou.',
  robertoCarro: 'O Carlos já está encostando com o carro. Vamos, senhor?',
  segArea: 'Área limpa. Pode vir, governador.',
  carlosBomDia: 'Bom dia, governador. O caminho tá aberto.',
  segCabeca: 'Cabeça baixa, senhor.',
  robertoRepete: 'Senhor, precisamos ir. O carro está esperando.',
  robertoSemCarro: 'O carro não vai chegar a tempo, senhor. Melhor o senhor seguir direto para a Legion Square; eu aviso o cerimonial.',
  carlosAcaminho: 'Vamos para a Legion Square, governador. Chegamos em poucos minutos.',
} as const;

// ---------------------------------------------------------------------------
// Tarefas do carro (rascunho em run.data)
// ---------------------------------------------------------------------------

interface CarData {
  pickup_task_id?: string;
  drive_task_id?: string;
  task_ids?: string[];
  plan_retries?: number;
  no_car?: boolean;
  reminders?: number;
  last_reminder_s?: number;
  arrive_retries?: number;
  /** Seq da cena que guardou a roupa anterior e gravou o terno; aplicado quando ela termina (scene_done). */
  suit_seq?: number;
  driver_id?: string;
  driver_name?: string;
}
const car = (env: StepEnv) => env.data as CarData;

/** O terno já foi aplicado nesta tentativa: a cena que o gravou rodou até o fim no cliente. */
export function suitApplied(env: StepEnv): boolean {
  const s = car(env).suit_seq;
  return s !== undefined && sceneDoneSeq(env.run) >= s;
}

/**
 * Terno do governador. Até ele estar aplicado, a troca guarda a roupa atual ("Roupa anterior") e grava o
 * terno; depois (retomada, pulo), só veste. A ponte não guarda de novo se o jogador já estiver de terno.
 */
function suitOp(env: StepEnv): SceneOp {
  if (suitApplied(env)) return { op: 'outfit', preset: 'governor_suit' };
  car(env).suit_seq = env.run.step_seq;
  return { op: 'outfit', preset: 'governor_suit', backup: true, persist: true };
}

/** A abertura do P1 terminou no cliente (ou o aviso não veio a tempo) e o passo já durou o mínimo. */
function openingDone(env: StepEnv): boolean {
  const elapsedS = (Date.now() - env.run.step_entered_at.getTime()) / 1000;
  if (elapsedS < OPENING_MIN_S) return false;
  return sceneDoneSeq(env.run) >= env.run.step_seq || elapsedS >= OPENING_DONE_WAIT_S;
}

async function driverOf(client: PoolClient): Promise<{ id: string; first_name: string } | null> {
  const { rows } = await client.query<{ id: string; first_name: string }>(
    `SELECT c.id, c.first_name FROM gov_staff s JOIN citizens c ON c.id = s.citizen_id
      WHERE s.principal_office = $1 AND s.role = 'motorista' AND s.valid_to IS NULL AND c.status = 'alive'
      ORDER BY s.slot LIMIT 1`,
    [GOVERNOR_OFFICE],
  );
  return rows[0] ?? null;
}

/** Fecha as tarefas do carro que a história abriu (retomada, pulo, fim). */
export async function cancelCarTasks(env: StepEnv): Promise<void> {
  const d = car(env);
  const ids = d.task_ids ?? [];
  if (ids.length > 0) {
    const open = await env.client.query<{ id: string }>(
      `SELECT id FROM tasks WHERE id = ANY($1::uuid[]) AND status NOT IN ('completed', 'failed', 'cancelled')`,
      [ids],
    );
    if (open.rows.length > 0) await env.services.tasks.cancelTasks(env.client, open.rows.map((r) => r.id), 'requester_cancel', env.causedBy);
  }
  delete d.pickup_task_id;
  delete d.drive_task_id;
  d.task_ids = [];
}

/**
 * Busca do governador pelo motorista oficial: PICKUP_PLAYER no meio-fio do estacionamento e, depois do
 * embarque, DRIVE_TO até a Legion Square. A comitiva (escolta) vem pela mesma regra da chamada direta.
 * Devolve false sem motorista.
 */
async function planCar(env: StepEnv, parking: Place, posse: Place): Promise<boolean> {
  const driver = await driverOf(env.client);
  if (!driver) {
    env.log.warn({ run_id: env.run.id }, 'prólogo: governador sem motorista em gov_staff (seed --gov); o jogador vai por conta própria');
    return false;
  }
  const d = car(env);
  const scale = env.services.timeScale;
  const addReal = (min: number) => new Date(env.at.getTime() + min * 60_000 * scale).toISOString();
  const pickup: ResolvedLocation = { kind: 'place', place_id: parking.id, code: parking.code, label: parking.name, coords: curbOf(parking), heading: parking.heading };
  const destination: ResolvedLocation = { kind: 'place', place_id: posse.id, code: posse.code, label: posse.name, coords: posse.coords, heading: posse.heading };
  const plan: PlannedTask[] = [
    {
      seq: 0,
      intent_index: 0,
      type: 'PICKUP_PLAYER',
      is_movement: true,
      initial_status: 'accepted',
      start_condition: null,
      params: { pickup, requester_citizen_id: env.run.citizen_id },
      eta_minutes: 1,
      deadline_virtual: addReal(15),
    },
    {
      seq: 1,
      intent_index: 0,
      type: 'DRIVE_TO',
      is_movement: true,
      initial_status: 'pending',
      start_condition: { type: 'after_task', seq: 0, state: 'completed' },
      params: { destination, requester_citizen_id: env.run.citizen_id },
      eta_minutes: 5,
      deadline_virtual: addReal(45),
    },
  ];
  // Outra corrida do motorista para o mesmo governador (ex.: pedido antes da cena) sai da frente.
  const stale = await env.client.query<{ id: string }>(
    `SELECT id FROM tasks WHERE assignee_citizen_id = $1 AND requester_citizen_id = $2 AND is_movement
        AND status NOT IN ('completed', 'failed', 'cancelled')`,
    [driver.id, env.run.citizen_id],
  );
  if (stale.rows.length > 0) await env.services.tasks.cancelTasks(env.client, stale.rows.map((r) => r.id), 'requester_cancel', env.causedBy);
  const ids = await env.services.tasks.insertPlan(env.client, {
    npc_citizen_id: driver.id,
    requester_citizen_id: env.run.citizen_id,
    requester_label: 'Governador',
    decision_id: null,
    caused_by: env.causedBy,
    transition_caused_by: `story:${env.run.id}`,
    plan,
  });
  d.pickup_task_id = ids[0]!;
  d.drive_task_id = ids[1]!;
  d.task_ids = ids;
  d.driver_id = driver.id;
  d.driver_name = driver.first_name;
  if (env.services.escort) {
    await env.services.escort.afterPlan(env.client, {
      npcId: driver.id,
      executorId: driver.id,
      requesterId: env.run.citizen_id,
      // A comitiva deriva da "decisão": uma por passo da história (replanejar monta outra).
      decisionId: stableUuid(`story:${env.run.id}:${env.run.step_seq}`),
      taskIds: ids,
      causedBy: env.causedBy,
      at: env.at,
    });
  }
  return true;
}

async function taskStatus(env: StepEnv, id: string | undefined): Promise<string | null> {
  if (!id) return null;
  const { rows } = await env.client.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [id]);
  return rows[0]?.status ?? null;
}

/** Estado da busca → próximo passo (ou replanejar). */
async function followPickup(env: StepEnv, here: 'p1_carro' | 'p2_porta'): Promise<Next> {
  const d = car(env);
  const st = await taskStatus(env, d.pickup_task_id);
  if (st === 'completed') return 'p2_embarcado';
  if (st === 'failed' || st === 'cancelled' || st === null) {
    const tries = d.plan_retries ?? 0;
    if (tries >= PLAN_RETRIES_MAX) {
      d.no_car = true;
      return 'p2_embarcado';
    }
    d.plan_retries = tries + 1;
    env.log.warn({ run_id: env.run.id, status: st, retry: d.plan_retries }, 'prólogo: busca do governador sem sucesso; replanejando');
    return 'p1_carro';
  }
  if (here === 'p1_carro' && (st === 'arrived' || st === 'in_progress')) return 'p2_porta';
  return null;
}

// ---------------------------------------------------------------------------
// Passos
// ---------------------------------------------------------------------------

const p1Estacionamento: StepDef = {
  id: 'p1_estacionamento',
  resume: 'p1_estacionamento',
  skip: 'p2_embarcado',
  async enter(env) {
    await cancelCarTasks(env);
    const parking = await place(env.client, PROLOGUE_PLACES.parking);
    env.ops.push(
      { op: 'fade', dir: 'out', ms: 800 },
      { op: 'clear', mode: 'now' },
      { op: 'teleport', coords: parking.coords, heading: parking.heading },
      suitOp(env),
      { op: 'actors', actors: parkingActors(parking) },
      { op: 'wait', ms: 600 },
      { op: 'fade', dir: 'in', ms: 3000 },
      line('roberto', 'Roberto', LINES.robertoBomDia, 'saudacao'),
      { op: 'objective', text: 'Acompanhe o Roberto até o carro', coords: curbOf(parking), radius_m: 6 },
    );
  },
  async react(env, t) {
    const parking = await place(env.client, PROLOGUE_PLACES.parking);
    if (t.kind === 'position') return dist2d(t.coords, parking.coords) <= ARRIVE_RADIUS_M && openingDone(env) ? 'p1_carro' : null;
    if (t.kind === 'tick' && t.elapsedS >= ARRIVE_RETRY_S) {
      // A cena não chegou (falhou, expirou, jogador offline): manda de novo, poucas vezes. Cena aceita fica:
      // o cliente só a roda depois da criação do personagem e com a tela livre.
      if ((await env.sceneStatus()) !== 'missed') return null;
      const d = car(env);
      const n = d.arrive_retries ?? 0;
      if (n >= ARRIVE_RETRIES_MAX) return null;
      d.arrive_retries = n + 1;
      return 'p1_estacionamento';
    }
    return null;
  },
};

const p1Carro: StepDef = {
  id: 'p1_carro',
  resume: 'p1_estacionamento',
  skip: 'p2_embarcado',
  async enter(env) {
    const parking = await place(env.client, PROLOGUE_PLACES.parking);
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    await cancelCarTasks(env);
    if (!(await planCar(env, parking, posse))) {
      car(env).no_car = true;
      return 'p2_embarcado';
    }
    const curb = curbOf(parking);
    env.ops.push(
      { op: 'walk', actor: 'roberto', coords: offset(parking, 8.5, 0.9) },
      line('roberto', 'Roberto', LINES.robertoCarro),
      line('seg_1', 'Tavares', LINES.segArea, 'concordar'),
      { op: 'objective', text: 'Aguarde o carro oficial no meio-fio', coords: curb, radius_m: 6 },
    );
    return null;
  },
  react: async (env, t) => (t.kind === 'tick' ? followPickup(env, 'p1_carro') : null),
};

const p2Porta: StepDef = {
  id: 'p2_porta',
  resume: 'p1_estacionamento',
  skip: 'p2_embarcado',
  async enter(env) {
    const d = car(env);
    d.reminders = 0;
    d.last_reminder_s = 0;
    const parking = await place(env.client, PROLOGUE_PLACES.parking);
    const driverId = d.driver_id;
    const driverName = d.driver_name ?? 'Carlos';
    // Carlos está materializado ao volante: com `talk`, fala ele mesmo (boca e legenda).
    if (env.services.talk && driverId) {
      env.enqueue({
        type: 'npc.say',
        payload: { npc_citizen_id: driverId, to_citizenid: env.run.qbox_citizenid, text: LINES.carlosBomDia, tone: 'saudacao', speaker_name: driverName },
        causedBy: env.causedBy,
        idempotencyKey: `story:${env.run.id}:${env.run.step_seq}:say`,
      });
    } else {
      env.ops.push(line(undefined, driverName, LINES.carlosBomDia, 'saudacao'));
    }
    env.ops.push(line('seg_1', 'Tavares', LINES.segCabeca), { op: 'objective', text: 'Entre no carro', coords: curbOf(parking), radius_m: 8 });
  },
  async react(env, t) {
    if (t.kind !== 'tick') return null;
    const next = await followPickup(env, 'p2_porta');
    if (next) return next;
    // Roteiro P2: sem embarque em 30 s, Roberto repete o pedido (no máximo 3 vezes).
    const d = car(env);
    const n = d.reminders ?? 0;
    if (n < BOARD_REMINDERS_MAX && t.elapsedS - (d.last_reminder_s ?? 0) >= BOARD_REMINDER_S) {
      d.reminders = n + 1;
      d.last_reminder_s = t.elapsedS;
      env.ops.push(line('roberto', 'Roberto', LINES.robertoRepete));
    }
    return null;
  },
};

/** CP1 (fim de P2): o governador embarcou. A parte (b) continua daqui (comboio e chegada à posse). */
const p2Embarcado: StepDef = {
  id: 'p2_embarcado',
  checkpoint: 'CP1',
  resume: 'p2_embarcado',
  async enter(env) {
    const d = car(env);
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    const arrival = offset(posse, -18, 0);
    if (env.via === 'skip' || env.via === 'resume') {
      // Pulo do admin ou volta depois de cair: sem carro na cena, o jogador já está perto da posse.
      await cancelCarTasks(env);
      env.ops.push(
        { op: 'fade', dir: 'out', ms: 800 },
        { op: 'clear', mode: 'now' },
        { op: 'teleport', coords: arrival, heading: posse.heading },
        suitOp(env),
        { op: 'wait', ms: 600 },
        { op: 'fade', dir: 'in', ms: 1500 },
        { op: 'objective', text: 'Vá até a escadaria da posse', coords: posse.coords, radius_m: 10 },
      );
      return;
    }
    env.ops.push({ op: 'clear', mode: 'when_hidden' });
    if (d.no_car) {
      env.ops.push(line('roberto', 'Roberto', LINES.robertoSemCarro), {
        op: 'objective',
        text: 'Siga para a Legion Square',
        coords: posse.coords,
        radius_m: 15,
      });
      return;
    }
    // Quem fala é o Carlos, ao volante (o Roberto fica no estacionamento e some quando ninguém vê).
    const driverName = d.driver_name ?? 'Carlos';
    if (env.services.talk && d.driver_id) {
      env.enqueue({
        type: 'npc.say',
        payload: { npc_citizen_id: d.driver_id, to_citizenid: env.run.qbox_citizenid, text: LINES.carlosAcaminho, tone: 'neutro', speaker_name: driverName },
        causedBy: env.causedBy,
        idempotencyKey: `story:${env.run.id}:${env.run.step_seq}:say`,
      });
    } else {
      env.ops.push(line(undefined, driverName, LINES.carlosAcaminho));
    }
    env.ops.push({ op: 'objective', text: 'A caminho da posse', coords: posse.coords, radius_m: 15 });
  },
};

export const PROLOGUE_DEF: StoryDef = {
  story: PROLOGUE,
  first: p1Estacionamento.id,
  steps: Object.fromEntries([p1Estacionamento, p1Carro, p2Porta, p2Embarcado].map((s) => [s.id, s])),
  async finish(env, status) {
    await cancelCarTasks(env);
    env.ops.push({ op: 'clear', mode: status === 'skipped' ? 'now' : 'when_hidden' }, { op: 'objective', text: null }, { op: 'fade', dir: 'in', ms: 500 });
  },
};
