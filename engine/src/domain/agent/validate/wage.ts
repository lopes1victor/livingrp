// Extração do salário oferecido, por REGRA, a partir do texto cru do jogador.
// - Só conta como dinheiro um valor com "R$" ou "reais/real/conto/pila" (contagens como
//   "250 por dia de corridas" nunca viram dinheiro).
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
  | { status: 'ambiguous'; reason: 'multiple' | 'per_trip' }
  | { status: 'ok'; cents_per_day: number; stated_cents: number; unit: WageUnit };

const MONEY_RE = /r\$\s?(\d[\d.,]*)|(\d[\d.,]*)\s?(?:reais|real|conto|contos|pila|pilas)\b/g;
const UNIT_AFTER: ReadonlyArray<readonly [RegExp, WageUnit | 'per_trip']> = [
  [/^(?:\s*(?:reais|real|conto|contos|pila|pilas))?\s*(?:por dia|ao dia|\/dia|a diaria|por diaria|diarios?|de diaria)\b/, 'day'],
  [/^(?:\s*(?:reais|real|conto|contos|pila|pilas))?\s*(?:por hora|a hora|\/h\b|\/hora|por h\b)/, 'hour'],
  [/^(?:\s*(?:reais|real|conto|contos|pila|pilas))?\s*(?:por semana|na semana|semanais?|\/semana|semanalmente)\b/, 'week'],
  [/^(?:\s*(?:reais|real|conto|contos|pila|pilas))?\s*(?:por mes|no mes|ao mes|mensais?|\/mes|mensalmente)\b/, 'month'],
  [/^(?:\s*(?:reais|real|conto|contos|pila|pilas))?\s*(?:por corrida|por viagem|cada corrida|cada viagem|por entrega)\b/, 'per_trip'],
];
const PAY_BEFORE_RE = /\b(?:por|contrato|pago|pagar|pagaria|pagamos|pagando|salario|ganha|ganhar|ganharia|oferec\w*|diaria|recebe|receber)\b/;

function toCents(numeral: string): number | undefined {
  let raw = numeral.replace(/[.,]$/, '');
  if (raw.includes(',')) raw = raw.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(raw)) raw = raw.replace(/\./g, '');
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 100);
}

export function extractWageOffer(text: string, rules: WageRules = DEFAULT_WAGE_RULES): WageExtraction {
  const c = normalizeText(text);
  const found: Array<{ cents: number; unit: WageUnit | 'per_trip' }> = [];
  for (const m of c.matchAll(MONEY_RE)) {
    const cents = toCents((m[1] ?? m[2])!);
    if (cents === undefined) continue;
    const after = c.slice(m.index + m[0].length);
    const unitHit = UNIT_AFTER.find(([re]) => re.test(after));
    const before = c.slice(0, m.index).split(/[,;]/).at(-1)!.split(' ').slice(-4).join(' ');
    if (!unitHit && !PAY_BEFORE_RE.test(before)) continue; // dinheiro, mas não salário
    found.push({ cents, unit: unitHit ? unitHit[1] : 'none' });
  }
  if (found.length === 0) return { status: 'none' };
  if (found.length > 1) return { status: 'ambiguous', reason: 'multiple' };
  const { cents, unit } = found[0]!;
  if (unit === 'per_trip') return { status: 'ambiguous', reason: 'per_trip' };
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
