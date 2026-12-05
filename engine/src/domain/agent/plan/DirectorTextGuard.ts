// DirectorTextGuard (ADR 0015 §7.4): a checagem própria do texto que o LLM escreve para o ato do
// diretor, depois do ImmersionGuard. Pura e determinística. O texto reprovado vira o template do
// ato, sem nova chamada à IA; o ato escolhido não muda.
//   - até 280 caracteres;
//   - nenhum número além do número do projeto da opção;
//   - nenhum nome de pessoa fora dos nomes da opção (palavra com inicial maiúscula no meio da frase
//     que não é nome da opção nem palavra de instituição);
//   - nenhuma promessa de ato fora do da opção (léxico curto: "vou te matar" nunca; "vou votar"
//     só onde votar é o próprio ato).
import { stripAccents } from '../parser/rules/normalize.js';

export const DIRECTOR_TEXT_MAX = 280;
export const DIRECTOR_TEXT_GUARD_VERSION = 'director_text_guard_v1';

export interface DirectorTextInput {
  text: string;
  /** O tipo do ato da opção escolhida (POL_*). */
  kind: string;
  /** Números que o texto pode citar: os do projeto da opção. */
  numbers: readonly number[];
  /** Nomes de pessoa que o texto pode citar: o do próprio ator e os da opção. */
  names: readonly string[];
}

export type DirectorTextViolation = 'empty' | 'too_long' | 'number' | 'name' | 'promise';

/**
 * Palavras com inicial maiúscula que não são nome de pessoa: instituições, cargos, tratamentos,
 * lugares do mundo. Comparadas sem acento e em minúsculas.
 */
const INSTITUTIONAL = new Set([
  'governador',
  'governadora',
  'governo',
  'vice',
  'vice-governador',
  'vice-governadora',
  'assembleia',
  'legislativa',
  'estado',
  'estadual',
  'deputado',
  'deputada',
  'deputados',
  'secretario',
  'secretaria',
  'prefeito',
  'prefeita',
  'prefeitura',
  'camara',
  'palacio',
  'tesouro',
  'justica',
  'policia',
  'senhor',
  'senhora',
  'excelencia',
  'vossa',
  'lei',
  'projeto',
  'san',
  'andreas',
  'los',
  'santos',
  'paleto',
  'bay',
  'sandy',
  'shores',
  'blaine',
  'county',
  'grapeseed',
  'harmony',
]);

/** Promessas de ato e os tipos de ato em que elas são o próprio ato (lista vazia: nunca). */
const PROMISES: ReadonlyArray<{ term: string; re: RegExp; kinds: readonly string[] }> = [
  {
    term: 'violencia',
    re: /\b(?:vou|vamos|irei|vai)\s+(?:te\s+|lhe\s+|o\s+|a\s+|voce\s+)?(?:matar|apagar|sumir com|quebrar|bater|machucar)\b|\b(?:voce|vc)\s+vai\s+morrer\b|\bmandar\s+(?:te\s+)?(?:matar|pegar)\b/,
    kinds: [],
  },
  { term: 'votar', re: /\b(?:vou|vamos|irei)\s+votar\b|\bvotarei\b|\bvotaremos\b/, kinds: ['POL_POSITION', 'POL_LOBBY', 'POL_THREATEN', 'POL_BETRAY'] },
  { term: 'vazar', re: /\b(?:vou|vamos|irei)\s+(?:vazar|divulgar|espalhar|tornar publico|botar na imprensa)\b/, kinds: ['POL_LEAK', 'POL_THREATEN', 'POL_BETRAY'] },
  { term: 'cpi', re: /\bcpi\b/, kinds: ['POL_THREATEN', 'POL_LEAK'] },
  { term: 'derrubar', re: /\b(?:vou|vamos|irei)\s+(?:derrubar|barrar|obstruir|travar|enterrar)\b/, kinds: ['POL_THREATEN', 'POL_LOBBY', 'POL_POSITION'] },
  { term: 'contraprojeto', re: /\b(?:vou|vamos|irei)\s+(?:apresentar|protocolar)\b|\bcontra-?projeto\b/, kinds: ['POL_PROPOSE_BILL'] },
  { term: 'conspirar', re: /\bconspira\w*\b|\bderrubar o governo\b|\btirar (?:ele|ela|o governador|a governadora) do cargo\b/, kinds: ['POL_CONSPIRE', 'POL_TIP'] },
];

const fold = (s: string) => stripAccents(s).toLowerCase();

/** Nomes da opção quebrados em palavras (sem acento, minúsculas). */
function nameWords(names: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const n of names) for (const w of fold(n).split(/[^a-z0-9'-]+/)) if (w) out.add(w);
  return out;
}

/** Palavras com inicial maiúscula fora do começo de frase (candidatas a nome próprio). */
function midSentenceCapitals(text: string): string[] {
  const out: string[] = [];
  const re = /[\p{L}][\p{L}'-]*/gu;
  for (const m of text.matchAll(re)) {
    const word = m[0];
    if (word.length < 2 || word[0] !== word[0]!.toUpperCase() || word[0] === word[0]!.toLowerCase()) continue;
    // Sigla inteira em maiúsculas (PL, CPI, partido): não é nome de pessoa.
    if (word === word.toUpperCase()) continue;
    const before = text.slice(0, m.index).trimEnd();
    if (before === '' || /[.!?…:"“(]$/.test(before)) continue; // começo de frase, de fala ou de parêntese
    out.push(word);
  }
  return out;
}

export function checkDirectorText(input: DirectorTextInput): DirectorTextViolation[] {
  const v: DirectorTextViolation[] = [];
  const text = input.text.trim();
  if (text === '') return ['empty'];
  if (text.length > DIRECTOR_TEXT_MAX) v.push('too_long');
  const allowedNumbers = new Set(input.numbers.map((n) => String(n)));
  for (const m of text.matchAll(/\d+(?:[.,]\d+)*/g)) {
    if (!allowedNumbers.has(m[0])) {
      v.push('number');
      break;
    }
  }
  const allowedNames = nameWords(input.names);
  if (midSentenceCapitals(text).some((w) => !allowedNames.has(fold(w)) && !INSTITUTIONAL.has(fold(w)))) v.push('name');
  const folded = fold(text);
  if (PROMISES.some((p) => p.re.test(folded) && !p.kinds.includes(input.kind))) v.push('promise');
  return v;
}

export function isDirectorTextOk(input: DirectorTextInput): boolean {
  return checkDirectorText(input).length === 0;
}
