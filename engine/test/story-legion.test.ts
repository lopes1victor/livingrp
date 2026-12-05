// Prólogo "A Posse", parte (b): a disposição da Legion Square (função pura, sem banco).
import { describe, expect, it } from 'vitest';
import { along, at, castActors, crowdActors, CROWD_TOTAL, deputyActors, facing, LEGION, northSide, type Deputy } from '../src/domain/story/legionSquare.js';
import { offset } from '../src/domain/story/prologue.js';

const P = { coords: { x: 195.2, y: -934.0, z: 30.7 }, heading: 145 };

describe('Legion Square da posse', () => {
  it('at() é o mesmo eixo do offset() do estacionamento e along() o desfaz', () => {
    for (const [f, r] of [
      [-18, 0],
      [3, -7.5],
      [6, 1.6],
    ] as const) {
      expect(at(P, f, r)).toEqual(offset(P, f, r));
      const back = along(P, at(P, f, r));
      expect(back.fwd).toBeCloseTo(f, 1);
      expect(back.right).toBeCloseTo(r, 1);
    }
  });

  it('facing() aponta para o alvo no heading do GTA (0 = norte, 90 = oeste)', () => {
    expect(facing({ x: 0, y: 0, z: 0 }, { x: 0, y: 10, z: 0 })).toBe(0);
    expect(facing({ x: 0, y: 0, z: 0 }, { x: -10, y: 0, z: 0 })).toBe(90);
    expect(facing({ x: 0, y: 0, z: 0 }, { x: 0, y: -10, z: 0 })).toBe(180);
    expect(facing({ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 })).toBe(270);
  });

  it('a multidão: 60, ninguém no corredor, todos atrás da escadaria; a vaia fica do lado norte', () => {
    for (const heading of [0, 90, 145, 270]) {
      const p = { ...P, heading };
      const crowd = crowdActors(p);
      expect(crowd).toHaveLength(CROWD_TOTAL);
      for (const a of crowd) {
        const h = along(p, a.coords);
        expect(Math.abs(h.right)).toBeGreaterThanOrEqual(LEGION.corridorHalfM - 0.01);
        expect(h.fwd).toBeLessThan(LEGION.stepsFootFwd);
      }
      const north = northSide(p);
      for (const a of crowd.filter((x) => x.id.startsWith('crowd_boo_'))) expect(Math.sign(along(p, a.coords).right)).toBe(north);
    }
  });

  it('deputados: blocos por partido no degrau, até 30, de frente para a praça', () => {
    const mk = (n: number, party: string): Deputy[] => Array.from({ length: n }, (_, i) => ({ first_name: `N${i}`, last_name: party, sex: i % 2 ? 'f' : 'm', party_code: party }));
    const list = [...mk(4, 'mercado'), ...mk(6, 'renova'), ...mk(5, 'popular')];
    const deps = deputyActors(P, list);
    expect(deps).toHaveLength(15);
    // ordem do PARTIES: renova, popular, mercado
    expect(deps.map((d) => d.name!.split(' ').at(-1))).toEqual([...Array(6).fill('renova'), ...Array(5).fill('popular'), ...Array(4).fill('mercado')]);
    for (const d of deps) expect(LEGION.stepsRowFwd).toContain(Math.round(along(P, d.coords).fwd * 10) / 10);
    expect(deputyActors(P, mk(40, 'renova'))).toHaveLength(30);
    expect(deputyActors(P, [])).toEqual([]);
  });

  it('o elenco tem ids únicos e não colide com a multidão nem com os deputados', () => {
    const ids = [...crowdActors(P), ...deputyActors(P, [{ first_name: 'A', last_name: 'B', sex: 'm', party_code: 'renova' }]), ...castActors(P)].map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
