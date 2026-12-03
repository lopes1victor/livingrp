import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { commandPayloadSchemas, commandResultDataSchemas, eventPayloadSchemas } from '../src/bridge/contract.js';
import {
  COMMAND_FIELDS,
  EVENT_FIELDS,
  RESULT_DATA_FIELDS,
  maskCommandPayload,
  maskCommandResult,
  maskEventPayload,
  maskPlayer,
  maskSettlementDescription,
  maskTaskParams,
  type FieldPolicy,
} from '../src/http/admin/privacy.js';

function keysOf(schema: z.ZodType): string[] {
  const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape;
  if (!shape) throw new Error('schema sem shape (esperado z.object)');
  return Object.keys(shape).sort();
}

function checkCoverage(schemas: Record<string, z.ZodType>, policies: Record<string, FieldPolicy>) {
  // Todo tipo do contrato tem política, e nenhuma política sobra.
  expect(Object.keys(policies).sort()).toEqual(Object.keys(schemas).sort());
  for (const [type, schema] of Object.entries(schemas)) {
    const policy = policies[type]!;
    const decided = [...policy.show, ...policy.hide].sort();
    // Cada campo do schema está em exatamente uma lista (campo novo no contrato quebra aqui).
    expect(decided, `${type}: show+hide = campos do contrato`).toEqual(keysOf(schema));
    expect(new Set(decided).size, `${type}: campo nas duas listas`).toBe(decided.length);
  }
}

describe('allowlist do painel x schemas do contrato', () => {
  it('eventos: todo campo de todo tipo tem decisão', () => checkCoverage(eventPayloadSchemas, EVENT_FIELDS));
  it('comandos: todo campo de todo tipo tem decisão', () => checkCoverage(commandPayloadSchemas, COMMAND_FIELDS));
  it('data dos resultados: todo campo de todo tipo tem decisão', () =>
    // `uncertain` vem do spread uncertainFlag e faz parte do shape.
    checkCoverage(commandResultDataSchemas, RESULT_DATA_FIELDS));

  it('campos de pessoa ficam fora do show', () => {
    expect(EVENT_FIELDS['player.loaded'].hide).toEqual(expect.arrayContaining(['name', 'phone_number']));
    expect(EVENT_FIELDS['phone.message.inbound'].hide).toEqual(expect.arrayContaining(['text', 'from_number', 'to_number']));
    expect(COMMAND_FIELDS['phone.send_message'].hide).toEqual(expect.arrayContaining(['text', 'to_number']));
  });
});

describe('máscara', () => {
  it('nome do personagem e telefone em player.loaded; campo futuro mascarado', () => {
    const out = maskEventPayload('player.loaded', {
      citizenid: 'ABC123',
      name: 'Joana Personagem',
      phone_number: '4155550199',
      coords: { x: 1, y: 2, z: 3 },
      voice_transcript: 'alô, quem fala?',
    }) as Record<string, unknown>;
    expect(out).toEqual({
      citizenid: 'ABC123',
      name: '[oculto: 16 caracteres]',
      phone_number: '•••99',
      coords: { x: 1, y: 2, z: 3 },
      voice_transcript: '[oculto: 15 caracteres]',
    });
  });

  it('tipo desconhecido: tudo mascarado', () => {
    expect(maskEventPayload('voice.transcript', { text: 'oi', citizenid: 'X' })).toEqual({ text: '[oculto: 2 caracteres]', citizenid: '[oculto: 1 caracteres]' });
    expect(maskCommandPayload('npc.speak', { line: 'olá' })).toEqual({ line: '[oculto: 3 caracteres]' });
  });

  it('detail: só código conhecido (lista fechada) aparece; texto com cara de código não', () => {
    expect(maskEventPayload('npc.entity.state', { state: 'stuck', detail: 'recover:3:skipped' })).toMatchObject({ detail: 'recover:3:skipped' });
    expect(maskEventPayload('npc.entity.state', { state: 'stuck', detail: 'route_blocked' })).toMatchObject({ detail: 'route_blocked' });
    expect(maskCommandResult('npc.materialize', { status: 'failed', detail: 'spawn_error:vehicle' })).toMatchObject({ detail: 'spawn_error:vehicle' });
    // Ataque do revisor: snake_case com sufixo, mas fora da lista.
    expect(maskEventPayload('npc.entity.state', { detail: 'marcela_quintanilha:minha_senha_1234' })).toMatchObject({
      detail: expect.stringMatching(/^\[oculto/),
    });
    expect(maskCommandResult('npc.materialize', { status: 'failed', detail: 'spawn_error:marcela' })).toMatchObject({
      detail: expect.stringMatching(/^\[oculto/),
    });
    // reason do player.dropped (texto do cliente FiveM) e do dinheiro: sempre mascarado, mesmo com cara de código.
    expect(maskEventPayload('player.dropped', { citizenid: 'ABC', reason: 'player_offline' })).toEqual({ citizenid: 'ABC', reason: '[oculto: 14 caracteres]' });
    expect(maskCommandPayload('money.pay_player', { citizenid: 'ABC', reason: 'salario' })).toMatchObject({ reason: '[oculto: 7 caracteres]' });
    expect(maskEventPayload('npc.entity.state', { state: 'FAILED', detail: { msg: 'x' } })).toMatchObject({ detail: '[oculto]' });
    const result = maskCommandResult('money.pay_player', {
      status: 'rejected',
      detail: 'player_offline',
      data: { paid: false, nome: 'Joana' },
      reported_at: '2026-01-01T00:00:00Z',
      source: 'bridge',
    });
    expect(result).toEqual({
      status: 'rejected',
      detail: 'player_offline',
      data: { paid: false, nome: '[oculto: 5 caracteres]' },
      reported_at: '2026-01-01T00:00:00Z',
      source: 'bridge',
    });
    expect(maskCommandResult('money.pay_player', { status: 'failed', detail: 'Joana saiu do servidor' })).toMatchObject({
      detail: '[oculto: 22 caracteres]',
    });
  });

  it('parâmetros de tarefa: nome do solicitante e contato mascarados', () => {
    expect(maskTaskParams({ requester_citizen_id: 'u', requester_label: 'Joana', contact: { number: '4155550199' }, eta_minutes: 5 })).toEqual({
      requester_citizen_id: 'u',
      requester_label: '[oculto: 5 caracteres]',
      contact: '[oculto]',
      eta_minutes: 5,
    });
  });

  it('liquidação no extrato perde citizenid e motivo', () => {
    expect(maskSettlementDescription('charge_player QBX00001: corrida da Joana')).toBe('charge_player [oculto]');
    expect(maskSettlementDescription('abertura de conta do sistema')).toBe('abertura de conta do sistema');
  });

  it('maskPlayer só toca jogador', () => {
    const npc = { kind: 'npc', first_name: 'Carlos', phone_number: '5550100001' };
    expect(maskPlayer(npc)).toBe(npc);
    expect(maskPlayer({ kind: 'player', first_name: 'Joana', display_name: 'Joana P', phone_number: '4155550199', id: 'x' })).toEqual({
      kind: 'player',
      first_name: '[oculto: 5 caracteres]',
      display_name: 'jogador (oculto)',
      phone_number: '•••99',
      id: 'x',
    });
  });
});
