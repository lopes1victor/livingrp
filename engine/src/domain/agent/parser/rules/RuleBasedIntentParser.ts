// RuleBasedIntentParser (ADR 0004 §5.1): parser padrão, determinístico e sem rede.
// Nunca propõe DECLINE (recusar é papel do Validator) e nunca produz coordenadas.
import { ParsedTurn, type ContactMention, type Intent, type PlaceMention, type PoliticalAction, type Trigger, type Urgency } from '../../intent.js';
import { extractWageOffer } from '../../validate/wage.js';
import type { IntentParser, ParseInput } from '../IntentParser.js';
import { capitalizedWords, normalizeText, splitClauses, stripAccents, type Clause } from './normalize.js';
import { normalizeActs, type SocialAct } from '../../social/acts.js';
import { classifySocial } from '../../social/lexicon.js';

/**
 * Atos sociais pelo léxico e pelos padrões fixos (ADR 0010 §5.2), com a IA desligada. Só entra
 * no ParsedTurn quando há algum (a forma do turno sem atos não muda).
 */
function socialActs(text: string, gov: boolean): { social_acts?: SocialAct[] } {
  const acts = normalizeActs(classifySocial(text, { gov })).map(({ act, intensity, object }) => ({ act, intensity, ...(object ? { object } : {}) }));
  return acts.length > 0 ? { social_acts: acts } : {};
}

export interface RuleParserOptions {
  /** LW_NOTIFY_ETA_MIN: minutos de ETA para "avisa que estou chegando". Padrão 5. */
  notifyEtaMinutes?: number;
  /** Governo ligado (LW_GOV_ENABLED): padrões v2 de pedido de voto. Padrão: desligado. */
  gov?: boolean;
}

type Relation = Extract<ContactMention, { kind: 'relation_of_requester' }>['relation'];

const RELATIONS: Record<string, Relation> = {
  esposa: 'spouse',
  mulher: 'spouse',
  marido: 'spouse',
  namorada: 'partner',
  namorado: 'partner',
  mae: 'mother',
  pai: 'father',
  chefe: 'boss',
  patrao: 'boss',
  filha: 'child',
  filho: 'child',
  amiga: 'friend',
  amigo: 'friend',
};

const NOTIFY_VERB = String.raw`(?:avisa|avise|avisar|fala|fale|diz|diga|manda (?:uma )?mensagem|manda um recado)`;
const NOTIFY_RELATION_RE = new RegExp(
  String.raw`\b${NOTIFY_VERB}\s+(?:(?:para|a|o|com)\s+)?(?:(?:minha|meu|a|o)\s+){0,2}(${Object.keys(RELATIONS).join('|')})\b(?:\s+que)?\s*(.*)$`,
);
const NOTIFY_NUMBER_RE = new RegExp(
  String.raw`\b${NOTIFY_VERB}\s+(?:(?:para|a|o)\s+)?(?:o\s+)?(?:numero\s+)?(\+?\d[\d\- ]{1,17}\d)\b(?:\s+que)?\s*(.*)$`,
);
const NOTIFY_NAME_RE = new RegExp(
  String.raw`\b${NOTIFY_VERB}\s+(?:(?:para|a|o|com)\s+)?(?:(?:a|o|dona|seu)\s+)?([a-z]{2,20})\b(?:\s+que)?\s*(.*)$`,
);
const NAME_STOPWORDS = new Set([
  'que', 'ele', 'ela', 'eles', 'elas', 'minha', 'meu', 'todo', 'todos', 'geral', 'pessoal', 'aqui', 'la',
  'isso', 'serio', 'ai', 'mensagem', 'para', 'com', 'voce', 'mim', 'nada', 'oi', 'ola',
]);

const CANCEL_RE = /\b(?:cancela|cancele|cancelar|cancelou|deixa para la|nao precisa mais|(?<!nao )esquece)\b/;
// Parada imediata com o passageiro a bordo (bug 18): vira CANCEL_TASK da corrida atual; o carro para
// com segurança e o NPC espera o passageiro descer. Só frases de parada explícitas ("para aqui").
const STOP_RE = /\b(?:pode parar|(?:para|pare|parar) (?:aqui|ai|ali|ja|agora|o carro)|encosta(?:r)?|encoste|chega de andar)\b/;
// Frases que parecem parada mas não são ("não precisa parar", "pode parar no posto antes?", "pare de me
// mandar mensagem"): negação ANCORADA no verbo ("não para", "não precisa parar"; "para aqui, não aguento mais"
// continua sendo parada), "parar de" e "parar em/no/na <lugar>" nunca cancelam a corrida.
const NOT_STOP_RE = /\bnao (?:(?:precisa|preciso|quero|vou|pode|tem que|e preciso) )?(?:que )?(?:pare|parar|para|encosta|encostar|encoste)\b|\b(?:pare|parar|para) (?:de|no|na|nos|nas|em|antes|depois|pra|para|ate|um|uma)\b|\bpode parar (?:no|na|nos|nas|em|antes|depois|de|pra|para|ate|um|uma)\b/;
const isStop = (c: string): boolean => !NOT_STOP_RE.test(c) && STOP_RE.test(c);
const QUIT_EMPLOYER_RE =
  /\b(?:(?:voce )?esta demitido|voce foi demitido|vou te demitir|te demito|nao preciso mais (?:de voce|dos seus servicos))\b/;
// "quer trabalhar de motorista pra mim", "trabalhar pra mim", "quer ser meu motorista". Só
// "motorista" solto não é proposta (vira pergunta).
const ACCEPT_JOB_RE =
  /\b(?:(?:quer|aceita|topa) trabalhar (?:para|comigo)|trabalhar (?:(?:de|como) (?:meu )?motorista )?(?:para mim|comigo)|te contrato|vaga de motorista|(?:quer |aceita |topa )?(?:ser|seja|virar|vira) (?:o )?meu motorista)\b/;
/**
 * Contraproposta de salário durante a negociação ("eu vou te pagar 200", "te pago 200", "pago
 * 200 por dia"): verbo de pagamento seguido de valor. Vira ACCEPT_JOB e o Validator extrai o
 * valor do texto cru pela regra (extractWageOffer), como em qualquer proposta de emprego.
 */
const PAY_OFFER_RE =
  /\b(?:(?:te|lhe) )?(?:pago|pagar|pagaria|pagamos|pagarei|ofereco|ofereceria|faz|faco|fecha(?: em| por)?|que tal)(?: (?:a |para )?voce)? (?:(?:r|us)?\$ ?)?\d+(?![\d.,]*\s?(?:%|km\b|min\b|minutos?\b|h\b|horas?\b|x\b|vezes\b|dias?\b|semanas?\b|mes(?:es)?\b|anos?\b|favor(?:es)?\b|que\b|da (?:noite|manha|tarde|madrugada)\b|e meia\b|corridas?\b|viagens?\b))/;
/** Confirmação curta no começo da frase seguida de outro pedido: "sim, vem me buscar". */
const CONFIRM_LEAD_RE =
  /^(sim|fechado|esta fechado|combinado|pode ser|aceito|topo|negocio fechado|ok|okay|feito|claro|pode fechar|fechou)(?: (?:chefe|carlos|entao))*,? (.+)$/;
const PICKUP_RES = [
  /\b(?:vem|venha|vir|passa|pode vir|passar)\b.*?\b(?:buscar|pegar|busca|pega)\b/,
  /\bme (?:busca|pega|buscar|pegar|buscam)\b/,
  /\bpreciso de (?:uma )?carona\b/,
];
const DRIVE_RE = /\b(?:vamos|vambora|me leva|leva|me levar|segue|toca|bora|partiu|volta|voltar)\b.*?\b(?:para|ate)\s+(.+)$/;
const STATUS_LOCATION_RE = /\b(?:onde (?:voce )?esta|(?:voce )?esta onde|cade)\b/;
const STATUS_ETA_RE = /\b(?:vai demorar|quanto tempo|ja chegou|falta muito)\b/;
const STATUS_ETA_QUESTION_RE = /\bchegando\b/;
const NEGOTIATE_RE = /\b(?:quanto (?:voce )?cobra|hora extra|aumento|desconto)\b/;
const CONFIRM_YES_RE =
  /^(?:sim|fechado|esta fechado|combinado|pode ser|aceito|topo|negocio fechado|ok|okay|feito|beleza|claro|pode fechar|fechou)(?: (?:chefe|carlos|entao|sim|fechado))*$/;
/** "sim, obrigado", "fechado, valeu" (alinhado ao LLM). "beleza, valeu" segue como agradecimento. */
const CONFIRM_YES_THANKS_RE =
  /^(?:sim|fechado|combinado|pode ser|aceito|topo|ok|claro|fechou)(?: (?:chefe|carlos))? (?:obrigado|obrigada|valeu)(?: (?:chefe|carlos))?$/;
const CONFIRM_NO_RE =
  /^(?:nao|nao quero|nao topo|negativo|nem pensar|deixa quieto|nao obrigado|nao rola)(?: (?:chefe|carlos))*(?: (?:esta|ficou|e) (?:muito )?caro(?: demais)?)?$/;
const SMALL_TALK:ReadonlyArray<readonly [RegExp, Extract<Intent, { kind: 'SMALL_TALK' }>['topic']]> = [
  [/\b(?:valeu|obrigad[oa]|agradeco)\b/, 'thanks'],
  [/\b(?:parabens|mandou bem|otimo trabalho)\b/, 'compliment'],
  [/\b(?:que demora|demorou demais|pessimo)\b/, 'complaint'],
  [/\b(?:oi|ola|opa|bom dia|boa tarde|boa noite|e ai)\b|^fala\b|^ai(?:,|$| tudo| beleza)/, 'greeting'],
  [/\b(?:tudo bem|tudo certo|beleza|como vai)\b/, 'smalltalk'],
];

/**
 * Pedido político (governo ligado): um verbo de ação política e uma âncora do mundo político NA MESMA
 * ORAÇÃO. Verbo forte (obstruir, engavetar, aprovar, articular) vale com qualquer âncora (projeto, PL,
 * lei, votação, Assembleia, bancada, imprensa); verbo fraco (segurar, travar, impedir, barrar, apoiar,
 * negociar) só com o projeto ou a votação como OBJETO do verbo, logo depois dele ("segura o PL 2",
 * "trava a votação", "impedir que o projeto passe"): "segura o carro na porta da Assembleia", "não deixa
 * ninguém impedir a passagem" e "segura aí que eu tô indo pra votação do projeto" são pedidos ao
 * motorista. Ordem da lista = prioridade.
 */
const POLITICAL_ANCHOR_RE = /\b(?:projetos?|pls?|lei|leis|votacao|pauta|assembleia|bancada|deputad[oa]s?|plenario|imprensa|jornalistas?|entrevista)\b/;
const BILL_MENTION_RE = /\b(?:projetos?|pls?|lei|leis|votacao|pauta|plenario)\b/;
const PLURAL_BILLS_RE = /\b(?:projetos|pls|leis)\b/;
const POLITICAL_ACTION_RES: ReadonlyArray<readonly [RegExp, PoliticalAction, 'strong' | 'weak']> = [
  [/\bobstru\w*/, 'obstruct', 'strong'],
  [/\b(?:barr(?:a|e|ar|em)|derrub(?:a|e|ar|em)|trav(?:a|e|ar|em)|impe(?:ca|dir|de)|parar com)\b/, 'obstruct', 'weak'],
  [/\b(?:engavet\w*|pedir vista|pede vista|peca vista)\b/, 'delay', 'strong'],
  [/\b(?:atras(?:a|e|ar)|adi(?:a|e|ar)|segur(?:a|e|ar)|empurr(?:a|e|ar))\b/, 'delay', 'weak'],
  [/\b(?:(?:fala|fale|falar|declar\w*|da|de|dar) (?:uma )?(?:entrevista|declaracao|nota)|(?:fala|fale|falar|declara|declare) (?:com |para |a )?(?:a )?imprensa|nota (?:a|para a) imprensa)\b/, 'press_statement', 'strong'],
  [/\b(?:aprov(?:a|e|ar)|ajud(?:a|e|ar) a aprovar)\b/, 'support', 'strong'],
  [/\b(?:apoi(?:a|e|ar)|defend(?:a|e|er))\b/, 'support', 'weak'],
  [/\b(?:articul\w*|convers(?:a|e|ar) com (?:a bancada|os deputados))\b/, 'articulate', 'strong'],
  [/\b(?:negoci(?:a|e|ar)|costur(?:a|e|ar))\b/, 'articulate', 'weak'],
];
/** Palavras que podem ficar entre o verbo fraco e o projeto ("segura ESSE projeto", "impedir QUE O projeto"). */
const WEAK_OBJECT_FILLER = new Set([
  'o', 'a', 'os', 'as', 'esse', 'essa', 'esses', 'essas', 'este', 'esta', 'estes', 'estas', 'aquele', 'aquela',
  'aqueles', 'aquelas', 'que', 'com', 'de', 'do', 'da', 'dos', 'das', 'um', 'uma', 'todo', 'toda', 'todos', 'todas',
  'nosso', 'nossa', 'meu', 'minha', 'novo', 'nova', 'tal', 'aprovacao',
]);
/** Até quantas palavras depois do verbo fraco o projeto pode aparecer. */
const WEAK_OBJECT_WINDOW = 4;

/** O verbo fraco tem o projeto (ou a votação) como objeto: só artigos e afins entre os dois. */
function weakVerbOnBill(text: string, re: RegExp): boolean {
  for (const m of text.matchAll(new RegExp(re.source, 'g'))) {
    const after = text.slice(m.index + m[0].length).trim().split(/\s+/).slice(0, WEAK_OBJECT_WINDOW);
    for (const w of after) {
      if (BILL_MENTION_RE.test(w)) return true;
      if (!WEAK_OBJECT_FILLER.has(w)) break;
    }
  }
  return false;
}

const BILL_NUMBER_RE = /\b(?:pl|projeto(?: de lei)?)\s*(?:n[o]?\.?\s*)?(\d{1,4})\b/;
const BILL_THEME_RE = /\bprojetos? (?:de lei )?(?:d[aeo]s? |de )([a-z ]{3,60})/;
const THEME_STOP_RE = /\s(?:que|para|porque|pois|e|na|no|ate|agora|hoje|ja|por favor)\b|,/;

/**
 * Pedido político na mensagem inteira (normalizada); null se não houver. `original` devolve os
 * acentos ao tema ("reducao" → "redução"), palavra a palavra.
 */
export function politicalRequest(full: string, common: { urgency: Urgency; evidence: string }, original = ''): Intent | null {
  if (!POLITICAL_ANCHOR_RE.test(full)) return null;
  let found: { rank: number; action: PoliticalAction; clause: string } | null = null;
  for (const { text } of splitClauses(full)) {
    if (!POLITICAL_ANCHOR_RE.test(text)) continue;
    const bill = BILL_MENTION_RE.test(text);
    const rank = POLITICAL_ACTION_RES.findIndex(([re, , force]) => re.test(text) && (force === 'strong' || (bill && weakVerbOnBill(text, re))));
    if (rank >= 0 && (!found || rank < found.rank)) found = { rank, action: POLITICAL_ACTION_RES[rank]![1], clause: text };
  }
  if (!found) return null;
  const n = BILL_NUMBER_RE.exec(found.clause)?.[1] ?? BILL_NUMBER_RE.exec(full)?.[1];
  let theme: string | undefined;
  const t = n ? undefined : (BILL_THEME_RE.exec(found.clause) ?? BILL_THEME_RE.exec(full))?.[1];
  if (t) {
    const stop = THEME_STOP_RE.exec(t);
    const accented = new Map(original.toLowerCase().split(/[^\p{L}]+/u).map((w) => [stripAccents(w), w] as const));
    theme =
      (stop ? t.slice(0, stop.index) : t)
        .trim()
        .split(' ')
        .map((w) => accented.get(w) ?? w)
        .join(' ')
        .slice(0, 80) || undefined;
  }
  const plural = !n && PLURAL_BILLS_RE.test(found.clause);
  const bill = n && Number(n) >= 1 ? { number: Number(n) } : theme ? { theme, ...(plural ? { plural: true } : {}) } : undefined;
  return { kind: 'POLITICAL_REQUEST', action: found.action, ...(bill ? { bill } : {}), when: { type: 'now' }, ...common };
}

/** Palavras que encerram um texto de lugar ("na prefeitura agora", "no bar as 22h"). */
const PLACE_STOP_RE =
  /,|\s(?:as \d|daqui|agora|urgente|por favor|rapido|logo|ja|que|quando|porque|pois|para|e|sem pressa|assim que)\b/;
const PLACE_PREP_RE = /\b(?:na|no|em|ao|a|pela|pelo|nas|nos)\s+(.{2,80})$/;

interface Built {
  intent: Intent;
  /** Algum slot obrigatório veio de padrão default (ex.: lugar implícito). */
  defaulted: boolean;
}

export class RuleBasedIntentParser implements IntentParser {
  readonly name = 'rules' as const;
  private readonly notifyEtaMinutes: number;
  private readonly gov: boolean;

  constructor(opts: RuleParserOptions = {}) {
    this.notifyEtaMinutes = opts.notifyEtaMinutes ?? 5;
    this.gov = opts.gov === true;
  }

  async parse(input: ParseInput): Promise<ParsedTurn> {
    return this.parseText(input.context.message.text, {
      now: input.context.now_virtual,
      npcName: input.context.npc.display_name,
      jobOfferLive: input.context.pending_offer?.kind === 'job_wage',
    });
  }

  /** Versão síncrona, usada também pelo fallback e pelos testes de corpus. */
  parseText(text: string, opts: { now: string; npcName?: string; jobOfferLive?: boolean }): ParsedTurn {
    const original = text.slice(0, 500);
    const normalized = normalizeText(original);
    const names = capitalizedWords(original);
    for (const w of normalizeText(opts.npcName ?? '').split(' ')) names.delete(w);
    const urgency = detectUrgency(normalized);

    const built: Built[] = [];
    // Pedido político (governo ligado): lido na mensagem inteira (o verbo e o projeto costumam
    // cair em orações diferentes: "obstrua e negocie ... para parar com os projetos de X").
    const political = this.gov ? politicalRequest(normalized, { urgency, evidence: clip(normalized) }, original) : null;
    if (political) built.push({ intent: political, defaulted: false });
    for (const clause of splitClauses(normalized)) {
      if (built.length >= 3) break;
      const b = this.parseClause(clause, { built, names, now: opts.now, urgency, full: normalized, jobOfferLive: opts.jobOfferLive === true });
      if (!b) continue;
      // "sim, vem me buscar": confirmação curta + outro pedido na mesma frase. Viram duas
      // intenções (CONFIRM_OFFER e o pedido), e o Validator decide o que vale com a oferta viva.
      const lead = CONFIRM_LEAD_RE.exec(clause.text);
      if (lead?.[2] && b.intent.kind !== 'CONFIRM_OFFER' && b.intent.kind !== 'SMALL_TALK') {
        const restText = lead[2].replace(/^[,\s]+/, '').trim();
        const rest = this.parseClause({ ...clause, text: restText }, { built, names, now: opts.now, urgency, full: normalized, jobOfferLive: opts.jobOfferLive === true });
        if (rest && rest.intent.kind !== 'CONFIRM_OFFER' && rest.intent.kind !== 'SMALL_TALK') {
          built.push({
            intent: { kind: 'CONFIRM_OFFER', answer: 'yes', when: { type: 'now' }, urgency, evidence: clip(lead[1]!) },
            defaulted: false,
          });
          if (built.length >= 3) break;
          built.push(rest);
          continue;
        }
      }
      // "vem me buscar na prefeitura e me leva pra casa" → PICKUP.then_to
      const last = built.at(-1);
      if (
        b.intent.kind === 'DRIVE_TO' &&
        b.intent.when.type === 'now' &&
        last?.intent.kind === 'PICKUP_PLAYER' &&
        last.intent.then_to === undefined
      ) {
        last.intent.then_to = b.intent.destination;
        continue;
      }
      built.push(b);
    }

    if (built.length === 0) {
      return ParsedTurn.parse({
        intents: [{ kind: 'ASK_CLARIFICATION', missing: ['intent'], urgency, when: { type: 'now' }, evidence: clip(normalized) }],
        parser: 'rules',
        confidence: 0.3,
        ...socialActs(original, this.gov),
      });
    }
    const confidence = built.some((b) => b.defaulted) ? 0.6 : 0.9;
    return ParsedTurn.parse({ intents: built.map((b) => b.intent), parser: 'rules', confidence, ...socialActs(original, this.gov) });
  }

  private parseClause(
    clause: Clause,
    ctx: { built: Built[]; names: Set<string>; now: string; urgency: Urgency; full: string; jobOfferLive: boolean },
  ): Built | null {
    const c = clause.text;
    const evidence = clip(c);
    const common = { urgency: ctx.urgency, evidence };
    const when = timeTrigger(c, ctx.now) ?? { type: 'now' as const };

    if (CANCEL_RE.test(c)) {
      return { intent: { kind: 'CANCEL_TASK', scope: 'chain', when: { type: 'now' }, ...common }, defaulted: false };
    }
    if (QUIT_EMPLOYER_RE.test(c)) {
      return { intent: { kind: 'QUIT_JOB', initiated_by: 'employer', when: { type: 'now' }, ...common }, defaulted: false };
    }
    if (ACCEPT_JOB_RE.test(c)) return acceptJob(ctx.full, common);

    const notify = this.matchNotify(c, ctx.names);
    if (notify) {
      return {
        intent: {
          kind: 'NOTIFY_CONTACT',
          contact: notify.contact,
          gist: notify.gist,
          when: this.notifyTrigger(c, ctx.built) ?? when,
          ...common,
        },
        defaulted: false,
      };
    }

    for (const re of PICKUP_RES) {
      const m = re.exec(c);
      if (!m) continue;
      const tail = c.slice(m.index + m[0].length);
      const place = extractPickupPlace(tail) ?? extractPickupPlace(c);
      return {
        intent: {
          kind: 'PICKUP_PLAYER',
          pickup: place ?? { kind: 'requester_position' },
          when,
          ...common,
        },
        defaulted: place === null,
      };
    }

    const drive = DRIVE_RE.exec(c);
    if (drive) {
      const text = cleanPlaceText(drive[1] ?? '');
      if (text) {
        return { intent: { kind: 'DRIVE_TO', destination: mapPlace(text), when, ...common }, defaulted: false };
      }
    }
    if (isStop(c)) {
      return { intent: { kind: 'CANCEL_TASK', scope: 'current', when: { type: 'now' }, ...common }, defaulted: false };
    }

    if (STATUS_LOCATION_RE.test(c)) {
      return { intent: { kind: 'STATUS_QUERY', about: 'location', when: { type: 'now' }, ...common }, defaulted: false };
    }
    if (STATUS_ETA_RE.test(c) || (clause.question && STATUS_ETA_QUESTION_RE.test(c))) {
      return { intent: { kind: 'STATUS_QUERY', about: 'eta', when: { type: 'now' }, ...common }, defaulted: false };
    }

    const neg = NEGOTIATE_RE.exec(c);
    if (neg) {
      const topic = /\baumento\b/.test(c) ? 'salary' : 'overtime_fee';
      const amount = parseMoneyCents(c);
      return {
        intent: {
          kind: 'NEGOTIATE',
          topic,
          when: { type: 'now' },
          ...(amount !== undefined && amount <= 10_000_000 ? { proposed_amount_cents: amount } : {}),
          ...common,
        },
        defaulted: false,
      };
    }

    // Contraproposta de salário ("te pago 200", "faz 180"): SÓ com oferta de emprego viva, e só
    // quando a oração não é outro pedido (busca, aviso, deslocamento… já saíram acima) e traz um
    // salário que a regra reconhece (contagens, horários e "por corrida" não contam).
    if (
      ctx.jobOfferLive &&
      PAY_OFFER_RE.test(c) &&
      !ctx.built.some((b) => b.intent.kind === 'ACCEPT_JOB') &&
      extractWageOffer(c).status === 'ok'
    ) {
      return acceptJob(c, common);
    }

    // Resposta curta a uma oferta pendente ("fechado", "não"). Só a cláusula inteira conta.
    const bare = c.replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim();
    const yes = CONFIRM_YES_RE.test(bare) || CONFIRM_YES_THANKS_RE.test(bare);
    if (yes || CONFIRM_NO_RE.test(bare)) {
      const answer = yes ? 'yes' : 'no';
      return { intent: { kind: 'CONFIRM_OFFER', answer, when: { type: 'now' }, ...common }, defaulted: false };
    }

    for (const [re, topic] of SMALL_TALK) {
      if (re.test(c)) {
        return { intent: { kind: 'SMALL_TALK', topic, when: { type: 'now' }, ...common }, defaulted: false };
      }
    }
    return null;
  }

  private matchNotify(c: string, names: Set<string>): { contact: ContactMention; gist: string } | null {
    const rel = NOTIFY_RELATION_RE.exec(c);
    if (rel) {
      const relation = RELATIONS[rel[1] ?? ''];
      if (relation) return { contact: { kind: 'relation_of_requester', relation }, gist: toThirdPerson(rel[2] ?? '') };
    }
    const num = NOTIFY_NUMBER_RE.exec(c);
    if (num?.[1] && /^[0-9+\-\s]{3,20}$/.test(num[1])) {
      return { contact: { kind: 'phone_number', number: num[1] }, gist: toThirdPerson(num[2] ?? '') };
    }
    const named = NOTIFY_NAME_RE.exec(c);
    if (named?.[1] && names.has(named[1]) && !NAME_STOPWORDS.has(named[1]) && !(named[1] in RELATIONS)) {
      return { contact: { kind: 'named', text: named[1] }, gist: toThirdPerson(named[2] ?? '') };
    }
    return null;
  }

  /** Gatilhos de aviso encadeado; exigem um deslocamento anterior no mesmo turno. */
  private notifyTrigger(c: string, built: Built[]): Trigger | null {
    let ref = -1;
    built.forEach((b, i) => {
      if (b.intent.kind === 'PICKUP_PLAYER' || b.intent.kind === 'DRIVE_TO') ref = i;
    });
    if (ref < 0) return null;
    if (/\bquando (?:voce |a gente |nos )?(?:sair|partir|sairmos)\b/.test(c)) {
      return { type: 'on_intent_state', ref, state: 'en_route' };
    }
    if (/\bquando (?:voce |a gente |nos |eu )?(?:chegar|chegarmos)\b/.test(c)) {
      return { type: 'on_intent_state', ref, state: 'arrived' };
    }
    if (/\bchegando\b/.test(c)) return { type: 'eta_below', ref, minutes: this.notifyEtaMinutes };
    return null;
  }
}

/** ACCEPT_JOB com o salário por regra (unidade convertida para dia; ambíguo = sem valor). */
function acceptJob(text: string, common: { urgency: Urgency; evidence: string }): Built {
  // Mesmo com valor é só proposta: o Validator sempre devolve para confirmação do jogador.
  const offer = extractWageOffer(text);
  const wage = offer.status === 'ok' && offer.cents_per_day <= 10_000_000 ? offer.cents_per_day : undefined;
  return {
    intent: {
      kind: 'ACCEPT_JOB',
      role: 'driver',
      when: { type: 'now' },
      ...(wage !== undefined ? { offered_wage_cents_per_day: wage } : {}),
      ...common,
    },
    defaulted: false,
  };
}

function clip(text: string): string {
  return text.slice(0, 200);
}

function detectUrgency(c: string): Urgency {
  if (/\b(?:socorro|emergencia)\b/.test(c)) return 'emergency';
  if (/\b(?:sem pressa|quando puder)\b/.test(c)) return 'low';
  // "Apressar": pressa explicita pelo texto cru (o Validator decide o custo e o teto diario).
  if (/\b(?:urgente|urgencia|rapido|correndo|depressa|anda logo|vai logo|bem logo|com pressa|corre|acelera|ligeiro)\b/.test(c)) return 'high';
  return 'normal';
}

/** "as 22h", "as 7:30", "daqui a 20 min", "daqui a 2 horas". Horário virtual em UTC. */
export function timeTrigger(c: string, nowIso: string): Trigger | null {
  const at = /\bas (\d{1,2})(?:\s?h(?:oras?)?(\d{2})?|:(\d{2}))(?!\d)/.exec(c);
  if (at) {
    const hour = Number(at[1]);
    const minute = Number(at[2] ?? at[3] ?? 0);
    if (hour <= 23 && minute <= 59) {
      const now = new Date(nowIso);
      const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute));
      if (target.getTime() <= now.getTime()) target.setUTCDate(target.getUTCDate() + 1);
      return { type: 'at_virtual_time', at: target.toISOString() };
    }
  }
  if (/\bdaqui a meia hora\b/.test(c)) return { type: 'after_minutes', minutes: 30 };
  if (/\bdaqui a uma hora\b/.test(c)) return { type: 'after_minutes', minutes: 60 };
  const rel = /\bdaqui a (\d{1,4}) ?(min(?:uto)?s?|h(?:ora)?s?)\b/.exec(c);
  if (rel) {
    const n = Number(rel[1]) * (rel[2]?.startsWith('h') ? 60 : 1);
    if (n >= 1 && n <= 24 * 60) return { type: 'after_minutes', minutes: n };
  }
  return null;
}

function cleanPlaceText(raw: string): string | null {
  let t = raw;
  const stop = PLACE_STOP_RE.exec(t);
  if (stop) t = t.slice(0, stop.index);
  t = t
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:o|a|os|as)\s+/, '')
    .trim();
  if (t.length < 2) return null;
  return t.slice(0, 40).trim();
}

const TIME_EXPR_RE = /\bdaqui a (?:\d+ ?\w+|meia hora|uma hora)|\bas \d{1,2}(?:\s?h(?:oras?)?\d{0,2}|:\d{2})?/g;

function extractPickupPlace(raw: string): PlaceMention | null {
  // Tira expressões de horário antes ("daqui a 20 min no trabalho" → "no trabalho").
  const segment = raw.replace(TIME_EXPR_RE, ' ');
  if (/\b(?:aqui|onde (?:eu )?estou|onde eu to)\b/.test(segment)) return { kind: 'requester_position' };
  const m = PLACE_PREP_RE.exec(segment);
  if (!m?.[1]) return null;
  const text = cleanPlaceText(m[1]);
  if (!text) return null;
  return mapPlace(text);
}

/** Texto de lugar → menção simbólica. Só referências; nada de coordenadas. */
export function mapPlace(text: string): PlaceMention {
  if (/^(?:(?:a )?minha )?casa(?: minha)?$|^la em casa$/.test(text)) return { kind: 'requester_home' };
  if (/^(?:a )?(?:sua|tua) casa$/.test(text)) return { kind: 'npc_place', which: 'home' };
  if (/^(?:o )?(?:seu|teu) trabalho$/.test(text)) return { kind: 'npc_place', which: 'workplace' };
  if (/\bgaragem\b/.test(text)) return { kind: 'npc_place', which: 'garage' };
  if (/\bonde (?:voce )?me (?:pegou|buscou)\b/.test(text)) return { kind: 'previous', which: 'pickup' };
  return { kind: 'named', text };
}

/** "estou chegando" → "ele esta chegando" (3ª pessoa, sem promessa de horário). */
export function toThirdPerson(raw: string): string {
  let g = raw
    .replace(/\b(?:eu )?estou\b/g, 'ele esta')
    .replace(/\b(?:eu )?vou\b/g, 'ele vai')
    .replace(/\b(?:eu )?cheguei\b/g, 'ele chegou')
    .replace(/\bme atrasei\b/g, 'ele se atrasou')
    .replace(/\beu\b/g, 'ele')
    .replace(/\s+/g, ' ')
    .trim();
  if (g.length === 0) g = 'ele mandou um recado';
  return g.slice(0, 200);
}

/** "1.500,00" / "150,50" / "300" → centavos. */
function toCents(numeral: string): number | undefined {
  let raw = numeral.replace(/[.,]$/, '');
  if (raw.includes(',')) raw = raw.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(raw)) raw = raw.replace(/\./g, '');
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 100);
}

/** "R$ 150", "r$1.500,00", "200 reais" → centavos (primeiro valor do texto normalizado). */
export function parseMoneyCents(c: string): number | undefined {
  const m = /r\$\s?(\d[\d.,]*)/.exec(c) ?? /(\d[\d.,]*)\s?reais\b/.exec(c);
  return m?.[1] ? toCents(m[1]) : undefined;
}

export { stripAccents };
