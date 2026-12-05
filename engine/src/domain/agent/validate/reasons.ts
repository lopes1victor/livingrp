// Motivo da decisão em palavras (pt-BR), para a memória do NPC e para o compositor. Códigos (R12,
// not_my_job) são do motor: nunca vão crus para um prompt nem para o que o NPC "lembra". Puro.
import type { PoliticalFacts, ReasonCode, ReplyFacts } from './types.js';

const REASON_WORDS: Record<ReasonCode, string> = {
  R01_UNKNOWN_REQUESTER: 'não conheço quem pediu',
  R02_NO_ACTIVE_CONTRACT: 'não trabalho para quem pediu',
  R03_OFF_SHIFT: 'estou fora do expediente',
  R04_NPC_UNAVAILABLE: 'não estou disponível agora',
  R05_MOVEMENT_TASK_ACTIVE: 'já estou em outra corrida',
  R06_NO_VEHICLE: 'estou sem carro',
  R07_LOCATION_UNRESOLVED: 'não sei que lugar é esse',
  R08_TOO_FAR_OR_LATE: 'é longe ou tarde demais',
  R09_REQUESTER_OFFLINE: 'quem pediu não está por perto',
  R10_CONTACT_UNKNOWN: 'não conheço o contato',
  R11_RATE_LIMITED: 'foram pedidos demais em pouco tempo',
  R12_PERSONA_DECLINE: 'não quis',
  R13_NOT_EMPLOYER: 'quem pediu não é meu patrão',
  R14_JOB_RULES: 'as regras do emprego não deixam',
  R15_NOTIFY_CONTENT: 'o recado não dava para passar',
  R16_UPSET: 'estou com raiva de quem pediu',
  R17_NO_LEGAL_BASIS: 'não há base legal',
  R18_STAY_ON_POST: 'não abandono o posto',
  R19_POLITICAL_OUT_OF_REACH: 'não tenho mandato para isso',
  R20_POLITICAL_REFUSED: 'não vou fazer isso na Assembleia',
};

const DECLINE_WORDS: Record<NonNullable<ReplyFacts['decline_reason']>, string> = {
  busy: 'estou ocupado',
  tired: 'estou cansado',
  off_duty: 'estou de folga',
  unsafe: 'não é seguro',
  not_my_job: 'não é o meu trabalho',
  personal: 'motivo pessoal',
  other: 'não quis',
};

const ACTION_WORDS: Record<PoliticalFacts['action'], string> = {
  obstruct: 'obstruir',
  support: 'apoiar',
  articulate: 'articular',
  delay: 'atrasar a votação de',
  press_statement: 'falar à imprensa sobre',
};

const WHY_WORDS: Record<NonNullable<PoliticalFacts['why']>, string> = {
  opposition: 'sou de fora da base do governo',
  relation: 'a relação com quem pediu está ruim',
  not_governor: 'quem pediu não é o governador',
  no_mandate: 'não tenho mandato para agir na Assembleia',
};

/** Projeto citado em palavras ("o PL 2", "o projeto de saúde", "o projeto"). */
export function billWords(p: Pick<PoliticalFacts, 'bill_number' | 'bill_title' | 'bill_theme'>): string {
  if (p.bill_number !== undefined) return p.bill_title ? `o PL ${p.bill_number} ("${p.bill_title}")` : `o PL ${p.bill_number}`;
  if (p.bill_theme) return `o projeto de ${p.bill_theme}`;
  return 'o projeto';
}

/** O pedido político em palavras ("obstruir o PL 2 ("Alívio no imposto de renda")"). */
export function politicalRequestWords(p: PoliticalFacts): string {
  return p.action === 'press_statement' ? `falar à imprensa${p.bill_number !== undefined || p.bill_theme ? ` sobre ${billWords(p)}` : ''}` : `${ACTION_WORDS[p.action]} ${billWords(p)}`;
}

/** Por que a regra recusou o pedido político, em palavras. */
export function politicalWhyWords(why: PoliticalFacts['why']): string | undefined {
  return why ? WHY_WORDS[why] : undefined;
}

/** O motivo da recusa em palavras: o da persona (decline_reason) ou o da regra. */
export function reasonWords(reasons: readonly ReasonCode[], f: Pick<ReplyFacts, 'decline_reason' | 'political'>): string | undefined {
  if (f.political?.why) return WHY_WORDS[f.political.why];
  const first = reasons[0];
  if (first === 'R12_PERSONA_DECLINE' && f.decline_reason) return DECLINE_WORDS[f.decline_reason];
  return first ? REASON_WORDS[first] : undefined;
}
