// Configuração do diretor político (ADR 0015 §12). Desligado por padrão (LW_DIR_ENABLED=false): com
// ele desligado o `dir.enqueue` não grava nada e o worker não pega job do diretor. Os pesos e
// limiares das fórmulas do §4.2 e do §5 ficam em `DIR_FORMULA` e, com os parâmetros de decisão da
// configuração, entram no hash de `dir_rules_versions` (cada avaliação grava a versão usada).
import { createHash } from 'node:crypto';
import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const int = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def);
const num = (def: number, min: number, max: number) => z.coerce.number().min(min).max(max).default(def);

export const dirEnvSchema = z.object({
  LW_DIR_ENABLED: bool.default(false),
  // DIR-03: o LLM escolhe entre as opções válidas e escreve o texto; desligado, a regra e os templates.
  LW_DIR_USE_LLM: bool.default(false),
  LW_DIR_LLM_TIMEOUT_MS: int(8000, 100, 120_000),
  LW_DIR_TRIGGER_BATCH: int(50, 1, 10_000),
  LW_DIR_MIN_STAKE: int(250, 0, 2000),
  LW_DIR_POLL_DROP: int(5, 1, 200),
  LW_DIR_MAX_CANDIDATES_PER_EVENT: int(5, 1, 100),
  LW_DIR_MAX_ACTS_PER_DAY: int(6, 0, 1000),
  LW_DIR_MAX_HOSTILE_PER_DAY: int(3, 0, 1000),
  LW_DIR_MAX_ACTS_PER_REAL_H: int(4, 0, 1000),
  LW_DIR_NPC_COOLDOWN_H: int(12, 0, 10_000),
  LW_DIR_STEP_DWELL_H: int(24, 0, 10_000),
  LW_DIR_HYSTERESIS: int(100, 0, 1000),
  LW_DIR_MSG_INTERVAL_S: int(900, 0, 1_000_000),
  LW_DIR_LOBBY_TARGETS: int(2, 1, 15),
  LW_DIR_OBSTRUCT_MIN: int(2, 1, 15),
  LW_DIR_COLLECT_WINDOW_H: int(24, 1, 10_000),
  LW_DIR_CONSPIRACY_GAP_D: int(56, 0, 10_000),
  LW_DIR_CONSPIRACY_INVITES: int(2, 1, 15),
  LW_DIR_CONSPIRACY_FORMING_TTL_D: int(7, 1, 10_000),
  LW_DIR_WARNING_LEAD_MIN: int(60, 0, 100_000),
  // DIR-05 (§6.3): o atentado. Desligado, a escada nunca passa do N4.
  LW_DIR_ATTACK_ENABLED: bool.default(false),
  LW_DIR_ATTACK_P: num(0.2, 0, 1),
  LW_DIR_ATTACK_MAX_PER_4W: int(1, 0, 100),
  LW_DIR_ATTACK_MIN_REAL_GAP_H: int(72, 0, 100_000),
  LW_DIR_ATTACK_MIN_REAL_H: int(24, 0, 100_000),
  LW_DIR_CONSPIRACY_MIN_DAYS: int(3, 0, 10_000),
  LW_DIR_CONTRACT_CENTS: int(500_000, 1, 100_000_000),
  LW_DIR_STRIKE_MAX_TRIES: int(3, 1, 20),
  LW_DIR_RECRUIT_CITIZENS: bool.default(false),
  LW_ACTIVITY_WORKERS_DIR: int(1, 0, 16),
});

/**
 * Pesos e limiares (milésimos, inteiros e truncados). Mudar um deles muda o replay: nova versão.
 *   stake = |D| + trunc(w_Rs × |R| / 1000), com D = clamp(trunc((w_I × I + w_P × P) / 1000))   (§4.2)
 *   H = clamp(trunc(600 K / 1000) + trunc(300 max(0, −R) / 1000) + Gr, 0, 1000)                  (§5.2)
 *   C = trunc(150 × warmth × 10 / 1000) + same × trunc(250 × loyalty × 10 / 1000) + 100 rec
 *       − trunc(100 × (temper − 50) × 10 / 1000)
 *   Y = clamp(trunc(600 L / 1000) + trunc(300 max(0, R) / 1000) + 100 same, 0, 1000)
 */
export const DIR_FORMULA = {
  wI: 700,
  wP: 300,
  wRs: 300,
  hK: 600,
  hR: 300,
  cWarmth: 150,
  cLoyalty: 250,
  cRec: 100,
  cTemper: 100,
  yL: 600,
  yR: 300,
  ySame: 100,
  /** Faixas do rancor e da raiva do par NPC → governador (Gr). */
  grudge: { none: 0, resentful: 100, bitter: 200 },
  anger: { calm: 0, irritated: 50, furious: 100 },
  /** Limiar de Nh para cada nível (N1..N5). */
  thresholds: [150, 300, 450, 650, 850],
  /** Apoio: Y para N1 e N2 (sem campanha nem sorteio). */
  support: [150, 300],
  /**
   * Nível máximo da campanha sem o atentado (até o N4, conspirar). O N5 só existe com
   * LW_DIR_ATTACK_ENABLED (DIR-05): o job passa o teto 5 ao `stepCampaign`.
   */
  maxLevel: 4,
  /** Fecha a campanha no nível 0 depois de tantos dias virtuais com Nh abaixo de thresholds[0] − histerese. */
  closeAfterD: 7,
  /** Decreto, nota e pesquisa: participação por degrau da nota e pela pesquisa. */
  ratingStep: 500,
  pollScale: 10,
  /** Fato recente (horas virtuais) para a posição pública sem projeto em votação. */
  positionWindowH: 48,
  /** Carma dos atos do N2 e N3 (ADR 0010 §5.1 e §6.4): vazar, ameaçar, trair. */
  karma: { leak: -2, threat: -3, broken: -4, conspire: -8, attack: -25 },
  /** N5 (§6.3 item 5): temperamento mínimo do mandante; e rancor `bitter` ou raiva `furious`. */
  attackTemper: 70,
  /** Faixa da distância (m) do ponto escondido do executor ao governador (§6.3, a geometria do standby). */
  strikeSpotM: [150, 450],
  /**
   * Conspiração (§6.1): o convidado aceita com Nh ≥ thresholds[2] (450); o vice soma ao sorteio do N4
   * trunc(conspireAmb × amb / 1000) por mil (amb = npc_interests.ambition, 0 a 1000).
   */
  conspireAmb: 100,
  /** Confiança (pontos) que os titulares do partido do governador perdem em quem vaza. */
  leakTrustPts: -5,
} as const;

export interface DirectorConfig {
  enabled: boolean;
  useLlm: boolean;
  /** Tempo máximo da chamada do LLM (§8.2); esgotado, a regra escolhe na mesma tentativa. */
  llmTimeoutMs: number;
  triggerBatch: number;
  minStake: number;
  pollDrop: number;
  maxCandidates: number;
  maxActsPerDay: number;
  maxHostilePerDay: number;
  maxActsPerRealH: number;
  npcCooldownH: number;
  stepDwellH: number;
  hysteresis: number;
  msgIntervalS: number;
  lobbyTargets: number;
  /** Compromissos `vote no` de outros deputados que a ameaça de obstrução exige (§6.1). */
  obstructMin: number;
  collectWindowH: number;
  /** Dias virtuais mínimos entre duas conspirações no mundo (§19: uma a cada 8 semanas). */
  conspiracyGapD: number;
  /** Titulares convidados por POL_CONSPIRE. */
  conspiracyInvites: number;
  /** Dias virtuais que uma conspiração `forming` espera um aceite antes de ser encerrada (R3, §6.6). */
  conspiracyFormingTtlD: number;
  /** Minutos reais entre a entrega do aviso (SMS `ok`) e o N5 (§6.3 item 4). */
  warningLeadMin: number;
  /** DIR-05 (§6.3): libera o N5 (POL_ORDER_ATTACK). Exige também LW_AGR_ENABLED e a capacidade `confront`. */
  attackEnabled: boolean;
  /** Teto da chance do N5 (0 a 1): min(teto × 1000, (Nh − 850) × 2) por mil. */
  attackP: number;
  /** Atentados (contratos) por 4 semanas virtuais no mundo. */
  attackMaxPer4w: number;
  /** Horas reais mínimas entre dois atentados. */
  attackMinRealGapH: number;
  /** Horas reais mínimas da conspiração `armed` antes do N5. */
  attackMinRealH: number;
  /** Dias virtuais mínimos da conspiração `armed` antes do N5. */
  conspiracyMinDays: number;
  /** Preço do contrato, pago pelo domicílio do mandante ao do executor (ledger). */
  contractCents: number;
  /** Tentativas do `pol_strike` (uma por dia virtual) antes de a conspiração ser encerrada. */
  strikeMaxTries: number;
  /** Recrutar cidadão comum como executor (evolução, §19 item 4). Nesta fatia só o conjunto fixo. */
  recruitCitizens: boolean;
  workers: number;
}

export function loadDirectorConfig(env: Record<string, string | undefined> = process.env): DirectorConfig {
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const e = dirEnvSchema.parse(clean);
  return {
    enabled: e.LW_DIR_ENABLED,
    useLlm: e.LW_DIR_USE_LLM,
    llmTimeoutMs: e.LW_DIR_LLM_TIMEOUT_MS,
    triggerBatch: e.LW_DIR_TRIGGER_BATCH,
    minStake: e.LW_DIR_MIN_STAKE,
    pollDrop: e.LW_DIR_POLL_DROP,
    maxCandidates: e.LW_DIR_MAX_CANDIDATES_PER_EVENT,
    maxActsPerDay: e.LW_DIR_MAX_ACTS_PER_DAY,
    maxHostilePerDay: e.LW_DIR_MAX_HOSTILE_PER_DAY,
    maxActsPerRealH: e.LW_DIR_MAX_ACTS_PER_REAL_H,
    npcCooldownH: e.LW_DIR_NPC_COOLDOWN_H,
    stepDwellH: e.LW_DIR_STEP_DWELL_H,
    hysteresis: e.LW_DIR_HYSTERESIS,
    msgIntervalS: e.LW_DIR_MSG_INTERVAL_S,
    lobbyTargets: e.LW_DIR_LOBBY_TARGETS,
    obstructMin: e.LW_DIR_OBSTRUCT_MIN,
    collectWindowH: e.LW_DIR_COLLECT_WINDOW_H,
    conspiracyGapD: e.LW_DIR_CONSPIRACY_GAP_D,
    conspiracyInvites: e.LW_DIR_CONSPIRACY_INVITES,
    conspiracyFormingTtlD: e.LW_DIR_CONSPIRACY_FORMING_TTL_D,
    warningLeadMin: e.LW_DIR_WARNING_LEAD_MIN,
    attackEnabled: e.LW_DIR_ATTACK_ENABLED,
    attackP: e.LW_DIR_ATTACK_P,
    attackMaxPer4w: e.LW_DIR_ATTACK_MAX_PER_4W,
    attackMinRealGapH: e.LW_DIR_ATTACK_MIN_REAL_GAP_H,
    attackMinRealH: e.LW_DIR_ATTACK_MIN_REAL_H,
    conspiracyMinDays: e.LW_DIR_CONSPIRACY_MIN_DAYS,
    contractCents: e.LW_DIR_CONTRACT_CENTS,
    strikeMaxTries: e.LW_DIR_STRIKE_MAX_TRIES,
    recruitCitizens: e.LW_DIR_RECRUIT_CITIZENS,
    workers: e.LW_ACTIVITY_WORKERS_DIR,
  };
}

export const DEFAULT_DIR_CONFIG: DirectorConfig = loadDirectorConfig({});

/** O que entra na versão das regras: a fórmula e os parâmetros que mudam a decisão. */
export function dirRulesParams(cfg: DirectorConfig): Record<string, unknown> {
  return {
    formula: DIR_FORMULA,
    minStake: cfg.minStake,
    pollDrop: cfg.pollDrop,
    maxCandidates: cfg.maxCandidates,
    npcCooldownH: cfg.npcCooldownH,
    stepDwellH: cfg.stepDwellH,
    hysteresis: cfg.hysteresis,
    lobbyTargets: cfg.lobbyTargets,
    obstructMin: cfg.obstructMin,
    collectWindowH: cfg.collectWindowH,
    conspiracyGapD: cfg.conspiracyGapD,
    conspiracyInvites: cfg.conspiracyInvites,
    conspiracyFormingTtlD: cfg.conspiracyFormingTtlD,
    warningLeadMin: cfg.warningLeadMin,
    attackEnabled: cfg.attackEnabled,
    attackP: cfg.attackP,
    attackMaxPer4w: cfg.attackMaxPer4w,
    attackMinRealGapH: cfg.attackMinRealGapH,
    attackMinRealH: cfg.attackMinRealH,
    conspiracyMinDays: cfg.conspiracyMinDays,
    contractCents: cfg.contractCents,
    strikeMaxTries: cfg.strikeMaxTries,
  };
}

export function dirRulesHash(cfg: DirectorConfig): string {
  return createHash('sha256').update(JSON.stringify(dirRulesParams(cfg))).digest('hex');
}
