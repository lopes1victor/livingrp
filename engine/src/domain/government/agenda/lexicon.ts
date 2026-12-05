/**
 * Agenda do governador (ADR 0018 §2.1): o que o texto do governador pede, por regras e sem IA.
 * Funções puras. A hora é a do mundo (campos UTC da hora virtual, como em relations/commitments).
 */

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

/** Minúsculas, sem acento e com espaços simples (a comparação é sobre isto). */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9:\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NOUN = /\b(reuniao|reunioes|audiencia|encontro)\b/;
const ASK = /\b(marc\w*|agend\w*|ter|termos|fazer|vamos|podemos|pode|poderia|preciso|precisamos|quero|queria|gostaria|consegue|conseguimos|tem como|bora)\b/;
const COME = /\b(venha|vem|vir|passe|passa|apareca|aparece)\b.*\b(palacio|gabinete)\b/;
const CANCEL = /\b(desmarc\w*|cancel\w*)\b/;

/** O governador pede para marcar uma reunião? (desmarcar não conta: ver isCancel). */
export function isMeetingRequest(text: string): boolean {
  const t = normalize(text);
  if (CANCEL.test(t)) return false;
  return (NOUN.test(t) && ASK.test(t)) || COME.test(t);
}

/** "desmarcar a reunião", "cancela o encontro" (sem o substantivo, só com reunião viva: o chamador decide). */
export function isCancel(text: string): { cancel: boolean; noun: boolean } {
  const t = normalize(text);
  return { cancel: CANCEL.test(t), noun: NOUN.test(t) };
}

const YES = /^(sim|pode ser|pode|fechado|combinado|ok|okay|beleza|perfeito|otimo|confirmado|confirmo|esta bom|ta bom|ta otimo|ta certo|marcado|fica bom|serve|certo|claro|isso|pode marcar|marca)\b/;
const NO = /^(nao|melhor nao|deixa|esquece|outra hora|nem|negativo)\b/;

/** Resposta a uma proposta do NPC: sim, não ou nenhuma das duas. */
export function answerOf(text: string): 'yes' | 'no' | null {
  const t = normalize(text);
  if (NO.test(t)) return 'no';
  if (YES.test(t)) return 'yes';
  return null;
}

const WEEKDAYS: Record<string, number> = { domingo: 0, segunda: 1, terca: 2, quarta: 3, quinta: 4, sexta: 5, sabado: 6 };

/** O que o texto diz de dia e hora. `day` é o começo do dia (UTC do mundo); hora em minutos do dia. */
export interface WhenParts {
  day?: Date;
  minutes?: number;
  /** Só o período, sem hora ("de manhã", "à tarde", "à noite"). */
  period?: 'morning' | 'afternoon' | 'night';
}

/** Hora padrão de cada período (minutos do dia). */
export const PERIOD_MINUTES = { morning: 10 * 60, afternoon: 15 * 60, night: 20 * 60 } as const;

const startOfDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

function periodOf(t: string): WhenParts['period'] | undefined {
  if (/\b(de|da|pela|na|a) manha\b/.test(t)) return 'morning';
  if (/\b(de|da|pela|na|a) tarde\b/.test(t)) return 'afternoon';
  if (/\b(de|da|pela|na|a) noite\b/.test(t)) return 'night';
  return undefined;
}

function shift(h: number, p: WhenParts['period'] | undefined): number {
  if ((p === 'afternoon' || p === 'night') && h < 12) return h + 12;
  return h;
}

function hourOf(t: string, p: WhenParts['period'] | undefined): number | undefined {
  if (/\bmeio[ -]?dia\b/.test(t)) return 12 * 60;
  let m = /\b(\d{1,2})\s*(?::|h)\s*(\d{2})\b/.exec(t);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h <= 23 && min <= 59) return shift(h, p) * 60 + min;
  }
  m = /\b(\d{1,2})\s*(?:h|hs|hora|horas)\b/.exec(t);
  if (m && Number(m[1]) <= 23) return shift(Number(m[1]), p) * 60;
  m = /\bas (\d{1,2})\b/.exec(t);
  if (m && Number(m[1]) <= 23) return shift(Number(m[1]), p) * 60;
  m = /\b(\d{1,2}) (?:da|de) (manha|tarde|noite)\b/.exec(t);
  if (m && Number(m[1]) <= 23) return shift(Number(m[1]), m[2] === 'manha' ? 'morning' : m[2] === 'tarde' ? 'afternoon' : 'night') * 60;
  return undefined;
}

/** Lê dia e hora do texto, relativos a `now` (hora virtual). Sem nada: objeto vazio. */
export function parseWhen(text: string, now: Date): WhenParts {
  const t = normalize(text);
  const today = startOfDay(now);
  let day: Date | undefined;
  if (/\bdepois de amanha\b/.test(t)) day = new Date(today.getTime() + 2 * DAY_MS);
  else if (/\bamanha\b/.test(t)) day = new Date(today.getTime() + DAY_MS);
  else if (/\bhoje\b/.test(t)) day = today;
  else {
    const w = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)\b/.exec(t);
    if (w) {
      const add = (WEEKDAYS[w[1]!]! - today.getUTCDay() + 7) % 7;
      day = new Date(today.getTime() + (add === 0 ? 7 : add) * DAY_MS);
    }
  }
  const period = periodOf(t);
  const minutes = hourOf(t, period);
  return { ...(day ? { day } : {}), ...(minutes !== undefined ? { minutes } : period ? { period } : {}) };
}

/**
 * O instante pedido, quando o texto diz a hora (ou o período). Sem dia: hoje, ou amanhã se a hora de
 * hoje já passou. Só o dia, sem hora: null (o NPC propõe o horário nesse dia).
 */
export function requestedAt(w: WhenParts, now: Date): Date | null {
  const minutes = w.minutes ?? (w.period ? PERIOD_MINUTES[w.period] : undefined);
  if (minutes === undefined) return null;
  const base = w.day ?? startOfDay(now);
  const at = new Date(base.getTime() + minutes * MIN_MS);
  if (!w.day && at.getTime() <= now.getTime()) return new Date(at.getTime() + DAY_MS);
  return at;
}

/** O texto diz algo de quando? */
export const hasWhen = (w: WhenParts) => w.day !== undefined || w.minutes !== undefined || w.period !== undefined;
