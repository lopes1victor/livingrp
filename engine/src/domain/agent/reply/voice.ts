// Voz de quem trabalha protegendo alguém (Task E, LW_GOV_GUARDS_ENABLED): a equipe de segurança do
// governador. Só dados da pessoa (função, missão, conduta, temperamento) e as frases fixas do banco
// quando não há verba para o texto livre. ADR 0013: nada aqui diz à pessoa o que ela "é" fora do
// mundo; o banco é varrido pelo IMM-01 (allTemplateTexts).

export const GUARD_TEMPERAMENTS = ['calmo', 'tenso', 'brincalhao'] as const;
export type GuardTemperament = (typeof GUARD_TEMPERAMENTS)[number];

export function isGuardTemperament(v: unknown): v is GuardTemperament {
  return typeof v === 'string' && (GUARD_TEMPERAMENTS as readonly string[]).includes(v);
}

/** Gravado no reply_target da decisão: o template recomposto na entrega sai igual. */
export interface ReplyVoice {
  role: 'chefe_seguranca' | 'seguranca';
  temperament?: GuardTemperament;
  /** Quem fala com a pessoa é o principal que ela protege (o governador em exercício). */
  principal: boolean;
  /** Como a equipe chama o principal (ex.: 'governador'). */
  principal_label: string;
}

/** Cartão da função no perfil da resposta (dados da pessoa, nunca instrução de sistema). */
export interface DutyCard {
  funcao: string;
  missao: string;
  conduta: string[];
  temperamento?: string;
}

const TEMPERAMENT_PT: Record<GuardTemperament, string> = {
  calmo: 'calmo e profissional, fala pouco e passa segurança',
  tenso: 'tenso, sempre em alerta, desconfia de qualquer movimento',
  brincalhao: 'brincalhão, solta uma piada leve sem tirar o olho do entorno',
};

/** Cartão da função (o rótulo do principal vem da voz gravada na decisão). */
export function dutyCard(voice: ReplyVoice): DutyCard {
  const principalLabel = voice.principal_label;
  const chief = voice.role === 'chefe_seguranca';
  return {
    funcao: chief ? `chefe da segurança pessoal do ${principalLabel}` : `segurança pessoal do ${principalLabel}`,
    missao: `proteger o ${principalLabel}; a segurança dele vem antes de tudo`,
    conduta: [
      `não gosta que o ${principalLabel} ande sozinho e pede que ele fique perto da equipe`,
      'repara em quem chega perto e comenta os riscos do lugar quando faz sentido',
      `cumpre as ordens razoáveis do ${principalLabel}`,
      `não abandona o posto, nem se o ${principalLabel} mandar ir embora`,
      'com estranhos, é educado e firme e não conta nada sobre a agenda nem a rotina do trabalho',
    ],
    ...(voice.temperament ? { temperamento: TEMPERAMENT_PT[voice.temperament] } : {}),
  };
}

/** Conversa (SMALL_TALK) com o principal, pelo temperamento; sem temperamento, a profissional. */
export const GUARD_SMALL_TALK: Record<GuardTemperament, string[]> = {
  calmo: ['Tudo sob controle, {req}. Estou de olho.', 'Pode ficar tranquilo, {req}. A equipe está atenta.'],
  tenso: ['{req}, fica perto de mim, por favor. Não estou gostando desse movimento.', 'Atento aqui, {req}. Não se afaste da equipe.'],
  brincalhao: ['Tranquilo, {req}. Quem quiser chegar perto vai ter que passar por mim primeiro.', 'Tudo certo, {req}. Hoje ninguém estraga o seu dia.'],
};

export const GUARD_FIXED = {
  /** Conversa de quem não é o principal com a equipe em serviço. */
  stranger: 'Estou em serviço, {req}. Mantenha distância, por favor.',
  /** R18: ordem de abandonar o posto. */
  stay_on_post: 'Com todo o respeito, {req}, eu não saio do posto. Minha função é proteger o senhor.',
} as const;

/** Frases do banco (para o IMM-01). */
export function allGuardTexts(): string[] {
  return [...Object.values(GUARD_SMALL_TALK).flat(), ...Object.values(GUARD_FIXED)];
}
