import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { EVENT_TYPES } from '../bridge/contract.js';
import { configFields } from '../config.js';
import { createPool } from '../db.js';
import { loadDotEnv } from '../env.js';
import { registerLoggingHandlers } from '../events/ingest.js';
import { EventHandlerRegistry } from '../events/registry.js';
import { registerReplayableHandlers, replayCheck } from '../events/replay-check.js';
import { createLogger } from '../logger.js';
import { runMigrations } from '../migrate.js';

/**
 * npm run replay -- --from <ts> --to <ts> [--keep] [--source <url>]
 * npm run replay -- --from-seq <n> --to-seq <n> [...]
 * npm run replay -- --cleanup [--older-than-min <n>]
 *
 * Copia world_events da origem (LW_DATABASE_URL, ou --source) até o fim da janela para uma BASE
 * DESCARTÁVEL criada no mesmo servidor (lw_replay_<aleatório>), roda replayEvents na janela e
 * compara as projeções da réplica com as da origem (e o último snapshot salvo com o cálculo do
 * zero). Imprime o relatório em JSON; sai com 1 se algo divergir. A origem só é LIDA.
 *
 * Janela: `--from`/`--to` (ISO 8601) por world_events.received_at, com a limitação de borda
 * descrita em seqRange (replay-check.ts); `--from-seq`/`--to-seq` dão a faixa exata
 * (ingest_seq > from-seq e <= to-seq).
 *
 * A base descartável tem cópia de eventos (com texto e telefone de jogador): é apagada no fim,
 * também em SIGINT/SIGTERM/SIGHUP (Ctrl+C, terminal fechado). Um encerramento que não dá chance
 * (kill -9, queda da máquina) ainda pode deixá-la: `--cleanup` apaga as `lw_replay_*` mais velhas
 * que `--older-than-min` (padrão 60; a hora de criação fica no COMMENT ON DATABASE).
 * `--keep` mantém a base para investigar (apague depois com --cleanup).
 */

// O governo entra no replay com a mesma configuração do runtime (registerReplayableHandlers).
const cliConfig = configFields.pick({ LW_DATABASE_URL: true, LW_LOG_LEVEL: true, LW_GOV_ENABLED: true, LW_GOV_PLAYER_CITIZENID: true });
const isoDate = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const seqArg = z.string().regex(/^\d{1,19}$/).transform((v) => BigInt(v));
const SCRATCH_PREFIX = 'lw_replay_';
const COMMENT_PREFIX = 'lw_replay criado em ';

const USAGE = `uso:
  npm run replay -- --from <ISO 8601> --to <ISO 8601> [--keep] [--source <url>]
  npm run replay -- --from-seq <n> --to-seq <n> [--keep] [--source <url>]
  npm run replay -- --cleanup [--older-than-min <n>] [--source <url>]`;

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function admin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const dropScratch = (url: string, name: string) =>
  admin(url, (c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));

/** Apaga as bases lw_replay_* mais velhas que `olderThanMin` (sem comentário de criação = antiga). */
async function cleanupScratch(url: string, olderThanMin: number): Promise<string[]> {
  return admin(url, async (c) => {
    const { rows } = await c.query<{ datname: string; comment: string | null }>(
      `SELECT d.datname, shobj_description(d.oid, 'pg_database') AS comment
         FROM pg_database d WHERE d.datname LIKE $1`,
      [`${SCRATCH_PREFIX}%`],
    );
    const limit = Date.now() - olderThanMin * 60_000;
    const dropped: string[] = [];
    for (const r of rows) {
      if (!/^lw_replay_[0-9a-f]{8}$/.test(r.datname)) continue;
      const created = r.comment?.startsWith(COMMENT_PREFIX) ? Date.parse(r.comment.slice(COMMENT_PREFIX.length)) : NaN;
      if (Number.isFinite(created) && created > limit) continue;
      await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
      dropped.push(r.datname);
    }
    return dropped;
  });
}

async function main(): Promise<number> {
  loadDotEnv();
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      'from-seq': { type: 'string' },
      'to-seq': { type: 'string' },
      source: { type: 'string' },
      keep: { type: 'boolean', default: false },
      cleanup: { type: 'boolean', default: false },
      'older-than-min': { type: 'string' },
    },
    strict: true,
  });
  const cfg = cliConfig.safeParse({ ...process.env, ...(values.source ? { LW_DATABASE_URL: values.source } : {}) });
  if (!cfg.success) {
    console.error(`Configuração inválida:\n${z.prettifyError(cfg.error)}`);
    return 2;
  }
  const logger = createLogger(cfg.data.LW_LOG_LEVEL);
  const sourceUrl = cfg.data.LW_DATABASE_URL;

  if (values.cleanup) {
    const older = z.coerce.number().int().min(0).default(60).safeParse(values['older-than-min']);
    if (!older.success) {
      console.error(USAGE);
      return 2;
    }
    const dropped = await cleanupScratch(sourceUrl, older.data);
    console.log(JSON.stringify({ dropped }, null, 2));
    return 0;
  }

  let window: { from: Date; to: Date } | { seq: { afterSeq: bigint; untilSeq: bigint } };
  if (values['from-seq'] !== undefined || values['to-seq'] !== undefined) {
    const a = seqArg.safeParse(values['from-seq']);
    const b = seqArg.safeParse(values['to-seq']);
    if (!a.success || !b.success || a.data > b.data) {
      console.error(USAGE);
      return 2;
    }
    window = { seq: { afterSeq: a.data, untilSeq: b.data } };
  } else {
    const from = isoDate.safeParse(values.from);
    const to = isoDate.safeParse(values.to);
    if (!from.success || !to.success || from.data > to.data) {
      console.error(USAGE);
      return 2;
    }
    window = { from: from.data, to: to.data };
  }

  const scratchName = `${SCRATCH_PREFIX}${randomBytes(4).toString('hex')}`;
  const scratchUrl = withDatabase(sourceUrl, scratchName);

  // Interrupção (Ctrl+C, SIGTERM, SIGHUP): registrada ANTES de criar a base. O handler apaga a
  // base com DROP ... WITH (FORCE) numa conexão administrativa própria (derruba as conexões do
  // replay em andamento; não depende dos pools) e só então sai. Se a criação ainda estiver em
  // curso, espera ela terminar para não deixar uma base criada depois do DROP.
  let creation: Promise<unknown> = Promise.resolve();
  const onSignal = (signal: NodeJS.Signals) => {
    if (interruptCleanup) return;
    logger.warn({ signal, database: scratchName }, 'replay interrompido; apagando a base descartável');
    interruptCleanup = creation
      .catch(() => undefined)
      .then(() => (values.keep ? undefined : dropScratch(sourceUrl, scratchName)))
      .then(
        () => undefined,
        (err: unknown) => logger.error({ err, database: scratchName }, 'não consegui apagar; rode npm run replay -- --cleanup'),
      )
      .then(() => process.exit(130));
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of signals) process.on(s, onSignal);
  // Gancho de teste: o teste de interrupção (fork com IPC) pede um SIGINT por mensagem, porque no
  // Windows não dá para mandar SIGINT a outro processo. Mesmo caminho do sinal de verdade.
  if (process.send) process.on('message', (m) => m === 'interrupt' && onSignal('SIGINT'));

  creation = admin(sourceUrl, async (c) => {
    await c.query(`CREATE DATABASE ${scratchName}`);
    await c.query(`COMMENT ON DATABASE ${scratchName} IS '${COMMENT_PREFIX}${new Date().toISOString()}'`);
  });
  await creation;
  const source = createPool(sourceUrl, 2);
  const scratch = createPool(scratchUrl, 2);
  // Conexão ociosa derrubada (ex.: pelo DROP ... WITH (FORCE) da interrupção) não pode virar
  // exceção não tratada e matar o processo antes da limpeza.
  for (const pool of [source, scratch]) {
    pool.on('error', (err) => {
      if (!interruptCleanup) logger.error({ err }, 'erro em conexão ociosa do replay');
    });
  }

  try {
    await runMigrations(scratch, { logger });
    const registry = new EventHandlerRegistry();
    registerLoggingHandlers(registry, EVENT_TYPES);
    registerReplayableHandlers(registry, { gov: { enabled: cfg.data.LW_GOV_ENABLED, playerCitizenId: cfg.data.LW_GOV_PLAYER_CITIZENID } });
    const report = await replayCheck({ source, scratch, registry, logger, ...window });
    console.log(JSON.stringify({ ...report, scratch_database: values.keep ? scratchName : null }, null, 2));
    return report.ok ? 0 : 1;
  } finally {
    // Interrompido: quem apaga é o handler (os pools podem estar quebrados pelo DROP FORCE).
    if (!interruptCleanup) {
      for (const s of signals) process.off(s, onSignal);
      await scratch.end();
      await source.end();
      if (!values.keep) await dropScratch(sourceUrl, scratchName);
      else logger.info({ database: scratchName }, 'base descartável mantida (--keep)');
    }
  }
}

/** Limpeza disparada por sinal; enquanto existir, ninguém sai antes dela (ela mesma sai com 130). */
let interruptCleanup: Promise<void> | null = null;

async function finish(code: number): Promise<never> {
  if (interruptCleanup) await interruptCleanup;
  process.exit(code);
}

main().then(
  (code) => finish(code),
  (error: unknown) => {
    // Erro causado pela interrupção (ex.: DROP FORCE derrubou a cópia): espera a limpeza.
    if (!interruptCleanup) console.error(error);
    return finish(1);
  },
);
