// Circuit breaker do LLM (ADR 0004 §5.2): LW_LLM_BREAKER_FAILURES falhas seguidas abrem o
// circuito por LW_LLM_BREAKER_OPEN_S. Depois disso fica meio-aberto: uma tentativa passa;
// sucesso fecha, falha reabre.

export interface CircuitBreakerOptions {
  failureThreshold: number;
  openMs: number;
  now?: () => number;
}

export class CircuitBreaker {
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: CircuitBreakerOptions) {
    this.now = opts.now ?? Date.now;
  }

  isOpen(): boolean {
    if (this.openedAt === null) return false;
    return this.now() - this.openedAt < this.opts.openMs;
  }

  success(): void {
    this.consecutiveFailures = 0;
    this.openedAt = null;
  }

  failure(): void {
    this.consecutiveFailures += 1;
    const halfOpen = this.openedAt !== null; // janela expirou e a tentativa de teste falhou
    if (halfOpen || this.consecutiveFailures >= this.opts.failureThreshold) {
      this.openedAt = this.now();
    }
  }
}
