/**
 * Parâmetros da população (ADR 0006 §7.1 e §8), com os padrões do ADR. O runtime chama
 * `configurePopulation` com as variáveis LW_POP_* (src/config.ts, documentadas no .env.example);
 * os serviços leem `populationConfig()` na hora da chamada, e opções explícitas sobrescrevem.
 */
export interface PopulationConfig {
  /** LW_POP_INDIVIDUAL_RATIO: meta de individualizados sobre o total da região. */
  ratio: number;
  /** LW_POP_RATIO_MARGIN: folga sobre a meta (promoção não obrigatória e rebaixamento). */
  margin: number;
  /** LW_POP_PROMOTION_THRESHOLD: pontos na janela para promover. */
  threshold: number;
  /** LW_POP_PROMOTION_MANDATORY: pedido com pelo menos isto é obrigatório. */
  mandatoryPoints: number;
  /** LW_POP_PROMOTION_WINDOW_DAYS: janela (dias virtuais) em que os pontos somam. */
  windowDays: number;
  /** LW_POP_PROMOTIONS_PER_DAY: cota por região e dia virtual (não obrigatórias). */
  promotionsPerDay: number;
  /** LW_POP_DEMOTIONS_PER_DAY: domicílios rebaixados por região e tick demographic. */
  demotionsPerDay: number;
  /** LW_POP_DEMOTION_RECENT_DAYS: janela das proteções (memória, conversa, promoção). */
  demotionRecentDays: number;
  /**
   * LW_POP_SEED: semente do mundo. O gerador recebe a sua por opção; a promoção lê esta, para que o
   * promovido (id, e com ele o temperamento, e o nome) siga a semente como os gerados.
   */
  seed: string;
}

export const POPULATION_ADR_DEFAULTS: Readonly<PopulationConfig> = Object.freeze({
  ratio: 0.1,
  margin: 0.2,
  threshold: 50,
  mandatoryPoints: 100,
  windowDays: 14,
  promotionsPerDay: 10,
  demotionsPerDay: 5,
  demotionRecentDays: 30,
  seed: 'mvp',
});

let current: PopulationConfig = { ...POPULATION_ADR_DEFAULTS };

export function configurePopulation(cfg: Partial<PopulationConfig>): void {
  current = { ...current, ...cfg };
}

export function populationConfig(): Readonly<PopulationConfig> {
  return current;
}
