// ReplyGuard (ADR 0004 §6): roda SEMPRE, inclusive sobre texto de LLM. Se qualquer checagem
// falhar, quem chama usa o template (e conta a métrica reply_guard_rejections).
import { normalizeText } from '../parser/rules/normalize.js';
import { isImmersionOk } from './ImmersionGuard.js';
import type { Decision } from '../validate/types.js';

export const MAX_REPLY_CHARS = 280;

export type ReplyViolation =
  | 'too_long'
  | 'empty'
  | 'unknown_number'
  | 'url'
  | 'markup'
  | 'accept_language'
  | 'decline_language'
  | 'immersion'
  /** Posição declarada pelo LLM (vou / não vou) contra a Decision e o plano. */
  | 'stance';

/** O que o texto diz sobre ir até o contato (structured output do LlmReplyComposer). */
export type ReplyStance = 'coming' | 'not_coming' | 'neutral';

// Sobre o texto normalizado (sem acento, minúsculo; "tô" vira "estou", "pra" vira "para").
// Segunda linha de defesa do texto livre: o stance declarado é a primeira. Inclui o registro
// coloquial que o prompt pede.
const ACCEPT_RE = new RegExp(
  '\\b(?:' +
    [
      '(?:ja )?estou (?:indo|saindo|chegando|a caminho|no caminho)',
      'ja (?:vou|vou indo|chego|estou ai|saindo)',
      'chego (?:em|ai|la|ja|logo)',
      'vou (?:te )?(?:buscar|pegar)',
      'vou (?:ai|la)(?! nao)',
      'vou passar (?:ai|la)',
      'passo (?:ai|la|para te|te)',
      // "te pego onde?" é a pergunta do clarify, não um aceite.
      'te (?:pego|busco)(?! onde)',
      'me espera(?: ai| la)?',
      'indo (?:ai|la)',
      'saindo agora',
      'a caminho',
      'partiu',
    ].join('|') +
    ')\\b',
);
const DECLINE_RE = new RegExp(
  '\\b(?:' +
    [
      'nao (?:vou|da|posso|consigo|rola|tem como|vai dar|vai rolar)',
      'hoje nao',
      'agora nao',
      'estou fora',
      'fica para (?:a )?(?:proxima|outra|depois)',
      'outro dia',
      'sem condicoes',
      'nem pensar',
    ].join('|') +
    ')\\b',
);
/** Recusa da proposta de emprego: nunca vale quando a contratação foi aceita (followup do #83). */
const JOB_DECLINE_RE = /\b(?:nao (?:aceito|quero|topo|vou aceitar|posso aceitar)|recuso|dispenso)\b/;
const URL_RE = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|br|io|me|ly|gg)\b)/i;
const MARKUP_RE = /[<>*_`#|]|\[[^\]]*\]\(/;

/** Números que a resposta pode citar: só os de `reply_facts` e da contraproposta. */
export function allowedNumbers(d: Decision): Set<string> {
  const out = new Set<string>();
  const add = (n: number | string) => out.add(String(Number(n)));
  const f = d.reply_facts;
  if (f.eta_minutes !== undefined) add(f.eta_minutes);
  if (f.shift_ends_at) {
    const t = new Date(f.shift_ends_at);
    add(t.getUTCHours());
    add(t.getUTCMinutes());
  }
  for (const n of f.status_text?.match(/\d+/g) ?? []) add(n);
  // Pedido político: o número do projeto (e os do título, se houver) pode ser citado.
  if (f.political?.bill_number !== undefined) add(f.political.bill_number);
  for (const n of f.political?.bill_title?.match(/\d+/g) ?? []) add(n);
  for (const b of [...(f.political?.more_bills ?? []), ...(f.political?.left_out_bills ?? [])]) {
    add(b.number);
    for (const n of b.title.match(/\d+/g) ?? []) add(n);
  }
  for (const n of numbersInWords(normalizeText(f.status_text ?? ''))) add(n);
  for (const n of f.social?.question?.match(/\d+/g) ?? []) add(n);
  const c = d.counter_offer;
  if (c?.amount_cents !== undefined) {
    add(Math.floor(c.amount_cents / 100));
    add(c.amount_cents % 100);
    // "R$ 1.500,00" → os grupos de milhar também aparecem como números soltos
    for (const g of formatBrl(c.amount_cents).match(/\d+/g) ?? []) add(g);
  }
  if (c?.delay_minutes !== undefined) add(c.delay_minutes);
  if (d.job_action?.kind === 'accept_job') {
    for (const g of formatBrl(d.job_action.wage_cents_per_day).match(/\d+/g) ?? []) add(g);
  }
  return out;
}

export function checkReply(text: string, d: Decision): ReplyViolation[] {
  const v: ReplyViolation[] = [];
  const trimmed = text.trim();
  if (trimmed.length === 0) v.push('empty');
  if (trimmed.length > MAX_REPLY_CHARS) v.push('too_long');
  if (URL_RE.test(trimmed)) v.push('url');
  if (MARKUP_RE.test(trimmed)) v.push('markup');
  const norm = normalizeText(trimmed);
  const allowed = allowedNumbers(d);
  // Dígitos e numerais por extenso ("doze minutos", "meia hora").
  const numbers = [...(trimmed.match(/\d+/g) ?? []).map((n) => String(Number(n))), ...numbersInWords(norm)];
  if (numbers.some((n) => !allowed.has(n))) v.push('unknown_number');
  // Sem ida real (tarefa de movimento no plano, ou corrida em andamento relatada), o texto não pode
  // dizer que está indo: vale para recusa, pergunta, conversa e contraproposta.
  if (d.outcome !== 'accept' && !goingToContact(d) && ACCEPT_RE.test(norm)) v.push('accept_language');
  if (d.outcome === 'accept' && d.followup) {
    // Contrato aceito + pedido junto não aceito ("sim, vem me buscar" fora do horário): a resposta
    // confirma a contratação e recusa/pergunta o pedido. Os dois trechos valem: sem recusar o
    // emprego e, sem tarefa de movimento no plano, sem dizer que está indo.
    if (JOB_DECLINE_RE.test(norm)) v.push('decline_language');
    if (!d.plan.some((p) => p.is_movement) && ACCEPT_RE.test(norm)) v.push('accept_language');
  } else if (d.outcome === 'accept' && DECLINE_RE.test(norm)) v.push('decline_language');
  // 5ª checagem (ADR 0013 §3.3): a pessoa nunca quebra a imersão.
  if (!isImmersionOk(trimmed, 'output')) v.push('immersion');
  return v;
}

/** Há ida real até o contato: tarefa de movimento no plano, ou a situação relatada de uma corrida já em andamento. */
export function goingToContact(d: Decision): boolean {
  if (d.plan.some((p) => p.is_movement)) return true;
  const status = d.reply_facts.status_text;
  return d.outcome === 'reply_only' && status !== undefined && ACCEPT_RE.test(normalizeText(status));
}

/**
 * Stance declarado pelo LLM contra a Decision (1ª linha de defesa do texto livre): sem ida real,
 * nunca "coming"; aceite com tarefa de movimento, nunca "not_coming".
 */
export function checkStance(stance: ReplyStance, d: Decision): ReplyViolation[] {
  if (stance === 'coming' && !goingToContact(d)) return ['stance'];
  if (stance === 'not_coming' && d.outcome === 'accept' && d.plan.some((p) => p.is_movement)) return ['stance'];
  return [];
}

const UNITS: Record<string, number> = { dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9 };
const TEENS: Record<string, number> = {
  dez: 10,
  onze: 11,
  doze: 12,
  treze: 13,
  quatorze: 14,
  catorze: 14,
  quinze: 15,
  dezesseis: 16,
  dezessete: 17,
  dezoito: 18,
  dezenove: 19,
};
const TENS: Record<string, number> = { vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60 };
const UNIT_WORDS = `(?:um|uma|${Object.keys(UNITS).join('|')})`;
/** "um/uma" só contam antes de uma unidade (senão é artigo: "uma corrida"). */
const ONE_BEFORE_UNIT = '(?:um|uma)(?= (?:minutos?|horas?|reais|real|dias?|semanas?|quarteiroes?|quadras?)\\b)';
const NUMBER_WORDS_RE = new RegExp(
  `\\b(?:meia hora|(?:${Object.keys(TENS).join('|')})(?: e ${UNIT_WORDS})?|${Object.keys(TEENS).join('|')}|${Object.keys(UNITS).join('|')}|${ONE_BEFORE_UNIT})\\b`,
  'g',
);

/** Numerais por extenso (um a sessenta, meia hora) num texto já normalizado, como dígitos. */
export function numbersInWords(norm: string): string[] {
  const out: string[] = [];
  for (const m of norm.matchAll(NUMBER_WORDS_RE)) {
    const w = m[0];
    if (w === 'meia hora') {
      out.push('30');
      continue;
    }
    const [tens, unit] = w.split(' e ');
    const t = TENS[tens ?? ''];
    if (t !== undefined) out.push(String(t + (unit ? (UNITS[unit] ?? 1) : 0)));
    else if (TEENS[w] !== undefined) out.push(String(TEENS[w]));
    else if (UNITS[w] !== undefined) out.push(String(UNITS[w]));
    else out.push('1');
  }
  return out;
}

export function formatBrl(cents: number): string {
  const reais = Math.floor(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${reais},${String(cents % 100).padStart(2, '0')}`;
}
