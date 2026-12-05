import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { VirtualClock } from '../clock/clock.js';
import { PgCommandNotifier } from '../commands/notifier.js';
import { CommandOutbox } from '../commands/outbox.js';
import type { Config } from '../config.js';
import type { Pool } from '../db.js';
import type { RecognitionDeps } from '../domain/government/recognition.js';
import { EventHandlerRegistry } from '../events/registry.js';
import type { EngineMetrics } from '../observability/metrics.js';
import type { DensityWatch, PhysicalDensity } from '../tasks/density.js';
import { adminMetrics } from './admin/metrics.js';
import { populationAdmin } from './admin/population.js';
import { policeAdmin } from './admin/police.js';
import { PATROL_CAPABILITY } from '../domain/police/patrol.js';
import { worldListings } from './admin/world-listings.js';
import type { AdminRateLimitOptions } from './plugins/admin-auth.js';
import { adminRoutes } from './routes/admin.js';
import { bridgeCommandsRoutes } from './routes/bridge-commands.js';
import { bridgeEventsRoutes } from './routes/bridge-events.js';
import { bridgeNpcNumbersRoutes } from './routes/bridge-npc-numbers.js';
import { bridgeRecognitionRoutes } from './routes/bridge-recognition.js';
import { bridgeVoiceRoutes, type VoiceDeps } from './routes/bridge-voice.js';
import { bridgeAmbientRoutes } from './routes/bridge-ambient.js';
import type { AmbientDeps } from '../domain/ambient/talk.js';
import { bridgeResidenceRoutes } from './routes/bridge-residence.js';
import { bridgeAgendaRoutes, type AgendaRouteDeps } from './routes/bridge-agenda.js';
import { bridgeRoutes } from './routes/bridge.js';
import { healthRoutes } from './routes/health.js';

export interface AppDeps {
  config: Pick<Config, 'LW_BRIDGE_TOKEN' | 'LW_ADMIN_TOKEN'> & Partial<Pick<Config, 'LW_POLICE_PATROL_ENABLED' | 'LW_BRIDGE_CAPABILITIES'>>;
  pool: Pool;
  logger: Logger;
  /** Relógio virtual (health e carimbo dos eventos). Sem ele, health lê world_clock. */
  clock?: VirtualClock;
  /** Handlers de domínio dos eventos da ponte. Padrão: registro vazio. */
  eventRegistry?: EventHandlerRegistry;
  /** Outbox de comandos. Padrão: criado aqui, com LISTEN próprio fechado junto com o app. */
  outbox?: CommandOutbox;
  /**
   * Prazo (ms) para as requisições em andamento terminarem no close(); depois disso as
   * conexões que sobraram são derrubadas. Padrão 2000. Ver comentário em buildApp.
   */
  closeGraceMs?: number;
  /** Freio por IP do painel admin (padrão em DEFAULT_ADMIN_RATE_LIMIT); testes ajustam. */
  adminRateLimit?: AdminRateLimitOptions;
  /** Métricas em memória (ticks, ingestão) para GET /v1/admin/metrics. */
  metrics?: EngineMetrics;
  /** Teto físico por região (F3-08) para physical_npcs{region} em /v1/admin/metrics. */
  physical?: { density: PhysicalDensity; watch?: DensityWatch };
  /** Reconhecimento na rua (capacidade `recognition`): sem isto, as rotas não existem (404). */
  recognition?: RecognitionDeps;
  /** Voz no jogo (capacidade `voice`): sem isto, as rotas não existem (404). */
  voice?: VoiceDeps;
  /** Fala de pedestre ambiente (capacidade `ambient_talk`): sem isto, a rota não existe (404). */
  ambient?: AmbientDeps;
  /** Residência oficial do governador (LW_GOV_RESIDENCE_ENABLED): sem isto, a rota não existe (404). */
  residence?: { prologueEnabled: boolean };
  /** Agenda do governador no gabinete (capacidade `gov_agenda`): sem isto, as rotas não existem (404). */
  agenda?: AgendaRouteDeps;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  // A config já recusa; aqui vale também para quem monta o app sem loadConfig (testes, CLI).
  if (deps.config.LW_ADMIN_TOKEN !== undefined && deps.config.LW_ADMIN_TOKEN === deps.config.LW_BRIDGE_TOKEN) {
    throw new Error('LW_ADMIN_TOKEN tem de ser diferente de LW_BRIDGE_TOKEN');
  }

  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    bodyLimit: 1024 * 1024,
    // 'idle' (padrão do Fastify): o close() derruba na hora só as conexões ociosas e espera
    // as ativas. NÃO usamos `true` (derrubar tudo na hora): cortaria um POST de resultado no
    // meio da resposta (a ponte reenviaria, mas sem necessidade).
    forceCloseConnections: 'idle',
  });

  // Encerramento com prazo: long-polls acordam no preClose (notifier.close) e terminam rápido,
  // mas um cliente pode deixar uma conexão "ativa" sem nunca concluir a requisição (ex.: long-poll
  // abortado pelo cliente ou cabeçalho pela metade) e o server.close() esperaria até o
  // headersTimeout. Depois de closeGraceMs, derruba o que sobrou: a ponte reenvia (idempotente).
  const closeGraceMs = deps.closeGraceMs ?? 2000;
  let closeTimer: NodeJS.Timeout | undefined;
  app.addHook('preClose', (done) => {
    closeTimer = setTimeout(() => app.server.closeAllConnections(), closeGraceMs);
    closeTimer.unref();
    done();
  });
  app.addHook('onClose', (_instance, done) => {
    if (closeTimer) clearTimeout(closeTimer);
    done();
  });

  let outbox = deps.outbox;
  if (!outbox) {
    const notifier = new PgCommandNotifier(deps.pool, deps.logger);
    outbox = new CommandOutbox({ pool: deps.pool, notifier, logger: deps.logger });
    app.addHook('onReady', () => notifier.start());
    // preClose: acorda long-polls pendentes antes de o servidor esperar as conexões.
    app.addHook('preClose', () => notifier.close());
  }
  const clock = deps.clock;
  const token = deps.config.LW_BRIDGE_TOKEN;

  await app.register(healthRoutes, { pool: deps.pool, ...(clock ? { clock } : {}) });
  await app.register(bridgeRoutes, { prefix: '/v1/bridge', token });
  await app.register(bridgeNpcNumbersRoutes, { prefix: '/v1/bridge', token, pool: deps.pool });
  await app.register(bridgeEventsRoutes, {
    prefix: '/v1/bridge',
    token,
    pool: deps.pool,
    registry: deps.eventRegistry ?? new EventHandlerRegistry(),
    ...(clock ? { clock } : {}),
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
  });
  await app.register(bridgeCommandsRoutes, { prefix: '/v1/bridge', token, outbox });
  if (deps.recognition) await app.register(bridgeRecognitionRoutes, { prefix: '/v1/bridge', token, deps: deps.recognition });
  if (deps.voice) await app.register(bridgeVoiceRoutes, { prefix: '/v1/bridge', token, deps: deps.voice });
  if (deps.ambient) await app.register(bridgeAmbientRoutes, { prefix: '/v1/bridge', token, deps: deps.ambient });
  if (deps.agenda) await app.register(bridgeAgendaRoutes, { prefix: '/v1/bridge', token, deps: deps.agenda });
  if (deps.residence) await app.register(bridgeResidenceRoutes, { prefix: '/v1/bridge', token, pool: deps.pool, prologueEnabled: deps.residence.prologueEnabled });
  if (deps.config.LW_ADMIN_TOKEN) {
    await app.register(adminRoutes, {
      token: deps.config.LW_ADMIN_TOKEN,
      pool: deps.pool,
      // Leitura de eventos, tarefas e comandos (#10, #26) pelo gancho de extensões.
      // A abordagem só existe com a patrulha ligada e a ponte com `patrol` (senão ninguém avança a ordem: 404).
      extensions: [
        worldListings,
        adminMetrics(deps.metrics, deps.physical ? { physical: deps.physical } : {}),
        populationAdmin,
        ...(deps.config.LW_POLICE_PATROL_ENABLED && deps.config.LW_BRIDGE_CAPABILITIES?.includes(PATROL_CAPABILITY) ? [policeAdmin] : []),
      ],
      ...(deps.adminRateLimit ? { rateLimit: deps.adminRateLimit } : {}),
    });
  }

  return app;
}
