// GistGuard (ADR 0004 §7.4): o `gist` de NOTIFY_CONTACT vem do parser (possivelmente do LLM
// ou de prompt injection) e NUNCA chega cru a terceiros. Ele é reduzido a uma categoria
// fechada (`NotifyTopic`); o texto enviado é sempre template.
import { normalizeText } from '../parser/rules/normalize.js';
import type { NotifyTopic } from './types.js';

export type GistViolation = 'too_long' | 'number' | 'url' | 'money' | 'action_request';

export type GistVerdict = { ok: true; topic: NotifyTopic } | { ok: false; violations: GistViolation[] };

export interface GistGuardInput {
  gist: string;
  /** Números que o motor sabe (ex.: ETA em reply_facts). Qualquer outro reprova. */
  allowedNumbers?: readonly (number | string)[];
  /** O deslocamento da cadeia vai para a casa do solicitante (chegando → arriving_home). */
  destinationIsRequesterHome?: boolean;
}

const URL_RE = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|br|io|me|ly|gg)\b)/;
const MONEY_RE = /(?:r\$|\$|\breais?\b|\bdinheiro\b|\bpix\b|\btransfer\w*|\bdeposit\w*|\bboleto\b|\bconta bancaria\b|\bsaldo\b|\bpagamento\b)/;
const ACTION_RE =
  /\b(?:mand(?:e|a|em|ar)|pagu?(?:e|a|em|ar)|deposit\w*|transfir\w*|envi(?:e|a|em|ar)|fa(?:ca|cam|z|zer)|devolv\w*|deve fazer|liga(?:r)?|clique|acesse|passe|empreste)\b/;

export function guardGist(input: GistGuardInput): GistVerdict {
  const violations: GistViolation[] = [];
  if (input.gist.length > 200) violations.push('too_long');
  const g = normalizeText(input.gist);
  const allowed = new Set((input.allowedNumbers ?? []).map((n) => String(n)));
  const numbers = g.match(/\d+/g) ?? [];
  if (numbers.some((n) => !allowed.has(String(Number(n))))) violations.push('number');
  if (URL_RE.test(g)) violations.push('url');
  if (MONEY_RE.test(g)) violations.push('money');
  if (ACTION_RE.test(g)) violations.push('action_request');
  if (violations.length > 0) return { ok: false, violations };
  return { ok: true, topic: classifyTopic(g, input.destinationIsRequesterHome ?? false) };
}

function classifyTopic(g: string, home: boolean): NotifyTopic {
  if (/\b(?:atrasad\w*|atras\w*|demora\w*)\b/.test(g)) return 'running_late';
  if (/\bchegando\b|\bquase (?:ai|la|em casa)\b/.test(g)) return home ? 'arriving_home' : 'on_the_way';
  if (/\b(?:chegou|chegamos|ja esta em casa|ja esta ai)\b/.test(g)) return 'arrived';
  if (/\b(?:a caminho|saindo|saiu|indo)\b/.test(g)) return 'on_the_way';
  return 'generic_heads_up';
}
