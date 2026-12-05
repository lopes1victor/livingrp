// Fala presencial (canal 'presencial'): classifica o "tom" da resposta para a ponte tocar a fala
// ambiente nativa do ped (GENERIC_HI, GENERIC_YES...). Função pura e determinística: a regra
// decide, a IA só escreve o texto (nunca escolhe o tom).
import type { Decision } from '../validate/types.js';

/** Tons do extensão conversa-presencial (`npc.say`). Os ids são ASCII; a ponte mapeia cada um para uma fala nativa. */
export const SPEECH_TONES = ['saudacao', 'concordar', 'recusar', 'agradecer', 'reclamar', 'xingar', 'neutro'] as const;
export type SpeechTone = (typeof SPEECH_TONES)[number];

export const REPLY_CHANNELS = ['sms', 'presencial'] as const;
export type ReplyChannel = (typeof REPLY_CHANNELS)[number];

const GREETING_RE = /^\s*(oi+|ol[aá]|e a[ií]|eae|fala( a[ií])?|opa|bom dia|boa tarde|boa noite|salve|hey|hello)\b/i;
export const THANKS_RE = /\b(valeu|obrigad[oa]|brigad[oa]|agrade[cç]o|muito obrigad[oa]|tmj)\b/i;

/**
 * Tom da resposta. Ordem: pressa recusada e raiva do NPC (relação, ADR 0010) primeiro; depois o
 * resultado da decisão; por fim a conversa fiada pelo texto do jogador.
 */
export function classifyTone(decision: Decision, inboundText: string): SpeechTone {
  if (decision.rush_request === 'refused') return 'reclamar';
  const tone = decision.reply_facts.tone;
  if (tone?.anger === 'furious') return 'xingar';
  if (tone?.anger === 'irritated' || tone?.affection === 'hostile') return 'reclamar';
  if (decision.outcome === 'accept') return 'concordar';
  if (decision.outcome === 'decline') return 'recusar';
  if (decision.outcome === 'reply_only' && decision.primary_intent === 'SMALL_TALK') {
    if (THANKS_RE.test(inboundText)) return 'agradecer';
    if (GREETING_RE.test(inboundText)) return 'saudacao';
  }
  return 'neutro';
}

/**
 * Legenda segura: remove os códigos de formatação do GTA (~r~, ~n~, ~INPUT_PICKUP~, ...) e os sinais < > (tags
 * <font>/<C>) antes de a ponte quebrar a legenda. O texto pode ecoar o jogador (ou o nome dele nos templates).
 * Nunca devolve vazio: sem nada legível, reticências.
 */
export function sanitizeCaption(text: string): string {
  const clean = text
    .replace(/~[A-Za-z0-9_]*~/g, ' ')
    .replace(/[~<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean === '' ? '...' : clean;
}
