import { z } from 'zod';

/**
 * Números npwd de NPC.
 *
 * Formato: 10 dígitos sem separador, prefixo `5550` (ex.: `5550100001`). O qbx_core gera
 * o número do jogador como `math.random(100,999) .. math.random(1000000,9999999)`, então
 * o 4º dígito de um número de jogador nunca é 0 e a faixa `5550XXXXXX` não colide.
 *
 * Para mudar o formato: troque NPC_PHONE_PATTERN aqui, o CHECK citizens_npc_phone_format
 * (nova migração) e os números do seed (src/seed/carlos.ts).
 */
export const NPC_PHONE_PATTERN = /^5550\d{6}$/;

export const npcPhoneSchema = z.string().regex(NPC_PHONE_PATTERN, 'número de NPC deve casar com ^5550\\d{6}$');

export function isNpcPhoneNumber(value: string): boolean {
  return NPC_PHONE_PATTERN.test(value);
}
