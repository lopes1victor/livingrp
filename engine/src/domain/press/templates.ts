/**
 * Imprensa (ADR 0016): veículos, linha editorial e templates das matérias. Lógica pura.
 *
 * Nada é inventado (§2.1): o texto só usa os campos do fato (NewsFact), que vêm de uma linha já
 * gravada. Nome só de figura pública (o fato traz `publicName` apenas para titular de mandato); o
 * autor de uma ocorrência nunca chega aqui. O corpo é o mesmo nos três veículos (os fatos); a
 * manchete e a abertura mudam com a linha editorial, e o tom gravado vem da linha e do sentido do
 * fato (§2.3). Nenhum texto descreve um estado que pode mudar depois do fato (§2.4): o que a matéria
 * diz vale para sempre ("chegou a 8 dias de atraso", nunca "está atrasada").
 */
import { weekByPeriod } from '../economy/weeks.js';
import { fmtBps, fmtMoney } from '../government/panel.js';
import { AREAS, type Area } from '../government/options.js';

export const OUTLETS = ['diario', 'mirante', 'voz'] as const;
export type Outlet = (typeof OUTLETS)[number];
export type Line = 'neutral' | 'governista' | 'oposicao';
export type Tone = 'favorable' | 'neutral' | 'critical';

export const SOURCE_KINDS = ['bill', 'decree', 'freeze', 'crisis', 'leak', 'case', 'arrest'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Pauta de governo: o que os três veículos cobrem. Polícia (case, arrest): só o Diário. */
const GOV_BEAT: readonly SourceKind[] = ['bill', 'decree', 'freeze', 'crisis', 'leak'];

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
  | (FactBase & { kind: 'crisis'; sub: 'rating'; grade: string; outlook: string; prev: string | null })
  | (FactBase & { kind: 'crisis'; sub: 'bond'; principalCents: number; rateBpsWeek: number; grade: string })
  | (FactBase & { kind: 'crisis'; sub: 'payroll'; area: Area; week: string; amountCents: number; days: number })
  | (FactBase & {
      kind: 'leak';
      /** O texto do ato (political_acts.text, ≤ 280): a fala pública de quem vazou. */
      text: string;
      /** Quem vazou: sempre titular de mandato (figura pública). */
      actorName: string;
      /** Cargo por extenso, em minúsculas e no gênero do cadastro. */
      actorOffice: string;
      /** O texto do ato fala da governadora. */
      governorFemale: boolean;
    })
  | (FactBase & { kind: 'case'; crime: string })
  | (FactBase & {
      kind: 'arrest';
      crime: string | null;
      /** Nome só de titular de mandato ativo que é NPC (o jogador não tem nome no banco); senão null. */
      publicName: string | null;
      /** Cargo de titular de mandato ativo (figura pública, NPC ou jogador); senão null. */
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
    case 'leak':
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
const p2 = (n: number) => String(n).padStart(2, '0');

/** "semana de 18/01": a segunda-feira da semana ISO (o código da semana não vai para o jornal). */
export function weekWords(period: string): string {
  const start = weekByPeriod(period).start;
  return `semana de ${p2(start.getUTCDate())}/${p2(start.getUTCMonth() + 1)}`;
}

const governorRef = (female: boolean) => (female ? 'a governadora' : 'o governador');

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
            n: `Salário de servidores públicos da ${AREA_LABEL[f.area]} atrasa`,
            g: `Governo atrasa a folha da ${AREA_LABEL[f.area]}`,
            o: `Servidores públicos da ${AREA_LABEL[f.area]} ficam sem salário`,
          };
      }
      break;
    case 'leak': {
      const who = `${cap(f.actorOffice)} ${f.actorName}`;
      const gov = governorRef(f.governorFemale);
      return { n: `${who} faz acusação em público contra ${gov}`, g: `${who} faz acusação contra ${gov}`, o: `${who} expõe ${gov} em público` };
    }
    case 'case': {
      const h = `Polícia investiga ${CRIME_LABEL[f.crime] ?? 'crime'}${region ? ` em ${region}` : ''}`;
      return { n: h, g: h, o: h };
    }
    case 'arrest': {
      const figure = f.publicName !== null || f.office !== null;
      const who = f.publicName ? `${f.office ? `${cap(f.office)} ` : ''}${f.publicName}` : f.office ? cap(f.office) : 'Suspeito';
      const h = `${who} é ${figure && f.female ? 'presa' : 'preso'}${f.crime && CRIME_LABEL[f.crime] ? ` por ${CRIME_LABEL[f.crime]}` : ''}${region && !figure ? ` em ${region}` : ''}`;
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
          return `${pl} foi aprovado pela Assembleia e seguiu para sanção ou veto do governo.`;
        case 'rejected':
          return `${pl} foi rejeitado pela Assembleia e foi para o arquivo.`;
        case 'enacted':
          return `${pl} virou lei.`;
        case 'vetoed':
          return `${pl} foi vetado pelo governo.`;
      }
      break;
    }
    case 'decree':
      return `Um decreto do governo mudou a divisão da verba entre Segurança, Saúde, Educação e Infraestrutura a partir da ${weekWords(f.week)}.`;
    case 'freeze': {
      if (f.up.length > 0) {
        const list = join(f.up.map((u) => `${fmtBps(u.bps)} da ${AREA_LABEL[u.area]}`));
        return `Decreto de contingenciamento segurou ${list} a partir da ${weekWords(f.week)}. O dinheiro ficou no tesouro.`;
      }
      const list = join(f.down.map((d) => `da ${AREA_LABEL[d.area]} (de ${fmtBps(d.from)} para ${fmtBps(d.to)})`));
      return `Decreto liberou o gasto contingenciado ${list} a partir da ${weekWords(f.week)}.`;
    }
    case 'crisis':
      switch (f.sub) {
        case 'rating':
          return `A nota de crédito do estado ${f.prev && f.prev !== f.grade ? `passou de ${f.prev} para ${f.grade}` : `ficou em ${f.grade}`}, com perspectiva ${OUTLOOK_LABEL[f.outlook] ?? f.outlook}.`;
        case 'bond':
          return `O estado emitiu um título de ${fmtMoney(f.principalCents)} com nota ${f.grade} e juros de ${fmtBps(f.rateBpsWeek)} por semana.`;
        case 'payroll':
          return `A folha da ${AREA_LABEL[f.area]} da ${weekWords(f.week)}, de ${fmtMoney(f.amountCents)}, chegou a ${f.days} dias de atraso.`;
      }
      break;
    case 'leak':
      return f.text;
    case 'case':
      return `A polícia abriu inquérito por ${CRIME_LABEL[f.crime] ?? 'crime'}${region ? ` em ${region}` : ''}.`;
    case 'arrest': {
      const why = f.crime && CRIME_LABEL[f.crime] ? ` em operação policial por ${CRIME_LABEL[f.crime]}` : ' em operação policial';
      if (f.publicName) return `${f.publicName}${f.office ? `, ${f.office},` : ''} foi ${f.female ? 'presa' : 'preso'}${why}.`;
      if (f.office) return `${f.female ? 'A' : 'O'} ${f.office} foi ${f.female ? 'presa' : 'preso'}${why}.`;
      return `Um suspeito foi preso em operação policial${f.crime && CRIME_LABEL[f.crime] ? ` por ${CRIME_LABEL[f.crime]}` : ''}${region ? ` em ${region}` : ''}. O nome não foi divulgado.`;
    }
  }
  throw new Error(`fato sem template: ${factKey(f)}`);
}

/**
 * A abertura da linha editorial antes do corpo (só quando o tom não é neutro), pelo que o fato é:
 * corte não é liberação, veto não é decreto (§2.3). Vazio quando nenhuma abertura combina.
 */
function openingOf(f: NewsFact, line: 'governista' | 'oposicao', tone: Exclude<Tone, 'neutral'>): string {
  if (line === 'governista') {
    if (tone !== 'favorable') return '';
    switch (f.kind) {
      case 'freeze':
        return f.up.length > 0 ? 'Responsabilidade com o caixa. ' : 'Mais uma medida do governo. ';
      case 'bill':
        return f.status === 'vetoed' ? 'O governo cumpriu o seu papel. ' : 'Mais uma medida do governo. ';
      case 'decree':
        return 'Mais uma medida do governo. ';
      case 'crisis':
        return f.sub === 'rating' ? 'Boa notícia para as contas do estado. ' : '';
      default:
        return '';
    }
  }
  if (tone !== 'critical') return '';
  switch (f.kind) {
    case 'freeze':
      return f.up.length > 0 ? 'Mais uma conta para o cidadão. ' : 'Depois do corte, o recuo. ';
    case 'bill':
      return f.status === 'vetoed' ? 'O governo contra a Assembleia. ' : '';
    case 'decree':
      return 'De novo, sem passar pela Assembleia. ';
    case 'crisis':
      return 'Mais uma conta para o cidadão. ';
    default:
      return '';
  }
}

/** A matéria do fato no veículo. `regionName` é o nome público da região do fato (ou null). */
export function renderArticle(f: NewsFact, outlet: Outlet, regionName: string | null): Article {
  const info = OUTLET_INFO[outlet];
  const tone = toneOf(info.line, f);
  const h = headlines(f, regionName);
  const headline = info.line === 'governista' ? h.g : info.line === 'oposicao' ? h.o : h.n;
  const opening = tone !== 'neutral' && info.line !== 'neutral' ? openingOf(f, info.line, tone) : '';
  return { headline: clip(headline, 140), body: clip(`${opening}${bodyOf(f, regionName)}`, 700), tone };
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** O veículo cobre esse tipo de fato? */
export const covers = (outlet: Outlet, f: Pick<NewsFact, 'kind'>): boolean => OUTLET_INFO[outlet].covers.includes(f.kind);

/**
 * Um fato de cada forma, com toda área e todo crime (a superfície do IMM-01): o teste de imersão
 * passa todas as matérias de todos os veículos pela guarda. Datas e valores fixos.
 */
export function sampleFacts(): NewsFact[] {
  const at = new Date('2027-01-12T08:00:00.000Z');
  const b = { at, region: null };
  const out: NewsFact[] = [];
  for (const status of ['passed', 'rejected', 'enacted', 'vetoed'] as const) out.push({ ...b, kind: 'bill', ref: `b:${status}`, status, number: 7, title: 'Taxa da orla' });
  out.push({ ...b, kind: 'decree', ref: 'd1', week: '2027-W03' });
  for (const area of AREAS) {
    out.push({ ...b, kind: 'freeze', ref: `fu.${area}`, week: '2027-W03', up: [{ area, bps: 1500 }], down: [] });
    out.push({ ...b, kind: 'freeze', ref: `fd.${area}`, week: '2027-W03', up: [], down: [{ area, from: 1500, to: 0 }] });
    out.push({ ...b, kind: 'crisis', sub: 'payroll', ref: `payroll.${area}.2027-W01`, area, week: '2027-W01', amountCents: 1_234_500, days: 8 });
  }
  out.push({ ...b, kind: 'freeze', ref: 'fu.all', week: '2027-W03', up: AREAS.map((area) => ({ area, bps: 1000 })), down: [] });
  for (const [grade, prev] of [['C', 'B-'], ['B', 'B-'], ['B-', 'B-'], ['B-', null]] as const) {
    out.push({ ...b, kind: 'crisis', sub: 'rating', ref: `rating.${grade}.${prev}`, grade, outlook: 'negative', prev });
  }
  out.push({ ...b, kind: 'crisis', sub: 'bond', ref: 'bond.s1', principalCents: 500_000_000, rateBpsWeek: 45, grade: 'B-' });
  for (const female of [false, true]) {
    out.push({
      ...b,
      kind: 'leak',
      ref: `leak.${female}`,
      text: `Deputado estadual Rui Prado contou em público que ${governorRef(female)} ofereceu dinheiro por um favor do cargo.`,
      actorName: 'Rui Prado',
      actorOffice: 'deputado estadual',
      governorFemale: female,
    });
  }
  for (const crime of [...Object.keys(CRIME_LABEL), 'unknown']) {
    out.push({ ...b, region: 'los_santos', kind: 'case', ref: `case.${crime}`, crime });
    out.push({ ...b, region: 'los_santos', kind: 'arrest', ref: `op.${crime}`, crime, publicName: null, office: null, female: false, governor: false });
    out.push({ ...b, kind: 'arrest', ref: `opg.${crime}`, crime, publicName: 'Ana Souza', office: 'governadora', female: true, governor: true });
    out.push({ ...b, kind: 'arrest', ref: `opp.${crime}`, crime, publicName: null, office: 'governador', female: false, governor: true });
  }
  return out;
}

/** Todas as manchetes e corpos de `sampleFacts` em todos os veículos que cobrem o fato. */
export function allArticleTexts(): string[] {
  return sampleFacts().flatMap((f) =>
    OUTLETS.filter((o) => covers(o, f)).flatMap((o) => {
      const a = renderArticle(f, o, f.region ? 'Los Santos' : null);
      return [a.headline, a.body];
    }),
  );
}
