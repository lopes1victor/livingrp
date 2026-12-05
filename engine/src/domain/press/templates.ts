/**
 * Imprensa (ADR 0016): veículos, linha editorial e templates das matérias. Lógica pura.
 *
 * Nada é inventado (§2.1): o texto só usa os campos do fato (NewsFact), que vêm de uma linha já
 * gravada. Nome só de figura pública (o fato traz `publicName` apenas para titular de mandato); o
 * autor de uma ocorrência nunca chega aqui. O corpo é o mesmo nos três veículos (os fatos); a
 * manchete e a abertura mudam com a linha editorial, e o tom gravado vem da linha e do sentido do
 * fato (§2.3).
 */
import { fmtBps, fmtMoney } from '../government/panel.js';
import type { Area } from '../government/options.js';

export const OUTLETS = ['diario', 'mirante', 'voz'] as const;
export type Outlet = (typeof OUTLETS)[number];
export type Line = 'neutral' | 'governista' | 'oposicao';
export type Tone = 'favorable' | 'neutral' | 'critical';

export const SOURCE_KINDS = ['bill', 'decree', 'freeze', 'crisis', 'case', 'arrest'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Pauta de governo: o que os três veículos cobrem. Polícia (case, arrest): só o Diário. */
const GOV_BEAT: readonly SourceKind[] = ['bill', 'decree', 'freeze', 'crisis'];

export const OUTLET_INFO: Record<Outlet, { name: string; line: Line; covers: readonly SourceKind[] }> = {
  diario: { name: 'Diário de San Andreas', line: 'neutral', covers: SOURCE_KINDS },
  mirante: { name: 'O Mirante de Los Santos', line: 'governista', covers: GOV_BEAT },
  voz: { name: 'Voz de Blaine', line: 'oposicao', covers: GOV_BEAT },
};

export const CRIME_LABEL: Record<string, string> = {
  theft: 'furto',
  robbery: 'roubo',
  assault: 'agressão',
  kidnapping: 'sequestro',
  attempted_homicide: 'tentativa de homicídio',
  homicide: 'homicídio',
  corruption: 'corrupção',
  abuse_of_power: 'abuso de poder',
  escape: 'fuga',
};

export const AREA_LABEL: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };

const OUTLOOK_LABEL: Record<string, string> = { positive: 'positiva', stable: 'estável', negative: 'negativa' };
const GRADE_ORDER = ['D', 'C', 'B-', 'B', 'B+', 'A'];

interface FactBase {
  /** source_ref: o id da linha que causou o fato. */
  ref: string;
  /** Hora virtual em que o fato aconteceu (ficou público). */
  at: Date;
  /** Região do fato; null = o estado. */
  region: string | null;
}

export type NewsFact =
  | (FactBase & { kind: 'bill'; status: 'passed' | 'rejected' | 'enacted' | 'vetoed'; number: number; title: string })
  | (FactBase & { kind: 'decree'; week: string })
  | (FactBase & { kind: 'freeze'; week: string; up: Array<{ area: Area; bps: number }>; down: Array<{ area: Area; from: number; to: number }> })
  | (FactBase & { kind: 'crisis'; sub: 'broke'; firstWeek: string })
  | (FactBase & { kind: 'crisis'; sub: 'rating'; grade: string; outlook: string; prev: string | null })
  | (FactBase & { kind: 'crisis'; sub: 'bond'; principalCents: number; rateBpsWeek: number; grade: string })
  | (FactBase & { kind: 'crisis'; sub: 'payroll'; area: Area; week: string; amountCents: number; days: number })
  | (FactBase & { kind: 'case'; crime: string })
  | (FactBase & {
      kind: 'arrest';
      crime: string | null;
      /** Nome e cargo só de titular de mandato ativo (figura pública); senão null. */
      publicName: string | null;
      office: string | null;
      /** Gênero da concordância ("preso"/"presa"); só vale para figura pública. */
      female: boolean;
      governor: boolean;
    });

export interface Article {
  headline: string;
  body: string;
  tone: Tone;
}

export const factKey = (f: Pick<NewsFact, 'kind' | 'ref'>): string => `${f.kind}:${f.ref}`;

/** O sentido do fato para o governo: bom, ruim ou neutro (ato da Assembleia, polícia). */
type Sense = 'good' | 'bad' | 'act' | 'none';

function senseOf(f: NewsFact): Sense {
  switch (f.kind) {
    case 'bill':
      return f.status === 'enacted' || f.status === 'vetoed' ? 'act' : 'none';
    case 'decree':
    case 'freeze':
      return 'act';
    case 'crisis':
      if (f.sub === 'rating') return f.prev !== null && GRADE_ORDER.indexOf(f.grade) > GRADE_ORDER.indexOf(f.prev) ? 'good' : f.prev === f.grade ? 'none' : 'bad';
      return 'bad';
    case 'case':
    case 'arrest':
      return f.kind === 'arrest' && f.governor ? 'bad' : 'none';
  }
}

/**
 * Tom = linha × sentido (§2.3). Ato do governo: a governista a favor, a oposição contra. Notícia
 * ruim: a governista não comemora (neutro), a oposição critica. Notícia boa: a governista comemora,
 * a oposição relata. Assembleia e polícia: neutro para todos.
 */
export function toneOf(line: Line, f: NewsFact): Tone {
  const s = senseOf(f);
  if (line === 'neutral' || s === 'none') return 'neutral';
  if (line === 'governista') return s === 'bad' ? 'neutral' : 'favorable';
  return s === 'good' ? 'neutral' : 'critical';
}

const join = (xs: string[]): string => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} e ${xs[xs.length - 1]}`);
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Manchetes por tipo e linha. `n`, `g`, `o`: neutra, governista, oposição. */
function headlines(f: NewsFact, region: string | null): { n: string; g: string; o: string } {
  switch (f.kind) {
    case 'bill': {
      const pl = `PL ${f.number}`;
      switch (f.status) {
        case 'passed':
          return { n: `Assembleia aprova o ${pl}`, g: `Assembleia aprova o ${pl}; texto vai à sanção`, o: `Assembleia aprova o ${pl}; governo terá de se posicionar` };
        case 'rejected':
          return { n: `Assembleia rejeita o ${pl}`, g: `Assembleia rejeita o ${pl}`, o: `Assembleia rejeita o ${pl}` };
        case 'enacted':
          return { n: `${pl} vira lei`, g: `${pl} vira lei com o aval do governo`, o: `${pl} vira lei; governo assume o risco` };
        case 'vetoed':
          return { n: `Governo veta o ${pl}`, g: `Governo veta o ${pl} e fica com a palavra final`, o: `Governo barra o ${pl} aprovado pela Assembleia` };
      }
      break;
    }
    case 'decree':
      return { n: 'Governo muda por decreto a verba das áreas', g: 'Governo reorganiza a verba das áreas por decreto', o: 'Governo mexe na verba das áreas sem passar pela Assembleia' };
    case 'freeze': {
      if (f.up.length > 0) {
        const areas = join(f.up.map((u) => AREA_LABEL[u.area]));
        return { n: `Governo contingencia gasto de ${areas}`, g: `Governo segura gasto de ${areas} em nome do equilíbrio fiscal`, o: `Governo corta verba de ${areas}` };
      }
      const areas = join(f.down.map((d) => AREA_LABEL[d.area]));
      return { n: `Governo libera gasto contingenciado de ${areas}`, g: `Governo libera verba de ${areas}`, o: `Governo devolve parte da verba que tinha cortado de ${areas}` };
    }
    case 'crisis':
      switch (f.sub) {
        case 'broke':
          return { n: 'Estado entra em crise fiscal', g: 'Estado entra em crise fiscal', o: 'Estado quebra e entra em crise fiscal' };
        case 'rating': {
          const up = f.prev !== null && GRADE_ORDER.indexOf(f.grade) > GRADE_ORDER.indexOf(f.prev);
          const down = f.prev !== null && GRADE_ORDER.indexOf(f.grade) < GRADE_ORDER.indexOf(f.prev);
          const n = up ? `Nota de crédito do estado sobe para ${f.grade}` : down ? `Nota de crédito do estado cai para ${f.grade}` : `Nota de crédito do estado fica em ${f.grade}`;
          return { n, g: up ? `Nota do estado sobe para ${f.grade}, sinal de contas mais sólidas` : n, o: down ? `Estado é rebaixado para ${f.grade}` : n };
        }
        case 'bond':
          return { n: `Estado emite título de ${fmtMoney(f.principalCents)}`, g: `Governo capta ${fmtMoney(f.principalCents)} no mercado`, o: `Estado se endivida em mais ${fmtMoney(f.principalCents)}` };
        case 'payroll':
          return {
            n: `Salário de servidores da ${AREA_LABEL[f.area]} atrasa`,
            g: `Governo ainda não pagou a folha da ${AREA_LABEL[f.area]}`,
            o: `Servidores da ${AREA_LABEL[f.area]} seguem sem salário`,
          };
      }
      break;
    case 'case': {
      const h = `Polícia investiga ${CRIME_LABEL[f.crime] ?? 'crime'}${region ? ` em ${region}` : ''}`;
      return { n: h, g: h, o: h };
    }
    case 'arrest': {
      const who = f.publicName ? `${f.office ? `${cap(f.office)} ` : ''}${f.publicName}` : 'Suspeito';
      const h = `${who} é ${f.publicName && f.female ? 'presa' : 'preso'}${f.crime && CRIME_LABEL[f.crime] ? ` por ${CRIME_LABEL[f.crime]}` : ''}${region && !f.publicName ? ` em ${region}` : ''}`;
      return { n: h, g: h, o: h };
    }
  }
  throw new Error(`fato sem template: ${factKey(f)}`);
}

/** O corpo: só os fatos da fonte, iguais nos três veículos. */
function bodyOf(f: NewsFact, region: string | null): string {
  switch (f.kind) {
    case 'bill': {
      const pl = `O PL ${f.number}, "${f.title}",`;
      switch (f.status) {
        case 'passed':
          return `${pl} foi aprovado pela Assembleia e segue para sanção ou veto do governo.`;
        case 'rejected':
          return `${pl} foi rejeitado pela Assembleia e vai para o arquivo.`;
        case 'enacted':
          return `${pl} virou lei e passa a valer.`;
        case 'vetoed':
          return `${pl} foi vetado pelo governo.`;
      }
      break;
    }
    case 'decree':
      return `Um decreto do governo muda a divisão da verba entre Segurança, Saúde, Educação e Infraestrutura a partir da semana ${f.week}.`;
    case 'freeze': {
      if (f.up.length > 0) {
        const list = join(f.up.map((u) => `${fmtBps(u.bps)} da ${AREA_LABEL[u.area]}`));
        return `Decreto de contingenciamento segura ${list} a partir da semana ${f.week}. O dinheiro fica no tesouro.`;
      }
      const list = join(f.down.map((d) => `da ${AREA_LABEL[d.area]} (de ${fmtBps(d.from)} para ${fmtBps(d.to)})`));
      return `Decreto libera o gasto contingenciado ${list} a partir da semana ${f.week}.`;
    }
    case 'crisis':
      switch (f.sub) {
        case 'broke':
          return `O tesouro do estado entrou em crise fiscal na semana ${f.firstWeek}: há contas em atraso e o crédito ficou mais caro.`;
        case 'rating':
          return `A nota de crédito do estado ${f.prev && f.prev !== f.grade ? `passou de ${f.prev} para ${f.grade}` : `está em ${f.grade}`}, com perspectiva ${OUTLOOK_LABEL[f.outlook] ?? f.outlook}.`;
        case 'bond':
          return `O estado emitiu um título de ${fmtMoney(f.principalCents)} com nota ${f.grade} e juros de ${fmtBps(f.rateBpsWeek)} por semana.`;
        case 'payroll':
          return `A folha da ${AREA_LABEL[f.area]} da semana ${f.week}, de ${fmtMoney(f.amountCents)}, está atrasada há ${f.days} dias.`;
      }
      break;
    case 'case':
      return `A polícia abriu inquérito por ${CRIME_LABEL[f.crime] ?? 'crime'}${region ? ` em ${region}` : ''}. Ninguém foi indiciado até agora.`;
    case 'arrest':
      return f.publicName
        ? `${f.publicName}${f.office ? `, ${f.office},` : ''} foi ${f.female ? 'presa' : 'preso'}${f.crime && CRIME_LABEL[f.crime] ? ` em operação policial por ${CRIME_LABEL[f.crime]}` : ' em operação policial'}.`
        : `Um suspeito foi preso em operação policial${f.crime && CRIME_LABEL[f.crime] ? ` por ${CRIME_LABEL[f.crime]}` : ''}${region ? ` em ${region}` : ''}. O nome não foi divulgado.`;
  }
  throw new Error(`fato sem template: ${factKey(f)}`);
}

/** A abertura da linha editorial antes do corpo (só quando o tom não é neutro). */
const OPENING: Record<Exclude<Tone, 'neutral'>, Record<'governista' | 'oposicao', string>> = {
  favorable: { governista: 'Mais uma medida do governo. ', oposicao: '' },
  critical: { governista: '', oposicao: 'Mais uma conta para o cidadão. ' },
};

/** A matéria do fato no veículo. `regionName` é o nome público da região do fato (ou null). */
export function renderArticle(f: NewsFact, outlet: Outlet, regionName: string | null): Article {
  const info = OUTLET_INFO[outlet];
  const tone = toneOf(info.line, f);
  const h = headlines(f, regionName);
  const headline = info.line === 'governista' ? h.g : info.line === 'oposicao' ? h.o : h.n;
  const opening = tone !== 'neutral' && info.line !== 'neutral' ? OPENING[tone][info.line] : '';
  return { headline: clip(headline, 140), body: clip(`${opening}${bodyOf(f, regionName)}`, 700), tone };
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** O veículo cobre esse tipo de fato? */
export const covers = (outlet: Outlet, f: Pick<NewsFact, 'kind'>): boolean => OUTLET_INFO[outlet].covers.includes(f.kind);
