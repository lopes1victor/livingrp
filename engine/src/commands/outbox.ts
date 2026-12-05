import { isDeepStrictEqual } from 'node:util';
import type { Logger } from 'pino';
import {
  checkResultData,
  commandPayloadSchemas,
  describeZodError,
  MONEY_COMMAND_TYPES,
  type CommandPayload,
  type CommandResultBody,
  type CommandResultStatus,
  type CommandType,
} from '../bridge/contract.js';
import { isRetryableTxError, withTransaction, type Pool, type PoolClient } from '../db.js';
import { safeDetail } from '../observability/codes.js';
import { commandLogFields } from '../observability/log-fields.js';
import type { PgCommandNotifier } from './notifier.js';

export class InvalidCommandError extends Error {
  override readonly name = 'InvalidCommandError';
}

export interface EnqueueInput<T extends CommandType = CommandType> {
  type: T;
  payload: CommandPayload<T>;
  /** Causa do comando, formato '<tipo>:<id>' (ex.: 'task:<uuid>'). Obrigatório. */
  causedBy: string;
  /**
   * Prazo para a ponte COMEÇAR a executar, em hora REAL (contrato §2). Sem prazo:
   * null/undefined. Não é prazo de término (ver teto de execução no CommandOutbox).
   */
  deadline?: Date | null;
  /** Não entregar antes deste instante real (ex.: reentrega com backoff). */
  notBefore?: Date | null;
  /**
   * Chave determinística do emissor (migração 0010; ex.: 'task:<id>:<status>:<step>:<tipo>').
   * Com ela o enqueue é idempotente: a mesma chave devolve o comando já existente.
   */
  idempotencyKey?: string;
  /** Tarefa a que o comando pertence (bridge_commands.task_id, migração 0010). */
  taskId?: string;
}

export interface EnqueuedCommand {
  seq: bigint;
  id: string;
  /** false quando a idempotencyKey já existia (nada foi inserido). */
  created?: boolean;
}

function validateInput<T extends CommandType>(input: EnqueueInput<T>): unknown {
  const schema = commandPayloadSchemas[input.type];
  if (!schema) throw new InvalidCommandError(`tipo de comando desconhecido: ${String(input.type)}`);
  const parsed = schema.safeParse(input.payload);
  if (!parsed.success) throw new InvalidCommandError(`payload inválido para ${input.type}: ${describeZodError(parsed.error)}`);
  if (!/^[a-z_]+:.+/.test(input.causedBy)) throw new InvalidCommandError(`caused_by inválido: ${input.causedBy}`);
  return parsed.data;
}

/**
 * Enfileira um comando para a ponte (outbox em bridge_commands).
 *
 * Passe o `client` da transação que decidiu o comando (ex.: o motor de tarefas): o
 * comando só fica visível para a ponte se aquela transação fizer COMMIT — o NOTIFY do
 * trigger também só sai no COMMIT. Payload é validado contra o contrato antes.
 *
 * IMPORTANTE: o INSERT pega o advisory lock que ordena `seq` e o segura até o fim da
 * transação. Enfileire SEMPRE no fim da transação (depois do trabalho pesado), senão
 * todas as outras transações que enfileiram esperam por esta. Em handlers de evento e
 * de tick use `ctx.enqueueCommand`, que adia o INSERT para o fim automaticamente.
 */
export async function enqueueCommand<T extends CommandType>(
  db: Pool | PoolClient,
  input: EnqueueInput<T>,
): Promise<EnqueuedCommand> {
  const payload = validateInput(input);
  if (input.idempotencyKey === undefined && input.taskId === undefined) {
    const { rows } = await db.query<{ seq: string; id: string }>(
      `INSERT INTO bridge_commands (type, payload, caused_by, deadline, not_before)
       VALUES ($1, $2, $3, $4, $5) RETURNING seq, id`,
      [input.type, JSON.stringify(payload), input.causedBy, input.deadline ?? null, input.notBefore ?? null],
    );
    const row = rows[0]!;
    return { seq: BigInt(row.seq), id: row.id, created: true };
  }
  const { rows } = await db.query<{ seq: string; id: string }>(
    `INSERT INTO bridge_commands (type, payload, caused_by, deadline, not_before, idempotency_key, task_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING seq, id`,
    [
      input.type,
      JSON.stringify(payload),
      input.causedBy,
      input.deadline ?? null,
      input.notBefore ?? null,
      input.idempotencyKey ?? null,
      input.taskId ?? null,
    ],
  );
  if (rows[0]) return { seq: BigInt(rows[0].seq), id: rows[0].id, created: true };
  // Mesma chave com conteúdo diferente é bug do emissor: erro, nunca "devolve o existente".
  const existing = await db.query<{ seq: string; id: string; same: boolean }>(
    `SELECT seq, id,
            (type = $2 AND payload = $3::jsonb AND task_id IS NOT DISTINCT FROM $4::uuid) AS same
       FROM bridge_commands WHERE idempotency_key = $1`,
    [input.idempotencyKey, input.type, JSON.stringify(payload), input.taskId ?? null],
  );
  const row = existing.rows[0]!;
  if (!row.same) {
    throw new InvalidCommandError(`idempotency_key ${input.idempotencyKey} já usada com outro tipo/payload/tarefa`);
  }
  return { seq: BigInt(row.seq), id: row.id, created: false };
}

/**
 * Comandos decididos durante uma transação e gravados só no fim dela (`flush`), para o
 * lock de `seq` ficar retido pelo menor tempo possível. Valida já no `add`.
 */
export class DeferredCommands {
  private readonly items: EnqueueInput[] = [];

  add<T extends CommandType>(input: EnqueueInput<T>): void {
    validateInput(input);
    this.items.push(input as unknown as EnqueueInput);
  }

  get size(): number {
    return this.items.length;
  }

  async flush(client: PoolClient, log?: Pick<Logger, 'info' | 'debug'>): Promise<EnqueuedCommand[]> {
    const out: EnqueuedCommand[] = [];
    for (const item of this.items.splice(0)) {
      const cmd = await enqueueCommand(client, item);
      out.push(cmd);
      logEnqueued(log, item, cmd);
    }
    return out;
  }
}

/** Log de comando enfileirado (ids e causa; nunca o payload, que pode ter texto do jogador). */
export function logEnqueued(log: Pick<Logger, 'info' | 'debug'> | undefined, item: EnqueueInput, cmd: EnqueuedCommand): void {
  if (!log) return;
  const fields = {
    ...commandLogFields({ id: cmd.id, type: item.type, caused_by: item.causedBy, payload: item.payload }),
    seq: cmd.seq.toString(),
    ...(item.idempotencyKey ? { idempotency_key: item.idempotencyKey } : {}),
  };
  if (cmd.created) log.info(fields, 'comando enfileirado');
  else log.debug(fields, 'comando já existia (mesma chave de idempotência)');
}

export interface WireCommand {
  seq: number;
  id: string;
  type: string;
  issued_at: string;
  deadline: string | null;
  payload: unknown;
}

interface CommandRow {
  seq: string;
  id: string;
  type: string;
  issued_at: Date;
  deadline: Date | null;
  payload: unknown;
  caused_by: string;
}

const toWire = (r: CommandRow): WireCommand => ({
  seq: Number(r.seq),
  id: r.id,
  type: r.type,
  issued_at: r.issued_at.toISOString(),
  deadline: r.deadline ? r.deadline.toISOString() : null,
  payload: r.payload,
});

/** Resultado normalizado como gravado em bridge_commands.result (ou .reconciliation). */
export interface StoredResult {
  status: CommandResultStatus;
  detail: string | null;
  data: Record<string, unknown>;
  reported_at: string;
  /** 'bridge' (reportado pela ponte) ou 'engine' (deadline, teto de execução, retenção). */
  source: 'bridge' | 'engine';
}

/**
 * Leitura de negócio de um resultado final (contrato §2):
 *  - `ok`: executado.
 *  - `failed`: tentou e não conseguiu (efeito NÃO aconteceu).
 *  - `uncertain`: `failed` com `data.uncertain = true` — o efeito pode ter acontecido
 *    (dinheiro, teto de execução). Exige conciliação; nunca tratar como "não feito".
 *  - `retryable`: `rejected` com detail `player_offline` — pode ser falso logo após
 *    reinício da ponte; o domínio pode reenfileirar (dinheiro: mesma idempotency_key).
 *  - `rejected`: recusa definitiva da ponte.
 */
export type ResultClass = 'ok' | 'failed' | 'uncertain' | 'retryable' | 'rejected';

export function classifyResult(result: Pick<StoredResult, 'status' | 'detail' | 'data'>): ResultClass {
  if (result.status === 'ok') return 'ok';
  if (result.status === 'failed') return result.data?.uncertain === true ? 'uncertain' : 'failed';
  return result.detail === 'player_offline' ? 'retryable' : 'rejected';
}

export interface CommandResultContext {
  client: PoolClient;
  command: { id: string; seq: bigint; type: CommandType; payload: unknown; caused_by: string; issued_at: Date };
  result: StoredResult;
  resultClass: ResultClass;
  /**
   * true quando é o resultado real da ponte chegando depois de um final incerto do motor
   * (ex.: execution_timeout). O handler deve conciliar o que fez com o resultado incerto.
   */
  reconciliation: boolean;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /**
   * Enfileira um comando no FIM da transação do resultado, depois de todos os handlers.
   * O INSERT pega a trava de `seq`; feito no meio, ele a seguraria enquanto os handlers
   * seguintes ainda travam linhas de domínio (ordem invertida em relação aos ticks, que
   * travam o domínio e só então enfileiram). Comandos de um handler que falhou são
   * descartados junto com o SAVEPOINT dele. Valida o payload já aqui.
   */
  enqueueCommand: <T extends CommandType>(input: EnqueueInput<T>) => void;
}

export type CommandResultHandler = (ctx: CommandResultContext) => Promise<void>;

export type ReportOutcome =
  | { outcome: 'recorded'; status: CommandResultStatus; handlerError?: string }
  | { outcome: 'reconciled'; status: CommandResultStatus; handlerError?: string }
  | { outcome: 'duplicate'; status: CommandResultStatus }
  | { outcome: 'conflict'; status: CommandResultStatus }
  | { outcome: 'not_found' };

/** Contrato §2: "mesmo resultado" compara só status e data (detail e reported_at fora). */
function sameResult(a: StoredResult, b: StoredResult): boolean {
  return a.status === b.status && isDeepStrictEqual(a.data ?? {}, b.data ?? {});
}

const MONEY_TYPES: readonly string[] = MONEY_COMMAND_TYPES;

/** Falhas seguidas ao finalizar um comando pelo motor antes de desistir (handler_error). */
export const MAX_FINALIZE_FAILURES = 3;

/** Teto de execução padrão (s) por tipo, contado a partir da 1ª entrega. */
export const DEFAULT_EXEC_TIMEOUTS_S: Readonly<Record<CommandType, number>> = {
  'npc.materialize': 120,
  'npc.drive_to': 1800,
  'npc.wait_for_player': 600, // normalmente vem timeout_s no payload
  // Acima de 2x o timeout_s padrão da ponte (120 s): o fallback dela (apagar à força) chega antes de o
  // motor finalizar o comando como falha.
  'npc.dematerialize': 300,
  'phone.send_message': 60,
  'npc.say': 30, // legenda no cliente: a ponte responde na hora
  'phone.suggest_contact': 30, // a ponte desiste do cliente em lw_phone_contact_timeout_ms (10 s)
  'money.charge_player': 300,
  'money.pay_player': 300,
  'gov.panel': 30, // a ponte desiste do cliente em lw_gov_panel_timeout_ms (10 s)
  'npc.escort_follow': 3600, // normalmente vem timeout_s no payload
  'npc.patrol': 1800, // normalmente vem timeout_s no payload
  'npc.stop_target': 300,
  'story.scene': 30, // a ponte responde quando o cliente aceita a cena (desiste em lw_story_client_timeout_ms)
  'npc.confront': 120, // normalmente vem timeout_s no payload (LW_AGR_SCENE_MAX_S)
};

export interface CommandOutboxDeps {
  pool: Pool;
  notifier: PgCommandNotifier;
  logger: Logger;
  /** Máximo de comandos por resposta do long-poll (padrão 100). */
  pageSize?: number;
  /**
   * Folga (ms) somada ao deadline e ao teto de execução. Deve ser ≥ lw_deadline_grace_s
   * da ponte (até 60 s), para o motor nunca desistir antes da ponte. Padrão 60 000.
   */
  graceMs?: number;
  /** Teto de execução (s) por tipo; sobrescreve DEFAULT_EXEC_TIMEOUTS_S. timeout_s do payload tem precedência. */
  execTimeoutsS?: Partial<Record<CommandType, number>>;
  /**
   * Idade máxima (dias) para entregar comando de dinheiro. A ponte apaga as chaves
   * aplicadas após lw_money_kvp_ttl_days (30); o motor para antes. Padrão 29.
   */
  moneyRetentionDays?: number;
}

const engineResult = (detail: string, data: Record<string, unknown>): StoredResult => ({
  status: 'failed',
  detail,
  data,
  reported_at: new Date().toISOString(),
  source: 'engine',
});

/**
 * Lado do motor do canal de comandos: long-poll (com registro de entrega), resultados,
 * reconciliação e finalização pelo motor (deadline, teto de execução, retenção).
 * Handlers de resultado (ex.: conciliação de dinheiro do B3) rodam na mesma transação
 * que grava o resultado.
 */
export class CommandOutbox {
  private readonly resultHandlers = new Map<string, { name: string; fn: CommandResultHandler }[]>();
  private readonly pageSize: number;
  private readonly graceS: number;
  private readonly moneyRetentionDays: number;
  private readonly execTimeouts: string;
  private expiryTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: CommandOutboxDeps) {
    this.pageSize = deps.pageSize ?? 100;
    this.graceS = (deps.graceMs ?? 60_000) / 1000;
    this.moneyRetentionDays = deps.moneyRetentionDays ?? 29;
    this.execTimeouts = JSON.stringify({ ...DEFAULT_EXEC_TIMEOUTS_S, ...deps.execTimeoutsS });
  }

  enqueue<T extends CommandType>(input: EnqueueInput<T>, db: Pool | PoolClient = this.deps.pool): Promise<EnqueuedCommand> {
    return enqueueCommand(db, input);
  }

  /** Registra handler chamado quando um comando do tipo recebe resultado final (ou reconciliação). */
  onResult(type: CommandType, name: string, fn: CommandResultHandler): void {
    const list = this.resultHandlers.get(type) ?? [];
    if (list.some((h) => h.name === name)) throw new Error(`handler de resultado duplicado: ${type}/${name}`);
    list.push({ name, fn });
    this.resultHandlers.set(type, list);
  }

  /**
   * Entrega os comandos com seq > after e registra a entrega (delivered_at na 1ª vez,
   * delivery_count sempre). Entregáveis = pendentes e:
   *  - já entregues antes (em execução: reentrega após reinício da ponte, que ignora id já executado);
   *  - comuns não entregues: até deadline + folga (a ponte decide com a folga dela);
   *  - dinheiro: até a retenção, mesmo com deadline vencido (o resultado persistido na
   *    ponte vence o deadline — contrato §2).
   * A entrega é gravada antes da resposta sair: se a resposta se perder, o comando conta
   * como entregue e termina, no pior caso, incerto (nunca "não executado" por engano).
   */
  async pending(after: bigint): Promise<WireCommand[]> {
    // Trava em ordem de seq (FOR UPDATE ordenado, sem SKIP LOCKED: um poll concorrente
    // espera em vez de pular um seq menor) e retry de 40P01/40001 via withTransaction.
    const rows = await withTransaction(this.deps.pool, async (client) => {
      const r = await client.query<CommandRow>(
        `WITH picked AS (
           SELECT id FROM bridge_commands
            WHERE status = 'pending' AND seq > $1
              AND (not_before IS NULL OR not_before <= now())
              AND CASE WHEN type = ANY($3::text[])
                       THEN issued_at > now() - make_interval(days => $4)
                       ELSE delivered_at IS NOT NULL OR deadline IS NULL
                            OR deadline + make_interval(secs => $5) > now() END
            ORDER BY seq
            LIMIT $2
            FOR UPDATE)
         UPDATE bridge_commands c
            SET delivered_at = coalesce(c.delivered_at, now()), delivery_count = c.delivery_count + 1
           FROM picked
          WHERE c.id = picked.id
          RETURNING c.seq, c.id, c.type, c.issued_at, c.deadline, c.payload, c.caused_by, c.delivery_count`,
        [after.toString(), this.pageSize, MONEY_TYPES, this.moneyRetentionDays, this.graceS],
      );
      return r.rows;
    });
    for (const row of rows as (CommandRow & { delivery_count: number })[]) {
      const fields = { ...commandLogFields(row), seq: row.seq, delivery_count: row.delivery_count };
      // Reentrega (ponte reiniciou ou resposta perdida) é o caso interessante; a primeira, debug.
      if (row.delivery_count > 1) this.deps.logger.info(fields, 'comando reentregue à ponte');
      else this.deps.logger.debug(fields, 'comando entregue à ponte');
    }
    return rows.sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1)).map(toWire);
  }

  /**
   * Long-poll: devolve já se houver pendentes; senão espera NOTIFY até waitMs.
   * Após cada NOTIFY relê o banco (o NOTIFY é só um "acorde", nunca a fonte).
   */
  async poll(after: bigint, waitMs: number, signal?: AbortSignal): Promise<WireCommand[]> {
    const until = Date.now() + waitMs;
    for (;;) {
      // Notifier fechado (encerrando o motor): responde vazio na hora. Sem isso o waiter
      // resolveria sempre de imediato e o laço viraria busy loop de consultas.
      if (this.deps.notifier.isClosed) return [];
      const waiter = this.deps.notifier.waiter(after);
      if (signal?.aborted) {
        waiter.cancel();
        return [];
      }
      const commands = await this.pending(after);
      const remaining = until - Date.now();
      if (commands.length > 0 || remaining <= 0) {
        waiter.cancel();
        return commands;
      }
      await waiter.wait(remaining, signal);
      if (signal?.aborted || this.deps.notifier.isClosed) return [];
    }
  }

  /**
   * Grava o resultado reportado pela ponte (contrato §2). Idempotente:
   *  - pendente → grava (recorded);
   *  - final com mesmo status+data → duplicate;
   *  - final INCERTO (data.uncertain) e ainda sem reconciliação → grava em
   *    `reconciliation` e chama os handlers com reconciliation=true (reconciled);
   *    reconciliação já gravada com mesmo status+data → duplicate;
   *  - qualquer outro caso → conflict (409).
   */
  async report(id: string, body: CommandResultBody): Promise<ReportOutcome> {
    const result: StoredResult = {
      status: body.status,
      detail: body.detail ?? null,
      data: body.data ?? {},
      reported_at: body.reported_at ?? new Date().toISOString(),
      source: 'bridge',
    };
    return withTransaction(this.deps.pool, async (client) => {
      const { rows } = await client.query<
        CommandRow & { status: string; result: StoredResult | null; reconciliation: StoredResult | null }
      >(
        `SELECT seq, id, type, issued_at, deadline, payload, caused_by, status, result, reconciliation
           FROM bridge_commands WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = rows[0];
      if (!row) return { outcome: 'not_found' } as const;
      if (row.status === 'pending') {
        // data fora do contrato v0.2 não impede gravar (o efeito já aconteceu no jogo): só loga.
        const dataIssue = checkResultData(row.type as CommandType, result.status, result.data);
        if (dataIssue) {
          this.deps.logger.warn({ ...commandLogFields(row), issue: dataIssue }, 'data do resultado fora do contrato');
        }
        const handlerError = await this.finalize(client, row, result);
        return { outcome: 'recorded', status: result.status, ...(handlerError ? { handlerError } : {}) } as const;
      }
      const previous = row.result as StoredResult;
      if (sameResult(previous, result)) return { outcome: 'duplicate', status: previous.status } as const;
      if (classifyResult(previous) === 'uncertain') {
        if (row.reconciliation) {
          if (sameResult(row.reconciliation, result)) return { outcome: 'duplicate', status: result.status } as const;
        } else {
          await client.query('UPDATE bridge_commands SET reconciliation = $2 WHERE id = $1', [row.id, JSON.stringify(result)]);
          this.deps.logger.info(
            { ...commandLogFields(row), status: result.status, detail: safeDetail(result.detail), previous_status: previous.status, previous_detail: safeDetail(previous.detail) },
            'resultado da ponte reconcilia final incerto',
          );
          const handlerError = await this.runHandlers(client, row, result, true);
          return { outcome: 'reconciled', status: result.status, ...(handlerError ? { handlerError } : {}) } as const;
        }
      }
      // Não sobrescreve (triggers de imutabilidade), mas deixa rastro.
      this.deps.logger.warn(
        { ...commandLogFields(row), stored_status: previous.status, stored_detail: safeDetail(previous.detail), status: result.status, detail: safeDetail(result.detail) },
        'resultado diferente para comando já finalizado (409)',
      );
      return { outcome: 'conflict', status: previous.status } as const;
    });
  }

  /** Grava o resultado final e roda os handlers. Devolve a mensagem de erro de handler, se houve. */
  private async finalize(
    client: PoolClient,
    row: CommandRow,
    result: StoredResult,
    opts: { handlers?: boolean } = {},
  ): Promise<string | undefined> {
    await client.query(
      `UPDATE bridge_commands SET status = $2, result = $3, completed_at = now() WHERE id = $1`,
      [row.id, result.status, JSON.stringify(result)],
    );
    const fields = {
      ...commandLogFields(row),
      status: result.status,
      // Só código conhecido (lista fechada, #38); texto livre da ponte vira 'other'.
      detail: safeDetail(result.detail),
      source: result.source,
      ...(result.data.uncertain === true ? { uncertain: true } : {}),
    };
    if (result.status === 'ok') this.deps.logger.info(fields, 'comando finalizado');
    else this.deps.logger.warn(fields, 'comando finalizado sem sucesso');
    return opts.handlers === false ? undefined : this.runHandlers(client, row, result, false);
  }

  /**
   * Roda os handlers de resultado, cada um num SAVEPOINT. Se um handler falhar (erro que
   * não seja 40P01/40001, que refaz a transação inteira), só o que ELE fez é desfeito: o
   * resultado continua gravado, o erro vai para bridge_commands.handler_error (alerta
   * para conciliação manual) e os demais handlers seguem. Assim um bug de domínio nunca
   * deixa um resultado da ponte sem gravação nem trava a expiração dos outros comandos.
   */
  private async runHandlers(
    client: PoolClient,
    row: CommandRow,
    result: StoredResult,
    reconciliation: boolean,
  ): Promise<string | undefined> {
    // Comandos do handler corrente; viram `accepted` só se ele terminar sem erro.
    let current = new DeferredCommands();
    const accepted: { name: string; cmds: DeferredCommands }[] = [];
    const ctx: CommandResultContext = {
      client,
      command: {
        id: row.id,
        seq: BigInt(row.seq),
        type: row.type as CommandType,
        payload: row.payload,
        caused_by: row.caused_by,
        issued_at: row.issued_at,
      },
      result,
      resultClass: classifyResult(result),
      reconciliation,
      log: this.deps.logger.child(commandLogFields(row)),
      enqueueCommand: (input) => current.add(input),
    };
    const errors: string[] = [];
    for (const h of this.resultHandlers.get(row.type) ?? []) {
      current = new DeferredCommands();
      await client.query('SAVEPOINT lw_result_handler');
      try {
        await h.fn(ctx);
        await client.query('RELEASE SAVEPOINT lw_result_handler');
        if (current.size > 0) accepted.push({ name: h.name, cmds: current });
      } catch (err) {
        if (isRetryableTxError(err)) throw err;
        await client.query('ROLLBACK TO SAVEPOINT lw_result_handler');
        await client.query('RELEASE SAVEPOINT lw_result_handler');
        const message = `${h.name}: ${(err as Error).message ?? String(err)}`.slice(0, 1000);
        errors.push(message);
        ctx.log.error({ err, handler: h.name, reconciliation }, 'ALERTA: handler de resultado falhou; conciliar manualmente');
      }
    }
    // Fim da transação: só agora a trava de `seq`. Cada handler grava num SAVEPOINT próprio;
    // se o INSERT falhar (chave repetida com outro conteúdo = bug do emissor), os comandos
    // daquele handler caem e o erro vai para handler_error, como uma falha do handler.
    for (const a of accepted) {
      await client.query('SAVEPOINT lw_result_enqueue');
      try {
        await a.cmds.flush(client, ctx.log);
        await client.query('RELEASE SAVEPOINT lw_result_enqueue');
      } catch (err) {
        if (isRetryableTxError(err)) throw err;
        await client.query('ROLLBACK TO SAVEPOINT lw_result_enqueue');
        await client.query('RELEASE SAVEPOINT lw_result_enqueue');
        errors.push(`${a.name}: enqueue: ${(err as Error).message ?? String(err)}`.slice(0, 1000));
        ctx.log.error({ err, handler: a.name, reconciliation }, 'ALERTA: comandos do handler de resultado não gravados; conciliar manualmente');
      }
    }
    if (errors.length === 0) return undefined;
    const message = errors.join(' | ');
    await client.query(
      `UPDATE bridge_commands
          SET handler_error = left(coalesce(handler_error || ' | ', '') || $2, 4000), handler_error_at = now()
        WHERE id = $1`,
      [row.id, message],
    );
    return message;
  }

  /**
   * Finaliza pelo lado do motor os pendentes que não terão mais resultado da ponte:
   *  - NUNCA entregue, comum, com deadline + folga vencido → `failed`/`deadline`
   *    (não começou; um report posterior igual da ponte vira duplicate);
   *  - ENTREGUE e sem resultado além do teto de execução (timeout_s do payload, senão o
   *    padrão do tipo, + folga, contado da 1ª entrega) → `failed`/`execution_timeout`
   *    com `data.uncertain = true` (pode ter executado);
   *  - dinheiro NUNCA entregue e mais velho que a retenção → `failed`/`money_retention`
   *    com `data.uncertain = true`. Dinheiro nunca expira por deadline no motor.
   * Um resultado real da ponte que chegue depois de um final incerto é aceito como
   * reconciliação (ver report). Um a um, cada um na sua transação com SKIP LOCKED.
   */
  /** `at`: instante de referência (relógio injetável para teste; padrão = now() do banco). */
  async expireOverdue(limit = 100, at?: Date): Promise<string[]> {
    const expired: string[] = [];
    // Ids que falharam nesta passada: ficam de fora e a varredura segue com os próximos.
    const skipped: string[] = [];
    for (let i = 0; i < limit; i++) {
      let current: (CommandRow & { reason: string }) | undefined;
      let id: string | undefined;
      try {
        id = await withTransaction(this.deps.pool, async (client) => {
          const { rows } = await client.query<CommandRow & { reason: string }>(
            `SELECT seq, id, type, issued_at, deadline, payload, caused_by, reason FROM (
               SELECT *,
                 CASE
                   WHEN delivered_at IS NOT NULL THEN
                     CASE WHEN delivered_at + make_interval(secs => coalesce(
                            -- npc.dematerialize: a ponte só força o apagamento depois de 2x timeout_s; o motor
                            -- não pode desistir antes dela (senão o alerta e o reenvio saem à toa).
                            CASE WHEN jsonb_typeof(payload -> 'timeout_s') = 'number'
                                 THEN (payload ->> 'timeout_s')::double precision
                                      * (CASE WHEN type = 'npc.dematerialize' THEN 2 ELSE 1 END) END,
                            ($4::jsonb ->> type)::double precision, 600) + $3) <= coalesce($6::timestamptz, now())
                          THEN 'execution_timeout' END
                   WHEN type = ANY($1::text[]) THEN
                     CASE WHEN issued_at <= coalesce($6::timestamptz, now()) - make_interval(days => $2) THEN 'money_retention' END
                   WHEN deadline IS NOT NULL AND deadline + make_interval(secs => $3) <= coalesce($6::timestamptz, now()) THEN 'deadline'
                 END AS reason
               FROM bridge_commands
               WHERE status = 'pending' AND id <> ALL($5::uuid[])
             ) c
             WHERE reason IS NOT NULL
             ORDER BY seq
             LIMIT 1
             FOR UPDATE SKIP LOCKED`,
            [MONEY_TYPES, this.moneyRetentionDays, this.graceS, this.execTimeouts, skipped, at ?? null],
          );
          const row = rows[0];
          current = row;
          if (!row) return undefined;
          const result =
            row.reason === 'deadline' ? engineResult('deadline', {}) : engineResult(row.reason, { uncertain: true });
          await this.finalize(client, row, result);
          return row.id;
        });
      } catch (err) {
        if (!current) throw err; // falha antes de escolher um comando (ex.: banco fora)
        skipped.push(current.id);
        await this.recordFinalizeFailure(current, err);
        continue;
      }
      if (!id) break;
      expired.push(id);
    }
    if (expired.length > 0) this.deps.logger.info({ count: expired.length }, 'comandos finalizados pelo motor');
    return expired;
  }

  /**
   * Conta uma falha ao finalizar o comando pelo motor. No limite (MAX_FINALIZE_FAILURES)
   * finaliza SEM handlers como `failed`/`handler_error` com `data.uncertain = true` e
   * grava o alerta em handler_error — o comando deixa de ser reprocessado para sempre.
   */
  private async recordFinalizeFailure(row: CommandRow & { reason: string }, err: unknown): Promise<void> {
    const message = `finalize(${row.reason}): ${(err as Error)?.message ?? String(err)}`.slice(0, 1000);
    this.deps.logger.error({ err, ...commandLogFields(row) }, 'falha ao finalizar comando pelo motor');
    try {
      await withTransaction(this.deps.pool, async (client) => {
        const { rows } = await client.query<{ finalize_failures: number; status: string }>(
          `UPDATE bridge_commands SET finalize_failures = finalize_failures + 1
            WHERE id = $1 RETURNING finalize_failures, status`,
          [row.id],
        );
        const r = rows[0];
        if (!r || r.status !== 'pending' || r.finalize_failures < MAX_FINALIZE_FAILURES) return;
        await this.finalize(client, row, engineResult('handler_error', { uncertain: true }), { handlers: false });
        await client.query(
          'UPDATE bridge_commands SET handler_error = $2, handler_error_at = now() WHERE id = $1',
          [row.id, message],
        );
        this.deps.logger.error(
          { command_id: row.id, command_type: row.type },
          'ALERTA: comando finalizado como handler_error (incerto) após falhas seguidas; conciliar manualmente',
        );
      });
    } catch (e) {
      this.deps.logger.error({ err: e, command_id: row.id }, 'falha ao registrar falha de finalização');
    }
  }

  /** Varre prazos vencidos periodicamente (timer real; não depende do relógio virtual). */
  startExpiry(intervalMs = 1000): void {
    if (this.expiryTimer) return;
    const tick = async () => {
      try {
        await this.expireOverdue();
      } catch (err) {
        this.deps.logger.error({ err }, 'falha ao expirar comandos');
      } finally {
        if (this.expiryTimer) this.expiryTimer = setTimeout(() => void tick(), intervalMs);
      }
    };
    this.expiryTimer = setTimeout(() => void tick(), intervalMs);
  }

  stopExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
  }
}
