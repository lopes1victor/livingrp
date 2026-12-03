// Corpus RUL-01 (ADR 0004 §5.1/§11): frases pt-BR → intenções esperadas (match parcial).
// Inclui gírias, abreviações e erros comuns de digitação.

export interface RuleCase {
  text: string;
  intents: Array<Record<string, unknown>>;
  confidence?: number;
  /** Há oferta de emprego (job_wage) viva no contexto: só aí "te pago 200" é contraproposta. */
  jobOfferLive?: boolean;
}

export const RULE_CASES: RuleCase[] = [
  // --- busca
  { text: 'Carlos, terminei a reunião; vem me buscar na prefeitura.', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' }, when: { type: 'now' } }], confidence: 0.9 },
  { text: 'vem me buscar na prefeitura', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' } }] },
  { text: 'me pega aqui', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_position' } }], confidence: 0.9 },
  { text: 'Me busca aqui às 22h', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_position' }, when: { type: 'at_virtual_time', at: '2026-12-03T22:00:00.000Z' } }] },
  { text: 'me busca aqui as 9:30', intents: [{ kind: 'PICKUP_PLAYER', when: { type: 'at_virtual_time', at: '2026-12-04T09:30:00.000Z' } }] },
  { text: 'preciso de uma carona', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_position' } }], confidence: 0.6 },
  { text: 'pode vir me pegar no aeroporto?', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'aeroporto' } }] },
  { text: 'passa na delegacia pra me pegar', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'delegacia' } }] },
  { text: 'tô no hospital, vem me buscar', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'hospital' } }] },
  { text: 'me busca em casa', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_home' } }] },
  { text: 'vem me bsucar no shopping', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'shopping' } }] },
  { text: 'me pega no bar do Zé', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'bar do ze' } }] },
  { text: 'me busca daqui a 20 min no trabalho', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'trabalho' }, when: { type: 'after_minutes', minutes: 20 } }] },
  { text: 'urgente, vem me buscar no hospital', intents: [{ kind: 'PICKUP_PLAYER', urgency: 'high' }] },
  { text: 'socorro me busca aqui', intents: [{ kind: 'PICKUP_PLAYER', urgency: 'emergency', pickup: { kind: 'requester_position' } }] },
  { text: 'sem pressa, me pega na prefeitura quando puder', intents: [{ kind: 'PICKUP_PLAYER', urgency: 'low', pickup: { kind: 'named', text: 'prefeitura' } }] },
  { text: 'vem me buscar na prefeitura e me leva pra casa', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' }, then_to: { kind: 'requester_home' } }] },
  // --- deslocamento
  { text: 'bora pra casa', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'requester_home' } }] },
  { text: 'bora pra ksa', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'requester_home' } }] },
  { text: 'me leva pro hospital', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'named', text: 'hospital' } }] },
  { text: 'me leva até a prefeitura', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'named', text: 'prefeitura' } }] },
  { text: 'me leva pra sua casa', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'npc_place', which: 'home' } }] },
  { text: 'vamos pra garagem', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'npc_place', which: 'garage' } }] },
  { text: 'volta pra onde vc me pegou', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'previous', which: 'pickup' } }] },
  { text: 'e depois me leva pra casa', intents: [{ kind: 'DRIVE_TO', destination: { kind: 'requester_home' } }] },
  // --- encadeamento e avisos
  {
    text: 'Vamos para casa e avisa minha esposa que estou chegando.',
    intents: [
      { kind: 'DRIVE_TO', destination: { kind: 'requester_home' } },
      { kind: 'NOTIFY_CONTACT', contact: { kind: 'relation_of_requester', relation: 'spouse' }, gist: 'ele esta chegando', when: { type: 'eta_below', ref: 0, minutes: 5 } },
    ],
  },
  {
    text: 'vamos pra casa e avisa minha esposa quando a gente chegar',
    intents: [{ kind: 'DRIVE_TO' }, { kind: 'NOTIFY_CONTACT', when: { type: 'on_intent_state', ref: 0, state: 'arrived' } }],
  },
  { text: 'avisa minha mulher q to chegando', intents: [{ kind: 'NOTIFY_CONTACT', contact: { kind: 'relation_of_requester', relation: 'spouse' }, gist: 'ele esta chegando', when: { type: 'now' } }] },
  { text: 'manda mensagem pra minha mãe que vou atrasar', intents: [{ kind: 'NOTIFY_CONTACT', contact: { kind: 'relation_of_requester', relation: 'mother' }, gist: 'ele vai atrasar' }] },
  { text: 'avisa a Marta que já chego', intents: [{ kind: 'NOTIFY_CONTACT', contact: { kind: 'named', text: 'marta' } }] },
  { text: 'avisa o 555-0142 que estou chegando', intents: [{ kind: 'NOTIFY_CONTACT', contact: { kind: 'phone_number', number: '555-0142' } }] },
  { text: 'fala pro meu chefe que to indo', intents: [{ kind: 'NOTIFY_CONTACT', contact: { kind: 'relation_of_requester', relation: 'boss' }, gist: 'ele esta indo' }] },
  // --- cancelamento
  { text: 'cancela', intents: [{ kind: 'CANCEL_TASK', scope: 'chain' }] },
  { text: 'deixa pra lá', intents: [{ kind: 'CANCEL_TASK' }] },
  { text: 'esquece, não precisa mais', intents: [{ kind: 'CANCEL_TASK' }] },
  // --- status
  { text: 'vc ta onde?', intents: [{ kind: 'STATUS_QUERY', about: 'location' }] },
  { text: 'kd vc?', intents: [{ kind: 'STATUS_QUERY', about: 'location' }] },
  { text: 'onde você está?', intents: [{ kind: 'STATUS_QUERY', about: 'location' }] },
  { text: 'vai demorar?', intents: [{ kind: 'STATUS_QUERY', about: 'eta' }] },
  { text: 'tá chegando?', intents: [{ kind: 'STATUS_QUERY', about: 'eta' }] },
  { text: 'quanto tempo falta?', intents: [{ kind: 'STATUS_QUERY', about: 'eta' }] },
  // --- emprego
  { text: 'tá demitido', intents: [{ kind: 'QUIT_JOB', initiated_by: 'employer' }] },
  { text: 'Você está demitido.', intents: [{ kind: 'QUIT_JOB', initiated_by: 'employer' }] },
  { text: 'não preciso mais dos seus serviços', intents: [{ kind: 'QUIT_JOB', initiated_by: 'employer' }] },
  { text: 'quer trabalhar pra mim? pago R$ 300 por dia', intents: [{ kind: 'ACCEPT_JOB', role: 'driver', offered_wage_cents_per_day: 30_000 }] },
  { text: 'te contrato como motorista por 250 reais', intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 25_000 }] },
  { text: 'tem vaga de motorista, R$1.500,00 por dia', intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 150_000 }] },
  // contratar pelo celular (teste em jogo): proposta, contraproposta e "sim" com pedido junto
  { text: 'carlos, quer trabalhar de motorista para mim', intents: [{ kind: 'ACCEPT_JOB', role: 'driver' }] },
  { text: 'quer trabalhar de motorista pra mim por $200 por dia?', intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 20_000 }] },
  { text: 'quer ser meu motorista', intents: [{ kind: 'ACCEPT_JOB' }] },
  { text: 'trabalhar pra mim', intents: [{ kind: 'ACCEPT_JOB' }] },
  { text: 'motorista', intents: [{ kind: 'ASK_CLARIFICATION', missing: ['intent'] }] },
  { text: 'eu vou te pagar 200', jobOfferLive: true, intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 20_000 }] },
  { text: 'te pago 200', jobOfferLive: true, intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 20_000 }] },
  { text: 'pago 200 por dia', jobOfferLive: true, intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 20_000 }] },
  { text: 'faz 180', jobOfferLive: true, intents: [{ kind: 'ACCEPT_JOB', offered_wage_cents_per_day: 18_000 }] },
  // negativos: sem oferta de emprego viva, ou a oração é outro pedido, ou o número não é salário
  { text: 'te pago 200', intents: [{ kind: 'ASK_CLARIFICATION' }] },
  { text: 'faz 180', intents: [{ kind: 'ASK_CLARIFICATION' }] },
  { text: 'te pago 50 pra me buscar no aeroporto', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'aeroporto' } }] },
  { text: 'te pago 50 pra me buscar no aeroporto', jobOfferLive: true, intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'aeroporto' } }] },
  { text: 'me busca na prefeitura que eu te pago 30', intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' } }] },
  { text: 'me busca na prefeitura que eu te pago 30', jobOfferLive: true, intents: [{ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' } }] },
  ...['faz 1 favor pra mim', 'que tal 8 da noite?', 'faz 5 que to te esperando', 'eu faço 3 corridas por dia', 'pago 100 pela corrida', 'faz 10 minutos que espero', 'faz 3 meses que procuro'].flatMap(
    (text): RuleCase[] => [
      { text, intents: [{ kind: 'ASK_CLARIFICATION' }] },
      { text, jobOfferLive: true, intents: [{ kind: 'ASK_CLARIFICATION' }] },
    ],
  ),
  { text: 'quer ser meu motorista? faz 3 meses que procuro', intents: [{ kind: 'ACCEPT_JOB' }] },
  // oferta viva de outro tipo + "ok, me busca": confirmação + pedido (o Validator pede uma coisa de cada vez)
  { text: 'ok, me busca', intents: [{ kind: 'CONFIRM_OFFER', answer: 'yes' }, { kind: 'PICKUP_PLAYER' }] },
  { text: 'sim, vem me buscar', intents: [{ kind: 'CONFIRM_OFFER', answer: 'yes' }, { kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_position' } }] },
  { text: 'fechado, me busca na prefeitura', intents: [{ kind: 'CONFIRM_OFFER', answer: 'yes' }, { kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' } }] },
  { text: 'fechado', intents: [{ kind: 'CONFIRM_OFFER', answer: 'yes' }] },
  { text: 'não, tá caro', intents: [{ kind: 'CONFIRM_OFFER', answer: 'no' }] },
  // --- negociação
  { text: 'quanto você cobra de hora extra?', intents: [{ kind: 'NEGOTIATE', topic: 'overtime_fee' }] },
  { text: 'quero um desconto de r$ 50', intents: [{ kind: 'NEGOTIATE', topic: 'overtime_fee', proposed_amount_cents: 5_000 }] },
  // --- conversa
  { text: 'oi carlos', intents: [{ kind: 'SMALL_TALK', topic: 'greeting' }] },
  { text: 'bom dia', intents: [{ kind: 'SMALL_TALK', topic: 'greeting' }] },
  { text: 'valeu, obrigado!', intents: [{ kind: 'SMALL_TALK', topic: 'thanks' }] },
  { text: 'obg', intents: [{ kind: 'SMALL_TALK', topic: 'thanks' }] },
  { text: 'blz, vlw', intents: [{ kind: 'SMALL_TALK', topic: 'thanks' }] },
  { text: 'parabéns, mandou bem', intents: [{ kind: 'SMALL_TALK', topic: 'compliment' }] },
  { text: 'tudo bem?', intents: [{ kind: 'SMALL_TALK', topic: 'smalltalk' }] },
  // --- não entendeu
  { text: 'asdfgh', intents: [{ kind: 'ASK_CLARIFICATION', missing: ['intent'] }], confidence: 0.3 },
  { text: 'o tempo hoje tá estranho', intents: [{ kind: 'ASK_CLARIFICATION', missing: ['intent'] }], confidence: 0.3 },
];
