// Prólogo "A Posse", parte (a) (roteiro v1 §4 P1–P2; LW_STORY_PROLOGUE_ENABLED): o personagem que vira
// governador no player.loaded entra na cena do estacionamento do tribunal (teleporte, terno, Roberto e
// seguranças como peds de cena, fala do Roberto); a primeira posição no estacionamento chama o carro
// oficial (busca do Carlos + ida à Legion Square, com a comitiva); o carro chegando abre a porta (Carlos
// fala por npc.say); sem embarque, Roberto repete a cada 30 s (até 3); o embarque é o CP1. Reconectar
// retoma no checkpoint; o admin pula a cena, encerra tudo ou reinicia (teste); quem já era governador
// fica como legacy e não refaz.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandPayloadSchemas, type SceneOp } from '../src/bridge/contract.js';
import { VirtualClock } from '../src/clock/clock.js';
import { TickRegistry } from '../src/clock/scheduler.js';
import { PgCommandNotifier } from '../src/commands/notifier.js';
import { CommandOutbox, enqueueCommand, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { bindPlayerGovernor, GovDriverStandby, GovEscort, govOptions, seedGovernment, seedGovernorStaff } from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { stableUuid } from '../src/domain/population/random.js';
import { ensureProloguePlaces, PROLOGUE_DEF, PROLOGUE_PLACES, StoryRunner } from '../src/domain/story/index.js';
import { along, arrivalOf, at, CROWD_TOTAL, curbOfPosse, northSide, stepsFootOf, vanOf, type Anchor } from '../src/domain/story/legionSquare.js';
import {
  ARRIVE_RETRIES_MAX,
  ARRIVE_RETRY_S,
  BOARD_REMINDERS_MAX,
  DISMOUNT_WAIT_S,
  ESCORT_RADIO,
  ESCORT_TIRED_AT_S,
  OPENING_DONE_WAIT_S,
  OPENING_MIN_S,
  DENISE_CALL_S, DENISE_PHONE, LEGION_AMBIENT, LINES, OBRA_AT_S, POSTO_AT_S, SET_PIECE_AHEAD_M, OATH_OPTION, OATH_PROMPT, LINES_WAIT_MAX_MS, PROLOGUE_FLAGS } from '../src/domain/story/prologue.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { registerReplayableHandlers } from '../src/events/replay-check.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { PALACE_PLACE_ID } from '../src/domain/government/palace.js';
import { TaskEngine } from '../src/tasks/TaskEngine.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const RULES = { thresholdACents: 200_000, thresholdBCents: 800_000, followDistanceM: 12 };
const CARLOS = SEED_IDS.citizens.carlos;
const GOVERNOR = 'QBXPROLOGO';
const OTHER = 'QBXOUTRO1';

interface Xyz {
  x: number;
  y: number;
  z: number;
}

interface World {
  db: TestDatabase;
  pool: Pool;
  clock: VirtualClock;
  notifier: PgCommandNotifier;
  events: EventHandlerRegistry;
  ticks: TickRegistry;
}

async function makeWorld(name: string): Promise<World> {
  const db = await createTestDatabase(name);
  const pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await seedGovernorStaff(pool, RULES);
  await ensureProloguePlaces(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  const clock = await VirtualClock.resume(pool, { scale: 1 });
  const notifier = new PgCommandNotifier(pool, logger);
  const outbox = new CommandOutbox({ pool, notifier, logger });
  const engine = new TaskEngine({ clock, logger });
  const events = new EventHandlerRegistry();
  const ticks = new TickRegistry();
  // A ordem do runtime: o vínculo do governador primeiro, depois o motor de tarefas e o prólogo.
  registerReplayableHandlers(events, { gov: { enabled: true } });
  engine.register({ events, outbox, ticks });
  new GovDriverStandby({ cfg: { enabled: true, maxEtaS: 60, timeScale: 1 }, logger }).register({ ticks, tasks: engine });
  const escort = new GovEscort({ clock, logger, capabilities: ['escort'] });
  new StoryRunner({ def: PROLOGUE_DEF, services: { tasks: engine, escort, talk: true, timeScale: 1 }, logger, positionTtlS: 30 }).register({ events, ticks });
  return { db, pool, clock, notifier, events, ticks };
}

let w: World;

async function ingest(type: string, payload: Record<string, unknown>, world = w): Promise<string> {
  const id = randomUUID();
  const r = await ingestEvents({ pool: world.pool, registry: world.events, logger, clock: world.clock }, [
    { id, type, occurred_at: new Date().toISOString(), payload } as never,
  ]);
  expect(r.rejected).toEqual([]);
  return id;
}

/** Roda o tick rápido do prólogo (só ele), com os comandos gravados no fim, como o agendador. */
async function tick(world = w): Promise<void> {
  const h = world.ticks.handlersFor('fast').find((x) => x.name === 'story:prologo')!;
  await withTransaction(world.pool, async (client) => {
    const pending: EnqueueInput[] = [];
    await h.fn({
      client,
      kind: 'fast',
      tickNo: 1n,
      virtualTime: await world.clock.peek(client),
      causedBy: `tick:fast:${randomUUID()}`,
      enqueueCommand: (i) => pending.push(i as EnqueueInput),
      log: logger,
    });
    for (const i of pending) await enqueueCommand(client, i);
  });
}

interface RunRow {
  id: string;
  status: string;
  step: string;
  step_seq: number;
  checkpoint: string | null;
  attempt: number;
  data: Record<string, unknown>;
}

/** Valores gravados da flag, em ordem (o vigente é o último). */
async function flagRows(key: string, world = w): Promise<unknown[]> {
  return (
    await world.pool.query<{ value: unknown }>(
      `SELECT f.value FROM story_flags f JOIN citizens c ON c.id = f.citizen_id WHERE c.qbox_citizenid = $1 AND f.key = $2 ORDER BY f.id`,
      [GOVERNOR, key],
    )
  ).rows.map((r) => r.value);
}

async function run(qbox = GOVERNOR, world = w): Promise<RunRow | undefined> {
  return (
    await world.pool.query<RunRow>(
      `SELECT r.id, r.status, r.step, r.step_seq, r.checkpoint, r.attempt, r.data FROM story_runs r JOIN citizens c ON c.id = r.citizen_id
        WHERE c.qbox_citizenid = $1 ORDER BY r.attempt DESC LIMIT 1`,
      [qbox],
    )
  ).rows[0];
}

async function scenes(runId: string, world = w): Promise<{ step: string; seq: number; ops: SceneOp[]; key: string }[]> {
  return (
    await world.pool.query<{ step: string; seq: number; ops: SceneOp[]; key: string }>(
      `SELECT payload->>'step' AS step, (payload->>'seq')::int AS seq, payload->'ops' AS ops, idempotency_key AS key FROM bridge_commands
        WHERE type = 'story.scene' AND payload->>'run_id' = $1 ORDER BY (payload->>'seq')::int, bridge_commands.seq`,
      [runId],
    )
  ).rows;
}

const lines = (ops: SceneOp[]) => ops.flatMap((o) => (o.op === 'line' ? [o.text] : []));
const opsOf = <K extends SceneOp['op']>(ops: SceneOp[], k: K) => ops.filter((o): o is Extract<SceneOp, { op: K }> => o.op === k);

async function placeXyz(code: string, world = w): Promise<Xyz & { heading: number }> {
  return (await world.pool.query<Xyz & { heading: number }>('SELECT x, y, z, heading FROM places WHERE code = $1', [code])).rows[0]!;
}

async function taskStatus(id: string): Promise<string> {
  return (await w.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [id])).rows[0]!.status;
}

/** Resultado da ponte para a cena de chave `key` (como o POST de resultado grava). */
async function finishScene(key: string, status: 'ok' | 'failed', data: Record<string, unknown>, detail: string | null = null): Promise<void> {
  await w.pool.query(
    `UPDATE bridge_commands SET status = $2, completed_at = now(), result = $3::jsonb WHERE idempotency_key = $1`,
    [key, status, JSON.stringify({ status, detail, data, reported_at: new Date().toISOString(), source: 'bridge' })],
  );
}

/** O cliente avisou que a cena `seq` rodou até o fim (story.signal scene_done). */
async function sceneDone(runId: string, seq: number, world = w): Promise<void> {
  await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'scene_done', seq }, world);
}

/** A cena de chave `key` corta a que está rodando no cliente (pulo do admin, retomada)? */
async function cutOf(key: string, world = w): Promise<boolean> {
  return (await world.pool.query<{ cut: boolean | null }>(`SELECT (payload->>'cut')::boolean AS cut FROM bridge_commands WHERE idempotency_key = $1`, [key])).rows[0]!.cut === true;
}

/** Recua a entrada no passo (o relógio real da cena), sem mudar o passo. */
async function age(runId: string, seconds: number): Promise<void> {
  await w.pool.query(`UPDATE story_runs SET step_entered_at = now() - make_interval(secs => $2) WHERE id = $1`, [runId, seconds]);
}

beforeAll(async () => {
  w = await makeWorld('prologo');
});

afterAll(async () => {
  await w?.notifier.close();
  await w?.db.drop();
});

describe('prólogo A Posse (a): estacionamento do tribunal até o embarque', () => {
  let runId = '';
  let pickup = '';
  let drive = '';

  it('personagem que vira governador no login começa no estacionamento: teleporte, terno, Roberto e seguranças, fade de 3 s', async () => {
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 });
    const r = (await run())!;
    expect(r).toMatchObject({ status: 'active', step: 'p1_estacionamento', step_seq: 0, checkpoint: null, attempt: 1 });
    runId = r.id;
    const s = await scenes(runId);
    expect(s).toHaveLength(1);
    expect(s[0]!.key).toBe(`story:${runId}:0`);
    const ops = s[0]!.ops;
    const parking = await placeXyz(PROLOGUE_PLACES.parking);
    expect(opsOf(ops, 'teleport')[0]!.coords).toEqual({ x: parking.x, y: parking.y, z: parking.z });
    // primeira troca da tentativa: a ponte guarda a roupa de antes e grava o terno
    expect(opsOf(ops, 'outfit')).toEqual([{ op: 'outfit', preset: 'governor_suit', backup: true, persist: true }]);
    expect(s[0]!.seq).toBe(0);
    expect(opsOf(ops, 'actors')[0]!.actors.map((a) => a.id)).toEqual(['roberto', 'seg_1', 'seg_2']);
    expect(opsOf(ops, 'actors')[0]!.actors.map((a) => a.name)).toEqual(['Roberto', 'Tavares', 'Segurança']);
    // a tela escurece ANTES de os peds nascerem e clareia depois (3 s, roteiro P1)
    const order = ops.map((o) => o.op);
    expect(order.indexOf('fade')).toBeLessThan(order.indexOf('actors'));
    expect(opsOf(ops, 'fade').at(-1)).toEqual({ op: 'fade', dir: 'in', ms: 3000 });
    expect(lines(ops)).toEqual([LINES.robertoBomDia]);
    const tr = (await w.pool.query('SELECT step_seq, from_step, to_step, trigger FROM story_transitions WHERE run_id = $1', [runId])).rows;
    expect(tr).toEqual([{ step_seq: 0, from_step: null, to_step: 'p1_estacionamento', trigger: 'start' }]);
  });

  it('a abertura não se repete: cena pendente ou aceita fica (o cliente espera a criação do personagem); só a perdida volta, no máximo 2 vezes', async () => {
    // jogador online (posição recente), longe do estacionamento: ainda criando o personagem
    await ingest('player.position', { citizenid: GOVERNOR, coords: { x: 0, y: 0, z: 70 }, heading: 0 });
    await age(runId, ARRIVE_RETRY_S + 5);
    await tick();
    expect(await scenes(runId)).toHaveLength(1);
    // jogador offline quando a cena chegou (shown:false): volta, ainda guardando a roupa de antes
    await finishScene(`story:${runId}:0`, 'ok', { shown: false }, 'player_offline');
    await tick();
    let s = await scenes(runId);
    expect(s.map((x) => [x.step, x.seq])).toEqual([
      ['p1_estacionamento', 0],
      ['p1_estacionamento', 1],
    ]);
    expect(opsOf(s[1]!.ops, 'outfit')).toEqual([{ op: 'outfit', preset: 'governor_suit', backup: true, persist: true }]);
    // sem resposta do cliente (failed): volta mais uma vez
    await finishScene(s[1]!.key, 'failed', {}, 'client_timeout');
    await age(runId, ARRIVE_RETRY_S + 5);
    await tick();
    s = await scenes(runId);
    expect(s).toHaveLength(3);
    // aceita pelo cliente: nada a reenviar, por mais que o jogador demore na criação
    await finishScene(s[2]!.key, 'ok', { shown: true });
    await age(runId, ARRIVE_RETRY_S * 4);
    await tick();
    expect(await scenes(runId)).toHaveLength(3);
    const r = (await run())!;
    expect(r).toMatchObject({ step: 'p1_estacionamento', step_seq: 2 });
    expect(r.data['arrive_retries']).toBe(ARRIVE_RETRIES_MAX);
  });

  it('outro jogador (não governador) não entra na história', async () => {
    await ingest('player.loaded', { citizenid: OTHER, name: 'Outro', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 });
    expect(await run(OTHER)).toBeUndefined();
  });

  it('B4: a posição no estacionamento não corta a abertura: só avança com a cena do P1 terminada no cliente e o tempo mínimo no passo', async () => {
    const parking = await placeXyz(PROLOGUE_PLACES.parking);
    const atParking = { citizenid: GOVERNOR, coords: { x: parking.x + 1, y: parking.y, z: parking.z }, heading: 0 };
    // logo depois do teleporte: a abertura ainda roda no cliente (sem scene_done), o passo fica
    await age(runId, 2);
    await ingest('player.position', atParking);
    expect((await run())!.step).toBe('p1_estacionamento');
    await age(runId, OPENING_DONE_WAIT_S - 5);
    await ingest('player.position', atParking);
    expect((await run())!.step).toBe('p1_estacionamento');
    // aviso de uma cena anterior, de outra tentativa ou de um passo que ainda não veio não vale
    await sceneDone(runId, 1);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: randomUUID(), kind: 'scene_done', seq: 2 });
    await sceneDone(runId, 9);
    expect((await run())!.data['scene_done_seq']).toBe(1);
    await ingest('player.position', atParking);
    expect((await run())!.step).toBe('p1_estacionamento');
    // a abertura terminou, mas o passo acabou de começar: ainda fica
    await sceneDone(runId, 2);
    await age(runId, OPENING_MIN_S - 3);
    await ingest('player.position', atParking);
    const r = (await run())!;
    expect(r).toMatchObject({ step: 'p1_estacionamento', step_seq: 2 });
    expect(r.data['scene_done_seq']).toBe(2);
    // o terno foi gravado pela cena que terminou: aplicado
    expect(r.data['suit_seq']).toBe(2);
    // o avanço normal não corta nada no cliente
    expect(await cutOf(`story:${runId}:2`)).toBe(false);
  });

  it('posição longe não avança; a primeira posição no estacionamento chama o carro oficial (busca do Carlos + Legion Square + comitiva)', async () => {
    await age(runId, OPENING_MIN_S + 1);
    await ingest('player.position', { citizenid: GOVERNOR, coords: { x: 0, y: 0, z: 70 }, heading: 0 });
    expect((await run())!.step).toBe('p1_estacionamento');
    const parking = await placeXyz(PROLOGUE_PLACES.parking);
    await ingest('player.position', { citizenid: GOVERNOR, coords: { x: parking.x + 1, y: parking.y, z: parking.z }, heading: 0 });
    const r = (await run())!;
    expect(r.step).toBe('p1_carro');
    pickup = r.data['pickup_task_id'] as string;
    drive = r.data['drive_task_id'] as string;
    const tasks = (
      await w.pool.query<{ id: string; type: string; status: string; assignee_citizen_id: string; dest: string | null }>(
        `SELECT t.id, t.type, t.status, t.assignee_citizen_id, coalesce(t.params->'pickup'->>'code', t.params->'destination'->>'code') AS dest
           FROM tasks t WHERE t.id = ANY($1::uuid[]) ORDER BY t.chain_seq`,
        [[pickup, drive]],
      )
    ).rows;
    expect(tasks.map((t) => [t.type, t.assignee_citizen_id, t.dest])).toEqual([
      ['PICKUP_PLAYER', CARLOS, PROLOGUE_PLACES.parking],
      ['DRIVE_TO', CARLOS, PROLOGUE_PLACES.dropoff],
    ]);
    expect(tasks[1]!.status).toBe('pending');
    // a comitiva da chamada direta (decisão derivada do passo da história)
    const mc = await w.pool.query('SELECT 1 FROM motorcades WHERE decision_id = $1', [stableUuid(`story:${runId}:${r.step_seq}`)]);
    expect(mc.rowCount).toBe(1);
    const s = await scenes(runId);
    expect(s.at(-1)!.step).toBe('p1_carro');
    expect(lines(s.at(-1)!.ops)).toEqual([LINES.robertoCarro, LINES.segArea]);
    expect(await cutOf(s.at(-1)!.key)).toBe(false);
  });

  it('o carro chega: o Carlos fala pelo npc.say e o segurança pede para entrar', async () => {
    await ingest('player.position', { citizenid: GOVERNOR, coords: await placeXyz(PROLOGUE_PLACES.parking), heading: 0 });
    await tick();
    expect((await run())!.step).toBe('p1_carro');
    await w.pool.query(`UPDATE tasks SET status = 'arrived', updated_at = now() WHERE id = $1`, [pickup]);
    await tick();
    const r = (await run())!;
    expect(r.step).toBe('p2_porta');
    const say = (await w.pool.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM bridge_commands WHERE type = 'npc.say' AND idempotency_key LIKE $1`, [`story:${runId}:%`])).rows;
    expect(say.map((x) => x.payload)).toEqual([
      { npc_citizen_id: CARLOS, to_citizenid: GOVERNOR, text: LINES.carlosBomDia, tone: 'saudacao', speaker_name: 'Carlos' },
    ]);
    const last = (await scenes(runId)).at(-1)!;
    expect(lines(last.ops)).toEqual([LINES.segCabeca]);
    expect(opsOf(last.ops, 'objective')[0]!.text).toBe('Entre no carro');
  });

  it('sem embarque, Roberto repete o pedido a cada 30 s, no máximo 3 vezes', async () => {
    const before = (await scenes(runId)).length;
    await tick();
    expect(await scenes(runId)).toHaveLength(before);
    for (let i = 1; i <= BOARD_REMINDERS_MAX + 1; i++) {
      await age(runId, 31 * i);
      await tick();
    }
    const after = await scenes(runId);
    expect(after.slice(before).map((s) => lines(s.ops))).toEqual(Array(BOARD_REMINDERS_MAX).fill([LINES.robertoRepete]));
    // cada repetição tem chave própria (reprocessar o tick não duplica)
    expect(new Set(after.map((s) => s.key)).size).toBe(after.length);
    expect((await run())!.step).toBe('p2_porta');
  });

  it('o embarque (busca concluída) é o CP1: os peds de cena somem fora da vista e o comboio sai (P3)', async () => {
    await w.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [pickup]);
    await tick();
    const r = (await run())!;
    expect(r).toMatchObject({ step: 'p3_comboio', checkpoint: 'CP1' });
    const last = (await scenes(runId)).at(-1)!;
    expect(last.step).toBe('p2_embarcado');
    expect(last.ops[0]).toEqual({ op: 'clear', mode: 'when_hidden' });
    expect(opsOf(last.ops, 'teleport')).toEqual([]);
    expect(opsOf(last.ops, 'objective')[0]!.text).toBe('A caminho da posse');
    // quem fala da ida é o Carlos, ao volante (o Roberto fica no estacionamento)
    expect(lines(last.ops)).toEqual([]);
    const say = (await w.pool.query<{ text: string }>(`SELECT payload->>'text' AS text FROM bridge_commands WHERE type = 'npc.say' AND idempotency_key = $1`, [
      `story:${runId}:${r.step_seq - 1}:say`, // a fala é do p2_embarcado (o comboio vem encadeado)
    ])).rows;
    expect(say).toEqual([{ text: LINES.carlosAcaminho }]);
    expect((await run())!.data).toMatchObject({ suit_seq: 2, scene_done_seq: 2 });
  });

  it('reconectar retoma no CP1: corte para a chegada à posse, sem o carro (a ida é cancelada)', async () => {
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 });
    const r = (await run())!;
    expect(r).toMatchObject({ status: 'active', step: 'p4_legion', checkpoint: 'CP1', attempt: 1 });
    expect(await taskStatus(drive)).toBe('cancelled');
    const last = (await scenes(runId)).at(-1)!;
    expect(last.step).toBe('p4_legion');
    expect(opsOf(last.ops, 'outfit')).toHaveLength(1);
    const posse = await placeXyz(PROLOGUE_PLACES.posse);
    const tp = opsOf(last.ops, 'teleport')[0]!;
    expect(Math.hypot(tp.coords.x - posse.x, tp.coords.y - posse.y)).toBeCloseTo(18, 0);
    // na retomada o terno só é vestido (nem guarda de novo a roupa, nem grava outra vez)
    expect(opsOf(last.ops, 'outfit')).toEqual([{ op: 'outfit', preset: 'governor_suit' }]);
    // a retomada corta o que estiver na tela
    expect(await cutOf(last.key)).toBe(true);
    const tr = (await w.pool.query<{ to_step: string; trigger: string }>('SELECT to_step, trigger FROM story_transitions WHERE run_id = $1 ORDER BY step_seq DESC LIMIT 2', [runId])).rows;
    expect(tr).toEqual([
      { to_step: 'p4_legion', trigger: 'chain' },
      { to_step: 'p2_embarcado', trigger: 'resume' },
    ]);
  });

  it('sinal de outra tentativa é ignorado; encerrar (skip_all) fecha a história, e o próximo login não refaz', async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: randomUUID(), kind: 'skip_all' });
    expect((await run())!.status).toBe('active');
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'skip_all' });
    const r = (await run())!;
    expect(r.status).toBe('skipped');
    const last = (await scenes(runId)).at(-1)!;
    expect(last.ops).toEqual([
      { op: 'clear', mode: 'now' },
      { op: 'objective', text: null },
      { op: 'ambient', peds: 1, vehicles: 1 },
      { op: 'fade', dir: 'in', ms: 500 },
    ]);
    // história pulada: fica empossado e no capítulo 1, sem decisões
    expect(await flagRows('prologo_concluido')).toEqual([true]);
    expect(await flagRows('capitulo')).toEqual([1]);
    expect(await flagRows('tom_discurso')).toEqual([]);
    const n = (await scenes(runId)).length;
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 });
    expect(await scenes(runId)).toHaveLength(n);
    expect((await run())!.attempt).toBe(1);
    // a linha encerrada não muda mais (guarda da 0049)
    await expect(w.pool.query(`UPDATE story_runs SET step = 'p1_carro' WHERE id = $1`, [runId])).rejects.toMatchObject({ code: '23001' });
  });

  it('reiniciar (admin, teste) abre outra tentativa do zero; pular vai de CP em CP, e o juramento não pula', async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', kind: 'restart' });
    const r = (await run())!;
    expect(r).toMatchObject({ status: 'active', step: 'p1_estacionamento', attempt: 2 });
    expect(r.id).not.toBe(runId);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: r.id, kind: 'skip' });
    expect(await run()).toMatchObject({ step: 'p4_legion', checkpoint: 'CP1' });
    const last = (await scenes(r.id)).at(-1)!;
    expect(opsOf(last.ops, 'teleport')).toHaveLength(1);
    // tentativa nova pulada antes do estacionamento: a primeira troca dela ainda guarda e grava
    expect(opsOf(last.ops, 'outfit')).toEqual([{ op: 'outfit', preset: 'governor_suit', backup: true, persist: true }]);
    // o pulo do admin corta a abertura que estiver rodando
    expect(await cutOf(last.key)).toBe(true);
    // P4 pula para o CP2 (a escadaria) e a escadaria para o juramento
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: r.id, kind: 'skip' });
    expect(await run()).toMatchObject({ step: 'p5_escadaria', checkpoint: 'CP2' });
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: r.id, kind: 'skip' });
    const s = (await run())!;
    expect(s).toMatchObject({ step: 'p6_juramento', checkpoint: 'CP2' });
    // o juramento não pula: o sinal é ignorado
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: r.id, kind: 'skip' });
    expect((await run())!.step_seq).toBe(s.step_seq);
    // reiniciar de novo encerra a tentativa em curso como pulada
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', kind: 'restart' });
    const statuses = (
      await w.pool.query<{ attempt: number; status: string }>(
        `SELECT r.attempt, r.status FROM story_runs r JOIN citizens c ON c.id = r.citizen_id WHERE c.qbox_citizenid = $1 ORDER BY r.attempt`,
        [GOVERNOR],
      )
    ).rows;
    expect(statuses).toEqual([
      { attempt: 1, status: 'skipped' },
      { attempt: 2, status: 'skipped' },
      { attempt: 3, status: 'active' },
    ]);
  });

  it('reiniciar pedido por quem não é governador é ignorado', async () => {
    await ingest('story.signal', { citizenid: OTHER, story: 'prologo', kind: 'restart' });
    expect(await run(OTHER)).toBeUndefined();
  });
});

describe('prólogo A Posse (b) e (c): comboio, Legion Square, escadaria, juramento, decisões e relatório', () => {
  let b: World;
  let runId = '';
  let posse: Anchor;

  const pos = (coords: Xyz) => ingest('player.position', { citizenid: GOVERNOR, coords, heading: 0 }, b);
  const ageB = (seconds: number) => b.pool.query(`UPDATE story_runs SET step_entered_at = now() - make_interval(secs => $2) WHERE id = $1`, [runId, seconds]);
  const last = async () => (await scenes(runId, b)).at(-1)!;
  const effects = async (world: World, key: string) =>
    (
      await world.pool.query<{ choice: string; status: string; effects: unknown }>(
        `SELECT e.choice, e.status, e.effects FROM story_decision_effects e JOIN story_decisions d ON d.id = e.decision_id
          WHERE d.run_id = $1 AND e.decision_key = $2`,
        [runId, key],
      )
    ).rows;
  const flags = async (world: World, key: string) =>
    (await world.pool.query<{ value: unknown }>(`SELECT f.value FROM story_flags f JOIN citizens c ON c.id = f.citizen_id WHERE c.qbox_citizenid = $1 AND f.key = $2 ORDER BY f.id`, [GOVERNOR, key])).rows.map((r) => r.value);
  /** A ida chegou ao desembarque com o jogador dentro: arrived -> in_progress (tasks/stateMachine). */
  const driveArrived = (id: unknown) => b.pool.query(`UPDATE tasks SET status = 'in_progress', updated_at = now() WHERE id = $1`, [id]);
  const driveStatus = async (id: unknown) => (await b.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [id])).rows[0]?.status;
  /** O jogador desceu do carro: player_left_vehicle -> completed. */
  const driveLeft = (id: unknown) => b.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [id]);
  /** Do restart ao comboio (P3), com o jogador no carro. */
  const toConvoy = async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', kind: 'restart' }, b);
    runId = (await run(GOVERNOR, b))!.id;
    await openingDone(0);
    await pos(await placeXyz(PROLOGUE_PLACES.parking, b));
    const r = (await run(GOVERNOR, b))!;
    await b.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [r.data['pickup_task_id']]);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p3_comboio');
    await ingest('player.position', { citizenid: GOVERNOR, coords: { x: 0, y: 0, z: 70 }, heading: 0, in_vehicle_net_id: 77 }, b);
    return r.data['drive_task_id'];
  };
  /** A abertura do P1 rodou até o fim no cliente e o passo já durou o mínimo (B4 do PR 115). */
  const openingDone = async (seq: number) => {
    await sceneDone(runId, seq, b);
    await ageB(OPENING_MIN_S + 1);
  };

  beforeAll(async () => {
    b = await makeWorld('prologo_b');
    const p = await placeXyz(PROLOGUE_PLACES.posse, b);
    posse = { coords: { x: p.x, y: p.y, z: p.z }, heading: p.heading };
  });

  afterAll(async () => {
    await b?.notifier.close();
    await b?.db.drop();
  });

  it('do embarque ao comboio: a ida é até o meio-fio atrás da multidão; a Denise liga depois de uns segundos', async () => {
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, b);
    runId = (await run(GOVERNOR, b))!.id;
    await openingDone(0);
    await pos(await placeXyz(PROLOGUE_PLACES.parking, b));
    const r = (await run(GOVERNOR, b))!;
    const drive = (await b.pool.query<{ dest: Xyz }>(`SELECT params->'destination'->'coords' AS dest FROM tasks WHERE id = $1`, [r.data['drive_task_id']])).rows[0]!;
    expect(drive.dest).toEqual(curbOfPosse(posse));
    await b.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [r.data['pickup_task_id']]);
    await tick(b);
    expect(await run(GOVERNOR, b)).toMatchObject({ step: 'p3_comboio', checkpoint: 'CP1' });
    const n = (await scenes(runId, b)).length;
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n);
    await ageB(DENISE_CALL_S + 1);
    await tick(b);
    const call = await last();
    expect(call.step).toBe('p3_comboio');
    expect(opsOf(call.ops, 'line').map((l) => [l.name, l.text])).toEqual([
      [DENISE_PHONE, LINES.deniseImproviso],
      [DENISE_PHONE, LINES.deniseOtavio],
    ]);
    // uma ligação só
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n + 1);
    // longe da praça, o comboio segue
    await pos({ x: 0, y: 0, z: 70 });
    expect((await run(GOVERNOR, b))!.step).toBe('p3_comboio');
    // perto da praça AINDA no carro: a praça não monta em volta do carro andando
    await ingest('player.position', { citizenid: GOVERNOR, coords: posse.coords, heading: 0, in_vehicle_net_id: 77 }, b);
    expect((await run(GOVERNOR, b))!.step).toBe('p3_comboio');
  });

  it('pelo caminho: o posto sem combustível e a obra parada, montados à frente do carro, com o comentário do Carlos', async () => {
    await ageB(POSTO_AT_S + 1);
    await tick(b);
    const posto = opsOf((await last()).ops, 'set_piece');
    expect(posto).toEqual([
      { op: 'set_piece', id: 'p3_posto', kit: 'posto_fechado', ahead_m: SET_PIECE_AHEAD_M, say: { name: 'Carlos', text: LINES.carlosPosto, tone: 'neutro' } },
    ]);
    const n = (await scenes(runId, b)).length;
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n);
    // a escolta cansada (roteiro P3): o rádio pede rendição e o Carlos comenta, uma vez
    await ageB(ESCORT_TIRED_AT_S + 1);
    await tick(b);
    expect(opsOf((await last()).ops, 'line').map((l) => [l.name, l.text, l.tone])).toEqual([
      [ESCORT_RADIO, LINES.escoltaRadio, 'neutro'],
      ['Carlos', LINES.carlosEscolta, 'reclamar'],
    ]);
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n + 1);
    await ageB(OBRA_AT_S + 1);
    await tick(b);
    const s = await last();
    expect(opsOf(s.ops, 'set_piece').map((o) => [o.id, o.kit, o.say?.text])).toEqual([['p3_obra', 'obra_parada', LINES.carlosObra]]);
    commandPayloadSchemas['story.scene'].parse({ to_citizenid: GOVERNOR, story: 'prologo', run_id: runId, step: s.step, seq: s.seq, ops: s.ops });
    expect((await run(GOVERNOR, b))!.step).toBe('p3_comboio');
  });

  it('a ida chega: Legion Square com 60 na multidão (32/11/17), a vaia ao norte, os deputados por partido e o elenco', async () => {
    const r = (await run(GOVERNOR, b))!;
    const drive = r.data['drive_task_id'];
    // B6 do PR 116: na chegada a ida fica in_progress com o jogador dentro (completed só quando ele desce)
    await driveArrived(drive);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p4_legion');
    // sentado, a ida não é cancelada (cancelar desmaterializaria o carro com ele dentro)
    expect(await driveStatus(drive)).toBe('in_progress');
    const s = await last();
    expect(s.step).toBe('p4_legion');
    // o payload passa no contrato (modelos, ids, limites)
    commandPayloadSchemas['story.scene'].parse({ to_citizenid: GOVERNOR, story: 'prologo', run_id: runId, step: s.step, seq: s.seq, ops: s.ops });
    const order = s.ops.map((o) => o.op);
    // chegou sentado no carro: a praça monta com ele no carro parado no desembarque (sem teleporte)
    expect(order.slice(0, 3)).toEqual(['fade', 'clear', 'ambient']);
    expect(opsOf(s.ops, 'teleport')).toEqual([]);
    expect(order.lastIndexOf('actors')).toBeLessThan(order.lastIndexOf('fade'));
    // no avanço normal o terno já está no corpo
    expect(opsOf(s.ops, 'outfit')).toEqual([]);
    const [crowd, stage] = opsOf(s.ops, 'actors').map((o) => o.actors);
    expect(crowd).toHaveLength(CROWD_TOTAL);
    const kind = (id: string) => id.split('_')[1];
    expect(crowd!.filter((a) => kind(a.id) === 'clap')).toHaveLength(32);
    expect(crowd!.filter((a) => kind(a.id) === 'boo')).toHaveLength(11);
    expect(crowd!.filter((a) => kind(a.id) === 'film')).toHaveLength(17);
    // a vaia vaia de verdade: todos com placa (protest); ninguém do sindicato comemora
    expect(crowd!.filter((a) => kind(a.id) === 'boo').every((a) => a.anim === 'protest')).toBe(true);
    expect(crowd!.some((a) => a.anim === 'sign')).toBe(false);
    // menos gente comum na praça e a van da rádio, montados com a tela escura (antes do fade-in)
    const amb = opsOf(s.ops, 'ambient')[0]!;
    expect(amb).toMatchObject({ peds: LEGION_AMBIENT.peds, vehicles: LEGION_AMBIENT.vehicles, clear: { radius_m: LEGION_AMBIENT.clearRadiusM } });
    const van = opsOf(s.ops, 'set_piece').find((o) => o.id === 'p4_van')!;
    expect(van).toMatchObject({ kit: 'van_radio', coords: vanOf(posse).coords });
    expect(order.indexOf('ambient')).toBeLessThan(order.lastIndexOf('fade'));
    expect(order.indexOf('set_piece')).toBeLessThan(order.lastIndexOf('fade'));
    const north = northSide(posse);
    expect(crowd!.filter((a) => kind(a.id) === 'boo').every((a) => Math.sign(along(posse, a.coords).right) === north)).toBe(true);
    // o corredor fica livre
    expect(crowd!.every((a) => Math.abs(along(posse, a.coords).right) >= 3 - 0.01)).toBe(true);
    const dbDeputies = (
      await b.pool.query<{ party_code: string }>(
        `SELECT m.party_code FROM mandates m WHERE m.office_code LIKE 'state.deputy.%' AND m.status = 'active' AND m.holder_citizen_id IS NOT NULL`,
      )
    ).rows;
    expect(dbDeputies.length).toBeGreaterThan(0);
    const deps = stage!.filter((a) => a.id.startsWith('dep_'));
    expect(deps).toHaveLength(Math.min(dbDeputies.length, 30));
    expect(deps.every((a) => a.name?.startsWith('Dep. '))).toBe(true);
    expect(stage!.filter((a) => !a.id.startsWith('dep_')).map((a) => a.id)).toEqual([
      'ademar',
      'dora',
      'livia',
      'fatima',
      'otavio',
      'juvenal',
      'nair',
      'roberto',
      'seg_1',
      'seg_2',
    ]);
    const ids = [...crowd!, ...stage!].map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    // a escolta cansada: um dos seguranças da chegada sem fôlego
    expect(stage!.find((a) => a.id === 'seg_2')!.anim).toBe('tired');
    // o objetivo é descer do carro; o Roberto e a caminhada esperam
    expect(lines(s.ops)).toEqual([]);
    expect(opsOf(s.ops, 'objective')).toEqual([{ op: 'objective', text: 'Desça do carro', coords: curbOfPosse(posse), radius_m: 10 }]);
    // dentro do carro, nada muda
    const n = (await scenes(runId, b)).length;
    await ingest('player.position', { citizenid: GOVERNOR, coords: curbOfPosse(posse), heading: 0, in_vehicle_net_id: 77 }, b);
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n);
    // desceu: Roberto pela esquerda, a caminhada e o objetivo da escadaria (sem teleporte)
    await driveLeft(drive);
    await pos(curbOfPosse(posse));
    const walk = await last();
    expect(walk.step).toBe('p4_legion');
    expect(walk.ops.map((o) => o.op)).toEqual(['line', 'walk', 'objective']);
    expect(lines(walk.ops)).toEqual([LINES.robertoEsquerda]);
    expect(opsOf(walk.ops, 'walk')[0]!.actor).toBe('roberto');
    expect(opsOf(walk.ops, 'objective')[0]).toMatchObject({ text: 'Caminhe até a escadaria', coords: stepsFootOf(posse) });
  });

  it('o Otávio fala baixo quando o jogador passa pela primeira fila (uma vez); o pé da escadaria é o CP2', async () => {
    const n = (await scenes(runId, b)).length;
    await pos(at(posse, -14, -1));
    expect(await scenes(runId, b)).toHaveLength(n);
    await pos(at(posse, -8, -1));
    const s = await last();
    expect(opsOf(s.ops, 'line').map((l) => [l.actor, l.text])).toEqual([['otavio', LINES.otavioCompromissos]]);
    await pos(at(posse, -6, -1));
    expect(await scenes(runId, b)).toHaveLength(n + 1);
    expect((await run(GOVERNOR, b))!.step).toBe('p4_legion');
    await pos(at(posse, -1, 0.5));
    expect(await run(GOVERNOR, b)).toMatchObject({ step: 'p5_escadaria', checkpoint: 'CP2' });
    const stairs = await last();
    expect(opsOf(stairs.ops, 'teleport')).toEqual([]);
    expect(opsOf(stairs.ops, 'line').map((l) => [l.actor, l.text])).toEqual([
      ['ademar', LINES.ademarAguarda],
      ['fatima', LINES.fatimaPrometeu],
      ['livia', LINES.liviaCumprir],
      ['nair', LINES.nairPorto],
    ]);
  });

  it('a P-B fecha a escadaria: as falas, a espera da fila de falas e o cartão do Porto Livre com três opções', async () => {
    const stairs = await last();
    const order = stairs.ops.map((o) => o.op);
    // o cartão só vem quando a fila de falas e legendas esvazia (não num tempo fixo)
    expect(order.slice(-2)).toEqual(['wait_lines', 'prompt']);
    expect(order.indexOf('wait_lines')).toBeGreaterThan(order.lastIndexOf('line'));
    expect(opsOf(stairs.ops, 'wait_lines')[0]!.max_ms).toBe(LINES_WAIT_MAX_MS);
    const prompt = opsOf(stairs.ops, 'prompt')[0]!;
    expect(prompt.prompt_id).toBe('p_b');
    expect(prompt.options.map((o) => o.id)).toEqual(['sim', 'duvida', 'silencio']);
    // a escadaria não anda sozinha: espera a resposta
    await ageB(120);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p5_escadaria');
  });

  it('a resposta à Nair grava a decisão, a flag porto_promessa e os efeitos (uma vez); vem o juramento: texto só no cartão, depois das falas, e só "Juro." (sem pulo)', async () => {
    const choice = (prompt_id: string, option: string) => ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'choice', prompt_id, option }, b);
    await choice('p_b', 'talvez');
    expect((await run(GOVERNOR, b))!.step).toBe('p5_escadaria');
    await choice('p_b', 'duvida');
    const r = (await run(GOVERNOR, b))!;
    expect(r.step).toBe('p6_juramento');
    const dec = (await b.pool.query<{ choice: string; n: number }>(`SELECT choice, jsonb_array_length(options) AS n FROM story_decisions WHERE run_id = $1 AND key = 'p_b'`, [runId])).rows;
    expect(dec).toEqual([{ choice: 'duvida', n: 3 }]);
    expect(await flags(b, 'porto_promessa')).toEqual(['duvida']);
    // cartão antigo respondido de novo: ignorado
    await choice('p_b', 'sim');
    expect(await flags(b, 'porto_promessa')).toEqual(['duvida']);
    expect(await effects(b, 'p_b')).toEqual([{ choice: 'duvida', status: 'pending', effects: { sindicato_porto: 'alerta' } }]);
    const s = await last();
    expect(s.ops).toEqual([
      { op: 'wait_lines', max_ms: LINES_WAIT_MAX_MS },
      { op: 'prompt', prompt_id: OATH_PROMPT, title: 'Juramento', text: LINES.juramento, options: [{ id: OATH_OPTION, label: 'Juro.' }] },
    ]);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'skip' }, b);
    await choice('outro', OATH_OPTION);
    expect((await run(GOVERNOR, b))!.step_seq).toBe(r.step_seq);
  });

  it('"Juro." é o CP3 e grava prologo_concluido; o discurso é a P-C, e a escolha grava tom_discurso', async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'choice', prompt_id: OATH_PROMPT, option: OATH_OPTION }, b);
    expect(await run(GOVERNOR, b)).toMatchObject({ status: 'active', step: 'p6_jurado', checkpoint: 'CP3' });
    expect(await flags(b, 'prologo_concluido')).toEqual([true]);
    const s = await last();
    expect(lines(s.ops)).toEqual([LINES.juro, LINES.ademarEmpossado]);
    const prompt = opsOf(s.ops, 'prompt')[0]!;
    expect(prompt.prompt_id).toBe('p_c');
    // o cartão do discurso vem depois do "Juro." e da declaração do Ademar (fila vazia)
    expect(s.ops.map((o) => o.op).slice(-2)).toEqual(['wait_lines', 'prompt']);
    expect(prompt.options.map((o) => o.id)).toEqual(['obras', 'seguranca', 'contas']);
    expect(prompt.options.every((o) => o.label.length <= 120)).toBe(true);
    // o cartão não promete número que ninguém aplica; "contas" diz orçamento mais apertado
    expect(prompt.options.some((o) => /[+-]\d/.test(o.label))).toBe(false);
    expect(prompt.options.find((o) => o.id === 'contas')!.label).toContain('orçamento mais apertado');
    expect(prompt.options.find((o) => o.id === 'contas')!.label).toContain('a Helena ganha força');
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'choice', prompt_id: 'p_c', option: 'contas' }, b);
    expect((await run(GOVERNOR, b))!.step).toBe('p7_saida');
    expect(await flags(b, 'tom_discurso')).toEqual(['contas']);
    const eff = (await b.pool.query<{ effects: unknown }>(`SELECT o->'effects' AS effects FROM story_decisions d, jsonb_array_elements(d.options) o WHERE d.run_id = $1 AND d.key = 'p_c' AND o->>'id' = d.choice`, [runId])).rows[0]!;
    expect(eff.effects).toMatchObject({ aprovacao: { los_santos: -1 } });
    // os efeitos ficam numa tabela própria, uma linha por decisão, esperando quem os aplique
    expect(await effects(b, 'p_c')).toEqual([{ choice: 'contas', status: 'pending', effects: { orcamento: 'apertado', helena: 'forte', aprovacao: { los_santos: -1 } } }]);
    await expect(b.pool.query(`DELETE FROM story_decision_effects`)).rejects.toThrow(/não apaga/);
  });

  it('P7: o Carlos encosta atrás da multidão, a Helena lê o relatório no carro, e chegar ao gabinete abre o capítulo 1', async () => {
    const r = (await run(GOVERNOR, b))!;
    const legs = (
      await b.pool.query<{ type: string; at: Xyz }>(
        `SELECT type, coalesce(params->'pickup'->'coords', params->'destination'->'coords') AS at FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY chain_seq`,
        [[r.data['pickup_task_id'], r.data['drive_task_id']]],
      )
    ).rows;
    const hall = (await b.pool.query<Xyz>('SELECT x, y, z FROM places WHERE id = $1', [PALACE_PLACE_ID])).rows[0]!;
    expect(legs).toEqual([
      { type: 'PICKUP_PLAYER', at: curbOfPosse(posse) },
      { type: 'DRIVE_TO', at: { x: hall.x, y: hall.y, z: hall.z } },
    ]);
    expect(lines((await last()).ops)).toEqual([LINES.robertoGabinete]);
    await b.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [r.data['pickup_task_id']]);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p7_relatorio');
    const rep = await last();
    const said = opsOf(rep.ops, 'line').map((l) => [l.name, l.text]);
    expect(said[0]).toEqual(['Helena Prado', LINES.helenaRelatorio]);
    // a Helena fala como gente: o caixa numa frase, sem "três páginas" nem linha de planilha
    expect(said.some(([n, t]) => n === 'Helena Prado' && /caixa/.test(t ?? '') && /\$ [\d.]+/.test(t ?? ''))).toBe(true);
    expect(said.some(([, t]) => /páginas|: \$|saldo de [+-]/.test(t ?? ''))).toBe(false);
    expect(said.at(-1)).toEqual(['Denise Amorim', LINES.deniseGoverno]);
    expect(opsOf(rep.ops, 'objective')[0]!.text).toBe('Chegar ao Palácio Estadual');
    await tick(b);
    expect((await run(GOVERNOR, b))!.status).toBe('active');
    await b.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [r.data['drive_task_id']]);
    await tick(b);
    expect((await run(GOVERNOR, b))!.status).toBe('completed');
    expect(await flags(b, 'capitulo')).toEqual([1]);
    // chegou ao gabinete: a cena final leva o governador para dentro (a ponte tira do carro e faz o fade)
    expect((await last()).ops.map((o) => o.op)).toEqual(['clear', 'objective', 'ambient', 'enter_palace', 'fade']);
    const tr = (await b.pool.query<{ to_step: string; checkpoint: string | null }>('SELECT to_step, checkpoint FROM story_transitions WHERE run_id = $1 ORDER BY step_seq', [runId])).rows;
    expect(tr.map((t) => t.to_step)).toEqual([
      'p1_estacionamento',
      'p1_carro',
      'p2_embarcado',
      'p3_comboio',
      'p4_legion',
      'p5_escadaria',
      'p6_juramento',
      'p6_jurado',
      'p7_saida',
      'p7_relatorio',
      'completed',
    ]);
    expect(tr.flatMap((t) => (t.checkpoint ? [t.checkpoint] : []))).toEqual(['CP1', 'CP2', 'CP3']);
    const all = await scenes(runId, b);
    expect(all.at(-1)!.ops[0]).toEqual({ op: 'clear', mode: 'when_hidden' });
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, b);
    expect(await scenes(runId, b)).toHaveLength(all.length);
    expect((await run(GOVERNOR, b))!.attempt).toBe(1);
  });

  it('B5: reiniciar descarta os efeitos pendentes da tentativa anterior (skipped, motivo restart); a nova começa sem nenhum', async () => {
    const old = runId;
    const before = (
      await b.pool.query<{ status: string }>(`SELECT e.status FROM story_decision_effects e JOIN story_decisions d ON d.id = e.decision_id WHERE d.run_id = $1`, [old])
    ).rows;
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((e) => e.status === 'pending')).toBe(true);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', kind: 'restart' }, b);
    const fresh = (await run(GOVERNOR, b))!;
    expect(fresh.id).not.toBe(old);
    const after = (
      await b.pool.query<{ status: string; detail: Record<string, unknown>; applied_caused_by: string | null }>(
        `SELECT e.status, e.detail, e.applied_caused_by FROM story_decision_effects e JOIN story_decisions d ON d.id = e.decision_id WHERE d.run_id = $1`,
        [old],
      )
    ).rows;
    expect(after).toHaveLength(before.length);
    for (const e of after) {
      expect(e.status).toBe('skipped');
      expect(e.detail).toEqual({ reason: 'restart', next_run_id: fresh.id });
      expect(e.applied_caused_by).not.toBeNull();
    }
    // nada pendente para o governador; a linha não muda de novo (o gatilho da 0050)
    const pending = await b.pool.query(`SELECT 1 FROM story_decision_effects e JOIN citizens c ON c.id = e.citizen_id WHERE c.qbox_citizenid = $1 AND e.status = 'pending'`, [GOVERNOR]);
    expect(pending.rows).toEqual([]);
    await expect(
      b.pool.query(`UPDATE story_decision_effects e SET status = 'applied' FROM story_decisions d WHERE d.id = e.decision_id AND d.run_id = $1`, [old]),
    ).rejects.toThrow(/só a aplicação muda/);
    runId = fresh.id;
  });

  it('reconectar na escadaria (CP2) remonta a praça no pé da escadaria, de terno; já respondida, segue ao juramento', async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', kind: 'restart' }, b);
    const r = (await run(GOVERNOR, b))!;
    runId = r.id;
    // a tentativa nova começa sem as flags da anterior (o valor vigente vira null)
    for (const key of PROLOGUE_FLAGS) expect((await flags(b, key)).at(-1)).toBeNull();
    expect(await flags(b, 'prologo_concluido')).toEqual([true, null]);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'skip' }, b);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'skip' }, b);
    expect(await run(GOVERNOR, b)).toMatchObject({ step: 'p5_escadaria', checkpoint: 'CP2' });
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, b);
    expect(await run(GOVERNOR, b)).toMatchObject({ step: 'p5_escadaria', checkpoint: 'CP2' });
    const s = await last();
    expect(opsOf(s.ops, 'teleport')[0]!.coords).toEqual(stepsFootOf(posse));
    expect(opsOf(s.ops, 'outfit')).toHaveLength(1);
    expect(opsOf(s.ops, 'actors').map((o) => o.actors.length)[0]).toBe(CROWD_TOTAL);
    expect(lines(s.ops)).toContain(LINES.ademarAguarda);
    expect(opsOf(s.ops, 'prompt')[0]!.prompt_id).toBe('p_b');
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'choice', prompt_id: 'p_b', option: 'silencio' }, b);
    expect((await run(GOVERNOR, b))!.step).toBe('p6_juramento');
    // caiu no juramento: volta à escadaria remontada, sem perguntar de novo, e segue ao juramento
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, b);
    expect((await run(GOVERNOR, b))!.step).toBe('p6_juramento');
    const back = (await scenes(runId, b)).slice(-2);
    expect(back.map((x) => x.step)).toEqual(['p5_escadaria', 'p6_juramento']);
    expect(opsOf(back[0]!.ops, 'prompt')).toEqual([]);
    expect(opsOf(back[0]!.ops, 'teleport')).toHaveLength(1);
  });

  it('reconectar depois do "Juro." (CP3) só repete o cartão do discurso; pular vai ao relatório por telefone; chegar a pé encerra', async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'choice', prompt_id: OATH_PROMPT, option: OATH_OPTION }, b);
    expect(await run(GOVERNOR, b)).toMatchObject({ step: 'p6_jurado', checkpoint: 'CP3' });
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, b);
    const s = await last();
    expect(s.step).toBe('p6_jurado');
    // só o cartão (a espera da fila volta na hora: não há fala na fila)
    expect(s.ops.map((o) => o.op)).toEqual(['wait_lines', 'prompt']);
    // a flag do juramento é gravada uma vez por tentativa (a anterior foi desfeita no reiniciar)
    expect(await flags(b, 'prologo_concluido')).toEqual([true, null, true]);
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', run_id: runId, kind: 'skip' }, b);
    expect((await run(GOVERNOR, b))!.step).toBe('p7_relatorio');
    const rep = opsOf((await last()).ops, 'line');
    expect(rep[0]!.name).toBe('Helena Prado (telefone)');
    expect(rep.at(-1)!.name).toBe(DENISE_PHONE);
    // pular não aplica a escolha não feita
    expect((await b.pool.query(`SELECT 1 FROM story_decisions WHERE run_id = $1 AND key = 'p_c' AND choice IS NOT NULL`, [runId])).rowCount).toBe(0);
    const hall = (await b.pool.query<Xyz>('SELECT x, y, z FROM places WHERE id = $1', [PALACE_PLACE_ID])).rows[0]!;
    await pos({ x: hall.x + 300, y: hall.y, z: hall.z });
    expect((await run(GOVERNOR, b))!.status).toBe('active');
    await pos({ x: hall.x + 5, y: hall.y, z: hall.z });
    expect((await run(GOVERNOR, b))!.status).toBe('completed');
  });

  it('o carro fica pelo caminho: Roberto avisa uma vez e a chegada a pé à praça abre a P4', async () => {
    await ingest('story.signal', { citizenid: GOVERNOR, story: 'prologo', kind: 'restart' }, b);
    runId = (await run(GOVERNOR, b))!.id;
    await openingDone(0);
    await pos(await placeXyz(PROLOGUE_PLACES.parking, b));
    const r = (await run(GOVERNOR, b))!;
    await b.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = $1`, [r.data['pickup_task_id']]);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p3_comboio');
    await b.pool.query(`UPDATE tasks SET status = 'failed', finished_at = now(), updated_at = now() WHERE id = $1`, [r.data['drive_task_id']]);
    await tick(b);
    expect(lines((await last()).ops)).toEqual([LINES.robertoSemCarro]);
    const n = (await scenes(runId, b)).length;
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n);
    expect((await run(GOVERNOR, b))!.data['no_car']).toBe(true);
    await pos(at(posse, -30, 0));
    expect((await run(GOVERNOR, b))!.step).toBe('p4_legion');
    // chegou a pé: aparece no começo do corredor, já com a caminhada
    const s = await last();
    expect(opsOf(s.ops, 'teleport')[0]!.coords).toEqual(arrivalOf(posse));
    expect(lines(s.ops)).toEqual([LINES.robertoEsquerda]);
    expect(opsOf(s.ops, 'objective')[0]).toMatchObject({ text: 'Caminhe até a escadaria' });
  });

  it('sem descer do carro no desembarque em 45 s, a tela escurece e o jogador aparece fora dele', async () => {
    const drive = await toConvoy();
    await driveArrived(drive);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p4_legion');
    expect(opsOf((await last()).ops, 'objective')[0]).toMatchObject({ text: 'Desça do carro' });
    expect(await driveStatus(drive)).toBe('in_progress');
    const n = (await scenes(runId, b)).length;
    await ageB(DISMOUNT_WAIT_S - 5);
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n);
    await ageB(DISMOUNT_WAIT_S + 1);
    await tick(b);
    const s = await last();
    expect(s.ops.map((o) => o.op)).toEqual(['fade', 'teleport', 'fade', 'line', 'walk', 'objective']);
    expect(opsOf(s.ops, 'teleport')[0]!.coords).toEqual(arrivalOf(posse));
    expect(lines(s.ops)).toEqual([LINES.robertoEsquerda]);
    // o Otávio conta a partir da descida, não da chegada
    await tick(b);
    expect(await scenes(runId, b)).toHaveLength(n + 1);
  });

  it('desceu do carro sem posição nova: a ida completed (player_left_vehicle) também libera a caminhada', async () => {
    const drive = await toConvoy();
    await driveArrived(drive);
    await tick(b);
    expect(opsOf((await last()).ops, 'objective')[0]).toMatchObject({ text: 'Desça do carro' });
    const n = (await scenes(runId, b)).length;
    await driveLeft(drive);
    await tick(b);
    const s = await last();
    expect(await scenes(runId, b)).toHaveLength(n + 1);
    expect(s.ops.map((o) => o.op)).toEqual(['line', 'walk', 'objective']);
    expect(lines(s.ops)).toEqual([LINES.robertoEsquerda]);
  });

  it('a ida já completed no comboio (desceu antes da praça montar): aparece fora do carro, sem "Desça do carro"', async () => {
    const drive = await toConvoy();
    await driveLeft(drive);
    await tick(b);
    expect((await run(GOVERNOR, b))!.step).toBe('p4_legion');
    const s = await last();
    expect(opsOf(s.ops, 'teleport')[0]!.coords).toEqual(arrivalOf(posse));
    expect(opsOf(s.ops, 'objective')[0]).toMatchObject({ text: 'Caminhe até a escadaria' });
    expect(lines(s.ops)).toEqual([LINES.robertoEsquerda]);
  });
});

describe('prólogo A Posse (a): governador que já existia', () => {
  let legacy: World;

  beforeAll(async () => {
    legacy = await makeWorld('prologo_legacy');
  });

  afterAll(async () => {
    await legacy?.notifier.close();
    await legacy?.db.drop();
  });

  it('vinculado antes (fora deste login) fica como legacy: não refaz o prólogo, nenhuma cena', async () => {
    await legacy.pool.query(`INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Jogador', $1)`, [GOVERNOR]);
    const bound = await withTransaction(legacy.pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
    expect(bound.outcome).toBe('bound');
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, legacy);
    const r = (await run(GOVERNOR, legacy))!;
    expect(r).toMatchObject({ status: 'legacy', attempt: 1 });
    expect(await scenes(r.id, legacy)).toEqual([]);
    // já governava: fica empossado e no capítulo 1
    expect(await flagRows('prologo_concluido', legacy)).toEqual([true]);
    expect(await flagRows('capitulo', legacy)).toEqual([1]);
    await ingest('player.loaded', { citizenid: GOVERNOR, name: 'Jogador', phone_number: '', coords: { x: 0, y: 0, z: 70 }, heading: 0 }, legacy);
    expect((await legacy.pool.query('SELECT count(*)::int AS n FROM story_runs')).rows[0].n).toBe(1);
  });
});
