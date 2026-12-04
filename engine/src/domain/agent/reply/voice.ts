// Voz de quem trabalha protegendo alguém (Task E, LW_GOV_GUARDS_ENABLED): a equipe de segurança do
// governador. Só dados da pessoa (função, missão, conduta, temperamento) e as frases fixas do banco
// quando não há verba para o texto livre. ADR 0013: nada aqui diz à pessoa o que ela "é" fora do
// mundo; o banco é varrido pelo IMM-01 (allTemplateTexts).

export const GUARD_TEMPERAMENTS = ['calmo', 'tenso', 'brincalhao'] as const;
export type GuardTemperament = (typeof GUARD_TEMPERAMENTS)[number];

export function isGuardTemperament(v: unknown): v is GuardTemperament {
  return typeof v === 'string' && (GUARD_TEMPERAMENTS as readonly string[]).includes(v);
}

type Sex = 'f' | 'm';
/** Concordância: a forma feminina só com o sexo do cadastro 'f' (sem sexo, a masculina genérica). */
const g = (sex: Sex | null | undefined, m: string, f: string): string => (sex === 'f' ? f : m);

/** Gravado no reply_target da decisão: o template recomposto na entrega sai igual. */
export interface ReplyVoice {
  role: 'chefe_seguranca' | 'seguranca';
  temperament?: GuardTemperament;
  /** Quem fala com a pessoa é o principal que ela protege (o governador em exercício). */
  principal: boolean;
  /** Como a equipe chama o principal (ex.: 'governador', 'governadora'), já no gênero dele. */
  principal_label: string;
  /** Sexo do principal no cadastro (concordância: "o senhor"/"a senhora", "dele"/"dela"). */
  principal_sex?: Sex;
}

/** Cartão da função no perfil da resposta (dados da pessoa, nunca instrução de sistema). */
export interface DutyCard {
  funcao: string;
  missao: string;
  conduta: string[];
  temperamento?: string;
}

/** Temperamento no gênero de quem trabalha (sexo do cadastro da pessoa). */
function temperamentPt(t: GuardTemperament, self: Sex | null | undefined): string {
  switch (t) {
    case 'calmo':
      return `${g(self, 'calmo', 'calma')} e profissional, fala pouco e passa segurança`;
    case 'tenso':
      return `${g(self, 'tenso', 'tensa')}, sempre em alerta, desconfia de qualquer movimento`;
    case 'brincalhao':
      return `${g(self, 'brincalhão', 'brincalhona')}, solta uma piada leve sem tirar o olho do entorno`;
  }
}

/** Rótulo do principal no gênero do cadastro (governador → governadora). */
export function principalLabelFor(base: string, sex: Sex | null | undefined): string {
  return sex === 'f' && base.endsWith('or') ? `${base}a` : base;
}

/**
 * Cartão da função (o rótulo e o sexo do principal vêm da voz gravada na decisão; `self` é o sexo
 * de quem trabalha, para o temperamento).
 */
export function dutyCard(voice: ReplyVoice, self?: Sex | null): DutyCard {
  const sx = voice.principal_sex;
  const lbl = voice.principal_label;
  const o = g(sx, 'o', 'a');
  const chief = voice.role === 'chefe_seguranca';
  return {
    funcao: `${chief ? 'chefe da segurança pessoal' : 'segurança pessoal'} ${g(sx, 'do', 'da')} ${lbl}`,
    missao: `proteger ${o} ${lbl}; a segurança ${g(sx, 'dele', 'dela')} vem antes de tudo`,
    conduta: [
      `não gosta que ${o} ${lbl} ande ${g(sx, 'sozinho', 'sozinha')} e pede que ${g(sx, 'ele', 'ela')} fique perto da equipe`,
      'repara em quem chega perto e comenta os riscos do lugar quando faz sentido',
      `cumpre as ordens razoáveis ${g(sx, 'do', 'da')} ${lbl}`,
      `não abandona o posto, nem se ${o} ${lbl} mandar ir embora`,
      'com estranhos, fala com educação e firmeza e não conta nada sobre a agenda nem a rotina do trabalho',
    ],
    ...(voice.temperament ? { temperamento: temperamentPt(voice.temperament, self) } : {}),
  };
}

/**
 * Quem a equipe protege, como objeto da frase do R18: para o próprio principal, "o senhor"/"a
 * senhora"; para qualquer outra pessoa, "o governador"/"a governadora".
 */
export function principalRef(voice: ReplyVoice): string {
  const sx = voice.principal_sex;
  return voice.principal ? g(sx, 'o senhor', 'a senhora') : `${g(sx, 'o', 'a')} ${voice.principal_label}`;
}

/** Conversa (SMALL_TALK) com o principal, pelo temperamento; sem temperamento, a profissional. */
export const GUARD_SMALL_TALK: Record<GuardTemperament, string[]> = {
  calmo: ['Tudo sob controle, {req}. Estou de olho.', 'Pode confiar, {req}. A equipe está atenta.'],
  tenso: ['{req}, fica perto de mim, por favor. Não estou gostando desse movimento.', 'Atento aqui, {req}. Não se afaste da equipe.'],
  brincalhao: ['Tranquilo, {req}. Quem quiser chegar perto vai ter que passar por mim primeiro.', 'Tudo certo, {req}. Hoje ninguém estraga o seu dia.'],
};

export const GUARD_FIXED = {
  /** Conversa de quem não é o principal com a equipe em serviço. */
  stranger: 'Estou em serviço, {req}. Mantenha distância, por favor.',
  /** R18: ordem de abandonar o posto. */
  stay_on_post: 'Com todo o respeito, {req}, eu não saio do posto. Minha função é proteger {principal_ref}.',
} as const;

/** Frases do banco (para o IMM-01). */
export function allGuardTexts(): string[] {
  return [...Object.values(GUARD_SMALL_TALK).flat(), ...Object.values(GUARD_FIXED)];
}
