// Registros da resposta por template (rede de segurança do compositor): 'civil' (o de sempre,
// coloquial) e 'governo' (quem serve o governador falando com ele: tratamento respeitoso, sem gíria
// nem "foi mal"). Também as respostas a pedido político (POLITICAL_REQUEST), nos dois registros.
// Sem concordância de gênero (o template não sabe o sexo de quem fala): nada de "ocupado/ocupada".
// Todo texto daqui entra em allTemplateTexts (IMM-01).
import type { IntentKind, PoliticalAction } from '../intent.js';
import type { PoliticalFacts, ReasonCode } from '../validate/types.js';

export type Vars = Record<string, string | number | undefined>;
export type Template = string | ((v: Vars) => string);
export type Register = 'civil' | 'governo';

/** Aceites no registro do governo (a busca de prontidão e a voz da segurança têm banco próprio). */
export const ACCEPT_GOV: Partial<Record<IntentKind, Template[]>> = {
  PICKUP_PLAYER: ['Certo, {req}. Estou saindo agora para {place}, chego em uns {eta} minutos.'],
  DRIVE_TO: ['Certo, {req}. Seguindo para {place}, uns {eta} minutos.'],
  NOTIFY_CONTACT: ['Pode deixar, {req}, eu aviso {contact}.'],
  CANCEL_TASK: ['Certo, {req}, cancelado.'],
};

export const DECLINE_GOV: Partial<Record<ReasonCode, Template[]>> = {
  R02_NO_ACTIVE_CONTRACT: ['Isso não está ao meu alcance, {req}.'],
  R03_OFF_SHIFT: [(v) => `Meu expediente já terminou${v.shift ? ` às ${v.shift}` : ''}, ${v.req}. Amanhã cedo estou à disposição.`],
  R04_NPC_UNAVAILABLE: [(v) => (v.sleeping ? `Eu estava dormindo, ${v.req}. Assim que puder, retorno.` : `Agora não consigo, ${v.req}. Retorno assim que puder.`)],
  R05_MOVEMENT_TASK_ACTIVE: ['Estou em outro deslocamento agora, {req}. Se quiser mudar, cancele e me peça de novo.'],
  R06_NO_VEHICLE: ['Estou sem carro no momento, {req}, não tenho como ir.'],
  R08_TOO_FAR_OR_LATE: ['Fica longe demais para chegar a tempo, {req}. Não vai ser possível.'],
  R09_REQUESTER_OFFLINE: ['Não estou conseguindo localizar sua posição, {req}. Me avise quando estiver na cidade.'],
  R13_NOT_EMPLOYER: ['Isso não funciona assim, {req}.'],
  R14_JOB_RULES: ['Agradeço, {req}, mas não posso aceitar.'],
  R15_NOTIFY_CONTENT: ['Esse recado eu não posso passar, {req}.'],
  R16_UPSET: ['Depois do que aconteceu, agora não, {req}.'],
};

/** R12 (recusa da própria pessoa) pelo motivo que ela deu, nos dois registros. */
export const PERSONA_DECLINE: Record<Register, Record<string, Template>> = {
  civil: {
    busy: 'Agora não dá, {req}, tô no meio de outra coisa.',
    tired: 'Hoje não dá mais, {req}, preciso descansar.',
    off_duty: 'Tô de folga agora, {req}.',
    unsafe: 'Isso tá perigoso demais, {req}. Prefiro não.',
    not_my_job: 'Isso não é comigo, {req}.',
    personal: 'Agora não posso, {req}, é coisa minha.',
    other: 'Agora não vai dar, {req}. Foi mal.',
  },
  governo: {
    busy: 'Agora não consigo, {req}: estou no meio de outro compromisso.',
    tired: 'Hoje não consigo mais, {req}; preciso descansar.',
    off_duty: 'Estou fora do expediente agora, {req}.',
    unsafe: 'Isso não é seguro agora, {req}. Prefiro não fazer.',
    not_my_job: 'Isso não é da minha alçada, {req}.',
    personal: 'Agora não posso, {req}; é um assunto pessoal.',
    other: 'Agora não vai ser possível, {req}.',
  },
};

export const CLARIFY_GOV: Record<string, Template[]> = {
  pickup_place: ['Onde exatamente, {req}? Me passe o lugar.'],
  destination: ['Para onde exatamente, {req}? Me passe o lugar.'],
  contact: ['Quem eu aviso, {req}? Não achei essa pessoa nos meus contatos.'],
  contact_number: ['Pode me passar o número dessa pessoa, {req}?'],
  time: ['Que horas, {req}?'],
  intent: ['Não entendi, {req}. Pode repetir?', 'Como assim, {req}? Pode explicar melhor?'],
};

export const SMALL_TALK_GOV: Template[] = ['Pois não, {req}. Em que posso ajudar?', 'Às ordens, {req}.'];

/** Frases soltas do registro do governo (mesmas chaves do MISC de templates.ts que mudam). */
export const MISC_GOV = {
  drive_chained: 'Combinado, {req}. Assim que entrar no carro, seguimos para {place}.',
  pickup_chained: 'Combinado, {req}. No horário eu passo para buscar em {place}.',
  confirm_plain: 'Certo, {req}. Combinado.',
  accept_default: 'Certo, {req}.',
  decline_default: 'Agora não vai ser possível, {req}.',
  clarify_default: 'Não entendi, {req}. Pode repetir?',
  rate_limited: 'Um assunto de cada vez, {req}.',
  reply_default: 'Pois não, {req}.',
  tone_furious: 'Diga, {req}.',
  tone_irritated: 'Pois não, {req}.',
  tone_warm: 'Às ordens, {req}. Em que posso ajudar?',
} as const;

/** "o PL 2, Alívio no imposto de renda" / "o projeto de redução de imposto" / "esse projeto". */
export function billRef(p: Pick<PoliticalFacts, 'bill_number' | 'bill_title' | 'bill_theme'>): string {
  if (p.bill_number !== undefined && p.bill_title) return `o PL ${p.bill_number}, "${p.bill_title}",`;
  if (p.bill_number !== undefined) return `o PL ${p.bill_number}`;
  if (p.bill_theme) return `o projeto de ${p.bill_theme}`;
  return 'esse projeto';
}

const VERB: Record<PoliticalAction, string> = {
  obstruct: 'obstruir',
  support: 'aprovar',
  articulate: 'articular',
  delay: 'segurar',
  press_statement: 'defender',
};

/** Aceite (deputado da base; secretário ou vice falando à imprensa). */
const ACCEPTED: Record<Register, Record<PoliticalAction, string>> = {
  civil: {
    obstruct: 'Pode deixar, {req}. Vou trabalhar pra barrar {bill} na Assembleia.',
    support: 'Pode deixar, {req}. Vou defender {bill} na Assembleia.',
    articulate: 'Pode deixar, {req}. Vou conversar com a bancada sobre {bill}.',
    delay: 'Pode deixar, {req}. Vou trabalhar pra segurar {bill} na Assembleia.',
    press_statement: 'Pode deixar, {req}. Falo com a imprensa e defendo o governo.',
  },
  governo: {
    obstruct: 'Pode contar comigo, {req}. Vou trabalhar para obstruir {bill} na Assembleia.',
    support: 'Pode contar comigo, {req}. Vou defender {bill} na Assembleia.',
    articulate: 'Combinado, {req}. Vou articular com a bancada sobre {bill}.',
    delay: 'Combinado, {req}. Vou trabalhar para segurar {bill} na Assembleia.',
    press_statement: 'Combinado, {req}. Falo com a imprensa em nome do governo.',
  },
};

const REFUSED: Record<Register, Record<NonNullable<PoliticalFacts['why']>, string>> = {
  civil: {
    opposition: 'Nisso eu não acompanho o governo, {req}.',
    relation: 'Depois de tudo, não conta comigo nessa, {req}.',
    not_governor: 'Esse tipo de pedido eu não aceito assim, {req}.',
    no_mandate: 'Aí não tenho como ajudar, {req}. Isso é coisa da Assembleia, não é comigo.',
  },
  governo: {
    opposition: 'Com todo o respeito, {req}, nisso eu não acompanho o governo.',
    relation: 'Com todo o respeito, {req}, nessa não dá para contar comigo.',
    not_governor: 'Esse tipo de pedido eu só trato com o governador, {req}.',
    no_mandate: 'Isso foge da minha função, {req}. Quem trata disso na Assembleia são os deputados da base.',
  },
};

/** Texto do template para um pedido político já decidido pela regra. */
export function politicalTemplate(p: PoliticalFacts, register: Register): Template {
  switch (p.answer) {
    case 'accepted':
      return ACCEPTED[register][p.action];
    case 'forwarded':
      // Secretário ou vice: o governo ainda não tem líder na Assembleia; vai à bancada, sem prometer o resultado.
      return (v) =>
        `Entendido, ${v.req}. Quem pode ${VERB[p.action]} ${v.bill} são os deputados: vou levar o assunto à bancada da base. ` +
        'Se preferir, fale direto com um deputado da base.';
    case 'refused':
      return REFUSED[register][p.why ?? 'not_governor'];
    case 'out_of_reach':
      return REFUSED[register].no_mandate;
  }
}

/** Todos os textos deste arquivo (para o IMM-01), preenchidos com valores neutros. */
export function registerTexts(): Template[] {
  const out: Template[] = [];
  for (const t of [ACCEPT_GOV, DECLINE_GOV, CLARIFY_GOV]) for (const l of Object.values(t)) out.push(...(l ?? []));
  for (const r of Object.values(PERSONA_DECLINE)) out.push(...Object.values(r));
  out.push(...SMALL_TALK_GOV, ...Object.values(MISC_GOV));
  for (const r of Object.values(ACCEPTED)) out.push(...Object.values(r));
  for (const r of Object.values(REFUSED)) out.push(...Object.values(r));
  for (const action of Object.keys(VERB) as PoliticalAction[]) out.push(politicalTemplate({ action, answer: 'forwarded', role: 'secretary' }, 'governo'));
  return out;
}
