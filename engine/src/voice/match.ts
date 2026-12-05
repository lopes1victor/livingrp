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
}

/** A partir daqui a escolha vale sem confirmação. */
export const CONFIDENT = 0.7;
/** Entre isso e CONFIDENT, o NPC pergunta se é a opção mais provável. Abaixo, pede para repetir. */
export const PLAUSIBLE = 0.34;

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

const ORDINALS: readonly (readonly string[])[] = [
  ['primeira', 'primeiro', 'opcao um', 'opcao 1', 'numero um', 'numero 1'],
  ['segunda', 'segundo', 'opcao dois', 'opcao 2', 'numero dois', 'numero 2'],
  ['terceira', 'terceiro', 'ultima', 'ultimo', 'opcao tres', 'opcao 3', 'numero tres', 'numero 3'],
];

/** "a primeira", "opção dois", "a última": o índice da opção. */
export function ordinalOf(text: string, count: number): number | null {
  const t = ` ${normalize(text)} `;
  for (let i = 0; i < Math.min(count, ORDINALS.length); i++) {
    if (ORDINALS[i]!.some((w) => t.includes(` ${w} `))) return i;
  }
  if ((t.includes(' ultima ') || t.includes(' ultimo ')) && count > 0) return count - 1;
  return null;
}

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

/** Casamento por regras. */
export function matchRules(text: string, options: readonly PromptOption[]): OptionMatch {
  if (options.length === 0) return { option: null, confidence: 0, by: 'rules' };
  const ord = ordinalOf(text, options.length);
  if (ord !== null) return { option: options[ord]!.id, confidence: 0.95, by: 'rules' };

  const said = tokens(text);
  const saidNorm = ` ${normalize(text)} `;
  const scores = options.map((o) => {
    const labelTokens = [...new Set([...tokens(spokenLabel(o.label)), ...tokens(o.id.replace(/[_-]/g, ' '))])];
    if (labelTokens.length === 0) return 0;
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
  if (best.s === 0) return { option: null, confidence: 0, by: 'rules' };
  // Empate entre opções derruba a confiança (o NPC pergunta).
  const confidence = best.s === second ? Math.min(best.s, PLAUSIBLE) : best.s * (1 - second / 2);
  return { option: options[best.i]!.id, confidence: Math.round(confidence * 100) / 100, by: 'rules' };
}

/** Um juiz extra para quando as regras ficam em dúvida (o LLM, se ligado). */
export interface OptionJudge {
  judge(input: { text: string; options: readonly PromptOption[]; citizenId: string | null; title?: string }): Promise<OptionMatch | null>;
}

export async function matchOption(
  text: string,
  options: readonly PromptOption[],
  ctx: { judge?: OptionJudge | null; citizenId?: string | null; title?: string } = {},
): Promise<OptionMatch> {
  const rules = matchRules(text, options);
  if (rules.confidence >= CONFIDENT || !ctx.judge) return rules;
  const llm = await ctx.judge.judge({ text, options, citizenId: ctx.citizenId ?? null, ...(ctx.title ? { title: ctx.title } : {}) }).catch(() => null);
  if (!llm || llm.confidence <= rules.confidence) return rules;
  return llm;
}
