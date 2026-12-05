/**
 * Decisão da história por voz (voz no jogo): o que o jogador falou casa com uma das opções da cena?
 * Primeiro as regras (ordinal, palavras do rótulo, id da opção); se ficarem em dúvida e o LLM
 * estiver ligado, o LLM decide entre as opções (domain/agent/parser/llm/LlmOptionJudge.ts, montado pela
 * raiz de composição: este módulo não alcança o SDK, ARC-01). Confiança baixa NÃO vira pop-up: um NPC da cena
 * pergunta "O senhor quer dizer: X?" e a próxima fala confirma ou corrige (regra do usuário).
 */

export interface PromptOption {
  id: string;
  label: string;
}

export interface OptionMatch {
  option: string | null;
  /** 0 a 1. */
  confidence: number;
  by: 'rules' | 'llm';
  /**
   * Veio de um ordinal ("a segunda"): pure = só a escolha; mixed = com mais coisa dita junto; negated =
   * com negação junto ("não quero a segunda", "a segunda não"): não escolhe nada (revisão do PR 118, B4).
   */
  ordinal?: 'pure' | 'mixed' | 'negated';
  /**
   * As palavras das opções ditas só depois de uma negação ("não quero vetar o projeto"): não escolhe
   * nem pergunta pela opção negada; o NPC pergunta qual é (revisão do PR 118, R3).
   */
  negated?: true;
}

/** A partir daqui a escolha vale sem confirmação. */
export const CONFIDENT = 0.7;
/** Entre isso e CONFIDENT, o NPC pergunta se é a opção mais provável. Abaixo, pede para repetir. */
export const PLAUSIBLE = 0.34;
/** Ordinal na forma de escolha, mas com mais coisa dita junto: o NPC pergunta (revisão do PR 118, B2). */
export const ORDINAL_MIXED = 0.5;

/** Minúsculas, sem acento nem pontuação. */
export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Rótulo sem a consequência entre parênteses ("Sim. (o porto vira prioridade)" -> "Sim."). */
export const spokenLabel = (label: string) => label.replace(/\s*\([^)]*\)/g, '').trim();

const STOP = new Set(
  'a o as os um uma uns umas de do da dos das no na nos nas em e ou que se por para pra pro com sem ao aos eu voce senhor senhora ele ela nos vamos vai vou ser ter ja mais muito bem isso esse essa este esta meu minha nosso nossa sua seu tres'.split(' '),
);

const tokens = (s: string) => normalize(s).split(' ').filter((t) => t.length > 1 && !STOP.has(t));

/** Mesmo radical: igual, ou os 5 primeiros caracteres iguais (construir/construção, segurança/seguro não). */
const sameStem = (a: string, b: string) => a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5));

/**
 * Ordinal só na FORMA DE ESCOLHA (revisão do PR 118, B2): com artigo ("a segunda", "o primeiro", "fico com a
 * última"), seguido de "opção" ("primeira opção") ou "opção/número N". "Um segundo" (tempo) e "Primeiro, eu
 * quero..." (advérbio, sem artigo) não contam.
 */
const ORD_WORDS = [
  ['primeira', 'primeiro'],
  ['segunda', 'segundo'],
  ['terceira', 'terceiro'],
] as const;
const ORD_NUMS = [
  ['um', '1'],
  ['dois', '2'],
  ['tres', '3'],
] as const;
const ART = '(?:a|o|da|do|na|no|pela|pelo|com a|com o)';

function ordinalPatterns(i: number | 'last'): RegExp[] {
  const words = i === 'last' ? ['ultima', 'ultimo'] : [...ORD_WORDS[i]!];
  const w = `(?:${words.join('|')})`;
  const out = [new RegExp(`(?:^| )${ART} ${w}(?: opcao)?(?= |$)`), new RegExp(`(?:^| )${w} opcao(?= |$)`)];
  if (i !== 'last') out.push(new RegExp(`(?:^| )(?:opcao|numero)(?: numero)? (?:${ORD_NUMS[i]!.join('|')})(?= |$)`));
  return out;
}

/**
 * O que pode sobrar numa fala que é só a escolha ("pode ser a primeira", "quero a última"). "Não" NÃO é
 * enchimento (revisão do PR 118, B4): "não quero a segunda" nega a opção. A correção "Não, a segunda" da
 * confirmação passa por `correctionOrdinal`.
 */
const CHOICE_FILLER = new Set(
  'a o e eu quero queria fico escolho prefiro vou com essa esse pode ser entao acho melhor ok ta bom sim isso mesmo por favor opcao numero agora governador senhor seria vai la'.split(' '),
);

/** Palavras que negam o que vem junto ("não quero a segunda", "qualquer uma menos a primeira"). */
const NEGATION = new Set('nao nem nunca jamais nada negativo menos exceto'.split(' '));

/** A fala tem negação? (Normalizada: "não" vira "nao".) */
export const hasNegation = (text: string) => normalize(text).split(' ').some((w) => NEGATION.has(w));

/** As negações que valem até o fim da oração (não "menos"/"exceto", que aparecem em rótulos: "Menos imposto"). */
const CLAUSE_NEGATION = new Set('nao nem nunca jamais nada'.split(' '));

/**
 * Cada palavra da fala (normalizada, na ordem) e se vem depois de uma negação na mesma oração:
 * "não quero vetar o projeto" nega vetar e projeto; "vamos aprovar, não dá pra esperar" não nega
 * aprovar; "Não, vetar." não nega vetar (a vírgula separa a resposta da escolha).
 */
function wordsWithNegation(text: string): { word: string; negated: boolean }[] {
  const out: { word: string; negated: boolean }[] = [];
  for (const clause of text.normalize('NFC').split(/[,.;:!?"“”—–]+/u)) {
    let negated = false;
    for (const word of normalize(clause).split(' ')) {
      if (word === '') continue;
      if (CLAUSE_NEGATION.has(word)) negated = true;
      else out.push({ word, negated });
    }
  }
  return out;
}

/**
 * "a segunda", "opção dois", "a última": o índice da opção, se a fala é só isso (pure) e se há negação
 * junto (negated: "não quero a segunda", "a segunda não", "eu não escolho a primeira").
 */
export function ordinalChoice(text: string, count: number): { index: number; pure: boolean; negated: boolean } | null {
  const t = normalize(text);
  if (t === '' || count === 0) return null;
  const tries: { i: number; re: RegExp }[] = [];
  for (let i = 0; i < Math.min(count, ORD_WORDS.length); i++) for (const re of ordinalPatterns(i)) tries.push({ i, re });
  for (const re of ordinalPatterns('last')) tries.push({ i: count - 1, re });
  for (const { i, re } of tries) {
    const m = re.exec(t);
    if (!m) continue;
    const rest = (t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length)).split(' ').filter((w) => w !== '');
    const negated = rest.some((w) => NEGATION.has(w));
    return { index: i, pure: !negated && rest.every((w) => CHOICE_FILLER.has(w)), negated };
  }
  return null;
}

/** "Não," (ou "Negativo.") no começo da fala, com a pausa que o Whisper marca com pontuação. */
const CORRECTION_PREFIX = /^\s*(?:n[ãa]o|negativo)\s*[,.;:!—–-]+\s*/i;

/** A fala sem o "não" do começo ("Não, a de segurança" -> "a de segurança"); com ou sem pontuação. */
export const withoutLeadingNo = (text: string) => text.normalize('NFC').replace(/^\s*(?:n[ãa]o|negativo)(?![\p{L}\d])[\s,.;:!—–-]*/iu, '');

/**
 * A correção na confirmação (B4): só "Não, a segunda" (o "não" no começo, separado por pontuação, e o
 * ordinal sem outra negação depois). "Não quero a segunda" e "Não, a segunda não" não são correção.
 */
export function correctionOrdinal(text: string, count: number): { index: number; pure: boolean; negated: boolean } | null {
  text = text.normalize('NFC');
  const m = CORRECTION_PREFIX.exec(text);
  if (!m) return null;
  const ord = ordinalChoice(text.slice(m[0].length), count);
  return ord && !ord.negated ? ord : null;
}

/** O índice do ordinal na forma de escolha (ou null). */
export const ordinalOf = (text: string, count: number): number | null => ordinalChoice(text, count)?.index ?? null;

const YES = ['sim', 'isso', 'isso mesmo', 'exato', 'exatamente', 'certo', 'correto', 'claro', 'pode ser', 'pode', 'uhum', 'positivo', 'confirmo', 'afirmativo', 'e isso', 'essa mesma', 'isso ai'];
const NO = ['nao', 'negativo', 'errado', 'nada disso', 'nem', 'outra', 'outro', 'nao e isso', 'de jeito nenhum'];
const CANCEL = ['cancela', 'cancelar', 'deixa pra la', 'deixa para la', 'esquece', 'esquece isso'];

const hasPhrase = (t: string, list: readonly string[]) => list.some((w) => ` ${t} `.includes(` ${w} `));

/** Resposta à pergunta de confirmação: sim, não (com ou sem outra opção junto) ou nada claro. */
export function classifyConfirm(text: string): 'yes' | 'no' | null {
  const t = normalize(text);
  if (t === '') return null;
  const first = t.split(' ')[0]!;
  // A primeira palavra manda: "não, a segunda" é não; "sim, essa" é sim.
  if (first === 'nao' || first === 'negativo') return 'no';
  if (first === 'sim' || first === 'isso' || first === 'exato' || first === 'exatamente' || first === 'claro' || first === 'certo') return 'yes';
  const yes = hasPhrase(t, YES);
  const no = hasPhrase(t, NO);
  if (yes && !no) return 'yes';
  if (no && !yes) return 'no';
  return null;
}

export const isCancel = (text: string) => hasPhrase(normalize(text), CANCEL);

/**
 * "Esquece, quero a segunda" (o Whisper escreve `Esquece "Quero a segunda"`): o cancelar no começo,
 * separado por pontuação ou aspas, descarta a pergunta; o ordinal depois é uma escolha nova, não a opção
 * descartada (revisão do PR 118, nota 2). "Esquece a primeira, quero vetar" (sem pausa) segue igual.
 */
export const cancelThenNew = (text: string) =>
  /^\s*(?:cancela(?:r)?|deixa (?:pra|para) l[áa]|esquece(?: isso)?)\s*[,.;:!"“”'—–-]/iu.test(text.normalize('NFC'));

/** A fala sem as palavras de cancelar ("esquece a primeira, quero vetar" -> "a primeira quero vetar"). */
export function withoutCancel(text: string): string {
  let t = ` ${normalize(text)} `;
  for (const w of [...CANCEL].sort((a, b) => b.length - a.length)) t = t.split(` ${w} `).join(' ');
  return t.trim().replace(/ +/g, ' ');
}

/**
 * Casamento por regras. ordinals: false ignora os ordinais (a lista não é a da tela, ex.: sem a opção
 * negada na confirmação; o ordinal se resolve sobre a lista original, em bridge-voice).
 */
export function matchRules(text: string, options: readonly PromptOption[], opts: { ordinals?: boolean } = {}): OptionMatch {
  if (options.length === 0) return { option: null, confidence: 0, by: 'rules' };
  if (opts.ordinals !== false) {
    const ord = ordinalChoice(text, options.length);
    if (ord?.negated) return { option: null, confidence: 0, by: 'rules', ordinal: 'negated' };
    if (ord) return { option: options[ord.index]!.id, confidence: ord.pure ? 0.95 : ORDINAL_MIXED, by: 'rules', ordinal: ord.pure ? 'pure' : 'mixed' };
  }
  // Com negação na fala, as palavras do rótulo no máximo levam à pergunta do NPC ("não quero vetar" não
  // veta; "vamos aprovar, não dá pra esperar" pergunta antes).
  const cap = hasNegation(text) ? ORDINAL_MIXED : 1;

  const said = tokens(text);
  const saidNorm = ` ${normalize(text)} `;
  // R3: a opção cujas palavras só aparecem negadas não é escolhida nem perguntada.
  const words = wordsWithNegation(text).filter((w) => w.word.length > 1 && !STOP.has(w.word));
  let negatedHit = false;
  const scores = options.map((o) => {
    const labelTokens = [...new Set([...tokens(spokenLabel(o.label)), ...tokens(o.id.replace(/[_-]/g, ' '))])];
    if (labelTokens.length === 0) return 0;
    const hitWords = words.filter((w) => labelTokens.some((lt) => sameStem(w.word, lt)));
    if (hitWords.length > 0 && hitWords.every((w) => w.negated)) {
      negatedHit = true;
      return 0;
    }
    // O rótulo inteiro dito (ex.: "vamos ver") vale como certeza.
    const whole = normalize(spokenLabel(o.label));
    if (whole.length >= 3 && saidNorm.includes(` ${whole} `)) return 1;
    const hits = labelTokens.filter((lt) => said.some((st) => sameStem(st, lt))).length;
    // Uma palavra forte basta para metade da confiança; mais palavras sobem até 1.
    return hits === 0 ? 0 : Math.min(1, 0.5 + (0.5 * (hits - 1)) / Math.max(1, labelTokens.length - 1));
  });
  const ranked = scores.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s);
  const best = ranked[0]!;
  const second = ranked[1]?.s ?? 0;
  if (best.s === 0) return negatedHit ? { option: null, confidence: 0, by: 'rules', negated: true } : { option: null, confidence: 0, by: 'rules' };
  // Empate entre opções derruba a confiança (o NPC pergunta).
  const confidence = Math.min(cap, best.s === second ? Math.min(best.s, PLAUSIBLE) : best.s * (1 - second / 2));
  return { option: options[best.i]!.id, confidence: Math.round(confidence * 100) / 100, by: 'rules' };
}

/** Um juiz extra para quando as regras ficam em dúvida (o LLM, se ligado). */
export interface OptionJudge {
  judge(input: { text: string; options: readonly PromptOption[]; citizenId: string | null; title?: string }): Promise<OptionMatch | null>;
}

export async function matchOption(
  text: string,
  options: readonly PromptOption[],
  ctx: { judge?: OptionJudge | null; citizenId?: string | null; title?: string; ordinals?: boolean } = {},
): Promise<OptionMatch> {
  const rules = matchRules(text, options, { ordinals: ctx.ordinals !== false });
  // Ordinal com mais coisa junto: o NPC pergunta (o LLM não sobe a confiança de uma escolha irreversível).
  // Ordinal negado: não escolhe nada, nem pelo LLM (B4).
  // Opção negada pelas palavras (R3): também não vai ao LLM.
  if (rules.confidence >= CONFIDENT || !ctx.judge || rules.ordinal === 'mixed' || rules.ordinal === 'negated' || rules.negated) return rules;
  const llm = await ctx.judge.judge({ text, options, citizenId: ctx.citizenId ?? null, ...(ctx.title ? { title: ctx.title } : {}) }).catch(() => null);
  if (!llm || llm.confidence <= rules.confidence) return rules;
  return llm;
}
