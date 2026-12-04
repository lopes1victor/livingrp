// Reconhecimento do governador na rua (capacidade `recognition`): a regra pura (inteiros, hash
// determinístico, faixas de aprovação, banco de frases), a decisão com banco (governador, pesquisa da
// região, limite por jogador, evento street.recognition com caused_by, aprovação intocada, trava por
// jogador) e as rotas da ponte (/v1/bridge/approval e /v1/bridge/recognition, token, validação).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTransaction, type Pool } from '../src/db.js';
import {
  bandOf,
  bindPlayerGovernor,
  chanceBps,
  cooldownS,
  COOLDOWN_MAX_S,
  COOLDOWN_MIN_S,
  decide,
  ensureRecognitionSupport,
  govOptions,
  greetingOf,
  insultBps,
  LINES,
  RECOGNITION_EVENT,
  recognize,
  ROLL_WINDOW_S,
  seedGovernment,
  type RecognitionDecision,
  type RecognitionDeps,
} from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const SEED_VT = new Date('2027-01-04T01:00:00.000Z');
/** Hora virtual da saudação: 15 h → "Boa tarde". */
const VT = new Date('2027-01-04T15:00:00.000Z');
const GOVERNOR = 'QBXGOV';
const TOKEN = 'token-de-teste-recognition-0123456789';
const WEEK = '2099-W52';
const APPROVAL = { rec_alta: 80, rec_neutra: 0, rec_baixa: -80 } as const;

/** x > 1000 alta; x < −1000 baixa; y > 1000 região sem pesquisa; o resto neutra. */
const regionOf = (p: { x: number; y: number }): string =>
  p.x > 1000 ? 'rec_alta' : p.x < -1000 ? 'rec_baixa' : p.y > 1000 ? 'rec_vazia' : 'rec_neutra';
const AT = {
  alta: { x: 2000, y: 0, z: 30 },
  neutra: { x: 0, y: 0, z: 30 },
  baixa: { x: -2000, y: 0, z: 30 },
  vazia: { x: 0, y: 2000, z: 30 },
};

let db: TestDatabase;
let pool: Pool;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);
}

function deps(now: Date): RecognitionDeps {
  return { pool, regionOf, virtualNow: async () => VT, now: () => now };
}

// O limite por jogador olha o último evento até 45 s antes de `now`: cada caso pega uma janela à
// frente da anterior (como o relógio real), longe o bastante para não cair no limite do caso anterior.
let cursor = 180_000_000;
function nextWindow(approval: number, want: (d: RecognitionDecision) => boolean, citizenid = GOVERNOR): number {
  for (let w = cursor; w < cursor + 50_000; w++) {
    if (want(decide(approval, `${citizenid}:${w}`, VT))) {
      cursor = w + 10;
      return w;
    }
  }
  throw new Error('nenhuma janela');
}
const atWindow = (w: number, offsetMs = 1000) => new Date(w * ROLL_WINDOW_S * 1000 + offsetMs);

beforeAll(async () => {
  db = await createTestDatabase('govrecog');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [SEED_VT]);
  await seedPopulationMvp(pool);
  await seedGovernment(pool, govOptions());
  const bound = await withTransaction(pool, (c) => bindPlayerGovernor(c, { citizenid: GOVERNOR, eventId: randomUUID(), virtualTime: SEED_VT }));
  expect(bound.outcome).toBe('bound');
  // Três regiões de teste com pesquisa numa semana à frente de qualquer outra (readPoll lê a mais
  // recente) e uma sem pesquisa.
  await pool.query(`INSERT INTO regions (code, name) VALUES ('rec_alta', 'A'), ('rec_neutra', 'N'), ('rec_baixa', 'B'), ('rec_vazia', 'V')`);
  const rules = (await pool.query<{ v: number }>('SELECT max(version) AS v FROM gov_rules_versions')).rows[0]!.v;
  for (const [region, approval] of Object.entries(APPROVAL)) {
    for (const band of ['low', 'mid', 'high']) {
      await pool.query(
        `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
         VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, 'test:recognition')`,
        [region, band, WEEK, approval, rules],
      );
    }
  }
});

afterAll(async () => {
  await db?.drop();
});

describe('regra pura', () => {
  it('faixas: alta ≥ +30, baixa ≤ −30, neutra no meio', () => {
    expect([bandOf(30), bandOf(29), bandOf(0), bandOf(-29), bandOf(-30), bandOf(100)]).toEqual(['alta', 'neutra', 'neutra', 'neutra', 'baixa', 'alta']);
  });

  it('chance em bps: 2500 + 50 por ponto de |aprovação|, presa em 1000–8000; inteira', () => {
    expect(chanceBps(0)).toBe(2500);
    expect(chanceBps(30)).toBe(4000);
    expect(chanceBps(-30)).toBe(4000);
    expect(chanceBps(100)).toBe(7500);
    expect(chanceBps(500)).toBe(8000);
    expect(chanceBps(12.9)).toBe(3100);
  });

  it('insulto em bps: 3000 + 100 por ponto abaixo de −30, até 9000', () => {
    expect(insultBps(-30)).toBe(3000);
    expect(insultBps(-60)).toBe(6000);
    expect(insultBps(-100)).toBe(9000);
    expect(insultBps(50)).toBe(3000);
  });

  it('saudação pela hora virtual', () => {
    expect(greetingOf(new Date('2027-01-04T05:00:00Z'))).toBe('Bom dia');
    expect(greetingOf(new Date('2027-01-04T11:59:00Z'))).toBe('Bom dia');
    expect(greetingOf(new Date('2027-01-04T12:00:00Z'))).toBe('Boa tarde');
    expect(greetingOf(new Date('2027-01-04T18:00:00Z'))).toBe('Boa noite');
    expect(greetingOf(new Date('2027-01-04T04:59:00Z'))).toBe('Boa noite');
  });

  it('espera depois de uma reação: 20–40 s, a mesma para a mesma semente', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const s = cooldownS(`X:${i}`);
      expect(Number.isInteger(s)).toBe(true);
      expect(s).toBeGreaterThanOrEqual(COOLDOWN_MIN_S);
      expect(s).toBeLessThanOrEqual(COOLDOWN_MAX_S);
      seen.add(s);
    }
    expect(seen.size).toBe(COOLDOWN_MAX_S - COOLDOWN_MIN_S + 1);
    expect(cooldownS('A:1')).toBe(cooldownS('A:1'));
  });

  it('determinística: a mesma semente dá a mesma resposta', () => {
    for (let i = 0; i < 50; i++) expect(decide(-70, `S:${i}`, VT)).toEqual(decide(-70, `S:${i}`, VT));
  });

  it('a reação segue a faixa; a fala vem do banco, com a saudação trocada', () => {
    const kinds = (approval: number) => {
      const out = new Set<string>();
      for (let i = 0; i < 400; i++) {
        const d = decide(approval, `K:${i}`, VT);
        if (!d.recognized) continue;
        out.add(d.kind!);
        const [kind, idx] = d.line_id!.split('.');
        expect(kind).toBe(d.kind);
        expect(d.line).toBe(LINES[d.kind!][Number(idx)]!.replace('{saudacao}', 'Boa tarde'));
        expect(d.line).not.toContain('{');
      }
      return [...out].sort();
    };
    expect(kinds(80)).toEqual(['greet']);
    expect(kinds(0)).toEqual(['stare']);
    expect(kinds(-80)).toEqual(['insult', 'scowl']);
  });

  it('frequências batem com as chances (sorteio uniforme pelo hash)', () => {
    const N = 4000;
    let recognized = 0;
    let insults = 0;
    for (let i = 0; i < N; i++) {
      const d = decide(-100, `F:${i}`, VT);
      expect(Number.isInteger(d.roll)).toBe(true);
      expect(d.roll).toBeGreaterThanOrEqual(0);
      expect(d.roll).toBeLessThan(10_000);
      if (d.recognized) {
        recognized++;
        if (d.kind === 'insult') insults++;
      }
    }
    expect(Math.abs(recognized / N - 0.75)).toBeLessThan(0.04);
    expect(Math.abs(insults / recognized - 0.9)).toBeLessThan(0.04);
  });

  it('a pergunta-símbolo está no banco de insultos', () => {
    expect(LINES.insult).toContain('Cadê a promessa, governador?');
  });
});

describe('decisão com banco (recognize)', () => {
  it('quem não é o governador não é reconhecido; nada é gravado', async () => {
    const r = await recognize(deps(new Date()), { citizenid: 'NOBODY1', coords: AT.alta });
    expect(r).toEqual({ react: false, reason: 'not_governor', region: 'rec_alta' });
    expect(await count(`SELECT count(*) AS n FROM world_events WHERE type = $1`, [RECOGNITION_EVENT])).toBe(0);
  });

  it('região sem pesquisa: no_poll', async () => {
    const r = await recognize(deps(new Date()), { citizenid: GOVERNOR, coords: AT.vazia });
    expect(r).toEqual({ react: false, reason: 'no_poll', region: 'rec_vazia' });
  });

  it('aprovação alta: cumprimenta, grava street.recognition com caused_by e segura o próximo por 20–40 s', async () => {
    const before = await pool.query('SELECT region_code, income_band, week, approval FROM opinion_snapshots ORDER BY 1, 2, 3');
    const w = nextWindow(APPROVAL.rec_alta, (d) => d.recognized);
    const now = atWindow(w);
    const r = await recognize(deps(now), { citizenid: GOVERNOR, coords: AT.alta });
    expect(r.react).toBe(true);
    if (!r.react) return;
    expect(r.kind).toBe('greet');
    expect(r.region).toBe('rec_alta');
    expect(r.approval).toBe(80);
    expect(LINES.greet.map((l) => l.replace('{saudacao}', 'Boa tarde'))).toContain(r.line);

    const ev = await pool.query<{ payload: Record<string, unknown>; caused_by: string; occurred_at: Date; virtual_time: Date }>(
      `SELECT payload, caused_by, occurred_at, virtual_time FROM world_events WHERE id = $1`,
      [r.event_id],
    );
    const row = ev.rows[0]!;
    const seed = `${GOVERNOR}:${w}`;
    expect(row.caused_by).toBe(`bridge:recognition:${GOVERNOR}:${w}`);
    expect(row.occurred_at.getTime()).toBe(now.getTime());
    expect(row.virtual_time.getTime()).toBe(VT.getTime());
    expect(row.payload).toMatchObject({ citizenid: GOVERNOR, region: 'rec_alta', approval: 80, band: 'alta', kind: 'greet', line: r.line, line_id: r.line_id, window: w });
    const next = new Date(now.getTime() + cooldownS(seed) * 1000);
    expect(row.payload.next_allowed_at).toBe(next.toISOString());

    // Logo depois: limite por jogador, com quanto falta.
    const again = await recognize(deps(new Date(now.getTime() + 1000)), { citizenid: GOVERNOR, coords: AT.alta });
    expect(again).toMatchObject({ react: false, reason: 'cooldown', retry_after_s: cooldownS(seed) - 1 });
    // No fim da espera, volta a valer (reage ou não, mas não é mais o limite).
    const after = await recognize(deps(next), { citizenid: GOVERNOR, coords: AT.alta });
    expect(after.react === true || after.reason !== 'cooldown').toBe(true);

    // Neste MVP a aprovação não muda.
    expect((await pool.query('SELECT region_code, income_band, week, approval FROM opinion_snapshots ORDER BY 1, 2, 3')).rows).toEqual(before.rows);
  });

  it('não reconheceu: nada gravado, e a mesma janela dá a mesma resposta', async () => {
    const w = nextWindow(APPROVAL.rec_neutra, (d) => !d.recognized);
    const n0 = await count(`SELECT count(*) AS n FROM world_events WHERE type = $1`, [RECOGNITION_EVENT]);
    for (const off of [100, 5000, 9900]) {
      const r = await recognize(deps(atWindow(w, off)), { citizenid: GOVERNOR, coords: AT.neutra });
      expect(r).toEqual({ react: false, reason: 'not_recognized', region: 'rec_neutra', approval: 0 });
    }
    expect(await count(`SELECT count(*) AS n FROM world_events WHERE type = $1`, [RECOGNITION_EVENT])).toBe(n0);
  });

  it('neutra encara; baixa fecha a cara ou cobra a promessa', async () => {
    const stare = await recognize(deps(atWindow(nextWindow(0, (d) => d.recognized))), { citizenid: GOVERNOR, coords: AT.neutra });
    expect(stare).toMatchObject({ react: true, kind: 'stare' });
    const insult = await recognize(deps(atWindow(nextWindow(-80, (d) => d.kind === 'insult'))), { citizenid: GOVERNOR, coords: AT.baixa });
    expect(insult).toMatchObject({ react: true, kind: 'insult', approval: -80 });
    const scowl = await recognize(deps(atWindow(nextWindow(-80, (d) => d.kind === 'scowl'))), { citizenid: GOVERNOR, coords: AT.baixa });
    expect(scowl).toMatchObject({ react: true, kind: 'scowl' });
  });

  it('duas perguntas ao mesmo tempo: a trava por jogador deixa passar só uma', async () => {
    const now = atWindow(nextWindow(80, (d) => d.recognized));
    const n0 = await count(`SELECT count(*) AS n FROM world_events WHERE type = $1`, [RECOGNITION_EVENT]);
    const rs = await Promise.all([1, 2, 3].map(() => recognize(deps(now), { citizenid: GOVERNOR, coords: AT.alta })));
    expect(rs.filter((r) => r.react).length).toBe(1);
    expect(rs.filter((r) => !r.react && r.reason === 'cooldown').length).toBe(2);
    expect(await count(`SELECT count(*) AS n FROM world_events WHERE type = $1`, [RECOGNITION_EVENT])).toBe(n0 + 1);
  });

  it('com stamp, persiste o relógio na mesma transação', async () => {
    const stamped: Date[] = [];
    const now = atWindow(nextWindow(80, (d) => d.recognized));
    const r = await recognize(
      { ...deps(now), stamp: async (c, at) => { await c.query('SELECT 1'); stamped.push(at); return at; } },
      { citizenid: GOVERNOR, coords: AT.alta },
    );
    expect(r.react).toBe(true);
    expect(stamped).toEqual([VT]);
  });
});

describe('capacidade e rotas da ponte', () => {
  let app: FastifyInstance;
  let bare: FastifyInstance;
  const auth = { authorization: `Bearer ${TOKEN}` };

  beforeAll(async () => {
    app = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger: pino({ level: 'silent' }), recognition: deps(new Date()) });
    bare = await buildApp({ config: { LW_BRIDGE_TOKEN: TOKEN }, pool, logger: pino({ level: 'silent' }) });
  });

  afterAll(async () => {
    await app?.close();
    await bare?.close();
  });

  it('sem a capacidade recognition: alerta gov.recognition_unsupported e desligado', async () => {
    expect(await ensureRecognitionSupport(pool, ['talk', 'recognition'], 'boot-a')).toBe(true);
    expect(await count(`SELECT count(*) AS n FROM system_alerts WHERE kind = 'gov.recognition_unsupported'`)).toBe(0);
    expect(await ensureRecognitionSupport(pool, ['talk'], 'boot-b')).toBe(false);
    const a = await pool.query<{ caused_by: string; detail: { required: string } }>(
      `SELECT caused_by, detail FROM system_alerts WHERE kind = 'gov.recognition_unsupported'`,
    );
    expect(a.rows).toEqual([{ caused_by: 'boot:boot-b', detail: { capabilities: ['talk'], required: 'recognition' } }]);
  });

  it('GET /v1/bridge/approval: aprovação da região das coordenadas', async () => {
    const ok = await app.inject({ method: 'GET', url: '/v1/bridge/approval?x=-2000&y=0', headers: auth });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ region: 'rec_baixa', approval: -80, week: WEEK });
    const none = await app.inject({ method: 'GET', url: '/v1/bridge/approval?x=0&y=2000', headers: auth });
    expect(none.json()).toEqual({ region: 'rec_vazia', approval: null, week: WEEK });
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/approval?x=0&y=0' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/approval?x=abc&y=0', headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/bridge/approval?x=1e9&y=0', headers: auth })).statusCode).toBe(400);
  });

  it('POST /v1/bridge/recognition: valida o corpo e responde a decisão', async () => {
    const post = (payload: unknown, headers: Record<string, string> = auth) =>
      app.inject({ method: 'POST', url: '/v1/bridge/recognition', headers, payload: payload as object });
    expect((await post({ citizenid: 'NOBODY1', coords: AT.alta }, {})).statusCode).toBe(401);
    for (const bad of [{}, { citizenid: 'a b', coords: AT.alta }, { citizenid: 'X1', coords: { x: 0, y: 0 } }, { citizenid: 'X1', coords: { x: 'a', y: 0, z: 0 } }]) {
      const r = await post(bad);
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: 'invalid_body' });
    }
    const r = await post({ citizenid: 'NOBODY1', coords: AT.alta });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ react: false, reason: 'not_governor', region: 'rec_alta' });
  });

  it('sem a capacidade, as rotas não existem', async () => {
    expect((await bare.inject({ method: 'GET', url: '/v1/bridge/approval?x=0&y=0', headers: auth })).statusCode).toBe(404);
    expect((await bare.inject({ method: 'POST', url: '/v1/bridge/recognition', headers: auth, payload: { citizenid: 'X1', coords: AT.alta } })).statusCode).toBe(404);
  });
});
