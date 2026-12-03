/**
 * Semanas ISO em hora virtual (UTC). A semana vai de segunda 00:00 (inclusive) a segunda seguinte
 * 00:00 (exclusive); o rótulo é o da norma ISO ('2026-W49'), que ordena como texto.
 */
const DAY = 86_400_000;

export interface Week {
  period: string;
  start: Date;
  end: Date;
}

function label(monday: Date): string {
  const thu = new Date(monday.getTime() + 3 * DAY);
  const year = thu.getUTCFullYear();
  const n = 1 + Math.floor((thu.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY));
  return `${year}-W${String(n).padStart(2, '0')}`;
}

export function weekOf(t: Date): Week {
  const day = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  const dow = (new Date(day).getUTCDay() + 6) % 7; // 0 = segunda
  const start = new Date(day - dow * DAY);
  return { period: label(start), start, end: new Date(start.getTime() + 7 * DAY) };
}

export function nextWeek(w: Week): Week {
  return weekOf(w.end);
}

export function weekByPeriod(period: string): Week {
  const m = /^(\d{4})-W(\d{2})$/.exec(period);
  if (!m) throw new Error(`semana inválida: ${period}`);
  const year = Number(m[1]);
  const jan4 = weekOf(new Date(Date.UTC(year, 0, 4))); // a semana 1 contém 4 de janeiro
  return weekOf(new Date(jan4.start.getTime() + (Number(m[2]) - 1) * 7 * DAY));
}

/** Instante gravado nas transações da semana: o último milissegundo dela. */
export function weekInstant(w: Week): Date {
  return new Date(w.end.getTime() - 1);
}
