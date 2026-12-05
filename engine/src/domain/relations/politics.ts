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
