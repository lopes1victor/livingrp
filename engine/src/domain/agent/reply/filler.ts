// Falas de espera (VOZ-02): uma frase curta (2 a 4 s de fala), na voz do NPC, que sai assim que a
// mensagem do jogador chega, enquanto a IA pensa. Só dados e funções puras: o banco de frases, o
// registro pela relação, a escolha determinística pela semente e a regra de não repetir. Quem
// emite o comando e confere o áudio pronto é o FillerPlanner (src/agent/filler.ts).
//
// Imersão (ADR 0013): a frase é de uma pessoa, nunca fala de sistema, de espera técnica, de
// "processando" nem de qualquer coisa fora do mundo. Sem concordância de gênero de quem fala (o
// texto não sabe o sexo do NPC) nem de quem ouve (só o rótulo do cargo, no gênero do cadastro).
// Todo texto daqui entra em allTemplateTexts (IMM-01) e no lote voice:pregen.
import { createHash } from 'node:crypto';
import type { Tone } from '../social/tone.js';

/** Primeiro contato da conversa (cumprimento) ou turno seguinte (a pessoa pensando). */
export type FillerKind = 'greeting' | 'thinking';
/** Formal (equipe, secretários, deputados), de rua (informal) e frio (relação ruim). */
export type FillerRegister = 'formal' | 'street' | 'cold';

export interface FillerLine {
  /** Estável: é o que a regra de não repetir compara. */
  id: string;
  /** Pode ter {req} (rótulo do cargo), {Req} (maiúscula) e {o} (o/a do cargo); só vale para o governador. */
  text: string;
}

/** Rótulos do cargo que as frases com {req} aceitam (um áudio pré-gerado por rótulo). */
export const FILLER_LABELS = ['governador', 'governadora'] as const;
export type FillerLabel = (typeof FILLER_LABELS)[number];

export const isFillerLabel = (v: unknown): v is FillerLabel => (FILLER_LABELS as readonly string[]).includes(v as string);

const L = (reg: string, kind: string, n: number, text: string): FillerLine => ({ id: `${reg}.${kind}.${n}`, text });

/**
 * O banco. 10 cumprimentos e 10 pensamentos por registro (formal e de rua); o frio tem 6 de cada, curtos
 * (a pessoa não quer papo). Cada lista tem ao menos 5 frases sem {req}, para quem não é o governador.
 */
export const FILLER_BANK: Record<FillerRegister, Record<FillerKind, readonly FillerLine[]>> = {
  formal: {
    greeting: [
      L('formal', 'greeting', 1, '{Req}! Que surpresa agradável.'),
      L('formal', 'greeting', 2, 'Olá, {req}. Como vão as coisas?'),
      L('formal', 'greeting', 3, 'Que bom encontrar {o} {req} por aqui.'),
      L('formal', 'greeting', 4, 'Olá! É sempre um prazer receber você.'),
      L('formal', 'greeting', 5, 'Olá, {req}. É uma honra.'),
      L('formal', 'greeting', 6, 'Olá. Que bom ver você por aqui.'),
      L('formal', 'greeting', 7, 'Com licença. Pois não, em que posso ajudar?'),
      L('formal', 'greeting', 8, 'Olá! Fico contente com a visita.'),
      L('formal', 'greeting', 9, 'Olá. Tudo bem com {o} {req}?'),
      L('formal', 'greeting', 10, 'Bem, olá. Não esperava essa visita.'),
    ],
    thinking: [
      L('formal', 'thinking', 1, 'Um momento, {req}, deixe-me verificar.'),
      L('formal', 'thinking', 2, 'Hum, deixe-me ver isso com calma.'),
      L('formal', 'thinking', 3, 'Entendo. Só um instante, por favor.'),
      L('formal', 'thinking', 4, 'Certo, {req}. Deixe-me pensar um pouco.'),
      L('formal', 'thinking', 5, 'Bem, vejamos o que posso fazer.'),
      L('formal', 'thinking', 6, 'Deixe-me considerar isso um instante.'),
      L('formal', 'thinking', 7, 'Hum. É um ponto importante, {req}.'),
      L('formal', 'thinking', 8, 'Compreendo. Um momento, por favor.'),
      L('formal', 'thinking', 9, 'Pois bem. Vou verificar aqui.'),
      L('formal', 'thinking', 10, 'Um instante, {req}, só vou conferir uma coisa.'),
    ],
  },
  street: {
    greeting: [
      L('street', 'greeting', 1, 'Fala, {req}! Tudo bem por aí?'),
      L('street', 'greeting', 2, 'E aí! Beleza? Tudo certo por aí?'),
      L('street', 'greeting', 3, 'Opa! Olha só quem apareceu por aqui.'),
      L('street', 'greeting', 4, 'Oi! Tudo bem por aí? Como tá a vida?'),
      L('street', 'greeting', 5, 'Fala, {req}! Que surpresa.'),
      L('street', 'greeting', 6, 'Opa, {req}! Tudo certo?'),
      L('street', 'greeting', 7, 'Oi, tudo bem? Pode falar, tô ouvindo.'),
      L('street', 'greeting', 8, 'E aí, beleza? Tava aqui na minha.'),
      L('street', 'greeting', 9, 'Olá! Não esperava te ver por aqui.'),
      L('street', 'greeting', 10, 'Ei, {req}! Que bom te ver.'),
    ],
    thinking: [
      L('street', 'thinking', 1, 'Hum, deixa eu ver... como é que é isso.'),
      L('street', 'thinking', 2, 'Olha, {req}... deixa eu pensar.'),
      L('street', 'thinking', 3, 'Ah, é... peraí um instantinho, já vejo.'),
      L('street', 'thinking', 4, 'Então, deixa eu ver como é que é.'),
      L('street', 'thinking', 5, 'Hum, boa pergunta. Peraí que eu penso.'),
      L('street', 'thinking', 6, 'Espera aí, {req}, deixa eu lembrar.'),
      L('street', 'thinking', 7, 'Pera aí um pouquinho que eu já te falo.'),
      L('street', 'thinking', 8, 'Olha... deixa eu pensar um pouco.'),
      L('street', 'thinking', 9, 'Ah, tá. Deixa eu ver isso aqui.'),
      L('street', 'thinking', 10, 'É... me dá só um segundinho, {req}.'),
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
      L('cold', 'thinking', 3, 'Hum. Isso de novo?'),
      L('cold', 'thinking', 4, 'Fala devagar que eu penso.'),
      L('cold', 'thinking', 5, 'Certo. Vá direto ao ponto.'),
      L('cold', 'thinking', 6, 'Não tenho o dia todo. Já vejo.'),
    ],
  },
};

const CAP = (s: string) => (s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : s);

/** O texto falado da frase para o rótulo do cargo; null se a frase pede o rótulo e ele não é do governador. */
export function fillerText(line: FillerLine, label?: string | undefined): string | null {
  if (!/\{(req|Req|o)\}/.test(line.text)) return line.text;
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
 * Registro pela relação: frio quando a pessoa está mal com quem fala (afeto, confiança, raiva ou
 * mágoa); formal para quem serve o governador ou tem cargo público (equipe, secretário, vice,
 * deputado, prefeito); senão, de rua. O frio vence o formal: o secretário zangado não é caloroso.
 */
export function fillerRegisterFor(input: { tone?: Tone | undefined; served?: boolean | undefined; civicRole?: string | undefined }): FillerRegister {
  const t = input.tone;
  if (t && (t.affection === 'hostile' || t.affection === 'cold' || t.trust === 'distrust' || t.anger !== 'calm' || t.grudge !== 'none')) return 'cold';
  if (input.served) return 'formal';
  if (input.civicRole && input.civicRole !== 'civil') return 'formal';
  return 'street';
}

export interface FillerPick {
  line: FillerLine;
  kind: FillerKind;
  register: FillerRegister;
  text: string;
}

/**
 * As frases candidatas, na ordem de preferência: as do registro e do tipo, sem a que o NPC disse por
 * último e sem as que pedem o rótulo do governador quando quem fala é outro. A ordem é um embaralhamento
 * determinístico pela semente (hash da semente com o id da frase): mesma semente, mesma ordem.
 */
export function rankFillers(input: {
  register: FillerRegister;
  kind: FillerKind;
  label?: string | undefined;
  lastId?: string | undefined;
  seed: string;
}): FillerPick[] {
  const picks: FillerPick[] = [];
  for (const line of FILLER_BANK[input.register][input.kind]) {
    if (line.id === input.lastId) continue;
    const text = fillerText(line, input.label);
    if (text !== null) picks.push({ line, kind: input.kind, register: input.register, text });
  }
  const key = (p: FillerPick) => createHash('sha256').update(`${input.seed}|${p.line.id}`).digest('hex');
  return picks.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}
