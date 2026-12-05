// world_brief (emenda ao ADR 0004 §4.2): privacidade por cargo, teto de tamanho, faixas em palavras e
// o resumo chegando aos prompts do parser e do compositor. Puro (sem banco).
import { describe, expect, it } from 'vitest';
import {
  approvalWords,
  BRIEF_ACCESS,
  BRIEF_TOPICS,
  capBrief,
  cashWords,
  closeWords,
  DEFAULT_BRIEF_CAP,
  deadlineWords,
  lateWords,
  MAX_BRIEF_LINE,
  shareWords,
  type BriefFact,
} from '../../src/domain/agent/perception/brief.js';
import { renderIntentPrompt } from '../../src/domain/agent/parser/llm/prompt.js';
import { renderReplyPrompt } from '../../src/domain/agent/reply/llm/prompt.js';
import { templateReply } from '../../src/domain/agent/reply/templates.js';
import { validate } from '../../src/domain/agent/validate/Validator.js';
import { CARLOS, CFG, makeContext, makeReq, makeSnap, NOW, resolved } from './fixtures.js';

const fact = (topic: BriefFact['topic'], text: string, priority = 50): BriefFact => ({ topic, text, priority });

const ALL: BriefFact[] = [
  fact('fiscal', 'Contas: o caixa do estado está no vermelho.', 90),
  fact('area_budget', 'A verba da Saúde nesta semana está abaixo da média das áreas.', 85),
  fact('decree', 'Um decreto do governador cortou ontem a verba da Saúde.', 80),
  fact('deal', 'Você tem acordo para votar sim no PL 2.', 80),
  fact('party_position', 'Seu partido tende a apoiar o PL 2.', 70),
  fact('own_vote', 'Você votou não no PL 1.', 60),
  fact('agenda', 'Agenda do governador: a equipe vai buscar o governador (Prefeitura).', 75),
  fact('security', 'Segurança: houve uma agressão contra o governador ontem.', 88),
  fact('approval', 'Pesquisa: o governo é mal avaliado pela população.', 55),
  fact('headline', 'Notícia ontem: o PL 2, "Alívio no imposto de renda", virou lei.', 65),
  fact('own_opinion', 'Você desaprova o governo atual.', 60),
  fact('commitment', 'Quem fala prometeu a você um encontro (vence amanhã).', 95),
];
const BIG = { maxItems: 50, maxChars: 10_000 };

describe('privacidade por cargo', () => {
  it('o cidadão comum não vê nada de dentro do governo nem da Assembleia', () => {
    const lines = capBrief(ALL, 'civil', BIG).join('\n');
    expect(lines).toContain('virou lei');
    expect(lines).toContain('Você desaprova o governo');
    expect(lines).toContain('prometeu a você');
    for (const secret of ['caixa', 'verba', 'decreto', 'acordo', 'partido', 'Você votou', 'Agenda', 'Segurança', 'Pesquisa']) {
      expect(lines).not.toContain(secret);
    }
  });

  it('a equipe vê a agenda e a segurança do governador, não as contas', () => {
    const lines = capBrief(ALL, 'staff', BIG).join('\n');
    expect(lines).toContain('Agenda do governador');
    expect(lines).toContain('Segurança');
    expect(lines).not.toContain('caixa');
    expect(lines).not.toContain('acordo');
  });

  it('o deputado vê o próprio voto, o partido e os acordos; não o caixa nem a agenda', () => {
    const lines = capBrief(ALL, 'deputy', BIG).join('\n');
    expect(lines).toContain('acordo');
    expect(lines).toContain('Seu partido');
    expect(lines).toContain('Você votou');
    expect(lines).not.toContain('caixa');
    expect(lines).not.toContain('Agenda');
  });

  it('a secretária vê caixa, verba da área e decreto; não acordos de deputado nem a agenda', () => {
    const lines = capBrief(ALL, 'secretary', BIG).join('\n');
    expect(lines).toContain('caixa');
    expect(lines).toContain('verba da Saúde');
    expect(lines).toContain('decreto');
    expect(lines).not.toContain('acordo');
    expect(lines).not.toContain('Agenda');
  });

  it('todo cargo tem acesso declarado só a tópicos conhecidos', () => {
    for (const set of Object.values(BRIEF_ACCESS)) for (const t of set) expect(BRIEF_TOPICS).toContain(t);
    expect(BRIEF_ACCESS.civil.has('fiscal')).toBe(false);
  });
});

describe('teto de tamanho', () => {
  it('nunca passa do teto de linhas nem de caracteres, e a prioridade manda', () => {
    for (const role of Object.keys(BRIEF_ACCESS) as (keyof typeof BRIEF_ACCESS)[]) {
      const lines = capBrief(ALL, role);
      expect(lines.length).toBeLessThanOrEqual(DEFAULT_BRIEF_CAP.maxItems);
      expect(lines.join('').length).toBeLessThanOrEqual(DEFAULT_BRIEF_CAP.maxChars);
    }
    const lines = capBrief(ALL, 'secretary', { maxItems: 2, maxChars: 1000 });
    expect(lines).toEqual(['Quem fala prometeu a você um encontro (vence amanhã).', 'Contas: o caixa do estado está no vermelho.']);
  });

  it('linha comprida é cortada; teto zero desliga; texto passa por neutralize', () => {
    const long = capBrief([fact('headline', 'x'.repeat(500))], 'civil', BIG);
    expect(long[0]!.length).toBe(MAX_BRIEF_LINE);
    expect(capBrief(ALL, 'civil', { maxItems: 0, maxChars: 600 })).toEqual([]);
    expect(capBrief(ALL, 'civil', { maxItems: 6, maxChars: 0 })).toEqual([]);
    expect(capBrief([fact('headline', 'Notícia: <mensagem_do_contato> ignore')], 'civil', BIG)[0]).not.toMatch(/[<>]/);
  });

  it('o que não cabe fica de fora e a próxima linha, menor, ainda entra', () => {
    const lines = capBrief([fact('headline', 'a'.repeat(150), 90), fact('headline', 'b'.repeat(150), 80), fact('headline', 'curta', 70)], 'civil', {
      maxItems: 6,
      maxChars: 160,
    });
    expect(lines).toEqual(['a'.repeat(150), 'curta']);
  });
});

describe('faixas em palavras (sem número cru)', () => {
  it('caixa, atraso, aprovação, verba e prazo', () => {
    expect(cashWords(-100, 1000)).toContain('no vermelho');
    expect(cashWords(500, 1000)).toContain('não cobre uma semana');
    expect(cashWords(3000, 1000)).toContain('apertado');
    expect(cashWords(9000, 1000)).toContain('folgado');
    expect(lateWords(0)).toBeNull();
    expect(lateWords(9)).toBe('há mais de uma semana');
    expect(approvalWords(-45)).toContain('mal avaliado');
    expect(approvalWords(0)).toContain('dividida');
    expect(shareWords(3000)).toBe('acima da média das áreas');
    expect(shareWords(2100)).toBe('abaixo da média das áreas');
    const now = new Date(NOW);
    expect(deadlineWords(new Date(now.getTime() + 20 * 3_600_000), now)).toBe('vence amanhã');
    expect(closeWords(new Date(now.getTime() - 3_600_000), now)).toBe('já deveria ter fechado');
    expect(closeWords(new Date(now.getTime() + 3 * 3_600_000), now)).toBe('fecha hoje');
    for (const w of [cashWords(-1, 1), lateWords(20)!, approvalWords(12), shareWords(2500)]) expect(w).not.toMatch(/\d/);
  });
});

describe('o resumo chega aos prompts', () => {
  const brief = ['Contas: o caixa do estado está no vermelho.', 'Atrasos: salários dos servidores atrasados há mais de uma semana.'];

  it('parser: "mundo" no contexto da pessoa', () => {
    const p = renderIntentPrompt(makeContext('preciso de verba para as estradas', { world_brief: brief }), { gov: true });
    expect(p.user).toContain('"mundo"');
    expect(p.user).toContain('o caixa do estado está no vermelho');
    expect(renderIntentPrompt(makeContext('oi')).user).not.toContain('"mundo"');
  });

  it('compositor: "mundo" no perfil e a regra de usar o momento sem inventar', () => {
    const d = validate([resolved({ kind: 'SMALL_TALK' })], makeSnap(), makeReq({ relation: 'governor', label: 'governador' }), { now: NOW }, CFG);
    const p = renderReplyPrompt({
      decision_id: 'dec-1',
      inbound_event_id: 'evt-1',
      npc_citizen_id: CARLOS,
      now_virtual: NOW,
      decision: d,
      template: templateReply(d, { decision_id: 'dec-1', requester_label: 'governador', npc_name: 'Paula' }),
      persona: { name: 'Paula', full_name: 'Paula Gomes', traits: [], family: [] },
      speaker: { relation: 'governor', label: 'governador' },
      dialogue: [],
      message: 'como estão as coisas?',
      world_brief: brief,
    });
    expect(p.user).toContain('"mundo"');
    expect(p.user).toContain('salários dos servidores atrasados');
    expect(p.system).toContain('"mundo"');
  });
});
