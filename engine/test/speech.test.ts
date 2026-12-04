import { describe, expect, it } from 'vitest';
import { commandPayloadSchemas, eventPayloadSchemas } from '../src/bridge/contract.js';
import { classifyTone, sanitizeCaption, SPEECH_TONES } from '../src/domain/agent/reply/speech.js';
import { replyCommand } from '../src/agent/DecisionCommitter.js';
import type { Decision } from '../src/domain/agent/validate/types.js';

const dec = (over: Partial<Decision>): Decision => ({
  outcome: 'reply_only',
  reasons: [],
  plan: [],
  reply_facts: {},
  primary_intent: 'SMALL_TALK',
  ...over,
});

describe('classifyTone', () => {
  it('saudação e agradecimento pela conversa fiada', () => {
    expect(classifyTone(dec({}), 'oi Carlos, tudo bem?')).toBe('saudacao');
    expect(classifyTone(dec({}), 'Bom dia!')).toBe('saudacao');
    expect(classifyTone(dec({}), 'valeu pela corrida')).toBe('agradecer');
    expect(classifyTone(dec({}), 'e o tempo hoje?')).toBe('neutro');
  });
  it('aceite concorda; recusa recusa; negociar e esclarecer são neutros', () => {
    expect(classifyTone(dec({ outcome: 'accept', primary_intent: 'DRIVE_TO' }), 'me leva pra casa')).toBe('concordar');
    expect(classifyTone(dec({ outcome: 'decline', primary_intent: 'DRIVE_TO' }), 'me leva')).toBe('recusar');
    expect(classifyTone(dec({ outcome: 'negotiate', primary_intent: 'DRIVE_TO' }), 'me leva')).toBe('neutro');
    expect(classifyTone(dec({ outcome: 'clarify', primary_intent: 'DRIVE_TO' }), 'me leva')).toBe('neutro');
  });
  it('raiva do NPC e pressa recusada mandam no tom, mesmo num aceite', () => {
    const furious = { affection: 'hostile', trust: 'neutral', anger: 'furious', grudge: 'none' } as const;
    const irritated = { affection: 'neutral', trust: 'neutral', anger: 'irritated', grudge: 'none' } as const;
    expect(classifyTone(dec({ reply_facts: { tone: furious } }), 'oi')).toBe('xingar');
    expect(classifyTone(dec({ outcome: 'accept', reply_facts: { tone: irritated } }), 'vem')).toBe('reclamar');
    expect(classifyTone(dec({ outcome: 'accept', rush_request: 'refused' }), 'anda logo')).toBe('reclamar');
  });
  it('todo tom devolvido está na lista do contrato', () => {
    for (const t of ['saudacao', 'concordar', 'recusar', 'agradecer', 'reclamar', 'xingar', 'neutro']) expect(SPEECH_TONES).toContain(t);
  });
});

describe('extensão conversa-presencial: npc.say e canal', () => {
  const ok = { npc_citizen_id: '7f9281d9-7592-4eb6-b7d1-01cd9b44c139', to_citizenid: 'ABC123', text: 'Já tô indo, chefe.', tone: 'concordar' };
  it('npc.say válido; tom desconhecido, texto vazio e citizenid ruim são recusados', () => {
    expect(commandPayloadSchemas['npc.say'].safeParse(ok).success).toBe(true);
    expect(commandPayloadSchemas['npc.say'].safeParse({ ...ok, tone: 'gritar' }).success).toBe(false);
    expect(commandPayloadSchemas['npc.say'].safeParse({ ...ok, text: '  ' }).success).toBe(false);
    expect(commandPayloadSchemas['npc.say'].safeParse({ ...ok, to_citizenid: 'a b' }).success).toBe(false);
    expect(commandPayloadSchemas['npc.say'].safeParse({ ...ok, text: 'x'.repeat(501) }).success).toBe(false);
  });
  it('npc.say não usa citizen_id (não conta como comando físico em voo)', () => {
    expect('citizen_id' in commandPayloadSchemas['npc.say'].shape).toBe(false);
  });
  it('phone.message.inbound aceita channel presencial/sms/ausente e recusa outro', () => {
    const base = { from_citizenid: 'ABC123', from_number: '5551234', to_number: '5550000001', text: 'oi' };
    const s = eventPayloadSchemas['phone.message.inbound'];
    expect(s.safeParse(base).success).toBe(true);
    expect(s.safeParse({ ...base, channel: 'presencial' }).success).toBe(true);
    expect(s.safeParse({ ...base, channel: 'sms' }).success).toBe(true);
    expect(s.safeParse({ ...base, channel: 'grito' }).success).toBe(false);
  });
});

describe('replyCommand', () => {
  const addr = { from_number: '5550000001', to_citizenid: 'ABC123', to_number: '5551234' };
  it('presencial vira npc.say com o tom; sms (ou ausente) vira phone.send_message', () => {
    expect(replyCommand('presencial', 'uuid-npc', addr, 'oi', 'saudacao')).toEqual({
      type: 'npc.say',
      payload: { npc_citizen_id: 'uuid-npc', to_citizenid: 'ABC123', text: 'oi', tone: 'saudacao' },
    });
    expect(replyCommand(undefined, 'uuid-npc', addr, 'oi')).toEqual({ type: 'phone.send_message', payload: { ...addr, text: 'oi' } });
    expect(replyCommand('sms', 'uuid-npc', addr, 'oi').type).toBe('phone.send_message');
  });
});

describe('legenda segura (I1)', () => {
  it('remove códigos ~x~, ~INPUT_...~ e tags <...>, e nunca devolve vazio', () => {
    expect(sanitizeCaption('~r~~h~VOCÊ FOI BANIDO~n~~n~')).toBe('VOCÊ FOI BANIDO');
    expect(sanitizeCaption('aperta ~INPUT_PICKUP~ agora')).toBe('aperta agora');
    expect(sanitizeCaption("oi <font size='99'>tudo</font> bem")).toBe("oi font size='99' tudo /font bem");
    expect(sanitizeCaption('~ ~ <>')).toBe('...');
    // ~ solto de texto legítimo não apaga o que está entre os dois (B-1).
    expect(sanitizeCaption('chego em ~5 min, no máximo ~10')).toBe('chego em 5 min, no máximo 10');
    expect(sanitizeCaption('~r~')).toBe('...');
    expect(sanitizeCaption('sem códigos, ação ok')).toBe('sem códigos, ação ok');
  });

  it('o npc.say do canal presencial sai sanitizado (também com o nome do jogador)', () => {
    const addr = { from_number: '5550000001', to_citizenid: 'ABC123', to_number: '5551234' };
    const r = replyCommand('presencial', 'uuid-npc', addr, 'Fechado, ~r~chefe~s~<b>!', 'concordar');
    expect((r.payload as { text: string }).text).toBe('Fechado, chefe b !');
    expect((r.payload as { text: string }).text).not.toMatch(/[~<>]/);
  });
});

describe('observabilidade do npc.say (B4)', () => {
  it('o log correlaciona npc_citizen_id como citizen_id, sem texto', async () => {
    const { correlationFromPayload } = await import('../src/observability/log-fields.js');
    const id = '11111111-1111-4111-8111-111111111111';
    const c = correlationFromPayload({ npc_citizen_id: id, to_citizenid: 'ABC123', text: 'segredo', tone: 'neutro' });
    expect(c).toEqual({ citizen_id: id, citizenid: 'ABC123' });
  });
});
