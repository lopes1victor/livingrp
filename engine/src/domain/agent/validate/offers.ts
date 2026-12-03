// Ofertas pendentes (decisão da guardiã, revisão 2 do #17): o NPC propõe um valor, o motor
// grava a oferta (id, valor, unidade, expiração) e o aceite só acontece num turno seguinte em
// que o jogador confirma. Aqui só a interface e a versão em memória; o C3 grava no banco.
import type { PendingOffer } from './types.js';

export interface PendingOfferStore {
  /** Registra (idempotente por id) a oferta de uma Decision `negotiate`. */
  save(offer: PendingOffer): Promise<void>;
  /** Ofertas ainda não respondidas entre o NPC e o solicitante (inclusive expiradas). */
  open(npcCitizenId: string, requesterCitizenId: string): Promise<PendingOffer[]>;
  /** Encerra a oferta (resposta do jogador). Idempotente. */
  resolve(offerId: string, answer: 'yes' | 'no'): Promise<void>;
}

export class InMemoryPendingOfferStore implements PendingOfferStore {
  private readonly offers = new Map<string, PendingOffer & { answer?: 'yes' | 'no' }>();

  async save(offer: PendingOffer): Promise<void> {
    if (!this.offers.has(offer.id)) this.offers.set(offer.id, { ...offer });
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
}
