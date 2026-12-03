// Normalização pt-BR das regras (ADR 0004 §5.1): NFD sem diacríticos, minúsculas,
// espaços colapsados e abreviações/erros comuns trocados pela forma longa.

export function stripAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '');
}

/** Ordem importa: formas mais longas antes das curtas. */
const REWRITES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bp\/\s*/g, 'para '],
  [/\bvcs\b/g, 'voces'],
  [/\bvc\b/g, 'voce'],
  [/\bce\b/g, 'voce'],
  [/\bpros\b/g, 'para os'],
  [/\bpras\b/g, 'para as'],
  [/\bpro\b/g, 'para o'],
  [/\bpra\b/g, 'para'],
  [/\bq\b/g, 'que'],
  [/\b(?:to|tou)\b/g, 'estou'],
  [/\bta\b/g, 'esta'],
  [/\bkd\b/g, 'cade'],
  [/\baki\b/g, 'aqui'],
  [/\bksa\b/g, 'casa'],
  [/\bhj\b/g, 'hoje'],
  [/\bagr\b/g, 'agora'],
  [/\bdps\b/g, 'depois'],
  [/\b(?:qdo|qnd|qndo)\b/g, 'quando'],
  [/\bnaum\b/g, 'nao'],
  [/\bmsg\b/g, 'mensagem'],
  [/\bvlw\b/g, 'valeu'],
  [/\b(?:obg|brigado)\b/g, 'obrigado'],
  [/\bbrigada\b/g, 'obrigada'],
  [/\bblz\b/g, 'beleza'],
  [/\bpq\b/g, 'porque'],
  [/\b(?:tb|tbm)\b/g, 'tambem'],
  [/\b(?:mt|mto)\b/g, 'muito'],
  [/\b(?:pf|pfv|pfvr)\b/g, 'por favor'],
  [/\bnum\b/g, 'em um'],
  [/\bnuma\b/g, 'em uma'],
  [/\bmim buscar\b/g, 'me buscar'],
  // erros de digitação frequentes
  [/\b(?:bsucar|buscra|busar)\b/g, 'buscar'],
  [/\b(?:chegnado|chegano)\b/g, 'chegando'],
  [/\bdemitdo\b/g, 'demitido'],
  [/\bcancla\b/g, 'cancela'],
];

/** Normaliza o texto do jogador. Mantém pontuação de frase (usada na segmentação) e "r$". */
export function normalizeText(text: string): string {
  let out = stripAccents(text).toLowerCase();
  out = out.replace(/[‘’“”"'`]/g, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of REWRITES) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

export interface Clause {
  text: string;
  /** A cláusula terminava com "?" no original. */
  question: boolean;
}

/** Segmenta em cláusulas por [.;!?] e por " e (depois|entao)? " / " depois ". */
export function splitClauses(normalized: string): Clause[] {
  const clauses: Clause[] = [];
  const sentenceRe = /([^.;!?\n]+)([.;!?\n]*)/g;
  // Ponto entre dígitos ("r$1.500,00", "9.30") não encerra frase.
  const DIGIT_DOT = '\u0000';
  const protectedText = normalized.replace(/(\d)\.(?=\d)/g, `$1${DIGIT_DOT}`);
  for (const match of protectedText.matchAll(sentenceRe)) {
    const sentence = (match[1] ?? '').replaceAll(DIGIT_DOT, '.');
    const question = (match[2] ?? '').includes('?');
    const parts = sentence.split(/\s+e\s+(?:depois|entao)\s+|\s+e\s+|\s+depois\s+/);
    for (const raw of parts) {
      const text = raw
        .replace(/^(?:e\s+)?(?:depois|entao)\s+/, '')
        .replace(/^e\s+/, '')
        .replace(/^[,\s]+|[,\s]+$/g, '')
        .trim();
      if (text.length > 0) clauses.push({ text, question });
    }
  }
  return clauses;
}

/** Palavras com inicial maiúscula no texto original (normalizadas), para detectar nomes próprios. */
export function capitalizedWords(original: string): Set<string> {
  const out = new Set<string>();
  for (const m of original.matchAll(/\p{Lu}[\p{L}]+/gu)) {
    out.add(stripAccents(m[0]).toLowerCase());
  }
  return out;
}
