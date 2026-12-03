// Extração do salário oferecido, por REGRA, a partir do texto cru do jogador.
// - Só conta como dinheiro um valor com "R$"/"$" ou "reais/real/conto/pila" (contagens como
//   "250 por dia de corridas" nunca viram dinheiro). Exceção: sem nenhum valor com moeda na
//   mensagem, o número logo depois de um verbo de pagamento ("te pago 200", "vou te pagar 200")
//   é dinheiro. Com outro valor com moeda junto ("o carro custou R$ 900, te pago 300"), não.
// - Só conta como salário o valor com unidade de tempo logo depois OU precedido de um verbo de
//   pagamento ("pago", "salário", "diária"…). "o carro me custou R$ 900" não é salário.
// - Exatamente um valor de salário; mais de um, unidade por corrida/viagem ou desconhecida = ambíguo.
// - Hora/semana/mês viram diária por regra fixa; o valor SEMPRE volta ao jogador para confirmação.
import { normalizeText } from '../parser/rules/normalize.js';

export type WageUnit = 'day' | 'hour' | 'week' | 'month' | 'none';

export interface WageRules {
  hoursPerDay: number;
  workDaysPerWeek: number;
  workDaysPerMonth: number;
}

export const DEFAULT_WAGE_RULES: WageRules = { hoursPerDay: 8, workDaysPerWeek: 5, workDaysPerMonth: 22 };

export type WageExtraction =
  | { status: 'none' }
  | { status: 'ambiguous'; reason: 'multiple' | 'other_period' }
  | { status: 'ok'; cents_per_day: number; stated_cents: number; unit: WageUnit };

const MONEY_RE = /(?:r|us)?\$\s?(\d[\d.,]*)|(\d[\d.,]*)\s?(?:reais|real|conto|contos|pila|pilas)\b/g;
const CURRENCY = String.raw`(?:\s*(?:reais|real|conto|contos|pila|pilas))?\s*`;
const unitRe = (alts: string) => new RegExp(String.raw`^${CURRENCY}(?:${alts})(?![a-z])`);
// Singular e plural; "por/ao/no/a/o/de" + unidade e os adjetivos (diário, semanal, mensal…).
const UNIT_AFTER: ReadonlyArray<readonly [RegExp, WageUnit]> = [
  [unitRe(String.raw`(?:por|ao|o|de|a|cada) dia|\/dia|(?:a |por |de |na )?diarias?|diarios?|diariamente`), 'day'],
  [unitRe(String.raw`(?:por|a|na|de|cada) hora|\/h|\/hora|por h|horarios?`), 'hour'],
  [unitRe(String.raw`(?:por|na|a|da|de|cada) semana|\/semana|semanal|semanais|semanalmente`), 'week'],
  [unitRe(String.raw`(?:por|no|ao|o|do|de|cada) mes|\/mes|mensal|mensais|mensalmente`), 'month'],
];
/**
 * Qualquer outro período/base de cálculo logo depois do valor é AMBÍGUO (vai para a
 * contraproposta pela reserva): quinzena, ano, bimestre…, "a cada N dias", por corrida/viagem.
 */
const OTHER_PERIOD_RE =
  /^(?:\s*(?:reais|real|conto|contos|pila|pilas))?(?:\s+\S+){0,3}?\s*\b(?:quinzena\w*|quinzena|quinzenal|quinzenais|ano|anos|anual|anuais|anualmente|bimestr\w*|trimestr\w*|semestr\w*|cada|corridas?|viagens?|viagem|entregas?|servicos?|turnos?|plantao|plantoes|jornadas?|periodos?|temporadas?)\b/;
/**
 * "pago 200", "vou te pagar 200", "te ofereço 200" e a contraproposta curta "faz 180", "fecha em
 * 180", "que tal 180": número sem moeda logo depois do verbo.
 */
const BARE_PAY_RE =
  /\b(?:pago|pagar|pagaria|pagamos|pagarei|pagaremos|pagando|ofereco|oferecer|ofereceria|faz|faco|fecha(?: em| por)?|fechamos(?: em| por)?|que tal)(?: (?:a |para )?voce)? (\d[\d.,]*\d|\d)(?![\d.,]*\s?(?:%|km\b|min\b|minutos?\b|h\b|horas?\b|x\b|vezes\b|dias?\b|semanas?\b|mes(?:es)?\b|anos?\b|favor(?:es)?\b|que\b|da (?:noite|manha|tarde|madrugada)\b|e meia\b|corridas?\b|viagens?\b))/g;
const PAY_BEFORE_RE = /\b(?:faz|faco|fecha|fechamos|tal|por|contrato|pago|pagar|pagaria|pagamos|pagando|salario|ganha|ganhar|ganharia|oferec\w*|diaria|recebe|receber)\b/;

function toCents(numeral: string): number | undefined {
  let raw = numeral.replace(/[.,]$/, '');
  if (raw.includes(',')) raw = raw.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(raw)) raw = raw.replace(/\./g, '');
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 100);
}

export function extractWageOffer(text: string, rules: WageRules = DEFAULT_WAGE_RULES): WageExtraction {
  let c = normalizeText(text);
  // Sem nenhum valor com moeda na mensagem, o número logo depois do verbo de pagamento é dinheiro.
  if (!new RegExp(MONEY_RE.source).test(c)) {
    c = c.replace(BARE_PAY_RE, (m: string, n: string) => `${m.slice(0, m.length - n.length)}r$ ${n}`);
  }
  const found: Array<{ cents: number; unit: WageUnit | 'other_period' }> = [];
  for (const m of c.matchAll(MONEY_RE)) {
    const cents = toCents((m[1] ?? m[2])!);
    if (cents === undefined) continue;
    const after = c.slice(m.index + m[0].length).split(/[,;.!?]/)[0] ?? '';
    const unitHit = UNIT_AFTER.find(([re]) => re.test(after));
    const other = !unitHit && OTHER_PERIOD_RE.test(after);
    const before = c.slice(0, m.index).split(/[,;]/).at(-1)!.split(' ').slice(-4).join(' ');
    if (!unitHit && !other && !PAY_BEFORE_RE.test(before)) continue; // dinheiro, mas não salário
    found.push({ cents, unit: unitHit ? unitHit[1] : other ? 'other_period' : 'none' });
  }
  if (found.length === 0) return { status: 'none' };
  if (found.length > 1) return { status: 'ambiguous', reason: 'multiple' };
  const { cents, unit } = found[0]!;
  if (unit === 'other_period') return { status: 'ambiguous', reason: 'other_period' };
  const perDay =
    unit === 'hour'
      ? cents * rules.hoursPerDay
      : unit === 'week'
        ? Math.round(cents / rules.workDaysPerWeek)
        : unit === 'month'
          ? Math.round(cents / rules.workDaysPerMonth)
          : cents;
  return { status: 'ok', cents_per_day: perDay, stated_cents: cents, unit };
}
