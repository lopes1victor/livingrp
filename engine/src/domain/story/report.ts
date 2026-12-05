import type { PoolClient } from '../../db.js';
import { readPoll } from '../government/panel.js';
import { treasuryAccountId } from '../government/seed.js';
import { getBalance } from '../ledger/index.js';

/**
 * Relatório de transição do P7 (roteiro v1 §4): o que a Helena conta no carro, fala a fala (como gente
 * fala, não linha de planilha). O motor
 * injeta o relatório por StoryServices.transitionReport; este é o básico, com o que o governo do main
 * já tem (caixa e pesquisa). Com o estado quebrado (PR 113), o relatório ganha folha atrasada,
 * fornecedores vencidos e a nota de crédito pela mesma injeção.
 */
export type TransitionReport = (client: PoolClient, at: Date) => Promise<string[]>;

const usd = (cents: number) => {
  const v = Math.round(cents / 100);
  return `${v < 0 ? '-' : ''}$ ${Math.abs(v).toLocaleString('pt-BR')}`;
};

export const basicTransitionReport: TransitionReport = async (client) => {
  const out: string[] = [];
  // O prólogo exige o governo semeado (LW_GOV_ENABLED): a conta do tesouro existe.
  const balance = Number((await getBalance(client, { account_id: await treasuryAccountId(client) })).balance_cents);
  out.push(
    balance < 0
      ? `O caixa está no vermelho: o estado deve ${usd(-balance)} e ainda tem conta para pagar.`
      : `Temos ${usd(balance)} em caixa. Dá para começar, mas não dá para prometer tudo.`,
  );
  const poll = await readPoll(client);
  if (poll.week && poll.overall !== null) {
    const n = poll.overall;
    out.push(
      n > 0
        ? `Na última pesquisa, mais gente aprova do que desaprova: saldo de ${n} pontos. É um crédito, e acaba rápido.`
        : n < 0
          ? `Na última pesquisa, mais gente desaprova do que aprova: saldo de ${n} pontos. O senhor começa devendo.`
          : 'Na última pesquisa o povo ficou dividido, meio a meio. Qualquer passo agora pesa.',
    );
  }
  return out;
};
