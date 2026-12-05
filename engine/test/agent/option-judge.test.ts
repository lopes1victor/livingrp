// Juiz da escolha da história por voz (LlmOptionJudge) com cliente FALSO: nenhuma chamada de rede e
// nenhuma chave real. A voz recebe o juiz da raiz de composição (createOptionJudge, ARC-01).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InMemoryAiBudget } from '../../src/domain/agent/budget/AiBudget.js';
import { createOptionJudge } from '../../src/domain/agent/parser/factory.js';
import type { LlmMessagesClient } from '../../src/domain/agent/parser/llm/LlmIntentParser.js';
import { LlmOptionJudge } from '../../src/domain/agent/parser/llm/LlmOptionJudge.js';
import type { OptionJudge } from '../../src/voice/match.js';

const PRICES = { inputPerMTokUsd: 1, outputPerMTokUsd: 5, cacheReadPerMTokUsd: 0.1 };
const ON = {
  LW_LLM_ENABLED: 'true',
  LW_LLM_MODEL: 'modelo-ficticio-de-teste',
  LW_LLM_PRICE_IN_PER_MTOK_USD: '1',
  LW_LLM_PRICE_OUT_PER_MTOK_USD: '5',
  LW_AI_MONTHLY_BUDGET_USD: '10',
};
const OPTIONS = [
  { id: 'obras', label: 'Obras (prioridade: infraestrutura)' },
  { id: 'contas', label: 'Contas em dia (orçamento mais apertado)' },
];
const CITIZEN = '10000000-0000-4000-8000-000000000001';
const log = { warn: vi.fn() };

function response(value: unknown) {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'modelo-ficticio-de-teste',
    content: [],
    stop_reason: 'end_turn',
    usage: { input_tokens: 120, output_tokens: 12, cache_read_input_tokens: null, cache_creation_input_tokens: null },
    parsed_output: value,
  };
}

function setup(impl: () => Promise<unknown>) {
  const budget = new InMemoryAiBudget({ tokensPerNpcPerDay: 0, monthlyTokens: 0, monthlyMicroUsd: 0, prices: PRICES });
  const parse = vi.fn(impl);
  const client = { messages: { parse } } as unknown as LlmMessagesClient;
  const judge = createOptionJudge({ env: ON, log, budget, client });
  return { judge: judge!, parse, budget };
}

beforeAll(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('chamada de rede proibida nos testes');
  });
});
afterAll(() => {
  vi.restoreAllMocks();
});

describe('juiz da escolha por voz (LLM)', () => {
  it('só existe com o LLM ligado, cliente e orçamento; serve como o juiz da voz', () => {
    const budget = new InMemoryAiBudget({ tokensPerNpcPerDay: 0, monthlyTokens: 0, monthlyMicroUsd: 0, prices: PRICES });
    const client = { messages: { parse: vi.fn() } } as unknown as LlmMessagesClient;
    expect(createOptionJudge({ env: {}, log, budget, client })).toBeNull();
    expect(createOptionJudge({ env: ON, log, budget })).toBeNull();
    expect(createOptionJudge({ env: ON, log, client })).toBeNull();
    const judge: OptionJudge | null = createOptionJudge({ env: ON, log, budget, client });
    expect(judge).toBeInstanceOf(LlmOptionJudge);
  });

  it('devolve a opção da cena com a confiança; rótulo sem o parêntese no prompt; opção de fora vira nenhuma', async () => {
    const { judge, parse } = setup(async () => response({ ok: true, value: { option: 'contas', confidence: 0.8 } }));
    expect(await judge.judge({ text: 'pôr ordem no caixa', options: OPTIONS, citizenId: CITIZEN, title: 'Prioridade' })).toEqual({ option: 'contas', confidence: 0.8, by: 'llm' });
    const user = JSON.parse((parse.mock.calls[0] as unknown as [{ messages: Array<{ content: string }> }])[0].messages[0]!.content);
    expect(user).toEqual({ escolha: 'Prioridade', opcoes: [{ id: 'obras', texto: 'Obras' }, { id: 'contas', texto: 'Contas em dia' }], fala: 'pôr ordem no caixa' });

    const other = setup(async () => response({ ok: true, value: { option: 'inventada', confidence: 0.9 } }));
    expect(await other.judge.judge({ text: 'x', options: OPTIONS, citizenId: CITIZEN })).toEqual({ option: null, confidence: 0, by: 'llm' });
  });

  it('sem cidadão não chama o LLM; erro ou JSON inválido dá null (ficam as regras)', async () => {
    const none = setup(async () => response({ ok: true, value: { option: 'obras', confidence: 1 } }));
    expect(await none.judge.judge({ text: 'obras', options: OPTIONS, citizenId: null })).toBeNull();
    expect(none.parse).not.toHaveBeenCalled();

    const bad = setup(async () => response({ ok: false }));
    expect(await bad.judge.judge({ text: 'obras', options: OPTIONS, citizenId: CITIZEN })).toBeNull();

    const broken = setup(async () => {
      throw new Error('falhou');
    });
    expect(await broken.judge.judge({ text: 'obras', options: OPTIONS, citizenId: CITIZEN })).toBeNull();
    expect(log.warn).toHaveBeenCalled();
  });

  it('JSON inválido repetido abre o circuito: o LLM para de ser chamado', async () => {
    const bad = setup(async () => response({ ok: false }));
    for (let i = 0; i < 12; i++) expect(await bad.judge.judge({ text: 'obras', options: OPTIONS, citizenId: CITIZEN })).toBeNull();
    expect(bad.parse.mock.calls.length).toBeGreaterThan(0);
    expect(bad.parse.mock.calls.length).toBeLessThan(12);
  });
});
