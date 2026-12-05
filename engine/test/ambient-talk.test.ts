// Fala de pedestre ambiente (capacidade ambient_talk): banco de diálogos, sorteio com semente injetada,
// humor pela aprovação (sem fatia neutra), fatos do governo, audiência (só reconhecido ouve "governador"),
// higiene dos textos, rota e ligação no startEngine.
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Pool } from '../src/db.js';
import { AmbientLimiter, ambientTalk, composeLine, continueDialogue, fill, intentOf, pickMood, RecentLines, type AmbientContext, type Rng } from '../src/domain/ambient/talk.js';
import { approvalPct, ensureSeedDialogues, SEED_DIALOGUES, SLOTS, targetCounts, type Dialogue } from '../src/domain/ambient/seed.js';
import { govOptions, seedGovernment } from '../src/domain/government/index.js';
import { seedPopulationMvp } from '../src/domain/population/index.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { startEngine } from '../src/runtime.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { BASE_REDIS_URL } from './helpers/redis.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

function seeded(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ctx = (o: Partial<AmbientContext> = {}): AmbientContext => ({ at: new Date('2027-01-05T15:00:00Z'), region: 'los_santos', approval: 0, governor: false, ...o });

describe('intenção por palavra-chave', () => {
  it.each([
    ['oi, tudo bem?', 'greeting'],
    ['onde fica o hospital?', 'directions'],
    ['o que acha do governo e do imposto?', 'government'],
    ['seu idiota', 'insult'],
    ['lindo dia', 'smalltalk'],
  ])('%s -> %s', (t, i) => expect(intentOf(t)).toBe(i));
});

describe('humor pela aprovação (sem fatia neutra)', () => {
  it('aprovação 70 % -> ~70 % positivos no sorteio de humor', () => {
    const approval = 70 * 2 - 100;
    expect(approvalPct(approval)).toBe(70);
    const rng = seeded(42);
    const n = 20_000;
    let pos = 0;
    for (let i = 0; i < n; i++) if (pickMood(approval, rng) === 'pos') pos++;
    expect(pos / n).toBeGreaterThan(0.68);
    expect(pos / n).toBeLessThan(0.72);
    expect(approvalPct(null)).toBe(50);
  });

  it('nas falas de verdade: 70 % de aprovação dá ~70 % positivas; a dispensa fica fora da conta', () => {
    const c = ctx({ approval: 40 });
    const rng = seeded(7);
    let pos = 0;
    let neg = 0;
    let brush = 0;
    for (let i = 0; i < 20_000; i++) {
      const r = composeLine(c, 'e o governo?', rng);
      if (r.brush_off) { brush++; continue; }
      if (r.mood === 'warm') pos++; else neg++;
    }
    expect(pos / (pos + neg)).toBeGreaterThan(0.68);
    expect(pos / (pos + neg)).toBeLessThan(0.72);
    expect(brush).toBeGreaterThan(500); // há dispensa, e ela não distorce a proporção
  });

  it('metas do banco seguem a aprovação: 70 % de 100 = 70 + 30', () => {
    expect(targetCounts(100, 70)).toEqual({ pos: 70, neg: 30 });
    expect(targetCounts(100, 0)).toEqual({ pos: 0, neg: 100 });
    expect(targetCounts(40, 100)).toEqual({ pos: 40, neg: 0 });
  });

  it('apoiador agradece/concorda e crítico reclama (tom pelo humor do diálogo)', () => {
    const tones = (approval: number) => {
      const out: string[] = [];
      for (let i = 0; i < 100; i++) {
        const r = composeLine(ctx({ approval }), 'o que acha do governo?', seeded(i));
        if (!r.brush_off) out.push(r.tone);
      }
      return out;
    };
    const critic = tones(-100);
    const warm = tones(100);
    expect(critic.length).toBeGreaterThan(50);
    expect(critic.every((t) => ['reclamar', 'recusar', 'xingar', 'neutro'].includes(t))).toBe(true);
    expect(critic.filter((t) => t === 'reclamar').length).toBeGreaterThan(critic.length / 2);
    expect(warm.every((t) => ['agradecer', 'concordar', 'saudacao', 'neutro'].includes(t))).toBe(true);
    expect(warm).not.toContain('reclamar');
  });
});

describe('composeLine', () => {
  it('é determinística com a mesma semente e varia entre sementes', () => {
    const c = ctx({ approval: 20 });
    expect(composeLine(c, 'oi', seeded(7))).toEqual(composeLine(c, 'oi', seeded(7)));
    const lines = new Set(Array.from({ length: 80 }, (_, i) => composeLine(c, 'oi', seeded(i)).line));
    expect(lines.size).toBeGreaterThan(8);
  });

  it('cita o projeto em votação como projeto e a lei sancionada como lei, nunca trocados', () => {
    const c = ctx({ approval: -100, voting: 'Reforma do IPVA', enacted: 'Passe Livre' });
    const seen = { v: false, e: false };
    for (let i = 0; i < 400; i++) {
      const r = composeLine(c, 'e o governo?', seeded(i));
      if (r.brush_off) continue;
      if (r.line.includes('Reforma do IPVA')) { seen.v = true; expect(r.line).not.toMatch(/\blei\b/i); expect(r.line).toMatch(/projeto/); }
      if (r.line.includes('Passe Livre')) { seen.e = true; expect(r.line).toMatch(/\blei\b/); expect(r.line).not.toMatch(/projeto/); }
      expect(r.line).not.toMatch(/[{}]/);
    }
    expect(seen).toEqual({ v: true, e: true });
  });

  it('só quem reconhece o governador ouve diálogo dirigido a ele', () => {
    const gov = (d: Dialogue) => d.audience === 'gov';
    const isGovLine = (key: string | null) => SEED_DIALOGUES.some((d) => d.key === key && gov(d));
    let govSeen = 0;
    for (let i = 0; i < 400; i++) {
      const stranger = composeLine(ctx({ approval: 95 }), 'e o governo?', seeded(i));
      expect(isGovLine(stranger.dialogue_id)).toBe(false);
      expect(stranger.recognized).toBe(false);
      const known = composeLine(ctx({ approval: 95, governor: true }), 'e o governo?', seeded(i));
      if (isGovLine(known.dialogue_id)) { govSeen++; expect(known.recognized).toBe(true); }
    }
    expect(govSeen).toBeGreaterThan(20);
  });

  it('alguns dispensam o jogador e todos os jeitos aparecem', () => {
    const rs = Array.from({ length: 400 }, (_, i) => composeLine(ctx(), 'oi', seeded(i)));
    const brush = rs.filter((r) => r.brush_off);
    expect(brush.length).toBeGreaterThan(20);
    expect(brush.length).toBeLessThan(200);
    expect(brush.every((r) => r.tone === 'recusar')).toBe(true);
    expect(new Set(rs.map((r) => r.quirk)).size).toBe(5);
  });

  it('evita diálogos recentes do mesmo jogador', () => {
    const mk = (key: string): Dialogue => ({ key, intent: 'smalltalk', mood: 'pos', topic: 'none', audience: 'any', profile: 'any', lines: [{ tone: 'neutro', text: 'a' }, { tone: 'neutro', text: 'b' }, { tone: 'neutro', text: 'c' }] });
    const bank = [mk('zzA'), mk('zzB')];
    const recent = new RecentLines();
    recent.add('P', 'zzA');
    for (let i = 0; i < 40; i++) {
      const r = composeLine(ctx({ approval: 100 }), 'lindo dia', seeded(i), recent.seen('P'), bank);
      if (!r.brush_off) expect(r.dialogue_id).toBe('zzB');
    }
  });

  it('limitador por jogador, e os mapas de quem sumiu são podados', () => {
    const l = new AmbientLimiter(2, 1000);
    expect(l.allow('p', 0).ok).toBe(true);
    expect(l.allow('p', 1).ok).toBe(true);
    expect(l.allow('p', 2).ok).toBe(false);
    expect(l.allow('p', 1500).ok).toBe(true);
    for (let i = 0; i < 300; i++) l.allow(`j${i}`, 0);
    l.allow('novo', 5000);
    expect(l.count).toBeLessThan(10);
    const r = new RecentLines(12, 1000);
    for (let i = 0; i < 300; i++) r.add(`j${i}`, 'k', 0);
    r.add('novo', 'k', 5000);
    expect(r.count).toBeLessThan(10);
  });
});

describe('banco de diálogos (semente)', () => {
  it('tem 40 ou mais diálogos de 3 ou 4 falas, chaves únicas, lacunas conhecidas, jeitos e temas variados', () => {
    expect(SEED_DIALOGUES.length).toBeGreaterThanOrEqual(40);
    expect(new Set(SEED_DIALOGUES.map((d) => d.key)).size).toBe(SEED_DIALOGUES.length);
    for (const d of SEED_DIALOGUES) {
      expect(d.lines.length).toBeGreaterThanOrEqual(3);
      expect(d.lines.length).toBeLessThanOrEqual(4);
      for (const l of d.lines) for (const m of l.text.matchAll(/\{(\w+)\}/g)) expect(SLOTS as readonly string[]).toContain(m[1]);
    }
    const pos = SEED_DIALOGUES.filter((d) => d.mood === 'pos').length;
    expect(pos).toBeGreaterThanOrEqual(18);
    expect(SEED_DIALOGUES.length - pos).toBeGreaterThanOrEqual(18);
    for (const topic of ['voting', 'enacted', 'treasury']) expect(SEED_DIALOGUES.some((d) => d.topic === topic)).toBe(true);
    for (const p of ['talkative', 'curt', 'funny', 'grumpy', 'shy']) expect(SEED_DIALOGUES.some((d) => d.profile === p)).toBe(true);
    // Toda intenção tem diálogo "para qualquer um" nos dois humores (o reconhecido não é pré-requisito).
    for (const intent of ['greeting', 'directions', 'government', 'insult', 'smalltalk']) {
      for (const mood of ['pos', 'neg']) expect(SEED_DIALOGUES.some((d) => d.intent === intent && d.mood === mood && d.audience === 'any' && d.topic === 'none')).toBe(true);
    }
  });

  it('diálogo para qualquer um fala do governo na 3ª pessoa: nada de "governador", "o senhor", "conte com", "parabéns"', () => {
    for (const d of SEED_DIALOGUES.filter((x) => x.audience === 'any')) {
      for (const l of d.lines) expect(l.text, d.key).not.toMatch(/governador|senhor|conte com|pode contar|parab[eé]ns/i);
    }
    for (const d of SEED_DIALOGUES.filter((x) => x.audience === 'gov')) expect(d.lines.some((l) => /governador|senhor/i.test(l.text)), d.key).toBe(true);
  });

  it('{projeto}: diálogo de votação fala de projeto e o de lei sancionada, de lei; nunca o contrário', () => {
    for (const d of SEED_DIALOGUES) {
      const all = d.lines.map((l) => l.text).join(' ');
      if (d.topic === 'voting') { expect(all, d.key).toMatch(/\{projeto\}/); expect(all, d.key).not.toMatch(/\blei\b/i); }
      if (d.topic === 'enacted') { expect(all, d.key).toMatch(/\{projeto\}/); expect(all, d.key).not.toMatch(/projeto/i.source === '' ? /x/ : /\bprojeto\b(?!\})/i); }
      if (d.topic === 'none' || d.topic === 'treasury') expect(all, d.key).not.toMatch(/\{projeto\}/);
    }
    const c = ctx({ voting: 'V1', enacted: 'E1' });
    expect(fill('{projeto}', c, { topic: 'voting' })).toBe('V1');
    expect(fill('{projeto}', c, { topic: 'enacted' })).toBe('E1');
  });

  it('R5: o título do projeto não é interpretado ($&) e é encurtado para a fala caber nos 300 bytes da ponte', () => {
    const c = ctx({ voting: "Imposto $& do $' e $` " + 'x'.repeat(200), enacted: 'Lei $& da Moradia' });
    expect(fill('Viu "{projeto}"?', c, { topic: 'enacted' })).toBe('Viu "Lei $& da Moradia"?');
    for (const d of SEED_DIALOGUES) {
      for (const l of d.lines) {
        const t = fill(l.text, c, d);
        expect(Buffer.byteLength(t), d.key).toBeLessThan(300);
        expect(Buffer.byteLength(fill(l.text, ctx({ voting: '😀'.repeat(200), enacted: '😀'.repeat(200) }), d)), d.key).toBeLessThanOrEqual(220); // 4 bytes por caractere: corte por bytes, com folga
        if (d.topic === 'voting') expect(t).not.toMatch(/x{61}/);
      }
    }
    const cut = fill('{projeto}', ctx({ voting: 'Reforma 🚗'.repeat(30) }), { topic: 'voting' });
    expect(cut.endsWith('...')).toBe(true);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(60);
    expect(cut).not.toContain('�');
  });

  it('textos renderizados são limpos em qualquer hora, dia e região (sem "em aqui", maiúscula no meio, ".." etc.)', () => {
    const bad: [RegExp, string][] = [
      [/[{}]/, 'lacuna aberta'], [/\bem aqui\b|\bem o\b|\bem a\b/i, 'preposição errada'], [/\b(o|a|um|uma) (à|de) /i, 'artigo + advérbio'],
      [/(?<!\.)\.\.(?!\.)/, 'dois pontos'], [/[!?]\.|\.!|,\.|\.,/, 'pontuação colada'], [/ {2}|^ | $/, 'espaço sobrando'],
      [/[,;] [A-ZÀ-Ú][a-zà-ú]+ [a-zà-ú]/, 'maiúscula depois de vírgula'], [/(?<!\.)[.!?] [a-zà-ú]/, 'frase começa em minúscula'],
      [/^[a-zà-ú]/, 'fala começa em minúscula'], [/\bé, Bom|Aproveita o à|Domingo boa|Sábado corrida/i, 'frase quebrada'],
    ];
    for (let day = 0; day < 7; day++) {
      for (const hour of [3, 8, 14, 21]) {
        for (const region of ['los_santos', 'sandy_shores', 'paleto_bay', 'outra_regiao']) {
          const c = ctx({ at: new Date(Date.UTC(2027, 0, 3 + day, hour)), region, voting: 'Reforma do IPVA', enacted: 'Passe Livre' });
          for (const d of SEED_DIALOGUES) {
            for (const l of d.lines) {
              const t = fill(l.text, c, d);
              for (const [re, why] of bad) expect(re.test(t), `${d.key}: ${why}: "${t}"`).toBe(false);
              if (/hoje (à|de)/.test(t)) expect(t).toMatch(/(^|[^.] )hoje (de manhã|à tarde|à noite)/i);
            }
          }
        }
      }
    }
  });

  it('as falas seguintes avançam pelo MESMO diálogo, até o fim', () => {
    const c = ctx({ approval: 100 });
    let first = composeLine(c, 'e o governo?', seeded(1));
    for (let i = 2; first.brush_off; i++) first = composeLine(c, 'e o governo?', seeded(i));
    const d = SEED_DIALOGUES.find((x) => x.key === first.dialogue_id)!;
    expect(first.step).toBe(0);
    expect(first.steps).toBe(d.lines.length);
    const seen = [first.line];
    for (let step = 1; step < d.lines.length; step++) {
      const r = continueDialogue(c, d, { id: d.key, step, recognized: first.recognized, quirk: first.quirk }, seeded(9))!;
      expect(r.dialogue_id).toBe(d.key);
      expect(r.done).toBe(step === d.lines.length - 1);
      seen.push(r.line);
    }
    expect(new Set(seen).size).toBe(d.lines.length);
    expect(continueDialogue(c, d, { id: d.key, step: d.lines.length, recognized: false, quirk: 'curt' }, seeded(9))).toBeNull();
  });
});

describe('banco street_dialogues, rota e ligação', () => {
  let db: TestDatabase;
  let pool: Pool;
  let app: FastifyInstance;
  const TOKEN = 'token-de-teste-ambient-0123456789';
  const now = new Date('2027-01-05T15:00:00Z');

  beforeAll(async () => {
    db = await createTestDatabase('ambient_talk');
    pool = db.pool;
    await runMigrations(pool);
    await ensureSeedDialogues(pool);
    app = await buildApp({
      config: { LW_BRIDGE_TOKEN: TOKEN },
      pool,
      logger: pino({ level: 'silent' }),
      ambient: { pool, regionOf: () => 'los_santos', virtualNow: async () => now, rng: seeded(3) },
    });
  });
  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  it('semeia o banco (idempotente) e atualiza o texto da semente num banco já semeado, sem tocar nas do refresco', async () => {
    expect(await ensureSeedDialogues(pool)).toBe(SEED_DIALOGUES.length); // DO UPDATE conta, sem duplicar
    const n = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM street_dialogues WHERE source = 'seed'`);
    expect(Number(n.rows[0]!.n)).toBe(SEED_DIALOGUES.length);
    const key = SEED_DIALOGUES[0]!.key;
    await pool.query(`UPDATE street_dialogues SET lines = '[{"text":"VELHO","tone":"neutro"},{"text":"b","tone":"neutro"},{"text":"c","tone":"neutro"}]'::jsonb WHERE key = $1`, [key]);
    await pool.query(`INSERT INTO street_dialogues (key, intent, mood, topic, lines, source) VALUES ('llm:x','any','pos','none','[{"text":"L","tone":"neutro"},{"text":"b","tone":"neutro"},{"text":"c","tone":"neutro"}]'::jsonb,'llm')`);
    await pool.query(`INSERT INTO street_dialogues (key, intent, mood, topic, lines, source) VALUES ('seed:velha','any','pos','none','[{"text":"L","tone":"neutro"},{"text":"b","tone":"neutro"},{"text":"c","tone":"neutro"}]'::jsonb,'seed')`);
    await ensureSeedDialogues(pool);
    const r = await pool.query<{ lines: { text: string }[] }>('SELECT lines FROM street_dialogues WHERE key = $1', [key]);
    expect(r.rows[0]!.lines[0]!.text).toBe(SEED_DIALOGUES[0]!.lines[0]!.text);
    expect((await pool.query(`SELECT 1 FROM street_dialogues WHERE key = 'llm:x'`)).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM street_dialogues WHERE key = 'seed:velha'`)).rowCount).toBe(0);
  });

  it('falas expiradas não são sorteadas', async () => {
    await pool.query(`INSERT INTO street_dialogues (key, intent, mood, topic, lines, source, expires_at) VALUES ('llm:vencido','any','pos','none', '[{"text":"FALA_VENCIDA","tone":"neutro"},{"text":"b","tone":"neutro"},{"text":"c","tone":"neutro"}]'::jsonb,'llm', now() - interval '1 day')`);
    for (let i = 0; i < 40; i++) {
      const r = await ambientTalk({ pool, regionOf: () => 'x', virtualNow: async () => now, rng: seeded(i), limiter: new AmbientLimiter(999, 1000) }, { citizenid: 'ABC123', coords: { x: 0, y: 0 }, text: 'lindo dia' });
      if (r.say) expect(r.dialogue_id).not.toBe('llm:vencido');
    }
  });

  it('rota exige token, valida o corpo e responde com fala, tom e andamento do diálogo', async () => {
    const body = { citizenid: 'ABC123', coords: { x: 1, y: 2, z: 3 }, text: 'oi' };
    expect((await app.inject({ method: 'POST', url: '/v1/bridge/ambient-talk', payload: body })).statusCode).toBe(401);
    const bad = await app.inject({ method: 'POST', url: '/v1/bridge/ambient-talk', headers: { authorization: `Bearer ${TOKEN}` }, payload: { citizenid: '!' } });
    expect(bad.statusCode).toBe(400);
    let j: Record<string, unknown> = {};
    for (let i = 0; i < 30 && (!j.say || j.brush_off); i++) {
      const ok = await app.inject({ method: 'POST', url: '/v1/bridge/ambient-talk', headers: { authorization: `Bearer ${TOKEN}` }, payload: body });
      expect(ok.statusCode).toBe(200);
      j = ok.json();
    }
    expect(j.say).toBe(true);
    expect(['saudacao', 'concordar', 'recusar', 'agradecer', 'reclamar', 'xingar', 'neutro']).toContain(j.tone);
    const next = await app.inject({
      method: 'POST', url: '/v1/bridge/ambient-talk', headers: { authorization: `Bearer ${TOKEN}` },
      payload: { ...body, text: 'e depois?', dialogue: { id: j.dialogue_id, step: 1, recognized: j.recognized, quirk: j.quirk } },
    });
    expect(next.json()).toMatchObject({ say: true, dialogue_id: j.dialogue_id, step: 1 });
  });

  it('região sem pesquisa cai na aprovação geral', async () => {
    await seedPopulationMvp(pool);
    await seedGovernment(pool, govOptions());
    const rules = (await pool.query<{ v: number }>('SELECT max(version) AS v FROM gov_rules_versions')).rows[0]!.v;
    await pool.query(`INSERT INTO regions (code, name) VALUES ('amb_com', 'C'), ('amb_sem', 'S') ON CONFLICT DO NOTHING`);
    for (const band of ['low', 'mid', 'high']) {
      await pool.query(
        `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by) VALUES ('amb_com', $1, '2099-W52', 100, '{}'::jsonb, $2, 'test:ambient')`,
        [band, rules],
      );
    }
    let pos = 0;
    let n = 0;
    for (let i = 0; i < 300; i++) {
      const r = await ambientTalk({ pool, regionOf: () => 'amb_sem', virtualNow: async () => now, rng: seeded(i), limiter: new AmbientLimiter(999, 1000) }, { citizenid: 'ABC123', coords: { x: 0, y: 0 }, text: 'e o governo?' });
      if (r.say && !r.brush_off) { n++; if (r.mood === 'warm') pos++; }
    }
    expect(pos / n).toBeGreaterThan(0.95); // aprovação geral = 100 %: tudo positivo
  });

  it('a rota existe no motor de verdade (startEngine liga o ambient com a capacidade) e some sem ela', async () => {
    const mk = (caps: string) => loadConfig({
      LW_DATABASE_URL: db.url, LW_REDIS_URL: BASE_REDIS_URL, LW_BRIDGE_TOKEN: TOKEN + 'x'.repeat(10),
      LW_BRIDGE_CAPABILITIES: caps, LW_TIME_SCALE: '1', LW_CLOCK_CHECKPOINT_MS: '100',
    });
    const post = (e: Awaited<ReturnType<typeof startEngine>>) => e.app.inject({
      method: 'POST', url: '/v1/bridge/ambient-talk', headers: { authorization: `Bearer ${TOKEN + 'x'.repeat(10)}` },
      payload: { citizenid: 'ZZZ999', coords: { x: 0, y: 0, z: 0 }, text: 'oi' },
    });
    const on = await startEngine(mk('talk,ambient_talk'), pino({ level: 'silent' }), { listen: false });
    try {
      const r = await post(on);
      expect(r.statusCode).toBe(200);
      expect(r.json().say).toBe(true);
    } finally {
      await on.stop();
    }
    const off = await startEngine(mk('talk'), pino({ level: 'silent' }), { listen: false });
    try {
      expect((await post(off)).statusCode).toBe(404);
    } finally {
      await off.stop();
    }
  });
});

describe('sem o roteiro no ar', () => {
  it('sem ambient nas deps a rota não existe (404)', async () => {
    const app = await buildApp({ config: { LW_BRIDGE_TOKEN: 't'.repeat(24) }, pool: {} as Pool, logger: pino({ level: 'silent' }) });
    const r = await app.inject({ method: 'POST', url: '/v1/bridge/ambient-talk', headers: { authorization: `Bearer ${'t'.repeat(24)}` }, payload: {} });
    expect(r.statusCode).toBe(404);
    await app.close();
  });
});
