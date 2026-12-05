// ADR 0009, etapa 2 (§4, §5, §6, §11 testes 12, 14, 15, 20, 21, 25–28): operação aberta pela
// ordem de prisão com base legal, captura abstrata determinística, condução e custódia física
// (delegacia → cela da penitenciária), soltura, fuga com recaptura, mandado vencido e a fila
// própria dos jobs da justiça.
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readNpcSnapshot } from '../src/agent/snapshot.js';
import { withTransaction, type PoolClient } from '../src/db.js';
import { moveCitizen } from '../src/domain/citizens/repository.js';
import {
  activeCustodyOf,
  addSighting,
  arriveCustody,
  checkTriggerRadius,
  decideRemand,
  decideWarrant,
  DEFAULT_JUSTICE_RULES,
  drawCustodyEscape,
  enqueueJusticeDue,
  expireWarrant,
  isHeld,
  openOperation,
  checkLegalBasis,
  JUSTICE_FACILITIES,
  orderArrest,
  planSearch,
  prisonBlockAt,
  recordIncident,
  recordPerception,
  releaseCustody,
  reportPerception,
  requestWarrant,
  resolveAttempt,
  resolveCapture,
  reviewCustody,
  runJusticeJobs,
  seedJusticeFacilities,
  sentenceCustody,
  sentenceDaysFor,
  validateFacility,
  type CaptureInputs,
  type Crime,
  type JusticeRules,
  type Sighting,
} from '../src/domain/justice/index.js';
import { justiceRulesAt, lawSeeds } from '../src/domain/government/index.js';
import { nextWeek, weekOf } from '../src/domain/economy/weeks.js';
import { justiceRulesOf } from '../src/domain/justice/repository.js';
import { demoteInTx } from '../src/domain/population/demotion.js';
import { migrateIndividuals } from '../src/domain/population/migration.js';
import { routineStep } from '../src/domain/routine/handler.js';
import { isKnownDetail } from '../src/http/admin/privacy.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { insertNpc } from './helpers/npc.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = new Date('2026-05-04T14:00:00.000Z');
const PLACE = { x: 215.5, y: -810.25, z: 30.7 };
const PRISON = { x: 1848.13, y: 2586.05 };
const MISSION_ROW = '30000000-0000-4000-8000-000000000005';
const SEED = 'teste';

/** Captura quase certa (achou 95 %, reage 2 %): o teste não depende da sorte do sorteio. */
const ARREST: JusticeRules = {
  ...DEFAULT_JUSTICE_RULES,
  capture: { ...DEFAULT_JUSTICE_RULES.capture, findCovered: 1, findPerOfficer: 0, fleeBase: 0, fleePerTemper: 0, fleeGrave: 0 },
};
const OPTS = { rules: ARREST, worldSeed: SEED };
/** Fuga certa no sorteio diário (quando não há jogador no raio). */
const ESCAPE_OPTS = { rules: { ...ARREST, custody: { ...ARREST.custody, escapeBasePerDay: 1, escapePerTemper: 0 } }, worldSeed: SEED };

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase('justice_custody');
  await runMigrations(db.pool);
  // Só a delegacia: a penitenciária entra no meio do fluxo (teste da falta de cela).
  await seedJusticeFacilities(db.pool, { facilities: [JUSTICE_FACILITIES[0]!] });
  await db.pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [T0]);
});
afterAll(async () => {
  await db?.drop();
});

const tx = <T>(fn: (c: PoolClient) => Promise<T>) => withTransaction(db.pool, fn);
const plus = (base: Date, ms: number) => new Date(base.getTime() + ms);
/** O relógio do mundo só anda para frente (os movimentos validam `at` contra ele). */
const clockTo = (t: Date) => db.pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [t]);
const count = async (sql: string, params: unknown[] = []) =>
  (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) s`, params)).rows[0]!.n;

async function police(): Promise<string> {
  const id = await insertNpc(db.pool, { first_name: 'Policial', last_name: 'Teste' });
  await db.pool.query(
    `INSERT INTO occupations (citizen_id, title, employment_type, salary_cents, valid_from, caused_by)
     VALUES ($1, 'Policial militar', 'self_employed', 300000, '2000-01-01', 'seed:teste')`,
    [id],
  );
  return id;
}

/** Alvo NPC parado no local do crime, com casa (domicílio de uma pessoa). */
async function target(): Promise<{ id: string; home: string }> {
  const home = (
    await db.pool.query<{ id: string }>(
      `INSERT INTO places (code, name, kind, region, x, y, z, heading, source)
       VALUES ($1, 'Casa', 'residence', 'los_santos', -120.0, -1500.0, 30.0, 0, 'teste') RETURNING id`,
      [`home:${randomUUID()}`],
    )
  ).rows[0]!.id;
  const id = await insertNpc(db.pool, {
    first_name: 'Suspeito',
    last_name: 'Teste',
    logical_position: { kind: 'coords', ...PLACE },
    position_caused_by: 'seed:teste',
    position_updated_at: new Date(),
  });
  const hh = (await db.pool.query<{ id: string }>(`INSERT INTO households (address, region, place_id) VALUES ('Rua Teste', 'los_santos', $1) RETURNING id`, [home]))
    .rows[0]!.id;
  await db.pool.query(`INSERT INTO household_members (household_id, citizen_id, role) VALUES ($1, $2, 'head')`, [hh, id]);
  return { id, home };
}

/** Ocorrência + policial que viu e identificou (flagrante) + ordem de prisão: abre a operação. */
async function flagranteOrder(author: string, base: Date, crime: Crime = 'robbery', opts = OPTS) {
  const inc = await tx((c) =>
    recordIncident(c, { key: `incident:${randomUUID()}`, crime, perpetrator_citizen_id: author, coords: PLACE, at: base, caused_by: 'test:incident' }),
  );
  const officer = await police();
  const p = await tx((c) =>
    recordPerception(c, {
      key: `perception:${randomUUID()}`,
      incident_id: inc.id,
      observer_citizen_id: officer,
      channel: 'witnessed',
      identified_citizen_id: author,
      confidence: 95,
      at: plus(base, MIN),
      caused_by: 'test:perception',
    }),
  );
  const key = randomUUID();
  const r = await tx((c) => orderArrest(c, { key, target_citizen_id: author, at: plus(base, 5 * MIN), caused_by: 'test:arrest_order' }, opts));
  expect(r.decision).toEqual({ outcome: 'accept', basis: { kind: 'flagrante', id: p.report!.flagrante_id } });
  return { operation_id: r.operation_id!, flagrante_id: p.report!.flagrante_id!, key, incident_id: inc.id };
}

interface AttemptRow {
  id: string;
  attempt_no: number;
  status: string;
  seed: string;
  resolve_at_virtual: Date;
  inputs: CaptureInputs;
  outcome: string | null;
  truth: Record<string, unknown> | null;
}
const attempts = async (op: string) =>
  (
    await db.pool.query<AttemptRow>(
      'SELECT id, attempt_no, status, seed, resolve_at_virtual, inputs, outcome, truth FROM capture_attempts WHERE operation_id = $1 ORDER BY attempt_no',
      [op],
    )
  ).rows;

/** Resolve as tentativas no vencimento até a prisão (no máximo maxAttempts). Devolve a hora da prisão. */
async function resolveUntilArrested(op: string, opts = OPTS): Promise<void> {
  for (let i = 0; i < opts.rules.capture.maxAttempts; i++) {
    const live = (await attempts(op)).find((a) => a.status === 'pending');
    if (!live) break;
    const now = plus(live.resolve_at_virtual, 1000);
    await clockTo(now);
    const r = await tx((c) => resolveAttempt(c, live.id, now, 'test:resolve', opts));
    if (r.status === 'resolved' && r.outcome === 'arrested') return;
  }
  throw new Error('não prendeu');
}

const arrestOf = async (op: string) =>
  (
    await db.pool.query<{ arrest_key: string; citizen_id: string; arrested_at_virtual: Date; arrival_at_virtual: Date; custody_id: string | null; station_place_id: string }>(
      'SELECT arrest_key, citizen_id, arrested_at_virtual, arrival_at_virtual, custody_id, station_place_id FROM custody_arrests WHERE operation_id = $1',
      [op],
    )
  ).rows[0];

const positionOf = async (id: string) =>
  (await db.pool.query<{ p: Record<string, unknown> }>('SELECT logical_position AS p FROM citizens WHERE id = $1', [id])).rows[0]!.p;

const custodyRow = async (id: string) => (await db.pool.query('SELECT * FROM custody WHERE id = $1', [id])).rows[0];

/** Prisão + chegada à delegacia: devolve a custódia aberta em booking. */
async function arrestedAndBooked(op: string, opts = OPTS): Promise<{ custody_id: string; arrival: Date }> {
  await resolveUntilArrested(op, opts);
  const arrest = (await arrestOf(op))!;
  const now = plus(arrest.arrival_at_virtual, MIN);
  await clockTo(now);
  const r = await tx((c) => arriveCustody(c, arrest.arrest_key, now, 'test:arrive', opts));
  if (r.status !== 'opened' && r.status !== 'recaptured') throw new Error(`chegada: ${r.status}`);
  return { custody_id: r.custody_id, arrival: arrest.arrival_at_virtual };
}

/** Posição do jogador gravada na hora VIRTUAL `at` (a presença perto da penitenciária lê o tempo virtual). */
async function playerAt(citizenid: string, x: number, y: number, at: Date): Promise<void> {
  await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'player.position', $2, now(), $3)`, [
    randomUUID(),
    JSON.stringify({ citizenid, coords: { x, y, z: 45 }, heading: 0 }),
    at,
  ]);
}

describe('regras puras', () => {
  const sighting = (id: string, ageH: number, now: Date, source: Sighting['source'] = 'perception', confidence = 90): Sighting => ({
    id,
    source,
    coords: { x: 100 * Number(id), y: 0, z: 0 },
    seen_at: plus(now, -ageH * HOUR),
    confidence,
  });

  it('plano de busca: só avistamentos, peso decai com o tempo, cadastro vale metade, no máximo N áreas', () => {
    const now = T0;
    const plan = planSearch(ARREST.capture, [sighting('1', 0, now), sighting('2', 24, now), sighting('3', 0, now, 'registry_home', 90), sighting('4', 0, now, 'perception', 10)], now);
    expect(plan.map((a) => a.sighting_id)).toEqual(['1', '2', '3']);
    expect(plan[0]).toMatchObject({ weight: 0.9, radius_m: 150 });
    expect(plan[1]).toMatchObject({ weight: 0.45, radius_m: 1350 });
    expect(plan[2]).toMatchObject({ weight: 0.45 });
    // avistamento do futuro não entra
    expect(planSearch(ARREST.capture, [sighting('1', -1, now)], now)).toEqual([]);
  });

  it('teste 14: a mesma tentativa resolvida de novo dá o mesmo resultado (semente + entradas + verdade)', () => {
    const inputs: CaptureInputs = {
      rules_version: 1,
      sighting_ids: ['1'],
      areas: [{ center: { x: 0, y: 0, z: 0 }, radius_m: 150, weight: 0.9, sighting_id: '1' }],
      officers: ['a', 'b'],
      station: null,
      duration_min: 30,
      target: { crime: 'robbery', temper: 70 },
    };
    const truth = { at: T0.toISOString(), alive: true, in_custody: false, coords: { x: 10, y: 0, z: 0 }, covered: true };
    for (const seed of ['capture:x:1', 'capture:x:2', 'capture:y:1']) {
      const a = resolveCapture(DEFAULT_JUSTICE_RULES.capture, seed, inputs, truth);
      expect(resolveCapture(DEFAULT_JUSTICE_RULES.capture, seed, inputs, truth)).toEqual(a);
      expect(a.draws).toHaveLength(3);
    }
    expect(resolveCapture(DEFAULT_JUSTICE_RULES.capture, 'capture:x:1', inputs, { ...truth, covered: false }).outcome).toBe('target_lost');
    expect(resolveCapture(DEFAULT_JUSTICE_RULES.capture, 'capture:x:1', inputs, { ...truth, alive: false }).outcome).toBe('target_dead');
  });

  it('custódia por regra: provisória, pena na faixa, rotina prisional e raio de gatilho', () => {
    expect(decideRemand(ARREST.custody, { crime: 'robbery', basisKind: 'warrant', priorsServed: 0 }).remand).toBe(true);
    expect(decideRemand(ARREST.custody, { crime: 'theft', basisKind: 'warrant', priorsServed: 0 }).remand).toBe(false);
    expect(decideRemand(ARREST.custody, { crime: 'theft', basisKind: 'custody_order', priorsServed: 0 }).remand).toBe(true);
    expect(decideRemand(ARREST.custody, { crime: 'theft', basisKind: 'warrant', priorsServed: 1 }).remand).toBe(true);
    const th = DEFAULT_JUSTICE_RULES.warrantThreshold.theft;
    expect(sentenceDaysFor(DEFAULT_JUSTICE_RULES, { crime: 'theft', score: th, priorsServed: 0 })).toBe(30);
    expect(sentenceDaysFor(DEFAULT_JUSTICE_RULES, { crime: 'theft', score: 2 * th, priorsServed: 0 })).toBe(365);
    expect(sentenceDaysFor(DEFAULT_JUSTICE_RULES, { crime: 'theft', score: th, priorsServed: 2 })).toBe(30 + 180);
    expect(['03:00', '07:30', '09:00', '12:10', '15:00', '18:30', '22:00'].map((h) => prisonBlockAt(new Date(`2026-05-04T${h}:00Z`)))).toEqual([
      'cell',
      'canteen',
      'workshop',
      'canteen',
      'yard',
      'canteen',
      'cell',
    ]);
    expect(checkTriggerRadius(250, 120, 100)).toEqual({ ok: true, required_m: 220 });
    expect(checkTriggerRadius(200, 120, 100).ok).toBe(false);
    expect(checkTriggerRadius(430, 10, 10).ok).toBe(false); // além do alcance do OneSync
    for (const f of JUSTICE_FACILITIES) expect(validateFacility(f, ARREST.custody.triggerRadiusM).ok).toBe(true);
    const far = { ...JUSTICE_FACILITIES[0]!, slots: [...JUSTICE_FACILITIES[0]!.slots, { code: 'cell:far', kind: 'cell' as const, label: 'Longe', x: 900, y: -983, z: 30, staging: 'staging:main' }] };
    expect(validateFacility(far, 250)).toMatchObject({ ok: false, worst_slot: 'cell:far' });
  });

  it('os códigos novos são conhecidos do painel', () => {
    for (const code of ['target_lost', 'recipient_in_custody', 'basis_expired', 'in_custody']) expect(isKnownDetail(code)).toBe(true);
  });
});

describe('operação aberta pela ordem de prisão (§3.6, §4)', () => {
  it('flagrante: uma operação, membros, avistamentos e a 1ª tentativa; flagrante vira used com updated_at', async () => {
    const t = await target();
    const base = plus(T0, HOUR);
    const o = await flagranteOrder(t.id, base);
    const op = (await db.pool.query('SELECT * FROM police_operations WHERE id = $1', [o.operation_id])).rows[0];
    expect(op).toMatchObject({ target_citizen_id: t.id, basis_kind: 'flagrante', basis_id: o.flagrante_id, state: 'searching', mode: 'abstract', outcome: null });
    expect(await count('SELECT 1 FROM police_operation_members WHERE operation_id = $1', [o.operation_id])).toBeGreaterThanOrEqual(1);
    const sources = (await db.pool.query<{ source: string }>('SELECT source FROM target_sightings WHERE operation_id = $1 ORDER BY source', [o.operation_id])).rows.map(
      (r) => r.source,
    );
    expect(sources).toEqual(['perception', 'registry_home']);
    const a = await attempts(o.operation_id);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ attempt_no: 1, status: 'pending', seed: `capture:${SEED}:${o.operation_id}:1` });
    const f = (
      await db.pool.query('SELECT status, used_at_virtual, used_by, updated_at > created_at AS touched FROM flagrante_records WHERE id = $1', [o.flagrante_id])
    ).rows[0];
    expect(f).toEqual({ status: 'used', used_at_virtual: plus(base, 5 * MIN), used_by: `police_operation:${o.operation_id}`, touched: true });
    // used é final: não volta a open
    await expect(db.pool.query(`UPDATE flagrante_records SET status = 'open' WHERE id = $1`, [o.flagrante_id])).rejects.toThrow();
    // reentrega da mesma ordem: mesma operação, nada novo
    const again = await tx((c) => orderArrest(c, { key: o.key, target_citizen_id: t.id, at: plus(base, 6 * MIN), caused_by: 'test:arrest_order' }, OPTS));
    expect(again.operation_id).toBe(o.operation_id);
    expect(await count('SELECT 1 FROM police_operations WHERE target_citizen_id = $1', [t.id])).toBe(1);
    expect(await count(`SELECT 1 FROM world_events WHERE type = 'police.operation_opened' AND payload->>'operation_id' = $1`, [o.operation_id])).toBe(1);
  });

  it('teste 15: avistamento novo não muda a tentativa em curso (instante e entradas fixados na criação)', async () => {
    const t = await target();
    const o = await flagranteOrder(t.id, plus(T0, 2 * HOUR));
    const [a1] = await attempts(o.operation_id);
    await tx((c) =>
      addSighting(c, {
        key: `sighting:${o.operation_id}:informant:1`,
        operation_id: o.operation_id,
        source: 'informant',
        coords: { x: 0, y: 0, z: 0 },
        seen_at: plus(T0, 2 * HOUR + 10 * MIN),
        confidence: 100,
        caused_by: 'test:informant',
      }),
    );
    const [b1] = await attempts(o.operation_id);
    expect(b1).toEqual(a1);
    await expect(db.pool.query(`UPDATE capture_attempts SET resolve_at_virtual = resolve_at_virtual + interval '1 minute' WHERE id = $1`, [a1!.id])).rejects.toThrow();
    await expect(db.pool.query(`UPDATE capture_attempts SET seed = 'outra' WHERE id = $1`, [a1!.id])).rejects.toThrow();
  });

  it('teste 12: o alvo muda de lugar sem ninguém ver → o plano continua o mesmo (e a busca não acha)', async () => {
    const t = await target();
    const base = plus(T0, 3 * HOUR);
    const o = await flagranteOrder(t.id, base);
    const [a1] = await attempts(o.operation_id);
    await clockTo(plus(base, 6 * MIN));
    // Muda a verdade do mundo (longe das áreas), sem percepção nem avistamento novo.
    await moveCitizen(db.pool, {
        citizenId: t.id,
        to: { kind: 'coords', x: -2000, y: 3000, z: 30 },
        causedBy: 'admin:teste',
        directJump: { authorizedBy: 'teste', logger: { warn: () => undefined } },
      });
    const now = plus(a1!.resolve_at_virtual, 1000);
    await clockTo(now);
    const r = await tx((c) => resolveAttempt(c, a1!.id, now, 'test:resolve', OPTS));
    expect(r).toMatchObject({ status: 'resolved', outcome: 'target_lost' });
    const [first, second] = await attempts(o.operation_id);
    expect(first!.truth).toMatchObject({ covered: false });
    expect(second!.inputs.sighting_ids).toEqual(first!.inputs.sighting_ids);
    expect(second!.inputs.areas.map((a) => a.center)).toEqual(first!.inputs.areas.map((a) => a.center));
    // replay (14): mesma semente, mesmas entradas e a verdade gravada → mesmo desfecho
    const truth = first!.truth as { at: string; alive: boolean; in_custody: boolean; coords: null; covered: boolean; draws: number[] };
    const replay = resolveCapture(ARREST.capture, first!.seed, first!.inputs, truth);
    expect(replay.outcome).toBe(first!.outcome);
    expect(replay.draws).toEqual(truth.draws);
    // job reentregue: nada muda
    expect(await tx((c) => resolveAttempt(c, a1!.id, plus(now, MIN), 'test:resolve', OPTS))).toEqual({ status: 'noop', reason: 'closed' });
  });

  it('alvo na cena (materializado): a tentativa fica suspended uma vez; resolve no instante em que ele sai', async () => {
    const t = await target();
    const base = plus(T0, 4 * HOUR);
    const o = await flagranteOrder(t.id, base);
    const [a1] = await attempts(o.operation_id);
    const ev = (state: string, vt: Date) =>
      db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'npc.entity.state', $2, now(), $3)`, [
        randomUUID(),
        JSON.stringify({ citizen_id: t.id, task_id: randomUUID(), state, coords: PLACE, heading: 0 }),
        vt,
      ]);
    await ev('idle', plus(base, 6 * MIN));
    const now = plus(a1!.resolve_at_virtual, 1000);
    await clockTo(now);
    expect(await tx((c) => resolveAttempt(c, a1!.id, now, 'test:resolve', OPTS))).toEqual({ status: 'suspended' });
    expect(await tx((c) => resolveAttempt(c, a1!.id, plus(now, MIN), 'test:resolve', OPTS))).toEqual({ status: 'suspended' });
    expect(await count(`SELECT 1 FROM world_events WHERE type = 'police.capture_attempt_suspended' AND payload->>'attempt_id' = $1`, [a1!.id])).toBe(1);
    const left = plus(now, 10 * MIN);
    await ev('dematerialized', left);
    const later = plus(now, 30 * MIN);
    await clockTo(later);
    const r = await tx((c) => resolveAttempt(c, a1!.id, later, 'test:resolve', OPTS));
    expect(r.status).toBe('resolved');
    const row = (await db.pool.query('SELECT effective_resolve_at_virtual FROM capture_attempts WHERE id = $1', [a1!.id])).rows[0];
    expect(row.effective_resolve_at_virtual).toEqual(left);
  });
});

describe('captura → condução → custódia (§5.2, §6.3; teste 20)', () => {
  it('prende, conduz até a delegacia, booking com since = chegada, sem cela → alerta; com a penitenciária → remand na cela de menor rótulo', async () => {
    const t = await target();
    const base = plus(T0, 5 * HOUR);
    const o = await flagranteOrder(t.id, base);
    await resolveUntilArrested(o.operation_id);
    const arrest = (await arrestOf(o.operation_id))!;
    expect(arrest).toMatchObject({ arrest_key: `arrest:${o.operation_id}`, citizen_id: t.id, custody_id: null, station_place_id: MISSION_ROW });
    expect(arrest.arrival_at_virtual.getTime()).toBeGreaterThan(arrest.arrested_at_virtual.getTime());
    expect(await positionOf(t.id)).toMatchObject({ kind: 'in_transit', to: MISSION_ROW, eta_virtual: arrest.arrival_at_virtual.toISOString() });
    expect((await db.pool.query('SELECT state, outcome FROM police_operations WHERE id = $1', [o.operation_id])).rows[0]).toEqual({
      state: 'transporting',
      outcome: 'arrested',
    });
    // conduzido já conta como preso: R04 e rotina parada
    await tx(async (c) => {
      expect(await isHeld(c, t.id)).toBe(true);
      const s = await readNpcSnapshot(c, t.id, arrest.arrested_at_virtual, { defaultReservationWageCents: 0, lock: false });
      expect(s.snapshot.incapacitated).toBe(true);
      // a rotina civil não mexe no preso (nem fecha a condução: quem fecha é a chegada da custódia)
      const st = await routineStep(c, t.id, { virtualTime: plus(arrest.arrival_at_virtual, MIN), causedBy: 'tick:medium:1', log: pino({ level: 'silent' }) });
      expect(st.skippedBusy).toBe(1);
    });
    expect(
      await count(`SELECT 1 FROM memories WHERE citizen_id = $1 AND source = $2`, [t.id, `witnessed:arrest:${o.operation_id}`]),
    ).toBe(1);

    // chegada antes da hora: nada
    expect(await tx((c) => arriveCustody(c, arrest.arrest_key, plus(arrest.arrival_at_virtual, -1000), 'test:arrive', OPTS))).toEqual({
      status: 'noop',
      reason: 'not_due',
    });
    const now = plus(arrest.arrival_at_virtual, MIN);
    await clockTo(now);
    const r = await tx((c) => arriveCustody(c, arrest.arrest_key, now, 'test:arrive', OPTS));
    expect(r.status).toBe('opened');
    const custodyId = (r as { custody_id: string }).custody_id;
    expect(await tx((c) => arriveCustody(c, arrest.arrest_key, now, 'test:arrive', OPTS))).toEqual({ status: 'noop', reason: 'done' });
    expect(await custodyRow(custodyId)).toMatchObject({
      status: 'booking',
      facility_place_id: MISSION_ROW,
      since_virtual: arrest.arrival_at_virtual,
      cell_slot_id: null,
      basis_kind: 'flagrante',
    });
    expect(await positionOf(t.id)).toEqual({ kind: 'at_place', place_id: MISSION_ROW });
    expect((await db.pool.query('SELECT state, outcome FROM police_operations WHERE id = $1', [o.operation_id])).rows[0]).toEqual({
      state: 'closed',
      outcome: 'arrested',
    });
    expect((await db.pool.query('SELECT demotion_locked_reason FROM citizens WHERE id = $1', [t.id])).rows[0]).toEqual({
      demotion_locked_reason: `custody:${custodyId}`,
    });

    // triagem ainda não venceu
    expect(await tx((c) => reviewCustody(c, custodyId, plus(now, HOUR), 'test:review', OPTS))).toEqual({ status: 'noop', reason: 'not_due' });
    // venceu, mas não há penitenciária com cela: fica em booking e alerta uma vez
    const due = plus(arrest.arrival_at_virtual, 25 * HOUR);
    await clockTo(due);
    expect(await tx((c) => reviewCustody(c, custodyId, due, 'test:review', OPTS))).toEqual({ status: 'no_cell' });
    expect(await tx((c) => reviewCustody(c, custodyId, plus(due, HOUR), 'test:review', OPTS))).toEqual({ status: 'no_cell' });
    expect(await count(`SELECT 1 FROM system_alerts WHERE kind = 'custody.no_cell_available' AND caused_by = $1`, [`custody:${custodyId}`])).toBe(1);
    expect((await custodyRow(custodyId)).status).toBe('booking');

    // a penitenciária entra; a cela escolhida é a livre de menor rótulo
    await seedJusticeFacilities(db.pool);
    expect(await seedJusticeFacilities(db.pool)).toEqual({ places: 0, slots: 0 }); // idempotente
    const expected = (
      await db.pool.query<{ id: string }>(
        `SELECT s.id FROM custody_slots s JOIN places p ON p.id = s.place_id AND p.kind = 'prison'
          WHERE s.kind = 'cell' AND NOT EXISTS (SELECT 1 FROM custody k WHERE k.cell_slot_id = s.id AND k.status IN ('booking', 'remand', 'serving'))
          ORDER BY s.label LIMIT 1`,
      )
    ).rows[0]!.id;
    const later = plus(due, 2 * HOUR);
    await clockTo(later);
    const rv = await tx((c) => reviewCustody(c, custodyId, later, 'test:review', OPTS));
    expect(rv).toEqual({ status: 'remand', cell_slot_id: expected, return_to: 'remand' });
    const k = await custodyRow(custodyId);
    expect(k).toMatchObject({ status: 'remand', cell_slot_id: expected, since_virtual: arrest.arrival_at_virtual });
    // a posição lógica sai da delegacia para a penitenciária (condução abstrata)
    expect(await positionOf(t.id)).toMatchObject({ kind: 'in_transit', from: MISSION_ROW, to: k.facility_place_id });

    // teste 25: sentença por regra e soltura no fim da pena, com memória e o caminho de casa
    await clockTo(plus(later, DAY));
    const s = await tx((c) => sentenceCustody(c, { custody_id: custodyId, convicted: true, at: plus(later, DAY), caused_by: 'test:trial' }, OPTS));
    expect(s.status).toBe('serving');
    const sv = s as { sentence_days: number; sentence_end_virtual: Date };
    expect(sv.sentence_days).toBeGreaterThanOrEqual(365);
    expect(sv.sentence_end_virtual).toEqual(plus(arrest.arrival_at_virtual, sv.sentence_days * DAY));
    expect(await tx((c) => releaseCustody(c, custodyId, 'sentence_served', plus(later, 2 * DAY), 'test:release', OPTS))).toBe(false);
    const end = plus(sv.sentence_end_virtual, HOUR);
    await clockTo(end);
    expect(await tx((c) => releaseCustody(c, custodyId, 'sentence_served', end, 'test:release', OPTS))).toBe(true);
    expect(await tx((c) => releaseCustody(c, custodyId, 'sentence_served', end, 'test:release', OPTS))).toBe(false);
    expect(await custodyRow(custodyId)).toMatchObject({ status: 'released', release_reason: 'sentence_served', released_at_virtual: sv.sentence_end_virtual });
    expect(await positionOf(t.id)).toMatchObject({ kind: 'in_transit', to: t.home });
    expect((await db.pool.query('SELECT demotion_locked_reason FROM citizens WHERE id = $1', [t.id])).rows[0]).toEqual({ demotion_locked_reason: null });
    expect(await count(`SELECT 1 FROM memories WHERE citizen_id = $1 AND source = $2`, [t.id, `witnessed:custody:${custodyId}`])).toBe(1);
    await tx(async (c) => expect(await isHeld(c, t.id)).toBe(false));
    // custódia encerrada não muda
    await expect(db.pool.query(`UPDATE custody SET status = 'booking' WHERE id = $1`, [custodyId])).rejects.toThrow();
  });

  it('absolvição solta na hora (released acquitted)', async () => {
    const t = await target();
    const o = await flagranteOrder(t.id, plus(T0, 6 * HOUR), 'theft');
    const { custody_id } = await arrestedAndBooked(o.operation_id);
    const now = plus(T0, 2 * DAY);
    await clockTo(now);
    expect(await tx((c) => sentenceCustody(c, { custody_id, convicted: false, at: now, caused_by: 'test:trial' }, OPTS))).toEqual({ status: 'released' });
    expect(await custodyRow(custody_id)).toMatchObject({ status: 'released', release_reason: 'acquitted' });
  });

  it('furto sem antecedente: depois da triagem, solto para responder em liberdade', async () => {
    const t = await target();
    const o = await flagranteOrder(t.id, plus(T0, 7 * HOUR), 'theft');
    const { custody_id, arrival } = await arrestedAndBooked(o.operation_id);
    const due = plus(arrival, 25 * HOUR);
    await clockTo(due);
    expect(await tx((c) => reviewCustody(c, custody_id, due, 'test:review', OPTS))).toEqual({ status: 'released' });
    expect(await custodyRow(custody_id)).toMatchObject({ status: 'released', release_reason: 'released_pending_trial' });
  });
});

describe('fuga e recaptura da mesma custódia (§6.6; teste 26)', () => {
  it('jogador no raio adia o sorteio; sem ele, foge; a recaptura reabre a mesma custódia', async () => {
    const t = await target();
    const base = plus(T0, 8 * HOUR);
    const o = await flagranteOrder(t.id, base, 'robbery', ESCAPE_OPTS);
    const { custody_id, arrival } = await arrestedAndBooked(o.operation_id, ESCAPE_OPTS);
    const due = plus(arrival, 25 * HOUR);
    await clockTo(due);
    expect((await tx((c) => reviewCustody(c, custody_id, due, 'test:review', ESCAPE_OPTS))).status).toBe('remand');
    const prisonId = (await custodyRow(custody_id)).facility_place_id;

    const cid = `LW${randomUUID().slice(0, 8).toUpperCase()}`;
    const day = plus(due, DAY);
    await clockTo(day);
    const dayKey = day.toISOString().slice(0, 10);
    // posição no relógio de parede, fora da janela virtual: não conta (o replay vê o mesmo)
    await db.pool.query(`INSERT INTO world_events (id, type, payload, occurred_at, virtual_time) VALUES ($1, 'player.position', $2, now(), $3)`, [
      randomUUID(),
      JSON.stringify({ citizenid: cid, coords: { x: PRISON.x + 50, y: PRISON.y, z: 45 }, heading: 0 }),
      plus(day, -2 * HOUR),
    ]);
    await playerAt(cid, PRISON.x + 50, PRISON.y, plus(day, -10 * MIN));
    expect(await tx((c) => drawCustodyEscape(c, custody_id, dayKey, day, 'test:escape', ESCAPE_OPTS))).toEqual({ status: 'postponed' });
    expect((await custodyRow(custody_id)).status).toBe('remand');
    // o adiamento fica gravado com a versão das regras da custódia; o mesmo dia não sorteia de novo
    const drawsOf = async () =>
      (
        await db.pool.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM world_events WHERE type = 'justice.custody_escape_draw' AND payload->>'custody_id' = $1 ORDER BY virtual_time, ingest_seq`,
          [custody_id],
        )
      ).rows.map((r) => r.payload);
    const rulesVersion = (await custodyRow(custody_id)).rules_version;
    expect(await drawsOf()).toEqual([{ custody_id, day: dayKey, result: 'postponed', rules_version: rulesVersion }]);
    await playerAt(cid, PRISON.x + 3000, PRISON.y, day); // o jogador foi embora
    expect(await tx((c) => drawCustodyEscape(c, custody_id, dayKey, day, 'test:escape', ESCAPE_OPTS))).toEqual({ status: 'postponed' });

    // dia seguinte, sem jogador no raio: foge. A regra é a congelada na custódia, não a de agora.
    const day2 = plus(day, DAY);
    await clockTo(day2);
    const day2Key = day2.toISOString().slice(0, 10);
    const esc = await tx((c) => drawCustodyEscape(c, custody_id, day2Key, day2, 'test:escape', { ...ESCAPE_OPTS, rules: ARREST }));
    expect((await drawsOf()).map((p) => p.result)).toEqual(['postponed', 'escaped']);
    expect(esc.status).toBe('escaped');
    const recapture = (esc as { operation_id: string }).operation_id;
    expect(await custodyRow(custody_id)).toMatchObject({ status: 'escaped', decision_inputs: expect.objectContaining({ escaped_from: 'remand' }) });
    expect((await db.pool.query('SELECT basis_kind, basis_id FROM police_operations WHERE id = $1', [recapture])).rows[0]).toEqual({
      basis_kind: 'custody_order',
      basis_id: custody_id,
    });
    expect(await positionOf(t.id)).toMatchObject({ kind: 'in_transit', to: t.home });
    expect(prisonId).not.toBe(MISSION_ROW);
    await tx(async (c) => {
      expect(await isHeld(c, t.id)).toBe(false);
      expect((await activeCustodyOf(c, t.id))?.id).toBe(custody_id);
    });
    // foragido não migra nem é rebaixado (27), e continua vivo e na região (28)
    await expect(
      tx((c) => migrateIndividuals(c, { citizenIds: [t.id], toRegion: 'sandy_shores', idempotencyKey: `mig:${t.id}`, causedBy: 'admin:teste', virtualTime: day2 })),
    ).rejects.toThrow(/custódia/);
    const dem = await tx((c) => demoteInTx(c, { citizenId: t.id, source: `admin:${randomUUID()}`, causedBy: 'admin:teste', virtualTime: day2 }));
    expect(dem.outcome).toBe('locked');
    expect((dem as { locks: Record<string, string[]> }).locks[t.id]).toContain('in_custody');
    expect((await db.pool.query('SELECT status, region, population_tier FROM citizens WHERE id = $1', [t.id])).rows[0]).toEqual({
      status: 'alive',
      region: 'los_santos',
      population_tier: 'individual',
    });

    // recaptura: a chegada reabre a MESMA custódia em booking e a revisão volta para remand
    const back = await arrestedAndBooked(recapture, ESCAPE_OPTS);
    expect(back.custody_id).toBe(custody_id);
    expect(await count('SELECT 1 FROM custody WHERE citizen_id = $1', [t.id])).toBe(1);
    expect(await custodyRow(custody_id)).toMatchObject({
      status: 'booking',
      since_virtual: arrival,
      decision_inputs: expect.objectContaining({ return_to: 'remand' }),
    });
    const due2 = plus(back.arrival, 25 * HOUR);
    await clockTo(due2);
    expect(await tx((c) => reviewCustody(c, custody_id, due2, 'test:review', ESCAPE_OPTS))).toMatchObject({ status: 'remand', return_to: 'remand' });
    expect(await count(`SELECT 1 FROM world_events WHERE type = 'justice.custody_recaptured' AND payload->>'custody_id' = $1`, [custody_id])).toBe(1);
  });
});

describe('índices de unicidade (teste 21)', () => {
  it('uma operação viva por alvo, uma tentativa viva por operação, uma prisão por operação, uma custódia ativa por pessoa e por cela', async () => {
    const t = await target();
    const o = await flagranteOrder(t.id, plus(T0, 9 * HOUR));
    const op = (await db.pool.query('SELECT * FROM police_operations WHERE id = $1', [o.operation_id])).rows[0];
    await expect(
      db.pool.query(
        `INSERT INTO police_operations (idempotency_key, target_citizen_id, basis_kind, basis_id, state, opened_at_virtual, state_at_virtual, rules_version, caused_by)
         VALUES ($1, $2, 'flagrante', $3, 'searching', $4, $4, $5, 'test:dup')`,
        [`op:dup:${randomUUID()}`, t.id, op.basis_id, op.opened_at_virtual, op.rules_version],
      ),
    ).rejects.toThrow(/duplicate key|unique/);
    const [a1] = await attempts(o.operation_id);
    await expect(
      db.pool.query(
        `INSERT INTO capture_attempts (operation_id, attempt_no, mode, seed, created_at_virtual, resolve_at_virtual, inputs, rules_version, caused_by)
         SELECT operation_id, 2, mode, seed || ':2', created_at_virtual, resolve_at_virtual, inputs, rules_version, 'test:dup' FROM capture_attempts WHERE id = $1`,
        [a1!.id],
      ),
    ).rejects.toThrow(/duplicate key|unique/);

    const { custody_id } = await arrestedAndBooked(o.operation_id);
    const arrest = (await arrestOf(o.operation_id))!;
    await expect(
      db.pool.query(
        `INSERT INTO custody_arrests (arrest_key, operation_id, attempt_id, citizen_id, mode, station_place_id, arrested_at_virtual, arrival_at_virtual, caused_by)
         SELECT arrest_key, operation_id, attempt_id, citizen_id, mode, station_place_id, arrested_at_virtual, arrival_at_virtual, 'test:dup'
           FROM custody_arrests WHERE arrest_key = $1`,
        [arrest.arrest_key],
      ),
    ).rejects.toThrow(/duplicate key|unique/);
    const dupCustody = `INSERT INTO custody (citizen_id, basis_kind, basis_id, operation_id, status, facility_place_id, cell_slot_id, since_virtual,
                                             status_at_virtual, rules_version, caused_by, updated_by)
                        SELECT $1, basis_kind, basis_id, operation_id, $3, facility_place_id, $2, since_virtual, since_virtual, rules_version, 'test:dup', 'test:dup'
                          FROM custody WHERE id = $4`;
    await expect(db.pool.query(dupCustody, [t.id, null, 'booking', custody_id])).rejects.toThrow(/duplicate key|unique/);
    // cela ocupada por outra custódia ativa (a do fluxo de fuga, em remand)
    const busy = (await db.pool.query<{ cell_slot_id: string }>(`SELECT cell_slot_id FROM custody WHERE status = 'remand' AND cell_slot_id IS NOT NULL LIMIT 1`)).rows[0]!;
    const other = await target();
    await expect(db.pool.query(dupCustody, [other.id, busy.cell_slot_id, 'remand', custody_id])).rejects.toThrow(/duplicate key|unique/);
  });
});

describe('mandado: vencimento e cumprimento', () => {
  async function grantedWarrant(author: string, base: Date): Promise<string> {
    const inc = await tx((c) =>
      recordIncident(c, { key: `incident:${randomUUID()}`, crime: 'theft', perpetrator_citizen_id: author, coords: PLACE, at: base, caused_by: 'test:incident' }),
    );
    for (let i = 0; i < 2; i++) {
      const observer = await insertNpc(db.pool, { first_name: 'Testemunha', last_name: 'Teste' });
      const p = await tx((c) =>
        recordPerception(c, {
          key: `perception:${randomUUID()}`,
          incident_id: inc.id,
          observer_citizen_id: observer,
          channel: 'witnessed',
          identified_citizen_id: author,
          confidence: 80,
          at: plus(base, MIN),
          caused_by: 'test:perception',
        }),
      );
      await tx((c) => reportPerception(c, { perception_id: p.id, institution: 'police', at: plus(base, 2 * MIN), caused_by: 'test:report' }));
    }
    const caseId = (await db.pool.query<{ id: string }>('SELECT id FROM legal_cases WHERE incident_id = $1', [inc.id])).rows[0]!.id;
    const req = await tx((c) => requestWarrant(c, { case_id: caseId, target_citizen_id: author, institution: 'police', at: plus(base, 3 * MIN), caused_by: 'test:req' }));
    if (!req.requested) throw new Error('não pediu');
    const d = await tx((c) => decideWarrant(c, { warrant_id: req.warrant_id, at: plus(base, 4 * MIN), decided_by: 'job:warrant_decide:x' }));
    expect(d.status).toBe('granted');
    return req.warrant_id;
  }

  it('vencido: grava expired, cancela a tentativa viva e fecha a operação (basis_expired); a prisão grava served', async () => {
    const base = plus(T0, 10 * HOUR);
    const t = await target();
    const w = await grantedWarrant(t.id, base);
    await police();
    const order = await tx((c) => orderArrest(c, { key: randomUUID(), target_citizen_id: t.id, at: plus(base, 10 * MIN), caused_by: 'test:arrest_order' }, OPTS));
    expect(order.decision).toEqual({ outcome: 'accept', basis: { kind: 'warrant', id: w } });
    const exp = (await db.pool.query<{ e: Date }>('SELECT expires_at_virtual AS e FROM warrants WHERE id = $1', [w])).rows[0]!.e;
    expect(await tx((c) => expireWarrant(c, w, plus(exp, -MIN), 'test:expire'))).toBe(false);
    expect(await tx((c) => expireWarrant(c, w, plus(exp, MIN), 'test:expire'))).toBe(true);
    expect(await tx((c) => expireWarrant(c, w, plus(exp, 2 * MIN), 'test:expire'))).toBe(false);
    expect((await db.pool.query('SELECT status FROM warrants WHERE id = $1', [w])).rows[0]).toEqual({ status: 'expired' });
    expect((await attempts(order.operation_id!))[0]!.status).toBe('cancelled');
    expect((await db.pool.query('SELECT state, outcome FROM police_operations WHERE id = $1', [order.operation_id])).rows[0]).toEqual({
      state: 'closed',
      outcome: 'aborted',
    });
    expect(
      await count(`SELECT 1 FROM world_events WHERE type = 'police.capture_attempt_cancelled' AND payload->>'detail' = 'basis_expired' AND payload->>'operation_id' = $1`, [
        order.operation_id,
      ]),
    ).toBe(1);

    // outro alvo, mandado vigente: a prisão cumpre o mandado
    const t2 = await target();
    const w2 = await grantedWarrant(t2.id, base);
    const o2 = await tx((c) => orderArrest(c, { key: randomUUID(), target_citizen_id: t2.id, at: plus(base, 10 * MIN), caused_by: 'test:arrest_order' }, OPTS));
    await resolveUntilArrested(o2.operation_id!);
    expect((await db.pool.query('SELECT status FROM warrants WHERE id = $1', [w2])).rows[0]).toEqual({ status: 'served' });
  });

  it('mandado que caiu sem o warrant_expire ver a operação: a resolução cancela, fecha aborted e não prende', async () => {
    const base = plus(T0, 12 * HOUR);
    const t = await target();
    const w = await grantedWarrant(t.id, base);
    await police();
    const order = await tx((c) => orderArrest(c, { key: randomUUID(), target_citizen_id: t.id, at: plus(base, 10 * MIN), caused_by: 'test:arrest_order' }, OPTS));
    expect(order.operation_id).not.toBeNull();
    // corrida perdida: o mandado vira expired por fora, e a operação continua viva
    await db.pool.query(`UPDATE warrants SET status = 'expired' WHERE id = $1`, [w]);
    const [a1] = await attempts(order.operation_id!);
    const now = plus(a1!.resolve_at_virtual, MIN);
    await clockTo(now);
    expect(await tx((c) => resolveAttempt(c, a1!.id, now, 'test:resolve', OPTS))).toEqual({ status: 'cancelled', detail: 'basis_expired' });
    expect((await attempts(order.operation_id!))[0]).toMatchObject({ status: 'cancelled', outcome: null });
    expect((await db.pool.query('SELECT state, outcome FROM police_operations WHERE id = $1', [order.operation_id])).rows[0]).toEqual({
      state: 'closed',
      outcome: 'aborted',
    });
    expect(await arrestOf(order.operation_id!)).toBeUndefined();
    await tx(async (c) => expect(await isHeld(c, t.id)).toBe(false));
    // a reentrega não faz nada
    expect(await tx((c) => resolveAttempt(c, a1!.id, now, 'test:resolve', OPTS))).toEqual({ status: 'noop', reason: 'closed' });
    // e a operação não reabre sobre a base caída (trava e confere a base antes do INSERT)
    expect(
      await tx((c) => openOperation(c, { basis: { kind: 'warrant', id: w }, target_citizen_id: t.id, at: now, caused_by: 'test:reopen' }, OPTS)),
    ).toEqual({ operation_id: null, created: false, refused: 'basis_invalid' });
  });
});

describe('alvo rebaixado (corrida com o rebaixamento)', () => {
  it('a ordem de prisão recusa (target_absent) e a operação não nasce para um cidadão agregado', async () => {
    const id = await insertNpc(db.pool, { first_name: `Rebaixado${randomUUID().slice(0, 6)}`, last_name: 'Teste' });
    const base = plus(T0, 13 * HOUR);
    // rebaixado antes de qualquer memória sobre ele (sem travas): agora o alvo é agregado
    await clockTo(base);
    const dem = await tx((c) => demoteInTx(c, { citizenId: id, source: `admin:${randomUUID()}`, causedBy: 'admin:teste', virtualTime: base }));
    expect(dem.outcome).toBe('demoted');
    const inc = await tx((c) =>
      recordIncident(c, { key: `incident:${randomUUID()}`, crime: 'robbery', perpetrator_citizen_id: id, coords: PLACE, at: base, caused_by: 'test:incident' }),
    );
    const officer = await police();
    const p = await tx((c) =>
      recordPerception(c, {
        key: `perception:${randomUUID()}`,
        incident_id: inc.id,
        observer_citizen_id: officer,
        channel: 'witnessed',
        identified_citizen_id: id,
        confidence: 95,
        at: plus(base, MIN),
        caused_by: 'test:perception',
      }),
    );
    const flagrante = p.report!.flagrante_id!;
    const r = await tx((c) => orderArrest(c, { key: randomUUID(), target_citizen_id: id, at: plus(base, 5 * MIN), caused_by: 'test:arrest_order' }, OPTS));
    expect(r).toEqual({ decision: { outcome: 'decline', reasons: [], detail: 'target_absent' }, operation_id: null });
    expect(
      await tx((c) => openOperation(c, { basis: { kind: 'flagrante', id: flagrante }, target_citizen_id: id, at: plus(base, 5 * MIN), caused_by: 'test:open' }, OPTS)),
    ).toEqual({ operation_id: null, created: false, refused: 'target_not_individual' });
    expect(await count('SELECT 1 FROM police_operations WHERE target_citizen_id = $1', [id])).toBe(0);
  });

  it('regra pura: NPC agregado não tem base legal que valha (target_absent)', () => {
    const id = randomUUID();
    expect(
      checkLegalBasis(
        { target: { citizen_id: id, kind: 'npc', status: 'alive', population_tier: 'aggregated' }, warrants: [], flagrantes: [], escaped_custody_ids: [randomUUID()] },
        T0,
      ),
    ).toEqual({ outcome: 'decline', reasons: [], detail: 'target_absent' });
  });
});

describe('regras congeladas na tentativa (§5.1/§5.2)', () => {
  it('a resolução usa a versão das regras gravada nas entradas, não a configuração de agora', async () => {
    const t = await target();
    const o = await flagranteOrder(t.id, plus(T0, 14 * HOUR));
    const [a1] = await attempts(o.operation_id);
    const now = plus(a1!.resolve_at_virtual, MIN);
    await clockTo(now);
    // regras de agora: ninguém é achado nunca
    const never: JusticeRules = { ...ARREST, capture: { ...ARREST.capture, findCovered: 0, findPerOfficer: 0, findUncovered: 0 } };
    await tx((c) => resolveAttempt(c, a1!.id, now, 'test:resolve', { ...OPTS, rules: never }));
    const row = (await attempts(o.operation_id))[0]!;
    const truth = row.truth as { at: string; alive: boolean; in_custody: boolean; coords: { x: number; y: number; z: number } | null; covered: boolean };
    const frozen = resolveCapture(ARREST.capture, row.seed, row.inputs, {
      at: truth.at,
      alive: truth.alive,
      in_custody: truth.in_custody,
      coords: truth.coords,
      covered: truth.covered,
    });
    expect(row.outcome).toBe(frozen.outcome);
  });
});

describe('fila da justiça (tick enfileira, worker executa)', () => {
  it('enfileira só o que venceu, uma vez por chave; o worker resolve e a reentrega não muda nada', async () => {
    const t = await target();
    const o = await flagranteOrder(t.id, plus(T0, 11 * HOUR));
    const [a1] = await attempts(o.operation_id);
    const jobsOf = (ref: string) => count(`SELECT 1 FROM justice_jobs WHERE kind = 'capture_resolve' AND ref_id = $1`, [ref]);
    await tx((c) => enqueueJusticeDue(c, plus(a1!.resolve_at_virtual, -MIN), 'tick:1', OPTS));
    expect(await jobsOf(a1!.id)).toBe(0);
    const now = plus(a1!.resolve_at_virtual, MIN);
    await clockTo(now);
    await tx((c) => enqueueJusticeDue(c, now, 'tick:2', OPTS));
    await tx((c) => enqueueJusticeDue(c, now, 'tick:3', OPTS));
    expect(await jobsOf(a1!.id)).toBe(1);
    await runJusticeJobs(db.pool, { now, ...OPTS });
    const job = (await db.pool.query('SELECT status, attempts FROM justice_jobs WHERE ref_id = $1', [a1!.id])).rows[0];
    expect(job).toEqual({ status: 'done', attempts: 0 });
    const after = await attempts(o.operation_id);
    expect(after[0]!.status).toBe('resolved');
    await runJusticeJobs(db.pool, { now, ...OPTS });
    expect(await attempts(o.operation_id)).toEqual(after);
  });

  it('job que falha 5 vezes fica dead e vira alerta do painel (justice.job_dead), uma vez', async () => {
    const ghost = randomUUID(); // tentativa inexistente: o corpo do job lança
    const id = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO justice_jobs (dedupe_key, kind, ref_id, virtual_time, caused_by, attempts) VALUES ($1, 'capture_resolve', $2, $3, 'tick:teste', 4) RETURNING id::text`,
        [`capture_resolve:${ghost}`, ghost, T0],
      )
    ).rows[0]!.id;
    const report = await runJusticeJobs(db.pool, { now: T0, limit: 200, ...OPTS });
    expect(report.dead).toBeGreaterThanOrEqual(1);
    expect((await db.pool.query('SELECT status, attempts FROM justice_jobs WHERE id = $1', [id])).rows[0]).toEqual({ status: 'dead', attempts: 5 });
    const alerts = await db.pool.query<{ severity: string; detail: Record<string, unknown> }>(
      `SELECT severity, detail FROM system_alerts WHERE kind = 'justice.job_dead' AND caused_by = $1`,
      [`justice_job:${id}`],
    );
    expect(alerts.rows).toEqual([{ severity: 'critical', detail: expect.objectContaining({ job_id: id, kind: 'capture_resolve', attempts: 5 }) }]);
    await runJusticeJobs(db.pool, { now: T0, limit: 200, ...OPTS });
    expect(await count(`SELECT 1 FROM system_alerts WHERE kind = 'justice.job_dead' AND caused_by = $1`, [`justice_job:${id}`])).toBe(1);
  });
});

// ADR 0014, Leva 1 (LEI-02 e LEI-07): a justiça lê o vigente de `policy_params` pelo gancho
// `rulesAt`, ligado como no runtime com LW_LAWS_L1_ENABLED. Os seeds saem das regras do teste.
describe('leis da Leva 1 na justiça (ADR 0014)', () => {
  const LAW_OPTS = { ...OPTS, rulesAt: justiceRulesAt(lawSeeds(ARREST, 4)) };

  async function law(param: string, scope: string, value: number, week: string): Promise<void> {
    await db.pool.query(
      `INSERT INTO policy_params (param, scope, value, valid_from_week, caused_by, created_virtual) VALUES ($1, $2, $3, $4, $5, $6)`,
      [param, scope, value, week, `bill:${randomUUID()}:enacted`, T0],
    );
  }

  /** Início de uma semana ISO livre (depois do relógio do mundo), 01:00. */
  async function freshWeek(): Promise<Date> {
    const vt = (await db.pool.query<{ v: Date }>('SELECT virtual_time AS v FROM world_clock')).rows[0]!.v;
    const start = plus(nextWeek(weekOf(vt)).start, HOUR);
    await clockTo(start);
    return start;
  }

  it('LEI-02: escala das penas de 15.000 vigente em W+1; a sentença de W usa a faixa antiga, a de W+1 a faixa × 1,5; versões diferentes e replay igual', async () => {
    await seedJusticeFacilities(db.pool);
    const base = await freshWeek();
    const w = weekOf(base);
    await law('justice.sentence_scale_bps', 'state', 15_000, nextWeek(w).period);
    const sentence = async (at: Date) => {
      const t = await target();
      const o = await flagranteOrder(t.id, at, 'theft', LAW_OPTS);
      const { custody_id } = await arrestedAndBooked(o.operation_id, LAW_OPTS);
      const row0 = await custodyRow(custody_id);
      const now = plus(row0.status_at_virtual, MIN);
      await clockTo(now);
      const s = await tx((c) => sentenceCustody(c, { custody_id, convicted: true, at: now, caused_by: 'test:trial' }, LAW_OPTS));
      expect(s.status).toBe('serving');
      return { row: await custodyRow(custody_id), at: now };
    };
    const a = await sentence(base);
    expect(weekOf(a.at).period).toBe(w.period);
    const b = await sentence(plus(nextWeek(w).start, HOUR));
    const [lo, hi] = ARREST.custody.sentenceDays.theft;
    expect(a.row.sentence_days).toBe(lo);
    expect(b.row.sentence_days).toBe(Math.trunc((lo * 15_000) / 10_000));
    expect(a.row.rules_version).not.toBe(b.row.rules_version);
    const ra = await tx((c) => justiceRulesOf(c, a.row.rules_version));
    const rb = await tx((c) => justiceRulesOf(c, b.row.rules_version));
    expect(ra.custody.sentenceDays.theft).toEqual([lo, hi]);
    expect(rb.custody.sentenceDays.theft).toEqual([Math.trunc((lo * 15_000) / 10_000), Math.trunc((hi * 15_000) / 10_000)]);
    // Replay: a regra gravada e as entradas gravadas dão o mesmo número de dias.
    for (const [row, rules] of [
      [a.row, ra],
      [b.row, rb],
    ] as const) {
      const s = row.decision_inputs.sentence as { crime: Crime; score: number; priors_served: number; sentence_days: number };
      expect(sentenceDaysFor(rules, { crime: s.crime, score: s.score, priorsServed: s.priors_served })).toBe(row.sentence_days);
    }
  });

  it('LEI-07: 6 policiais no estado e 2 em Sandy Shores; a captura usa o da região do alvo e grava o valor e o escopo lidos', async () => {
    const base = await freshWeek();
    const w = weekOf(base).period;
    await law('police.officers_per_operation', 'state', 6, w);
    await law('police.officers_per_operation', 'sandy_shores', 2, w);
    for (let i = 0; i < 10; i++) await police();
    const ls = await target();
    const ss = await insertNpc(db.pool, {
      first_name: 'Suspeito',
      last_name: 'Interior',
      region: 'sandy_shores',
      logical_position: { kind: 'coords', ...PLACE },
      position_caused_by: 'seed:teste',
      position_updated_at: new Date(),
    });
    const opLs = await flagranteOrder(ls.id, base, 'robbery', LAW_OPTS);
    const opSs = await flagranteOrder(ss, plus(base, 10 * MIN), 'robbery', LAW_OPTS);
    const [aLs] = await attempts(opLs.operation_id);
    const [aSs] = await attempts(opSs.operation_id);
    expect(aLs!.inputs.officers).toHaveLength(6);
    expect(aSs!.inputs.officers).toHaveLength(2);
    expect(aLs!.inputs.policy).toMatchObject({ 'police.officers_per_operation': { value: 6, scope: 'state' } });
    expect(aSs!.inputs.policy).toMatchObject({ 'police.officers_per_operation': { value: 2, scope: 'sandy_shores' } });
    const regions = (await db.pool.query<{ id: string; region: string }>('SELECT id, region FROM police_operations WHERE id = ANY($1::uuid[])', [[opLs.operation_id, opSs.operation_id]])).rows;
    expect(Object.fromEntries(regions.map((r) => [r.id, r.region]))).toEqual({ [opLs.operation_id]: 'los_santos', [opSs.operation_id]: 'sandy_shores' });
    // Sem o gancho (lei desligada), a mesma regra da configuração.
    expect(OPTS.rules.capture.maxOfficers).toBe(DEFAULT_JUSTICE_RULES.capture.maxOfficers);
  });
});
