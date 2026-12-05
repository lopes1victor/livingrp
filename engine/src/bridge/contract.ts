import { z } from 'zod';
import { npcPhoneSchema } from '../domain/citizens/phone.js';
import { REPLY_CHANNELS, SPEECH_TONES } from '../domain/agent/reply/speech.js';

/**
 * Esquemas zod do contrato motor ↔ ponte (docs/CONTRACT.md v0.5, §1 e §2; o painel do governo,
 * `gov.action`/`gov.panel`, é da v0.5 e o motor só emite `gov.panel` para ponte ≥ 0.5).
 * Mudança aqui = mudança de contrato: altere o CONTRACT.md e a ponte no mesmo PR.
 *
 * Compatibilidade:
 *  - EVENTOS (ponte → motor): payload v0 de uma ponte antiga continua aceito quando é
 *    compatível (ex.: `npc.entity.state` sem `state_seq`, `phone.message.inbound` com
 *    `npwd_message_id` e sem `has_embed`). Campos desconhecidos são descartados (não quebram).
 *  - COMANDOS (motor → ponte): o motor só emite v0.2, porque a ponte v0.2 recusa o que
 *    faltar (ex.: `npc.materialize` sem `relevant_citizenid`, `phone.send_message` sem
 *    `to_number`). Os limites numéricos acompanham os da ponte, para o motor nunca enfileirar
 *    algo que ela vai recusar por formato.
 */

const finite = z.number().refine(Number.isFinite, 'número finito');
export const coordsSchema = z.object({ x: finite, y: finite, z: finite });
const heading = finite;
const citizenid = z.string().min(1).max(64);
const shortText = z.string().max(500);
const seat = z.number().int().min(-1).max(6);

// ---------------------------------------------------------------------------
// §1 Eventos (ponte → motor)
// ---------------------------------------------------------------------------

export const NPC_ENTITY_STATES = [
  'materialized',
  'dematerialized',
  'en_route',
  'arrived',
  'player_entered_vehicle',
  'player_left_vehicle',
  'stuck',
  'vehicle_destroyed',
  'ped_dead',
  'player_unreachable',
  'left_relevance', // v0.2
] as const;
export type NpcEntityState = (typeof NPC_ENTITY_STATES)[number];

/**
 * Códigos de `detail` padronizados de `npc.entity.state` (CONTRACT §1, notas v0.2). O campo
 * continua texto livre (a ponte pode acrescentar códigos sem quebrar o motor); use
 * `classifyNpcStateDetail` para ler. `recover:N` e `recover:N:skipped` são padrões.
 */
export const NPC_STATE_DETAILS = [
  'entity_lost',
  'ped_left_vehicle',
  'dropped',
  'bridge_restart',
  'safety_ttl',
  'forced',
  'now',
  'double_parked',
  'route_blocked',
  'vehicle_disabled',
] as const;
export type NpcStateDetail = (typeof NPC_STATE_DETAILS)[number];

export type NpcDetailClass =
  | { kind: 'known'; code: NpcStateDetail }
  | { kind: 'recover'; step: number; skipped: boolean }
  | { kind: 'unknown'; text: string }
  | { kind: 'none' };

export function classifyNpcStateDetail(detail: unknown): NpcDetailClass {
  if (typeof detail !== 'string' || detail === '') return { kind: 'none' };
  if ((NPC_STATE_DETAILS as readonly string[]).includes(detail)) return { kind: 'known', code: detail as NpcStateDetail };
  const m = /^recover:(\d+)(:skipped)?$/.exec(detail);
  if (m) return { kind: 'recover', step: Number(m[1]), skipped: m[2] !== undefined };
  return { kind: 'unknown', text: detail };
}

/** Salto anti-stuck sem testemunha (v0.2): o motor contabiliza `distance_m` no deslocamento. */
export const npcJumpSchema = z.object({
  from: coordsSchema,
  to: coordsSchema,
  distance_m: z.number().nonnegative().max(1000),
});

/** Ação do painel do governador (v0.5, ADR 0011 §5): `<grupo>.<verbo>`, ex.: `panel.view`, `budget.decree`. */
export const GOV_ACTION_PATTERN = /^[a-z][a-z_]*[.][a-z][a-z_]*$/;
/** Teto do JSON de `params` (evento e opções do painel): a ponte corta antes. */
export const GOV_PARAMS_MAX_CHARS = 2000;
const govParams = z
  .record(z.string().regex(/^[a-z][a-z_]{0,31}$/, 'chave de params: [a-z_], até 32'), z.unknown())
  .refine((p) => JSON.stringify(p).length <= GOV_PARAMS_MAX_CHARS, `params com mais de ${GOV_PARAMS_MAX_CHARS} caracteres em JSON`);

/** Telefonema para número de NPC (CONTRACT §1; `voice_requested` vem do ADR 0005). */
export const PHONE_CALL_OUTCOMES = ['auto_declined', 'voice_requested'] as const;

/** Capacidade `story`: o que o jogador ou o admin pode sinalizar numa cena. */
export const STORY_SIGNAL_KINDS = ['choice', 'skip', 'skip_all', 'restart', 'scene_done'] as const;
const storyCode = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, 'story: [a-z0-9_], até 32');
/** Id curto de passo, ator, prompt ou opção da cena. */
const storyId = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/, 'id: [a-z0-9_], até 48');

/**
 * Capacidade `confront` (ADR 0013 §7.1, AGR-03): a briga no mundo. Degraus da v1 (sem arma), falas
 * ambientes permitidas (a ponte confere de novo pela convar `lw_agr_speech_codes`) e os eventos.
 */
export const CONFRONT_STEPS = ['verbal', 'shove', 'brawl'] as const;
export const AGR_SPEECH_CODES = ['GENERIC_INSULT_MED', 'GENERIC_INSULT_HIGH'] as const;
export const CONFRONT_OUTCOMES = ['done', 'target_down', 'target_floor', 'target_left', 'npc_hurt'] as const;
export type ConfrontOutcome = (typeof CONFRONT_OUTCOMES)[number];
export const COMBAT_KINDS = ['hit_dealt', 'hit_taken', 'target_down', 'disengaged'] as const;
export const HEALTH_STATES = ['alive', 'last_stand', 'dead', 'respawned'] as const;
/** Arma do golpe: `unarmed`, ou `h<hash sem sinal>` para qualquer outra (a ponte não nomeia). */
const weaponCode = z.string().regex(/^(unarmed|h[0-9]{1,10})$/, 'weapon_code: unarmed ou h<hash>');
const bridgeAt = z.iso.datetime({ offset: true });

export const eventPayloadSchemas = {
  // Contrato §1 (notas): phone_number sempre presente, "" = sem número → normalizado para
  // null (citizens.phone_number é UNIQUE); coords/heading só quando o ped já existe.
  // Reemitido com novo id quando a ponte reinicia: handlers tratam como ressincronização.
  'player.loaded': z.object({
    citizenid,
    name: z.string().min(1).max(200),
    phone_number: z
      .string()
      .max(32)
      .transform((v) => (v.trim() === '' ? null : v)),
    coords: coordsSchema.optional(),
    heading: heading.optional(),
  }),
  'player.dropped': z.object({ citizenid, reason: shortText }),
  'player.position': z.object({
    citizenid,
    coords: coordsSchema,
    heading,
    in_vehicle_net_id: z.number().int().optional(),
  }),
  // v0.1: npwd_conversation_id e has_embed (texto vazio só com anexo). v0: npwd_message_id.
  // Conversa sem número (presencial): o NPC vai por to_citizen_id (UUID do motor) e os números ficam
  // opcionais (NPC fora do diretório da ponte, jogador sem celular). Na ingestão (events/ingest.ts) o
  // to_number vira o número do motor para esse NPC (ou sai, se ele não tem), então filas e janelas
  // seguem pelo número certo. No SMS os dois números continuam obrigatórios e não há to_citizen_id.
  'phone.message.inbound': z
    .object({
      from_citizenid: citizenid,
      from_number: z.string().min(1).max(32).optional(),
      to_number: z.string().min(1).max(32).optional(),
      to_citizen_id: z.uuid().optional(),
      text: z.string().max(2000),
      has_embed: z.boolean().default(false),
      // conversa-presencial: 'presencial' = o jogador falou com o NPC materializado (caixa de texto na ponte). Ausente = 'sms'.
      channel: z.enum(REPLY_CHANNELS).optional(),
      npwd_conversation_id: z.union([z.string().max(64), z.number().int()]).optional(),
      npwd_message_id: z.union([z.string().max(64), z.number().int()]).optional(),
    })
    .refine((p) => p.text.length > 0 || p.has_embed, { message: 'text vazio só com has_embed', path: ['text'] })
    .refine((p) => p.channel === 'presencial' || p.from_number !== undefined, { message: 'from_number obrigatório fora do presencial', path: ['from_number'] })
    .refine((p) => (p.channel === 'presencial' ? p.to_number !== undefined || p.to_citizen_id !== undefined : p.to_number !== undefined), {
      message: 'to_number obrigatório (no presencial, to_number ou to_citizen_id)',
      path: ['to_number'],
    })
    // No SMS o npwd endereça pelo número: to_citizen_id só no presencial (senão o UUID mandaria no NPC
    // de um SMS mandado a outro número).
    .refine((p) => p.channel === 'presencial' || p.to_citizen_id === undefined, {
      message: 'to_citizen_id só no canal presencial',
      path: ['to_citizen_id'],
    }),
  // v0.1 / ADR 0005: jogador ligou para um número de NPC.
  'phone.call.inbound': z.object({
    from_citizenid: citizenid,
    from_number: z.string().min(1).max(32),
    to_number: z.string().min(1).max(32),
    outcome: z.enum(PHONE_CALL_OUTCOMES),
  }),
  'npc.entity.state': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    command_id: z.uuid().optional(),
    state: z.enum(NPC_ENTITY_STATES),
    coords: coordsSchema,
    heading,
    detail: z.union([shortText, z.record(z.string(), z.unknown())]).optional(),
    // v0.2 (opcional para aceitar a ponte v0): ordem por citizen_id; o motor ignora menor que o último.
    state_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    speed_mps: z.number().nonnegative().max(200).optional(),
    distance_remaining_m: z.number().nonnegative().max(100_000).optional(),
    citizenid: citizenid.optional(),
    seat: seat.optional(),
    jump: npcJumpSchema.optional(),
  }),
  // v0.5 (ADR 0011 §5.1): clique no painel do governador. O citizenid é o que o SERVIDOR da ponte
  // resolveu pelo source (nunca o do cliente); o id do evento é a chave de idempotência.
  'gov.action': z.object({
    citizenid,
    action: z.string().max(64).regex(GOV_ACTION_PATTERN, 'action: <grupo>.<verbo> em [a-z_]'),
    params: govParams.default({}),
  }),
  // Capacidade `story` (prólogo, roteiro v1 §4): o jogador respondeu a um prompt da cena (choice),
  // ou o admin pulou a cena (skip), a história inteira (skip_all) ou mandou reiniciar (restart, teste).
  // scene_done: a cena `seq` da tentativa rodou até o fim no cliente, sem ser cortada.
  // O citizenid é o que o SERVIDOR da ponte resolveu pelo source; run_id só falta no restart e no
  // skip_all mandado pela convar antes de a cena chegar.
  'story.signal': z
    .object({
      citizenid,
      story: storyCode,
      run_id: z.uuid().optional(),
      kind: z.enum(STORY_SIGNAL_KINDS),
      prompt_id: storyId.optional(),
      option: storyId.optional(),
      seq: z.number().int().min(0).optional(),
    })
    .refine((p) => p.kind !== 'choice' || (p.run_id !== undefined && p.prompt_id !== undefined && p.option !== undefined), {
      message: 'choice exige run_id, prompt_id e option',
      path: ['option'],
    })
    .refine((p) => p.kind !== 'scene_done' || (p.run_id !== undefined && p.seq !== undefined), {
      message: 'scene_done exige run_id e seq',
      path: ['seq'],
    }),
  // Capacidade `confront`: progresso da briga (no máximo um por tipo a cada 2 s). Só registro: a decisão
  // vem do resultado do npc.confront.
  'npc.combat': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    scene_id: z.uuid(),
    kind: z.enum(COMBAT_KINDS),
    by: z.enum(['npc', 'target', 'other']),
    weapon_code: weaponCode,
    coords: coordsSchema,
    at: bridgeAt,
  }),
  // Capacidade `confront`: transição do estado de vida do jogador (qbx_medical), emitida SÓ pelo
  // servidor da ponte. transition_seq cresce sempre, inclusive depois de a ponte reiniciar (base no
  // relógio em ms), como o state_seq. attacker_citizen_id só com a regra do ADR 0013 §6.1.
  'player.health_state': z.object({
    citizenid,
    state: z.enum(HEALTH_STATES),
    transition_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    attacker_citizen_id: z.uuid().optional(),
    weapon_code: weaponCode.optional(),
    coords: coordsSchema,
    at: bridgeAt,
    fee_source: z.literal('qbx_ambulancejob').optional(),
  }),
  // Capacidade `confront`: só o `witnessed_act` de uma cena (linha de visão de um cidadão
  // materializado para o agressor, uma vez por observador e cena). O `target_sighted` e o resto do
  // npc.perceived são da polícia física (ADR 0009, v0.3) e entram com ela.
  'npc.perceived': z.object({
    observer_citizen_id: z.uuid(),
    subject_citizen_id: z.uuid(),
    kind: z.literal('witnessed_act'),
    scene_id: z.uuid(),
    coords: coordsSchema,
    at: bridgeAt,
  }),
} as const;

export type EventType = keyof typeof eventPayloadSchemas;
export type EventPayload<T extends EventType> = z.infer<(typeof eventPayloadSchemas)[T]>;
export const EVENT_TYPES = Object.keys(eventPayloadSchemas) as EventType[];

export function isEventType(value: unknown): value is EventType {
  return typeof value === 'string' && Object.hasOwn(eventPayloadSchemas, value);
}

export const eventEnvelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().min(1).max(64),
  occurred_at: z.iso.datetime({ offset: true }),
  payload: z.record(z.string(), z.unknown()),
});

/** Corpo de POST /v1/bridge/events. Cada evento é validado individualmente depois. */
export const MAX_EVENTS_PER_BATCH = 500;
export const eventBatchSchema = z.object({
  events: z.array(z.unknown()).min(1).max(MAX_EVENTS_PER_BATCH),
});

// ---------------------------------------------------------------------------
// §2 Comandos (motor → ponte)
// ---------------------------------------------------------------------------

// Regras de formato da ponte (lw_bridge: modules/validate.lua, modules/phone/{number,text,service}.lua,
// modules/physical/payload.lua). O motor aplica as MESMAS regras ao enfileirar, para nunca mandar
// um comando que a ponte vai recusar por formato.

/** citizenid do Qbox nos comandos: alfanumérico ASCII, 1..32 (validate.citizenid da ponte). */
const cmdCitizenid = z.string().regex(/^[A-Za-z0-9]{1,32}$/, 'citizenid: 1-32 de [A-Za-z0-9]');

// Caracteres de controle exceto \n e \t (Text.has_control da ponte).
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Texto: sem controle, não vazio depois do trim, até `max` caracteres (code points, como utf8.len). */
const bridgeText = (max: number, opts: { singleLine?: boolean } = {}) =>
  z
    .string()
    .refine((v) => !CONTROL.test(v), 'texto com caractere de controle')
    .refine((v) => !opts.singleLine || !/[\n\t]/.test(v), 'texto em uma linha')
    .refine((v) => v.trim() !== '', 'texto vazio')
    .refine((v) => [...v].length <= max, `texto com mais de ${max} caracteres`);

/** Número de jogador na forma canônica (só dígitos, 3..15) e fora da faixa de NPC (Number.normalize). */
const playerNumber = z
  .string()
  .regex(/^\d{3,15}$/, 'número: 3-15 dígitos, sem separadores')
  .refine((v) => !/^5550\d{6}$/.test(v), 'to_number não pode ser número de NPC');

/** avatar_url: só https://, até 512 caracteres (mesmo padrão da ponte). */
const AVATAR = /^https:\/\/[A-Za-z0-9\-.]+[/A-Za-z0-9\-._~%:@!$&'()*+,;=?#]*$/;

// Contrato §2 (regras de dinheiro): unidades inteiras do Qbox → múltiplo de 100 centavos.
const money = z.object({
  citizenid: cmdCitizenid,
  account: z.literal('bank'),
  amount_cents: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .refine((v) => v % 100 === 0, 'amount_cents deve ser múltiplo de 100'),
  reason: z.string().min(1).max(200),
  idempotency_key: z.string().regex(/^[A-Za-z0-9\-_:.]{1,128}$/, 'idempotency_key: 1-128 de [A-Za-z0-9-_:.]'),
});

export const MONEY_COMMAND_TYPES = ['money.charge_player', 'money.pay_player'] as const;

// v0.5: árvore genérica de menu do painel do governador (ADR 0011 §5.1). A ponte só mostra e
// repassa; nenhum texto por visão no Lua. Limites para caber num menu do ox_lib.
const panelLine = (max: number) => bridgeText(max, { singleLine: true });
export const govPanelInputSchema = z.object({
  name: z.string().regex(/^[a-z][a-z_]{0,31}$/, 'name: [a-z_], até 32'),
  label: panelLine(80),
  type: z.enum(['number', 'text']),
  min: z.number().int().optional(),
  max: z.number().int().optional(),
  default: z.union([z.number().int(), z.string().max(80)]).optional(),
});
// v0.5 (aditivo, opcional): `data`, os números do painel em forma estruturada (Gabinete v2), para a
// NUI desenhar indicadores, gráficos e tabelas sem ler texto. As `sections` continuam obrigatórias e
// completas (o menu do ox_lib e a ponte antiga só usam elas). Tudo inteiro (centavos, bps, pontos,
// pessoas); campo ausente = sem dado no mundo (a NUI mostra "sem dado", nunca inventa). Arrays sem
// null (a ponte em Lua não guarda buraco em array).
const dKey = z.string().regex(/^[a-z0-9_]{1,32}$/);
const dInt = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const dPoint = z.object({ x: panelLine(16), v: dInt });
const dTrend = z.array(dPoint).max(26);
export const GOV_DATA_UNITS = ['cents', 'bps', 'points', 'people', 'count'] as const;
const dUnit = z.enum(GOV_DATA_UNITS);
const dKpi = z.object({
  key: dKey,
  label: panelLine(40),
  unit: dUnit,
  value: dInt.optional(),
  prev: dInt.optional(),
  trend: dTrend.optional(),
  /** Direção boa (verde): 'up' ou 'down'. Sem campo, neutra. */
  good: z.enum(['up', 'down']).optional(),
  note: panelLine(80).optional(),
});
const dParty = { party: panelLine(40).optional(), party_key: dKey.optional() };
const dTally = { yes: dInt, no: dInt, abstain: dInt };
const dBill = z.object({
  number: dInt,
  title: panelLine(120),
  status: z.enum(['voting', 'passed', 'rejected', 'enacted', 'vetoed']),
  status_label: panelLine(40),
  author: z.object({ name: panelLine(80), role: panelLine(60), ...dParty }),
  effects: z.array(panelLine(120)).max(3),
  proposed: panelLine(16).optional(),
  vote_by: panelLine(16),
  sanction_by: panelLine(16).optional(),
  gov_position: z.number().int().min(-1).max(1).optional(),
  /** Tema (o que a lei mexe): "Imposto de renda", "Gasto total", "Orçamento por área". */
  theme: panelLine(40).optional(),
  category: z.enum(['tax', 'spending', 'budget']).optional(),
  /** Uma linha com o que muda ("10,00% → 8,00%"); "de" = lei vigente agora (só em projeto aberto). */
  summary: panelLine(120).optional(),
  /** Objetivo em pt-BR simples, gerado do tipo e dos parâmetros do projeto (nada inventado). */
  objective: z.array(panelLine(120)).max(4).optional(),
  /** Valor principal da proposta (alíquota ou gasto), com o de hoje e a faixa da lei quando houver. */
  proposal: z
    .object({ label: panelLine(40), unit: z.enum(['cents', 'bps']), value: dInt, from: dInt.optional(), min: dInt.optional(), max: dInt.optional() })
    .optional(),
  areas: z.array(panelLine(40)).max(6).optional(),
  /** Efeitos esperados: só o que sai dos parâmetros e das bases reais da última semana fechada. */
  expected: z.array(panelLine(120)).max(4).optional(),
  /** Data em que a assembleia votou (projeto já votado). */
  voted: panelLine(16).optional(),
  /** Projeto do governador que está vendo o painel. */
  mine: z.boolean().optional(),
  events: z.array(z.object({ date: panelLine(16), text: panelLine(120), tone: z.enum(['ok', 'bad', 'info']) })).max(8).optional(),
  /** Orientação de cada bancada (pública, projeto em votação). */
  lines: z.array(z.object({ key: dKey, name: panelLine(40), seats: dInt, line: z.enum(['favor', 'contra', 'neutra']) })).max(8).optional(),
  /** Previsão de voto: só para o governador em exercício. */
  forecast: z
    .object({
      basis: panelLine(120),
      parties: z.array(z.object({ key: dKey, name: panelLine(40), seats: dInt, line: z.enum(['favor', 'contra', 'neutra']), ...dTally })).max(8),
      /** Previsão por deputado (mesmos termos públicos). */
      deputies: z.array(z.object({ name: panelLine(80), ...dParty, vote: z.enum(['yes', 'no', 'abstain']) })).max(40).optional(),
      ...dTally,
    })
    .optional(),
  result: z.object({ ...dTally, parties: z.array(z.object({ key: dKey, name: panelLine(40), ...dTally })).max(8) }).optional(),
  votes: z.array(z.object({ name: panelLine(80), ...dParty, vote: z.enum(['yes', 'no', 'abstain']) })).max(40).optional(),
});
const dSlice = z.object({ key: dKey, label: panelLine(40), v: dInt, trend: dTrend.optional() });
export const govPanelBlockSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('kpis'), title: panelLine(80), items: z.array(dKpi).max(8) }),
  z.object({
    kind: z.literal('series'),
    title: panelLine(80),
    unit: dUnit,
    style: z.enum(['line', 'bars']),
    lines: z.array(z.object({ key: dKey, label: panelLine(40), points: dTrend })).max(4),
    note: panelLine(120).optional(),
  }),
  z.object({
    kind: z.literal('taxes'),
    title: panelLine(80),
    week: panelLine(16).optional(),
    total_cents: dInt.optional(),
    items: z
      .array(
        z.object({
          key: dKey,
          label: panelLine(40),
          rate_bps: dInt,
          next_rate_bps: dInt.optional(),
          next_from: panelLine(16).optional(),
          base_label: panelLine(40).optional(),
          base_cents: dInt.optional(),
          revenue_cents: dInt.optional(),
          share_bps: dInt.optional(),
          capped: z.boolean().optional(),
          /** Média das últimas 4 semanas fechadas (tdiv). */
          avg4_cents: dInt.optional(),
          /** Faixa da lei para a alíquota. */
          min_bps: dInt.optional(),
          max_bps: dInt.optional(),
          trend: dTrend.optional(),
          /**
           * Modo crise: a base responde à alíquota. Estimativa = trunc(applyBps(base_cents, fator) ×
           * alíquota / 10000), fator = max(floor_bps, 10000 − floor(curve × d² / 10000)), d = max(0,
           * alíquota − ref_bps); applyBps desce a múltiplo de 100 (html/tax_estimate.js).
           */
          laffer: z
            .object({ ref_bps: dInt, base_cents: dInt, curve: z.number().int().min(0).max(1_000), floor_bps: z.number().int().min(0).max(10_000) })
            .optional(),
        }),
      )
      .max(8),
    note: panelLine(120).optional(),
  }),
  z.object({
    kind: z.literal('budget'),
    title: panelLine(80),
    cur_label: panelLine(40),
    prev_label: panelLine(40).optional(),
    total_cents: dInt,
    prev_total_cents: dInt.optional(),
    items: z
      .array(
        z.object({
          key: dKey,
          label: panelLine(40),
          share_bps: dInt,
          cents: dInt,
          prev_cents: dInt.optional(),
          holder: panelLine(80).optional(),
          /** Fatia da última LEI (sem decreto): o decreto mede o limite a partir dela. */
          law_bps: dInt.optional(),
          /** Gasto da área por semana fechada. */
          trend: dTrend.optional(),
          /** Peso do gasto da área na última pesquisa (milésimos de ponto). */
          driver: dInt.optional(),
          /** Contingenciamento vigente na semana: bps do gasto da área congelados e o valor (só com algo congelado). */
          frozen_bps: dInt.optional(),
          frozen_cents: dInt.optional(),
          /** Gasto efetivo da área na semana: `cents` menos `frozen_cents`. */
          effective_cents: dInt.optional(),
          /** Estado do último decreto de contingenciamento, quando ele ainda não vale (vale de `freeze_next_from`). */
          freeze_next_bps: dInt.optional(),
          /** Gasto da área pela lei da semana em que um contingenciamento feito agora vale (base do % e da estimativa). */
          freeze_base_cents: dInt.optional(),
        }),
      )
      .max(8),
    /** Semana em que um decreto feito agora passa a valer, e se ela já tem decreto (um por semana). */
    decree_target: panelLine(16).optional(),
    decree_used: z.boolean().optional(),
    /** Contingenciamento (budget.freeze): limite por área (bps), semana do próximo decreto e se ela já tem um. */
    freeze_max_bps: dInt.optional(),
    freeze_target: panelLine(16).optional(),
    freeze_used: z.boolean().optional(),
        // O congelamento custa aprovação (modo crise, que grava a pesquisa semanal); sem ele, não.
        freeze_opinion: z.boolean().optional(),
    /** Total congelado na semana corrente e a semana em que o último decreto passa a valer (se ainda não vale). */
    frozen_total_cents: dInt.optional(),
    freeze_next_from: panelLine(16).optional(),
    note: panelLine(120).optional(),
  }),
  z.object({ kind: z.literal('bills'), title: panelLine(80), items: z.array(dBill).max(12) }),
  z.object({
    kind: z.literal('approval'),
    title: panelLine(80),
    week: panelLine(16).optional(),
    overall: dInt.optional(),
    trend: dTrend.optional(),
    regions: z.array(dSlice).max(8),
    groups: z.array(dSlice).max(8),
    /** Região × faixa: `region`/`group` são as chaves de regions/groups. */
    cells: z.array(z.object({ region: dKey, group: dKey, v: dInt })).max(40).optional(),
    /** Termos da pesquisa (milésimos de ponto), pela regra do §7: por que a aprovação está assim. */
    drivers: z.array(z.object({ key: dKey, label: panelLine(40), v: dInt })).max(12).optional(),
    note: panelLine(120).optional(),
  }),
  z.object({
    kind: z.literal('people'),
    title: panelLine(80),
    items: z
      .array(
        z.object({
          role: panelLine(60),
          name: panelLine(80),
          ...dParty,
          region: panelLine(40).optional(),
          portfolio: dKey.optional(),
          budget_cents: dInt.optional(),
          phone: panelLine(32).optional(),
          note: panelLine(80).optional(),
        }),
      )
      .max(40),
  }),
  z.object({
    kind: z.literal('seats'),
    title: panelLine(80),
    total: dInt,
    items: z.array(z.object({ key: dKey, name: panelLine(40), seats: dInt })).max(8),
    president: panelLine(80).optional(),
  }),
  z.object({
    kind: z.literal('feed'),
    title: panelLine(80),
    items: z.array(z.object({ date: panelLine(16), text: panelLine(120), tone: z.enum(['ok', 'bad', 'info']) })).max(12),
  }),
  z.object({ kind: z.literal('facts'), title: panelLine(80), items: z.array(z.object({ label: panelLine(40), value: panelLine(80) })).max(8) }),
]);
export type GovPanelBlock = z.infer<typeof govPanelBlockSchema>;
/** Barra do topo (toda visão): tesouro, aprovação, eleição e as bancadas. Campo ausente = sem dado. */
export const govPanelHeadSchema = z.object({
  week: panelLine(16).optional(),
  balance_cents: dInt.optional(),
  balance_prev_cents: dInt.optional(),
  revenue_cents: dInt.optional(),
  revenue_prev_cents: dInt.optional(),
  result_cents: dInt.optional(),
  result_prev_cents: dInt.optional(),
  approval: dInt.optional(),
  approval_week: panelLine(16).optional(),
  election: panelLine(16).optional(),
  days_to_election: dInt.optional(),
  governor: z.object({ name: panelLine(80), ...dParty }).optional(),
  /** Maior bancada fora do partido do governador (cadeiras; não há aprovação por partido). */
  opposition: z.object({ name: panelLine(40), key: dKey, seats: dInt, total: dInt }).optional(),
  /** Prazos da lei (dias de jogo) para os textos de confirmação. */
  vote_days: dInt.optional(),
  sanction_days: dInt.optional(),
  /** Limite do decreto por área (bps), para o controle de fatias. */
  decree_shift_bps: dInt.optional(),
});
export type GovPanelHead = z.infer<typeof govPanelHeadSchema>;
export const govPanelDataSchema = z.object({ view: dKey, head: govPanelHeadSchema.optional(), blocks: z.array(govPanelBlockSchema).max(12) });
export type GovPanelData = z.infer<typeof govPanelDataSchema>;

export const govPanelSchema = z.object({
  citizenid: cmdCitizenid,
  /** Id do evento `gov.action` que pediu este painel. */
  reply_to: z.uuid().optional(),
  title: panelLine(80),
  sections: z
    .array(
      z.object({
        title: panelLine(80),
        rows: z.array(z.object({ label: panelLine(80), value: panelLine(120) })).max(40),
      }),
    )
    .max(8),
  options: z
    .array(
      z.object({
        label: panelLine(80),
        action: z.string().max(64).regex(GOV_ACTION_PATTERN),
        params: govParams.default({}),
        inputs: z.array(govPanelInputSchema).max(8).optional(),
      }),
    )
    .max(20),
  /** Recusa ou aviso: código da lista fechada (§5.3) e o texto para o jogador. */
  notice: z.object({ code: z.string().regex(/^[a-z][a-z_]{0,47}$/), text: bridgeText(200) }).optional(),
  /** Gabinete v2 (opcional): os números da visão em forma estruturada; ver govPanelDataSchema. */
  data: govPanelDataSchema.optional(),
});
export type GovPanel = z.infer<typeof govPanelSchema>;

// Limites de formato da ponte (resources/[livingworld]/lw_bridge/modules/physical/payload.lua).
const npcModel = z.string().regex(/^[A-Za-z0-9_]{1,32}$/, 'modelo: 1-32 de [A-Za-z0-9_]');
const plate = z
  .string()
  .regex(/^[A-Za-z0-9 ]{1,8}$/, 'placa: 1-8 de [A-Z0-9 ]')
  .refine((v) => /[A-Za-z0-9]/.test(v), 'placa precisa de letra ou dígito');
const color = z.number().int().min(0).max(160);

export const vehicleConditionSchema = z.object({
  fuel_pct: z.number().min(0).max(100).optional(),
  engine_health: z.number().min(0).max(1000).optional(),
  body_health: z.number().min(0).max(1000).optional(),
});

// Capacidade `story` (prólogo, roteiro v1 §4): uma cena é uma lista de operações que a ponte executa
// em ordem no cliente do jogador. O motor decide tudo (passo, falas, objetivo); a ponte não guarda
// estado de história. Peds de cena são locais do cliente: nascem fora da vista (ou com a tela escura) e
// somem quando o jogador não os vê.
const sceneLine = (max: number) => bridgeText(max, { singleLine: true });
// clap e sign comemoram; boo vaia (gesto e grito); protest vaia com placa na mão.
export const SCENE_ANIMS = ['idle', 'guard', 'clap', 'boo', 'protest', 'film', 'sign', 'talk', 'wait_car', 'tired'] as const;
/** Cenários montados que a ponte conhece (objetos, carros parados e peds locais). */
export const SCENE_KITS = ['posto_fechado', 'obra_parada', 'van_radio'] as const;
export const SCENE_MAX_ACTORS = 80;
export const sceneActorSchema = z.object({
  id: storyId,
  model: npcModel,
  coords: coordsSchema,
  heading,
  name: sceneLine(64).optional(),
  anim: z.enum(SCENE_ANIMS).optional(),
});
export const sceneOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('fade'), dir: z.enum(['out', 'in']), ms: z.number().int().min(0).max(10_000) }),
  z.object({ op: z.literal('teleport'), coords: coordsSchema, heading }),
  // Roupa por preset (a ponte mapeia o preset em componentes do illenium-appearance). backup: antes de
  // trocar, guarda a roupa atual como outfit "Roupa anterior" e avisa o jogador; persist: grava a roupa nova
  // na aparência do personagem (uma vez por tentativa; na retomada, só veste).
  z.object({ op: z.literal('outfit'), preset: storyId, backup: z.boolean().optional(), persist: z.boolean().optional() }),
  // Objetivo na tela (texto curto) e, com coords, um marcador no mapa. null limpa.
  z.object({
    op: z.literal('objective'),
    text: sceneLine(120).nullable(),
    coords: coordsSchema.optional(),
    radius_m: z.number().min(1).max(200).optional(),
  }),
  z.object({ op: z.literal('actors'), actors: z.array(sceneActorSchema).min(1).max(SCENE_MAX_ACTORS) }),
  // Sem ids, todos os atores da cena. when_hidden: some quando o jogador não vê (padrão); now: já.
  z.object({ op: z.literal('clear'), ids: z.array(storyId).max(SCENE_MAX_ACTORS).optional(), mode: z.enum(['when_hidden', 'now']).optional() }),
  // Fala na fila de legendas da conversa presencial; actor = ped da cena que mexe a boca.
  z.object({ op: z.literal('line'), actor: storyId.optional(), name: sceneLine(64), text: bridgeText(300), tone: z.enum(SPEECH_TONES) }),
  z.object({ op: z.literal('walk'), actor: storyId, coords: coordsSchema }),
  z.object({
    op: z.literal('prompt'),
    prompt_id: storyId,
    title: sceneLine(80),
    text: bridgeText(300).optional(),
    options: z.array(z.object({ id: storyId, label: sceneLine(120) })).min(1).max(3),
  }),
  z.object({ op: z.literal('wait'), ms: z.number().int().min(0).max(30_000) }),
  // Espera a fila de falas e legendas (a da conversa presencial) esvaziar, até max_ms: o cartão de uma
  // decisão só aparece depois das falas que o motivam.
  z.object({ op: z.literal('wait_lines'), max_ms: z.number().int().min(0).max(60_000) }),
  // Cenário montado num ponto (coords + heading) ou à frente do jogador, na beira da estrada (ahead_m;
  // um dos dois). say: fala (legenda) quando o jogador passa perto. Some com clear pelo id.
  z.object({
    op: z.literal('set_piece'),
    id: storyId,
    kit: z.enum(SCENE_KITS),
    coords: coordsSchema.optional(),
    heading: heading.optional(),
    ahead_m: z.number().min(40).max(400).optional(),
    say: z.object({ name: sceneLine(64), text: bridgeText(300), tone: z.enum(SPEECH_TONES) }).optional(),
  }),
  // Entra no gabinete do palácio (lw_bridge, locais do governo: fade, teleporte e equipe). Sem `lw_places_enabled`
  // na ponte, a operação é ignorada.
  z.object({ op: z.literal('enter_palace') }),
  // Densidade do ambiente (multiplicadores 0..1 por quadro) até a próxima ambient; 1 e 1 devolvem ao normal.
  // clear: apaga pedestres e carros comuns (não os da cena nem os dos NPCs) num raio.
  z.object({
    op: z.literal('ambient'),
    peds: z.number().min(0).max(1),
    vehicles: z.number().min(0).max(1),
    clear: z.object({ coords: coordsSchema, radius_m: z.number().min(1).max(200) }).optional(),
  }),
]);
export type SceneOp = z.infer<typeof sceneOpSchema>;
export type SceneActor = z.infer<typeof sceneActorSchema>;

export const commandPayloadSchemas = {
  'npc.materialize': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    ped_model: npcModel,
    // v0.2: jogador cujo escopo/bucket a ponte usa (obrigatório na ponte v0.2).
    relevant_citizenid: cmdCitizenid,
    // v0.2: coords/heading = âncora lógica (posição na rota abstrata).
    coords: coordsSchema,
    heading,
    // teto da ponte: lw_npc_max_snap_m (padrão e máximo do contrato = 250)
    max_snap_m: z.number().positive().max(250).optional(),
    vehicle: z
      .object({
        model: npcModel,
        plate,
        color: z.object({ primary: color, secondary: color.optional() }).optional(),
        condition: vehicleConditionSchema.optional(),
      })
      .optional(),
    // Extensão `escort`, comboio em formação (fase B): ocupantes sentados desde o nascimento (bancos 0
    // a 2, com carro) e o ped que nasce no banco de outro NPC no mundo (sem carro próprio).
    crew: z
      .array(z.object({ citizen_id: z.uuid(), ped_model: npcModel, seat: z.number().int().min(0).max(2) }))
      .max(3)
      .optional(),
    board_citizen_id: z.uuid().optional(),
    board_seat: z.number().int().min(0).max(2).optional(),
  }),
  'npc.drive_to': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    destination: coordsSchema,
    arrive_radius_m: z.number().min(1).max(200).optional(),
    driving_style: z.enum(['normal', 'careful', 'rush']).optional(),
    target_citizenid: cmdCitizenid.optional(),
    passenger_citizenid: cmdCitizenid.optional(),
    park: z.boolean().optional(),
    timeout_s: z.number().min(5).max(3600).optional(),
  }),
  'npc.wait_for_player': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    citizenid: cmdCitizenid,
    timeout_s: z.number().int().min(1).max(600),
    // banco do motorista (-1) nunca: o NPC dirige
    seats: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  }),
  'npc.dematerialize': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    mode: z.enum(['when_hidden', 'now']).optional(),
    timeout_s: z.number().min(1).max(3600).optional(),
    away_hint: coordsSchema.optional(),
  }),
  // v0.1: from_number da lista §4, to_number obrigatório (o npwd endereça pelo número), texto 1..500.
  'phone.send_message': z.object({
    from_number: npcPhoneSchema,
    to_citizenid: cmdCitizenid,
    to_number: playerNumber,
    text: bridgeText(500),
  }),
  // conversa-presencial: fala presencial do NPC materializado: legenda nativa + fala ambiente escolhida pelo tom.
  // O NPC vai em `npc_citizen_id` (e não `citizen_id`) de propósito: não é comando físico e não
  // entra na regra de "um comando físico por cidadão" (consultas LIKE 'npc.%' + citizen_id).
  'npc.say': z.object({
    npc_citizen_id: z.uuid(),
    to_citizenid: cmdCitizenid,
    text: bridgeText(500),
    tone: z.enum(SPEECH_TONES),
    // Nome de quem fala (o primeiro nome do NPC no motor): a ponte usa na legenda quando o NPC não está
    // no diretório dela. Opcional; ponte antiga ignora.
    speaker_name: bridgeText(64, { singleLine: true }).optional(),
    // Fala de espera (VOZ-02, capacidade `voice`): frase curta e pré-gerada que cobre a latência da IA. A ponte
    // só a fala com o áudio pronto na hora (sem ele, descarta, nunca atrasa a resposta). Ponte antiga ignora.
    filler: z.literal(true).optional(),
  }),
  // v0.1: sugere o contato do NPC no celular (o jogador confirma no app Contatos).
  'phone.suggest_contact': z.object({
    to_citizenid: cmdCitizenid,
    number: npcPhoneSchema,
    display_name: bridgeText(64, { singleLine: true }),
    avatar_url: z.string().max(512).regex(AVATAR, 'avatar_url: só https:// com caracteres de URL').optional(),
  }),
  'money.charge_player': money,
  'money.pay_player': money,
  // v0.5: só para ponte com contrato ≥ 0.5 (LW_BRIDGE_CONTRACT_VERSION).
  'gov.panel': govPanelSchema,
  // Extensão `escort` (F5-18): carro de escolta segue em comboio o carro de follow_citizen_id (o
  // líder ou o carro da frente) até o líder sumir; só para ponte com `escort` em LW_BRIDGE_CAPABILITIES.
  'npc.escort_follow': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    leader_citizen_id: z.uuid(),
    follow_citizen_id: z.uuid(),
    distance_m: z.number().min(5).max(40).optional(),
    timeout_s: z.number().int().min(30).max(7200).optional(),
    // Capacidade `guards` (Task E): citizenid do Qbox do governador; com ele, o segurança desce do
    // carro quando o governador anda a pé, segue ao lado dele e volta ao carro quando ele embarca.
    protect_citizenid: cmdCitizenid.optional(),
    // Comboio em formação (fase B): 'ahead' = à frente do líder (só seguindo o líder), a distance_m;
    // lights = giroflex ligado com a sirene muda (a viatura da PM). Fase C: 'aboard' = o segurança
    // no banco do passageiro do carro do líder (entrada criada com board_citizen_id = o líder), que
    // com protect_citizenid desce no embarque e no destino e abre a porta traseira do governador.
    position: z.enum(['behind', 'ahead', 'aboard']).optional(),
    lights: z.boolean().optional(),
  }),
  // extensão patrol (polícia física, Leva 1): viatura que patrulha uma rota em volta do jogador...
  'npc.patrol': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    waypoints: z.array(coordsSchema).min(2).max(8),
    driving_style: z.enum(['normal', 'careful']).optional(),
    timeout_s: z.number().int().min(30).max(7200).optional(),
  }),
  // ...e que aborda um alvo: um cidadão materializado, um jogador ou uma posição (exatamente um).
  'npc.stop_target': z
    .object({
      citizen_id: z.uuid(),
      task_id: z.uuid(),
      target_citizen_id: z.uuid().optional(),
      target_citizenid: cmdCitizenid.optional(),
      coords: coordsSchema.optional(),
      stop_distance_m: z.number().min(1).max(10).optional(),
      siren: z.boolean().optional(),
      flee_distance_m: z.number().min(20).max(200).optional(),
      lose_sight_s: z.number().int().min(5).max(120).optional(),
      timeout_s: z.number().int().min(30).max(900).optional(),
    })
    .refine(
      (p) => [p.target_citizen_id, p.target_citizenid, p.coords].filter((v) => v !== undefined).length === 1,
      'npc.stop_target: informe exatamente um alvo (target_citizen_id, target_citizenid ou coords)',
    ),
  // Capacidade `story`: uma cena do passo `step` da história `story` (run_id) para o jogador.
  'story.scene': z.object({
    to_citizenid: cmdCitizenid,
    story: storyCode,
    run_id: z.uuid(),
    step: storyId,
    // step_seq do passo: o cliente descarta a cena da mesma tentativa com seq menor que a última aceita.
    seq: z.number().int().min(0),
    // A cena interrompe a que está rodando no cliente (pulo do admin, retomada). Sem ela, a cena de um
    // passo seguinte espera a anterior terminar.
    cut: z.boolean().optional(),
    ops: z.array(sceneOpSchema).min(1).max(100),
  }),
  // Capacidade `confront` (ADR 0013 §7.1): um degrau da briga do NPC contra o jogador. stop_hp é a
  // vida absoluta do ped do jogador em que a ponte para (0 = sem freio); só vale em brawl.
  'npc.confront': z.object({
    citizen_id: z.uuid(),
    task_id: z.uuid(),
    scene_id: z.uuid(),
    target: z.object({ citizenid: cmdCitizenid }),
    step: z.enum(CONFRONT_STEPS),
    weapon: z.literal('none'),
    bark: z
      .object({
        text: bridgeText(120, { singleLine: true }).refine((v) => !/[<>~]/.test(v), 'texto sem marcação'),
        speech: z.enum(AGR_SPEECH_CODES),
      })
      .optional(),
    // Os mesmos limites da config (LW_AGR_FALL_HP + margem, raio × 2, LW_AGR_SCENE_MAX_S) e da ponte.
    stop_hp: z.number().int().min(0).max(1000),
    max_distance_m: z.number().min(1).max(1000),
    timeout_s: z.number().int().min(1).max(3600),
  }),
} as const;

export type CommandType = keyof typeof commandPayloadSchemas;
export type CommandPayload<T extends CommandType> = z.infer<(typeof commandPayloadSchemas)[T]>;
export const COMMAND_TYPES = Object.keys(commandPayloadSchemas) as CommandType[];

/** Desfecho físico de npc.stop_target (extensão patrol): os três são `ok`; falha física é `failed`. */
export const STOP_OUTCOMES = ['stopped', 'target_fled', 'lost_sight'] as const;
export type StopOutcome = (typeof STOP_OUTCOMES)[number];

export const COMMAND_RESULT_STATUSES = ['ok', 'failed', 'rejected'] as const;
export type CommandResultStatus = (typeof COMMAND_RESULT_STATUSES)[number];

/** Corpo de POST /v1/bridge/commands/{id}/result. */
export const commandResultSchema = z.object({
  status: z.enum(COMMAND_RESULT_STATUSES),
  detail: z.string().max(500).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  reported_at: z.iso.datetime({ offset: true }).optional(),
});
export type CommandResultBody = z.infer<typeof commandResultSchema>;

/**
 * `data` esperado no resultado `ok` de cada tipo (CONTRACT §2, coluna "data no resultado").
 * Leitura tolerante (campos extras passam). O motor NUNCA recusa um resultado por causa do
 * `data` — o efeito já aconteceu no jogo; divergência só é logada (`checkResultData`).
 * `failed`/`rejected` podem trazer `data` parcial (ex.: `uncertain`, `charged:false`).
 */
const uncertainFlag = { uncertain: z.boolean().optional() };
export const commandResultDataSchemas = {
  'npc.materialize': z.looseObject({
    ped_net_id: z.number().int(),
    vehicle_net_id: z.number().int().optional(),
    coords: coordsSchema.optional(),
    heading: heading.optional(),
    snapped_m: z.number().nonnegative().optional(),
    crew: z.number().int().nonnegative().optional(),
    seat: seat.optional(),
  }),
  'npc.drive_to': z.looseObject({
    coords: coordsSchema,
    heading: heading.optional(),
    parked: z.boolean().optional(),
    distance_m: z.number().nonnegative().optional(),
  }),
  'npc.wait_for_player': z.looseObject({ entered: z.boolean(), seat: seat.optional() }),
  'npc.dematerialize': z.looseObject({
    coords: coordsSchema.optional(),
    heading: heading.optional(),
    hidden: z.boolean().optional(),
    vehicle_condition: vehicleConditionSchema.optional(),
  }),
  'phone.send_message': z.looseObject({ delivered: z.boolean(), online: z.boolean().optional(), ...uncertainFlag }),
  'phone.suggest_contact': z.looseObject({ shown: z.boolean() }),
  'npc.say': z.looseObject({ shown: z.boolean(), spoke: z.boolean().optional() }),
  'money.charge_player': z.looseObject({ charged: z.boolean(), ...uncertainFlag }),
  'money.pay_player': z.looseObject({ paid: z.boolean(), ...uncertainFlag }),
  'gov.panel': z.looseObject({ shown: z.boolean() }),
  'npc.escort_follow': z.looseObject({
    coords: coordsSchema.optional(),
    heading: heading.optional(),
    distance_m: z.number().nonnegative().optional(),
  }),
  'npc.patrol': z.looseObject({
    coords: coordsSchema.optional(),
    heading: heading.optional(),
    laps: z.number().int().nonnegative().optional(),
  }),
  'npc.stop_target': z.looseObject({
    outcome: z.enum(STOP_OUTCOMES),
    coords: coordsSchema.optional(),
    heading: heading.optional(),
    distance_m: z.number().nonnegative().optional(),
  }),
  // skipped: a convar lw_story_skip_prologue mandou pular (a ponte emite story.signal skip_all).
  'story.scene': z.looseObject({ shown: z.boolean(), skipped: z.boolean().optional() }),
  'npc.confront': z.looseObject({
    outcome: z.enum(CONFRONT_OUTCOMES),
    hits_dealt: z.number().int().nonnegative(),
    hits_taken: z.number().int().nonnegative(),
    // Ausente = null: a ponte (Lua) não tem como mandar null num campo de tabela.
    first_hit_by: z.enum(['npc', 'target']).nullable().optional(),
    npc_health: z.number().int().nonnegative().optional(),
  }),
} as const satisfies Record<CommandType, z.ZodType>;

/** Confere o `data` de um resultado `ok` (só para log). Devolve a descrição do problema ou null. */
export function checkResultData(type: CommandType, status: CommandResultStatus, data: unknown): string | null {
  if (status !== 'ok') return null;
  const r = commandResultDataSchemas[type].safeParse(data ?? {});
  return r.success ? null : describeZodError(r.error);
}

/** Resumo curto de um erro zod para o campo `reason`/`detail` (sem ecoar valores). */
export function describeZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(raiz)'}: ${i.message}`)
    .join('; ');
}
