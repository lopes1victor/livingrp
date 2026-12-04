// Motorista do governador de prontidão (Task F): o teto do ETA da busca no Validator (mesmo partindo de
// longe, acordando ou fora do expediente), a resposta ("já estou chegando" / "chego em 1 minuto"), a
// conversão segundos reais → minutos virtuais, o ponto de espera, a âncora mais perto da faixa e o teto
// duro de 120 s da configuração. Puro, sem banco.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { checkReply } from '../../src/domain/agent/reply/ReplyGuard.js';
import { templateReply } from '../../src/domain/agent/reply/templates.js';
import type { ResolvedIntent, ResolvedLocation } from '../../src/domain/agent/validate/types.js';
import { validate } from '../../src/domain/agent/validate/Validator.js';
import {
  GovDriverStandby,
  realSecondsToVirtualMinutes,
  STANDBY_MAX_ETA_CAP_S,
  STANDBY_MAX_M,
  STANDBY_MIN_M,
  STANDBY_SPOT_M,
  standbySpot,
} from '../../src/domain/government/standby.js';
import { isStandbyCause } from '../../src/domain/routine/plan.js';
import { nearestAnchor, pushAnchor } from '../../src/tasks/anchor.js';
import { CFG, CITY_HALL, FAR_AWAY, makeReq, makeSnap, NOW } from './fixtures.js';
import { pino } from 'pino';

const clock = { now: NOW };
const reply = (d: Parameters<typeof templateReply>[0]) => templateReply(d, { decision_id: 'dec-1', requester_label: 'governador', npc_name: 'Carlos' });
const pickup = (loc = CITY_HALL): ResolvedIntent => ({
  intent: { kind: 'PICKUP_PLAYER', pickup: { kind: 'named', text: 'prefeitura' }, urgency: 'normal', when: { type: 'now' } } as ResolvedIntent['intent'],
  location: loc,
});
/** Escala 1 (LW_TIME_SCALE=1, a do servidor): 60 s reais = 1 minuto virtual; o governador em `at`. */
const standbyAt = (at: ResolvedLocation | { coords: { x: number; y: number; z: number } } | null, maxEtaS = 60) => ({
  max_eta_minutes: realSecondsToVirtualMinutes(maxEtaS, 1),
  eta_real_minutes: Math.ceil(maxEtaS / 60),
  near_m: STANDBY_MAX_M,
  requester_xyz: at ? { ...at.coords } : null,
});
/** O governador está no próprio embarque (o caso "me busca aqui"). */
const STANDBY_60 = standbyAt(FAR_AWAY);
const STANDBY_CITY = standbyAt(CITY_HALL);
const sleeping = { activity: { name: 'sleep', interruptible: false }, on_shift: false };

describe('Validator: busca de prontidão do governador', () => {
  it('partindo de longe: aceita com ETA de no máximo 60 s reais e responde "chego em 1 minuto"', () => {
    // sem prontidão, 90 km é R08
    expect(validate([pickup(FAR_AWAY)], makeSnap(), makeReq(), clock, CFG).reasons).toEqual(['R08_TOO_FAR_OR_LATE']);
    const d = validate([pickup(FAR_AWAY)], makeSnap({ standby: STANDBY_60 }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.plan[0]!.eta_minutes).toBeLessThanOrEqual(1);
    expect(d.reply_facts).toMatchObject({ standby_eta: 'minutes', eta_minutes: 1 });
    expect(reply(d)).toBe('Beleza, governador. Chego em 1 minuto.');
    expect(checkReply(reply(d), d)).toEqual([]);
    // a tarefa vence no prazo prometido (mais a folga de sempre)
    expect(Date.parse(d.plan[0]!.deadline_virtual) - Date.parse(NOW)).toBeLessThanOrEqual((1 + CFG.deadlineSlackMinutes) * 60_000);
  });

  it('do ponto de espera (até 600 m do embarque): "já estou chegando"', () => {
    const here = { kind: 'live_position' as const, citizenid: 'QB0001', coords: { x: 450, y: 0, z: 0 }, observed_at: NOW };
    const d = validate([{ ...pickup(), location: here }], makeSnap({ standby: standbyAt(here) }), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.plan[0]!.eta_minutes).toBeLessThanOrEqual(1);
    expect(d.reply_facts.standby_eta).toBe('arriving');
    expect(reply(d)).toBe('Já estou chegando, governador.');
    expect(checkReply(reply(d), d)).toEqual([]);
  });

  it('fora do expediente: o fluxo off_shift/woken_up continua; aceitando, o ETA também é limitado', () => {
    const woke = validate([pickup(FAR_AWAY)], makeSnap({ ...sleeping, standby: STANDBY_60 }), makeReq(), clock, CFG);
    expect(woke.outcome).toBe('accept');
    expect(woke.reply_facts.woke_up).toBe(true);
    expect(woke.plan[0]!.eta_minutes).toBeLessThanOrEqual(1);
    expect(reply(woke)).toMatch(/^Tava dormindo, governador, mas já vou\. Beleza, governador\. Chego em 1 minuto\.$/);
    const off = validate([pickup()], makeSnap({ on_shift: false, standby: STANDBY_CITY }), makeReq(), clock, CFG);
    expect(off.outcome).toBe('accept');
    expect(off.reply_facts.off_shift).toBe(true);
    expect(off.plan[0]!.eta_minutes).toBeLessThanOrEqual(1);
    // sem vínculo (não é o governador em exercício) a recusa é a de sempre
    expect(validate([pickup()], makeSnap({ ...sleeping, standby: STANDBY_CITY }), makeReq({ has_active_contract: false }), clock, CFG).outcome).toBe('decline');
  });

  it('embarque longe do governador ("me busca no aeroporto" a 4 km): fluxo de sempre, sem teto nem "1 minuto"', () => {
    const gov = { coords: { x: CITY_HALL.coords.x + 4000, y: CITY_HALL.coords.y, z: CITY_HALL.coords.z } };
    const d = validate([pickup()], makeSnap({ standby: standbyAt(gov) }), makeReq(), clock, CFG);
    const base = validate([pickup()], makeSnap(), makeReq(), clock, CFG);
    expect(d.outcome).toBe('accept');
    expect(d.reply_facts.standby_eta).toBeUndefined();
    expect(d.plan[0]!.eta_minutes).toBe(base.plan[0]!.eta_minutes);
    expect(reply(d)).toBe(reply(base));
    // de longe, o R08 de sempre volta a valer
    expect(validate([pickup(FAR_AWAY)], makeSnap({ standby: standbyAt(gov) }), makeReq(), clock, CFG).reasons).toEqual(['R08_TOO_FAR_OR_LATE']);
    // sem posição fresca do governador: também o fluxo de sempre
    expect(validate([pickup()], makeSnap({ standby: standbyAt(null) }), makeReq(), clock, CFG).reply_facts.standby_eta).toBeUndefined();
  });

  it('teto de 120 s: diz "chego em 2 minutos" (ceil do teto em minutos reais), nunca "1 minuto"', () => {
    const d = validate([pickup(FAR_AWAY)], makeSnap({ standby: standbyAt(FAR_AWAY, 120) }), makeReq(), clock, CFG);
    expect(d.reply_facts).toMatchObject({ standby_eta: 'minutes', eta_minutes: 2 });
    expect(reply(d)).toBe('Beleza, governador. Chego em 2 minutos.');
    expect(checkReply(reply(d), d)).toEqual([]);
    const d90 = validate([pickup(FAR_AWAY)], makeSnap({ standby: standbyAt(FAR_AWAY, 90) }), makeReq(), clock, CFG);
    expect(reply(d90)).toBe('Beleza, governador. Chego em 2 minutos.');
  });

  it('sem prontidão nada muda (ETA virtual de sempre, sem standby_eta)', () => {
    const d = validate([pickup()], makeSnap(), makeReq(), clock, CFG);
    expect(d.reply_facts.standby_eta).toBeUndefined();
    expect(d.plan[0]!.eta_minutes).toBeGreaterThan(1);
    expect(reply(d)).toMatch(/chego em uns \d+ minutos|uns \d+ minutos/);
  });

  it('o status de uma busca de 1 minuto diz "chego em 1 minuto" (sem "uns 1 minutos")', () => {
    const task = { task_id: 't1', type: 'PICKUP_PLAYER', status: 'en_route' as const, is_movement: true, requester_citizen_id: makeReq().citizen_id, chain_id: null, eta_minutes: 0.6 };
    const st: ResolvedIntent = { intent: { kind: 'STATUS_QUERY', about: 'eta', urgency: 'normal', when: { type: 'now' } } as ResolvedIntent['intent'] };
    const d = validate([st], makeSnap({ tasks: [task] }), makeReq(), clock, CFG);
    expect(d.reply_facts.status_text).toMatch(/chego em 1 minuto\.$/);
  });
});

describe('teto real convertido para minutos virtuais', () => {
  const logger = pino({ level: 'silent' });
  it('ETA nunca passa de 60 s reais com o padrão, nem de 120 s com o máximo, em qualquer escala', () => {
    for (const timeScale of [1, 6, 60]) {
      for (const maxEtaS of [60, STANDBY_MAX_ETA_CAP_S]) {
        const h = new GovDriverStandby({ cfg: { enabled: true, maxEtaS, timeScale }, logger }).hint({ ...FAR_AWAY.coords });
        const d = validate([pickup(FAR_AWAY)], makeSnap({ standby: h }), makeReq(), clock, CFG);
        const realS = ((d.plan[0]!.eta_minutes ?? Infinity) * 60) / timeScale;
        expect(realS).toBeLessThanOrEqual(maxEtaS);
        expect(realS).toBeLessThanOrEqual(STANDBY_MAX_ETA_CAP_S);
        // e o minuto dito cobre o teto real
        expect(d.reply_facts.eta_minutes! * 60).toBeGreaterThanOrEqual(maxEtaS);
      }
    }
  });

  it('configuração: padrão ligado com 60 s; acima de 120 s é recusado', () => {
    const base = {
      LW_DATABASE_URL: 'postgres://u:p@127.0.0.1:55432/db',
      LW_REDIS_URL: 'redis://127.0.0.1:56379/0',
      LW_BRIDGE_TOKEN: 'token-da-ponte-de-teste-com-mais-de-32-caracteres',
    };
    const c = loadConfig({ ...base });
    expect(c.LW_GOV_DRIVER_STANDBY_ENABLED).toBe(true);
    expect(c.LW_GOV_DRIVER_MAX_ETA_S).toBe(60);
    expect(loadConfig({ ...base, LW_GOV_DRIVER_MAX_ETA_S: '120' }).LW_GOV_DRIVER_MAX_ETA_S).toBe(120);
    expect(() => loadConfig({ ...base, LW_GOV_DRIVER_MAX_ETA_S: '121' })).toThrow();
    expect(loadConfig({ ...base, LW_GOV_DRIVER_STANDBY_ENABLED: 'false' }).LW_GOV_DRIVER_STANDBY_ENABLED).toBe(false);
    expect(() => new GovDriverStandby({ cfg: { enabled: true, maxEtaS: 121, timeScale: 1 }, logger })).toThrow();
  });
});

describe('ponto de espera e âncora (puro)', () => {
  const gov = { x: 100, y: 200, z: 30 };
  it('dentro de 300–600 m fica onde está; fora, vai para 450 m na reta governador → staff', () => {
    expect(standbySpot({ x: 100 + 400, y: 200, z: 0 }, gov)).toBeNull();
    expect(standbySpot({ x: 100 + STANDBY_MIN_M, y: 200, z: 0 }, gov)).toBeNull();
    expect(standbySpot({ x: 100, y: 200 + STANDBY_MAX_M, z: 0 }, gov)).toBeNull();
    const far = standbySpot({ x: 100 + 3000, y: 200, z: 0 }, gov)!;
    expect(far).toEqual({ x: 100 + STANDBY_SPOT_M, y: 200, z: 30 });
    const near = standbySpot({ x: 100, y: 200 - 10, z: 0 }, gov)!;
    expect(near.x).toBeCloseTo(100);
    expect(near.y).toBeCloseTo(200 - STANDBY_SPOT_M);
    // colado no governador: eixo x
    expect(standbySpot(gov, gov)).toEqual({ x: 100 + STANDBY_SPOT_M, y: 200, z: 30 });
  });

  it('a âncora da prontidão é o ponto mais perto da faixa (150 m), não o mais longe', () => {
    const band = { minM: 150, maxM: 330 };
    const player = { x: 0, y: 0, z: 0 };
    const npc = { x: 2000, y: 0, z: 10 };
    expect(pushAnchor(npc, player, band)).toEqual({ x: 330, y: 0, z: 10 });
    expect(nearestAnchor(npc, player, band)).toEqual({ x: 150, y: 0, z: 10 });
    expect(nearestAnchor({ x: 0, y: 250, z: 0 }, player, band)).toEqual({ x: 0, y: 150, z: 0 });
  });

  it('causa do ponto de espera', () => {
    expect(isStandbyCause('gov_standby:tick:abc')).toBe(true);
    expect(isStandbyCause('job:1')).toBe(false);
    expect(isStandbyCause(null)).toBe(false);
  });
});
