/**
 * Imprensa (ADR 0016 §2.4, §2.5, §2.6): o gerador de matérias (tick rápido) e a leitura do feed.
 *
 * Uma passada publica no máximo uma matéria: o fato mais antigo da janela (PRESS_FEED_WINDOW_H horas
 * virtuais) com o primeiro veículo que o cobre e ainda não o publicou. Teto de `maxPerHour` matérias
 * por hora REAL (published_at), somando os veículos. Idempotente por UNIQUE (outlet, fact_key).
 *
 * Efeito na aprovação (fatos_publicos, §2.5): só a primeira matéria do fato o leva, e nesta fatia só a
 * prisão do titular do mandato de governador (−5 por crime grave, −3 pelos outros). Todo outro fato
 * já entra na pesquisa pela fórmula (fiscal, contingenciamento, folha) e grava 0.
 */
import type { Logger } from 'pino';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { PoolClient } from '../../db.js';
import { isolated } from '../government/proactive.js';
import { DEFAULT_JUSTICE_RULES } from '../justice/rules.js';
import { newsFacts, opinionWeekOf, type FactDeps } from './facts.js';
import { covers, factKey, OUTLET_INFO, OUTLETS, renderArticle, type NewsFact, type Outlet, type SourceKind, type Tone } from './templates.js';

type Db = Pick<PoolClient, 'query'>;

export const PRESS_FEED_TICK = 'press:feed';
export const PRESS_FEED_WINDOW_H = 48;
export const DEFAULT_PRESS_MAX_PER_HOUR = 6;
/** Pontos da pesquisa pela prisão do governador (§2.5). */
export const GOVERNOR_ARREST_PTS = { grave: -5, other: -3 } as const;

const HOUR_MS = 3_600_000;

export interface PressFeedConfig {
  enabled: boolean;
  /** Matérias por hora real, somando os veículos. */
  maxPerHour: number;
}

export interface PressFeedDeps extends FactDeps {
  cfg: PressFeedConfig;
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Relógio real do teto (padrão: agora). */
  now?: () => Date;
}

export interface Published {
  id: string;
  outlet: Outlet;
  fact_key: string;
  headline: string;
  tone: Tone;
  approval_pts: number;
}

/** O efeito do fato na pesquisa, se ele levar algum (§2.5). */
export function approvalPtsOf(f: NewsFact): number {
  if (f.kind !== 'arrest' || !f.governor) return 0;
  return f.crime !== null && (DEFAULT_JUSTICE_RULES.capture.graveCrimes as readonly string[]).includes(f.crime) ? GOVERNOR_ARREST_PTS.grave : GOVERNOR_ARREST_PTS.other;
}

export class PressFeed {
  constructor(private readonly deps: PressFeedDeps) {}

  /** Uma passada: no máximo uma matéria. */
  async step(client: PoolClient, vt: Date, causedBy: string): Promise<Published | null> {
    if (!this.deps.cfg.enabled) return null;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('press:feed'))`);
    const now = (this.deps.now ?? (() => new Date()))();
    const recent = await client.query<{ n: string }>('SELECT count(*) AS n FROM press_articles WHERE published_at > $1', [new Date(now.getTime() - HOUR_MS)]);
    if (Number(recent.rows[0]!.n) >= this.deps.cfg.maxPerHour) return null;
    const facts = await newsFacts(client, new Date(vt.getTime() - PRESS_FEED_WINDOW_H * HOUR_MS), vt, this.deps);
    if (facts.length === 0) return null;
    const keys = facts.map(factKey);
    const done = await client.query<{ outlet: Outlet; fact_key: string }>('SELECT outlet, fact_key FROM press_articles WHERE fact_key = ANY($1::text[])', [keys]);
    const have = new Set(done.rows.map((r) => `${r.outlet}|${r.fact_key}`));
    const started = new Set(done.rows.map((r) => r.fact_key));
    let pick: { fact: NewsFact; outlet: Outlet } | null = null;
    for (const fact of facts) {
      const outlet = OUTLETS.find((o) => covers(o, fact) && !have.has(`${o}|${factKey(fact)}`));
      if (outlet) {
        pick = { fact, outlet };
        break;
      }
    }
    if (!pick) return null;
    const { fact, outlet } = pick;
    const key = factKey(fact);
    const regionName = fact.region
      ? ((await client.query<{ name: string }>('SELECT name FROM regions WHERE code = $1', [fact.region])).rows[0]?.name ?? null)
      : null;
    const art = renderArticle(fact, outlet, regionName);
    // O efeito é do fato: só a primeira matéria dele o leva.
    const pts = started.has(key) ? 0 : approvalPtsOf(fact);
    const ins = await client.query<{ id: string }>(
      `INSERT INTO press_articles (outlet, source_kind, source_ref, fact_key, headline, body, tone, region_code,
                                   event_virtual, published_virtual, published_at, approval_pts, opinion_week, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (outlet, fact_key) DO NOTHING
       RETURNING id::text`,
      [outlet, fact.kind, fact.ref, key, art.headline, art.body, art.tone, fact.region, fact.at, vt, now, pts, pts !== 0 ? opinionWeekOf(vt) : null, causedBy],
    );
    const id = ins.rows[0]?.id;
    if (!id) return null;
    this.deps.logger.info({ outlet, fact: key, tone: art.tone, approval_pts: pts, caused_by: causedBy }, 'imprensa: matéria publicada');
    return { id, outlet, fact_key: key, headline: art.headline, tone: art.tone, approval_pts: pts };
  }

  /** Tick rápido; num savepoint, para um erro não travar o tick. */
  register(ticks: TickRegistry): void {
    ticks.register('fast', PRESS_FEED_TICK, async (ctx) => {
      await isolated(ctx.client, 'press_feed', ctx.log, () => this.step(ctx.client, ctx.virtualTime, ctx.causedBy));
    });
  }
}

export interface FeedArticle {
  id: string;
  outlet: Outlet;
  outlet_name: string;
  line: string;
  tone: Tone;
  headline: string;
  body: string;
  kind: SourceKind;
  region: string | null;
  region_name: string | null;
  published_virtual: string;
  source: { kind: SourceKind; ref: string };
}

export const FEED_MAX_LIMIT = 30;

/** O feed, mais novo primeiro. `before` = id da última matéria recebida (paginação). */
export async function listArticles(db: Db, opts: { limit?: number; before?: string }): Promise<{ articles: FeedArticle[]; next: string | null }> {
  const limit = Math.max(1, Math.min(FEED_MAX_LIMIT, Math.trunc(opts.limit ?? 20)));
  const { rows } = await db.query<{
    id: string;
    outlet: Outlet;
    tone: Tone;
    headline: string;
    body: string;
    source_kind: SourceKind;
    source_ref: string;
    region_code: string | null;
    region_name: string | null;
    published_virtual: Date;
  }>(
    `SELECT a.id::text, a.outlet, a.tone, a.headline, a.body, a.source_kind, a.source_ref, a.region_code, r.name AS region_name, a.published_virtual
       FROM press_articles a LEFT JOIN regions r ON r.code = a.region_code
      WHERE $1::uuid IS NULL
         OR (a.published_virtual, a.seq) < (SELECT b.published_virtual, b.seq FROM press_articles b WHERE b.id = $1::uuid)
      ORDER BY a.published_virtual DESC, a.seq DESC
      LIMIT $2`,
    [opts.before ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  return {
    articles: page.map((r) => ({
      id: r.id,
      outlet: r.outlet,
      outlet_name: OUTLET_INFO[r.outlet].name,
      line: OUTLET_INFO[r.outlet].line,
      tone: r.tone,
      headline: r.headline,
      body: r.body,
      kind: r.source_kind,
      region: r.region_code,
      region_name: r.region_name,
      published_virtual: new Date(r.published_virtual).toISOString(),
      source: { kind: r.source_kind, ref: r.source_ref },
    })),
    next: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

/** Capacidade da ponte para a tela de Notícias (ADR 0016 §2.6). */
export const PRESS_FEED_CAPABILITY = 'press_feed';

/** true se a ponte declara `press_feed`; senão grava o alerta press.feed_unsupported. */
export async function ensurePressFeedSupport(client: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(PRESS_FEED_CAPABILITY)) return true;
  await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('press.feed_unsupported', 'warning', $1, $2::jsonb)`, [
    `boot:${bootId}`,
    JSON.stringify({ capabilities, required: PRESS_FEED_CAPABILITY }),
  ]);
  return false;
}
