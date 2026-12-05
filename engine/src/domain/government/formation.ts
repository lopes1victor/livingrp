import type { Xyz } from '../citizens/index.js';

/**
 * Comboio do governador em formação (F5-18, fase B; LW_GOV_CONVOY_FORMATION_ENABLED). Regras puras.
 *
 * Ordem na rua, da frente para trás: viatura da PM (giroflex ligado, sirene muda), SUV da frente,
 * carro oficial (o motorista, que dita o caminho e o ritmo), SUV de trás. A verba decide as SUVs
 * (escortCars): 2 = frente e trás; 1 = só a de trás; 0 = nenhuma. A viatura e o segurança no banco do
 * passageiro do carro oficial vão sempre que houver gente livre para eles (não dependem da verba de
 * carros: a viatura é da PM e o segurança vai no carro do motorista).
 *
 * Cada membro é um slot de motorcade_members:
 *   0 police  viatura: sargento ao volante, a cabo ao lado (banco 0); à frente do líder a POLICE_GAP_M;
 *   1 front   SUV da frente: segurança ao volante e dois atrás dele (bancos 0 e 1); à frente a FRONT_GAP_M;
 *   2 rear    SUV de trás: idem, atrás do líder (a distância da regra);
 *   3 rider   segurança no banco 0 do carro oficial (sem carro: npc.materialize com board_citizen_id).
 */
export type MemberKind = 'suv' | 'police' | 'rider';

export const FORMATION_SLOTS = { police: 0, front: 1, rear: 2, rider: 3 } as const;
/** Vão (m) entre o carro oficial e quem vai à frente dele (no npc.escort_follow `ahead`). */
export const POLICE_GAP_M = 24;
export const FRONT_GAP_M = 12;
/**
 * Onde cada carro nasce, em metros ao longo da direção do líder (positivo = à frente): em fila,
 * perto do ponto escondido do carro oficial (a ponte acha o nó escondido mais perto de cada âncora).
 */
export const SPAWN_OFFSET_M: Record<number, number> = { 0: 40, 1: 20, 2: -20, 3: 0 };
/**
 * Bancos dos ocupantes (além do motorista). SUV: os dois seguranças atrás (1 = traseiro esquerdo,
 * 2 = traseiro direito), com o carona da frente vazio: descem direto para o cerco e a porta.
 * Viatura: a cabo no carona (0).
 */
export const CREW_SEATS: Record<MemberKind, number[]> = { police: [0], suv: [1, 2], rider: [] };
/** Banco do segurança no carro oficial (o governador vai atrás). */
export const RIDER_SEAT = 0;

/** Slots que a comitiva quer, na ordem de alocação (o do carro oficial primeiro: é quem vai colado no governador). */
export function formationSlots(cars: number): number[] {
  const suvs = cars >= 2 ? [FORMATION_SLOTS.front, FORMATION_SLOTS.rear] : cars === 1 ? [FORMATION_SLOTS.rear] : [];
  return [FORMATION_SLOTS.rider, FORMATION_SLOTS.police, ...suvs];
}

export function kindOfSlot(slot: number): MemberKind {
  return slot === FORMATION_SLOTS.police ? 'police' : slot === FORMATION_SLOTS.rider ? 'rider' : 'suv';
}

/**
 * Posição no comboio do membro: à frente do líder (viatura, SUV da frente), atrás (SUV de trás) ou
 * a bordo do carro oficial (o segurança do banco do passageiro, fase C).
 */
export function positionOf(slot: number): { position: 'ahead' | 'behind' | 'aboard'; gap: number | null } {
  if (slot === FORMATION_SLOTS.police) return { position: 'ahead', gap: POLICE_GAP_M };
  if (slot === FORMATION_SLOTS.front) return { position: 'ahead', gap: FRONT_GAP_M };
  if (slot === FORMATION_SLOTS.rider) return { position: 'aboard', gap: null };
  return { position: 'behind', gap: null };
}

/**
 * Âncora de nascimento a `offsetM` metros do líder ao longo da direção dele (heading do GTA: 0 = norte,
 * anti-horário; frente = (-sen h, cos h)). Sem direção, a própria posição do líder.
 */
export function formationAnchor(leader: Xyz, heading: number | null | undefined, offsetM: number): Xyz {
  if (heading === null || heading === undefined || !Number.isFinite(heading) || offsetM === 0) return { x: leader.x, y: leader.y, z: leader.z };
  const h = (heading * Math.PI) / 180;
  const round = (v: number) => Math.round(v * 100) / 100;
  return { x: round(leader.x - Math.sin(h) * offsetM), y: round(leader.y + Math.cos(h) * offsetM), z: leader.z };
}
