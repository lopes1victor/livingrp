// Correções do teste ao vivo do motorista Carlos (bugs 2, 4, 13, 18 e "apressar"): Validator,
// parser de regras e respostas. Puro, sem banco.
import { describe, expect, it } from 'vitest';
import type { ParsedTurn } from '../../src/domain/agent/intent.js';
import { RuleBasedIntentParser } from '../../src/domain/agent/parser/rules/RuleBasedIntentParser.js';
import { checkReply } from '../../src/domain/agent/reply/ReplyGuard.js';
import { templateReply } from '../../src/domain/agent/reply/templates.js';
import { DEFAULT_VALIDATOR_CONFIG, type ResolvedIntent } from '../../src/domain/agent/validate/types.js';
import { validate } from '../../src/domain/agent/validate/Validator.js';
import { CARLOS, CFG, CITY_HALL, makeReq, makeSnap, NOW, PLAYER, REQUESTER_HOME, resolved } from './fixtures.js';

const clock = { now: NOW };
const rules = new RuleBasedIntentParser();
const reply = (d: Parameters<typeof templateReply>[0]) => templateReply(d, { decision_id: 'dec-1', requester_label: 'chefe', npc_name: 'Carlos' });

const aboard = { task_id: 'task-pickup-1', requester_citizen_id: PLAYER };
const driveIntent = (extra: Record<string, unknown> = {}) =>
  resolved({ kind: 'DRIVE_TO', destination: { kind: 'named', text: 'prefeitura' }, ...extra }, { location: CITY_HALL });
const pickupThen = (extra: Record<string, unknown> = {}) =>
  resolved(
    { kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_position' }, then_to: { kind: 'named', text: 'prefeitura' }, ...extra },
    { location: { kind: 'live_position', citizenid: 'QB0001', coords: { x: 5, y: 0, z: 0 }, observed_at: NOW }, then_location: CITY_HALL },
  );

describe('bug 13: passageiro a bordo', () => {
  it('DRIVE_TO com o solicitante a bordo vira uma tarefa DRIVE_TO que herda a entidade (sem PICKUP)', () => {
    const d = validate([driveIntent()], makeSnap({ aboard }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.plan.map((p) => p.type)).toEqual(['DRIVE_TO']);
    const t = d.plan[0]!;
    expect(t.type === 'DRIVE_TO' && t.params.inherit_entity_from_task_id).toBe('task-pickup-1');
    expect(t.initial_status).toBe('accepted');
  });

  it('PICKUP_PLAYER + then_to com o solicitante a bordo também vira só DRIVE_TO ao destino', () => {
    const d = validate([pickupThen()], makeSnap({ aboard }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.plan).toHaveLength(1);
    const t = d.plan[0]!;
    expect(t.type).toBe('DRIVE_TO');
    expect(t.type === 'DRIVE_TO' && t.params.destination.kind === 'place' && t.params.destination.code).toBe('city_hall');
    expect(t.type === 'DRIVE_TO' && t.params.inherit_entity_from_task_id).toBe('task-pickup-1');
  });

  it('PICKUP_PLAYER sem destino com o solicitante a bordo pergunta o destino, sem tarefa', () => {
    const d = validate([resolved({ kind: 'PICKUP_PLAYER', pickup: { kind: 'requester_position' } }, { location: CITY_HALL })], makeSnap({ aboard }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('clarify');
    expect(d.clarify).toEqual(['destination']);
    expect(d.plan).toEqual([]);
  });

  it('a bordo é só do solicitante: outro jogador continua pedindo PICKUP normal', () => {
    const d = validate([pickupThen()], makeSnap({ aboard: { task_id: 'x', requester_citizen_id: 'outro' } }), makeReq(), clock, CFG);
    expect(d.plan.map((p) => p.type)).toEqual(['PICKUP_PLAYER', 'DRIVE_TO']);
    expect(d.plan.every((p) => !(p.type === 'DRIVE_TO' && p.params.inherit_entity_from_task_id))).toBe(true);
  });

  it('sem ninguém a bordo o fluxo antigo não muda', () => {
    const d = validate([driveIntent()], makeSnap(), makeReq(), clock, CFG);
    const t = d.plan[0]!;
    expect(t.type === 'DRIVE_TO' && t.params.inherit_entity_from_task_id).toBeUndefined();
  });

  it('com o solicitante a bordo, R09 (offline) não vale para o trecho', () => {
    const d = validate([pickupThen()], makeSnap({ aboard }), makeReq({ online: false }), clock, CFG);
    expect(d.outcome).toBe('accept');
  });
});

describe('bug 4: a corrida do próprio patrão não é "outra corrida"', () => {
  const task = (over: Record<string, unknown> = {}) => ({
    task_id: 't1',
    type: 'PICKUP_PLAYER',
    status: 'en_route' as const,
    is_movement: true,
    requester_citizen_id: PLAYER,
    chain_id: null,
    eta_minutes: 7.2,
    ...over,
  });

  it('STATUS_QUERY do patrão: "indo te buscar"', () => {
    const d = validate([resolved({ kind: 'STATUS_QUERY', about: 'eta' })], makeSnap({ tasks: [task()] }), makeReq(), clock, CFG);
    expect(d.reply_facts.status_text).toContain('indo te buscar');
    expect(d.reply_facts.status_text).toContain('8 minutos');
  });

  it('DRIVE_TO em andamento do patrão: "te levando"', () => {
    const d = validate([resolved({ kind: 'STATUS_QUERY', about: 'general' })], makeSnap({ tasks: [task({ type: 'DRIVE_TO', eta_minutes: undefined, place_label: 'Prefeitura' })] }), makeReq(), clock, CFG);
    expect(d.reply_facts.status_text).toBe('Tô te levando até Prefeitura.');
  });

  it('corrida de outro solicitante continua "corrida" genérica', () => {
    const d = validate([resolved({ kind: 'STATUS_QUERY', about: 'general' })], makeSnap({ tasks: [task({ requester_citizen_id: 'outro', eta_minutes: undefined })] }), makeReq(), clock, CFG);
    expect(d.reply_facts.status_text).toBe('Tô no meio de uma corrida.');
  });

  it('pedir busca de novo durante a própria busca responde o estado, não "outra corrida" (R05)', () => {
    const d = validate([pickupNow()], makeSnap({ tasks: [task()] }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('reply_only');
    expect(d.reasons).toContain('R05_MOVEMENT_TASK_ACTIVE');
    const text = reply(d);
    expect(text).toContain('indo te buscar');
    expect(text).not.toContain('outra corrida');
    expect(checkReply(text, d)).toEqual([]);
  });

  it('corrida de OUTRO solicitante mantém a recusa R05', () => {
    const d = validate([pickupNow()], makeSnap({ tasks: [task({ requester_citizen_id: 'outro' })] }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('decline');
    expect(reply(d)).toContain('outra corrida');
  });
});

function pickupNow(extra: Record<string, unknown> = {}): ResolvedIntent {
  return resolved({ kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' }, ...extra }, { location: CITY_HALL });
}

describe('bug 2: NPC dormindo', () => {
  // Estado REAL do snapshot dormindo: nunca em expediente (on_shift = atividade 'work').
  const sleeping = { activity: { name: 'sleep', interruptible: false }, on_shift: false };

  it('patrão acorda o NPC: aceita e soma o tempo de acordar ao ETA (isola o sono: expediente forçado)', () => {
    const awake = validate([pickupNow()], makeSnap(), makeReq(), clock, CFG);
    const d = validate([pickupNow()], makeSnap({ ...sleeping, on_shift: true }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.plan[0]!.eta_minutes).toBeCloseTo((awake.plan[0]!.eta_minutes ?? 0) + CFG.wakeUpMinutes, 5);
  });

  it('patrão às 3h (dormindo, fora do expediente): acorda e aceita direto, sem preço, abrindo com "tava dormindo"', () => {
    const awake = validate([pickupNow()], makeSnap({ on_shift: false }), makeReq(), clock, CFG);
    const d = validate([pickupNow()], makeSnap(sleeping), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.counter_offer).toBeUndefined();
    expect(d.pending_offer).toBeUndefined();
    expect(d.reply_facts.woke_up).toBe(true);
    expect(d.reply_facts.off_shift).toBeUndefined();
    expect(d.plan[0]!.eta_minutes).toBeCloseTo((awake.plan[0]!.eta_minutes ?? 0) + CFG.wakeUpMinutes, 5);
    expect(reply(d)).toMatch(/^Tava dormindo, chefe, mas já vou/);
    expect(reply(d)).not.toMatch(/R\$|Fechado\?/);
    expect(checkReply(reply(d), d)).toEqual([]);
  });

  it('patrão acordado fora do expediente (21h) é atendido direto, sem preço nem "Fechado?", sem o aviso de sono', () => {
    const d = validate([pickupNow()], makeSnap({ on_shift: false }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.counter_offer).toBeUndefined();
    expect(d.reply_facts.woke_up).toBeUndefined();
    expect(d.reply_facts.off_shift).toBe(true);
    expect(reply(d)).not.toMatch(/R\$|Fechado\?/);
  });

  it('sem contrato (não patrão) recusa dizendo que está dormindo', () => {
    const d = validate([pickupNow()], makeSnap(sleeping), makeReq({ has_active_contract: false }), clock, CFG);
    expect(d.outcome).toBe('decline');
    // R02 vem antes de R04 para quem não tem vínculo; o caso de sono sem vínculo cai em R02.
    expect(d.reasons).toEqual(['R02_NO_ACTIVE_CONTRACT']);
  });

  it('preso/incapacitado continua R04 sem "dormindo"', () => {
    const d = validate([pickupNow()], makeSnap({ incapacitated: true }), makeReq(), clock, CFG);
    expect(d.reasons).toEqual(['R04_NPC_UNAVAILABLE']);
    expect(reply(d)).not.toContain('dormindo');
  });

  it('atividade não interrompível que não é sono segue "Agora não consigo"', () => {
    const d = validate([pickupNow()], makeSnap({ activity: { name: 'meeting', interruptible: false } }), makeReq(), clock, CFG);
    expect(d.reasons).toEqual(['R04_NPC_UNAVAILABLE']);
    expect(reply(d)).toContain('Agora não consigo');
  });

  it('o texto "tô dormindo" sai quando o motivo é sono (fato do Validator)', () => {
    const d = validate([pickupNow()], makeSnap(sleeping), makeReq(), clock, CFG);
    const fake = { ...d, outcome: 'decline' as const, reasons: ['R04_NPC_UNAVAILABLE' as const], plan: [], reply_facts: { unavailable: 'sleeping' as const } };
    expect(reply(fake)).toContain('dormindo');
    expect(checkReply(reply(fake), fake)).toEqual([]);
  });
});

describe('apressar', () => {
  const on = { ...CFG, rushEnabled: true, rushMaxPerDay: 3 };

  it('padrão desligado: urgência alta não vira rush', () => {
    expect(DEFAULT_VALIDATOR_CONFIG.rushEnabled).toBe(false);
    const d = validate([pickupNow({ urgency: 'high' })], makeSnap(), makeReq(), clock, CFG);
    expect(d.rush_request).toBeUndefined();
    expect(d.plan[0]!.params).not.toHaveProperty('rush');
  });

  it('ligado: urgência alta marca rush nas tarefas e encurta o ETA', () => {
    const normal = validate([pickupNow()], makeSnap(), makeReq(), clock, on);
    const d = validate([pickupNow({ urgency: 'high' })], makeSnap(), makeReq(), clock, on);
    expect(d.rush_request).toBe('granted');
    expect(d.plan[0]!.params).toMatchObject({ rush: true });
    expect(d.plan[0]!.eta_minutes!).toBeLessThan(normal.plan[0]!.eta_minutes!);
  });

  it('urgência normal não apressa', () => {
    const d = validate([pickupNow()], makeSnap(), makeReq(), clock, on);
    expect(d.rush_request).toBeUndefined();
  });

  it('acima do teto diário o pedido segue no ritmo normal e é marcado como abuso', () => {
    const d = validate([pickupNow({ urgency: 'emergency' })], makeSnap(), makeReq({ rush_requests_today: 3 }), clock, on);
    expect(d.outcome).toBe('accept');
    expect(d.rush_request).toBe('refused');
    expect(d.plan[0]!.params).not.toHaveProperty('rush');
  });

  it('o parser de regras reconhece pressa explícita', () => {
    for (const t of ['anda logo', 'é urgente, vem me buscar', 'tô com pressa', 'vem depressa', 'corre aí']) {
      const turn = rules.parseText(`${t}, vem me buscar`, { now: NOW });
      expect(turn.intents[0]!.urgency, t).toBe('high');
    }
    expect(rules.parseText('vem me buscar sem pressa', { now: NOW }).intents[0]!.urgency).toBe('low');
    expect(rules.parseText('vem me buscar', { now: NOW }).intents[0]!.urgency).toBe('normal');
  });
});

describe('bug 18: "para aqui" e "cancela" com passageiro a bordo', () => {
  const parse = (t: string): ParsedTurn => rules.parseText(t, { now: NOW, npcName: 'Carlos' });

  it('frases de parada viram CANCEL_TASK da corrida atual', () => {
    for (const t of ['para aqui', 'pode parar', 'encosta ai', 'para o carro', 'para ja']) {
      const i = parse(t).intents[0]!;
      expect(i.kind, t).toBe('CANCEL_TASK');
      expect(i.kind === 'CANCEL_TASK' && i.scope, t).toBe('current');
    }
  });

  it('negação em outra parte da frase não impede a parada (B1)', () => {
    for (const t of ['para aqui, não aguento mais', 'não aguento mais, para aqui', 'para aqui que eu não sou obrigado']) {
      const i = parse(t).intents[0]!;
      expect(i.kind, t).toBe('CANCEL_TASK');
    }
  });

  it('negação e frases que não são parada NÃO cancelam a corrida (M1)', () => {
    for (const t of [
      'não precisa parar, pode seguir',
      'não para aí não, segue',
      'pode parar no posto antes?',
      'pare de me mandar mensagem',
      'vou parar de te ligar',
      'para no mercado antes de ir',
      'não encosta ainda',
    ]) {
      const kinds = parse(t).intents.map((i) => i.kind);
      expect(kinds, t).not.toContain('CANCEL_TASK');
    }
  });

  it('pedidos de destino com "para" não são parada', () => {
    const i = parse('me leva para a prefeitura').intents[0]!;
    expect(i.kind).toBe('DRIVE_TO');
  });

  it('cancelar a corrida do passageiro a bordo aceita o cancelamento das tarefas abertas dele', () => {
    const tasks = [{ task_id: 'd1', type: 'DRIVE_TO', status: 'en_route' as const, is_movement: true, requester_citizen_id: PLAYER, chain_id: null }];
    const d = validate([resolved({ kind: 'CANCEL_TASK', scope: 'current' })], makeSnap({ tasks, aboard }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.cancel).toEqual({ scope: 'current', task_ids: ['d1'] });
  });
});

describe('prompt do classificador', () => {
  it('orienta passageiro a bordo, parada e pressa', async () => {
    const { INTENT_SYSTEM_PROMPT } = await import('../../src/domain/agent/parser/llm/prompt.js');
    expect(INTENT_SYSTEM_PROMPT).toContain('passageiro_a_bordo');
    expect(INTENT_SYSTEM_PROMPT).toContain('Para aqui');
    expect(INTENT_SYSTEM_PROMPT).toContain('urgency "high"');
  });
});

void CARLOS;
void REQUESTER_HOME;
