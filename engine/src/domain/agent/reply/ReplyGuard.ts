// ReplyGuard (ADR 0004 §6): roda SEMPRE, inclusive sobre texto de LLM. Se qualquer checagem
// falhar, quem chama usa o template (e conta a métrica reply_guard_rejections).
import { normalizeText } from '../parser/rules/normalize.js';
import { isImmersionOk } from './ImmersionGuard.js';
import type { Decision } from '../validate/types.js';

export const MAX_REPLY_CHARS = 280;

export type ReplyViolation = 'too_long' | 'empty' | 'unknown_number' | 'url' | 'markup' | 'accept_language' | 'decline_language' | 'immersion';

const ACCEPT_RE =
  /\b(?:estou indo|estou saindo|ja estou indo|chego em|chego ai|vou (?:te )?buscar|ja estou a caminho|estou a caminho|indo ai|saindo agora)\b/;
const DECLINE_RE = /\b(?:nao (?:vou|da|posso|consigo)|hoje nao)\b/;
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
  const allowed = allowedNumbers(d);
  if ((trimmed.match(/\d+/g) ?? []).some((n) => !allowed.has(String(Number(n))))) v.push('unknown_number');
  const norm = normalizeText(trimmed);
  if ((d.outcome === 'decline' || d.outcome === 'clarify') && ACCEPT_RE.test(norm)) v.push('accept_language');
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

export function formatBrl(cents: number): string {
  const reais = Math.floor(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${reais},${String(cents % 100).padStart(2, '0')}`;
}
