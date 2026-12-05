// Agenda do governador (ADR 0018 §2.1 a §2.3): leitura do pedido, decisão do NPC, horário e falas.
// Funções puras, sem banco.
import { describe, expect, it } from 'vitest';
import { answerOf, hasWhen, isCancel, isMeetingRequest, normalize, parseWhen, requestedAt } from '../src/domain/government/agenda/lexicon.js';
import {
  answerOfScore,
  meetingTerms,
  missedMemory,
  missedText,
  nextFreeSlot,
  panelWhen,
  planMeeting,
  proposalExpiry,
  reminderText,
  replyText,
  slotProblem,
  whenWords,
} from '../src/domain/government/agenda/rules.js';

// Terça, 12/01/2027, 10h (hora do mundo).
const NOW = new Date('2027-01-12T10:00:00.000Z');
const at = (iso: string) => new Date(`${iso}:00.000Z`);

describe('leitura do pedido', () => {
  it('normaliza acento, caixa e pontuação', () => {
    expect(normalize('  Reunião  às 15H, AMANHÃ! ')).toBe('reuniao as 15h amanha');
  });

  it('reconhece o pedido de reunião, e não o que não é', () => {
    for (const t of [
      'Vamos marcar uma reunião?',
      'preciso de uma reunião com você amanhã às 15h',
      'podemos ter um encontro na quinta?',
      'queria agendar uma audiência',
      'venha ao palácio amanhã de manhã',
      'passa no gabinete às 16h',
    ]) {
      expect(isMeetingRequest(t), t).toBe(true);
    }
    for (const t of ['bom dia, tudo bem?', 'a reunião de ontem foi boa', 'desmarca a reunião', 'vem me buscar no aeroporto']) {
      expect(isMeetingRequest(t), t).toBe(false);
    }
  });

  it('desmarcar: com o substantivo ou sem ele', () => {
    expect(isCancel('desmarca a reunião, por favor')).toEqual({ cancel: true, noun: true });
    expect(isCancel('vou ter que cancelar')).toEqual({ cancel: true, noun: false });
    expect(isCancel('oi')).toEqual({ cancel: false, noun: false });
  });

  it('sim e não à proposta do NPC', () => {
    expect(answerOf('Pode ser!')).toBe('yes');
    expect(answerOf('fechado')).toBe('yes');
    expect(answerOf('não, melhor não')).toBe('no');
    expect(answerOf('esquece')).toBe('no');
    expect(answerOf('como está a pasta?')).toBeNull();
  });

  it('dia e hora relativos à hora virtual', () => {
    expect(parseWhen('amanhã às 15h', NOW)).toEqual({ day: at('2027-01-13T00:00'), minutes: 15 * 60 });
    expect(parseWhen('depois de amanhã 9h30', NOW)).toEqual({ day: at('2027-01-14T00:00'), minutes: 9 * 60 + 30 });
    expect(parseWhen('hoje às 4 da tarde', NOW)).toEqual({ day: at('2027-01-12T00:00'), minutes: 16 * 60 });
    expect(parseWhen('ao meio-dia', NOW)).toEqual({ minutes: 12 * 60 });
    expect(parseWhen('amanhã de manhã', NOW)).toEqual({ day: at('2027-01-13T00:00'), period: 'morning' });
    // Terça: "terça" é a da semana que vem; "sexta", a desta.
    expect(parseWhen('na terça', NOW)).toEqual({ day: at('2027-01-19T00:00') });
    expect(parseWhen('sexta às 14:00', NOW)).toEqual({ day: at('2027-01-15T00:00'), minutes: 14 * 60 });
    expect(parseWhen('vamos marcar uma reunião', NOW)).toEqual({});
    expect(hasWhen(parseWhen('vamos marcar uma reunião', NOW))).toBe(false);
    expect(hasWhen(parseWhen('à tarde', NOW))).toBe(true);
  });

  it('o instante pedido: hora sem dia passada vai para amanhã; só o dia fica sem instante', () => {
    expect(requestedAt(parseWhen('às 15h', NOW), NOW)).toEqual(at('2027-01-12T15:00'));
    expect(requestedAt(parseWhen('às 9h', NOW), NOW)).toEqual(at('2027-01-13T09:00'));
    expect(requestedAt(parseWhen('amanhã à tarde', NOW), NOW)).toEqual(at('2027-01-13T15:00'));
    expect(requestedAt(parseWhen('na sexta', NOW), NOW)).toBeNull();
  });
});

describe('decisão do NPC (§2.2)', () => {
  it('cargo, relação, interesse e lealdade somam o escore, em inteiros', () => {
    expect(meetingTerms({ role: 'secretary', regard: 'neutral', impact_sum: 0, loyalty: 50 })).toEqual({ role: 300, regard: 0, interest: 0, loyalty: 0, score: 300 });
    expect(meetingTerms({ role: 'vice_governor', regard: 'good', impact_sum: 101, loyalty: 60 })).toEqual({ role: 250, regard: 250, interest: 50, loyalty: 40, score: 590 });
    expect(meetingTerms({ role: 'deputy', bloc: 'outside', regard: 'bad', impact_sum: -2000, loyalty: 0 }).score).toBe(-100 - 450 - 300 - 200);
    expect(meetingTerms({ role: 'deputy', bloc: 'base', regard: 'neutral', impact_sum: -1, loyalty: 50 }).interest).toBe(0);
  });

  it('o escore vira aceita, depois ou recusa', () => {
    expect(answerOfScore(-1)).toBe('refuse');
    expect(answerOfScore(0)).toBe('later');
    expect(answerOfScore(249)).toBe('later');
    expect(answerOfScore(250)).toBe('accept');
  });
});

describe('horário (§2.3)', () => {
  it('o que impede o horário', () => {
    expect(slotProblem(at('2027-01-12T09:00'), NOW, [])).toBe('past');
    expect(slotProblem(at('2027-01-12T10:30'), NOW, [])).toBe('too_soon');
    expect(slotProblem(at('2027-01-27T10:30'), NOW, [])).toBe('too_far');
    expect(slotProblem(at('2027-01-12T20:00'), NOW, [])).toBe('off_hours');
    expect(slotProblem(at('2027-01-12T15:15'), NOW, [])).toBe('off_grid');
    expect(slotProblem(at('2027-01-12T15:00'), NOW, [at('2027-01-12T15:30')])).toBe('busy');
    expect(slotProblem(at('2027-01-12T15:00'), NOW, [at('2027-01-12T16:00')])).toBeNull();
  });

  it('o próximo horário livre pula a noite e o ocupado', () => {
    expect(nextFreeSlot(at('2027-01-12T19:40'), NOW, [])).toEqual(at('2027-01-13T08:00'));
    expect(nextFreeSlot(at('2027-01-12T15:00'), NOW, [at('2027-01-12T15:00')])).toEqual(at('2027-01-12T16:00'));
    expect(nextFreeSlot(at('2027-01-12T10:10'), NOW, [])).toEqual(at('2027-01-12T11:00'));
  });

  it('aceita com hora válida marca; com hora ruim, propõe outra; depois, empurra 24 horas; recusa não marca', () => {
    const tomorrow3 = at('2027-01-13T15:00');
    expect(planMeeting('accept', { requested: tomorrow3, day: null }, NOW, [])).toEqual({ status: 'scheduled', at: tomorrow3, counter: false });
    expect(planMeeting('accept', { requested: at('2027-01-12T22:00'), day: null }, NOW, [])).toEqual({ status: 'proposed', at: at('2027-01-13T08:00'), counter: true, why: 'off_hours' });
    expect(planMeeting('later', { requested: at('2027-01-12T15:00'), day: null }, NOW, [])).toEqual({ status: 'proposed', at: at('2027-01-13T10:00'), counter: true, why: 'later' });
    expect(planMeeting('later', { requested: at('2027-01-14T15:00'), day: null }, NOW, [])).toEqual({ status: 'scheduled', at: at('2027-01-14T15:00'), counter: false });
    expect(planMeeting('refuse', { requested: tomorrow3, day: null }, NOW, [])).toEqual({ status: 'declined', counter: false });
    // Sem hora: duas horas à frente; só o dia: a partir das 8h desse dia.
    expect(planMeeting('accept', { requested: null, day: null }, NOW, [])).toEqual({ status: 'proposed', at: at('2027-01-12T12:00'), counter: false });
    expect(planMeeting('accept', { requested: null, day: at('2027-01-15T00:00') }, NOW, [])).toEqual({ status: 'proposed', at: at('2027-01-15T08:00'), counter: false });
  });

  it('proposta expira em 6 horas ou na hora proposta, o que vier antes', () => {
    expect(proposalExpiry(NOW, at('2027-01-13T10:00'))).toEqual(at('2027-01-12T16:00'));
    expect(proposalExpiry(NOW, at('2027-01-12T12:00'))).toEqual(at('2027-01-12T12:00'));
  });
});

describe('falas (template)', () => {
  it('quando, em palavras e no painel', () => {
    expect(whenWords(at('2027-01-12T15:00'), NOW)).toBe('hoje às 15h');
    expect(whenWords(at('2027-01-13T12:00'), NOW)).toBe('amanhã ao meio-dia');
    expect(whenWords(at('2027-01-15T09:30'), NOW)).toBe('na sexta (15/01) às 9h30');
    expect(whenWords(at('2027-01-16T09:00'), NOW)).toBe('no sábado (16/01) às 9h');
    expect(panelWhen(at('2027-01-15T09:30'))).toBe('sex 15/01 09:30');
  });

  it('trata pelo sexo do cadastro do governador', () => {
    expect(replyText('scheduled', { sex: 'f', at: at('2027-01-13T15:00'), now: NOW })).toBe('Combinado, governadora. Estarei no gabinete do palácio amanhã às 15h.');
    expect(replyText('proposed', { sex: 'm', at: at('2027-01-12T12:00'), now: NOW })).toBe('Posso hoje ao meio-dia, no gabinete do palácio. Fica bom para o senhor?');
    expect(replyText('refused', { now: NOW })).toBe('Agora não vejo como, governador. Fica para outra ocasião.');
    expect(reminderText({ sex: 'f', at: at('2027-01-12T15:00'), now: NOW })).toBe('Governadora, lembrando: nossa reunião é hoje às 15h, no gabinete do palácio.');
    expect(missedText({ sex: 'f' })).toBe('Esperei no gabinete do palácio, governadora, e a senhora não apareceu.');
    expect(missedMemory({ sex: null, at: at('2027-01-12T15:00') })).toBe('O governador marcou uma reunião comigo no palácio às 15h e não apareceu.');
  });
});
