// Falas de espera (VOZ-02): uma frase curta (2 a 4 s de fala), na voz do NPC, que sai assim que a
// mensagem do jogador chega, enquanto a IA pensa. Só dados e funções puras: o banco de frases, o
// registro pela relação, a escolha determinística pela semente, a regra de não repetir e a limpeza do
// cumprimento da resposta que vem depois. Quem emite o comando e confere o áudio pronto é o
// FillerPlanner (src/agent/filler.ts).
//
// Imersão (ADR 0013): a frase é de uma pessoa, nunca fala de sistema, de espera técnica nem de
// "processando". Sem concordância de gênero de quem fala (o texto não sabe o sexo do NPC) nem de quem
// ouve: o único tratamento é o rótulo do cargo (governador/governadora), e só no registro de serviço,
// onde ele sempre existe (quem serve o governador o chama assim). Todo texto daqui entra em
// allTemplateTexts (IMM-01) e no lote voice:pregen.
import { createHash } from 'node:crypto';
import type { Tone } from '../social/tone.js';

/**
 * Primeiro contato da conversa (cumprimento), turno seguinte com pergunta ou pedido (a pessoa pensando) ou
 * agradecimento e despedida (só um reconhecimento: não há o que pensar).
 */
export type FillerKind = 'greeting' | 'thinking' | 'ack';
/**
 * Serviço (quem anda com o governador: motorista, seguranças, equipe, secretários e vice, que o chamam pelo
 * cargo), formal (cargo público fora de serviço, ex.: deputado), de rua (informal) e frio (relação ruim).
 */
export type FillerRegister = 'service' | 'formal' | 'street' | 'cold';
export type FillerTemper = 'calmo' | 'tenso' | 'brincalhao';

export interface FillerLine {
  /** Estável: é o que a regra de não repetir compara. */
  id: string;
  /** Pode ter {req} (rótulo do cargo), {Req} (maiúscula) e {o} (o/a do cargo); só no registro de serviço. */
  text: string;
  /** Só para a equipe de segurança com este temperamento; sem ele, vale para todos. */
  temper?: FillerTemper;
}

/** Rótulos do cargo que as frases com {req} aceitam (um áudio pré-gerado por rótulo). */
export const FILLER_LABELS = ['governador', 'governadora'] as const;
export type FillerLabel = (typeof FILLER_LABELS)[number];

export const isFillerLabel = (v: unknown): v is FillerLabel => (FILLER_LABELS as readonly string[]).includes(v as string);

const L = (reg: string, kind: string, n: number, text: string, temper?: FillerTemper): FillerLine => ({
  id: `${reg}.${kind}.${n}`,
  text,
  ...(temper ? { temper } : {}),
});

/**
 * O banco.
 *  - rua e formal: 10 cumprimentos e 10 pensamentos cada, sem rótulo do cargo (o NPC de rua e o deputado não
 *    chamam o jogador de governador pelo que o motor sabe; sem intimidade: o contato pode ser um estranho);
 *  - serviço: 8 e 8, quase todas com o rótulo (quem anda com o governador o chama pelo cargo; nada de "visita"
 *    ou "surpresa": a pessoa está em serviço com ele), mais 1 de cada por temperamento da segurança;
 *  - frio: 6 e 6, curtas (a pessoa não quer papo);
 *  - ack: 4 por registro, para agradecimento e despedida.
 */
export const FILLER_BANK: Record<FillerRegister, Record<FillerKind, readonly FillerLine[]>> = {
  service: {
    greeting: [
      L('service', 'greeting', 1, 'Pois não, {req}? Pode falar.'),
      L('service', 'greeting', 2, 'Às ordens, {req}. Estou ouvindo.'),
      L('service', 'greeting', 3, 'Sim, {req}, pode falar que eu escuto.'),
      L('service', 'greeting', 4, 'Estou ouvindo, {req}. Diga.'),
      L('service', 'greeting', 5, 'Pois não. Pode falar, estou ouvindo.'),
      L('service', 'greeting', 6, 'Às ordens. Pode falar, por favor.'),
      L('service', 'greeting', 7, 'Diga, {req}. Em que posso servir?'),
      L('service', 'greeting', 8, 'Sim? Pode falar à vontade.'),
      L('service', 'greeting', 9, 'Diga, {req}. Estou de olho em tudo.', 'tenso'),
      L('service', 'greeting', 10, 'Pode falar, {req}, sem pressa. Estou aqui.', 'calmo'),
      L('service', 'greeting', 11, 'Mandou, {req}, chegou! Pode falar.', 'brincalhao'),
    ],
    thinking: [
      L('service', 'thinking', 1, 'Um momento, {req}, vou verificar.'),
      L('service', 'thinking', 2, 'Deixe-me ver isso com atenção, {req}.'),
      L('service', 'thinking', 3, 'Compreendido. Só um instante, por favor.'),
      L('service', 'thinking', 4, 'Certo, {req}. Vou conferir aqui.'),
      L('service', 'thinking', 5, 'Entendido. Um momento, por favor.'),
      L('service', 'thinking', 6, 'Já verifico isso, {req}. Um instante.'),
      L('service', 'thinking', 7, 'Um instante, vou ver como fica isso.'),
      L('service', 'thinking', 8, 'Anotado, {req}. Só um instante.'),
      L('service', 'thinking', 9, 'Um segundo, {req}. Confiro o entorno.', 'tenso'),
      L('service', 'thinking', 10, 'Calma, {req}. Vou ver isso com cuidado.', 'calmo'),
      L('service', 'thinking', 11, 'Peraí, {req}, deixa eu pensar um pouco.', 'brincalhao'),
    ],
    ack: [
      L('service', 'ack', 1, 'Compreendido, {req}.'),
      L('service', 'ack', 2, 'Entendido. Às ordens.'),
      L('service', 'ack', 3, 'Compreendo, {req}. Às ordens.'),
      L('service', 'ack', 4, 'Anotado, {req}.'),
    ],
  },
  formal: {
    greeting: [
      L('formal', 'greeting', 1, 'Olá! Que surpresa agradável.'),
      L('formal', 'greeting', 2, 'Olá, tudo bem? Como vão as coisas?'),
      L('formal', 'greeting', 3, 'Olá! É sempre um prazer ter uma visita.'),
      L('formal', 'greeting', 4, 'Olá! Fico contente com a visita.'),
      L('formal', 'greeting', 5, 'Olá. A que devo a honra da visita?'),
      L('formal', 'greeting', 6, 'Olá! Fique à vontade, pode falar.'),
      L('formal', 'greeting', 7, 'Com licença. Pois não, pode falar.'),
      L('formal', 'greeting', 8, 'Olá. Tudo bem por aí? Pode falar.'),
      L('formal', 'greeting', 9, 'Olá. Não esperava, mas é um prazer.'),
      L('formal', 'greeting', 10, 'Bem, olá. Não esperava essa visita.'),
    ],
    thinking: [
      L('formal', 'thinking', 1, 'Um momento, deixe-me verificar isso.'),
      L('formal', 'thinking', 2, 'Hum, deixe-me ver isso com calma.'),
      L('formal', 'thinking', 3, 'Entendo. Só um instante, por favor.'),
      L('formal', 'thinking', 4, 'Certo. Deixe-me pensar um pouco.'),
      L('formal', 'thinking', 5, 'Bem, vejamos o que posso fazer.'),
      L('formal', 'thinking', 6, 'Deixe-me considerar isso um instante.'),
      L('formal', 'thinking', 7, 'Hum. Preciso considerar isso com cuidado.'),
      L('formal', 'thinking', 8, 'Compreendo. Um momento, por favor.'),
      L('formal', 'thinking', 9, 'Pois bem. Vou verificar aqui.'),
      L('formal', 'thinking', 10, 'Um instante, só vou conferir uma coisa.'),
    ],
    ack: [
      L('formal', 'ack', 1, 'Entendido, compreendo.'),
      L('formal', 'ack', 2, 'Certo, compreendo.'),
      L('formal', 'ack', 3, 'Hum, compreendo.'),
      L('formal', 'ack', 4, 'Entendo. Certo.'),
    ],
  },
  street: {
    greeting: [
      L('street', 'greeting', 1, 'Oi! Tudo bem por aí? Pode falar.'),
      L('street', 'greeting', 2, 'E aí! Beleza? Tudo certo por aí?'),
      L('street', 'greeting', 3, 'Opa! Tudo bem? Pode falar à vontade.'),
      L('street', 'greeting', 4, 'Oi, tudo bem? Pode falar, tô ouvindo.'),
      L('street', 'greeting', 5, 'Oi! Tudo bem? Diz aí, pode falar.'),
      L('street', 'greeting', 6, 'Opa! Tudo certo por aí? Pode falar.'),
      L('street', 'greeting', 7, 'Oi, tudo bem? Pode falar, tô aqui.'),
      L('street', 'greeting', 8, 'E aí, beleza? Pode falar, tô aqui.'),
      L('street', 'greeting', 9, 'Olá! Tudo bem? Fala aí, tô ouvindo.'),
      L('street', 'greeting', 10, 'Oi! Beleza? Pode falar, sem pressa.'),
    ],
    thinking: [
      L('street', 'thinking', 1, 'Hum, deixa eu ver... como é que é isso.'),
      L('street', 'thinking', 2, 'Olha... deixa eu pensar um pouco.'),
      L('street', 'thinking', 3, 'Ah, é... peraí um instantinho, já vejo.'),
      L('street', 'thinking', 4, 'Então, deixa eu ver como é que é.'),
      L('street', 'thinking', 5, 'Hum, deixa eu pensar um pouquinho aqui.'),
      L('street', 'thinking', 6, 'Espera aí, deixa eu lembrar direito.'),
      L('street', 'thinking', 7, 'Pera aí um pouquinho que eu já te falo.'),
      L('street', 'thinking', 8, 'Hum... deixa eu pensar, peraí um segundo.'),
      L('street', 'thinking', 9, 'Ah, tá. Deixa eu ver isso aqui rapidinho.'),
      L('street', 'thinking', 10, 'É... me dá só um segundinho pra pensar.'),
    ],
    ack: [
      L('street', 'ack', 1, 'Hum, certo, entendi.'),
      L('street', 'ack', 2, 'Ah, entendi.'),
      L('street', 'ack', 3, 'Hum, entendi.'),
      L('street', 'ack', 4, 'Certo, entendi.'),
    ],
  },
  cold: {
    greeting: [
      L('cold', 'greeting', 1, 'Hum. Fala.'),
      L('cold', 'greeting', 2, 'O que você quer?'),
      L('cold', 'greeting', 3, 'Hum. Diga logo.'),
      L('cold', 'greeting', 4, 'Pode falar. Rápido.'),
      L('cold', 'greeting', 5, 'Tô ouvindo. Seja breve.'),
      L('cold', 'greeting', 6, 'Hum. O que é agora?'),
    ],
    thinking: [
      L('cold', 'thinking', 1, 'Hum. Deixa eu ver.'),
      L('cold', 'thinking', 2, 'Tá. Espera.'),
      L('cold', 'thinking', 3, 'Hum. Deixa eu ver isso.'),
      L('cold', 'thinking', 4, 'Fala devagar que eu penso.'),
      L('cold', 'thinking', 5, 'Certo. Vá direto ao ponto.'),
      L('cold', 'thinking', 6, 'Não tenho o dia todo. Já vejo.'),
    ],
    ack: [
      L('cold', 'ack', 1, 'Hum. Certo.'),
      L('cold', 'ack', 2, 'Certo. Entendi.'),
      L('cold', 'ack', 3, 'Hum. Anotado.'),
      L('cold', 'ack', 4, 'Tá. Entendi.'),
    ],
  },
};

const CAP = (s: string) => (s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : s);
const HAS_LABEL = /\{(req|Req|o)\}/;

/** O texto falado da frase para o rótulo do cargo; null se a frase pede o rótulo e ele não é do governador. */
export function fillerText(line: FillerLine, label?: string | undefined): string | null {
  if (!HAS_LABEL.test(line.text)) return line.text;
  if (!isFillerLabel(label)) return null;
  return line.text
    .replaceAll('{Req}', CAP(label))
    .replaceAll('{req}', label)
    .replaceAll('{o}', label === 'governadora' ? 'a' : 'o');
}

/** Todas as frases do banco (sem repetição de id). */
export function allFillerLines(): FillerLine[] {
  return Object.values(FILLER_BANK).flatMap((byKind) => Object.values(byKind).flat());
}

/**
 * Todo texto falado possível, com {req} expandido para cada rótulo: o que o voice:pregen gera para cada
 * voz do elenco e o que o IMM-01 varre.
 */
export function allFillerTexts(): string[] {
  const out = new Set<string>();
  for (const line of allFillerLines()) {
    for (const label of FILLER_LABELS) {
      const t = fillerText(line, label);
      if (t !== null) out.add(t);
    }
  }
  return [...out];
}

/**
 * Registro pela relação, nesta ordem:
 *  1. frio se o tom do NPC sobre quem fala é ruim (afeto, confiança, raiva ou mágoa), mesmo para a equipe;
 *  2. serviço se o NPC serve o governador em exercício (motorista, seguranças, equipe, secretários e vice);
 *  3. formal se tem cargo público e não está em serviço (ex.: deputado, prefeito);
 *  4. de rua nos demais.
 */
export function fillerRegisterFor(input: { tone?: Tone | undefined; served?: boolean | undefined; civicRole?: string | undefined }): FillerRegister {
  const t = input.tone;
  if (t && (t.affection === 'hostile' || t.affection === 'cold' || t.trust === 'distrust' || t.anger !== 'calm' || t.grudge !== 'none')) return 'cold';
  if (input.served) return 'service';
  if (input.civicRole && input.civicRole !== 'civil') return 'formal';
  return 'street';
}

// Agradecimento ou despedida: só quando a MENSAGEM INTEIRA é isso (curta). "O Carlos falou que você me leva",
// "não sou obrigado a aceitar" e "agradeço se puder me levar" são pedidos e passam pela IA. As palavras são
// conferidas na mensagem inteira (âncoras), então o fim de palavra com acento ("amanhã") não depende de \b.
const ACK_CORE = String.raw`(?:(?:muito|mto|mt)\s+)?(?:valeu|obrigad[oa]|obrigad[aã]o|brigad[oa]|brigad[aã]o|tmj|agrade[cç]o)|tchau|adeus|flw|falou|vou nessa|j[aá] vou|at[eé] (?:mais|logo|breve|amanh[aã]|depois|j[aá])`;
const ACK_FILL = String.raw`(?:e|mesmo|demais|viu|ok|pela ajuda|por tudo|de novo|pela carona|chefe|governador[a]?|amigo|amiga|senhor[a]?)`;
const ACK_RE = new RegExp(String.raw`^(?:${ACK_FILL}\s+)*(?:${ACK_CORE})(?:\s+(?:${ACK_FILL}|${ACK_CORE}))*$`, 'u');

/** Agradecimento ou despedida curta (a mensagem inteira): o NPC só reconhece, não "pensa". */
export function isAckMessage(text: string): boolean {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (t === 'fui') return true; // "fui" só sozinho ("fui governador" é história)
  return t.length > 0 && t.length <= 48 && t.split(' ').length <= 6 && ACK_RE.test(t);
}

/** O tipo da fala de espera deste turno. */
export function fillerKindFor(text: string, firstContact: boolean): FillerKind {
  if (isAckMessage(text)) return 'ack';
  return firstContact ? 'greeting' : 'thinking';
}

export interface FillerPick {
  line: FillerLine;
  kind: FillerKind;
  register: FillerRegister;
  text: string;
}

/**
 * As frases candidatas, na ordem de preferência: as do registro e do tipo, sem a que o NPC disse por
 * último, sem as que pedem o rótulo do governador quando quem fala é outro, e sem as de um temperamento
 * que não é o da segurança. A ordem é um embaralhamento determinístico pela semente (hash da semente com
 * o id da frase): mesma semente, mesma ordem.
 */
export function rankFillers(input: {
  register: FillerRegister;
  kind: FillerKind;
  label?: string | undefined;
  lastId?: string | undefined;
  temper?: string | undefined;
  seed: string;
}): FillerPick[] {
  const picks: FillerPick[] = [];
  for (const line of FILLER_BANK[input.register][input.kind]) {
    if (line.id === input.lastId) continue;
    if (line.temper && line.temper !== input.temper) continue;
    const text = fillerText(line, input.label);
    if (text !== null) picks.push({ line, kind: input.kind, register: input.register, text });
  }
  const key = (p: FillerPick) => createHash('sha256').update(`${input.seed}|${p.line.id}`).digest('hex');
  return picks.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

/** O que o NPC acabou de dizer em voz alta antes da resposta (gravado no ReplyTarget da decisão). */
export interface FillerSpoken {
  kind: FillerKind;
  text: string;
  line_id: string;
}

// Abertura de cumprimento ("Opa, amigo!", "Oi, governador.", "Pois não, governador."). Várias aberturas são também
// verbo ou conector ("Fala com o Roberto", "Pois não vou fazer isso", "Salve o número", "E aí ele disse"): a
// abertura só sai quando vem seguida de pontuação ou do fim do texto, ou de um vocativo seguido de pontuação ou
// do fim ("Fala, governador." sim; "Fala com" não). Na dúvida, não tira.
const OPENER = String.raw`(?:oi+[eê]?|ol[aá]+|opa+|e ?a[ií]|eae|fala(?: a[ií])?|salve|ei|hey|hello|bom dia|boa tarde|boa noite|pois n[aã]o|às ordens)`;
// Aberturas que também são verbo ou conector: só saem quando o que sobra começa uma frase nova.
const AMBIGUOUS_RE = /^(?:fala(?: a[ií])?|salve|pois n[aã]o|e ?a[ií]|eae)$/iu;
const VOC1 = String.raw`(?:amigo|amiga|chefe|governador[a]?|senhor[a]?|cara|meu caro|companheiro|patr[aã]o)`;
const PUNCT = String.raw`[,!.?…;:\-–]`;
// o \b do JS é só ASCII ("Olá" não fecha com ele): o fim da palavra é um lookahead de letra
const END = String.raw`(?![\p{L}\p{N}])`;
const OPENER_RE = new RegExp(String.raw`^\s*${OPENER}${END}`, 'iu');
// vocativo (um ou mais: "senhor governador") seguido de pontuação ou do fim
const VOCATIVE_RE = new RegExp(String.raw`^[\s,]*${VOC1}(?:\s+${VOC1})*${END}\s*(?:${PUNCT}+|$)\s*`, 'iu');
const PUNCT_RE = new RegExp(String.raw`^\s*(?:${PUNCT}+|$)\s*`, 'u');
// "Pode falar." e variantes que o banco da fala de espera já usa; a sobra mínima escolhe uma que ela não disse
const LEFTOVERS = ['Pode falar.', 'Diga.', 'Estou ouvindo.', 'Em que posso ajudar?'];

/**
 * Tira o cumprimento do começo do texto (e devolve o que sobra com a primeira letra maiúscula). Se só sobra o
 * cumprimento, devolve uma sobra mínima que não repete o que a fala de espera acabou de dizer (`already`).
 */
export function stripLeadingGreeting(text: string, already?: string): string {
  let rest = text;
  for (let i = 0; i < 4; i++) {
    const m = OPENER_RE.exec(rest);
    if (!m) break;
    const after = rest.slice(m[0].length);
    const p = PUNCT_RE.exec(after);
    const v = p ? null : VOCATIVE_RE.exec(after);
    const hit = p ?? v;
    if (!hit) break; // "Pois não vou", "Fala com", "Salve o", "E aí ele": é conteúdo
    let next = after.slice(hit[0].length);
    let last = hit[0];
    const voc = VOCATIVE_RE.exec(next); // "Opa, amigo! ..." / "Oi, senhor governador, ..."
    if (voc) {
      next = next.slice(voc[0].length);
      last = voc[0];
    }
    // "Fala, governador, com o secretário" / "Fala, chefe, que eu anoto": a vírgula continua a frase.
    if (AMBIGUOUS_RE.test(m[0].trim()) && next.trim() !== '' && !/[.!?…]/.test(last) && !/^\p{Lu}/u.test(next.trim())) break;
    rest = next;
  }
  rest = rest.trim();
  if (rest === text.trim()) return text;
  if (rest.length < 3) {
    const said = (already ?? '').toLowerCase();
    return LEFTOVERS.find((l) => !said.includes(l.toLowerCase().replace(/[.?]$/, ''))) ?? LEFTOVERS[3]!;
  }
  return CAP(rest);
}

/**
 * A resposta depois de uma fala de espera: sem segundo cumprimento. Só o cumprimento (primeiro contato)
 * pede a limpeza; nos outros tipos o texto passa como está.
 */
export function afterFiller(text: string, spoken: FillerSpoken | undefined): string {
  if (!spoken || spoken.kind !== 'greeting') return text;
  return stripLeadingGreeting(text, spoken.text);
}

/** O tom da resposta depois da fala de espera: o aceno de cumprimento já saiu na frase, a resposta não repete. */
export function toneAfterFiller<T extends string>(tone: T, spoken: FillerSpoken | undefined): T | 'neutro' {
  return spoken?.kind === 'greeting' && tone === 'saudacao' ? 'neutro' : tone;
}
