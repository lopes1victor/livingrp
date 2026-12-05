import type { SceneActor } from '../../bridge/contract.js';
import { PARTIES } from '../government/options.js';
import type { Vec3 } from './types.js';

/**
 * A Legion Square da posse (roteiro v1 §4 P4): a disposição dos peds de cena em volta do lugar da posse.
 * Tudo é relativo ao lugar (coords + heading, ajustável pelo admin na linha de `places`): o jogador chega
 * por trás (fwd negativo) e anda pelo corredor até a escadaria (fwd positivo), olhando para o heading.
 *
 *   fwd +6   púlpito (Ademar) e Dora ao lado
 *   fwd +3/+4.2  deputados no degrau, em blocos por partido; Lívia afastada à esquerda; Fátima na ponta
 *   fwd 0    pé da escadaria (objetivo)
 *   fwd -2..-14  multidão dos dois lados do corredor (|right| >= 3): aplauso; vaia no lado norte, com
 *                bandeiras; quem filma na faixa de trás; Otávio na primeira fila, Nair junto ao corredor
 *   fwd -18  onde o jogador desce do carro
 *
 * Função pura (o motor só monta a lista): sem banco, sem aleatório; o mesmo lugar dá a mesma cena.
 */

export interface Anchor {
  coords: Vec3;
  heading: number;
}

export interface Deputy {
  first_name: string;
  last_name: string;
  sex: string;
  party_code: string;
}

/** Proporções do roteiro: 60 pedestres, 32 aplaudindo (54% em Los Santos), 11 vaiando (18%), 17 filmando. */
export const CROWD = { clap: 32, boo: 11, film: 17 } as const;
export const CROWD_TOTAL = CROWD.clap + CROWD.boo + CROWD.film;
/** Deputados no degrau: no máximo duas fileiras. */
export const DEPUTIES_MAX = 30;

/** Distâncias (m) ao longo do eixo da posse. */
export const LEGION = {
  arrivalFwd: -18,
  stepsFootFwd: 0,
  stepsRowFwd: [3, 4.2],
  pulpitFwd: 6,
  corridorHalfM: 3,
} as const;

const MALE = ['a_m_y_business_01', 'a_m_y_business_02', 'a_m_m_business_01', 'a_m_y_hipster_01', 'a_m_m_bevhills_01', 'a_m_y_genstreet_01', 'a_m_m_skater_01', 'a_m_y_stbla_02'];
const FEMALE = ['a_f_y_business_01', 'a_f_y_business_02', 'a_f_m_business_02', 'a_f_y_hipster_01', 'a_f_m_bevhills_01', 'a_f_y_genhot_01', 'a_f_y_tourist_01'];
/** Sindicato do porto: macacão e colete. */
const UNION = ['s_m_y_dockwork_01', 'a_m_m_farmer_01', 's_m_m_dockwork_01'];
const DEPUTY_M = ['a_m_y_business_01', 'a_m_y_business_02', 'a_m_m_business_01', 'a_m_y_business_03'];
const DEPUTY_F = ['a_f_y_business_01', 'a_f_y_business_02', 'a_f_m_business_02', 'a_f_y_business_04'];

const round2 = (v: number) => Math.round(v * 100) / 100;
const norm = (h: number) => ((h % 360) + 360) % 360;

/** Ponto a `fwd` metros à frente e `right` à direita de quem olha para `heading` (graus do GTA). */
export function at(p: Anchor, fwd: number, right: number): Vec3 {
  const h = (p.heading * Math.PI) / 180;
  const fx = -Math.sin(h);
  const fy = Math.cos(h);
  return { x: round2(p.coords.x + fx * fwd + fy * right), y: round2(p.coords.y + fy * fwd - fx * right), z: p.coords.z };
}

/** Heading de quem está em `from` olhando para `to`. */
export function facing(from: Vec3, to: Vec3): number {
  return round2(norm((Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI - 90));
}

export const arrivalOf = (p: Anchor) => at(p, LEGION.arrivalFwd, 0);
export const stepsFootOf = (p: Anchor) => at(p, LEGION.stepsFootFwd, 0);
/** Onde o carro oficial para: atrás da multidão, longe do corredor. */
export const curbOfPosse = (p: Anchor) => at(p, LEGION.arrivalFwd - 8, 0);
/** Otávio fica na primeira fila, colado ao corredor, a meio caminho. */
export const otavioSpot = (p: Anchor) => at(p, -6, LEGION.corridorHalfM - 0.6);

/** O lado do corredor que fica ao norte (y maior): é onde a vaia se junta (roteiro P4). */
export function northSide(p: Anchor): 1 | -1 {
  return at(p, 0, 1).y >= at(p, 0, -1).y ? 1 : -1;
}

/** A multidão: 60 pedestres em fileiras dos dois lados do corredor, voltados para ele/para o palco. */
export function crowdActors(p: Anchor): SceneActor[] {
  const north = northSide(p);
  const stage = at(p, LEGION.pulpitFwd, 0);
  const out: SceneActor[] = [];
  let n = 0;
  const add = (kind: 'clap' | 'boo' | 'film', fwd: number, right: number, i: number) => {
    const coords = at(p, fwd, right);
    const pool = kind === 'boo' ? UNION : i % 2 === 0 ? MALE : FEMALE;
    out.push({
      id: `crowd_${kind}_${i}`,
      model: pool[(n * 7 + i * 3) % pool.length]!,
      coords,
      heading: facing(coords, stage),
      // A vaia do sindicato: todos com placa (a ponte varia a placa) e gritando.
      anim: kind === 'boo' ? 'protest' : kind,
    });
    n += 1;
  };
  // Vaia: um bloco de 11 no lado norte, nas fileiras do fundo (fwd -10..-14), com bandeiras.
  for (let i = 0; i < CROWD.boo; i++) add('boo', -10 - Math.floor(i / 4) * 1.6, north * (4 + (i % 4) * 1.3), i);
  // Aplauso: 32, nas fileiras da frente dos dois lados (o lado sul mais cheio).
  for (let i = 0; i < CROWD.clap; i++) {
    const side = i < 20 ? -north : north;
    const k = i < 20 ? i : i - 20;
    const perRow = i < 20 ? 5 : 4;
    add('clap', -2 - Math.floor(k / perRow) * 1.6, side * (LEGION.corridorHalfM + 0.4 + (k % perRow) * 1.3), i);
  }
  // Filmando: 17 na faixa neutra, a fileira de trás de um lado a outro (fora do corredor).
  for (let i = 0; i < CROWD.film; i++) {
    const right = -10.5 + (i % 9) * 2.6;
    const fwd = -15 - Math.floor(i / 9) * 1.5;
    add('film', fwd, Math.abs(right) < LEGION.corridorHalfM ? right + Math.sign(right || 1) * LEGION.corridorHalfM : right, i);
  }
  return out;
}

/** Deputados no degrau, em blocos por partido (ordem do PARTIES), voltados para a praça. */
export function deputyActors(p: Anchor, deputies: readonly Deputy[]): SceneActor[] {
  const order = (c: string) => {
    const i = (PARTIES as readonly string[]).indexOf(c);
    return i < 0 ? PARTIES.length : i;
  };
  const list = [...deputies].sort((a, b) => order(a.party_code) - order(b.party_code)).slice(0, DEPUTIES_MAX);
  const heading = norm(p.heading + 180);
  const perRow = Math.ceil(list.length / LEGION.stepsRowFwd.length) || 1;
  const out: SceneActor[] = [];
  let gap = 0;
  list.forEach((d, i) => {
    const row = Math.floor(i / perRow);
    const col = i % perRow;
    // Um vão de 1,5 m entre os blocos de partido (recomeça em cada fileira).
    if (col === 0) gap = 0;
    else if (list[i - 1]!.party_code !== d.party_code) gap += 1.5;
    const width = (perRow - 1) * 1.1 + 3;
    const right = -width / 2 + col * 1.1 + gap;
    const pool = d.sex === 'f' ? DEPUTY_F : DEPUTY_M;
    out.push({
      id: `dep_${i}`,
      model: pool[i % pool.length]!,
      coords: at(p, LEGION.stepsRowFwd[row] ?? LEGION.stepsRowFwd[0], right),
      heading,
      name: `Dep. ${d.first_name} ${d.last_name}`.slice(0, 64),
      anim: 'clap',
    });
  });
  return out;
}

/**
 * Personagens com nome (roteiro §3 e P4): Ademar no púlpito, Dora ao lado, Lívia afastada, Fátima
 * olhando para o carro, Otávio na primeira fila, Juvenal junto à van da rádio, Nair junto ao corredor.
 * Mais o Roberto à esquerda do jogador e dois seguranças atrás.
 */
export function castActors(p: Anchor): SceneActor[] {
  const back = norm(p.heading + 180);
  const arrival = arrivalOf(p);
  const corridor = at(p, -4, 0);
  const named = (id: string, model: string, coords: Vec3, heading: number, name: string, anim: SceneActor['anim']): SceneActor => ({
    id,
    model,
    coords,
    heading: round2(heading),
    name,
    anim,
  });
  const fatima = at(p, 3.2, 9);
  const livia = at(p, 2, -12);
  const otavio = otavioSpot(p);
  const nair = at(p, -1.5, -(LEGION.corridorHalfM - 0.6));
  const juvenal = at(p, -16, 14);
  return [
    named('ademar', 'a_m_m_business_01', at(p, LEGION.pulpitFwd, 0), back, 'Ademar Sudré', 'idle'),
    named('dora', 'a_f_m_business_02', at(p, LEGION.pulpitFwd, 1.6), back, 'Dora Quintal', 'idle'),
    named('livia', 'a_f_y_business_02', livia, facing(livia, corridor), 'Lívia Canto', 'idle'),
    named('fatima', 'a_f_y_business_01', fatima, facing(fatima, arrival), 'Fátima Rezende', 'idle'),
    named('otavio', 'a_m_m_bevhills_01', otavio, facing(otavio, corridor), 'Otávio Lessa', 'clap'),
    named('juvenal', 'a_m_m_bevhills_02', juvenal, facing(juvenal, corridor), 'Juvenal Ramos', 'film'),
    named('nair', 'a_f_y_hipster_01', nair, facing(nair, corridor), 'Nair Bastos', 'film'),
    named('roberto', 's_m_m_highsec_02', at(p, LEGION.arrivalFwd, -1.3), p.heading, 'Roberto', 'talk'),
    named('seg_1', 's_m_m_highsec_01', at(p, LEGION.arrivalFwd - 2, 1), p.heading, 'Segurança', 'guard'),
    // A escolta cansada do roteiro (P3): um dos seguranças chega sem fôlego, mãos nos joelhos.
    named('seg_2', 's_m_m_highsec_01', at(p, LEGION.arrivalFwd - 2, -1), p.heading, 'Segurança', 'tired'),
  ];
}

/** A van da rádio Voz do Deserto: atrás do Juvenal, de lado para o corredor. */
export const vanOf = (p: Anchor) => ({ coords: at(p, -17, 18), heading: norm(p.heading + 90) });

/** Onde `c` está no eixo da posse: metros à frente (fwd) e à direita (right) do lugar. */
export function along(p: Anchor, c: Vec3): { fwd: number; right: number } {
  const h = (p.heading * Math.PI) / 180;
  const fx = -Math.sin(h);
  const fy = Math.cos(h);
  const dx = c.x - p.coords.x;
  const dy = c.y - p.coords.y;
  return { fwd: dx * fx + dy * fy, right: dx * fy - dy * fx };
}
