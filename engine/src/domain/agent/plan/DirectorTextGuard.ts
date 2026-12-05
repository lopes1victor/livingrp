// DirectorTextGuard (ADR 0015 §7.4): a checagem própria do texto que o LLM escreve para o ato do
// diretor, depois do ImmersionGuard. Pura e determinística. O texto reprovado vira o template do
// ato, sem nova chamada à IA; o ato escolhido não muda.
//   - até 280 caracteres;
//   - nenhum número além do número do projeto da opção, em algarismos ou por extenso ("treze",
//     "dois mil"; "um" e "uma" são artigo e passam);
//   - nenhum nome de pessoa fora dos nomes da opção: palavra com inicial maiúscula no meio da frase
//     que não é nome da opção nem palavra de instituição, ou nome de pessoa conhecido escrito em
//     qualquer caixa ("rodrigo mendes" também reprova);
//   - nenhuma promessa de ato fora do da opção (léxico curto: "vou te matar" nunca; "vou votar"
//     só onde votar é o próprio ato).
import { stripAccents } from '../parser/rules/normalize.js';

export const DIRECTOR_TEXT_MAX = 280;
export const DIRECTOR_TEXT_GUARD_VERSION = 'director_text_guard_v2';

export interface DirectorTextInput {
  text: string;
  /** O tipo do ato da opção escolhida (POL_*). */
  kind: string;
  /** Números que o texto pode citar: os do projeto da opção. */
  numbers: readonly number[];
  /** Nomes de pessoa que o texto pode citar: o do próprio ator e os da opção. */
  names: readonly string[];
  /**
   * Nomes de pessoa do mundo (prenomes e sobrenomes): qualquer palavra deles no texto, em qualquer
   * caixa, que não esteja em `names` reprova (R2 da revisão da #134).
   */
  knownNames?: readonly string[];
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

/** Números por extenso (sem acento). "um" e "uma" só contam dentro de um número ("vinte e um", "um mil"). */
const NUMBER_WORDS = new Map<string, number>([
  ['zero', 0], ['dois', 2], ['duas', 2], ['tres', 3], ['quatro', 4], ['cinco', 5], ['seis', 6], ['sete', 7], ['oito', 8],
  ['nove', 9], ['dez', 10], ['onze', 11], ['doze', 12], ['treze', 13], ['quatorze', 14], ['catorze', 14], ['quinze', 15],
  ['dezesseis', 16], ['dezasseis', 16], ['dezessete', 17], ['dezoito', 18], ['dezenove', 19], ['vinte', 20], ['trinta', 30],
  ['quarenta', 40], ['cinquenta', 50], ['sessenta', 60], ['setenta', 70], ['oitenta', 80], ['noventa', 90], ['cem', 100],
  ['cento', 100], ['duzentos', 200], ['duzentas', 200], ['trezentos', 300], ['trezentas', 300], ['quatrocentos', 400],
  ['quatrocentas', 400], ['quinhentos', 500], ['quinhentas', 500], ['seiscentos', 600], ['seiscentas', 600],
  ['setecentos', 700], ['setecentas', 700], ['oitocentos', 800], ['oitocentas', 800], ['novecentos', 900], ['novecentas', 900],
]);
const NUMBER_MULT = new Map<string, number>([
  ['mil', 1_000], ['milhao', 1_000_000], ['milhoes', 1_000_000], ['bilhao', 1_000_000_000], ['bilhoes', 1_000_000_000],
]);

/** Os números escritos por extenso no texto já dobrado ("dois mil e treze" = 2013). */
function spelledNumbers(folded: string): number[] {
  const toks = folded.split(/[^a-z]+/).filter(Boolean);
  const out: number[] = [];
  let total = 0;
  let cur = 0;
  let open = false;
  const numeric = (t: string | undefined) => t !== undefined && (NUMBER_WORDS.has(t) || NUMBER_MULT.has(t) || t === 'um' || t === 'uma');
  const flush = () => {
    if (open) out.push(total + cur);
    total = 0;
    cur = 0;
    open = false;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const next = toks[i + 1];
    if (NUMBER_WORDS.has(t) || ((t === 'um' || t === 'uma') && (open || (next !== undefined && NUMBER_MULT.has(next))))) {
      cur += NUMBER_WORDS.get(t) ?? 1;
      open = true;
    } else if (NUMBER_MULT.has(t)) {
      total += (cur || 1) * NUMBER_MULT.get(t)!;
      cur = 0;
      open = true;
    } else if (!(t === 'e' && open && numeric(next))) {
      flush();
    }
  }
  flush();
  return out;
}

/**
 * Prenomes e sobrenomes que também são palavras comuns do português ("dias", "reis", "vale",
 * "verá"): em minúsculas não contam como nome. Com inicial maiúscula no meio da frase, o teste das
 * maiúsculas continua valendo.
 */
const COMMON_WORDS = new Set([
  'dias', 'lima', 'rocha', 'santos', 'vera', 'caio', 'marcos', 'costa', 'reis', 'rei', 'paz', 'campos', 'ramos', 'neves',
  'leite', 'cruz', 'rosa', 'machado', 'prado', 'pinto', 'franco', 'leal', 'vale', 'luz', 'serra', 'matos', 'porto',
  'torres', 'guerra', 'lobo', 'coelho', 'cordeiro', 'bispo', 'barros', 'branco', 'clara', 'gloria', 'vitoria', 'graca',
  'santa', 'santo', 'flor', 'aurora', 'celeste', 'dores', 'mota', 'novo', 'velho', 'bom', 'grande', 'pequeno', 'bastos',
  'sales', 'faria', 'jesus', 'mello', 'melo', 'pires', 'cunha', 'castro',
]);

/** Palavras do texto (dobrado) que são nome de pessoa conhecido, em qualquer caixa. */
function knownNameHits(folded: string, known: ReadonlySet<string>): string[] {
  return folded.split(/[^a-z'-]+/).filter((w) => w.length >= 3 && known.has(w));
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
  const folded = fold(text);
  const allowedNumbers = new Set(input.numbers.map((n) => String(n)));
  const digits = [...text.matchAll(/\d+(?:[.,]\d+)*/g)].map((m) => m[0]);
  if (digits.some((d) => !allowedNumbers.has(d)) || spelledNumbers(folded).some((n) => !allowedNumbers.has(String(n)))) v.push('number');
  const allowedNames = nameWords(input.names);
  const known = new Set([...nameWords(input.knownNames ?? [])].filter((w) => !allowedNames.has(w) && !INSTITUTIONAL.has(w) && !COMMON_WORDS.has(w)));
  if (
    midSentenceCapitals(text).some((w) => !allowedNames.has(fold(w)) && !INSTITUTIONAL.has(fold(w))) ||
    knownNameHits(folded, known).length > 0
  ) {
    v.push('name');
  }
  if (PROMISES.some((p) => p.re.test(folded) && !p.kinds.includes(input.kind))) v.push('promise');
  return v;
}

export function isDirectorTextOk(input: DirectorTextInput): boolean {
  return checkDirectorText(input).length === 0;
}
