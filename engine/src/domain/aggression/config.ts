// Configuração da agressão autônoma (ADR 0013 §9). Desligada por padrão (LW_AGR_ENABLED=false):
// com ela desligada nenhum gatilho enfileira job. Os pesos e limiares das fórmulas do §4.4 ficam
// em `AGR_FORMULA` e, com os parâmetros de decisão da configuração, entram no hash de
// `agr_rules_versions` (cada avaliação grava a versão usada, como o rel_rules_versions).
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { loadRelConfig, type RelConfig } from '../relations/config.js';

/** Nome da capacidade da ponte que traz a briga no mundo (ADR 0013 §7, AGR-03). */
export const AGR_CAPABILITY = 'confront';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const num = (def: number, min: number, max: number) => z.coerce.number().min(min).max(max).default(def);
const int = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def);

export const agrEnvSchema = z.object({
  LW_AGR_ENABLED: bool.default(false),
  LW_AGR_MAX_STEP: int(3, 1, 5),
  LW_AGR_TRIGGER_RADIUS_M: num(15, 1, 500),
  LW_AGR_WITNESS_RADIUS_M: num(30, 1, 500),
  LW_AGR_POLICE_RADIUS_M: num(80, 1, 1000),
  LW_AGR_ENCOUNTER_CHECK_S: int(30, 1, 3600),
  LW_AGR_STEP_DWELL_S: num(8, 0, 600),
  LW_AGR_HYSTERESIS: num(10, 0, 100),
  LW_AGR_FALL_HP: int(100, 1, 400),
  LW_AGR_BRAWL_STOP_MARGIN_HP: int(30, 0, 200),
  LW_AGR_NPC_COOLDOWN_H: num(24, 0, 10_000),
  LW_AGR_PAIR_COOLDOWN_H: num(72, 0, 10_000),
  LW_AGR_PAIR_COOLDOWN_VERBAL_H: num(2, 0, 10_000),
  LW_AGR_MAX_SCENES_PER_DAY: int(2, 0, 100),
  LW_AGR_MAX_VS_PLAYER_PER_DAY: int(1, 0, 100),
  LW_AGR_MIN_REAL_GAP_MIN: num(20, 0, 100_000),
  LW_AGR_LETHAL_P: num(0.03, 0, 1),
  LW_AGR_LETHAL_MAX_PER_WEEK: int(1, 0, 100),
  LW_AGR_FIREARM_P: num(0.02, 0, 1),
  LW_AGR_GRACE_MIN: num(30, 0, 100_000),
  LW_AGR_SCENE_MAX_S: int(90, 1, 3600),
  LW_AGR_EPISODE_MAX_S: int(900, 30, 86_400),
  LW_AGR_RESTITUTION_CENTS: int(200_000, 0, 100_000_000),
  // DIR-05 (ADR 0015 §6.3): a cena encomendada pelo diretor político (gatilho `contract`). P do
  // gatilho em pontos e o sorteio do freio no lugar de LW_AGR_LETHAL_P.
  LW_DIR_CONTRACT_P: num(40, 0, 100),
  LW_DIR_CONTRACT_LETHAL_P: num(0.5, 0, 1),
  // A chave do atentado (o gatilho `contract` só vale com o diretor e o atentado ligados).
  LW_DIR_ENABLED: bool.default(false),
  LW_DIR_ATTACK_ENABLED: bool.default(false),
  // Capacidades da ponte (docs/CONTRACT.md, regra da v0.5: extensão nova = capacidade nomeada). A
  // cena só cria o comando com `confront` na lista (ADR 0013 §7, AGR-03).
  LW_BRIDGE_CAPABILITIES: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((x) => x.trim()).filter((x) => x !== '')),
  LW_POP_SEED: z.string().min(1).max(64).default('mvp'),
});

/** Pesos e limiares do §4.4 e dos gatilhos do §4.2. Mudar um deles muda o replay: nova versão. */
export const AGR_FORMULA = {
  /** I = (A + 0,5 G + P) × (0,5 + temper) − 0,3 max(F, 0) */
  grudgeWeight: 0.5,
  temperBase: 0.5,
  affectionWeight: 0.3,
  /** C = 15 + 20 warmth + 10 W + 25 Pol + 15 Pub + 10 Rec */
  containBase: 15,
  containWarmth: 20,
  containWitness: 10,
  containPolice: 25,
  containAuthority: 15,
  containCustody: 10,
  witnessCap: 3,
  /** Limiar de N para cada degrau (D1..D5). */
  thresholds: [10, 30, 45, 70, 85],
  /** Chance máxima e divisor de cada degrau de D2 a D5: min(teto, (N − limiar) / divisor). */
  chanceCap: { 2: 0.6, 3: 0.4 } as Record<number, number>,
  chanceDiv: { 2: 50, 3: 60, 4: 300, 5: 500 } as Record<number, number>,
  /** Peso da provocação por intensidade aplicada (§4.2). */
  provocationInsult: 5,
  provocationThreat: 8,
  /** Provocação do gatilho scene_step quando o jogador bate no NPC. */
  sceneStepHit: 30,
} as const;

export interface AggressionConfig {
  enabled: boolean;
  maxStep: number;
  triggerRadiusM: number;
  witnessRadiusM: number;
  policeRadiusM: number;
  encounterCheckS: number;
  stepDwellS: number;
  hysteresis: number;
  fallHp: number;
  brawlStopMarginHp: number;
  npcCooldownH: number;
  pairCooldownH: number;
  pairCooldownVerbalH: number;
  maxScenesPerDay: number;
  maxVsPlayerPerDay: number;
  minRealGapMin: number;
  lethalP: number;
  lethalMaxPerWeek: number;
  firearmP: number;
  graceMin: number;
  sceneMaxS: number;
  /** Teto REAL do episódio de queda para o fechamento da cena esperar o fim dele (§5.1, AGR-04). */
  episodeMaxS: number;
  /** Teto da indenização paga ao jogador pelo domicílio do agressor condenado (§6.4, AGR-04). */
  restitutionCents: number;
  /**
   * Cena encomendada (ADR 0015 §6.3, DIR-05): P do gatilho `contract` (pontos), que vale como piso da
   * provocação em toda avaliação da cena, e a chance do ramo sem freio no lugar de `lethalP`.
   */
  contractP: number;
  contractLethalP: number;
  /**
   * LW_DIR_ENABLED e LW_DIR_ATTACK_ENABLED (DIR-05): o gatilho `contract` só vale com os dois ligados (a
   * chave de desligar do operador para o contrato em curso, revisão do #136 B3).
   */
  contractEnabled: boolean;
  /**
   * A ponte declara a capacidade `confront` (LW_BRIDGE_CAPABILITIES): `npc.confront`, o `npc.drive_to` a pé
   * (`on_foot`, a aproximação do executor da DIR-05), `npc.combat` e `player.health_state`.
   */
  bridgeConfront: boolean;
  /** Semente do mundo (LW_POP_SEED): entra no sorteio de cada degrau. */
  worldSeed: string;
  /** Configuração das relações (leitura do par e do temperamento). */
  rel: RelConfig;
  /** Relógio REAL em ms (tempo mínimo por degrau, duração da cena, intervalo entre cenas). Testes trocam. */
  realNowMs: () => number;
}

export function loadAggressionConfig(env: Record<string, string | undefined>): AggressionConfig {
  const e = agrEnvSchema.parse(
    Object.fromEntries(Object.entries(env).filter(([k, v]) => /^LW_(AGR_|BRIDGE_CAPABILITIES$|POP_SEED$|DIR_CONTRACT_P$|DIR_CONTRACT_LETHAL_P$|DIR_ENABLED$|DIR_ATTACK_ENABLED$)/.test(k) && v !== undefined && v !== '')),
  );
  return {
    enabled: e.LW_AGR_ENABLED,
    maxStep: e.LW_AGR_MAX_STEP,
    triggerRadiusM: e.LW_AGR_TRIGGER_RADIUS_M,
    witnessRadiusM: e.LW_AGR_WITNESS_RADIUS_M,
    policeRadiusM: e.LW_AGR_POLICE_RADIUS_M,
    encounterCheckS: e.LW_AGR_ENCOUNTER_CHECK_S,
    stepDwellS: e.LW_AGR_STEP_DWELL_S,
    hysteresis: e.LW_AGR_HYSTERESIS,
    fallHp: e.LW_AGR_FALL_HP,
    brawlStopMarginHp: e.LW_AGR_BRAWL_STOP_MARGIN_HP,
    npcCooldownH: e.LW_AGR_NPC_COOLDOWN_H,
    pairCooldownH: e.LW_AGR_PAIR_COOLDOWN_H,
    pairCooldownVerbalH: e.LW_AGR_PAIR_COOLDOWN_VERBAL_H,
    maxScenesPerDay: e.LW_AGR_MAX_SCENES_PER_DAY,
    maxVsPlayerPerDay: e.LW_AGR_MAX_VS_PLAYER_PER_DAY,
    minRealGapMin: e.LW_AGR_MIN_REAL_GAP_MIN,
    lethalP: e.LW_AGR_LETHAL_P,
    lethalMaxPerWeek: e.LW_AGR_LETHAL_MAX_PER_WEEK,
    firearmP: e.LW_AGR_FIREARM_P,
    graceMin: e.LW_AGR_GRACE_MIN,
    sceneMaxS: e.LW_AGR_SCENE_MAX_S,
    episodeMaxS: e.LW_AGR_EPISODE_MAX_S,
    restitutionCents: e.LW_AGR_RESTITUTION_CENTS,
    contractP: e.LW_DIR_CONTRACT_P,
    contractLethalP: e.LW_DIR_CONTRACT_LETHAL_P,
    contractEnabled: e.LW_DIR_ENABLED && e.LW_DIR_ATTACK_ENABLED,
    bridgeConfront: e.LW_BRIDGE_CAPABILITIES.includes(AGR_CAPABILITY),
    worldSeed: e.LW_POP_SEED,
    rel: loadRelConfig(env),
    realNowMs: () => Date.now(),
  };
}

export const DEFAULT_AGR_CONFIG: AggressionConfig = loadAggressionConfig({});

/** O que decide o degrau e entra no hash da versão (as fórmulas e os parâmetros da escada). */
export function rulesParams(cfg: AggressionConfig): Record<string, unknown> {
  return {
    formula: AGR_FORMULA,
    maxStep: cfg.maxStep,
    stepDwellS: cfg.stepDwellS,
    hysteresis: cfg.hysteresis,
    lethalP: cfg.lethalP,
    firearmP: cfg.firearmP,
    contractP: cfg.contractP,
    contractLethalP: cfg.contractLethalP,
    triggerRadiusM: cfg.triggerRadiusM,
    witnessRadiusM: cfg.witnessRadiusM,
    policeRadiusM: cfg.policeRadiusM,
  };
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function agrRulesHash(cfg: AggressionConfig): string {
  return createHash('sha256').update(canonical(rulesParams(cfg))).digest('hex').slice(0, 32);
}

