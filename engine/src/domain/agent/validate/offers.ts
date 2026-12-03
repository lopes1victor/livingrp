// Ofertas pendentes (ADR 0004, emenda de ofertas): toda decisão `negotiate` grava uma oferta
// (id, tipo, valor, unidade, expiração). Só vale a MAIS RECENTE do NPC com aquele jogador: ao
// gravar a nova, as anteriores ficam `superseded`. O "sim" resolve exatamente essa, pelo tipo.
// Aqui só a interface e a versão em memória; o C3 grava no banco (com lock por NPC, `resolve`
// na mesma transação do commit e UNIQUE(offer_id) no contrato — pendências registradas no PR).
import type { PendingOffer } from './types.js';

export type OfferAnswer = 'yes' | 'no' | 'superseded';

export interface PendingOfferStore {
  /** Registra (idempotente por id) a oferta e marca as anteriores do par NPC↔jogador como `superseded`. */
  save(offer: PendingOffer): Promise<void>;
  /** Ofertas abertas entre o NPC e o solicitante (no máximo uma; pode estar expirada). */
  open(npcCitizenId: string, requesterCitizenId: string): Promise<PendingOffer[]>;
  /** Encerra a oferta (resposta do jogador). Idempotente. */
  resolve(offerId: string, answer: 'yes' | 'no'): Promise<void>;
}

export class InMemoryPendingOfferStore implements PendingOfferStore {
  private readonly offers = new Map<string, PendingOffer & { answer?: OfferAnswer }>();

  async save(offer: PendingOffer): Promise<void> {
    if (this.offers.has(offer.id)) return;
    for (const o of this.offers.values()) {
      if (!o.answer && o.npc_citizen_id === offer.npc_citizen_id && o.requester_citizen_id === offer.requester_citizen_id) {
        o.answer = 'superseded';
      }
    }
    this.offers.set(offer.id, { ...offer });
  }

  async open(npcCitizenId: string, requesterCitizenId: string): Promise<PendingOffer[]> {
    return [...this.offers.values()]
      .filter((o) => !o.answer && o.npc_citizen_id === npcCitizenId && o.requester_citizen_id === requesterCitizenId)
      .map(({ answer: _answer, ...o }) => o);
  }

  async resolve(offerId: string, answer: 'yes' | 'no'): Promise<void> {
    const o = this.offers.get(offerId);
    if (o && !o.answer) o.answer = answer;
  }

  /** Para testes/auditoria. */
  answerOf(offerId: string): OfferAnswer | undefined {
    return this.offers.get(offerId)?.answer;
  }
}
