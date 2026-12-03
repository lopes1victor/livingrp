import { createHash } from 'node:crypto';

/**
 * PRNG determinístico (mulberry32) semeado por um texto (FNV-1a de 32 bits). Mesmo texto ⇒
 * mesma sequência, em qualquer banco e em qualquer execução (ADR 0006 §6: hash(semente, região, n)).
 */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function prng(seedText: string): () => number {
  let a = hash32(seedText);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Escolha ponderada (pesos ≥ 0, ao menos um > 0). */
export function weightedPick<T>(rnd: () => number, items: readonly T[], weight: (t: T) => number): T {
  const total = items.reduce((a, t) => a + weight(t), 0);
  let x = rnd() * total;
  for (const t of items) {
    x -= weight(t);
    if (x < 0) return t;
  }
  return items[items.length - 1]!;
}

/**
 * UUID estável a partir de um texto (SHA-256, formatado como UUID v5/RFC 4122). Usado para os ids
 * de quem a simulação cria (domicílios e pessoas do gerador, recém-nascidos): como os sorteios
 * seguintes são semeados por (semente, tick, id), ids aleatórios tornariam a simulação diferente
 * entre dois bancos com a mesma semente. O texto tem de ser único no banco (as chaves de
 * idempotência dos eventos garantem isso).
 */
export function stableUuid(text: string): string {
  const h = createHash('sha256').update(text).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
