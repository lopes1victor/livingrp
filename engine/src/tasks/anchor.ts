// Âncora de materialização (bug 16): a ponte só cria o NPC escondido, a pelo menos
// lw_npc_min_spawn_m do jogador e a no máximo lw_npc_max_spawn_m. A posição lógica do NPC pode estar
// colada no jogador (fim da corrida anterior) ou muito longe; o motor empurra a âncora para dentro
// da faixa, ao longo da reta jogador → posição lógica (a ponte então escolhe um nó de estrada escondido
// perto dela). Função pura.
import type { Xyz } from '../domain/citizens/index.js';

export interface AnchorBand {
  minM: number;
  maxM: number;
}

/**
 * Prontidão (Task F): o ponto mais perto possível do jogador dentro da faixa escondida, ou seja, a
 * `band.minM` na reta jogador → NPC (a ponte escolhe o nó de rua fora da vista perto dele).
 */
export function nearestAnchor(npc: Xyz, player: Xyz, band: AnchorBand): Xyz {
  const dx = npc.x - player.x;
  const dy = npc.y - player.y;
  const d = Math.hypot(dx, dy);
  const ux = d < 1e-6 ? 1 : dx / d;
  const uy = d < 1e-6 ? 0 : dy / d;
  return { x: player.x + ux * band.minM, y: player.y + uy * band.minM, z: npc.z };
}

export function pushAnchor(npc: Xyz, player: Xyz, band: AnchorBand): Xyz {
  const dx = npc.x - player.x;
  const dy = npc.y - player.y;
  const d = Math.hypot(dx, dy);
  if (d >= band.minM && d <= band.maxM) return { ...npc };
  const target = Math.min(band.maxM, Math.max(band.minM, d));
  // Colado no jogador: sem direção conhecida, usa o eixo x (a ponte escolhe o nó de via).
  const ux = d < 1e-6 ? 1 : dx / d;
  const uy = d < 1e-6 ? 0 : dy / d;
  return { x: player.x + ux * target, y: player.y + uy * target, z: npc.z };
}
