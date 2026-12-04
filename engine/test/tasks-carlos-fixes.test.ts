// Máquina de estados e âncora: correções do teste ao vivo (bugs 14, 15, 16). Puro, sem banco.
import { describe, expect, it } from 'vitest';
import { noticeText } from '../src/tasks/notices.js';
import { pushAnchor } from '../src/tasks/anchor.js';
import { transition, type CommandResultSignal, type TaskView } from '../src/tasks/stateMachine.js';

const cfg = { maxAttempts: 3 };
const view = (over: Partial<TaskView> = {}): TaskView => ({ type: 'PICKUP_PLAYER', status: 'en_route', attempts: 0, physical: 'none', ...over });
const result = (command: CommandResultSignal['command'], status: CommandResultSignal['status'], detail: string | null = null): CommandResultSignal => ({
  kind: 'command_result',
  command,
  status,
  detail,
  data: {},
});
const notices = (r: ReturnType<typeof transition>) => ('effects' in r ? r.effects.filter((e) => e.kind === 'notice').map((e) => (e as { notice: string }).notice) : []);

describe('bug 15: falha física avisa o jogador', () => {
  it('materialize esgotado (no_hidden_spawn) falha com aviso failed_no_spawn', () => {
    const r = transition(view({ attempts: 2, physical: 'materialize_sent' }), result('npc.materialize', 'failed', 'no_hidden_spawn'), cfg);
    expect('steps' in r && r.steps).toEqual(['failed']);
    expect(notices(r)).toEqual(['failed_no_spawn']);
  });

  it('materialize com tentativas sobrando só tenta de novo, sem aviso', () => {
    const r = transition(view({ attempts: 0, physical: 'materialize_sent' }), result('npc.materialize', 'failed', 'no_hidden_spawn'), cfg);
    expect(notices(r)).toEqual([]);
  });

  it('drive_to failed/rejected/prazo/timeout avisam falha genérica', () => {
    const t = view({ physical: 'materialized' });
    expect(notices(transition(t, result('npc.drive_to', 'rejected', 'invalid_state'), cfg))).toEqual(['failed_generic']);
    expect(notices(transition(t, result('npc.drive_to', 'failed', 'deadline'), cfg))).toEqual(['failed_generic']);
    expect(notices(transition(t, { kind: 'deadline' }, cfg))).toEqual(['failed_generic']);
    expect(notices(transition(t, { kind: 'entity', state: 'vehicle_destroyed' }, cfg))).toEqual(['failed_generic']);
  });

  it('stuck definitivo mantém só o aviso próprio (não duplica)', () => {
    const r = transition(view({ attempts: 2, physical: 'materialized' }), result('npc.drive_to', 'failed', 'stuck'), cfg);
    expect(notices(r)).toEqual(['stuck_failed']);
  });

  it('cancelamento e no-show não ganham aviso de falha genérica', () => {
    expect(notices(transition(view({ physical: 'materialized' }), { kind: 'cancel', reason: 'requester_cancel' }, cfg))).toEqual([]);
    expect(notices(transition(view({ status: 'in_progress', physical: 'materialized' }), { kind: 'command_result', command: 'npc.wait_for_player', status: 'ok', detail: null, data: { entered: false } }, cfg))).toEqual(['no_show']);
  });

  it('tarefa de aviso (NOTIFY_CONTACT) não gera aviso de falha de deslocamento', () => {
    const r = transition(view({ type: 'NOTIFY_CONTACT', status: 'in_progress', contactKind: 'player' }), { kind: 'deadline' }, cfg);
    expect(notices(r)).toEqual([]);
  });

  it('os textos novos existem e citam o rótulo', () => {
    expect(noticeText('failed_no_spawn', { requester_label: 'chefe' })).toContain('chefe');
    expect(noticeText('failed_generic', { requester_label: 'chefe' })).toContain('chefe');
  });
});

describe('bug 14: desceu o passageiro', () => {
  it('player_left_vehicle do DRIVE_TO conclui, grava a posição, avisa "liberado" e apaga a entidade', () => {
    const r = transition(view({ type: 'DRIVE_TO', status: 'in_progress', physical: 'materialized' }), { kind: 'entity', state: 'player_left_vehicle' }, cfg);
    expect('steps' in r && r.steps).toEqual(['completed']);
    expect('effects' in r && r.effects.map((e) => e.kind)).toEqual(['end_position', 'notice', 'dematerialize']);
    expect(notices(r)).toEqual(['ride_done']);
  });

  it('o aviso fala em ter deixado o passageiro', () => {
    expect(noticeText('ride_done', { requester_label: 'chefe', place_label: 'a Prefeitura' })).toContain('Deixei você em a Prefeitura');
  });
});

describe('bug 8: aviso de chegada ensina a embarcar', () => {
  it('pickup_arrived cita Alt e "Entrar como passageiro"', () => {
    const t = noticeText('pickup_arrived', { requester_label: 'chefe', place_label: 'a Prefeitura' });
    expect(t).toContain('Alt');
    expect(t).toContain('Entrar como passageiro');
    expect(t).toContain('Cheguei');
  });

  it('o PICKUP que chega avisa pela máquina de estados', () => {
    const r = transition(view({ physical: 'materialized' }), { kind: 'entity', state: 'arrived' }, cfg);
    expect(notices(r)).toEqual(['pickup_arrived']);
  });
});

describe('bug 16: âncora de materialização', () => {
  const player = { x: 0, y: 0, z: 30 };
  const band = { minM: 150, maxM: 330 };

  it('âncora a 110 m do jogador (caso do teste) vai para 150 m, na mesma direção', () => {
    const a = pushAnchor({ x: 0, y: 110, z: 30 }, player, band);
    expect(Math.hypot(a.x - player.x, a.y - player.y)).toBeCloseTo(150, 5);
    expect(a.x).toBeCloseTo(0, 5);
    expect(a.y).toBeGreaterThan(0);
  });

  it('dentro da faixa não muda', () => {
    expect(pushAnchor({ x: 200, y: 0, z: 5 }, player, band)).toEqual({ x: 200, y: 0, z: 5 });
  });

  it('longe demais volta para o máximo', () => {
    const a = pushAnchor({ x: 1000, y: 0, z: 5 }, player, band);
    expect(a.x).toBeCloseTo(330, 5);
  });

  it('em cima do jogador usa um eixo fixo, sem NaN', () => {
    const a = pushAnchor({ x: 0, y: 0, z: 5 }, player, band);
    expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
    expect(Math.hypot(a.x, a.y)).toBeCloseTo(150, 5);
  });
});
