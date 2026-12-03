import { randomUUID } from 'node:crypto';
import { checkCommand, type BridgeRulesOptions } from './bridge-rules.js';
import { hasEntity, onCommand, onEvent, S, type EventOutcome, type PhysState } from './bridge-fsm.js';

/**
 * FakeBridge: simulador da lw_bridge (Lua/FiveM) para testes ponta a ponta do motor SEM FXServer.
 *
 * Fala o docs/CONTRACT.md (v0.2) por HTTP de verdade:
 *  - eventos: POST /v1/bridge/events em lote, reenviando até `accepted`/`duplicates`;
 *  - comandos: long-poll GET /v1/bridge/commands?after=<maior seq>&wait=<s>;
 *  - resultados: POST /v1/bridge/commands/{id}/result, com reenvio em erro de rede/5xx.
 *
 * Reproduz as garantias da ponte real (resources/[livingworld]/lw_bridge):
 *  - dedupe por id de comando: reentrega nunca reexecuta, só reenvia o MESMO resultado;
 *    o "journal" sobrevive a `restart()` (como o KVP do servidor), a memória não;
 *  - dinheiro idempotente por idempotency_key numa carteira Qbox falsa (`wallet`):
 *    player_offline não consome a chave; mesma chave devolve o resultado gravado;
 *  - depois de reiniciar começa com after=0 (o motor reentrega o que está pendente).
 *
 * O comportamento de cada comando é um ROTEIRO configurável (`script(type, fn)`): ok,
 * failed (com uncertain), rejected player_offline, atrasos, sem resposta (queda), resultado
 * duplicado ou divergente. Os roteiros físicos do Carlos (npc.*) usam `npcAutopilot()`.
 */

export interface WireCommand {
  seq: number;
  id: string;
  type: string;
  issued_at: string;
  deadline: string | null;
  payload: Record<string, unknown>;
}

export interface ResultBody {
  status: 'ok' | 'failed' | 'rejected';
  detail?: string;
  data?: Record<string, unknown>;
}

/** O que a ponte faz com um comando novo. */
export interface Plan {
  /** Resultado a reportar; `null` = nunca responde (simula ponte travada/caída no meio). */
  result: ResultBody | null;
  /** Espera antes de reportar (ms). */
  delayMs?: number;
  /** Quantas vezes manda o MESMO resultado (reenvio; o motor responde duplicate). Padrão 1. */
  repeat?: number;
  /** Depois do resultado, manda um resultado DIFERENTE (o motor deve responder 409). */
  divergent?: ResultBody;
  /** Eventos npc.entity.state etc. emitidos antes do resultado (roteiros físicos). */
  events?: { type: EventType; payload: Record<string, unknown> }[];
}

export type Script = (cmd: WireCommand, bridge: FakeBridge) => Plan | Promise<Plan>;

export type EventType =
  | 'player.loaded'
  | 'player.dropped'
  | 'player.position'
  | 'phone.message.inbound'
  | 'phone.call.inbound'
  | 'npc.entity.state';

export interface BridgeEvent {
  id: string;
  type: string;
  occurred_at: string;
  payload: Record<string, unknown>;
}

export interface EventsResponse {
  accepted: string[];
  duplicates: string[];
  rejected: { id: string | null; reason: string }[];
}

export interface ReportRecord {
  id: string;
  body: ResultBody & { reported_at: string };
  http: number;
  response: Record<string, unknown> | null;
}

export interface FakeBridgeOptions {
  baseUrl: string | (() => string);
  token: string;
  /** wait= do long-poll (s). Padrão 2 (testes). */
  pollWaitS?: number;
  /** Atraso entre tentativas em erro de rede/5xx (ms). Padrão 100. */
  retryMs?: number;
  /** Regras de validação da ponte real (bridge-rules.ts); `false` desliga (só para testar o motor sem elas). */
  rules?: BridgeRulesOptions | false;
  /** lw_deadline_grace_s da ponte (padrão 2). */
  deadlineGraceS?: number;
}

/** Carteira Qbox falsa: saldo por citizenid e chaves de idempotência aplicadas (KVP money:*). */
export class FakeWallet {
  readonly balances = new Map<string, number>();
  readonly online = new Set<string>();
  readonly applied = new Map<string, { fingerprint: string; result: ResultBody }>();
  /** Movimentos efetivos (para provar que nada foi cobrado duas vezes). */
  readonly moves: { key: string; citizenid: string; cents: number }[] = [];

  setPlayer(citizenid: string, cents: number, online = true): void {
    this.balances.set(citizenid, cents);
    if (online) this.online.add(citizenid);
    else this.online.delete(citizenid);
  }

  /** Mesma semântica da money_service da ponte (docs/CONTRACT.md §2, regras de dinheiro). */
  execute(kind: 'charge' | 'pay', p: Record<string, unknown>): ResultBody {
    const key = String(p.idempotency_key);
    const cid = String(p.citizenid);
    const cents = Number(p.amount_cents);
    const fingerprint = `${kind}|${cid}|${p.account}|${cents}`;
    const prev = this.applied.get(key);
    if (prev) {
      if (prev.fingerprint !== fingerprint) {
        return { status: 'rejected', detail: 'idempotency_key_conflict' };
      }
      return prev.result;
    }
    const field = kind === 'charge' ? 'charged' : 'paid';
    // offline: não consome a chave (o motor pode reenfileirar com a mesma chave). Usa o código do
    // contrato/motor (`player_offline`, classifyResult → retryable), igual à money_service.lua (#32).
    if (!this.online.has(cid)) return { status: 'rejected', detail: 'player_offline' };
    const balance = this.balances.get(cid) ?? 0;
    if (kind === 'charge' && balance < cents) {
      return { status: 'failed', detail: 'insufficient_funds', data: { [field]: false } };
    }
    this.balances.set(cid, balance + (kind === 'charge' ? -cents : cents));
    this.moves.push({ key, citizenid: cid, cents: kind === 'charge' ? -cents : cents });
    const result: ResultBody = { status: 'ok', data: { [field]: true } };
    this.applied.set(key, { fingerprint, result });
    return result;
  }
}

/** Tarefa em segundo plano de uma ponte já desligada (dispose): desiste em silêncio. */
export class BridgeDisposedError extends Error {
  constructor() {
    super('ponte desligada (dispose)');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FakeBridge {
  readonly wallet = new FakeWallet();
  /** Todos os comandos recebidos (inclusive reentregas), na ordem. */
  readonly received: WireCommand[] = [];
  /** Comandos executados de fato (o roteiro rodou). */
  readonly executed: WireCommand[] = [];
  readonly reports: ReportRecord[] = [];
  readonly eventResponses: EventsResponse[] = [];
  /** Journal persistente (sobrevive a restart, como o KVP): id -> resultado ou 'pending'. */
  readonly journal = new Map<string, ResultBody | 'pending'>();
  /** Comandos recusados pelas regras da ponte (bridge-rules.ts). */
  readonly rejectedByRules: { id: string; type: string; detail: string }[] = [];

  private maxSeq = 0;
  private running = false;
  /** dispose(): a ponte foi desligada de vez (fim do teste). Tarefas em segundo plano param de reenviar. */
  private disposed = false;
  /**
   * Erros das tarefas em segundo plano (execução de comandos, eventos do mundo físico). Ficam
   * registrados aqui em vez de virar Unhandled Rejection; um teste pode conferir que está vazio.
   */
  readonly backgroundErrors: unknown[] = [];
  private loop: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private readonly scripts = new Map<string, Script>();
  private readonly tasks = new Set<Promise<void>>();
  private generation = 0;
  /** Gerações derrubadas por restart({ crash: true }): o que estava em execução se perdeu. */
  private readonly crashed = new Set<number>();
  /** id -> geração que começou a executar (para saber se a execução morreu num crash). */
  private readonly startedIn = new Map<string, number>();
  /** Comandos físicos cuja execução se perdeu num reinício (reentrega -> bridge_restart). */
  readonly lostCommands = new Set<string>();
  private stateSeq = new Map<string, number>();
  /** Mundo físico simulado: FSM da ponte real por citizen_id (npc.* sem roteiro explícito). */
  readonly physical: PhysicalWorld = new PhysicalWorld(this);
  /** Usado pelo PhysicalWorld: o resultado só sai se a geração não caiu num crash. */
  isCrashed(gen: number): boolean {
    return this.crashed.has(gen);
  }

  constructor(private readonly opts: FakeBridgeOptions) {
    // Padrões: dinheiro pela carteira falsa; o resto sem roteiro responde como a ponte real.
    this.script('money.charge_player', (c) => ({ result: this.wallet.execute('charge', c.payload) }));
    this.script('money.pay_player', (c) => ({ result: this.wallet.execute('pay', c.payload) }));
  }

  get baseUrl(): string {
    return typeof this.opts.baseUrl === 'function' ? this.opts.baseUrl() : this.opts.baseUrl;
  }

  /** Define o roteiro de um tipo de comando. */
  script(type: string, fn: Script): this {
    this.scripts.set(type, fn);
    return this;
  }

  // -------------------------------------------------------------------------
  // Ciclo de vida
  // -------------------------------------------------------------------------
  start(): this {
    if (this.running) return this;
    this.running = true;
    this.abort = new AbortController();
    const gen = ++this.generation;
    this.loop = this.pollLoop(gen, this.abort.signal);
    return this;
  }

  /**
   * Desliga a ponte de vez (fim do teste): para o long-poll e faz as tarefas ainda em andamento
   * (resultados e eventos com reenvio) desistirem em vez de insistir contra um motor que já pode
   * ter sido encerrado. Use no afterEach/afterAll; para reinício use restart().
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  /** Para o long-poll. Com `drain`, espera os resultados em andamento terminarem. */
  async stop(opts: { drain?: boolean } = {}): Promise<void> {
    this.running = false;
    this.abort?.abort();
    await this.loop?.catch(() => undefined);
    this.loop = null;
    if (opts.drain) await Promise.allSettled([...this.tasks]);
  }

  /**
   * Reinício da ponte (`restart lw_bridge`): perde a memória (maior seq), mantém o journal e a
   * carteira (KVP do servidor) e volta com after=0 (o motor reentrega o que está pendente).
   *  - padrão: o que estava em execução termina e reporta (reinício "limpo");
   *  - `crash: true`: o que estava em execução se perde; na reentrega, a ponte responde
   *    failed "bridge_restart" sem reexecutar (como o journal da lw_bridge).
   */
  async restart(opts: { crash?: boolean } = {}): Promise<void> {
    if (opts.crash) this.crashed.add(this.generation);
    await this.stop();
    this.maxSeq = 0;
    // Qualquer reinício da lw_bridge apaga as entidades físicas (onResourceStop / limpeza no
    // start) e emite dematerialized {bridge_restart}; o físico em andamento se perde.
    await this.physical.reset();
    this.start();
  }

  // -------------------------------------------------------------------------
  // Eventos (ponte -> motor)
  // -------------------------------------------------------------------------
  event(type: EventType, payload: Record<string, unknown>, id: string = randomUUID()): BridgeEvent {
    return { id, type, occurred_at: new Date().toISOString(), payload };
  }

  /** POST /v1/bridge/events; reenvia em erro de rede/5xx (como a fila da ponte). */
  async sendEvents(events: BridgeEvent[], opts: { attempts?: number } = {}): Promise<EventsResponse> {
    // Padrão 300 × retryMs (30 s com 100 ms): cobre um reinício do motor sob carga.
    const attempts = opts.attempts ?? 300;
    for (let i = 0; ; i++) {
      if (this.disposed) throw new BridgeDisposedError();
      try {
        const res = await this.http('POST', '/v1/bridge/events', { events });
        if (res.status === 200) {
          const body = res.body as unknown as EventsResponse;
          this.eventResponses.push(body);
          return body;
        }
        if (res.status < 500) throw new Error(`eventos recusados: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('eventos recusados')) throw err;
      }
      if (i + 1 >= attempts) throw new Error('motor indisponível para eventos');
      await sleep(this.opts.retryMs ?? 100);
    }
  }

  /** Atalho: emite um evento e devolve a resposta do motor. */
  async emit(type: EventType, payload: Record<string, unknown>): Promise<{ event: BridgeEvent; response: EventsResponse }> {
    const event = this.event(type, payload);
    return { event, response: await this.sendEvents([event]) };
  }

  // Construtores de payload (CONTRACT §1, v0.2).
  static playerLoaded(p: { citizenid: string; name: string; phone_number?: string; coords?: Coords; heading?: number }) {
    return { phone_number: '', ...p };
  }
  static playerPosition(p: { citizenid: string; coords: Coords; heading?: number; in_vehicle_net_id?: number }) {
    return { heading: 0, ...p };
  }
  static phoneInbound(p: { from_citizenid: string; from_number: string; to_number: string; text: string }) {
    return { has_embed: false, ...p };
  }
  static phoneCall(p: {
    from_citizenid: string;
    from_number: string;
    to_number: string;
    outcome: 'auto_declined' | 'voice_requested';
  }) {
    return { ...p };
  }
  /** npc.entity.state com state_seq crescente por citizen_id (como a ponte). */
  npcState(p: {
    citizen_id: string;
    task_id: string;
    state: string;
    command_id?: string;
    coords?: Coords;
    heading?: number;
    detail?: string;
    extra?: Record<string, unknown>;
  }): Record<string, unknown> {
    const seq = Math.max((this.stateSeq.get(p.citizen_id) ?? 0) + 1, Date.now());
    this.stateSeq.set(p.citizen_id, seq);
    const { extra, ...rest } = p;
    return { coords: { x: 0, y: 0, z: 0 }, heading: 0, ...rest, state_seq: seq, ...extra };
  }

  // -------------------------------------------------------------------------
  // Comandos (motor -> ponte)
  // -------------------------------------------------------------------------
  private async pollLoop(gen: number, signal: AbortSignal): Promise<void> {
    const wait = this.opts.pollWaitS ?? 2;
    while (this.running && gen === this.generation) {
      let commands: WireCommand[] | null = null;
      try {
        const res = await this.http('GET', `/v1/bridge/commands?after=${this.maxSeq}&wait=${wait}`, undefined, {
          signal,
          timeoutMs: (wait + 5) * 1000,
        });
        if (res.status === 200 && Array.isArray((res.body as { commands?: unknown }).commands)) {
          commands = (res.body as { commands: WireCommand[] }).commands;
        }
      } catch {
        // motor fora / reiniciando: tenta de novo
      }
      if (!this.running || gen !== this.generation) return;
      if (!commands) {
        await sleep(this.opts.retryMs ?? 100);
        continue;
      }
      for (const cmd of [...commands].sort((a, b) => a.seq - b.seq)) {
        if (cmd.seq > this.maxSeq) this.maxSeq = cmd.seq;
        this.received.push(cmd);
        this.track(this.handle(cmd));
      }
    }
  }

  private track(p: Promise<void>): void {
    this.tasks.add(p);
    // O catch vem ANTES do finally: `p.finally(...)` cria outra promise que rejeitaria de novo sem
    // ninguém observar (Unhandled Rejection, o "1 error" da suíte). Ponte desligada não é erro.
    void p
      .catch((err: unknown) => {
        if (!(err instanceof BridgeDisposedError)) this.backgroundErrors.push(err);
      })
      .finally(() => this.tasks.delete(p));
  }

  /**
   * Resultado de um comando que estava em execução quando a ponte caiu (como os journals reais):
   *  - dinheiro (money_service, registro 'applying'): failed + uncertain, sem mover dinheiro de novo;
   *  - phone.send_message (registro 'sending'): failed unknown_after_restart + uncertain;
   *  - físico e demais (journal do dispatcher): failed bridge_restart.
   */
  static crashResult(cmd: WireCommand): ResultBody {
    if (cmd.type === 'money.charge_player' || cmd.type === 'money.pay_player') {
      const flag = cmd.type === 'money.charge_player' ? 'charged' : 'paid';
      return {
        status: 'failed',
        detail: 'unknown_after_restart',
        data: { [flag]: false, uncertain: true },
      };
    }
    if (cmd.type === 'phone.send_message') {
      return { status: 'failed', detail: 'unknown_after_restart', data: { delivered: false, uncertain: true } };
    }
    return { status: 'failed', detail: 'bridge_restart' };
  }

  private async handle(cmd: WireCommand): Promise<void> {
    // 1) dedupe persistido: resultado gravado sempre vence (inclusive o deadline)
    const known = this.journal.get(cmd.id);
    if (known === 'pending') {
      // execução perdida num crash: responde como o journal da ponte (nunca reexecuta)
      if (this.crashed.has(this.startedIn.get(cmd.id) ?? -1) || this.lostCommands.has(cmd.id)) {
        const r = FakeBridge.crashResult(cmd);
        this.journal.set(cmd.id, r);
        await this.report(cmd.id, r);
      }
      return; // em execução: reentrega não reexecuta
    }
    if (known) return void (await this.report(cmd.id, known)); // já executado: reenvia o MESMO resultado
    // 2) validação com as regras da ponte real (rejected com o mesmo detail)
    if (this.opts.rules !== false) {
      const check = checkCommand(cmd, this.opts.rules ?? {});
      if (!check.ok) {
        const r: ResultBody = { status: 'rejected', detail: check.detail };
        this.journal.set(cmd.id, r);
        this.rejectedByRules.push({ id: cmd.id, type: cmd.type, detail: check.detail });
        return void (await this.report(cmd.id, r));
      }
    }
    // 3) deadline vencido (com a tolerância lw_deadline_grace_s) -> failed deadline, sem executar
    if (cmd.deadline && Date.parse(cmd.deadline) + (this.opts.deadlineGraceS ?? 2) * 1000 <= Date.now()) {
      const r: ResultBody = { status: 'failed', detail: 'deadline' };
      this.journal.set(cmd.id, r);
      return void (await this.report(cmd.id, r));
    }
    const gen = this.generation;
    this.startedIn.set(cmd.id, gen);
    this.journal.set(cmd.id, 'pending');
    this.executed.push(cmd);
    const script = this.scripts.get(cmd.type);
    // 4) físico sem roteiro explícito: máquina de estados da ponte real (bridge-fsm.ts)
    if (!script && cmd.type.startsWith('npc.')) return this.physical.handle(cmd, gen);
    const plan: Plan = script
      ? await script(cmd, this)
      : { result: { status: 'rejected', detail: 'not_implemented' } };
    for (const ev of plan.events ?? []) await this.sendEvents([this.event(ev.type, ev.payload)]);
    if (plan.delayMs) await sleep(plan.delayMs);
    if (this.crashed.has(gen)) return; // a ponte caiu no meio: nada é reportado
    if (!plan.result) return; // sem resposta: fica pendente no journal (como ponte travada)
    this.journal.set(cmd.id, plan.result);
    for (let i = 0; i < (plan.repeat ?? 1); i++) await this.report(cmd.id, plan.result);
    if (plan.divergent) await this.report(cmd.id, plan.divergent, { once: true });
  }

  /** POST do resultado, com reenvio em erro de rede/5xx até 200/400/404/409. */
  async report(id: string, result: ResultBody, opts: { once?: boolean } = {}): Promise<ReportRecord> {
    const body = { ...result, reported_at: new Date().toISOString() };
    for (;;) {
      if (this.disposed) return { id, body, http: 0, response: null }; // desligada: desiste sem registrar
      try {
        const res = await this.http('POST', `/v1/bridge/commands/${id}/result`, body);
        if (res.status < 500 || opts.once) {
          const rec: ReportRecord = { id, body, http: res.status, response: res.body };
          this.reports.push(rec);
          return rec;
        }
      } catch {
        if (opts.once) {
          const rec: ReportRecord = { id, body, http: 0, response: null };
          this.reports.push(rec);
          return rec;
        }
      }
      await sleep(this.opts.retryMs ?? 100);
    }
  }

  // -------------------------------------------------------------------------
  // Utilidades
  // -------------------------------------------------------------------------
  reportsFor(id: string): ReportRecord[] {
    return this.reports.filter((r) => r.id === id);
  }

  /** Espera uma condição (polling) — para os cenários. */
  async waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > timeoutMs) throw new Error('FakeBridge.waitFor: tempo esgotado');
      await sleep(25);
    }
  }

  private async http(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    o: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const signals = [AbortSignal.timeout(o.timeoutMs ?? 5000)];
    if (o.signal) signals.push(o.signal);
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any(signals),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  }
}

export interface Coords {
  x: number;
  y: number;
  z: number;
}

// ---------------------------------------------------------------------------
// Mundo físico simulado (FSM da ponte real) — ganchos para os cenários do Carlos (C3)
// ---------------------------------------------------------------------------

type PhysType = 'npc.materialize' | 'npc.drive_to' | 'npc.wait_for_player' | 'npc.dematerialize';

/** Forçar um desfecho físico (em vez do caminho feliz). `event` é um evento do fsm.lua. */
export interface PhysOutcome {
  /** ex.: 'spawn_failed', 'stuck', 'ped_dead', 'vehicle_destroyed', 'route_blocked', 'wait_timeout' */
  event: string;
  /** detail do npc.entity.state (quando houver) */
  detail?: string;
  /** detail do failed quando o fsm não define um (ex.: spawn_failed -> 'no_hidden_spawn') */
  failDetail?: string;
}

export interface PhysicalOptions {
  /** Atraso (ms) até a ação física terminar, por tipo. Padrão 50 ms para todos. */
  delayMs?: Partial<Record<PhysType, number>>;
  /** Desfecho forçado por comando (undefined = caminho feliz). */
  outcome?: (cmd: WireCommand) => PhysOutcome | undefined;
  /** Onde o NPC aparece no materialized. Padrão: âncora do comando. */
  spawnAt?: (cmd: WireCommand) => Coords;
}

interface PhysJob {
  cmd: WireCommand;
  gen: number;
  done: boolean;
}

interface PhysEntry {
  citizenId: string;
  taskId: string;
  state: PhysState;
  job?: PhysJob;
  broken?: boolean;
  terminal?: boolean;
  coords: Coords;
}

const coordsOf = (v: unknown): Coords => {
  const c = v as Partial<Coords> | undefined;
  return { x: Number(c?.x ?? 0), y: Number(c?.y ?? 0), z: Number(c?.z ?? 0) };
};

/**
 * Um comando físico ativo por cidadão (o novo encerra o anterior com failed superseded),
 * aceitação/recusa por estado com os mesmos `detail` da ponte real, resultado assíncrono depois
 * de um atraso configurável e eventos npc.entity.state coerentes com cada transição.
 */
export class PhysicalWorld {
  readonly entries = new Map<string, PhysEntry>();
  /** Histórico de decisões (para asserções): comando, estado antes, aceito/recusado. */
  readonly log: { id: string; type: string; from: PhysState; accepted: boolean; detail?: string }[] = [];
  private opts: PhysicalOptions = {};
  private net = 1000;

  constructor(private readonly bridge: FakeBridge) {}

  configure(opts: PhysicalOptions): void {
    this.opts = { ...this.opts, ...opts, delayMs: { ...this.opts.delayMs, ...opts.delayMs } };
  }

  stateOf(citizenId: string): PhysState {
    return this.entries.get(citizenId)?.state ?? S.IDLE;
  }

  private entry(cmd: WireCommand): PhysEntry {
    const cid = String(cmd.payload.citizen_id);
    let e = this.entries.get(cid);
    if (!e) {
      e = { citizenId: cid, taskId: String(cmd.payload.task_id), state: S.IDLE, coords: { x: 0, y: 0, z: 0 } };
      this.entries.set(cid, e);
    }
    return e;
  }

  private async emit(e: PhysEntry, state: string, commandId: string | undefined, detail?: string, extra?: Record<string, unknown>) {
    const payload = this.bridge.npcState({
      citizen_id: e.citizenId,
      task_id: e.taskId,
      state,
      coords: e.coords,
      ...(commandId ? { command_id: commandId } : {}),
      ...(detail ? { detail } : {}),
      ...(extra ? { extra } : {}),
    });
    await this.bridge.sendEvents([this.bridge.event('npc.entity.state', payload)]);
  }

  private async finish(job: PhysJob, result: ResultBody): Promise<void> {
    if (job.done) return;
    job.done = true;
    if (this.bridge.isCrashed(job.gen) || this.bridge.lostCommands.has(job.cmd.id)) return;
    this.bridge.journal.set(job.cmd.id, result);
    await this.bridge.report(job.cmd.id, result);
  }

  /** Aplica um evento do fsm.lua: transição, npc.entity.state e failed do comando ativo. */
  private async apply(e: PhysEntry, event: string, detail?: string, failDetail?: string): Promise<EventOutcome> {
    const r = onEvent(e.state, event, detail, { broken: e.broken === true, terminal: e.terminal === true });
    e.state = r.next;
    if (r.broken) e.broken = true;
    if (r.terminal) e.terminal = true;
    const job = e.job;
    if (r.emit) await this.emit(e, r.emit, job?.cmd.id, r.detail);
    const fail = r.fail ?? failDetail;
    if (fail && job && !job.done) await this.finish(job, { status: 'failed', detail: fail });
    return r;
  }

  async handle(cmd: WireCommand, gen: number): Promise<void> {
    const e = this.entry(cmd);
    const from = e.state;
    const d = onCommand(e.state, cmd.type, { passenger: cmd.payload.passenger_citizenid !== undefined });
    if (!d.accept) {
      this.log.push({ id: cmd.id, type: cmd.type, from, accepted: false, detail: d.detail });
      const r: ResultBody = { status: 'rejected', detail: d.detail };
      this.bridge.journal.set(cmd.id, r);
      await this.bridge.report(cmd.id, r);
      return;
    }
    this.log.push({ id: cmd.id, type: cmd.type, from, accepted: true });
    // um comando físico ativo por cidadão: o anterior termina com failed superseded
    if (e.job && !e.job.done) await this.finish(e.job, { status: 'failed', detail: 'superseded' });
    e.taskId = String(cmd.payload.task_id);
    e.state = d.next;
    const job: PhysJob = { cmd, gen, done: false };
    e.job = job;
    if (d.immediateOk) {
      await this.finish(job, { status: 'ok', detail: d.immediateOk, data: { hidden: true } });
      return;
    }
    const delay = this.opts.delayMs?.[cmd.type as PhysType] ?? 50;
    await sleep(delay);
    if (job.done || this.bridge.isCrashed(gen) || this.bridge.lostCommands.has(cmd.id)) return; // superseded / perdido
    const forced = this.opts.outcome?.(cmd);
    if (forced) {
      await this.apply(e, forced.event, forced.detail, forced.failDetail ?? forced.event);
      if (!job.done) await this.finish(job, { status: 'ok', data: {} }); // ex.: wait_timeout -> ok
      return;
    }
    await this.happyPath(e, job);
  }

  private async happyPath(e: PhysEntry, job: PhysJob): Promise<void> {
    const cmd = job.cmd;
    const p = cmd.payload;
    switch (cmd.type) {
      case 'npc.materialize': {
        e.coords = this.opts.spawnAt?.(cmd) ?? coordsOf(p.coords);
        await this.apply(e, 'spawned');
        return this.finish(job, {
          status: 'ok',
          data: {
            ped_net_id: ++this.net,
            ...(p.vehicle ? { vehicle_net_id: ++this.net } : {}),
            coords: e.coords,
            heading: Number(p.heading ?? 0),
            snapped_m: 0,
          },
        });
      }
      case 'npc.drive_to': {
        const dest = coordsOf(p.destination);
        await this.emit(e, 'en_route', cmd.id, undefined, { distance_remaining_m: 100 });
        const park = p.park === true || (p.park === undefined && p.target_citizenid !== undefined);
        if (park) await this.apply(e, 'near_destination');
        e.coords = dest;
        await this.apply(e, 'arrived');
        return this.finish(job, { status: 'ok', data: { coords: dest, heading: 0, parked: park, distance_m: 0 } });
      }
      case 'npc.wait_for_player': {
        // a ponte real emite player_entered_vehicle pelo monitor de ocupantes
        await this.emit(e, 'player_entered_vehicle', cmd.id, undefined, { citizenid: p.citizenid, seat: 1 });
        await this.apply(e, 'player_entered');
        return this.finish(job, { status: 'ok', data: { entered: true, seat: 1 } });
      }
      case 'npc.dematerialize': {
        const at = e.coords;
        await this.apply(e, 'deleted');
        this.entries.delete(e.citizenId);
        return this.finish(job, { status: 'ok', data: { coords: at, heading: 0, hidden: true } });
      }
    }
  }

  /**
   * Reinício da ponte: entidades apagadas (dematerialized {bridge_restart} para quem existia),
   * físico em andamento perdido (a reentrega recebe failed bridge_restart).
   */
  async reset(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const e of entries) {
      if (e.job && !e.job.done) this.bridge.lostCommands.add(e.job.cmd.id);
      if (hasEntity(e.state) || e.state === S.SPAWNING) {
        if (hasEntity(e.state)) await this.emit(e, 'dematerialized', e.job?.cmd.id, 'bridge_restart');
      }
    }
  }
}

export interface NpcAutopilotOptions {
  /** Onde o NPC "aparece" (coords do materialized). Padrão: âncora do comando. */
  spawnAt?: (cmd: WireCommand) => Coords;
  /** Atraso de cada ação física (ms). Padrão 50. */
  stepMs?: number;
  /** Desfecho forçado por comando (ex.: no_hidden_spawn, stuck). */
  outcome?: PhysicalOptions['outcome'];
}

/**
 * Liga o mundo físico simulado com a FSM da ponte real (já é o padrão para npc.* sem roteiro):
 * aqui só se ajustam atraso, ponto de spawn e desfechos forçados.
 */
export function installNpcAutopilot(bridge: FakeBridge, opts: NpcAutopilotOptions = {}): void {
  const step = opts.stepMs ?? 50;
  bridge.physical.configure({
    delayMs: { 'npc.materialize': step, 'npc.drive_to': step, 'npc.wait_for_player': step, 'npc.dematerialize': step },
    ...(opts.spawnAt ? { spawnAt: opts.spawnAt } : {}),
    ...(opts.outcome ? { outcome: opts.outcome } : {}),
  });
}
