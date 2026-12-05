// Porta da Fase 5 para os atos políticos (ADR 0010 §5.3, ADR 0011 §4.3, §4.4). O SocialActRules não
// conhece o governo: ele recebe, por injeção, quem lê os fatos (projetos e cargos, para o R-REL-02)
// e quem decide o aceite do lobby (a função S do governo). Sem a porta (LW_GOV_ENABLED=false),
// nenhum projeto nem cargo existe, como antes.
import type { PoolClient } from '../../db.js';
import type { BillFact, SocialObject } from '../agent/index.js';

export interface PoliticalFacts {
  bill(ref: string): BillFact | null;
  office(text: string): { speaker_can_appoint: boolean } | null;
  /** O falante tem mandato de deputado em exercício (a promessa de voto é de quem vota). */
  speaker_is_deputy: boolean;
}

export interface LobbyInput {
  /** O NPC da conversa (o deputado a quem se pede o voto). */
  deputyId: string;
  /** Quem pede (credor do `vote`; devedor do `appoint`, se houver contrapartida). */
  speakerId: string;
  speakerLabel: string;
  bill_ref: string;
  position: 'yes' | 'no' | 'abstain';
  /** Cargo oferecido na mesma mensagem (offer_appointment confirmado e conferido), se houver. */
  offerOffice?: string;
  /** Prefixo das chaves dos compromissos (a chave do ato). */
  key: string;
  causedBy: string;
  eventId: string;
  at: Date;
}

export type LobbyOutcome = 'accepted' | 'refused' | 'not_applicable';

export interface PoliticsPort {
  facts(client: PoolClient, speakerId: string, objects: ReadonlyArray<SocialObject | undefined>): Promise<PoliticalFacts>;
  lobby(client: PoolClient, input: LobbyInput): Promise<LobbyOutcome>;
  /**
   * Pedido político ao deputado (sem ato de lobby): a mesma função S do lobby, só leitura, com o pedido
   * incluído em A. true = a conta dá a posição pedida; null = não se aplica (não é deputado ou o projeto
   * não está em votação).
   */
  voteWouldBe?(client: PoolClient, input: { deputyId: string; bill_ref: string; position: 'yes' | 'no' | 'abstain'; at: Date }): Promise<boolean | null>;
}

// ---------------------------------------------------------------------------------------------
// Medidas do governo nas relações (fonte `politics`, ADR 0010 §4.4; emenda 3 do ADR 0011)
// ---------------------------------------------------------------------------------------------

/** Lei em vigor, decreto, outra mudança fiscal (contingenciamento) ou veto. */
export type PolicyMeasure = 'law' | 'decree' | 'fiscal' | 'veto';

/** O que uma medida fez com os interesses de uma pessoa (o governo calcula; a relação aplica). */
export interface PolicyReaction {
  /** A causa da medida: `fiscal:<id>` ou `bill:<id>:vetoed` (vira o caused_by da entrada do par). */
  cause: string;
  measure: PolicyMeasure;
  /** O personagem político (NPC individualizado e vivo) que sente. */
  subject: string;
  /** O governador em exercício a quem a medida é atribuída; null sem titular. */
  object: string | null;
  /** I da pessoa para a medida, em [−1000, 1000] (o veto já vem com o sinal trocado). */
  impact: number;
  /** Instante virtual da medida (a semana em que entra em vigor, ou o veto). */
  at: Date;
}

export type PolicyEffect = 'benefit' | 'harm' | 'none' | 'no_object' | 'stale';

export interface PolicyReactionsPort {
  /**
   * Reações das medidas ainda não registradas, até `limit` medidas já valendo em `at` (todos os
   * sujeitos de cada uma). `causes` diz quantas medidas vieram.
   */
  pending(client: PoolClient, at: Date, limit: number): Promise<{ causes: number; reactions: PolicyReaction[] }>;
  /** Registra o que cada sujeito sentiu (inclusive nada), na mesma transação da entrada do par. */
  record(client: PoolClient, rows: ReadonlyArray<PolicyReaction & { effect: PolicyEffect }>): Promise<void>;
}
