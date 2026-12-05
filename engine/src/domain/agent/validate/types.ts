// Tipos do Validator (ADR 0004 §3.3 e §4.4). Tudo dado: o snapshot é lido pelo chamador
// (na mesma transação do commit, com FOR UPDATE) e entregue pronto às funções puras.
import type { ClarifyField, Intent, IntentKind } from '../intent.js';
import type { Tone } from '../social/tone.js';
import { DEFAULT_WAGE_RULES, type WageRules } from './wage.js';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type ResolvedLocation =
  | { kind: 'place'; place_id: string; code: string; label: string; coords: Vec3; heading: number }
  | { kind: 'live_position'; citizenid: string; coords: Vec3; observed_at: string };

export type ResolvedContact =
  | { kind: 'player'; citizenid: string; phone_number: string; label: string }
  | { kind: 'npc'; citizen_id: string; phone_number: string; label: string };

/**
 * Intenção após o IntentResolver. Para os campos de lugar/contato:
 * `undefined` = não se aplica; `null` = não resolvido (vira R07/R10 → clarify).
 */
export interface ResolvedIntent {
  intent: Intent;
  location?: ResolvedLocation | null;
  then_location?: ResolvedLocation | null;
  contact?: ResolvedContact | null;
  /** Projeto citado num POLITICAL_REQUEST, achado pelo número ou pelo tema (null = não achado). */
  bill?: ResolvedBill | null;
  /** Pedido no plural ("os projetos de redução de imposto"): todos os projetos em votação que casam. */
  bills?: ResolvedBill[];
  /** POLITICAL_REQUEST: o que pesa para a pessoa (lido pelo motor) e a escolha da IA, se houve. */
  political?: { stance: PoliticalStance; choice?: PoliticalChoice };
}

/**
 * Opções de resposta a um pedido político (a regra monta o conjunto válido; a IA escolhe dentro dele):
 *  - commit: compromete-se (deputado: o voto; secretário e vice: articular pessoalmente com a bancada);
 *  - forward: encaminha à bancada da base, sem se comprometer com o resultado;
 *  - condition: faz, desde que venha a contrapartida;
 *  - ask_return: antes de entrar, pede a contrapartida;
 *  - refuse: recusa, com motivo.
 */
export const POLITICAL_OPTIONS = ['commit', 'forward', 'condition', 'ask_return', 'refuse'] as const;
export type PoliticalOption = (typeof POLITICAL_OPTIONS)[number];

/** O que pesa para a pessoa num pedido político (motor), fora o cargo e a relação (CivicSelf). */
export interface PoliticalStance {
  /** Interesse da pessoa em que o projeto passe, de −1000 a 1000 (0 = indiferente ou sem projeto). */
  interest: number;
  /** De onde vem o interesse, em palavras ("a redução de imposto tira receita das obras"). */
  interest_why?: string;
  /** Temperamento (0..100) da persona. */
  persona?: { loyalty: number; temper: number; warmth: number };
  /** Só deputado: a conta do voto (função S, com o pedido incluído) dá a posição pedida. */
  vote_ok?: boolean;
  /** O que a pessoa pediria em troca, em palavras e sem número ("mais verba para a Infraestrutura"). */
  counterpart?: string;
  /**
   * Pedido no plural: os projetos que ela deixou de fora (contra o interesse dela ou com a conta do
   * voto fechando contra). O pedido, as opções e os efeitos valem só para os que ficaram.
   */
  left_out?: Array<{ number: number; title: string }>;
}

/** A escolha da IA entre as opções válidas (fora delas, vale o escore determinístico). */
export interface PoliticalChoice {
  option: PoliticalOption;
  /** Motivo curto dado pela IA (para o compositor e o log; nunca decide nada). */
  reason?: string;
}

/** Projeto de lei como a resposta pode citá-lo (público: número, título e situação). */
export interface ResolvedBill {
  number: number;
  title: string;
  status: 'voting' | 'passed' | 'rejected' | 'enacted' | 'vetoed';
}

/**
 * O cargo público da pessoa (ADR 0011), lido pelo motor. `deputy` com `bloc` (base = mesmo partido
 * do governador em exercício); `secretary`/`vice_governor` servem o governador; `staff` é a equipe
 * pessoal dele (motorista, seguranças); `civil` é quem não tem cargo.
 */
export interface CivicSelf {
  role: 'deputy' | 'secretary' | 'vice_governor' | 'governor' | 'mayor' | 'staff' | 'civil';
  /** Só deputado: base do governo (mesmo partido do governador) ou fora dela. */
  bloc?: 'base' | 'outside';
  /**
   * Como a pessoa está com quem fala, em faixa (do tom do par, antes dos atos do turno): `bad` com
   * hostilidade, desconfiança forte, fúria ou mágoa amarga.
   */
  regard?: 'good' | 'neutral' | 'bad';
}

/** Resposta da regra a um pedido político (POLITICAL_REQUEST). */
export type PoliticalAnswer = 'accepted' | 'refused' | 'forwarded' | 'conditioned' | 'asked_return' | 'out_of_reach';

/** Fatos de um pedido político que a resposta pode citar. */
export interface PoliticalFacts {
  action: Extract<Intent, { kind: 'POLITICAL_REQUEST' }>['action'];
  answer: PoliticalAnswer;
  /**
   * Motivo da recusa, em código (o texto sai do template ou do compositor): fora da base, relação ruim,
   * quem pede não é o governador, sem mandato, contra o interesse da pessoa, projeto fora de votação,
   * a conta do voto não fecha.
   */
  why?: 'opposition' | 'relation' | 'not_governor' | 'no_mandate' | 'interest' | 'closed' | 'vote';
  /** A opção que valeu (ausente = fora do alcance). */
  option?: PoliticalOption;
  /** Quem escolheu a opção: a IA (dentro das válidas) ou o escore da regra. */
  chosen_by?: 'ia' | 'regra';
  /** Motivo curto da IA para a escolha, se ela escolheu. */
  choice_reason?: string;
  /** Contrapartida pedida (condition, ask_return), em palavras. */
  counterpart?: string;
  /** De onde vem o interesse da pessoa no projeto, em palavras. */
  interest_why?: string;
  /** Quem a pessoa é na política (o compositor explica a partir disso). */
  role: CivicSelf['role'];
  bill_number?: number;
  bill_title?: string;
  /** Tema dito, quando o projeto não foi achado. */
  bill_theme?: string;
  /** Pedido no plural: os outros projetos em votação que o pedido alcança (o primeiro está em bill_number). */
  more_bills?: Array<{ number: number; title: string }>;
  /** Pedido no plural: os projetos que ela deixou de fora (não entram no compromisso). */
  left_out_bills?: Array<{ number: number; title: string }>;
}

export type TaskStatus = 'pending' | 'accepted' | 'en_route' | 'arrived' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
export const ACTIVE_STATUSES: readonly TaskStatus[] = ['accepted', 'en_route', 'arrived', 'in_progress'];
export const OPEN_STATUSES: readonly TaskStatus[] = ['pending', ...ACTIVE_STATUSES];

export interface ActiveTaskSnapshot {
  task_id: string;
  type: string;
  status: TaskStatus;
  is_movement: boolean;
  requester_citizen_id: string | null;
  chain_id: string | null;
  /** ETA virtual restante, se conhecido (para STATUS_QUERY). */
  eta_minutes?: number;
  place_label?: string;
}

export interface NpcSnapshot {
  citizen_id: string;
  display_name: string;
  /** citizens.status da 0001. */
  status: 'alive' | 'dead' | 'missing' | 'emigrated';
  /** Atividade corrente da agenda (C4). `interruptible=false` → R04. */
  activity: { name: string; interruptible: boolean };
  /** Estados vitais/legais fora do slice (dormindo, hospitalizado, preso…). */
  incapacitated?: boolean;
  on_shift: boolean;
  /** Fim do expediente (ISO virtual) se em expediente; último fim se fora. */
  shift_ends_at?: string;
  logical_position: Vec3;
  /** Nome do lugar lógico atual, se público/conhecido (resposta a "onde você está?"). */
  logical_place_label?: string;
  vehicle: { vehicle_id: string; state: 'ok' | 'damaged' | 'destroyed' | 'impounded' } | null;
  tasks: ActiveTaskSnapshot[];
  employer_citizen_id: string | null;
  /** Salário de reserva (C5): abaixo disso o NPC não aceita emprego. */
  reservation_wage_cents_per_day: number;
  /** Ofertas pendentes registradas pelo motor (PendingOfferStore), para CONFIRM_OFFER. */
  pending_offers?: PendingOffer[];
  /**
   * O passageiro (solicitante) está a bordo do carro do NPC já materializado (bug 13): pedido de
   * destino vira só DRIVE_TO sobre a entidade existente, sem novo materialize.
   */
  aboard?: { task_id: string; requester_citizen_id: string };
  /** Task E: o NPC endereçado é da equipe de segurança do principal (não abandona o posto, R18). */
  duty?: 'guard';
  /**
   * Task F: o executor é o motorista de prontidão do governador e quem pede é o governador em exercício.
   * Só vale para o embarque a até `near_m` de `requester_xyz` (a posição fresca dele; null = não vale).
   * A busca (PICKUP_PLAYER) promete no máximo `max_eta_minutes` (minutos virtuais = o teto real de
   * LW_GOV_DRIVER_MAX_ETA_S pela escala) e diz `eta_real_minutes` (ceil do teto em minutos reais). Com a
   * posição lógica a até `near_m` do embarque (o ponto de espera), "já estou chegando".
   */
  standby?: { max_eta_minutes: number; eta_real_minutes: number; near_m: number; requester_xyz: { x: number; y: number; z: number } | null };
  /** Cargo público da pessoa (pedido político). Ausente = sem cargo (civil). */
  civic?: CivicSelf;
}

/**
 * Oferta que o NPC pôs na mesa e espera o "sim" do jogador (toda decisão `negotiate` gera uma).
 * Valor, unidade e expiração são gravados pelo motor; a confirmação usa SEMPRE estes dados,
 * nunca a mensagem seguinte. Só vale a oferta MAIS RECENTE do NPC com aquele jogador: o motor
 * marca as anteriores como `superseded` ao gravar a nova (PendingOfferStore.save).
 */
export interface PendingOffer {
  id: string;
  /**
   * job_wage: emprego (ACCEPT_JOB); overtime_fee: hora extra; delay: atraso além do turno;
   * raise: aumento pedido por quem já emprega; pickup_place: outro ponto de embarque.
   */
  kind: 'job_wage' | 'overtime_fee' | 'delay' | 'raise' | 'pickup_place';
  npc_citizen_id: string;
  requester_citizen_id: string;
  amount_cents?: number;
  /** Unidade do valor (salário é sempre por dia; hora extra é por pedido). */
  unit?: 'day' | 'request';
  delay_minutes?: number;
  /**
   * Pedido que a oferta destrava (hora extra/atraso): ao "sim", é revalidado com a condição
   * aprovada. Fica gravado com a oferta; nada da mensagem de confirmação entra aqui.
   */
  replay?: ResolvedIntent[];
  created_at: string;
  expires_at: string;
}

export interface RequesterSnapshot {
  citizen_id: string;
  /** Como o NPC chama o contato (nome salvo, nunca o nome Qbox). */
  label: string;
  /** O número está nos contatos do NPC. */
  known_contact: boolean;
  /** Contrato vigente requester ↔ NPC. */
  has_active_contract: boolean;
  /**
   * O NPC serve o contato no governo (equipe pessoal, secretário ou vice do governador em exercício),
   * sem vínculo de emprego. Só reconhecimento (rótulo, parser e resposta): não vale como contrato.
   */
  relation?: 'governor';
  /** player.loaded ativo. */
  online: boolean;
  /** Turnos do mesmo contato no último minuto, incluindo este. */
  turns_last_minute: number;
  /** Pedidos de pressa concedidos por este solicitante a este NPC no dia virtual (teto LW_RUSH_MAX_PER_DAY). */
  rush_requests_today?: number;
  /** Quem fala é o governador em exercício (titular do mandato ativo), sirva a pessoa a ele ou não. */
  governor?: boolean;
}

export interface VirtualClock {
  /** Instante virtual ISO-8601 (UTC). */
  now: string;
}

export interface ValidatorConfig {
  /** LW_AGENT_MAX_TURNS_PER_MIN */
  maxTurnsPerMinute: number;
  /** Hora extra negociada só para NÃO patrão com urgência (default false). Sem efeito no caminho do patrão:
   *  o patrão fora do expediente é atendido direto, sem preço; a cobrança pelo ledger está no BACKLOG. */
  allowOvertimeNegotiation: boolean;
  /** Valor fixo de hora extra (regra de C5; nunca vem do LLM). */
  overtimeFeeCents: number;
  /** LW_TASK_MAX_ETA_MIN */
  maxEtaMinutes: number;
  /** Tolerância após o fim do expediente. */
  shiftToleranceMinutes: number;
  /** LW_ROUTE_FACTOR (1.35) */
  routeFactor: number;
  /** LW_AVG_SPEED_KMH */
  avgSpeedKmh: number;
  /** Tempo até o veículo. */
  walkToVehicleMinutes: number;
  /** Folga somada ao ETA para `deadline_virtual` (watchdog anti-zumbi). */
  deadlineSlackMinutes: number;
  /** Veículo `damaged` ainda serve (regra de C6). */
  allowDamagedVehicle: boolean;
  /** Teto de salário diário (regra de C5): acima disso, contraproposta pelo salário de reserva. */
  maxWageCentsPerDay: number;
  /** Validade (minutos virtuais) de uma oferta pendente. */
  offerTtlMinutes: number;
  /** Conversão de hora/semana/mês para diária. */
  wageRules: WageRules;
  /** LW_RUSH_ENABLED (apressar): padrão desligado. */
  rushEnabled: boolean;
  /** LW_RUSH_MAX_PER_DAY: pedidos de pressa por solicitante e dia virtual; acima, vai no ritmo normal. */
  rushMaxPerDay: number;
  /** Minutos para o NPC dormindo acordar e sair, quando o patrão pede (bug 2). */
  wakeUpMinutes: number;
}

export const DEFAULT_VALIDATOR_CONFIG: ValidatorConfig = {
  maxTurnsPerMinute: 6,
  allowOvertimeNegotiation: false,
  overtimeFeeCents: 15_000,
  maxEtaMinutes: 45,
  shiftToleranceMinutes: 30,
  routeFactor: 1.35,
  avgSpeedKmh: 60,
  walkToVehicleMinutes: 2,
  deadlineSlackMinutes: 120,
  allowDamagedVehicle: true,
  maxWageCentsPerDay: 200_000,
  offerTtlMinutes: 30,
  wageRules: DEFAULT_WAGE_RULES,
  rushEnabled: false,
  rushMaxPerDay: 3,
  wakeUpMinutes: 10,
};

export type Outcome = 'accept' | 'decline' | 'negotiate' | 'clarify' | 'reply_only';

export type ReasonCode =
  | 'R01_UNKNOWN_REQUESTER'
  | 'R02_NO_ACTIVE_CONTRACT'
  | 'R03_OFF_SHIFT'
  | 'R04_NPC_UNAVAILABLE'
  | 'R05_MOVEMENT_TASK_ACTIVE'
  | 'R06_NO_VEHICLE'
  | 'R07_LOCATION_UNRESOLVED'
  | 'R08_TOO_FAR_OR_LATE'
  | 'R09_REQUESTER_OFFLINE'
  | 'R10_CONTACT_UNKNOWN'
  | 'R11_RATE_LIMITED'
  | 'R12_PERSONA_DECLINE'
  | 'R13_NOT_EMPLOYER'
  | 'R14_JOB_RULES'
  | 'R15_NOTIFY_CONTENT'
  /** R-REL-01 (ADR 0010 §8.1): com raiva `furious`, o NPC recusa pedidos não urgentes. */
  | 'R16_UPSET'
  /** ADR 0009 §3.6: ordem de prisão sem mandado vigente, flagrante na janela nem ordem de recaptura. */
  | 'R17_NO_LEGAL_BASIS'
  /** Task E: a equipe de segurança não abandona o posto (pedido de demissão/dispensa do serviço). */
  | 'R18_STAY_ON_POST'
  /** Pedido político fora do alcance de quem recebe (sem mandato: cidadão comum, equipe pessoal). */
  | 'R19_POLITICAL_OUT_OF_REACH'
  /** Pedido político recusado (deputado fora da base, relação ruim ou quem pede não é o governador). */
  | 'R20_POLITICAL_REFUSED';

/** Categoria fechada de aviso a terceiros (§7.4). O `gist` nunca sai daqui. */
export type NotifyTopic = 'arriving_home' | 'on_the_way' | 'running_late' | 'arrived' | 'generic_heads_up';

export type StartCondition =
  | { type: 'after_task'; seq: number; state: 'en_route' | 'arrived' | 'completed' }
  | { type: 'after_existing_task'; task_id: string; state: 'completed' }
  | { type: 'eta_below'; seq: number; minutes: number }
  | { type: 'at_virtual_time'; at: string };

export type PlannedTask =
  | PlannedBase<'PICKUP_PLAYER', { pickup: ResolvedLocation; requester_citizen_id: string; rush?: true }>
  | PlannedBase<
      'DRIVE_TO',
      {
        destination: ResolvedLocation;
        requester_citizen_id: string;
        rush?: true;
        /** Passageiro a bordo: a tarefa herda a entidade materializada desta tarefa (sem novo materialize). */
        inherit_entity_from_task_id?: string;
      }
    >
  | PlannedBase<'NOTIFY_CONTACT', { contact: ResolvedContact; topic: NotifyTopic; requester_citizen_id: string }>;

interface PlannedBase<T extends string, P> {
  /** Ordem na cadeia (chain_seq), 0-based. */
  seq: number;
  /** Índice da intenção de origem no ParsedTurn. */
  intent_index: number;
  type: T;
  is_movement: boolean;
  initial_status: 'accepted' | 'pending';
  /** `null` = começa já (accepted). */
  start_condition: StartCondition | null;
  params: P;
  /** ETA estimado em minutos virtuais desta perna (deslocamentos). */
  eta_minutes?: number;
  deadline_virtual: string;
}

export interface CounterOffer {
  /** `salary_confirm`: o valor do jogador, normalizado por dia, volta para confirmação. */
  topic: 'overtime_fee' | 'salary' | 'salary_confirm' | 'delay' | 'pickup_place';
  amount_cents?: number;
  /** Unidade do valor; salário é sempre por dia. */
  unit?: 'day';
  delay_minutes?: number;
  place_label?: string;
}

/** Resposta a um ato social confirmado, por código (o texto sai do template). */
export type SocialAnswer = 'bribe_refused' | 'pressure_refused' | 'noted' | 'noted_political' | 'ack' | 'support_accepted' | 'support_refused';

export interface ReplyFacts {
  /** Faixas do NPC sobre o falante, depois dos atos do turno (ADR 0010 §8). Nunca números. */
  tone?: Tone;
  /**
   * Registro da fala: 'governo' quando a pessoa serve o governador em exercício e fala com ele
   * (equipe, secretário, vice): tratamento respeitoso, sem gíria nem "foi mal". Ausente = civil.
   */
  register?: 'governo';
  /** Pedido político do turno e o que a regra decidiu (aceitar, recusar, encaminhar). */
  political?: PoliticalFacts;
  /** Motivo próprio de uma recusa de persona (DECLINE do parser), para a resposta explicar. */
  decline_reason?: Extract<Intent, { kind: 'DECLINE' }>['reason_code'];
  /** Pergunta de confirmação de um ato ou resposta a um ato confirmado (ADR 0010 §5.3). */
  social?: { question?: string; answer?: SocialAnswer };
  eta_minutes?: number;
  place_label?: string;
  contact_label?: string;
  shift_ends_at?: string;
  status_text?: string;
  /** Pergunta meta do jogador (ADR 0013 §3.2): o template responde que a pessoa não entendeu. */
  deflect?: boolean;
  /** R04 por sono: o template diz que está dormindo (bug 2). */
  unavailable?: 'sleeping';
  /** Pedido do patrão com o NPC dormindo (aceite): a resposta abre com "tava dormindo". */
  woke_up?: boolean;
  /** Task F: busca de prontidão do governador ("já estou chegando" ou "chego em N minuto(s)", N = eta_minutes). */
  standby_eta?: 'arriving' | 'minutes';
  /** Pedido do patrão fora do expediente, NPC acordado: aceito direto, sem preço (custo leve na relação). */
  off_shift?: boolean;
}

export type JobAction =
  | { kind: 'accept_job'; wage_cents_per_day: number; offer_id: string }
  | { kind: 'end_contract'; initiated_by: 'self' | 'employer' };

export interface Decision {
  outcome: Outcome;
  reasons: ReasonCode[];
  /** Vazio se outcome ≠ accept. */
  plan: PlannedTask[];
  counter_offer?: CounterOffer;
  clarify?: ClarifyField[];
  /** Fatos que a resposta PODE citar (whitelist do ReplyGuard). */
  reply_facts: ReplyFacts;
  /** Intenção que define o template da resposta. */
  primary_intent: IntentKind;
  /** Pedido de pressa: concedido (rush nas tarefas) ou negado por abuso (ritmo normal, com custo na relação). */
  rush_request?: 'granted' | 'refused';
  /** Cancelamento validado (CANCEL_TASK): tarefas abertas do solicitante. */
  cancel?: { scope: 'current' | 'chain'; task_ids: string[] };
  /** Ação de contrato para C5 (F2-10) executar; nenhum dinheiro se move aqui. */
  job_action?: JobAction;
  /** O aviso a terceiro foi recusado pelo GistGuard, mas o resto seguiu. */
  notify_refused?: boolean;
  /** Oferta que o motor deve REGISTRAR (toda decisão `negotiate`); substitui as anteriores. */
  pending_offer?: PendingOffer;
  /** Oferta pendente respondida neste turno (o motor a encerra). */
  offer_resolution?: { offer_id: string; answer: 'yes' | 'no' };
  /** "Sim" a uma oferta: o que foi aceito, pelo TIPO da oferta (C3/C5 aplicam). */
  offer_acceptance?: { offer_id: string; kind: PendingOffer['kind']; amount_cents?: number; delay_minutes?: number };
  /**
   * "Sim" a uma oferta de emprego junto com outro pedido ("sim, vem me buscar"): o contrato fecha,
   * o pedido foi avaliado como se o contrato já valesse, mas não foi aceito. Aqui fica o motivo
   * (a resposta cita a contratação e, em seguida, a recusa/pergunta do pedido).
   */
  followup?: { outcome: 'decline' | 'clarify' | 'negotiate'; reasons: ReasonCode[]; clarify?: ClarifyField[] };
}
