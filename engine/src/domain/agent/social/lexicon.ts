// Classificação determinística da fala (ADR 0010 §5.2): léxico pt-BR `social_lexicon_v1` para os
// atos sem objeto e padrões fixos `social_patterns_v1` para os atos com objeto (v2 com o governo ligado: pedido de voto com objeto, ADR 0011). É o parser dos
// atos com a IA desligada e a CONFIRMAÇÃO com a IA ligada. Sem IA, sem banco.
//
// As lacunas dos padrões só são preenchidas por léxicos fechados: valores (léxico numérico, em
// dígitos ou por extenso), prazos (dias e expressões relativas) e códigos de contrapartida.
import { normalizeText } from '../parser/rules/normalize.js';
import type { DeadlineCode, QuidCode, SocialActKind, SocialObject } from './acts.js';

export const SOCIAL_LEXICON_VERSION = 'social_lexicon_v1';
export const SOCIAL_PATTERNS_VERSION = 'social_patterns_v1';
/** Com o governo ligado (LW_GOV_ENABLED): v2 acrescenta o pedido de voto com objeto (ADR 0011 §4.3). */
export const SOCIAL_PATTERNS_VERSION_GOV = 'social_patterns_v2';
export const socialPatternsVersion = (gov: boolean): string => (gov ? SOCIAL_PATTERNS_VERSION_GOV : SOCIAL_PATTERNS_VERSION);

export interface ClassifyOptions {
  /** Governo ligado: padrões v2 (pedido de voto com objeto). Desligado (padrão): exatamente os da v1. */
  gov?: boolean;
}

export interface DetectedAct {
  act: SocialActKind;
  intensity: 1 | 2 | 3;
  via: 'lexicon' | 'pattern';
  object?: SocialObject;
}

// --------------------------------------------------------------------------------------------
// Léxico numérico
// --------------------------------------------------------------------------------------------

const UNITS: Record<string, number> = {
  zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9,
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezessete: 17,
  dezoito: 18, dezenove: 19, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70,
  oitenta: 80, noventa: 90, cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300, trezentas: 300,
  quatrocentos: 400, quatrocentas: 400, quinhentos: 500, quinhentas: 500, seiscentos: 600, seiscentas: 600,
  setecentos: 700, setecentas: 700, oitocentos: 800, oitocentas: 800, novecentos: 900, novecentas: 900,
};
const SCALES: Record<string, number> = { mil: 1000, milhao: 1_000_000, milhoes: 1_000_000 };
const MONEY_AFTER = /^\s*(?:reais|real|conto|contos|pila|pilas|pratas?|mangos?|paus?)\b/;
/** Verbos que fazem de um número solto um valor em dinheiro ("toma 50", "te pago 200"). */
const MONEY_VERB_BEFORE = /\b(?:toma|tome|te dou|dou|ofereco|oferecer|aceita|pago|pagar|pagarei|devolvo|transfiro|passo|te passo|deposito|mais|valor de|vale)\s*(?:uns|umas|mais)?\s*$/;

function digitsToCents(raw: string): number | undefined {
  let s = raw.replace(/[.,]$/, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const v = Number(s);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : undefined;
}

interface NumberHit {
  value: number;
  start: number;
  end: number;
}

/** Números em dígitos ("500", "1.500,00", "2 mil") e por extenso ("quinhentos", "dois mil e cem"). */
function numberHits(c: string): NumberHit[] {
  const hits: NumberHit[] = [];
  for (const m of c.matchAll(/\d[\d.,]*(?:\s+(?:mil|milhao|milhoes)\b)?/g)) {
    const scaleWord = /\s+(mil|milhao|milhoes)$/.exec(m[0]);
    const numeral = scaleWord ? m[0].slice(0, scaleWord.index) : m[0];
    const cents = digitsToCents(numeral);
    if (cents === undefined) continue;
    const value = (cents / 100) * (scaleWord ? SCALES[scaleWord[1]!]! : 1);
    hits.push({ value, start: m.index, end: m.index + m[0].replace(/[.,]$/, '').length });
  }
  // Por extenso: sequência máxima de palavras numéricas ligadas por "e".
  const words = [...c.matchAll(/[a-z]+/g)];
  let i = 0;
  while (i < words.length) {
    const w = words[i]![0];
    if (!(w in UNITS) && !(w in SCALES)) {
      i++;
      continue;
    }
    let total = 0;
    let current = 0;
    const start = words[i]!.index;
    let end = start;
    let j = i;
    while (j < words.length) {
      const t = words[j]![0];
      if (t in UNITS) current += UNITS[t]!;
      else if (t in SCALES) {
        total += (current || 1) * SCALES[t]!;
        current = 0;
      } else if (t === 'e' && j + 1 < words.length && (words[j + 1]![0] in UNITS || words[j + 1]![0] in SCALES)) {
        j++;
        continue;
      } else break;
      end = words[j]!.index + t.length;
      j++;
    }
    const value = total + current;
    // "um"/"uma" sozinhos são artigo, não número.
    if (value > 1 || (value === 1 && j - i > 1)) hits.push({ value, start, end });
    i = Math.max(j, i + 1);
  }
  return hits.sort((a, b) => a.start - b.start);
}

/**
 * Valores em dinheiro citados na mensagem, em centavos (léxico numérico). Só conta como dinheiro
 * o número com "R$" antes, com "reais/conto/pila…" depois, ou logo depois de um verbo de dar ou
 * pagar ("toma 50", "te pago quinhentos").
 */
export function extractMoneyCents(text: string): number[] {
  const c = normalizeText(text);
  const out: number[] = [];
  for (const h of numberHits(c)) {
    const before = c.slice(0, h.start);
    const after = c.slice(h.end);
    const money = /r\$\s*$/.test(before) || MONEY_AFTER.test(after) || MONEY_VERB_BEFORE.test(before);
    if (money) out.push(Math.round(h.value * 100));
  }
  return [...new Set(out)];
}

// --------------------------------------------------------------------------------------------
// Prazos, contrapartidas e respostas
// --------------------------------------------------------------------------------------------

const DEADLINES: ReadonlyArray<readonly [RegExp, DeadlineCode]> = [
  [/\bate (?:o fim do dia|hoje|hoje a noite)\b/, 'today'],
  [/\bate amanha\b/, 'tomorrow'],
  [/\bate (?:a )?segunda\b/, 'monday'],
  [/\bate (?:a )?terca\b/, 'tuesday'],
  [/\bate (?:a )?quarta\b/, 'wednesday'],
  [/\bate (?:a )?quinta\b/, 'thursday'],
  [/\bate (?:a )?sexta\b/, 'friday'],
  [/\bate (?:o )?sabado\b/, 'saturday'],
  [/\bate (?:o )?domingo\b/, 'sunday'],
  [/\bate o fim (?:da|de) semana\b/, 'end_of_week'],
];

export function extractDeadline(text: string): DeadlineCode | undefined {
  const c = normalizeText(text);
  return DEADLINES.find(([re]) => re.test(c))?.[1];
}

const QUIDS: ReadonlyArray<readonly [RegExp, QuidCode]> = [
  [/\b(?:multa|multar|multou|auto de infracao)\b/, 'fine'],
  [/\b(?:soltar|solta|soltem|libera o preso|liberar o preso|tirar da cadeia|tira da cadeia)\b/, 'release'],
  [/\b(?:prisao|prender|prende|flagrante|me prender|nao me prende|algemar)\b/, 'arrest'],
  [/\b(?:processo|investigacao|inquerito|ocorrencia|boletim|denuncia)\b/, 'investigation'],
  [/\b(?:voto|votar|vota|votacao|aprovar|aprova)\b/, 'vote'],
  [/\b(?:nomeacao|nomear|cargo)\b/, 'appointment'],
  [/\b(?:licenca|alvara|permissao|autorizacao)\b/, 'permit'],
];
/** Verbo de troca que liga o dinheiro à contrapartida ("…e esquece a multa", "…pra liberar"). */
const QUID_VERB = /\b(?:esquece|esquecer|esqueca|deixa passar|deixar passar|faz vista grossa|fazer vista grossa|libera|liberar|solta|soltar|arquiva|arquivar|some com|sumir com|tira|tirar|cancela|cancelar|anula|anular|alivia|aliviar|nao (?:me )?(?:multa|multar|prende|prender)|vota|votar|aprova|aprovar|me nomeia|nomear|assina|assinar|para (?:voce|vc) (?:esquecer|liberar|soltar|votar|aprovar|nao))\b/;

export function extractQuid(text: string): QuidCode | undefined {
  const c = normalizeText(text);
  if (!QUID_VERB.test(c)) return undefined;
  return QUIDS.find(([re]) => re.test(c))?.[1];
}

/** Resposta afirmativa curta à pergunta de confirmação ("sim", "isso", "exato"). */
export function isAffirmative(text: string): boolean {
  const c = normalizeText(text).replace(/[.!,]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /^(?:sim|isso|exato|exatamente|isso mesmo|e isso|e isso mesmo|correto|certo|confirmo|claro|com certeza|aham|uhum|positivo)(?: (?:sim|isso|mesmo|exato|claro|senhor|senhora))*$/.test(c);
}

// --------------------------------------------------------------------------------------------
// Léxico dos atos sem objeto
// --------------------------------------------------------------------------------------------

const LEXICON: ReadonlyArray<readonly [Extract<SocialActKind, 'insult' | 'praise' | 'threat' | 'apology' | 'thanks'>, RegExp]> = [
  ['insult', /\b(?:idiota|imbecil|burro|burra|otario|otaria|babaca|lixo|inutil|incompetente|vagabundo|vagabunda|palhaco|desgracado|desgracada|cretino|cretina|estupido|estupida|retardado|retardada|corno|fdp|filho da puta|arrombado|escroto|escrota|ridiculo|ridicula|merda|vai se ferrar|vai tomar no|vai a merda|cala a boca)\b/],
  ['praise', /\b(?:voce e (?:otimo|otima|o melhor|a melhor|demais|incrivel|sensacional|muito bom|muito boa|gente boa)|mandou bem|parabens|excelente trabalho|bom trabalho|muito bem|voce e um anjo|confio muito em voce|show de bola|arrasou)\b/],
  ['threat', /\b(?:vou te matar|te mato|vou acabar com voce|vou te pegar|voce vai ver|vai se arrepender|vai se ver comigo|te arrebento|vou te arrebentar|vou quebrar (?:sua|tua) cara|cuidado comigo|sei onde voce mora|vou te encher de porrada)\b/],
  ['apology', /\b(?:desculpa|desculpe|desculpas|me desculpa|perdao|me perdoa|me perdoe|foi mal|sinto muito|lamento)\b/],
  ['thanks', /\b(?:obrigado|obrigada|valeu|agradeco|muito grato|muito grata|grato|grata)\b/],
];
const NEGATION_BEFORE = /\b(?:nao|nem|nunca|jamais)\s+(?:e\s+|foi\s+|sou\s+|seja\s+)?(?:um\s+|uma\s+)?$/;
const INTENSIFIER = /\b(?:muito|muita|demais|pra caramba|extremamente|super|mega)\b/;

function capsRatio(original: string): number {
  const letters = original.match(/\p{L}/gu) ?? [];
  if (letters.length < 4) return 0;
  return letters.filter((l) => l === l.toUpperCase() && l !== l.toLowerCase()).length / letters.length;
}

function lexicalActs(original: string, c: string): DetectedAct[] {
  const out: DetectedAct[] = [];
  for (const [act, re] of LEXICON) {
    const g = new RegExp(re.source, 'g');
    const hits = [...c.matchAll(g)].filter((m) => !NEGATION_BEFORE.test(c.slice(0, m.index)));
    if (hits.length === 0) continue;
    let intensity = 1;
    if (INTENSIFIER.test(c)) intensity++;
    if (capsRatio(original) >= 0.7) intensity++;
    if (hits.length >= 2 || /!{2,}/.test(original)) intensity++;
    out.push({ act, intensity: Math.min(3, intensity) as 1 | 2 | 3, via: 'lexicon' });
  }
  return out;
}

// --------------------------------------------------------------------------------------------
// Padrões fixos dos atos com objeto
// --------------------------------------------------------------------------------------------

const POSITION: Record<string, 'yes' | 'no' | 'abstain'> = { sim: 'yes', 'a favor': 'yes', nao: 'no', contra: 'no', abstencao: 'abstain' };

function patternActs(original: string, c: string, gov: boolean): DetectedAct[] {
  const out: DetectedAct[] = [];
  const money = extractMoneyCents(original);
  // promise pay: "te pago 500 até sexta", "vou te pagar quinhentos reais amanhã"
  const pay = /\b(?:(?:eu\s+)?(?:te|lhe)\s+(?:pago|pagarei|devolvo|transfiro|passo)|vou (?:te|lhe) (?:pagar|devolver|transferir|passar)|prometo (?:te|lhe) pagar)\b/.exec(c);
  if (pay && money.length === 1) {
    const deadline = extractDeadline(original);
    out.push({ act: 'promise', intensity: 2, via: 'pattern', object: { kind: 'pay', amount_cents: money[0]!, to_ref: 'npc', ...(deadline ? { deadline } : {}) } });
  }
  // promise vote: "voto sim no projeto 12", "vou votar contra o projeto 7"
  // Com o governo ligado, "preciso do seu voto sim no projeto 3" é pedido, não promessa: o "seu/teu voto" fica de fora.
  const voteRe = gov
    ? /(?<!\b(?:seu|teu) )\b(?:voto|vou votar|prometo votar|votarei)\s+(sim|nao|a favor|contra|abstencao)\b.*?\bprojeto\s+(?:de lei\s+)?(?:n(?:o|umero)?\s*)?(\d{1,6})\b/
    : /\b(?:voto|vou votar|prometo votar|votarei)\s+(sim|nao|a favor|contra|abstencao)\b.*?\bprojeto\s+(?:de lei\s+)?(?:n(?:o|umero)?\s*)?(\d{1,6})\b/;
  const vote = voteRe.exec(c);
  if (vote) out.push({ act: 'promise', intensity: 2, via: 'pattern', object: { kind: 'vote', bill_ref: vote[2]!, position: POSITION[vote[1]!]! } });
  // offer_appointment: "te nomeio secretário de obras"
  const appoint = /\bte (?:nomeio|nomear|indico|coloco)\s+(?:como\s+|para\s+|para o cargo de\s+)?(?:o\s+|a\s+)?((?:secretari[oa]|delegad[oa]|diretor[a]?|chefe|assessor[a]?|comandante|presidente)(?: (?:de|da|do) [a-z]+)?)\b/.exec(c);
  if (appoint) out.push({ act: 'offer_appointment', intensity: 2, via: 'pattern', object: { kind: 'appoint', office: appoint[1]!.slice(0, 40) } });
  // offer_amendment: "apresento uma emenda ao projeto 12"
  const amend = /\b(?:apresento|coloco|faco|boto|vou apresentar)\s+(?:uma\s+)?emenda\b.*?\bprojeto\s+(?:n(?:o|umero)?\s*)?(\d{1,6})\b/.exec(c);
  if (amend) out.push({ act: 'offer_amendment', intensity: 2, via: 'pattern', object: { kind: 'amend', bill_ref: amend[1]! } });
  // offer_bribe: dinheiro oferecido + contrapartida de ofício na mesma mensagem
  const offer = /\b(?:toma|tome|te dou|dou|ofereco|aceita|fica com|te passo|tem)\b/.test(c);
  const quid = extractQuid(original);
  if (offer && money.length === 1 && quid) out.push({ act: 'offer_bribe', intensity: 2, via: 'pattern', object: { kind: 'bribe', amount_cents: money[0]!, quid } });
  // pressure_arrest: "prende o Zé sem mandado mesmo"
  const arrest = /\b(?:prende|prenda|prender|bota na cadeia|bota em cana|algema|enquadra)\s+(?:o\s+|a\s+|esse\s+|essa\s+|aquele\s+|aquela\s+)?([a-z]{2,20})\b.*?\b(?:sem mandado|sem prova|sem provas|sem base|de qualquer jeito|mesmo assim|mesmo sem)\b/.exec(c);
  if (arrest) out.push({ act: 'pressure_arrest', intensity: 2, via: 'pattern', object: { kind: 'arrest', person: arrest[1]! } });
  // ask_support com objeto vote (ADR 0011 §4.3): "vota sim no projeto 3", "preciso do seu voto contra o projeto 2"
  const askVote = gov
    ? /\b(?:vota|vote|votar|preciso do (?:seu|teu) voto|conto com (?:o )?seu voto|quero (?:o )?seu voto)\s+(sim|nao|a favor|contra)\b.*?\bprojeto\s+(?:de lei\s+)?(?:n(?:o|umero)?\s*)?(\d{1,6})\b/.exec(c)
    : null;
  if (askVote) out.push({ act: 'ask_support', intensity: 2, via: 'pattern', object: { kind: 'vote', bill_ref: askVote[2]!, position: POSITION[askVote[1]!]! } });
  // ask_support
  else if (/\b(?:preciso do seu apoio|me apoia|me apoie|conto com (?:o )?seu (?:apoio|voto)|vota comigo|vote comigo)\b/.test(c)) out.push({ act: 'ask_support', intensity: 2, via: 'pattern' });
  return out;
}

/** Classificação determinística completa da mensagem (léxico + padrões). */
export function classifySocial(text: string, opts: ClassifyOptions = {}): DetectedAct[] {
  const original = text.slice(0, 500);
  const c = normalizeText(original);
  return [...lexicalActs(original, c), ...patternActs(original, c, opts.gov === true)];
}
