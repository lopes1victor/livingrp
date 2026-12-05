import type { Pool } from '../../db.js';
import { chanceBps, greetingOf, GOVERNOR_OFFICE_CODE } from '../government/recognition.js';
import { readPoll, treasuryBalance } from '../government/panel.js';
import { approvalPct, SEED_DIALOGUES, type DMood, type Dialogue } from './seed.js';

/**
 * Conversa com pedestre ambiente (capacidade `ambient_talk` da ponte). O pedestre do GTA NÃO é cidadão:
 * sem IA, sem persistência, sem adoção. A unidade do banco (street_dialogues) é o DIÁLOGO de 3 a 4 falas,
 * entregue em sequência (1ª no primeiro /falar; as outras nas respostas do jogador ou encadeadas pela ponte).
 *
 * Sorteio (RNG injetável):
 *  1. dispensa ("Tô com pressa"): decidida ANTES e fora da proporção abaixo (chance por jeito do pedestre);
 *  2. humor: positivo com probabilidade = aprovação em % (aprovação −100..100 -> (a+100)/2; região sem
 *     pesquisa usa a aprovação geral; sem nenhuma, 50 %) e negativo no complemento, sem fatia neutra, mesmo
 *     que as contagens guardadas atrasem;
 *  3. diálogo: casa a intenção do texto, só usa tópico cujo fato existe, só usa diálogo dirigido ao
 *     governador (`audience: 'gov'`) se o pedestre o reconheceu e prefere o jeito (profile) do pedestre.
 * Lê o momento (hora/dia virtuais), a região, fatos do governo (projeto em votação ou lei sancionada), o
 * cofre e a intenção por palavra-chave. Nada do jogador além do citizenid (conferir mandato e limitar taxa).
 */

export const AMBIENT_CAPABILITY = 'ambient_talk';
export const TONES = ['saudacao', 'concordar', 'recusar', 'agradecer', 'reclamar', 'xingar', 'neutro'] as const;
export type Tone = (typeof TONES)[number];
export type Intent = 'greeting' | 'directions' | 'government' | 'insult' | 'smalltalk';
export type Mood = 'warm' | 'critic';
export type Quirk = 'talkative' | 'curt' | 'funny' | 'grumpy' | 'shy';
export const QUIRKS: readonly Quirk[] = ['talkative', 'curt', 'funny', 'grumpy', 'shy'];

export type Rng = () => number;

export interface AmbientContext {
  /** Hora virtual (UTC = hora do jogo) e dia da semana (0 = domingo). */
  at: Date;
  region: string;
  approval: number | null;
  governor: boolean;
  /** Título do projeto em votação / da lei sancionada recentemente (sem dado de jogador). */
  voting?: string | null;
  enacted?: string | null;
  treasuryLow?: boolean;
}

export interface AmbientLine {
  line: string;
  tone: Tone;
  intent: Intent;
  mood: Mood;
  quirk: Quirk;
  recognized: boolean;
  brush_off: boolean;
}

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.min(xs.length - 1, Math.floor(rng() * xs.length))]!;
const chance = (rng: Rng, p: number) => rng() < p;

export function intentOf(text: string): Intent {
  const t = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (/\b(idiota|otario|babaca|lixo|ladrao|corrupto|vagabundo|merda|porra|imbecil|desgracado|filho da)\b/.test(t)) return 'insult';
  if (/\b(onde|como (chego|chegar|faco pra ir)|caminho|rua|avenida|fica|endereco|hospital|delegacia|banco|mercado)\b/.test(t)) return 'directions';
  if (/\b(governo|governador|lei|projeto|imposto|taxa|prefeito|politica|voto|eleicao|decreto|assembleia|salario|emprego)\b/.test(t)) return 'government';
  if (/\b(oi|ola|opa|e ai|bom dia|boa tarde|boa noite|salve|fala|tudo bem|beleza)\b/.test(t)) return 'greeting';
  return 'smalltalk';
}

export type BankDialogue = Dialogue;
export interface DialogueRef { id: string; step: number; recognized: boolean; quirk: Quirk }

export type AmbientReply = AmbientLine & { dialogue_id: string | null; step: number; steps: number; done: boolean; region?: string };

/** Positivo com probabilidade = aprovação em %; negativo no complemento (sem fatia neutra). */
export function pickMood(approval: number | null, rng: Rng): DMood {
  return rng() * 100 < approvalPct(approval) ? 'pos' : 'neg';
}

const WEEKDAY = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const IN_REGION: Record<string, string> = { los_santos: 'em Los Santos', sandy_shores: 'em Sandy Shores', paleto_bay: 'em Paleto Bay' };
const turnoOf = (h: number) => (h >= 5 && h < 12 ? 'hoje de manhã' : h >= 12 && h < 18 ? 'hoje à tarde' : 'hoje à noite');

/** Chance base de o pedestre só dispensar (por jeito); fica fora da proporção positivo x negativo. */
const BRUSH: Record<Quirk, number> = { talkative: 0.04, curt: 0.3, funny: 0.08, grumpy: 0.22, shy: 0.18 };
const BRUSH_LINES = ['Tô com pressa, desculpa.', 'Agora não dá, tô atrasado.', 'Foi mal, tenho que correr.', 'Ih, tô sem tempo.', 'Depois a gente conversa.', 'Hoje não, tô cheio de coisa pra fazer.', 'Desculpa, tô esperando uma ligação.'];

/** Título do projeto/lei na fala: no máximo 60 BYTES em UTF-8 (cortado em fronteira de caractere), para a fala caber com folga nos 300 bytes da ponte. */
export const TITLE_MAX_BYTES = 60;
function shortTitle(t: string | null | undefined): string {
  const clean = (t ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (Buffer.byteLength(clean) <= TITLE_MAX_BYTES) return clean;
  let out = '';
  let bytes = 0;
  for (const ch of clean) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > TITLE_MAX_BYTES - 3) break;
    out += ch;
    bytes += n;
  }
  return out.trimEnd() + '...';
}

/** Preenche as lacunas de uma fala do diálogo `d` (o {projeto} segue o tópico: votação ou lei sancionada). */
export function fill(text: string, c: AmbientContext, d: Pick<Dialogue, 'topic'>): string {
  const saud = greetingOf(c.at);
  const projeto = shortTitle(d.topic === 'voting' ? c.voting : d.topic === 'enacted' ? c.enacted : '');
  return text
    .replace(/{saud_min}/g, saud.toLowerCase())
    .replace(/{saud}/g, saud)
    .replace(/{na_regiao}/g, IN_REGION[c.region] ?? 'por aqui')
    .replace(/{turno}/g, turnoOf(c.at.getUTCHours()))
    .replace(/{dia}/g, WEEKDAY[c.at.getUTCDay()]!)
    .replace(/{projeto}/g, () => projeto); // função: o título não é interpretado ($&, $', $`)
}

/** Sorteia o diálogo: humor pela aprovação; intenção casa primeiro, depois "any"; tópico só com o fato. */
export function pickDialogue(c: AmbientContext, bank: readonly BankDialogue[], intent: Intent, mood: DMood, recognized: boolean, quirk: Quirk, rng: Rng, avoid: ReadonlySet<string>): BankDialogue {
  const facts: Record<string, boolean> = { none: true, voting: !!c.voting, enacted: !!c.enacted, treasury: !!c.treasuryLow };
  const ok = (d: BankDialogue) => facts[d.topic] === true && (!d.region || d.region === c.region) && (d.audience !== 'gov' || recognized);
  const by = (m: DMood) => bank.filter((d) => d.mood === m && ok(d));
  let pool = by(mood).filter((d) => d.intent === intent);
  if (pool.length === 0) pool = by(mood).filter((d) => d.intent === 'any');
  if (pool.length === 0) pool = by(mood);
  if (pool.length === 0) pool = bank.filter(ok);
  if (pool.length === 0) pool = bank.filter((d) => d.audience === 'any');
  const prefer = (f: (d: BankDialogue) => boolean, p: number) => {
    const sub = pool.filter(f);
    if (sub.length > 0 && sub.length < pool.length && chance(rng, p)) pool = sub;
  };
  prefer((d) => d.topic !== 'none', 0.6);
  if (recognized) prefer((d) => d.audience === 'gov', 0.7);
  prefer((d) => d.profile === quirk, 0.6);
  const fresh = pool.filter((d) => !avoid.has(d.key));
  return pick(rng, fresh.length > 0 ? fresh : pool);
}

function render(c: AmbientContext, d: BankDialogue, step: number): { line: string; tone: Tone } {
  const l = d.lines[step]!;
  return { line: fill(l.text, c, d), tone: l.tone };
}

/** Primeira fala de uma conversa nova: sorteia jeito, reconhecimento, dispensa, humor e o diálogo. */
export function composeLine(c: AmbientContext, text: string, rng: Rng, avoid: ReadonlySet<string> = new Set(), bank: readonly BankDialogue[] = SEED_DIALOGUES): AmbientReply {
  const quirk = pick(rng, QUIRKS);
  const intent = intentOf(text);
  const recognized = c.governor && c.approval !== null ? rng() * 10_000 < chanceBps(c.approval) : c.governor && chance(rng, 0.3);
  if (intent !== 'insult' && chance(rng, BRUSH[quirk])) {
    const line = pick(rng, BRUSH_LINES);
    const m: Mood = chance(rng, 0.5) ? 'warm' : 'critic'; // a dispensa não conta no sorteio de humor
    return { line, tone: 'recusar', intent, mood: m, quirk, recognized, brush_off: true, dialogue_id: null, step: 0, steps: 1, done: true };
  }
  const mood = pickMood(c.approval, rng);
  const d = pickDialogue(c, bank, intent, mood, recognized, quirk, rng, avoid);
  return { ...render(c, d, 0), intent, mood: d.mood === 'pos' ? 'warm' : 'critic', quirk, recognized, brush_off: false, dialogue_id: d.key, step: 0, steps: d.lines.length, done: d.lines.length <= 1 };
}

/** Próxima fala do MESMO diálogo (a ponte devolve o estado: id, passo, reconhecimento e jeito). */
export function continueDialogue(c: AmbientContext, d: BankDialogue, ref: DialogueRef, _rng: Rng): AmbientReply | null {
  const step = ref.step;
  if (!Number.isInteger(step) || step < 1 || step >= d.lines.length) return null;
  return {
    ...render(c, d, step), intent: d.intent === 'any' ? 'smalltalk' : d.intent, mood: d.mood === 'pos' ? 'warm' : 'critic',
    quirk: ref.quirk, recognized: ref.recognized, brush_off: false, dialogue_id: d.key, step, steps: d.lines.length, done: step >= d.lines.length - 1,
  };
}

const PRUNE_AT = 256;

/** Memória curta por jogador dos últimos diálogos (em memória; jogadores parados saem do mapa). */
export class RecentLines {
  private readonly by = new Map<string, { keys: string[]; at: number }>();
  constructor(private readonly size = 12, private readonly ttlMs = 30 * 60_000) {}
  seen(player: string, now = Date.now()): Set<string> {
    const e = this.by.get(player);
    return e && now - e.at < this.ttlMs ? new Set(e.keys) : new Set();
  }
  add(player: string, key: string, now = Date.now()): void {
    if (this.by.size >= PRUNE_AT) for (const [p, e] of this.by) if (now - e.at >= this.ttlMs) this.by.delete(p);
    const e = this.by.get(player);
    const keys = e && now - e.at < this.ttlMs ? e.keys : [];
    keys.push(key);
    while (keys.length > this.size) keys.shift();
    this.by.set(player, { keys, at: now });
  }
  get count(): number { return this.by.size; }
}

/** Limite por jogador: no máximo `max` falas por `windowMs`. */
export class AmbientLimiter {
  private readonly by = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number) {}
  allow(player: string, now: number): { ok: true } | { ok: false; retry_after_s: number } {
    if (this.by.size >= PRUNE_AT) for (const [p, l] of this.by) if (l.every((t) => now - t >= this.windowMs)) this.by.delete(p);
    const l = (this.by.get(player) ?? []).filter((t) => now - t < this.windowMs);
    if (l.length >= this.max) { this.by.set(player, l); return { ok: false, retry_after_s: Math.ceil((l[0]! + this.windowMs - now) / 1000) }; }
    l.push(now);
    this.by.set(player, l);
    return { ok: true };
  }
  get count(): number { return this.by.size; }
}

export interface AmbientDeps {
  pool: Pool;
  regionOf: (p: { x: number; y: number }) => string;
  virtualNow: () => Promise<Date>;
  rng?: Rng;
  limiter?: AmbientLimiter;
  recent?: RecentLines;
  now?: () => number;
  /** Banco fixo (testes); sem isto lê street_dialogues (cache de 30 s) e cai na semente em memória. */
  bank?: readonly BankDialogue[];
  /** Cache interno (banco e fatos do mundo, 30 s). */
  _cache?: { bank?: { at: number; rows: BankDialogue[] }; world?: { at: number; v: WorldFacts } };
}

interface WorldFacts { voting: string | null; enacted: string | null; treasuryLow: boolean }
const CACHE_MS = 30_000;

async function loadBank(deps: AmbientDeps, nowMs: number): Promise<readonly BankDialogue[]> {
  if (deps.bank) return deps.bank;
  const cache = (deps._cache ??= {});
  if (cache.bank && nowMs - cache.bank.at < CACHE_MS) return cache.bank.rows;
  const rows = await deps.pool
    .query<BankDialogue>('SELECT key, intent, mood, topic, audience, profile, region, lines FROM street_dialogues WHERE expires_at IS NULL OR expires_at > now()')
    .then((r) => r.rows)
    .catch(() => [] as BankDialogue[]);
  const out = rows.length > 0 ? rows : [...SEED_DIALOGUES];
  cache.bank = { at: nowMs, rows: out };
  return out;
}

/** Fatos do governo e do cofre (mesmos para todos): lidos no máximo a cada 30 s. */
async function loadWorld(deps: AmbientDeps, nowMs: number): Promise<WorldFacts> {
  const cache = (deps._cache ??= {});
  if (cache.world && nowMs - cache.world.at < CACHE_MS) return cache.world.v;
  const [bills, tre] = await Promise.all([
    deps.pool
      .query<{ title: string; status: string }>(`SELECT title, status FROM bills WHERE status IN ('voting', 'enacted') ORDER BY created_virtual DESC LIMIT 6`)
      .catch(() => ({ rows: [] as { title: string; status: string }[] })),
    treasuryBalance(deps.pool).catch(() => ({ accountId: null, balance: 1 })),
  ]);
  const v: WorldFacts = {
    voting: bills.rows.find((b) => b.status === 'voting')?.title ?? null,
    enacted: bills.rows.find((b) => b.status === 'enacted')?.title ?? null,
    treasuryLow: tre.accountId !== null && tre.balance <= 0,
  };
  cache.world = { at: nowMs, v };
  return v;
}

/** Diálogo em andamento por chave (vale mesmo vencido ou fora do cache: a conversa termina). */
async function dialogueByKey(deps: AmbientDeps, key: string, bank: readonly BankDialogue[]): Promise<BankDialogue | null> {
  const hit = bank.find((d) => d.key === key) ?? SEED_DIALOGUES.find((d) => d.key === key);
  if (hit) return hit;
  const r = await deps.pool
    .query<BankDialogue>('SELECT key, intent, mood, topic, audience, profile, region, lines FROM street_dialogues WHERE key = $1', [key])
    .catch(() => ({ rows: [] as BankDialogue[] }));
  return r.rows[0] ?? null;
}

export type AmbientResult = ({ say: true } & AmbientReply) | { say: false; reason: 'rate_limited' | 'dialogue_unknown'; retry_after_s?: number };

/** Lê o momento e o mundo simulado (leituras curtas) e entrega a fala. Sem IA. */
export async function ambientTalk(
  deps: AmbientDeps,
  input: { citizenid: string; coords: { x: number; y: number }; text: string; dialogue?: DialogueRef | undefined },
): Promise<AmbientResult> {
  const nowMs = (deps.now ?? Date.now)();
  const lim = (deps.limiter ??= new AmbientLimiter(12, 60_000)).allow(input.citizenid, nowMs);
  if (!lim.ok) return { say: false, reason: 'rate_limited', retry_after_s: lim.retry_after_s };
  const region = deps.regionOf(input.coords);
  const [at, gov, poll, world] = await Promise.all([
    deps.virtualNow(),
    deps.pool.query(
      `SELECT 1 FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id WHERE m.office_code = $1 AND m.status = 'active' AND c.qbox_citizenid = $2 LIMIT 1`,
      [GOVERNOR_OFFICE_CODE, input.citizenid],
    ),
    readPoll(deps.pool),
    loadWorld(deps, nowMs),
  ]);
  const recent = (deps.recent ??= new RecentLines());
  const rng = deps.rng ?? Math.random;
  const raw = poll.byRegion[region] ?? poll.overall; // região sem pesquisa: aprovação geral
  const ctx: AmbientContext = {
    at, region, approval: raw === undefined || raw === null ? null : Number(raw), governor: (gov.rowCount ?? 0) > 0,
    voting: world.voting, enacted: world.enacted, treasuryLow: world.treasuryLow,
  };
  const bank = await loadBank(deps, nowMs);
  if (input.dialogue) {
    const d = await dialogueByKey(deps, input.dialogue.id, bank);
    // O fato citado sumiu entre as falas (ex.: o projeto saiu de votação): o diálogo termina aqui.
    const stale = d !== null && ((d.topic === 'voting' && !ctx.voting) || (d.topic === 'enacted' && !ctx.enacted));
    const next = d && !stale ? continueDialogue(ctx, d, input.dialogue, rng) : null;
    return next ? { say: true, ...next, region } : { say: false, reason: 'dialogue_unknown' };
  }
  // Parte das conversas ignora os fatos do governo (o pedestre nem sempre sabe deles).
  if (rng() < 0.4) { ctx.voting = null; ctx.enacted = null; }
  const r = composeLine(ctx, input.text, rng, recent.seen(input.citizenid, nowMs), bank);
  if (r.dialogue_id) recent.add(input.citizenid, r.dialogue_id, nowMs);
  return { say: true, ...r, region };
}
