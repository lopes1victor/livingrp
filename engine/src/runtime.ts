import type { FastifyInstance } from 'fastify';
import { configureMoveClock } from './domain/citizens/index.js';
import type { Logger } from 'pino';
import { EVENT_TYPES, type CommandType } from './bridge/contract.js';
import { VirtualClock, type MonotonicNow } from './clock/clock.js';
import { PgLeaderLock } from './clock/leader.js';
import { TickRegistry, TickScheduler } from './clock/scheduler.js';
import { registerMoneyResultHandlers } from './commands/money-results.js';
import { registerPayroll } from './domain/employment/payroll.js';
import { EconomyWorker } from './domain/economy/index.js';
import { economyOptionsFromConfig, govOptionsFromConfig } from './domain/economy/from-config.js';
import { randomUUID } from 'node:crypto';
import { JusticeWorker, loadJusticeRules, registerJusticeTicks, type JusticeOptions } from './domain/justice/index.js';
import { PatrolOccupants, PolicePatrol, ensurePatrolRules, ensurePatrolSupport } from './domain/police/index.js';
import { GovDriverStandby, ensureJournalist, GovPress, publicRoleOf, ensureAdvisorPhones, GovBriefing, ensureEscortSupport, ensureGuardsSupport, ensureGovPanelSupport, ensureRecognitionSupport, type RecognitionDeps, EscortOccupants, GovernmentPolitics, GovEscort, GovLegislatureWorker, GovPolicyReactions, govOptions, GovTreasuryWorker, registerGovPanel, resolveVoteWeights, defaultGovRegistry, crisisSeeded, seedFiscalCrisis, withFiscalCrisis } from './domain/government/index.js';
import { ensurePressFeedSupport, PressFeed } from './domain/press/feed.js';
import { ensureSeedDialogues } from './domain/ambient/seed.js';
import type { AmbientDeps } from './domain/ambient/talk.js';
import { configurePopulation } from './domain/population/config.js';
import { PromotionWorker } from './domain/population/promotion.js';
import { resolveMigrationRates } from './domain/population/migration-rates.js';
import { resolvePopulationRates } from './domain/population/rates.js';
import { registerPopulation, ReconciliationWorker } from './domain/population/reconcile.js';
import { createPgRoutineGuards } from './domain/routine/guards.js';
import { registerDeathReprocessTick, reprocessPendingDeaths } from './domain/citizens/deathReprocess.js';
import { registerRoutine } from './domain/routine/handler.js';
import { PgCommandNotifier } from './commands/notifier.js';
import { CommandOutbox } from './commands/outbox.js';
import type { Config } from './config.js';
import { createPool, type Pool } from './db.js';
import { registerLoggingHandlers } from './events/ingest.js';
import { EventHandlerRegistry } from './events/registry.js';
import { registerReplayableHandlers } from './events/replay-check.js';
import { PROLOGUE_DEF, StoryRunner, ensureProloguePlaces, ensureStorySupport } from './domain/story/index.js';
import { buildApp } from './http/app.js';
import { createRedis, type Redis } from './redis.js';
import { AgentService } from './agent/DecisionCommitter.js';
import { DEFAULT_VALIDATOR_CONFIG } from './domain/agent/index.js';
import { AgentTurnWorker } from './agent/TurnWorker.js';
import { provocationHook } from './domain/aggression/triggers.js';
import { aggressionJusticeHooks } from './domain/aggression/consequences.js';
import { bridgeConfrontEmitter, registerConfrontBridge } from './domain/aggression/bridge.js';
import { loadRelConfig } from './domain/relations/config.js';
import { RelationshipEventConsumer } from './domain/relations/consumer.js';
import { warmRulesVersion } from './domain/relations/repository.js';
// Raiz de composição: única porta para o SDK fora de domain/agent (ARC-01).
import { createIntentParser, createLlmClient, createOptionJudge, createPoliticalChooser, createReplyComposer, effectiveTurnTimeoutMs } from './domain/agent/parser/factory.js';
import { createDirectorChooser } from './domain/agent/plan/factory.js';
import { loadAiBudgetEnv, uncappedPurposes } from './domain/ai/config.js';
import { PgAiBudget } from './domain/ai/PgAiBudget.js';
import { EngineMetrics } from './observability/metrics.js';
import { ActivityService, loadActivityConfig } from './activity/index.js';
import { directorMount } from './activity/politicsJob.js';
import { ensureContractors, ensureDirectorCitizen, ensureDirectorPhones, loadDirectorConfig, registerDirectorTicks } from './domain/politics/index.js';
import { PhysicalDensity, combineAmbients, regionOfFor } from './tasks/density.js';
import { TaskEngine } from './tasks/TaskEngine.js';
import type { VoiceDeps } from './http/routes/bridge-voice.js';
import { createVoiceDeps, ensureVoiceSupport } from './voice/index.js';

export interface Engine {
  config: Config;
  pool: Pool;
  redis: Redis;
  clock: VirtualClock;
  eventRegistry: EventHandlerRegistry;
  tickRegistry: TickRegistry;
  outbox: CommandOutbox;
  scheduler: TickScheduler;
  app: FastifyInstance;
  /** Orçamento de IA persistente (reservas em ai_usage; órfãs fechadas no tick lento). */
  aiBudget: PgAiBudget;
  metrics: EngineMetrics;
  /** Camadas de atividade A/B/C (ADR 0007); null com LW_ACTIVITY_ENABLED=false. */
  activity: ActivityService | null;
  /** Worker de turno do agente (fila reconstruível de world_events). */
  agentWorker: AgentTurnWorker;
  /** Para tudo na ordem certa (checkpoint final do relógio incluso). */
  stop(): Promise<void>;
}

export interface StartOptions {
  /** Relógio real monotônico (testes). */
  realNow?: MonotonicNow;
  /** Intervalo da varredura de prazos de comandos, ms (padrão 1000). */
  expiryIntervalMs?: number;
  /** Não chama listen (testes usam app.inject). */
  listen?: boolean;
}

/**
 * Monta e sobe o motor. Postgres é obrigatório; Redis NÃO: a conexão é aberta em segundo
 * plano e reconecta sozinha, e nada no caminho crítico (relógio, ticks, eventos,
 * comandos) depende dela — está disponível para filas/cache reconstruíveis.
 */
export async function startEngine(config: Config, logger: Logger, opts: StartOptions = {}): Promise<Engine> {
  const pool = createPool(config.LW_DATABASE_URL);
  pool.on('error', (err) => logger.error({ err }, 'erro em conexão ociosa do pool'));

  const redis = createRedis(config.LW_REDIS_URL);
  let redisWarned = false;
  redis.on('error', (err) => {
    if (!redisWarned) logger.warn({ err }, 'redis indisponível (motor segue sem ele; reconectando)');
    redisWarned = true;
  });
  redis.on('ready', () => {
    redisWarned = false;
    logger.info('redis conectado');
  });
  redis.connect().catch(() => undefined);

  // Relógio virtual retoma do último ponto persistido (sem contar o tempo desligado).
  // Folga do `at` nas mudanças de posição: cobre o atraso do checkpoint do relógio.
  configureMoveClock({ checkpointMs: config.LW_CLOCK_CHECKPOINT_MS });
  const clock = await VirtualClock.resume(pool, {
    scale: config.LW_TIME_SCALE,
    ...(opts.realNow ? { realNow: opts.realNow } : {}),
  });
  logger.info({ virtual_time: clock.now().toISOString(), scale: clock.scale }, 'relógio virtual retomado');

  // Registros onde os lotes de domínio plugam seus handlers.
  const eventRegistry = new EventHandlerRegistry();
  registerLoggingHandlers(eventRegistry, EVENT_TYPES);
  // Handlers reexecutáveis (replay): mesma função que a ferramenta npm run replay usa.
  // Inclui o governo (ADR 0011 §3.5): vínculo do jogador ao mandato reservado no primeiro
  // player.loaded, só com LW_GOV_ENABLED.
  registerReplayableHandlers(eventRegistry, { gov: { enabled: config.LW_GOV_ENABLED, playerCitizenId: config.LW_GOV_PLAYER_CITIZENID } });
  const tickRegistry = new TickRegistry();
  // Sem as camadas (LW_ACTIVITY_ENABLED=false), a rotina (C4) roda no tick médio.
  // Task F: com a prontidão ligada, a rotina deixa o motorista no ponto de espera no expediente.
  const standbyHold = config.LW_GOV_ENABLED && config.LW_GOV_DRIVER_STANDBY_ENABLED;
  const activityCfg = { ...loadActivityConfig(process.env), standbyHold };
  // Mesma presença das camadas (LW_NPC_PRESENCE_TIMEOUT_MIN, LW_MATERIALIZE_RADIUS_M), com aviso.
  if (!activityCfg.enabled) registerRoutine(tickRegistry, { guards: createPgRoutineGuards(activityCfg.presence), standbyHold });
  // Folha de pagamento dos contratos jogador ↔ NPC (C5) no tick lento.
  registerPayroll(tickRegistry);
  // População híbrida (ADR 0006): fluxos demográficos (F3-03), promoções, rebaixamentos e
  // reconciliação enfileirada no tick demographic; os workers rodam promoções e reconciliação.
  configurePopulation({
    ratio: config.LW_POP_INDIVIDUAL_RATIO,
    margin: config.LW_POP_RATIO_MARGIN,
    threshold: config.LW_POP_PROMOTION_THRESHOLD,
    mandatoryPoints: config.LW_POP_PROMOTION_MANDATORY,
    windowDays: config.LW_POP_PROMOTION_WINDOW_DAYS,
    promotionsPerDay: config.LW_POP_PROMOTIONS_PER_DAY,
    demotionsPerDay: config.LW_POP_DEMOTIONS_PER_DAY,
    demotionRecentDays: config.LW_POP_DEMOTION_RECENT_DAYS,
    seed: config.LW_POP_SEED,
  });
  registerPopulation(tickRegistry, {
    flows: {
      seed: config.LW_POP_SEED,
      rates: resolvePopulationRates(config.LW_POP_RATES),
      protectSlice: config.LW_POP_PROTECT_SLICE,
    },
    // Migração (F3-04): emigração, imigração e migração interna, depois dos fluxos do F3-03.
    migration: {
      seed: config.LW_POP_SEED,
      rates: resolveMigrationRates(config.LW_POP_MIGRATION_RATES),
      protectSlice: config.LW_POP_PROTECT_SLICE,
    },
  });

  // Justiça (ADR 0009, etapa 2): o tick médio só enfileira; o JusticeWorker executa. Só com
  // LW_JUSTICE_ENABLED (desligada por padrão). Regras lidas do ambiente; semente do mundo = LW_POP_SEED.
  // Com a agressão ligada (ADR 0013, AGR-04), a prisão e a condenação avisam o domínio dela: o
  // `arrested_after_report` no par e o job da indenização.
  const agrOn = activityCfg.enabled && activityCfg.agr.enabled;
  // A briga no mundo (AGR-03): só com a capacidade `confront` na ponte. Sem ela, a cena nem nasce e o
  // job grava uma vez o alerta agr.bridge_unsupported (AGR-T17).
  const confrontOn = agrOn && activityCfg.agr.bridgeConfront;
  if (agrOn && !confrontOn) {
    logger.warn({ alert: 'agr.bridge_unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'agressão: ponte sem a capacidade confront; a raiva fica só no tom');
  }
  const justiceOpts: JusticeOptions | null = config.LW_JUSTICE_ENABLED
    ? {
        rules: loadJusticeRules(process.env),
        worldSeed: config.LW_POP_SEED,
        ...(agrOn ? { hooks: aggressionJusticeHooks(activityCfg.agr.rel) } : {}),
      }
    : null;
  if (justiceOpts) registerJusticeTicks(tickRegistry, justiceOpts);

  // Orçamento de IA (#27): instância única do motor; reservas órfãs (processo morreu entre a
  // reserva e o commit) fecham pelo estimado no tick lento. Quem chamar a IA usa esta instância.
  const aiBudgetCfg = loadAiBudgetEnv(process.env);
  const aiBudget = new PgAiBudget(pool, { ...aiBudgetCfg, logger });
  aiBudget.registerTicks(tickRegistry, config.LW_AI_STALE_RESERVATION_S * 1000);
  const uncapped = uncappedPurposes(aiBudgetCfg);
  if (uncapped.length > 0) logger.warn({ purposes: uncapped }, 'orçamento de IA: sem teto efetivo para estes usos (a reserva os recusa)');

  const metrics = new EngineMetrics();

  // Camadas de atividade (ADR 0007, F3-07): a rotina fora de cena (C4) roda como job layer_a por
  // cidadão, fora da transação do tick. O plano da camada B reserva no MESMO orçamento (plan:global).
  let activity: ActivityService | null = null;
  if (activityCfg.enabled) {
    // Agressão autônoma (ADR 0013): o motor de tarefas nasce depois; o fechamento ajuda por referência.
    activity = new ActivityService({
      pool,
      clock,
      cfg: activityCfg,
      logger,
      budget: aiBudget,
      agr: {
        tasks: {
          signal: (client, taskId, signal, causedBy) => taskEngine.signal(client, taskId, signal, causedBy),
          // O DRIVE_TO a pé do executor do atentado (ADR 0015 §6.3, DIR-05).
          insertPlan: (client, input) => taskEngine.insertPlan(client, input),
        },
        ...(confrontOn ? { emitter: bridgeConfrontEmitter() } : {}),
        ...(justiceOpts?.rules ? { justice: justiceOpts.rules } : {}),
      },
    });
    if (activityCfg.bUseLlm) {
      logger.warn('LW_ACTIVITY_B_USE_LLM ignorado: ainda não há planner com LLM (o plano da camada B usa regras)');
    }
  }

  const notifier = new PgCommandNotifier(pool, logger);
  await notifier.start();
  const outbox = new CommandOutbox({
    pool,
    notifier,
    logger,
    graceMs: config.LW_COMMAND_GRACE_S * 1000,
    execTimeoutsS: config.LW_COMMAND_EXEC_TIMEOUTS as Partial<Record<CommandType, number>>,
    moneyRetentionDays: config.LW_MONEY_RETENTION_DAYS,
  });
  // Resultados de money.* → ledger (B3) na mesma transação do resultado.
  registerMoneyResultHandlers(outbox, { logger });
  outbox.startExpiry(opts.expiryIntervalMs);

  // Motor de tarefas (C3) e turno do agente (phone.message.inbound → decisão → tarefas).
  // Paleto Bay tem teto próprio só depois do seed do governo (a região existe em `regions`).
  const regionOf = regionOfFor(new Set((await pool.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code)));
  const escortOn = config.LW_GOV_ENABLED && config.LW_GOV_ESCORT_ENABLED;
  const patrolOn = config.LW_POLICE_PATROL_ENABLED;
  const taskEngine = new TaskEngine(
    {
      clock,
      logger,
      // Com a escolta ou a patrulha ligada, os carros de escolta e as viaturas ocupam vaga no teto da região.
      density: new PhysicalDensity(
        { maxPerRegion: config.LW_PHYS_MAX_PER_REGION, fullAlertMin: config.LW_PHYS_FULL_ALERT_MIN, regionOf },
        combineAmbients([
          ...(escortOn ? [new EscortOccupants(regionOf)] : []),
          ...(patrolOn ? [new PatrolOccupants(regionOf)] : []),
        ]),
      ),
    },
    {
      materializeRadiusM: config.LW_MATERIALIZE_RADIUS_M,
      playerPositionTtlS: config.LW_PLAYER_POSITION_TTL_S,
      materializeMinDistanceM: config.LW_MATERIALIZE_MIN_DISTANCE_M,
      materializeMaxDistanceM: config.LW_MATERIALIZE_MAX_DISTANCE_M,
      materializeLeadS: config.LW_MATERIALIZE_LEAD_S,
    },
  );
  taskEngine.register({ events: eventRegistry, outbox, ticks: tickRegistry });
  // Motorista do governador de prontidão (Task F, LW_GOV_DRIVER_STANDBY_ENABLED, ligado por padrão): ponto
  // de espera perto do governador e busca com ETA real de no máximo LW_GOV_DRIVER_MAX_ETA_S.
  let standby: GovDriverStandby | undefined;
  if (config.LW_GOV_ENABLED && config.LW_GOV_DRIVER_STANDBY_ENABLED) {
    standby = new GovDriverStandby({
      cfg: { enabled: true, maxEtaS: config.LW_GOV_DRIVER_MAX_ETA_S, timeScale: config.LW_TIME_SCALE, positionTtlS: config.LW_PLAYER_POSITION_TTL_S },
      logger,
    });
    standby.register({ ticks: tickRegistry, tasks: taskEngine });
  }
  // Escolta do governador (F5-18, etapa 2): o chefe da segurança delega a corrida ao motorista e a
  // comitiva segue no tick rápido. Só com LW_GOV_ENABLED e LW_GOV_ESCORT_ENABLED (desligada por
  // padrão); sem a capacidade `escort` na ponte (LW_BRIDGE_CAPABILITIES), o motorista vai sem carros de escolta.
  let escort: GovEscort | undefined;
  if (escortOn) {
    const guardsOn = config.LW_GOV_GUARDS_ENABLED;
    escort = new GovEscort({ clock, logger, capabilities: config.LW_BRIDGE_CAPABILITIES, density: taskEngine.density, guards: guardsOn, formation: config.LW_GOV_CONVOY_FORMATION_ENABLED });
    escort.register({ ticks: tickRegistry, outbox, tasks: taskEngine });
    if (!(await ensureEscortSupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID()))) {
      logger.warn({ alert: 'gov.escort_unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'escolta: ponte sem a capacidade escort, comitiva sem carros');
    }
    // Task E: sem `guards` na ponte, os seguranças conversam, mas não descem do carro.
    if (guardsOn && !(await ensureGuardsSupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID()))) {
      logger.warn({ alert: 'gov.guards_unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'seguranças: ponte sem a capacidade guards, ficam no carro');
    }
  } else if (config.LW_GOV_ESCORT_ENABLED) {
    logger.warn('escolta: LW_GOV_ESCORT_ENABLED exige LW_GOV_ENABLED; escolta desligada');
  }
  if (config.LW_GOV_GUARDS_ENABLED && !escortOn) {
    logger.warn('seguranças: LW_GOV_GUARDS_ENABLED exige LW_GOV_ENABLED e LW_GOV_ESCORT_ENABLED; seguranças desligados');
  }
  // Presença do governador (LW_GOV_PRESENCE_ENABLED, ligado por padrão com o governo): assessoria ativa.
  if (config.LW_GOV_ENABLED && config.LW_GOV_PRESENCE_ENABLED) {
    const phones = await ensureAdvisorPhones(pool);
    if (phones > 0) logger.info({ phones }, 'governo: assessoria ganhou números no diretório');
    new GovBriefing({ cfg: { enabled: true, intervalS: config.LW_GOV_BRIEFING_INTERVAL_S }, logger }).register(tickRegistry);
    // Imprensa (c, LW_GOV_PRESS_ENABLED): a repórter pede declaração depois de projeto aprovado, lei,
    // veto ou decreto.
    if (config.LW_GOV_PRESS_ENABLED) {
      if (await ensureJournalist(pool, logger)) logger.info('governo: repórter de política criada');
      new GovPress({ cfg: { enabled: true, intervalS: config.LW_GOV_PRESS_INTERVAL_S }, logger }).register(tickRegistry);
    }
  }
  // Fala de pedestre ambiente (capacidade `ambient_talk`): roteiro sorteado do banco street_dialogues, sem IA.
  let ambient: AmbientDeps | undefined;
  if (config.LW_BRIDGE_CAPABILITIES.includes('ambient_talk')) {
    await ensureSeedDialogues(pool);
    ambient = { pool, regionOf, virtualNow: () => clock.peek(pool) };
  }
  // Imprensa com matérias (LW_PRESS_FEED_ENABLED, desligada por padrão; ADR 0016): o gerador roda com a
  // flag (as matérias e o efeito na pesquisa são do mundo); a rota do feed só com `press_feed` na ponte.
  let news: true | undefined;
  if (config.LW_PRESS_FEED_ENABLED && !config.LW_GOV_ENABLED) {
    logger.warn('imprensa: LW_PRESS_FEED_ENABLED exige LW_GOV_ENABLED; desligada');
  } else if (config.LW_PRESS_FEED_ENABLED) {
    new PressFeed({ cfg: { enabled: true, maxPerHour: config.LW_PRESS_MAX_PER_HOUR }, logger, regionOf }).register(tickRegistry);
    if (await ensurePressFeedSupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID())) news = true;
    else logger.warn({ alert: 'press.feed_unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'imprensa: ponte sem a capacidade press_feed, sem a rota do feed');
  }
  // Reconhecimento do governador na rua (LW_STREET_RECOGNITION_ENABLED, desligado por padrão): a ponte
  // pergunta, o motor decide pela aprovação da região e grava street.recognition. Sem a capacidade
  // `recognition` na ponte, as rotas não existem e o boot grava gov.recognition_unsupported.
  let recognition: RecognitionDeps | undefined;
  if (config.LW_STREET_RECOGNITION_ENABLED && !config.LW_GOV_ENABLED) {
    logger.warn('reconhecimento: LW_STREET_RECOGNITION_ENABLED exige LW_GOV_ENABLED; desligado');
  } else if (config.LW_STREET_RECOGNITION_ENABLED) {
    if (await ensureRecognitionSupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID())) {
      recognition = { pool, regionOf, virtualNow: (c) => clock.peek(c), stamp: (c, t) => clock.stamp(c, t) };
    } else {
      logger.warn({ alert: 'gov.recognition_unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'reconhecimento: ponte sem a capacidade recognition, desligado');
    }
  }
  // Polícia física, Leva 1 (LW_POLICE_PATROL_ENABLED, desligada por padrão): viaturas que patrulham
  // perto do jogador e abordam por ordem do admin. Sem a capacidade `patrol` na ponte, nada é emitido e o
  // boot grava police.patrol_unsupported.
  if (patrolOn) {
    if (await ensurePatrolSupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID())) {
      await ensurePatrolRules(pool, {
        centsPerCar: config.LW_POLICE_PATROL_CENTS_PER_CAR,
        minCars: config.LW_POLICE_PATROL_MIN_CARS,
        maxCars: config.LW_POLICE_PATROL_MAX_CARS,
        radiusM: config.LW_POLICE_PATROL_RADIUS_M,
      });
      new PolicePatrol({ clock, logger, playerFreshS: config.LW_POLICE_PATROL_PLAYER_FRESH_S, density: taskEngine.density }).register({
        ticks: tickRegistry,
        outbox,
        tasks: taskEngine,
      });
    } else {
      logger.warn({ alert: 'police.patrol_unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'patrulha: ponte sem a capacidade patrol, viaturas desligadas');
    }
  }
  // Prólogo jogável "A Posse" (roteiro v1 §4; LW_STORY_PROLOGUE_ENABLED, desligado por padrão): o motor de
  // cenas decide o passo e a ponte executa (story.scene). Registrado depois de government.bind_player: no
  // player.loaded, o vínculo do governador já está gravado. Sem a capacidade `story`, não começa.
  if (config.LW_STORY_PROLOGUE_ENABLED && !config.LW_GOV_ENABLED) {
    logger.warn('prólogo: LW_STORY_PROLOGUE_ENABLED exige LW_GOV_ENABLED; desligado');
  } else if (config.LW_STORY_PROLOGUE_ENABLED) {
    if (await ensureStorySupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID())) {
      await ensureProloguePlaces(pool);
      new StoryRunner({
        def: PROLOGUE_DEF,
        services: {
          tasks: taskEngine,
          ...(escort ? { escort } : {}),
          talk: config.LW_BRIDGE_CAPABILITIES.includes('talk'),
          timeScale: config.LW_TIME_SCALE,
        },
        logger,
        positionTtlS: config.LW_PLAYER_POSITION_TTL_S,
      }).register({ events: eventRegistry, ticks: tickRegistry });
    } else {
      logger.warn({ alert: 'story.unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'prólogo: ponte sem a capacidade story, desligado');
    }
  }
  // Camadas depois do motor de tarefas: na transação do evento, a ordem de travas é cidadão →
  // trava de C → linha de camada (src/activity/store.ts), a mesma do gatilho de posição.
  activity?.register(tickRegistry, eventRegistry);
  if (confrontOn) {
    registerConfrontBridge({ outbox, events: eventRegistry, logger }, { cfg: activityCfg.agr, virtualNow: (c) => clock.peek(c) });
  }
  // O turno roda no worker, fora da transação do evento (ADR 0004 §4.1). Parser: regras por
  // padrão; com LW_LLM_ENABLED=true, LW_LLM_MODEL e teto global efetivo, o adaptador LLM, que
  // reserva no orçamento persistente antes de cada chamada e recai nas regras sem saldo.
  // Um cliente do SDK para o parser e para a resposta (mesmo modelo e orçamento).
  const llmClient = createLlmClient(process.env);
  const parser = createIntentParser({ env: process.env, budget: aiBudget, log: logger, gov: config.LW_GOV_ENABLED, ...(llmClient ? { client: llmClient } : {}) });
  // Resposta em linguagem natural (ADR 0004 §6): com LW_LLM_REPLY_ENABLED=true e o LLM ligado, o
  // LlmReplyComposer, sempre sob o ReplyGuard e o ImmersionGuard; senão, só templates.
  const replyComposer = createReplyComposer({ env: process.env, budget: aiBudget, log: logger, ...(llmClient ? { client: llmClient } : {}) });
  // Pedido político (governo ligado): a IA escolhe a resposta dentro das opções da regra (mesmo orçamento).
  const politicalChooser = config.LW_GOV_ENABLED ? createPoliticalChooser({ env: process.env, budget: aiBudget, log: logger, ...(llmClient ? { client: llmClient } : {}) }) : null;
  // Voz no jogo (LW_VOICE_ENABLED, desligada por padrão): fala do NPC em áudio e microfone do jogador.
  // Sem a capacidade `voice` na ponte, as rotas não existem e o boot grava voice.unsupported.
  let voice: VoiceDeps | undefined;
  if (config.LW_VOICE_ENABLED) {
    if (await ensureVoiceSupport(pool, config.LW_BRIDGE_CAPABILITIES, randomUUID())) {
      voice = createVoiceDeps(config, { pool, logger, judge: createOptionJudge({ env: process.env, log: logger, budget: aiBudget, ...(llmClient ? { client: llmClient } : {}) }) });
      if (!config.LW_VOICE_PIPER_EXE) logger.warn('voz: sem LW_VOICE_PIPER_EXE; só falas pré-geradas ou em cache têm áudio');
    } else {
      logger.warn({ alert: 'voice.unsupported', capabilities: config.LW_BRIDGE_CAPABILITIES }, 'voz: ponte sem a capacidade voice, desligada');
    }
  }
  const rulesParser = createIntentParser({ env: { ...process.env, LW_LLM_ENABLED: 'false' }, gov: config.LW_GOV_ENABLED });
  // Prazo do turno acima do pior caso do LLM (timeout × (1 + retries)); senão a tentativa final
  // do SDK seria sempre cortada pelo prazo.
  const turnTimeout = parser.name === 'llm' ? effectiveTurnTimeoutMs(config.LW_AGENT_TURN_TIMEOUT_MS, process.env) : { ms: config.LW_AGENT_TURN_TIMEOUT_MS };
  if (turnTimeout.raisedFrom !== undefined) {
    logger.warn(
      { configured_ms: turnTimeout.raisedFrom, llm_worst_case_ms: turnTimeout.llmWorstCaseMs, turn_timeout_ms: turnTimeout.ms },
      'agente: LW_AGENT_TURN_TIMEOUT_MS abaixo do pior caso do LLM; prazo do turno elevado',
    );
  }
  // Relações, atos sociais e carma (ADR 0010): configuração LW_REL_* e consumidor pós-COMMIT.
  const relations = loadRelConfig(process.env);
  // A versão das regras do replay nasce no boot, numa transação própria (nenhum turno a cria).
  await warmRulesVersion(pool, relations.rules);
  // Governo (ADR 0011): opções únicas para o tesouro, o legislativo e o lobby por conversa.
  const govOpts = govOptions({
    ...govOptionsFromConfig(config),
    votingDays: config.LW_GOV_VOTING_DAYS,
    sanctionDays: config.LW_GOV_SANCTION_DAYS,
    voteWeights: resolveVoteWeights(config.LW_GOV_VOTE_WEIGHTS),
    offerAppoint: config.LW_GOV_OFFER_APPOINT,
    taxMinBps: config.LW_GOV_TAX_MIN_BPS,
    taxMaxBps: config.LW_GOV_TAX_MAX_BPS,
    freezeMaxBps: config.LW_GOV_FREEZE_MAX_BPS,
    openBillsMax: config.LW_GOV_OPEN_BILLS_MAX,
    worldSeed: config.LW_GOV_WORLD_SEED,
    commitmentDeadlineH: relations.commitmentDefaultDeadlineH,
    // Mão única: com a crise já semeada, o mundo segue em modo crise mesmo com a flag desligada (a
    // linha de fiscal_params da crise continua valendo; desligar só o fechamento deixaria o custeio da
    // crise sem cheque especial, juros nem nota). Abaixo, alerta no boot.
    fiscalCrisis: config.LW_GOV_ENABLED && (config.LW_GOV_FISCAL_CRISIS || (await crisisSeeded(pool))),
    pressFeed: config.LW_GOV_ENABLED && config.LW_PRESS_FEED_ENABLED,
  });
  // Estado quebrado (roteiro v1, §10.1): semeia uma vez o estado inicial da crise (idempotente).
  if (config.LW_GOV_FISCAL_CRISIS && !config.LW_GOV_ENABLED) {
    logger.warn('governo: LW_GOV_FISCAL_CRISIS exige LW_GOV_ENABLED; crise fiscal desligada');
  }
  if (govOpts.fiscalCrisis && !config.LW_GOV_FISCAL_CRISIS) {
    await pool.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.fiscal_crisis_sticky', 'warning', 'boot:gov', '{}'::jsonb)`);
    logger.warn({ alert: 'gov.fiscal_crisis_sticky' }, 'governo: crise fiscal já semeada; LW_GOV_FISCAL_CRISIS=false não a desliga (o tesouro segue em modo crise)');
  } else if (govOpts.fiscalCrisis) {
    const crisis = await seedFiscalCrisis(pool, govOpts);
    if (crisis.skipped) logger.warn({ alert: 'gov.fiscal_crisis_unseeded' }, 'governo: crise fiscal sem o governo semeado (npm run seed -- --gov)');
    else if (!crisis.already) {
      logger.warn(
        {
          alert: 'gov.fiscal_crisis_seeded',
          first_week: crisis.first_week,
          revenue_ref_cents: crisis.revenue_ref_cents,
          previous_balance_cents: crisis.previous_balance_cents,
          opening_cents: crisis.opening_cents,
          shadowed_fiscal_params: crisis.shadowed_fiscal_params,
        },
        'governo: estado inicial da crise fiscal semeado (caixa levado ao do roteiro; leis fiscais futuras cobertas pela da crise)',
      );
    }
  }
  // Painel do governador (ADR 0011 §5): gov.action → gov.panel, só com LW_GOV_ENABLED. Com a ponte
  // abaixo da v0.5 do contrato, nada do painel é emitido e o boot grava gov.panel_unsupported.
  if (config.LW_GOV_ENABLED) {
    registerGovPanel(eventRegistry, {
      decreeShiftBps: config.LW_GOV_DECREE_SHIFT_BPS,
      actionRate: config.LW_GOV_ACTION_RATE,
      contractVersion: config.LW_BRIDGE_CONTRACT_VERSION,
      law: govOpts,
      ...(govOpts.fiscalCrisis ? { gov: withFiscalCrisis(defaultGovRegistry()) } : {}),
    });
    if (!(await ensureGovPanelSupport(pool, config.LW_BRIDGE_CONTRACT_VERSION, randomUUID()))) {
      logger.warn({ alert: 'gov.panel_unsupported', contract_version: config.LW_BRIDGE_CONTRACT_VERSION }, 'governo: ponte abaixo da v0.5, painel desligado');
    }
  }
  // Diretor político (ADR 0015): gatilhos no tick médio (só SQL) e os jobs pol_select / pol_eval no
  // worker das camadas. Exige o governo e as camadas; desligado por padrão (LW_DIR_ENABLED).
  const dirCfg = loadDirectorConfig(process.env);
  const dirMount = directorMount(dirCfg, { gov: config.LW_GOV_ENABLED, activity: activity !== null });
  const dirOn = dirMount === 'full';
  if (dirCfg.enabled && !dirOn) {
    logger.warn({ gov: config.LW_GOV_ENABLED, activity: activity !== null }, 'diretor: LW_DIR_ENABLED exige LW_GOV_ENABLED e as camadas de atividade; diretor desligado');
  }
  if (dirMount === 'contract_only' && activity) {
    // A chave de desligar (revisão delta do #136, R1): com o diretor desligado, o worker ainda monta os
    // jobs do contrato em curso (pol_strike, dir_contract_pay) com a configuração desligada, e eles
    // abortam com `disabled` e cancelam a aproximação. pol_select e pol_eval não rodam (enabled=false).
    activity.worker.setPolitics({ cfg: { ...dirCfg, enabled: false }, gov: govOpts, rel: relations, metrics });
  } else if (dirOn && activity) {
    await ensureDirectorCitizen(pool);
    const phones = await ensureDirectorPhones(pool);
    // DIR-05 (§6.3 item 6): o conjunto fixo de executores e intermediários nasce no boot, só com o
    // atentado ligado (nunca por migração).
    if (dirCfg.attackEnabled) {
      const n = await ensureContractors(pool);
      if (n > 0) logger.info({ created: n }, 'diretor: executores e intermediários do atentado criados');
    }
    registerDirectorTicks(tickRegistry, dirCfg, { lockMs: activityCfg.tickLockTimeoutMs, statementMs: activityCfg.tickStatementTimeoutMs });
    // DIR-03 (§7): com LW_DIR_USE_LLM, o escolhedor LLM com o mesmo cliente, modelo e orçamento do
    // parser (subescopo director:global); sem chave ou sem LLM, só a regra.
    const llm = createDirectorChooser({
      env: process.env,
      useLlm: dirCfg.useLlm,
      timeoutMs: dirCfg.llmTimeoutMs,
      budget: aiBudget,
      log: logger,
      ...(llmClient ? { client: llmClient } : {}),
    });
    activity.worker.setPolitics({ cfg: dirCfg, gov: govOpts, rel: relations, metrics, ...(llm ? { llm } : {}) });
    logger.info({ phones_assigned: phones, workers: dirCfg.workers, chooser: llm ? 'llm' : 'rules' }, 'diretor: político ligado');
  }
  // Provocação da agressão autônoma (insulto/ameaça confirmados): só com LW_AGR_ENABLED.
  const provocation = activityCfg.enabled ? provocationHook(activityCfg.agr, logger) : undefined;
  const agent = new AgentService({
    pool,
    clock,
    engine: taskEngine,
    logger,
    parser,
    rulesParser,
    metrics,
    replyComposer,
    politicalChooser,
    replyMetrics: metrics,
    relations,
    ...(config.LW_GOV_ENABLED ? { politics: new GovernmentPolitics(relations, govOpts) } : {}),
    ...(provocation ? { provocation } : {}),
    ...(escort ? { delegation: escort } : {}),
    ...(standby ? { standby } : {}),
    // Presença do governador (b): cara a cara, o cidadão pode reconhecer o governador pela fama.
    ...(config.LW_GOV_ENABLED && config.LW_GOV_PRESENCE_ENABLED ? { publicRole: publicRoleOf } : {}),
    config: {
      turnTimeoutMs: turnTimeout.ms,
      inboundMaxAgeS: config.LW_AGENT_INBOUND_MAX_AGE_S,
      // Conversa presencial (npc.say) só com a capacidade `talk` da ponte.
      talkEnabled: config.LW_BRIDGE_CAPABILITIES.includes('talk'),
      // Cargo público do NPC no turno (pedido político, registro do governo) e memórias no contexto.
      civic: config.LW_GOV_ENABLED,
      memoryTokens: config.LW_AGENT_MEMORY_TOKENS,
      briefChars: config.LW_AGENT_BRIEF_CHARS,
      validator: {
        ...DEFAULT_VALIDATOR_CONFIG,
        // Apressar só com a flag E a capacidade `rush` da ponte (a ponte antiga recusa o estilo).
        rushEnabled: config.LW_RUSH_ENABLED && config.LW_BRIDGE_CAPABILITIES.includes('rush'),
        rushMaxPerDay: config.LW_RUSH_MAX_PER_DAY,
      },
    },
  });
  logger.info({ parser: agent.parserName, reply: replyComposer ? 'llm' : 'template' }, 'agente: parser do turno');
  const agentWorker = new AgentTurnWorker(
    { pool, agent, logger },
    { pollMs: config.LW_AGENT_WORKER_POLL_MS, concurrency: config.LW_AGENT_WORKER_CONCURRENCY },
  );
  agentWorker.register(eventRegistry);
  await agentWorker.start();

  // Óbitos anteriores ao #52: fecha o que ficou aberto (ocupações, vagas, sucessões, domicílio),
  // com auditoria e a hora virtual do óbito. Idempotente: sem pendência, não grava nada. Falha num
  // cidadão não impede o boot (fica no log). Teto por boot (DEATH_REPROCESS_MAX_PER_BOOT): o resto
  // segue no tick lento, registrado abaixo.
  // Roda antes do agendador DESTA instância, mas não exclui outra instância que esteja líder e rode
  // a folha e os fluxos ao mesmo tempo. Não precisa: a trava do cidadão vem primeiro (mesma ordem da
  // folha, NPC → contrato), vaga e sucessão têm chave única, e quem chega em segundo espera o FOR
  // UPDATE, não muda nada e não grava auditoria.
  await reprocessPendingDeaths(pool, { logger });
  registerDeathReprocessTick(tickRegistry);

  const scheduler = new TickScheduler({
    pool,
    clock,
    registry: tickRegistry,
    logger,
    intervals: {
      fast: config.LW_TICK_FAST_S,
      medium: config.LW_TICK_MEDIUM_S,
      slow: config.LW_TICK_SLOW_S,
      demographic: config.LW_TICK_DEMOGRAPHIC_S,
    },
    checkpointMs: config.LW_CLOCK_CHECKPOINT_MS,
    metrics,
    // Eleição por advisory lock do Postgres: por mundo (banco) e independente do Redis.
    lease: new PgLeaderLock(pool, logger),
  });
  scheduler.start();
  activity?.start();
  const reconciliations = new ReconciliationWorker(pool, logger);
  reconciliations.start();
  // Economia dos NPCs (ADR 0008): fechamento semanal por domicílio, coortes e conferências.
  // Só com LW_ECON_ENABLED (desligada por padrão; calibrada no F4-01, docs/economia-calibracao.md).
  const economy = config.LW_ECON_ENABLED
    ? new EconomyWorker(pool, economyOptionsFromConfig(config), logger, config.LW_ECON_PASS_INTERVAL_MS)
    : null;
  economy?.start();
  const justice = justiceOpts ? new JusticeWorker(pool, justiceOpts, logger) : null;
  justice?.start();
  // Governo (ADR 0011): job do tesouro e vínculo do jogador. Só com LW_GOV_ENABLED (desligado por
  // padrão); o tesouro precisa do consumo das coortes, que vem da economia (LW_ECON_ENABLED).
  if (config.LW_GOV_ENABLED && !config.LW_ECON_ENABLED) {
    logger.warn({ alert: 'gov.treasury_without_economy' }, 'governo ligado sem a economia: o tesouro não fecha semanas');
  }
  const govTreasury =
    config.LW_GOV_ENABLED && config.LW_ECON_ENABLED
      ? new GovTreasuryWorker(pool, govOpts, logger, config.LW_ECON_PASS_INTERVAL_MS)
      : null;
  govTreasury?.start();
  // Legislativo (sessões, sanções, posses): só com LW_GOV_ENABLED; não depende da economia.
  const govLegislature = config.LW_GOV_ENABLED ? new GovLegislatureWorker(pool, relations, govOpts, logger) : null;
  govLegislature?.start();
  const promotions = new PromotionWorker(pool, logger);
  promotions.start();
  // Medidas do governo nas relações (fonte politics, emenda 3 do ADR 0011): só com LW_GOV_ENABLED.
  const relationsConsumer = new RelationshipEventConsumer({
    pool,
    cfg: relations,
    now: (c) => clock.peek(c),
    logger,
    ...(config.LW_GOV_ENABLED ? { policy: new GovPolicyReactions(govOpts, relations.rules) } : {}),
  });
  relationsConsumer.start();

  const app = await buildApp({
    config,
    pool,
    logger,
    clock,
    eventRegistry,
    outbox,
    metrics,
    physical: { density: taskEngine.density, watch: taskEngine.densityWatch },
    ...(recognition ? { recognition } : {}),
    ...(voice ? { voice } : {}),
    ...(news ? { news } : {}),
    ...(ambient ? { ambient } : {}),
    // Residência oficial do governador (GET /v1/bridge/residence): só com o governo ligado.
    ...(config.LW_GOV_ENABLED && config.LW_GOV_RESIDENCE_ENABLED ? { residence: { prologueEnabled: config.LW_STORY_PROLOGUE_ENABLED && config.LW_BRIDGE_CAPABILITIES.includes('story') } } : {}),
  });
  app.addHook('preClose', () => notifier.close());
  if (opts.listen !== false) await app.listen({ host: config.LW_HOST, port: config.LW_PORT });
  else await app.ready();

  let stopped = false;
  return {
    config,
    pool,
    redis,
    clock,
    eventRegistry,
    tickRegistry,
    outbox,
    scheduler,
    app,
    aiBudget,
    metrics,
    activity,
    agentWorker,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await agentWorker.stop(); // turnos em andamento terminam antes de o pool fechar
      await activity?.stop();
      await scheduler.stop(); // grava o checkpoint final do relógio
      await reconciliations.stop();
      await economy?.stop();
      await justice?.stop();
      await govTreasury?.stop();
      await govLegislature?.stop();
      await promotions.stop();
      await relationsConsumer.stop();
      outbox.stopExpiry();
      await app.close();
      voice?.tts.close();
      redis.disconnect();
      await pool.end();
    },
  };
}
