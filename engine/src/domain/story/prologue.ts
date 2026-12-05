import type { SceneActor, SceneOp } from '../../bridge/contract.js';
import type { Pool, PoolClient } from '../../db.js';

type Db = Pool | PoolClient;
import type { PlannedTask, ResolvedLocation } from '../agent/validate/types.js';
import { stableUuid } from '../population/random.js';
import { GOVERNOR_OFFICE } from '../government/staff.js';
import type { SpeechTone } from '../agent/reply/speech.js';
import { along, arrivalOf, at, castActors, crowdActors, curbOfPosse, deputyActors, DEPUTIES_MAX, LEGION, stepsFootOf, vanOf, type Deputy } from './legionSquare.js';
import { ensurePalacePlace, PALACE_PLACE_ID } from '../government/palace.js';
import { choiceOf, choose, flagOf, openDecision, promptOp, setFlag, skipPendingEffects, type DecisionDef } from './decisions.js';
import { basicTransitionReport } from './report.js';
import { sceneDoneSeq, type Next, type StepDef, type StepEnv, type StoryDef, type Vec3 } from './types.js';

/**
 * Prólogo "A Posse" (roteiro v1 §4). Parte (a): P1 (estacionamento do tribunal) e P2 (a porta do
 * carro) até o embarque, que é o CP1. Parte (b): P3 (comboio, a ligação da Denise), P4 (Legion Square:
 * multidão, deputados por partido, o elenco), P5 (a escadaria, CP2 ao chegar) e P6 (o juramento, que
 * não pula; "Juro." é o CP3). Parte (c): a P-B (Porto Livre) fecha a escadaria; o "Juro." grava
 * `prologo_concluido` e abre a P-C (o discurso); o P7 leva ao gabinete (o Carlos, o relatório da Helena
 * e a Denise), e chegar lá grava `capitulo = 1` e encerra a história. Decisões e flags na 0049.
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
  /** Onde o carro oficial para na posse: atrás da multidão, fora da praça (ajustável). */
  dropoff: 'story:posse_desembarque',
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

// O desembarque parte do lugar da posse (atrás da multidão, no eixo): o admin acerta para a rua mais
// próxima fora da praça, onde o carro e a escolta param sem entrar no meio do povo.
{
  const posse = PROLOGUE_PLACE_SEED[1]!;
  const c = curbOfPosse({ coords: { x: posse.x, y: posse.y, z: posse.z }, heading: posse.heading });
  PROLOGUE_PLACE_SEED.push({
    id: stableUuid('place:story:posse_desembarque'),
    code: PROLOGUE_PLACES.dropoff,
    name: 'Legion Square (desembarque da posse)',
    kind: 'landmark',
    x: c.x,
    y: c.y,
    z: c.z,
    heading: posse.heading,
    source: 'prólogo A Posse (roteiro v1 §4 P3/P4): onde o carro oficial para, fora da multidão; validar in-game',
  });
}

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

const line = (actor: string | undefined, name: string, text: string, tone: SpeechTone = 'neutro'): SceneOp => ({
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
  // P3
  deniseImproviso: 'Nada de improviso no discurso.',
  deniseOtavio: 'O Otávio ligou de novo. Das dívidas de campanha a gente fala depois da posse.',
  // P4
  robertoEsquerda: 'Caminhe ao meu lado, senhor, pela esquerda.',
  otavioCompromissos: 'Governador, os nossos compromissos continuam de pé. A gente conversa com calma.',
  // P5
  ademarAguarda: 'A Assembleia o aguarda.',
  fatimaPrometeu: 'Espero que o senhor cumpra o que prometeu.',
  liviaCumprir: 'Prefiro ver o senhor cumprir a prometer.',
  nairPorto: 'Governador, o senhor vai manter o Porto Livre?',
  // P6
  juramento:
    'Juro manter a Constituição do Estado de San Andreas, cumprir e fazer cumprir as leis, e governar com igual respeito a Los Santos, Sandy Shores e Paleto Bay, prestando contas à Assembleia e ao povo.',
  juro: 'Juro.',
  ademarEmpossado: 'Declaro empossado o Governador do Estado de San Andreas.',
  // P3, pelo caminho (o motorista comenta o que o carro passa)
  carlosPosto: 'Mais um posto sem combustível, governador. Tem fila aí desde ontem.',
  carlosObra: 'Essa obra parou faz dois meses. Dizem que o Estado não pagou a empreiteira.',
  // P7
  robertoGabinete: 'Gabinete em vinte minutos, senhor.',
  helenaRelatorio: 'Governador, o relatório da transição. Vou resumir o que importa para hoje.',
  deniseGoverno: 'Abre o /governo. É a sua mesa.',
  // P3, a escolta cansada (roteiro: "a escolta aparece visivelmente cansada")
  escoltaRadio: 'Central, equipe dois na escuta. Terceiro turno seguido, sem rendição.',
  carlosEscolta: 'O pessoal da escolta não folga faz três semanas, governador. Não tem gente para render.',
} as const;

/** Nome na legenda do rádio da escolta (P3). */
export const ESCORT_RADIO = 'Escolta (rádio)';

/** Nome na legenda da ligação (P3): a Denise não está na cena, fala pelo telefone. */
export const DENISE_PHONE = 'Denise (telefone)';

/**
 * As falas fixas das mulheres do prólogo (a Dora, no Kokoro): sem pré-geração, a primeira vez sai só
 * com legenda e a voz chega 2 a 4 s depois. `npm run voice:pregen -- --prologue` gera estas antes. O id
 * do áudio é o da voz com o texto, então o nome aqui só decide a voz (mulher: Dora).
 */
export const PROLOGUE_PREGEN_LINES: ReadonlyArray<{ name: string; text: string }> = [
  { name: 'Fátima Rezende', text: LINES.fatimaPrometeu },
  { name: 'Lívia Canto', text: LINES.liviaCumprir },
  { name: 'Nair Bastos', text: LINES.nairPorto },
  { name: 'Helena Prado', text: LINES.helenaRelatorio },
  { name: DENISE_PHONE, text: LINES.deniseImproviso },
  { name: DENISE_PHONE, text: LINES.deniseOtavio },
  { name: 'Denise Amorim', text: LINES.deniseGoverno },
];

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
  denise_called?: boolean;
  posto_shown?: boolean;
  obra_shown?: boolean;
  otavio_said?: boolean;
  escort_tired?: boolean;
  /** P3: o último player.position dizia que o jogador estava num veículo. */
  in_vehicle?: boolean;
  /** P3 terminou com o carro parado no desembarque e o jogador dentro (a ida em in_progress). */
  arrived_by_car?: boolean;
  /** P4: esperando o jogador descer do carro no desembarque. */
  dropoff?: boolean;
  /** P4: segundos no passo quando o jogador desceu (o Otávio conta a partir daí). */
  walk_at_s?: number;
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

/** Segundos REAIS desde que se entrou no passo atual. */
const stepElapsedS = (env: StepEnv) => (Date.now() - env.run.step_entered_at.getTime()) / 1000;

/** A abertura do P1 terminou no cliente (ou o aviso não veio a tempo) e o passo já durou o mínimo. */
function openingDone(env: StepEnv): boolean {
  const elapsedS = stepElapsedS(env);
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
 * Busca do governador pelo motorista oficial: PICKUP_PLAYER em `pickupAt` (o meio-fio do estacionamento;
 * no P7, o da Legion Square) e, depois do embarque, DRIVE_TO até `dropAt`. A comitiva (escolta) vem pela mesma regra da chamada direta.
 * Devolve false sem motorista.
 */
async function planCar(env: StepEnv, from: Place, pickupAt: Vec3, to: Place, dropAt: Vec3): Promise<boolean> {
  const driver = await driverOf(env.client);
  if (!driver) {
    env.log.warn({ run_id: env.run.id }, 'prólogo: governador sem motorista em gov_staff (seed --gov); o jogador vai por conta própria');
    return false;
  }
  const d = car(env);
  const scale = env.services.timeScale;
  const addReal = (min: number) => new Date(env.at.getTime() + min * 60_000 * scale).toISOString();
  const pickup: ResolvedLocation = { kind: 'place', place_id: from.id, code: from.code, label: from.name, coords: pickupAt, heading: from.heading };
  const destination: ResolvedLocation = { kind: 'place', place_id: to.id, code: to.code, label: to.name, coords: dropAt, heading: to.heading };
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
    // O carro para no desembarque (fora da multidão), não no lugar da posse.
    const drop = await place(env.client, PROLOGUE_PLACES.dropoff);
    if (!(await planCar(env, parking, curbOf(parking), drop, drop.coords))) {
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

/**
 * CP1 (fim de P2): o governador embarcou e o comboio sai. Pulo do admin ou volta depois de cair: sem
 * carro na cena, corta direto para a chegada à posse (P4).
 */
const p2Embarcado: StepDef = {
  id: 'p2_embarcado',
  checkpoint: 'CP1',
  resume: 'p2_embarcado',
  skip: 'p5_escadaria',
  async enter(env) {
    if (env.via === 'skip' || env.via === 'resume') return 'p4_legion';
    const d = car(env);
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    env.ops.push({ op: 'clear', mode: 'when_hidden' });
    if (d.no_car) {
      env.ops.push(line('roberto', 'Roberto', LINES.robertoSemCarro), { op: 'objective', text: 'Siga para a Legion Square', coords: posse.coords, radius_m: 15 });
    } else {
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
    }
    return 'p3_comboio';
  },
};

/** A ligação da Denise vem uns segundos depois da saída (roteiro P3). */
export const DENISE_CALL_S = 10;
/** O posto e a obra do caminho aparecem a estes segundos da saída, montados esta distância à frente. */
export const POSTO_AT_S = 22;
export const OBRA_AT_S = 55;
export const SET_PIECE_AHEAD_M = 220;
/** A escolta cansada (rádio e o comentário do motorista) entre o posto e a obra. */
export const ESCORT_TIRED_AT_S = 38;
/** Menos gente comum na praça: a cena já põe uns 100 peds (perto do limite do jogo). */
export const LEGION_AMBIENT = { peds: 0.15, vehicles: 0.25, clearRadiusM: 70 } as const;

/** Comboio que não chega (trânsito, carro preso): corta para a posse depois de 10 min reais. */
export const CONVOY_MAX_S = 600;

/** P3: o comboio até a Legion Square; a Denise liga. Chega quando a ida termina ou o jogador está perto. */
const p3Comboio: StepDef = {
  id: 'p3_comboio',
  resume: 'p2_embarcado',
  skip: 'p5_escadaria',
  async enter() {
    return null;
  },
  async react(env, t) {
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    // Chegar perto vale a pé (ficou sem carro); de carro, a praça só monta quando a ida termina, para a
    // multidão não nascer em volta do carro andando.
    const d = car(env);
    if (t.kind === 'position') {
      d.in_vehicle = t.inVehicle;
      return !t.inVehicle && dist2d(t.coords, posse.coords) <= ARRIVE_RADIUS_M ? 'p4_legion' : null;
    }
    if (t.kind !== 'tick') return null;
    const st = await taskStatus(env, d.drive_task_id);
    // Na chegada a ida passa a in_progress com o jogador dentro; só vira completed quando ele desce
    // (tasks/stateMachine: arrived -> in_progress; player_left_vehicle -> completed). Revisão do PR 116, B6.
    if (st === 'in_progress' || st === 'completed') {
      d.arrived_by_car = st === 'in_progress';
      return 'p4_legion';
    }
    if (t.elapsedS >= CONVOY_MAX_S) {
      env.log.warn({ run_id: env.run.id, status: st }, 'prólogo: o comboio não chegou a tempo; corte para a posse');
      return 'p4_legion';
    }
    if ((st === 'failed' || st === 'cancelled') && !d.no_car) {
      // O carro ficou pelo caminho: o jogador segue por conta própria (o objetivo já aponta a praça).
      d.no_car = true;
      env.ops.push(line(undefined, 'Roberto', LINES.robertoSemCarro));
    }
    if (!d.denise_called && t.elapsedS >= DENISE_CALL_S) {
      d.denise_called = true;
      env.ops.push(line(undefined, DENISE_PHONE, LINES.deniseImproviso), line(undefined, DENISE_PHONE, LINES.deniseOtavio));
    }
    // Pelo caminho (roteiro P3): um posto sem combustível e uma obra parada, montados à frente do carro, e
    // o motorista comenta quando passam.
    const driver = d.driver_name ?? 'Carlos';
    if (!d.posto_shown && t.elapsedS >= POSTO_AT_S) {
      d.posto_shown = true;
      env.ops.push({ op: 'set_piece', id: 'p3_posto', kit: 'posto_fechado', ahead_m: SET_PIECE_AHEAD_M, say: { name: driver, text: LINES.carlosPosto, tone: 'neutro' } });
    }
    if (!d.obra_shown && t.elapsedS >= OBRA_AT_S) {
      d.obra_shown = true;
      env.ops.push({ op: 'set_piece', id: 'p3_obra', kit: 'obra_parada', ahead_m: SET_PIECE_AHEAD_M, say: { name: driver, text: LINES.carlosObra, tone: 'reclamar' } });
    }
    // A escolta cansada (roteiro P3): o rádio da escolta pede rendição e o motorista comenta. Sem carro, não
    // há comboio.
    if (!d.escort_tired && !d.no_car && t.elapsedS >= ESCORT_TIRED_AT_S) {
      d.escort_tired = true;
      env.ops.push(line(undefined, ESCORT_RADIO, LINES.escoltaRadio), line(undefined, driver, LINES.carlosEscolta, 'reclamar'));
    }
    return null;
  },
};

async function deputies(client: PoolClient): Promise<Deputy[]> {
  const { rows } = await client.query<Deputy>(
    `SELECT c.first_name, c.last_name, c.sex, m.party_code FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code LIKE 'state.deputy.%' AND m.status = 'active'
      ORDER BY m.office_code LIMIT $1`,
    [DEPUTIES_MAX],
  );
  return rows;
}

/**
 * Monta a Legion Square com a tela escura: o jogador desce do carro em `where` (corte seco do roteiro:
 * "câmera aérea, depois corte para o carro"), a multidão e o degrau nascem juntos.
 */
async function legionOps(env: StepEnv, posse: Place, where: Vec3 | null): Promise<void> {
  const crowd = crowdActors(posse);
  const stage = [...deputyActors(posse, await deputies(env.client)), ...castActors(posse)];
  const van = vanOf(posse);
  env.ops.push(
    { op: 'fade', dir: 'out', ms: 800 },
    { op: 'clear', mode: 'now' },
    ...(where ? [{ op: 'teleport' as const, coords: where, heading: posse.heading }] : []),
    { op: 'ambient', peds: LEGION_AMBIENT.peds, vehicles: LEGION_AMBIENT.vehicles, clear: { coords: posse.coords, radius_m: LEGION_AMBIENT.clearRadiusM } },
    { op: 'set_piece', id: 'p4_van', kit: 'van_radio', coords: van.coords, heading: van.heading },
  );
  // Pulo ou retomada: veste o terno (guarda a roupa anterior e grava só se for a primeira troca da tentativa).
  if (env.via === 'skip' || env.via === 'resume') {
    env.ops.push(suitOp(env));
  }
  env.ops.push({ op: 'actors', actors: crowd }, { op: 'actors', actors: stage }, { op: 'wait', ms: 600 }, { op: 'fade', dir: 'in', ms: 2000 });
}

/** O Otávio fala quando o jogador passa pela primeira fila (ou depois de uns segundos andando). */
export const OTAVIO_AT_FWD = -9;
export const OTAVIO_AFTER_S = 15;
/** Desembarque: sem descer do carro em 45 s, a tela escurece e o jogador já aparece fora dele. */
export const DISMOUNT_WAIT_S = 45;

/** A caminhada da P4: Roberto à esquerda e o objetivo da escadaria. */
function walkOps(posse: Place): SceneOp[] {
  return [
    line('roberto', 'Roberto', LINES.robertoEsquerda),
    { op: 'walk', actor: 'roberto', coords: at(posse, LEGION.stepsFootFwd - 0.5, -1.3) },
    { op: 'objective', text: 'Caminhe até a escadaria', coords: stepsFootOf(posse), radius_m: 3 },
  ];
}
/** Chegou ao pé da escadaria: à frente deste ponto do eixo, perto do corredor. */
export const STEPS_AT_FWD = -3;
export const STEPS_HALF_WIDTH_M = 8;

/** P4: Legion Square. Roberto acompanha pela esquerda; o Otávio fala baixo; o pé da escadaria é o CP2. */
const p4Legion: StepDef = {
  id: 'p4_legion',
  resume: 'p2_embarcado',
  skip: 'p5_escadaria',
  async enter(env) {
    const d = car(env);
    d.otavio_said = false;
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    // Chegou de carro (a ida chegou com ele dentro): a praça monta com ele sentado no carro parado no
    // desembarque, e o objetivo é descer (roteiro P4: "corte para o carro"). Senão (a pé, pulo, retomada),
    // aparece já fora do carro, no começo do corredor.
    const seated = env.via !== 'skip' && env.via !== 'resume' && d.arrived_by_car === true && d.in_vehicle !== false && !d.no_car;
    // Sentado, a ida fica: cancelar desmaterializaria o carro com ele dentro. Ela termina sozinha quando ele
    // desce (completed, e o carro vai embora fora da vista).
    if (!seated) await cancelCarTasks(env);
    d.dropoff = seated;
    d.walk_at_s = 0;
    await legionOps(env, posse, seated ? null : arrivalOf(posse));
    if (seated) env.ops.push({ op: 'objective', text: 'Desça do carro', coords: curbOfPosse(posse), radius_m: 10 });
    else env.ops.push(...walkOps(posse));
  },
  async react(env, t) {
    const d = car(env);
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    if (d.dropoff) {
      const out = (t.kind === 'position' && !t.inVehicle) || (t.kind === 'tick' && (await taskStatus(env, d.drive_task_id)) === 'completed');
      const late = t.kind === 'tick' && t.elapsedS >= DISMOUNT_WAIT_S;
      if (!out && !late) return null;
      d.dropoff = false;
      d.walk_at_s = stepElapsedS(env);
      if (late && !out) {
        env.ops.push({ op: 'fade', dir: 'out', ms: 800 }, { op: 'teleport', coords: arrivalOf(posse), heading: posse.heading }, { op: 'fade', dir: 'in', ms: 1200 });
      }
      env.ops.push(...walkOps(posse));
      return null;
    }
    const here = t.kind === 'position' ? along(posse, t.coords) : null;
    if (here && here.fwd >= STEPS_AT_FWD && Math.abs(here.right) <= STEPS_HALF_WIDTH_M) return 'p5_escadaria';
    const passing = (here !== null && here.fwd >= OTAVIO_AT_FWD) || (t.kind === 'tick' && t.elapsedS >= (d.walk_at_s ?? 0) + OTAVIO_AFTER_S);
    if (!d.otavio_said && passing) {
      d.otavio_said = true;
      env.ops.push(line('otavio', 'Otávio Lessa', LINES.otavioCompromissos));
    }
    return null;
  },
};

/** Decisão P-B (roteiro P5): a resposta à Nair define a posição do governo no Porto Livre (K4). */
export const DECISION_PB: DecisionDef = {
  key: 'p_b',
  title: 'Porto Livre',
  text: `Nair Bastos: ${LINES.nairPorto}`,
  options: [
    {
      id: 'sim',
      label: 'Sim. (o Porto Livre vira prioridade; a União do Interior cobra a contrapartida)',
      flags: { porto_promessa: 'sim' },
      effects: { porto_livre: 'prioridade', uniao_interior: 'cobra_contrapartida' },
    },
    { id: 'duvida', label: 'Vamos ver. (o sindicato do porto fica em alerta)', flags: { porto_promessa: 'duvida' }, effects: { sindicato_porto: 'alerta' } },
    { id: 'silencio', label: 'Ficar em silêncio. (a Lívia fica com a palavra)', flags: { porto_promessa: 'silencio' }, effects: { livia: 'lidera_critica' } },
  ],
};

/**
 * Decisão P-C (roteiro P6): o tom do discurso define a prioridade inicial do orçamento (K16). O rótulo
 * diz só a direção: a aprovação por região e o orçamento ficam em story_decision_effects (pending) até o
 * estado quebrado (PR 113) aplicá-los; o cartão não promete número que ninguém aplica.
 */
export const DECISION_PC: DecisionDef = {
  key: 'p_c',
  title: 'Discurso de posse',
  text: 'Qual é a prioridade do governo?',
  options: [
    {
      id: 'obras',
      label: 'Vamos construir obras nas três regiões. (prioridade: infraestrutura)',
      flags: { tom_discurso: 'obras' },
      effects: { orcamento: 'infraestrutura', aprovacao: { sandy_shores: 2 } },
    },
    {
      id: 'seguranca',
      label: 'A segurança do cidadão vem primeiro. (prioridade: segurança)',
      flags: { tom_discurso: 'seguranca' },
      effects: { orcamento: 'seguranca', aprovacao: { paleto_bay: 2 } },
    },
    {
      id: 'contas',
      label: 'Vou colocar as contas em dia. (orçamento mais apertado; a Helena ganha força)',
      flags: { tom_discurso: 'contas' },
      effects: { orcamento: 'apertado', helena: 'forte', aprovacao: { los_santos: -1 } },
    },
  ],
};

/**
 * O cartão de uma decisão só aparece depois das falas que o motivam: a ponte espera a fila de falas e
 * legendas esvaziar (op wait_lines), até este teto.
 */
export const LINES_WAIT_MAX_MS = 45_000;
const waitLines = { op: 'wait_lines', max_ms: LINES_WAIT_MAX_MS } as const;

/** P5: a escadaria (CP2). Ademar, Fátima, Lívia e o grito da Nair; a resposta é a P-B. */
const p5Escadaria: StepDef = {
  id: 'p5_escadaria',
  checkpoint: 'CP2',
  resume: 'p5_escadaria',
  skip: 'p6_juramento',
  async enter(env) {
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    if (env.via === 'skip' || env.via === 'resume') {
      await cancelCarTasks(env);
      await legionOps(env, posse, stepsFootOf(posse));
    }
    // Voltou depois de responder (caiu no juramento): a praça remontada e segue para o juramento.
    if ((await choiceOf(env.client, env.run.id, DECISION_PB.key)) !== null) return 'p6_juramento';
    await openDecision(env, DECISION_PB);
    env.ops.push(
      { op: 'objective', text: null },
      line('ademar', 'Ademar Sudré', LINES.ademarAguarda),
      line('fatima', 'Fátima Rezende', LINES.fatimaPrometeu, 'reclamar'),
      line('livia', 'Lívia Canto', LINES.liviaCumprir),
      line('nair', 'Nair Bastos', LINES.nairPorto),
      waitLines,
      promptOp(DECISION_PB),
    );
    return null;
  },
  async react(env, t) {
    if (t.kind !== 'choice' || t.promptId !== DECISION_PB.key) return null;
    return (await choose(env, DECISION_PB, t.option)) ? 'p6_juramento' : null;
  },
};

export const OATH_PROMPT = 'juramento';
export const OATH_OPTION = 'juro';

/**
 * P6: o juramento. Não tem pulo; só o "Juro." avança. O texto fica só no cartão (não na legenda), e o
 * cartão espera as falas da escadaria terminarem.
 */
const p6Juramento: StepDef = {
  id: 'p6_juramento',
  resume: 'p5_escadaria',
  async enter(env) {
    env.ops.push(waitLines, { op: 'prompt', prompt_id: OATH_PROMPT, title: 'Juramento', text: LINES.juramento, options: [{ id: OATH_OPTION, label: LINES.juro }] });
  },
  react: async (_env, t) => (t.kind === 'choice' && t.promptId === OATH_PROMPT && t.option === OATH_OPTION ? 'p6_jurado' : null),
};

/** Flag gravada no juramento (roteiro §4.2): o prólogo nunca se repete depois dela. */
export const PROLOGUE_DONE_FLAG = 'prologo_concluido';

/** CP3 (fim de P6): empossado (`prologo_concluido`). O discurso é a P-C. */
const p6Jurado: StepDef = {
  id: 'p6_jurado',
  checkpoint: 'CP3',
  resume: 'p6_jurado',
  skip: 'p7_relatorio',
  async enter(env) {
    if ((await flagOf(env.client, env.run.citizen_id, PROLOGUE_DONE_FLAG)) !== true) await setFlag(env, PROLOGUE_DONE_FLAG, true);
    if ((await choiceOf(env.client, env.run.id, DECISION_PC.key)) !== null) return 'p7_saida';
    await openDecision(env, DECISION_PC);
    if (env.via === 'advance') {
      env.ops.push(
        line(undefined, 'Governador', LINES.juro),
        line('ademar', 'Ademar Sudré', LINES.ademarEmpossado, 'saudacao'),
      );
    }
    env.ops.push(waitLines, promptOp(DECISION_PC));
    return null;
  },
  async react(env, t) {
    if (t.kind !== 'choice' || t.promptId !== DECISION_PC.key) return null;
    return (await choose(env, DECISION_PC, t.option)) ? 'p7_saida' : null;
  },
};

/** O Palácio Estadual: o lugar único `palacio` (fachada de Rockford Hills, palace.ts), o mesmo da escolta e da ponte. */
async function palace(client: PoolClient): Promise<Place> {
  const sql = 'SELECT id, code, name, x, y, z, heading FROM places WHERE id = $1';
  type Row = { id: string; code: string | null; name: string; x: number; y: number; z: number; heading: number | null };
  let r = (await client.query<Row>(sql, [PALACE_PLACE_ID])).rows[0];
  if (!r) {
    await ensurePalacePlace(client);
    r = (await client.query<Row>(sql, [PALACE_PLACE_ID])).rows[0];
  }
  if (!r) throw new Error('prólogo: Palácio Estadual (places.palacio) ausente');
  return { id: r.id, code: r.code ?? 'palacio', name: 'Palácio Estadual', coords: { x: r.x, y: r.y, z: r.z }, heading: r.heading ?? 0 };
}

/** Sem embarque em 4 min reais, o relatório vem por telefone e o governador vai por conta própria. */
export const P7_BOARD_MAX_S = 240;

/** P7, saída: o Carlos encosta atrás da multidão para levar o governador ao gabinete. */
const p7Saida: StepDef = {
  id: 'p7_saida',
  resume: 'p7_relatorio',
  skip: 'p7_relatorio',
  async enter(env) {
    const posse = await place(env.client, PROLOGUE_PLACES.posse);
    const to = await palace(env.client);
    await cancelCarTasks(env);
    env.ops.push({ op: 'clear', mode: 'when_hidden' }, line(undefined, 'Roberto', LINES.robertoGabinete));
    const drop = await place(env.client, PROLOGUE_PLACES.dropoff);
    if (!(await planCar(env, drop, drop.coords, to, to.coords))) {
      car(env).no_car = true;
      return 'p7_relatorio';
    }
    env.ops.push({ op: 'objective', text: 'Vá até o carro', coords: drop.coords, radius_m: 8 });
    return null;
  },
  async react(env, t) {
    if (t.kind !== 'tick') return null;
    const d = car(env);
    const st = await taskStatus(env, d.pickup_task_id);
    if (st === 'completed') return 'p7_relatorio';
    if (st === 'failed' || st === 'cancelled' || st === null || t.elapsedS >= P7_BOARD_MAX_S) {
      await cancelCarTasks(env);
      d.no_car = true;
      return 'p7_relatorio';
    }
    return null;
  },
};

/** Capítulo 1 começa ao entrar no gabinete (roteiro P7). */
export const CHAPTER_FLAG = 'capitulo';

async function reachOffice(env: StepEnv): Promise<Next> {
  await setFlag(env, CHAPTER_FLAG, 1);
  return 'complete';
}

/** As flags que o prólogo grava (o reiniciar desfaz todas). */
export const PROLOGUE_FLAGS = [PROLOGUE_DONE_FLAG, CHAPTER_FLAG, 'porto_promessa', 'tom_discurso'] as const;

/**
 * Governador que já existia (legacy) ou história pulada (skip_all): fica empossado e no capítulo 1,
 * como quem terminou, sem as decisões (não escolheu nada).
 */
async function markDone(env: StepEnv): Promise<void> {
  if ((await flagOf(env.client, env.run.citizen_id, PROLOGUE_DONE_FLAG)) !== true) await setFlag(env, PROLOGUE_DONE_FLAG, true);
  if ((await flagOf(env.client, env.run.citizen_id, CHAPTER_FLAG)) == null) await setFlag(env, CHAPTER_FLAG, 1);
}

/** P7: a Helena lê o relatório de transição (no carro, ou por telefone); a Denise manda abrir o /governo. */
const p7Relatorio: StepDef = {
  id: 'p7_relatorio',
  resume: 'p7_relatorio',
  async enter(env) {
    const d = car(env);
    if (env.via === 'skip' || env.via === 'resume') {
      await cancelCarTasks(env);
      d.no_car = true;
    }
    const to = await palace(env.client);
    const report = await (env.services.transitionReport ?? basicTransitionReport)(env.client, env.at);
    const helena = d.no_car ? 'Helena Prado (telefone)' : 'Helena Prado';
    env.ops.push(
      line(undefined, helena, LINES.helenaRelatorio),
      ...report.map((text) => line(undefined, helena, text)),
      line(undefined, d.no_car ? DENISE_PHONE : 'Denise Amorim', LINES.deniseGoverno),
      { op: 'objective', text: 'Chegar ao Palácio Estadual', coords: to.coords, radius_m: 15 },
    );
  },
  async react(env, t) {
    const to = await palace(env.client);
    if (t.kind === 'position') return dist2d(t.coords, to.coords) <= ARRIVE_RADIUS_M ? reachOffice(env) : null;
    if (t.kind === 'tick' && (await taskStatus(env, car(env).drive_task_id)) === 'completed') return reachOffice(env);
    return null;
  },
};

export const PROLOGUE_DEF: StoryDef = {
  story: PROLOGUE,
  first: p1Estacionamento.id,
  steps: Object.fromEntries(
    [p1Estacionamento, p1Carro, p2Porta, p2Embarcado, p3Comboio, p4Legion, p5Escadaria, p6Juramento, p6Jurado, p7Saida, p7Relatorio].map((s) => [s.id, s]),
  ),
  // Reiniciar (teste do admin): a tentativa nova começa sem as flags da anterior (story_flags é só
  // acréscimo: o valor vigente passa a ser null) e sem os efeitos pendentes dela (skipped, motivo restart).
  async reset(env) {
    for (const key of PROLOGUE_FLAGS) {
      if ((await flagOf(env.client, env.run.citizen_id, key)) != null) await setFlag(env, key, null);
    }
    const skipped = await skipPendingEffects(env, 'restart');
    if (skipped > 0) env.log.info({ run_id: env.run.id, skipped }, 'prólogo: reiniciar descartou os efeitos pendentes da tentativa anterior');
  },
  legacy: markDone,
  async finish(env, status, trigger) {
    await cancelCarTasks(env);
    if (status === 'skipped' && trigger !== 'restart') await markDone(env);
    env.ops.push(
      { op: 'clear', mode: status === 'skipped' ? 'now' : 'when_hidden' },
      { op: 'objective', text: null },
      { op: 'ambient', peds: 1, vehicles: 1 },
      // O P7 termina com a entrada no gabinete (a ponte leva pela fachada, com fade; sem a ponte de locais, não faz nada).
      ...(status === 'completed' ? [{ op: 'enter_palace' as const }] : []),
      { op: 'fade', dir: 'in', ms: 500 },
    );
  },
};
