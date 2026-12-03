// ADR 0009, etapa 1 (§3, §11 testes 1–8): ocorrência, percepção com fonte, caso, evidência,
// mandado decidido por regra, flagrante e a base legal da ordem de prisão (R17).
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction, type PoolClient } from '../src/db.js';
import {
  checkLegalBasis,
  DEFAULT_JUSTICE_RULES,
  decideWarrant,
  ensureJusticeRules,
  evaluateArrestOrder,
  evidenceWeight,
  judgeWarrant,
  justiceRulesHash,
  justiceRulesOf,
  loadJusticeRules,
  recordIncident,
  recordPerception,
  replayWarrantDecision,
  reportByPlayer,
  reportPerception,
  requestWarrant,
  type Crime,
  type WarrantDecisionInputs,
} from '../src/domain/justice/index.js';
import { isKnownDetail } from '../src/http/admin/privacy.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = new Date('2026-05-04T14:00:00.000Z');
const at = (min: number) => new Date(T0.getTime() + min * MIN);
const PLACE = { x: 215.5, y: -810.25, z: 30.7 };
const rules = DEFAULT_JUSTICE_RULES;

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase('justice');
  await runMigrations(db.pool);
});
afterAll(async () => {
  await db?.drop();
});

const tx = <T>(fn: (c: PoolClient) => Promise<T>) => withTransaction(db.pool, fn);
const npc = (first_name = 'Npc') => insertNpc(db.pool, { first_name, last_name: 'Teste' });

async function police(): Promise<string> {
  const id = await npc('Policial');
  await db.pool.query(
    `INSERT INTO occupations (citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
     VALUES ($1, 'Policial militar', 'self_employed', 300000, '2000-01-01', 'seed:teste')`,
    [id],
  );
  return id;
}

async function player(): Promise<{ id: string; citizenid: string }> {
  const citizenid = `LW${randomBytes(4).toString('hex').toUpperCase()}`;
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Governador', $1) RETURNING id`,
    [citizenid],
  );
  return { id: rows[0]!.id, citizenid };
}

async function incident(perpetrator: string, crime: Crime = 'robbery', when = T0): Promise<string> {
  const r = await tx((c) =>
    recordIncident(c, { key: `incident:${randomUUID()}`, crime, perpetrator_citizen_id: perpetrator, coords: PLACE, at: when, caused_by: 'test:incident' }),
  );
  return r.id;
}

async function witness(incidentId: string, observer: string, identified: string | undefined, confidence = 90, when = at(1)) {
  return tx((c) =>
    recordPerception(c, {
      key: `perception:${randomUUID()}`,
      incident_id: incidentId,
      observer_citizen_id: observer,
      channel: 'witnessed',
      ...(identified ? { identified_citizen_id: identified } : {}),
      confidence,
      at: when,
      caused_by: 'test:perception',
    }),
  );
}

/** Posição gravada do jogador (player.position) ou do NPC materializado (npc.entity.state). */
async function seenAt(who: { npc: string } | { citizenid: string }, dx: number, when: Date): Promise<void> {
  const coords = { x: PLACE.x + dx, y: PLACE.y, z: PLACE.z };
  const [type, payload] =
    'npc' in who
      ? ['npc.entity.state', { citizen_id: who.npc, task_id: randomUUID(), state: 'idle', coords, heading: 0 }]
      : ['player.position', { citizenid: who.citizenid, coords, heading: 0 }];
  await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, $2, $3, now(), $4)`, [
    randomUUID(),
    type,
    JSON.stringify(payload),
    when,
  ]);
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) s`, params)).rows[0]!.n;
}

const order = (target: string, when: Date, key = randomUUID()) =>
  tx((c) => evaluateArrestOrder(c, { key, target_citizen_id: target, at: when, caused_by: 'test:arrest_order' }));

describe('regras puras', () => {
  it('peso da evidência é canal × confiança, inteiro', () => {
    expect(evidenceWeight(rules, 'witnessed', 90)).toBe(90);
    expect(evidenceWeight(rules, 'camera', 55)).toBe(66);
    expect(evidenceWeight(rules, 'told', 20)).toBe(6);
    expect(evidenceWeight(rules, 'witnessed', 250)).toBe(100);
  });

  it('o hash das regras muda com a configuração e não com a ordem das chaves', () => {
    const a = loadJusticeRules({});
    const b = { ...a, channelBase: { told: 30, informant: 60, camera: 120, witnessed: 100 } };
    expect(justiceRulesHash(b)).toBe(justiceRulesHash(a));
    expect(justiceRulesHash(loadJusticeRules({ LW_JUSTICE_FLAGRANTE_WINDOW_MIN: '30' }))).not.toBe(justiceRulesHash(a));
    expect(() => loadJusticeRules({ LW_JUSTICE_FLAGRANTE_WINDOW_MIN: '1' })).toThrow();
  });

  it('o juiz conta só as evidências que identificam o alvo; a decisão é a mesma no replay', () => {
    const t = randomUUID();
    const d = judgeWarrant(rules, {
      crime: 'robbery',
      target: t,
      evidence: [
        { evidence_id: '10', weight: 90, identified_citizen_id: t },
        { evidence_id: '2', weight: 66, identified_citizen_id: t },
        { evidence_id: '3', weight: 100, identified_citizen_id: randomUUID() },
        { evidence_id: '4', weight: 100, identified_citizen_id: null },
      ],
      priorsServed: 0,
    });
    expect(d.granted).toBe(true);
    expect(d.inputs).toMatchObject({ score: 156, threshold: 120, evidence: [{ evidence_id: '2' }, { evidence_id: '10' }] });
    expect(replayWarrantDecision(rules, d.inputs)).toEqual(d);
  });

  it('base legal: jogador nunca é alvo; sem base, R17', () => {
    const t = randomUUID();
    const later = new Date(T0.getTime() + DAY);
    const base = { target: { citizen_id: t, kind: 'npc' as const, status: 'alive' as const }, warrants: [], flagrantes: [] };
    expect(checkLegalBasis(base, T0)).toEqual({ outcome: 'decline', reasons: ['R17_NO_LEGAL_BASIS'], detail: 'no_legal_basis' });
    const w = { id: 'w1', target_citizen_id: t, status: 'granted', expires_at_virtual: later };
    expect(checkLegalBasis({ ...base, warrants: [w] }, T0)).toEqual({ outcome: 'accept', basis: { kind: 'warrant', id: 'w1' } });
    expect(checkLegalBasis({ ...base, target: { ...base.target, kind: 'player' }, warrants: [w] }, T0)).toMatchObject({ detail: 'target_is_player' });
    for (const status of ['emigrated', 'missing'] as const) {
      expect(checkLegalBasis({ ...base, target: { ...base.target, status }, warrants: [w] }, T0)).toEqual({ outcome: 'decline', reasons: [], detail: 'target_absent' });
    }
    expect(isKnownDetail('target_absent')).toBe(true);
    expect(checkLegalBasis({ ...base, escaped_custody_ids: ['c1'] }, T0)).toEqual({ outcome: 'accept', basis: { kind: 'custody_order', id: 'c1' } });
  });
});

describe('ocorrência e percepção', () => {
  it('registrar de novo a mesma chave não duplica; a percepção do NPC vira memória com fonte', async () => {
    const author = await npc('Autor');
    const seen = await npc('Testemunha');
    const key = `incident:${randomUUID()}`;
    const input = { key, crime: 'theft' as const, perpetrator_citizen_id: author, coords: PLACE, at: T0, caused_by: 'test:incident' };
    const a = await tx((c) => recordIncident(c, input));
    const b = await tx((c) => recordIncident(c, input));
    expect(b).toEqual({ id: a.id, created: false });

    const pKey = `perception:${randomUUID()}`;
    const p = { key: pKey, incident_id: a.id, observer_citizen_id: seen, channel: 'witnessed' as const, identified_citizen_id: author, confidence: 70, at: at(2), caused_by: 'test:perception' };
    const p1 = await tx((c) => recordPerception(c, p));
    const p2 = await tx((c) => recordPerception(c, p));
    expect(p1.created).toBe(true);
    expect(p2).toEqual({ id: p1.id, created: false });
    expect(p1.report).toBeUndefined(); // civil não leva a notícia sozinho
    const mem = await db.pool.query<{ source: string; subject_ref: string; caused_by: string; content: string }>(
      'SELECT source, subject_ref, caused_by, content FROM memories WHERE citizen_id = $1',
      [seen],
    );
    expect(mem.rows).toEqual([
      { source: `witnessed:incident:${a.id}`, subject_ref: `citizen:${author}`, caused_by: `perception:${p1.id}`, content: 'Eu vi um furto acontecer. Reconheci quem foi.' },
    ]);
    const row = await db.pool.query('SELECT memory_id, rules_version FROM perceptions WHERE id = $1', [p1.id]);
    expect(row.rows[0]!.memory_id).not.toBeNull();
    expect(row.rows[0]!.rules_version).toBe(await tx((c) => ensureJusticeRules(c, rules)));
  });

  it('teste 4: ocorrência sem percepção (ou percepção que não chegou a ninguém) não gera caso, mandado nem flagrante', async () => {
    const author = await npc();
    const quiet = await incident(author, 'homicide');
    const unreported = await incident(author, 'homicide');
    await witness(unreported, await npc(), author);
    for (const id of [quiet, unreported]) {
      expect(await count('SELECT 1 FROM legal_cases WHERE incident_id = $1', [id])).toBe(0);
      expect(await count('SELECT 1 FROM flagrante_records WHERE incident_id = $1', [id])).toBe(0);
    }
    expect(await count('SELECT 1 FROM warrants WHERE target_citizen_id = $1', [author])).toBe(0);
    expect(await order(author, at(5))).toMatchObject({ outcome: 'decline', detail: 'no_legal_basis' });
  });

  it('fatos são só de acréscimo', async () => {
    const id = await incident(await npc());
    await expect(db.pool.query(`UPDATE incidents SET crime = 'theft' WHERE id = $1`, [id])).rejects.toThrow(/só de acréscimo/);
    await expect(db.pool.query('DELETE FROM incidents WHERE id = $1', [id])).rejects.toThrow(/só de acréscimo/);
    await expect(db.pool.query('TRUNCATE case_evidence')).rejects.toThrow(/só de acréscimo/);
    // I3: a versão das regras nunca muda (replay)
    await tx((c) => ensureJusticeRules(c, rules));
    await expect(db.pool.query(`UPDATE justice_rules SET config = '{}'::jsonb`)).rejects.toThrow(/só de acréscimo/);
    await expect(db.pool.query('DELETE FROM justice_rules')).rejects.toThrow(/só de acréscimo/);
  });

  it('I2: percepção com horário anterior ao da ocorrência é recusada', async () => {
    const inc = await incident(await npc(), 'theft', at(10));
    await expect(witness(inc, await npc(), undefined, 90, at(9))).rejects.toThrow(/antes da ocorrência/);
    await expect(witness(inc, await npc(), undefined, 90, at(10))).resolves.toMatchObject({ created: true });
  });
});

describe('notícia do crime, caso e mandado (teste 3)', () => {
  it('denúncias abrem um caso por ocorrência; a reentrega não duplica evidência nem evento', async () => {
    const author = await npc();
    const inc = await incident(author);
    const p = await witness(inc, await npc(), author);
    const report = (when: Date) => tx((c) => reportPerception(c, { perception_id: p.id, institution: 'police', at: when, caused_by: 'test:report' }));
    const r1 = await report(at(5));
    const r2 = await report(at(6));
    expect(r1).toMatchObject({ case_created: true, evidence_created: true });
    expect(r2).toMatchObject({ case_id: r1.case_id, case_created: false, evidence_id: r1.evidence_id, evidence_created: false });
    expect(await count(`SELECT 1 FROM world_events WHERE type LIKE 'justice.%' AND payload->>'case_id' = $1`, [r1.case_id])).toBe(3); // caso, evidência, flagrante
  });

  it('concede acima do limiar com entradas e versão gravadas; o replay dá o mesmo; uma evidência a menos nega', async () => {
    const author = await npc();
    const setup = async (witnesses: number) => {
      const inc = await incident(author, 'robbery');
      let caseId = '';
      for (let i = 0; i < witnesses; i++) {
        const p = await witness(inc, await npc(), author, 70);
        caseId = (await tx((c) => reportPerception(c, { perception_id: p.id, institution: 'police', at: at(200), caused_by: 'test:report' }))).case_id;
      }
      return caseId;
    };
    // 2 × 70 = 140 ≥ 120 (robbery) → concede; 1 × 70 = 70 < 120 → nega (mas ≥ 50: pede).
    const strong = await setup(2);
    const weak = await setup(1);
    const decide = async (caseId: string) => {
      const req = await tx((c) => requestWarrant(c, { case_id: caseId, target_citizen_id: author, institution: 'police', at: at(300), caused_by: 'test:warrant_request' }));
      if (!req.requested) throw new Error('não pediu');
      const again = await tx((c) => requestWarrant(c, { case_id: caseId, target_citizen_id: author, institution: 'prosecution', at: at(301), caused_by: 'test:other' }));
      expect(again).toMatchObject({ requested: true, warrant_id: req.warrant_id, created: false });
      const d1 = await tx((c) => decideWarrant(c, { warrant_id: req.warrant_id, at: at(400), decided_by: `job:warrant_decide:${req.warrant_id}` }));
      const d2 = await tx((c) => decideWarrant(c, { warrant_id: req.warrant_id, at: at(500), decided_by: `job:warrant_decide:${req.warrant_id}` }));
      expect(d2).toEqual({ ...d1, changed: false });
      return req.warrant_id;
    };
    const granted = await decide(strong);
    const denied = await decide(weak);
    const rows = await db.pool.query<{ id: string; status: string; decision_inputs: WarrantDecisionInputs; rules_version: number; expires_at_virtual: Date | null }>(
      'SELECT id, status, decision_inputs, rules_version, expires_at_virtual FROM warrants WHERE id = ANY($1)',
      [[granted, denied]],
    );
    const g = rows.rows.find((r) => r.id === granted)!;
    const d = rows.rows.find((r) => r.id === denied)!;
    expect(g).toMatchObject({ status: 'granted', decision_inputs: { score: 140, threshold: 120, crime: 'robbery' } });
    expect(g.expires_at_virtual!.getTime()).toBe(at(400).getTime() + 30 * DAY);
    expect(d).toMatchObject({ status: 'denied', decision_inputs: { score: 70, threshold: 120 }, expires_at_virtual: null });
    for (const w of [g, d]) {
      const recorded = await tx((c) => justiceRulesOf(c, w.rules_version));
      expect(replayWarrantDecision(recorded, w.decision_inputs).granted).toBe(w.status === 'granted');
      // as entradas gravadas são as evidências do caso (ids e pesos) até a decisão
      const ev = await db.pool.query<{ evidence_id: string; weight: number }>(
        `SELECT e.id::text AS evidence_id, e.weight FROM case_evidence e JOIN perceptions p ON p.id = e.perception_id
          JOIN warrants w ON w.case_id = e.case_id
          WHERE w.id = $1 AND p.identified_citizen_id = w.target_citizen_id AND e.added_at_virtual <= w.decided_at_virtual
          ORDER BY e.id`,
        [w.id],
      );
      expect(w.decision_inputs.evidence).toEqual(ev.rows);
    }
    expect(await count(`SELECT 1 FROM world_events WHERE type = 'justice.warrant_decided' AND payload->>'warrant_id' = $1`, [granted])).toBe(1);
  });

  it('pontuação abaixo do mínimo não pede mandado; caso fechado não recebe pedido', async () => {
    const author = await npc();
    const inc = await incident(author);
    const p = await witness(inc, await npc(), author, 30);
    const r = await tx((c) => reportPerception(c, { perception_id: p.id, institution: 'prosecution', at: at(10), caused_by: 'test:report' }));
    expect(r.flagrante_id).toBeNull(); // MP não abre flagrante
    const req = await tx((c) => requestWarrant(c, { case_id: r.case_id, target_citizen_id: author, institution: 'prosecution', at: at(20), caused_by: 'test:req' }));
    expect(req).toEqual({ requested: false, detail: 'below_request_min', score: 30 });
    expect(isKnownDetail('below_request_min')).toBe(true);
  });

  it('um pedido aberto ou mandado concedido por caso e alvo, garantido pelo índice', async () => {
    const author = await npc();
    const inc = await incident(author);
    const p = await witness(inc, await npc(), author);
    const r = await tx((c) => reportPerception(c, { perception_id: p.id, institution: 'police', at: at(5), caused_by: 'test:report' }));
    const ins = (k: string) =>
      db.pool.query(
        `INSERT INTO warrants (idempotency_key, case_id, target_citizen_id, requested_by_institution, requested_at_virtual, caused_by)
         VALUES ($1, $2, $3, 'police', $4, 'test:x')`,
        [k, r.case_id, author, at(6)],
      );
    await ins('warrant:a');
    await expect(ins('warrant:b')).rejects.toMatchObject({ code: '23505' });
  });
});

describe('base legal da ordem de prisão (testes 1, 2, 5, 6 e 8)', () => {
  async function grantedWarrant(author: string): Promise<string> {
    const inc = await incident(author, 'theft');
    for (let i = 0; i < 2; i++) {
      const p = await witness(inc, await npc(), author, 80, at(100));
      await tx((c) => reportPerception(c, { perception_id: p.id, institution: 'police', at: at(200), caused_by: 'test:report' }));
    }
    const caseId = (await db.pool.query<{ id: string }>('SELECT id FROM legal_cases WHERE incident_id = $1', [inc])).rows[0]!.id;
    const req = await tx((c) => requestWarrant(c, { case_id: caseId, target_citizen_id: author, institution: 'police', at: at(300), caused_by: 'test:req' }));
    if (!req.requested) throw new Error('não pediu');
    const d = await tx((c) => decideWarrant(c, { warrant_id: req.warrant_id, at: at(400), decided_by: 'job:warrant_decide:x' }));
    expect(d.status).toBe('granted');
    return req.warrant_id;
  }

  it('teste 1: sem base → decline/R17 com no_legal_basis, registrado uma vez e sem tarefa', async () => {
    const target = await npc();
    const key = randomUUID();
    const d = await order(target, T0, key);
    expect(d).toEqual({ outcome: 'decline', reasons: ['R17_NO_LEGAL_BASIS'], detail: 'no_legal_basis' });
    await order(target, T0, key);
    const ev = await db.pool.query<{ payload: Record<string, unknown>; caused_by: string }>(
      `SELECT payload, caused_by FROM world_events WHERE type = 'justice.arrest_order' AND payload->>'target_citizen_id' = $1`,
      [target],
    );
    expect(ev.rows).toEqual([
      { payload: { target_citizen_id: target, requester_citizen_id: null, outcome: 'decline', reasons: ['R17_NO_LEGAL_BASIS'], detail: 'no_legal_basis' }, caused_by: 'test:arrest_order' },
    ]);
    expect(await count('SELECT 1 FROM tasks WHERE assignee_citizen_id = $1', [target])).toBe(0);
    expect(isKnownDetail('no_legal_basis')).toBe(true);
  });

  it('teste 2: mandado vigente aceita; vencido ou de outro alvo, no_legal_basis', async () => {
    const author = await npc();
    const other = await npc();
    const w = await grantedWarrant(author);
    expect(await order(author, at(500))).toEqual({ outcome: 'accept', basis: { kind: 'warrant', id: w } });
    expect(await order(other, at(500))).toMatchObject({ outcome: 'decline', detail: 'no_legal_basis' });
    const expired = new Date(at(400).getTime() + 30 * DAY);
    expect(await order(author, expired)).toMatchObject({ outcome: 'decline', reasons: ['R17_NO_LEGAL_BASIS'] });
  });

  it('teste 5: policial que viu e identificou → flagrante; na janela + 1 min, no_legal_basis', async () => {
    const author = await npc();
    const inc = await incident(author);
    const p = await witness(inc, await police(), author, 95, at(1));
    expect(p.report).toMatchObject({ case_created: true, evidence_created: true });
    const f = p.report!.flagrante_id!;
    const row = await db.pool.query('SELECT observer_is_police, window_ends_at_virtual FROM flagrante_records WHERE id = $1', [f]);
    expect(row.rows[0]).toEqual({ observer_is_police: true, window_ends_at_virtual: at(61) });
    expect(await order(author, at(61))).toEqual({ outcome: 'accept', basis: { kind: 'flagrante', id: f } });
    expect(await order(author, at(62))).toMatchObject({ outcome: 'decline', detail: 'no_legal_basis' });
  });

  it('testemunha civil: flagrante só se aciona a polícia dentro da janela', async () => {
    const author = await npc();
    const inc = await incident(author);
    const inTime = await witness(inc, await npc(), author, 90, at(1));
    const late = await witness(inc, await npc(), author, 90, at(1));
    const r1 = await tx((c) => reportPerception(c, { perception_id: inTime.id, institution: 'police', at: at(30), caused_by: 'test:report' }));
    const r2 = await tx((c) => reportPerception(c, { perception_id: late.id, institution: 'police', at: at(62), caused_by: 'test:report' }));
    expect(r1.flagrante_id).not.toBeNull();
    expect(r2).toMatchObject({ case_id: r1.case_id, evidence_created: true, flagrante_id: null });
    const unidentified = await witness(inc, await npc(), undefined, 90, at(1));
    const r3 = await tx((c) => reportPerception(c, { perception_id: unidentified.id, institution: 'police', at: at(5), caused_by: 'test:report' }));
    expect(r3.flagrante_id).toBeNull();
  });

  it('teste 6: o jogador que estava lá denuncia quem também estava → flagrante; sem ter estado lá → told com confiança baixa', async () => {
    const author = await npc();
    const gov = await player();
    const inc = await incident(author);
    await seenAt({ citizenid: gov.citizenid }, 20, at(2)); // jogador a 20 m, 2 min depois
    await seenAt({ npc: author }, 5, at(-1)); // autor materializado no lugar, 1 min antes
    const present = await tx((c) =>
      reportByPlayer(c, { key: `report:${randomUUID()}`, incident_id: inc, player_citizen_id: gov.id, identified_citizen_id: author, at: at(15), caused_by: 'test:player_report' }),
    );
    expect(present).toMatchObject({ present: true, accused_present: true });
    expect(present.report.flagrante_id).not.toBeNull();
    // o jogador não ganha memória (é pessoa, não NPC)
    expect(await count('SELECT 1 FROM memories WHERE citizen_id = $1', [gov.id])).toBe(0);

    const away = await player();
    const inc2 = await incident(author);
    await seenAt({ citizenid: away.citizenid }, 900, at(1));
    const absent = await tx((c) =>
      reportByPlayer(c, { key: `report:${randomUUID()}`, incident_id: inc2, player_citizen_id: away.id, identified_citizen_id: author, at: at(15), caused_by: 'test:player_report' }),
    );
    expect(absent.present).toBe(false);
    expect(absent.report.flagrante_id).toBeNull();
    const p = await db.pool.query('SELECT channel, confidence FROM perceptions WHERE id = $1', [absent.perception_id]);
    expect(p.rows[0]).toEqual({ channel: 'told', confidence: rules.hearsayConfidence });
  });

  it('I1: o governador lá, mas o apontado sem posição gravada perto → told, sem identificado, sem flagrante nem base', async () => {
    const author = await npc();
    const innocent = await npc('Inocente');
    const gov = await player();
    const inc = await incident(author);
    await seenAt({ citizenid: gov.citizenid }, 10, at(1));
    await seenAt({ npc: innocent }, 2000, at(1)); // materializado, mas longe
    const r = await tx((c) =>
      reportByPlayer(c, { key: `report:${randomUUID()}`, incident_id: inc, player_citizen_id: gov.id, identified_citizen_id: innocent, at: at(5), caused_by: 'test:player_report' }),
    );
    expect(r).toMatchObject({ present: true, accused_present: false, report: { flagrante_id: null } });
    const p = await db.pool.query('SELECT channel, confidence, identified_citizen_id FROM perceptions WHERE id = $1', [r.perception_id]);
    expect(p.rows[0]).toEqual({ channel: 'told', confidence: rules.hearsayConfidence, identified_citizen_id: null });
    expect(await order(innocent, at(6))).toMatchObject({ outcome: 'decline', detail: 'no_legal_basis' });
    // apontado sem nenhuma posição gravada: o mesmo
    const nobody = await npc();
    const r2 = await tx((c) =>
      reportByPlayer(c, { key: `report:${randomUUID()}`, incident_id: inc, player_citizen_id: gov.id, identified_citizen_id: nobody, at: at(7), caused_by: 'test:player_report' }),
    );
    expect(r2).toMatchObject({ accused_present: false, report: { flagrante_id: null } });
  });

  it('B1: reentrega da mesma chave devolve a decisão gravada; outra chave com outro alvo é erro', async () => {
    // (a) decline gravado; depois o mandado é concedido; a reentrega continua decline
    const a = await npc();
    const keyA = randomUUID();
    expect(await order(a, at(0), keyA)).toMatchObject({ outcome: 'decline', detail: 'no_legal_basis' });
    await grantedWarrant(a);
    expect(await order(a, at(500))).toMatchObject({ outcome: 'accept' }); // chave nova vê o mandado
    expect(await order(a, at(500), keyA)).toEqual({ outcome: 'decline', reasons: ['R17_NO_LEGAL_BASIS'], detail: 'no_legal_basis' });
    // (b) accept com flagrante na janela; reentrega depois da janela continua accept
    const b = await npc();
    const inc = await incident(b);
    const f = (await witness(inc, await police(), b, 95, at(1))).report!.flagrante_id!;
    const keyB = randomUUID();
    expect(await order(b, at(30), keyB)).toEqual({ outcome: 'accept', basis: { kind: 'flagrante', id: f } });
    expect(await order(b, at(120), keyB)).toEqual({ outcome: 'accept', basis: { kind: 'flagrante', id: f } });
    // (c) a mesma chave com outro alvo
    await expect(order(await npc(), at(30), keyB)).rejects.toThrow(/outro alvo/);
    expect(await count(`SELECT 1 FROM world_events WHERE type = 'justice.arrest_order' AND payload->>'target_citizen_id' = $1`, [b])).toBe(1);
  });

  it('teste 8: jogador como alvo → target_is_player, mesmo com flagrante contra ele', async () => {
    const gov = await player();
    const inc = await incident(gov.id, 'assault');
    const p = await witness(inc, await police(), gov.id, 95, at(1));
    expect(p.report!.flagrante_id).not.toBeNull();
    expect(await order(gov.id, at(2))).toEqual({ outcome: 'decline', reasons: [], detail: 'target_is_player' });
    expect(isKnownDetail('target_is_player')).toBe(true);
  });
});

describe('privacidade dos eventos (§8)', () => {
  it('os eventos justice.* levam só ids, estados e códigos', async () => {
    // cenário próprio: caso, evidências, flagrante, pedido e decisão do mandado, ordem de prisão
    const author = await npc();
    const inc = await incident(author, 'theft');
    const cop = await witness(inc, await police(), author, 95, at(1));
    const other = await witness(inc, await npc(), author, 80, at(1));
    const caseId = cop.report!.case_id;
    await tx((c) => reportPerception(c, { perception_id: other.id, institution: 'police', at: at(10), caused_by: 'test:report' }));
    const req = await tx((c) => requestWarrant(c, { case_id: caseId, target_citizen_id: author, institution: 'police', at: at(20), caused_by: 'test:req' }));
    if (!req.requested) throw new Error('não pediu');
    await tx((c) => decideWarrant(c, { warrant_id: req.warrant_id, at: at(30), decided_by: 'job:warrant_decide:p' }));
    await order(author, at(40));
    const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM world_events
        WHERE type LIKE 'justice.%' AND (payload->>'case_id' = $1 OR payload->>'target_citizen_id' = $2)`,
      [caseId, author],
    );
    expect(new Set(rows.map((r) => r.type))).toEqual(
      new Set(['justice.case_opened', 'justice.evidence_added', 'justice.flagrante_opened', 'justice.warrant_requested', 'justice.warrant_decided', 'justice.arrest_order']),
    );
    const allowed = new Set([
      'case_id', 'crime', 'institution', 'evidence_id', 'perception_id', 'channel', 'flagrante_id', 'warrant_id', 'status',
      'rules_version', 'target_citizen_id', 'requester_citizen_id', 'outcome', 'basis_kind', 'basis_id', 'reasons', 'detail',
    ]);
    for (const r of rows) for (const k of Object.keys(r.payload)) expect(allowed.has(k), k).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Teste|Governador|Policial|LW[0-9A-F]{8}|215\.5/);
  });
});
