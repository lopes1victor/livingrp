// Imprensa com matérias (F5-09, ADR 0016). Templates (puros): cada tipo e cada linha, o tom pela linha
// e pelo sentido do fato, e nenhum nome de quem não é figura pública. No banco: um fato vira uma matéria
// por veículo que o cobre, o mais antigo primeiro; teto por hora real; janela de 48 h virtuais; nada do
// seed; idempotente; a prisão do governador leva o efeito na pesquisa uma vez (public_facts), e as
// outras matérias levam 0; o fato com efeito sai primeiro e, se vencer sem matéria, vira alerta.
// Vazamento do diretor (POL_LEAK e segredo) vira matéria; a traição de voto não. Rota: feed paginado,
// 401 sem token, 404 sem a capacidade.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import { approvalPenalty } from '../src/domain/government/crisis.js';
import { bindPlayerGovernor, govOptions, seedGovernment } from '../src/domain/government/index.js';
import { ensureJusticeRules } from '../src/domain/justice/repository.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { approvalPtsOf, ensurePressFeedSupport, listArticles, PressFeed, pressQueue } from '../src/domain/press/feed.js';
import { factKey, OUTLET_INFO, renderArticle, toneOf, weekWords, type NewsFact } from '../src/domain/press/templates.js';
import { ingestEvents } from '../src/events/ingest.js';
import { EventHandlerRegistry } from '../src/events/registry.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { regionOfFor } from '../src/tasks/density.js';
import { VirtualClock } from '../src/clock/clock.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const AT = new Date('2027-01-12T08:00:00.000Z');
const base = { at: AT, region: null };

describe('templates da imprensa (puros)', () => {
  it('o tom vem da linha e do sentido do fato', () => {
    const veto: NewsFact = { ...base, kind: 'bill', ref: 'b:vetoed', status: 'vetoed', number: 7, title: 'Taxa da orla' };
    const passed: NewsFact = { ...base, kind: 'bill', ref: 'b:passed', status: 'passed', number: 7, title: 'Taxa da orla' };
    const down: NewsFact = { ...base, kind: 'crisis', sub: 'rating', ref: 'rating.2', grade: 'C', outlook: 'negative', prev: 'B-' };
    const up: NewsFact = { ...base, kind: 'crisis', sub: 'rating', ref: 'rating.3', grade: 'B', outlook: 'stable', prev: 'B-' };
    expect([toneOf('neutral', veto), toneOf('governista', veto), toneOf('oposicao', veto)]).toEqual(['neutral', 'favorable', 'critical']);
    expect([toneOf('governista', passed), toneOf('oposicao', passed)]).toEqual(['neutral', 'neutral']);
    expect([toneOf('governista', down), toneOf('oposicao', down)]).toEqual(['neutral', 'critical']);
    expect([toneOf('governista', up), toneOf('oposicao', up)]).toEqual(['favorable', 'neutral']);
  });

  it('o corpo é o mesmo nos três veículos; a manchete muda com a linha', () => {
    const f: NewsFact = { ...base, kind: 'freeze', ref: 'ev1', week: '2027-W03', up: [{ area: 'health', bps: 1500 }], down: [] };
    const d = renderArticle(f, 'diario', null);
    const m = renderArticle(f, 'mirante', null);
    const v = renderArticle(f, 'voz', null);
    expect(d.headline).toBe('Governo contingencia gasto de Saúde');
    expect(v.headline).toBe('Governo corta verba de Saúde');
    expect(d.body).toBe('Decreto de contingenciamento segurou 15,00% da Saúde a partir da semana de 18/01. O dinheiro ficou no tesouro.');
    expect(m.body.endsWith(d.body)).toBe(true);
    expect(v.body.endsWith(d.body)).toBe(true);
    expect([d.tone, m.tone, v.tone]).toEqual(['neutral', 'favorable', 'critical']);
  });

  it('prisão: nome só de figura pública; o suspeito anônimo não tem nome', () => {
    const anon: NewsFact = { ...base, region: 'sandy_shores', kind: 'arrest', ref: 'op1', crime: 'robbery', publicName: null, office: null, female: false, governor: false };
    const a = renderArticle(anon, 'diario', 'Sandy Shores');
    expect(a.headline).toBe('Suspeito é preso por roubo em Sandy Shores');
    expect(a.body).toBe('Um suspeito foi preso em operação policial por roubo em Sandy Shores. O nome não foi divulgado.');
    const gov: NewsFact = { ...base, kind: 'arrest', ref: 'op2', crime: 'homicide', publicName: 'Ana Souza', office: 'governadora', female: true, governor: true };
    expect(renderArticle(gov, 'diario', null).headline).toBe('Governadora Ana Souza é presa por homicídio');
    expect(approvalPtsOf(gov)).toBe(-5);
    expect(approvalPtsOf({ ...gov, crime: 'corruption' })).toBe(-3);
    expect(approvalPtsOf(anon)).toBe(0);
  });

  it('caso aberto: o crime e a região, nunca o suspeito; só o Diário cobre polícia', () => {
    const c: NewsFact = { ...base, region: 'los_santos', kind: 'case', ref: 'case1', crime: 'assault' };
    expect(renderArticle(c, 'diario', 'Los Santos')).toEqual({
      headline: 'Polícia investiga agressão em Los Santos',
      body: 'A polícia abriu inquérito por agressão em Los Santos.',
      tone: 'neutral',
    });
    expect(OUTLET_INFO.mirante.covers).not.toContain('case');
    expect(OUTLET_INFO.voz.covers).not.toContain('arrest');
  });

  it('todos os tipos rendem texto dentro dos limites', () => {
    const facts: NewsFact[] = [
      { ...base, kind: 'bill', ref: 'b:r', status: 'rejected', number: 3, title: 'x'.repeat(120) },
      { ...base, kind: 'bill', ref: 'b:e', status: 'enacted', number: 3, title: 'Lei' },
      { ...base, kind: 'decree', ref: 'ev2', week: '2027-W04' },
      { ...base, kind: 'freeze', ref: 'ev3', week: '2027-W04', up: [], down: [{ area: 'security', from: 2000, to: 0 }] },
      { ...base, kind: 'crisis', sub: 'bond', ref: 'bond.s1', principalCents: 500_000_000, rateBpsWeek: 45, grade: 'B-' },
      { ...base, kind: 'crisis', sub: 'payroll', ref: 'payroll.health.2027-W01', area: 'health', week: '2027-W01', amountCents: 1_234_500, days: 8 },
    ];
    for (const f of facts) {
      for (const o of ['diario', 'mirante', 'voz'] as const) {
        const a = renderArticle(f, o, null);
        expect(a.headline.length).toBeGreaterThan(0);
        expect(a.headline.length).toBeLessThanOrEqual(140);
        expect(a.body.length).toBeLessThanOrEqual(700);
      }
    }
    expect(renderArticle(facts[5]!, 'diario', null).body).toBe('A folha da Saúde da semana de 04/01, de $ 12.345, chegou a 8 dias de atraso.');
    expect(renderArticle(facts[5]!, 'diario', null).headline).toBe('Salário de servidores públicos da Saúde atrasa');
    expect(weekWords('2027-W01')).toBe('semana de 04/01');
  });

  it('vazamento: o texto do ato como corpo, quem vazou pelo nome e cargo; os três veículos cobrem', () => {
    const text = 'Deputada estadual Lia Cruz contou em público que a governadora ofereceu dinheiro por um favor do cargo.';
    const f: NewsFact = { ...base, kind: 'leak', ref: 'act1', text, actorName: 'Lia Cruz', actorOffice: 'deputada estadual', governorFemale: true };
    const [d, m, v] = (['diario', 'mirante', 'voz'] as const).map((o) => renderArticle(f, o, null));
    expect(d).toEqual({ headline: 'Deputada estadual Lia Cruz faz acusação em público contra a governadora', body: text, tone: 'neutral' });
    expect([m!.tone, v!.tone]).toEqual(['neutral', 'critical']);
    expect(v!.body).toBe(text);
    expect(approvalPtsOf(f)).toBe(0);
    expect(OUTLET_INFO.mirante.covers).toContain('leak');
  });

  it('a abertura da oposição combina com o fato (corte, liberação, veto)', () => {
    const cut: NewsFact = { ...base, kind: 'freeze', ref: 'c', week: '2027-W03', up: [{ area: 'health', bps: 1500 }], down: [] };
    const free: NewsFact = { ...base, kind: 'freeze', ref: 'f', week: '2027-W03', up: [], down: [{ area: 'health', from: 1500, to: 0 }] };
    const veto: NewsFact = { ...base, kind: 'bill', ref: 'b:vetoed', status: 'vetoed', number: 7, title: 'Taxa da orla' };
    expect(renderArticle(cut, 'voz', null).body.startsWith('Mais uma conta para o cidadão. ')).toBe(true);
    expect(renderArticle(free, 'voz', null).body.startsWith('Depois do corte, o recuo. ')).toBe(true);
    expect(renderArticle(veto, 'voz', null).body.startsWith('O governo contra a Assembleia. ')).toBe(true);
    expect(renderArticle(veto, 'voz', null).body).not.toContain('conta para o cidadão');
  });

  it('a fila: o fato com efeito primeiro, depois a primeira matéria de cada fato, depois o resto', () => {
    const old: NewsFact = { ...base, at: new Date(AT.getTime() - 3_600_000), kind: 'decree', ref: 'd0', week: '2027-W03' };
    const seen: NewsFact = { ...base, at: new Date(AT.getTime() - 7_200_000), kind: 'decree', ref: 'd9', week: '2027-W03' };
    const gov: NewsFact = { ...base, kind: 'arrest', ref: 'op9', crime: 'homicide', publicName: 'Ana Souza', office: 'governadora', female: true, governor: true };
    const q = pressQueue([seen, old, gov], new Set([`diario|${factKey(seen)}`]), new Set([factKey(seen)]));
    expect(q.map((x) => `${x.outlet}|${factKey(x.fact)}`)).toEqual([
      'diario|arrest:op9',
      'diario|decree:d0',
      'mirante|decree:d9',
      'voz|decree:d9',
      'mirante|decree:d0',
      'voz|decree:d0',
    ]);
  });
});

const logger = pino({ level: 'silent' });
const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
const PLAY_VT = new Date('2027-01-12T10:00:00.000Z');
const HOUR = 3_600_000;
const GOVERNOR = 'QBXPRESS1';
const TOKEN = 'token-de-teste-imprensa-0123456789';

let db: TestDatabase;
let pool: Pool;
let realNow = Date.now();
let governorId = '';
let rulesVersion = 0;
let feed: PressFeed;

async function step(f: PressFeed = feed, vt: Date = PLAY_VT) {
  return withTransaction(pool, (c) => f.step(c, vt, 'tick:test'));
}

async function articles() {
  return (
    await pool.query<{ outlet: string; fact_key: string; headline: string; body: string; tone: string; region_code: string | null; approval_pts: number; opinion_week: string | null }>(
      'SELECT outlet, fact_key, headline, body, tone, region_code, approval_pts, opinion_week FROM press_articles ORDER BY seq',
    )
  ).rows;
}

const ago = (h: number) => new Date(PLAY_VT.getTime() - h * HOUR);

/** Projeto do seed em votação passa na Assembleia `hoursAgo` horas virtuais atrás. */
async function pass(hoursAgo: number): Promise<{ id: string; number: number; title: string }> {
  const b = (await pool.query<{ id: string; number: number; title: string }>(`SELECT id, number, title FROM bills WHERE status = 'voting' ORDER BY number LIMIT 1`)).rows[0]!;
  await pool.query(`UPDATE bills SET status = 'passed', sanction_deadline_virtual = $2 WHERE id = $1`, [b.id, new Date(PLAY_VT.getTime() + 72 * HOUR)]);
  await pool.query(`INSERT INTO bill_events (bill_id, status, caused_by, virtual_time) VALUES ($1, 'passed', $2, $3)`, [b.id, `job:bill_session:${b.id}`, ago(hoursAgo)]);
  return b;
}

/** Caso aberto e prisão de `citizenId` (crime, região pelas coordenadas). */
async function arrest(citizenId: string, crime: string, hoursAgo: number, at: { x: number; y: number; region: string }): Promise<{ caseId: string; op: string }> {
  const vt = ago(hoursAgo);
  const inc = await pool.query<{ id: string }>(
    `INSERT INTO incidents (idempotency_key, crime, perpetrator_citizen_id, x, y, z, occurred_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $5, 30, $6, 'test:press') RETURNING id::text`,
    [`test:inc:${randomUUID()}`, crime, citizenId, at.x, at.y, vt],
  );
  const lc = await pool.query<{ id: string }>(
    `INSERT INTO legal_cases (incident_id, crime, opened_by_institution, opened_at_virtual, status_at_virtual, caused_by)
     VALUES ($1, $2, 'police', $3, $3, 'test:press') RETURNING id::text`,
    [inc.rows[0]!.id, crime, vt],
  );
  const op = await pool.query<{ id: string }>(
    `INSERT INTO police_operations (idempotency_key, target_citizen_id, basis_kind, basis_id, case_id, state, mode, region, outcome,
                                    opened_at_virtual, state_at_virtual, closed_at_virtual, rules_version, caused_by)
     VALUES ($1, $2, 'flagrante', $3, $4, 'closed', 'abstract', $5, 'arrested', $6, $6, $6, $7, 'test:press') RETURNING id::text`,
    [`test:op:${randomUUID()}`, citizenId, randomUUID(), lc.rows[0]!.id, at.region, vt, rulesVersion],
  );
  const att = await pool.query<{ id: string }>(
    `INSERT INTO capture_attempts (operation_id, attempt_no, mode, seed, created_at_virtual, resolve_at_virtual, inputs, rules_version, caused_by)
     VALUES ($1, 1, 'abstract', 'seed-test-press', $2, $3, '{}'::jsonb, $4, 'test:press') RETURNING id::text`,
    [op.rows[0]!.id, vt, new Date(vt.getTime() + HOUR / 6), rulesVersion],
  );
  await pool.query(
    `INSERT INTO custody_arrests (arrest_key, operation_id, attempt_id, citizen_id, mode, station_place_id, arrested_at_virtual, arrival_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, 'abstract', $5, $6, $7, 'test:press')`,
    // A prisão vem 10 minutos depois do caso aberto.
    [`arrest:${op.rows[0]!.id}`, op.rows[0]!.id, att.rows[0]!.id, citizenId, SEED_IDS.places.cityHall, new Date(vt.getTime() + HOUR / 6), new Date(vt.getTime() + HOUR / 2)],
  );
  return { caseId: lc.rows[0]!.id, op: op.rows[0]!.id };
}

beforeAll(async () => {
  db = await createTestDatabase('pressfeed');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedCarlos(pool);
  await seedSlicePlaces(pool);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [PLAY_VT]);
  rulesVersion = await withTransaction(pool, (c) => ensureJusticeRules(c));
  const regions = new Set((await pool.query<{ code: string }>('SELECT code FROM regions')).rows.map((r) => r.code));
  feed = new PressFeed({ cfg: { enabled: true, maxPerHour: 4 }, logger, regionOf: regionOfFor(regions), now: () => new Date(realNow) });
  const clock = await VirtualClock.resume(pool, { scale: 60 });
  const r = await ingestEvents({ pool, registry: new EventHandlerRegistry(), logger, clock }, [
    {
      id: randomUUID(),
      type: 'player.loaded',
      occurred_at: new Date().toISOString(),
      payload: { citizenid: GOVERNOR, name: 'Governador Teste', phone_number: '5557650001', coords: { x: 0, y: 0, z: 30 }, heading: 0 },
    } as never,
  ]);
  expect(r.rejected).toEqual([]);
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: PLAY_VT }));
  expect(bound.outcome).toBe('bound');
  governorId = (await pool.query<{ id: string }>('SELECT id FROM citizens WHERE qbox_citizenid = $1', [GOVERNOR])).rows[0]!.id;
});

afterAll(async () => {
  await db?.drop();
});

describe('gerador de matérias (no banco)', () => {
  it('desligado: nada; ligado só com o seed ou com fato velho: nada', async () => {
    const off = new PressFeed({ cfg: { enabled: false, maxPerHour: 4 }, logger, regionOf: () => 'los_santos' });
    expect(await step(off)).toBeNull();
    expect(await step()).toBeNull();
    await pass(60); // fora da janela de 48 h virtuais
    expect(await step()).toBeNull();
    expect(await articles()).toEqual([]);
  });

  it('fato do governo: uma matéria por veículo, a primeira de cada fato antes das outras, com teto por hora real', async () => {
    const b = await pass(3);
    const ev = randomUUID();
    await pool.query(
      `INSERT INTO gov_budget_freezes (valid_from_week, frozen_bps, detail, event_id, created_virtual, caused_by)
       VALUES ('2027-W03', '{"security":0,"health":1500,"education":0,"infrastructure":0}'::jsonb, '{}'::jsonb, $1, $2, $3)`,
      [ev, ago(2), `decree:${ev}`],
    );
    for (let i = 0; i < 4; i++) expect(await step()).not.toBeNull();
    // teto: 4 por hora real
    expect(await step()).toBeNull();
    let a = await articles();
    expect(a.map((x) => `${x.outlet}|${x.fact_key}`)).toEqual([
      `diario|bill:${b.id}:passed`,
      `diario|freeze:${ev}`,
      `mirante|bill:${b.id}:passed`,
      `voz|bill:${b.id}:passed`,
    ]);
    expect(a[0]!.headline).toBe(`Assembleia aprova o PL ${b.number}`);
    expect(a[0]!.body).toBe(`O PL ${b.number}, "${b.title}", foi aprovado pela Assembleia e seguiu para sanção ou veto do governo.`);
    expect(a.every((x) => x.approval_pts === 0 && x.opinion_week === null)).toBe(true);
    realNow += 2 * HOUR;
    expect(await step()).not.toBeNull();
    expect(await step()).not.toBeNull();
    a = await articles();
    expect(a.slice(4).map((x) => [x.outlet, x.tone, x.headline])).toEqual([
      ['mirante', 'favorable', 'Governo segura gasto de Saúde em nome do equilíbrio fiscal'],
      ['voz', 'critical', 'Governo corta verba de Saúde'],
    ]);
    // nada de novo: nada; e a mesma passada de novo não duplica
    expect(await step()).toBeNull();
    expect(await articles()).toHaveLength(6);
  });

  it('caso e prisão de anônimo: só o Diário, sem nome; prisão do governador leva o efeito', async () => {
    realNow += 2 * HOUR;
    const npc = (
      await pool.query<{ id: string; first_name: string; last_name: string }>(
        `SELECT c.id::text, c.first_name, c.last_name FROM citizens c
          WHERE c.kind = 'npc' AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id) ORDER BY c.id LIMIT 1`,
      )
    ).rows[0]!;
    const anon = await arrest(npc.id, 'robbery', 1.5, { x: 1850, y: 3700, region: 'sandy_shores' });
    const gov = await arrest(governorId, 'homicide', 1, { x: -200, y: -800, region: 'los_santos' });
    for (let i = 0; i < 4; i++) expect(await step()).not.toBeNull();
    expect(await step()).toBeNull();
    const a = (await articles()).slice(6);
    // A prisão do governador leva efeito: sai primeiro, mesmo sendo a mais nova.
    expect(a.map((x) => `${x.outlet}|${x.fact_key}`)).toEqual([
      `diario|arrest:${gov.op}`,
      `diario|case:${anon.caseId}`,
      `diario|arrest:${anon.op}`,
      `diario|case:${gov.caseId}`,
    ]);
    expect(a[1]).toMatchObject({ headline: 'Polícia investiga roubo em Sandy Shores', region_code: 'sandy_shores', approval_pts: 0 });
    expect(a[2]).toMatchObject({ headline: 'Suspeito é preso por roubo em Sandy Shores', approval_pts: 0 });
    for (const x of a) expect(`${x.headline} ${x.body}`).not.toContain(npc.last_name);
    // o caso do governador não diz o suspeito; a prisão diz, porque ele é figura pública
    expect(`${a[3]!.headline} ${a[3]!.body}`).not.toContain('Teste');
    // O governador é jogador: o cargo, sem nome (o banco não guarda o nome do personagem).
    expect(a[0]).toMatchObject({ headline: 'Governador é preso por homicídio', body: 'O governador foi preso em operação policial por homicídio.' });
    expect(a[0]).toMatchObject({ approval_pts: -5, opinion_week: '2027-W02', tone: 'neutral' });
  });

  it('a pesquisa soma public_facts uma vez só', async () => {
    const before = (await pool.query<{ approval: number }>(`SELECT approval FROM opinion_snapshots WHERE week = '2027-W01' ORDER BY region_code, income_band`)).rows;
    // Imprensa desligada (a flag): o termo não entra, e nada é gravado.
    expect(await withTransaction(pool, (c) => approvalPenalty(c, { week: '2027-W02', vt: PLAY_VT, penalties: [] }))).toBeUndefined();
    expect((await pool.query(`SELECT 1 FROM opinion_snapshots WHERE week = '2027-W02'`)).rows).toEqual([]);
    const r = await withTransaction(pool, (c) => approvalPenalty(c, { week: '2027-W02', vt: PLAY_VT, penalties: [], publicFacts: true }));
    expect(r).toMatchObject({ public_facts_articles: 1, snapshots: before.length });
    const now = (await pool.query<{ approval: number; inputs: { public_facts?: number } }>(
      `SELECT approval, inputs FROM opinion_snapshots WHERE week = '2027-W02' ORDER BY region_code, income_band`,
    )).rows;
    expect(now.map((x) => x.approval)).toEqual(before.map((x) => Math.max(-100, x.approval - 5)));
    expect(now.every((x) => x.inputs.public_facts === -5)).toBe(true);
    // a semana seguinte não conta de novo: sem penalidade e sem matéria nova, nada a gravar
    expect(
      await withTransaction(pool, (c) => approvalPenalty(c, { week: '2027-W03', vt: new Date(PLAY_VT.getTime() + 7 * 24 * HOUR), penalties: [], publicFacts: true })),
    ).toBeUndefined();
  });
});

describe('feed da imprensa (rota)', () => {
  let app: FastifyInstance;
  let bare: FastifyInstance;
  const auth = { authorization: `Bearer ${TOKEN}` };

  beforeAll(async () => {
    app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger, news: true });
    bare = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger });
  });

  afterAll(async () => {
    await app?.close();
    await bare?.close();
  });

  it('sem a capacidade press_feed: alerta press.feed_unsupported', async () => {
    expect(await ensurePressFeedSupport(pool, ['talk', 'press_feed'], 'boot-a')).toBe(true);
    expect(await ensurePressFeedSupport(pool, ['talk'], 'boot-b')).toBe(false);
    const rows = (await pool.query<{ caused_by: string; detail: unknown }>(`SELECT caused_by, detail FROM system_alerts WHERE kind = 'press.feed_unsupported'`)).rows;
    expect(rows).toEqual([{ caused_by: 'boot:boot-b', detail: { capabilities: ['talk'], required: 'press_feed' } }]);
  });

  it('GET /v1/bridge/news: mais novas primeiro, paginado, com a fonte citada', async () => {
    const all = await listArticles(pool, { limit: 30 });
    expect(all.articles).toHaveLength(10);
    expect(all.next).toBeNull();
    const p1 = await app.inject({ method: 'GET', url: '/v1/bridge/news?limit=4', headers: auth });
    expect(p1.statusCode).toBe(200);
    const b1 = p1.json() as { articles: Array<{ id: string; outlet_name: string; source: { kind: string; ref: string } }>; next: string };
    expect(b1.articles.map((x) => x.id)).toEqual(all.articles.slice(0, 4).map((x) => x.id));
    expect(b1.articles[0]!.outlet_name).toBe('Diário de San Andreas');
    // a última publicada: o caso do governador (a prisão dele saiu primeiro, pelo efeito)
    expect(b1.articles[0]!.source.kind).toBe('case');
    const p2 = await app.inject({ method: 'GET', url: `/v1/bridge/news?limit=4&before=${b1.next}`, headers: auth });
    expect((p2.json() as { articles: Array<{ id: string }> }).articles.map((x) => x.id)).toEqual(all.articles.slice(4, 8).map((x) => x.id));
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/news' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/news?before=xyz', headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/news?limit=99', headers: auth })).statusCode).toBe(400);
    expect((await bare.inject({ method: 'GET', url: '/v1/bridge/news', headers: auth })).statusCode).toBe(404);
  });

  it('as matérias são só acréscimo', async () => {
    await expect(pool.query(`UPDATE press_articles SET headline = 'x'`)).rejects.toThrow();
    await expect(pool.query('DELETE FROM press_articles')).rejects.toThrow();
  });
});

/** Um ato do diretor político, com a avaliação que ele exige. */
async function politicalAct(actor: string, kind: 'POL_LEAK' | 'POL_BETRAY', params: Record<string, unknown>, text: string, hoursAgo: number): Promise<string> {
  await pool.query(`INSERT INTO dir_rules_versions (version, config_hash, config) VALUES (99, 'test-press', '{}'::jsonb) ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO political_triggers (source_key, kind, virtual_time, caused_by) VALUES ('act:test-press', 'act', $1, 'test:press') ON CONFLICT DO NOTHING`, [ago(hoursAgo)]);
  const trig = (await pool.query<{ seq: string }>(`SELECT seq FROM political_triggers WHERE source_key = 'act:test-press'`)).rows[0]!.seq;
  const ev = await pool.query<{ seq: string }>(
    `INSERT INTO political_evaluations (idempotency_key, citizen_id, trigger_seq, inputs, options, h, y, net, level, result, virtual_time, caused_by, rules_version)
     VALUES ($1, $2, $3, '{}'::jsonb, '[]'::jsonb, 0, 0, 0, 1, 'act', $4, 'test:press', 99) RETURNING seq`,
    [`test:press:eval:${randomUUID()}`, actor, trig, ago(hoursAgo)],
  );
  const id = randomUUID();
  await pool.query(
    `INSERT INTO political_acts (id, idempotency_key, evaluation_seq, actor_citizen_id, kind, stance, tier, option, text, chosen_by, virtual_time, caused_by)
     VALUES ($1, $2, $3, $4, $5, 'hostile', 'low', $6, $7, 'rules', $8, 'test:press')`,
    [id, `test:press:act:${id}`, ev.rows[0]!.seq, actor, kind, JSON.stringify({ kind, params }), text, ago(hoursAgo)],
  );
  return id;
}

describe('vazamento do diretor e alertas (no banco)', () => {
  it('POL_LEAK e segredo viram matéria nos três veículos, com efeito 0; traição de voto não; texto barrado não sai', async () => {
    realNow += 2 * HOUR;
    const dep = (
      await pool.query<{ id: string; first_name: string; last_name: string; sex: 'f' | 'm' | null }>(
        `SELECT c.id::text, c.first_name, c.last_name, c.sex FROM mandates m JOIN offices o ON o.code = m.office_code JOIN citizens c ON c.id = m.holder_citizen_id
          WHERE o.kind = 'deputy' AND m.status = 'active' ORDER BY c.id LIMIT 1`,
      )
    ).rows[0]!;
    const name = `${dep.first_name} ${dep.last_name}`.trim();
    const office = dep.sex === 'f' ? 'Deputada estadual' : 'Deputado estadual';
    const leakText = `${office} ${name} contou em público que o governador ofereceu dinheiro por um favor do cargo.`;
    const secretText = `${office} ${name} contou em público que o governador pediu para prender alguém sem base.`;
    const leak = await politicalAct(dep.id, 'POL_LEAK', { fact: 'bribe' }, leakText, 0.5);
    const secret = await politicalAct(dep.id, 'POL_BETRAY', { variant: 'secret', fact: 'pressure_arrest' }, secretText, 0.4);
    const vote = await politicalAct(dep.id, 'POL_BETRAY', { variant: 'vote', position: 'no' }, `${office} ${name} rompeu o acordo com o governador de votar sim no PL 1.`, 0.3);
    const bad = await politicalAct(dep.id, 'POL_LEAK', { fact: 'threat' }, `${office} ${name} contou em público que o governador é um NPC.`, 0.2);
    for (let i = 0; i < 4; i++) expect(await step()).not.toBeNull();
    realNow += 2 * HOUR;
    expect(await step()).not.toBeNull();
    expect(await step()).not.toBeNull();
    expect(await step()).toBeNull();
    const a = (await articles()).filter((x) => x.fact_key.startsWith('leak:'));
    expect(a.map((x) => `${x.outlet}|${x.fact_key}`)).toEqual([
      `diario|leak:${leak}`,
      `diario|leak:${secret}`,
      `mirante|leak:${leak}`,
      `voz|leak:${leak}`,
      `mirante|leak:${secret}`,
      `voz|leak:${secret}`,
    ]);
    expect(a[0]).toMatchObject({ headline: `${office} ${name} faz acusação em público contra o governador`, body: leakText, tone: 'neutral', approval_pts: 0, opinion_week: null });
    expect(a[4]).toMatchObject({ body: secretText, tone: 'neutral' });
    expect(a[5]).toMatchObject({ body: secretText, tone: 'critical' });
    expect(a.every((x) => x.approval_pts === 0)).toBe(true);
    expect(a.some((x) => x.fact_key === `leak:${vote}`)).toBe(false);
    expect(a.some((x) => x.fact_key === `leak:${bad}`)).toBe(false);
    const rejected = (await pool.query<{ detail: { fact_key: string; outlet: string } }>(`SELECT detail FROM system_alerts WHERE kind = 'press.article_rejected'`)).rows;
    expect(rejected.length).toBeGreaterThan(0);
    expect(rejected.every((r) => r.detail.fact_key === `leak:${bad}`)).toBe(true);
    expect(new Set(rejected.map((r) => r.detail.outlet)).size).toBe(rejected.length);
  });

  it('fato com efeito que vence sem matéria: alerta press.fact_expired, uma vez', async () => {
    const old = await arrest(governorId, 'corruption', 60, { x: -200, y: -800, region: 'los_santos' });
    await step();
    await step();
    const rows = (await pool.query<{ detail: { fact_key: string; approval_pts: number } }>(`SELECT detail FROM system_alerts WHERE kind = 'press.fact_expired'`)).rows;
    expect(rows.map((r) => r.detail)).toEqual([expect.objectContaining({ fact_key: `arrest:${old.op}`, approval_pts: -3 })]);
    expect((await articles()).some((x) => x.fact_key === `arrest:${old.op}`)).toBe(false);
  });
});
