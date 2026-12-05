import type { Logger } from 'pino';
import type { CommandType, EventPayload } from '../../bridge/contract.js';
import type { EnqueueInput } from '../../commands/outbox.js';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { Pool, PoolClient } from '../../db.js';

type Db = Pool | PoolClient;
import type { EventHandlerRegistry } from '../../events/registry.js';
import { GOVERNOR_OFFICE } from '../government/staff.js';
import {
  sceneDoneSeq,
  STORY_CAPABILITY,
  type EnterVia,
  type Next,
  type SceneStatus,
  type StepEnv,
  type StoryDef,
  type StoryRun,
  type StoryServices,
  type Trigger,
} from './types.js';

type Enqueue = <T extends CommandType>(input: EnqueueInput<T>) => void;
type Log = Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;

interface Ctx {
  client: PoolClient;
  at: Date;
  causedBy: string;
  enqueue: Enqueue;
  log: Log;
}

/** Encadeamentos seguidos (enter que devolve outro passo) por gatilho: evita laço numa definição errada. */
const MAX_CHAIN = 5;

const RUN_COLUMNS = `r.id, r.story, r.citizen_id, r.attempt, r.status, r.step, r.step_seq, r.step_entered_virtual,
  r.step_entered_at, r.checkpoint, r.data, c.qbox_citizenid`;

/**
 * Motor de cenas (roteiro v1 §10.4). Roda nas transações de evento e de tick: lê a história em curso
 * do jogador com FOR UPDATE, aplica o gatilho no passo atual e, quando muda de passo, grava a transição
 * e manda a cena do passo novo (story.scene, chave `story:<run>:<seq>`: reprocessar não duplica).
 */
export class StoryRunner {
  constructor(
    private readonly deps: {
      def: StoryDef;
      services: StoryServices;
      logger: Log;
      /** Idade máxima (s reais) do player.position para o jogador contar como online no tick. */
      positionTtlS: number;
    },
  ) {}

  get story(): string {
    return this.deps.def.story;
  }

  register(opts: { events: EventHandlerRegistry; ticks: TickRegistry }): void {
    const story = this.story;
    opts.events.on('player.loaded', `story:${story}:loaded`, async (event, ctx) => {
      const at = await vtOf(ctx.client, event.virtual_time);
      await this.onPlayerLoaded({ client: ctx.client, at, causedBy: ctx.causedBy, enqueue: ctx.enqueueCommand, log: ctx.log }, event.payload.citizenid);
    });
    opts.events.on('player.position', `story:${story}:position`, async (event, ctx) => {
      const at = await vtOf(ctx.client, event.virtual_time);
      await this.onPosition({ client: ctx.client, at, causedBy: ctx.causedBy, enqueue: ctx.enqueueCommand, log: ctx.log }, event.payload);
    });
    opts.events.on('story.signal', `story:${story}:signal`, async (event, ctx) => {
      if (event.payload.story !== story) return;
      const at = await vtOf(ctx.client, event.virtual_time);
      await this.onSignal({ client: ctx.client, at, causedBy: ctx.causedBy, enqueue: ctx.enqueueCommand, log: ctx.log }, event.payload);
    });
    opts.ticks.register('fast', `story:${story}`, async (ctx) => {
      await this.tick({ client: ctx.client, at: ctx.virtualTime, causedBy: ctx.causedBy, enqueue: ctx.enqueueCommand, log: ctx.log });
    });
  }

  /**
   * Login: o personagem que virou governador NESTE evento começa a história; quem já era governador
   * fica como legacy (não refaz); a história em curso retoma no passo do último checkpoint.
   */
  async onPlayerLoaded(ctx: Ctx, qboxCitizenid: string): Promise<void> {
    const citizen = await governorCitizen(ctx.client, qboxCitizenid);
    if (!citizen) return;
    const last = await this.lastRun(ctx.client, citizen);
    if (last?.status === 'active') {
      const step = this.deps.def.steps[last.step];
      await this.transition(ctx, last, step?.resume ?? this.deps.def.first, 'resume', 'resume');
      return;
    }
    if (last) return;
    const boundNow = await ctx.client.query(
      `SELECT 1 FROM mandate_events WHERE kind = 'holder_bound' AND caused_by = $1 AND detail->>'holder_citizen_id' = $2 LIMIT 1`,
      [ctx.causedBy, citizen],
    );
    if ((boundNow.rowCount ?? 0) === 0) {
      const legacy = await this.insertRun(ctx, citizen, 1, 'legacy');
      await this.deps.def.legacy?.(this.env(ctx, legacy, 'start'));
      ctx.log.info({ citizen_id: citizen, story: this.story }, 'história: governador já existia; não refaz o prólogo');
      return;
    }
    const run = await this.insertRun(ctx, citizen, 1, 'active');
    await this.enter(ctx, run, this.deps.def.first, 'start', 'start', 0);
  }

  async onPosition(ctx: Ctx, p: EventPayload<'player.position'>): Promise<void> {
    const run = await this.activeRunByQbox(ctx.client, p.citizenid, false);
    if (!run) return;
    await this.react(ctx, run, { kind: 'position', coords: p.coords, inVehicle: p.in_vehicle_net_id !== undefined });
  }

  async onSignal(ctx: Ctx, p: EventPayload<'story.signal'>): Promise<void> {
    if (p.kind === 'restart') {
      // Teste do admin: encerra a que estiver em curso e começa outra tentativa do zero.
      const citizen = await governorCitizen(ctx.client, p.citizenid);
      if (!citizen) {
        ctx.log.warn({ story: this.story }, 'história: reiniciar pedido para quem não é governador; ignorado');
        return;
      }
      const last = await this.lastRun(ctx.client, citizen);
      if (last?.status === 'active') await this.finish(ctx, last, 'skipped', 'restart');
      const run = await this.insertRun(ctx, citizen, (last?.attempt ?? 0) + 1, 'active');
      await this.deps.def.reset?.(this.env(ctx, run, 'start'));
      await this.enter(ctx, run, this.deps.def.first, 'restart', 'start', 0);
      return;
    }
    const run = await this.activeRunByQbox(ctx.client, p.citizenid, false);
    if (!run) return;
    // Sinal de outra tentativa (cena antiga ainda na tela): ignora.
    if (p.run_id !== undefined && p.run_id !== run.id) return;
    if (p.kind === 'scene_done') {
      // A cena rodou até o fim no cliente: o passo pode avançar pela posição (revisão do PR 115, B4).
      const prev = sceneDoneSeq(run);
      if (p.seq === undefined || p.seq > run.step_seq || p.seq <= prev) return;
      run.data = { ...run.data, scene_done_seq: p.seq };
      await ctx.client.query('UPDATE story_runs SET data = $2::jsonb, updated_at = now() WHERE id = $1', [run.id, JSON.stringify(run.data)]);
      return;
    }
    if (p.kind === 'skip_all') {
      await this.finish(ctx, run, 'skipped', 'skip_all');
      return;
    }
    if (p.kind === 'skip') {
      const to = this.deps.def.steps[run.step]?.skip;
      if (!to) {
        ctx.log.info({ run_id: run.id, step: run.step }, 'história: passo sem pulo; ignorado');
        return;
      }
      await this.transition(ctx, run, to, 'skip', 'skip');
      return;
    }
    await this.react(ctx, run, { kind: 'choice', promptId: p.prompt_id!, option: p.option! });
  }

  /** Tick rápido: gatilhos de tempo e de estado das tarefas, só com o jogador online. */
  async tick(ctx: Ctx): Promise<void> {
    const { rows } = await ctx.client.query<StoryRun & { elapsed_s: number }>(
      `SELECT ${RUN_COLUMNS}, extract(epoch FROM now() - r.step_entered_at)::float8 AS elapsed_s
         FROM story_runs r JOIN citizens c ON c.id = r.citizen_id
        WHERE r.story = $1 AND r.status = 'active' AND c.qbox_citizenid IS NOT NULL
          AND EXISTS (SELECT 1 FROM world_events e
                       WHERE e.type = 'player.position' AND e.payload->>'citizenid' = c.qbox_citizenid
                         AND e.received_at > now() - make_interval(secs => $2))
        ORDER BY r.id
        FOR UPDATE OF r SKIP LOCKED`,
      [this.story, this.deps.positionTtlS],
    );
    for (const r of rows) {
      const { elapsed_s, ...run } = r;
      await this.react(ctx, run, { kind: 'tick', elapsedS: elapsed_s, now: new Date() });
    }
  }

  // -------------------------------------------------------------------------

  private async react(ctx: Ctx, run: StoryRun, t: Trigger): Promise<void> {
    const step = this.deps.def.steps[run.step];
    if (!step?.react) return;
    const env = this.env(ctx, run, 'advance');
    const next = await step.react(env, t);
    // Falas a mais dentro do mesmo passo (ex.: Roberto repetindo): outra cena com chave própria.
    const extra = env.ops.length > 0 ? `:${t.kind}:${Number(run.data['emits'] ?? 0) + 1}` : '';
    if (extra) env.data['emits'] = Number(run.data['emits'] ?? 0) + 1;
    await ctx.client.query('UPDATE story_runs SET data = $2::jsonb, updated_at = now() WHERE id = $1', [run.id, JSON.stringify(env.data)]);
    run.data = env.data;
    this.emit(ctx, run, run.step, run.step_seq, env.ops, `story:${run.id}:${run.step_seq}${extra}`);
    if (next === 'complete') await this.finish(ctx, run, 'completed', t.kind);
    else if (next) await this.transition(ctx, run, next, t.kind === 'position' ? 'arrived' : t.kind, 'advance');
  }

  /** Muda de passo: step_seq + 1, transição e a cena do passo novo. */
  private async transition(ctx: Ctx, run: StoryRun, to: string, trigger: string, via: EnterVia, depth = 0): Promise<void> {
    const seq = run.step_seq + 1;
    await this.enter(ctx, run, to, trigger, via, seq, depth);
  }

  private async enter(ctx: Ctx, run: StoryRun, to: string, trigger: string, via: EnterVia, seq: number, depth = 0): Promise<void> {
    const step = this.deps.def.steps[to];
    if (!step) throw new Error(`história ${this.story}: passo desconhecido ${to}`);
    const { rows } = await ctx.client.query<{ step_entered_at: Date; checkpoint: string | null }>(
      `UPDATE story_runs SET step = $2, step_seq = $3, step_entered_virtual = $4, step_entered_at = now(),
              checkpoint = coalesce($5, checkpoint), updated_at = now()
        WHERE id = $1 RETURNING step_entered_at, checkpoint`,
      [run.id, to, seq, ctx.at, step.checkpoint ?? null],
    );
    await ctx.client.query(
      `INSERT INTO story_transitions (run_id, step_seq, from_step, to_step, trigger, checkpoint, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [run.id, seq, seq === 0 ? null : run.step, to, trigger, step.checkpoint ?? null, ctx.causedBy, ctx.at],
    );
    run.step = to;
    run.step_seq = seq;
    run.step_entered_virtual = ctx.at;
    run.step_entered_at = rows[0]!.step_entered_at;
    run.checkpoint = rows[0]!.checkpoint;
    const env = this.env(ctx, run, via);
    const next = await step.enter(env);
    await ctx.client.query('UPDATE story_runs SET data = $2::jsonb WHERE id = $1', [run.id, JSON.stringify(env.data)]);
    run.data = env.data;
    // Pulo do admin e retomada cortam a cena que estiver rodando; o avanço normal entra na fila do cliente.
    this.emit(ctx, run, to, seq, env.ops, `story:${run.id}:${seq}`, via === 'skip' || via === 'resume');
    ctx.log.info({ run_id: run.id, story: this.story, step: to, seq, trigger, via, caused_by: ctx.causedBy }, 'história: passo');
    if (next === 'complete') await this.finish(ctx, run, 'completed', 'chain');
    else if (next) {
      if (depth >= MAX_CHAIN) throw new Error(`história ${this.story}: encadeamento demais a partir de ${to}`);
      await this.transition(ctx, run, next, 'chain', via === 'start' ? 'advance' : via, depth + 1);
    }
  }

  private async finish(ctx: Ctx, run: StoryRun, status: 'completed' | 'skipped', trigger: string): Promise<void> {
    const env = this.env(ctx, run, 'advance');
    await this.deps.def.finish(env, status, trigger);
    const seq = run.step_seq + 1;
    await ctx.client.query(
      `UPDATE story_runs SET status = $2, step_seq = $3, data = $4::jsonb, finished_at = now(), updated_at = now() WHERE id = $1`,
      [run.id, status, seq, JSON.stringify(env.data)],
    );
    await ctx.client.query(
      `INSERT INTO story_transitions (run_id, step_seq, from_step, to_step, trigger, checkpoint, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, $7)`,
      [run.id, seq, run.step, status, trigger, ctx.causedBy, ctx.at],
    );
    run.status = status;
    run.step_seq = seq;
    this.emit(ctx, run, run.step, seq, env.ops, `story:${run.id}:${seq}`);
    ctx.log.info({ run_id: run.id, story: this.story, status, trigger, caused_by: ctx.causedBy }, 'história: encerrada');
  }

  private emit(ctx: Ctx, run: StoryRun, step: string, seq: number, ops: StepEnv['ops'], key: string, cut = false): void {
    if (ops.length === 0) return;
    ctx.enqueue({
      type: 'story.scene',
      payload: { to_citizenid: run.qbox_citizenid, story: this.story, run_id: run.id, step, seq, ...(cut ? { cut: true } : {}), ops },
      causedBy: ctx.causedBy,
      idempotencyKey: key,
    });
  }

  private env(ctx: Ctx, run: StoryRun, via: EnterVia): StepEnv {
    return {
      client: ctx.client,
      run,
      at: ctx.at,
      causedBy: ctx.causedBy,
      via,
      data: { ...run.data },
      ops: [],
      services: this.deps.services,
      sceneStatus: () => sceneStatus(ctx.client, `story:${run.id}:${run.step_seq}`),
      enqueue: ctx.enqueue,
      log: ctx.log,
    };
  }

  private async insertRun(ctx: Ctx, citizenId: string, attempt: number, status: 'active' | 'legacy'): Promise<StoryRun> {
    const first = this.deps.def.first;
    const { rows } = await ctx.client.query<{ id: string }>(
      `INSERT INTO story_runs (story, citizen_id, attempt, status, step, step_seq, step_entered_virtual, caused_by, finished_at)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, CASE WHEN $4 = 'active' THEN NULL ELSE now() END)
       RETURNING id`,
      [this.story, citizenId, attempt, status, first, ctx.at, ctx.causedBy],
    );
    const id = rows[0]!.id;
    if (status === 'legacy') {
      await ctx.client.query(
        `INSERT INTO story_transitions (run_id, step_seq, from_step, to_step, trigger, checkpoint, caused_by, virtual_time)
         VALUES ($1, 0, NULL, 'legacy', 'legacy', NULL, $2, $3)`,
        [id, ctx.causedBy, ctx.at],
      );
    }
    const run = await this.runById(ctx.client, id);
    return run!;
  }

  private async lastRun(client: PoolClient, citizenId: string): Promise<StoryRun | null> {
    const { rows } = await client.query<StoryRun>(
      `SELECT ${RUN_COLUMNS} FROM story_runs r JOIN citizens c ON c.id = r.citizen_id
        WHERE r.story = $1 AND r.citizen_id = $2 ORDER BY r.attempt DESC LIMIT 1 FOR UPDATE OF r`,
      [this.story, citizenId],
    );
    return rows[0] ?? null;
  }

  private async activeRunByQbox(client: PoolClient, qbox: string, skipLocked: boolean): Promise<StoryRun | null> {
    const { rows } = await client.query<StoryRun>(
      `SELECT ${RUN_COLUMNS} FROM citizens c JOIN story_runs r ON r.citizen_id = c.id
        WHERE c.qbox_citizenid = $1 AND r.story = $2 AND r.status = 'active'
        FOR UPDATE OF r${skipLocked ? ' SKIP LOCKED' : ''}`,
      [qbox, this.story],
    );
    return rows[0] ?? null;
  }

  private async runById(client: PoolClient, id: string): Promise<StoryRun | null> {
    const { rows } = await client.query<StoryRun>(`SELECT ${RUN_COLUMNS} FROM story_runs r JOIN citizens c ON c.id = r.citizen_id WHERE r.id = $1`, [id]);
    return rows[0] ?? null;
  }
}

/** Cidadão do jogador que é o titular do mandato de governador (reservado ao jogador, não encerrado). */
async function governorCitizen(client: PoolClient, qbox: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT c.id FROM citizens c JOIN mandates m ON m.holder_citizen_id = c.id
      WHERE c.qbox_citizenid = $1 AND c.kind = 'player' AND m.office_code = $2 AND m.status <> 'ended'
      LIMIT 1`,
    [qbox, GOVERNOR_OFFICE],
  );
  return rows[0]?.id ?? null;
}

/** Como terminou a story.scene de chave `key` (o resultado da ponte fica em result.data). */
export async function sceneStatus(client: PoolClient, key: string): Promise<SceneStatus> {
  const { rows } = await client.query<{ status: string; shown: boolean | null }>(
    `SELECT status, (result->'data'->>'shown')::boolean AS shown FROM bridge_commands WHERE idempotency_key = $1`,
    [key],
  );
  const r = rows[0];
  if (!r) return 'none';
  if (r.status === 'pending') return 'pending';
  return r.status === 'ok' && r.shown === true ? 'shown' : 'missed';
}

async function vtOf(client: PoolClient, vt: Date | null): Promise<Date> {
  return vt ?? (await client.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock WHERE id')).rows[0]!.v;
}

/** Portão do boot: com o prólogo ligado e a ponte sem `story`, um alerta por boot (o prólogo não começa). */
export async function ensureStorySupport(db: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(STORY_CAPABILITY)) return true;
  await db.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('story.unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: STORY_CAPABILITY })],
  );
  return false;
}
