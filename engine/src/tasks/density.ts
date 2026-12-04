// Densidade física por região (F3-08; documento §5.5): teto de NPCs fisicamente materializados
// por região, prioridade quando o teto bate, adiamento do pedido excedente e o alerta de teto
// cheio. Quem decide QUANDO materializar continua sendo o TaskEngine (raio do jogador, ADR 0004
// §7); este módulo só responde "cabe agora?".
//
// - Presença física (quem ocupa vaga): a situação física que o motor registrou na tarefa
//   (`params.physical` em materialize_sent, materialized ou dematerialize_sent) na tarefa mais
//   recente do cidadão que tem situação física, inclusive terminal (um PICKUP concluído sem
//   sucessor continua com a entidade até a ponte apagar). Cobre o pedido ainda em voo, antes de
//   qualquer npc.entity.state. Tarefa terminal encerrada há mais de 24 h não conta (fantasma).
//   NPCs físicos sem tarefa (ambientação da camada A do ADR 0007, ainda não implementada) entram
//   pelo ponto de extensão `PhysicalAmbient`.
// - Região de um ponto: `regionOf` (padrão ilustrativo por latitude, trocável).
// - Trava: advisory `physical:region:<r>` de transação, tomada SEM esperar
//   (pg_try_advisory_xact_lock). O tick rápido percorre vários cidadãos e seguraria a trava da
//   região antes de travar o próximo cidadão, enquanto um evento trava o cidadão antes da região:
//   esperar fecharia um ciclo. Sem esperar não há ciclo: trava ocupada = pedido adiado agora
//   (motivo 'busy') e reavaliado no próximo tick rápido. Quem pega a trava vê tudo que a
//   transação anterior gravou (ela só solta no COMMIT): dois pedidos nunca passam juntos.
import type { PoolClient } from '../db.js';
import { distanceM } from '../domain/routine/plan.js';
import type { Xyz } from '../domain/citizens/index.js';

/** Pool ou cliente: as leituras de ocupação servem também ao /v1/admin/metrics. */
export type Queryable = Pick<PoolClient, 'query'>;

/** Código do pedido de materialização adiado pelo teto (params.materialize_deferred.code). */
export const DENSITY_DEFERRED_CODE = 'region_density_cap' as const;
/** system_alerts.kind do teto cheio por mais de LW_PHYS_FULL_ALERT_MIN. */
export const DENSITY_ALERT_KIND = 'physical.region_density_full';

/** Situações físicas que ocupam vaga (entidade existe ou foi pedida). */
export const OCCUPYING_PHYSICAL = ['materialize_sent', 'materialized', 'dematerialize_sent'] as const;

/**
 * Limite norte (y, metros do mapa) do condado de Los Santos no padrão ILUSTRATIVO de região:
 * ao norte disso é Blaine County (região `sandy_shores` do livro demográfico, ADR 0006).
 */
export const LS_COUNTY_NORTH_Y = 1300;

export function defaultRegionOf(p: Pick<Xyz, 'x' | 'y'>): string {
  return p.y >= LS_COUNTY_NORTH_Y ? 'sandy_shores' : 'los_santos';
}

/**
 * Limite sul (y, metros do mapa) de Paleto Bay no mesmo padrão ILUSTRATIVO: ao norte disso, o
 * ponto é da região `paleto_bay` (ADR 0011 §3.1), com teto de densidade próprio.
 */
export const PALETO_BAY_SOUTH_Y = 5500;

/** Região de um ponto quando Paleto Bay existe no mundo (seed do governo). */
export function regionOfWithPaletoBay(p: Pick<Xyz, 'x' | 'y'>): string {
  return p.y >= PALETO_BAY_SOUTH_Y ? 'paleto_bay' : defaultRegionOf(p);
}

/**
 * Região de um ponto para as regiões que existem no mundo (tabela `regions`): sem Paleto Bay, o
 * norte continua em `sandy_shores`, como antes do governo.
 */
export function regionOfFor(regions: ReadonlySet<string>): (p: Pick<Xyz, 'x' | 'y'>) => string {
  return regions.has('paleto_bay') ? regionOfWithPaletoBay : defaultRegionOf;
}

export interface DensityConfig {
  /** LW_PHYS_MAX_PER_REGION (padrão 15; a config aceita 10–20). */
  maxPerRegion: number;
  /** LW_PHYS_FULL_ALERT_MIN: teto cheio por mais que isto (minutos reais) vira system_alerts. */
  fullAlertMin: number;
  /**
   * Um pedido adiado segura a vez (fila por prioridade) enquanto foi reavaliado há no máximo
   * isto (s virtuais). Passado isso, o NPC deixou de pedir (o jogador se afastou, a tarefa mudou).
   */
  deferredFreshS: number;
  /** Região de um ponto do mapa. */
  regionOf: (p: Xyz) => string;
}

export const DEFAULT_DENSITY_CONFIG: DensityConfig = {
  maxPerRegion: 15,
  fullAlertMin: 5,
  deferredFreshS: 180,
  regionOf: defaultRegionOf,
};

/**
 * Prioridade de materialização (escopo do F3-08), em ordem: NPC em tarefa com jogador, depois
 * `slice_protagonist`, depois o mais perto de um jogador, depois os demais; empate pelo id.
 */
export interface PhysicalPriority {
  playerTask: boolean;
  sliceProtagonist: boolean;
  /** Distância (m) ao jogador mais próximo/relevante; null = sem jogador conhecido. */
  distanceM: number | null;
  citizenId: string;
}

/** < 0: `a` vem antes (prioridade maior). Ordem total e determinística. */
export function comparePriority(a: PhysicalPriority, b: PhysicalPriority): number {
  if (a.playerTask !== b.playerTask) return a.playerTask ? -1 : 1;
  if (a.sliceProtagonist !== b.sliceProtagonist) return a.sliceProtagonist ? -1 : 1;
  const da = a.distanceM ?? Number.POSITIVE_INFINITY;
  const db = b.distanceM ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da < db ? -1 : 1;
  return a.citizenId < b.citizenId ? -1 : a.citizenId > b.citizenId ? 1 : 0;
}

/** Marcador do pedido adiado (tasks.params.materialize_deferred). */
export interface DeferredMarker {
  code: typeof DENSITY_DEFERRED_CODE;
  /**
   * Por que está adiado: teto da região do motor (padrão) ou `rejected capacity` da ponte (teto
   * global dela; rede de segurança que não deveria bater antes do motor).
   */
  reason?: 'region_cap' | 'bridge_capacity';
  /** bridge_capacity: não pede de novo antes disto (ms reais). */
  not_before_real_ms?: number;
  region: string;
  /** Primeiro adiamento deste pedido (virtual). */
  since: string;
  /** Última reavaliação (virtual): mantém a vez na fila enquanto fresca. */
  at: string;
  player_task: boolean;
  slice_protagonist: boolean;
  distance_m: number | null;
  /** O adiamento pelo teto já foi registrado (log + task.materialize_deferred). */
  logged?: boolean;
}

/** NPC físico fora de tarefa, visto pelo ponto de extensão (camada A / ambientação). */
export interface AmbientOccupant {
  citizen_id: string;
  region: string;
  priority: PhysicalPriority;
}

/**
 * Ponto de extensão para NPCs físicos que não vêm de tarefa (ambientação da camada A do ADR
 * 0007, depois do #46). Padrão: nenhum. `release` pede a saída do NPC SEMPRE fora da visão
 * (`npc.dematerialize` `when_hidden`, regra da ponte: sem teleporte visível) e precisa ser
 * idempotente: o teto chama de novo a cada reavaliação enquanto a vaga não abre. A vaga só abre
 * quando a entidade sai de fato (o NPC continua contado até lá).
 */
export interface PhysicalAmbient {
  occupants(client: Queryable, region: string | null): Promise<AmbientOccupant[]>;
  release(client: PoolClient, citizenId: string, causedBy: string): Promise<void>;
}

export const NO_AMBIENT: PhysicalAmbient = {
  occupants: async () => [],
  release: async () => {},
};

/**
 * Junta várias extensões num teto só (ex.: carros de escolta e viaturas da patrulha). `release`
 * vai a todas: cada uma ignora o cidadão que não é dela.
 */
export function combineAmbients(list: readonly PhysicalAmbient[]): PhysicalAmbient {
  if (list.length === 0) return NO_AMBIENT;
  if (list.length === 1) return list[0]!;
  return {
    occupants: async (client, region) => (await Promise.all(list.map((a) => a.occupants(client, region)))).flat(),
    release: async (client, citizenId, causedBy) => {
      for (const a of list) await a.release(client, citizenId, causedBy);
    },
  };
}

export interface TaskOccupant {
  citizen_id: string;
  task_id: string;
  region: string;
}

const TERMINAL_SQL = `('completed', 'failed', 'cancelled')`;

/**
 * Ocupantes vindos de tarefa (todas as regiões, ou só `region`). Por cidadão vale a tarefa mais
 * recente com situação física (não terminal antes; depois a encerrada por último).
 */
export async function taskOccupants(client: Queryable, regionOf: (p: Xyz) => string, region: string | null): Promise<TaskOccupant[]> {
  const { rows } = await client.query<{ citizen_id: string; task_id: string; physical: string; region: string | null; anchor: Xyz | null }>(
    // Dois ramos, cada um com o predicado de um índice parcial da 0027 (abertas; encerradas
    // nas últimas 24 h): a contagem não varre `tasks`.
    `SELECT DISTINCT ON (x.citizen_id) x.citizen_id, x.task_id, x.physical, x.region, x.anchor
       FROM (
         SELECT t.assignee_citizen_id AS citizen_id, t.id AS task_id, t.params->>'physical' AS physical,
                t.params->>'physical_region' AS region, t.params->'materialize_anchor' AS anchor,
                true AS open, t.finished_at, t.created_at, t.chain_seq
           FROM tasks t
          WHERE t.status NOT IN ${TERMINAL_SQL}
            AND coalesce(t.params->>'physical', 'none') NOT IN ('none', 'queued')
         UNION ALL
         SELECT t.assignee_citizen_id, t.id, t.params->>'physical', t.params->>'physical_region', t.params->'materialize_anchor',
                false, t.finished_at, t.created_at, t.chain_seq
           FROM tasks t
          WHERE t.status IN ${TERMINAL_SQL}
            AND coalesce(t.params->>'physical', 'none') NOT IN ('none', 'queued')
            AND t.finished_at > now() - interval '24 hours'
       ) x
      ORDER BY x.citizen_id, x.open DESC, x.finished_at DESC NULLS FIRST,
               x.created_at DESC, x.chain_seq DESC NULLS LAST, x.task_id`,
  );
  const out: TaskOccupant[] = [];
  for (const r of rows) {
    if (!(OCCUPYING_PHYSICAL as readonly string[]).includes(r.physical)) continue;
    const reg = r.region ?? (r.anchor ? regionOf(r.anchor) : 'unknown');
    if (region === null || reg === region) out.push({ citizen_id: r.citizen_id, task_id: r.task_id, region: reg });
  }
  return out;
}

/** Cidadãos (dentre `ids`) com tarefa ativa de PICKUP/DRIVE_TO: nunca saem para abrir vaga. */
async function withActiveMovement(client: PoolClient, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await client.query<{ id: string }>(
    `SELECT DISTINCT assignee_citizen_id AS id FROM tasks
      WHERE type IN ('PICKUP_PLAYER', 'DRIVE_TO') AND status NOT IN ${TERMINAL_SQL}
        AND assignee_citizen_id = ANY($1::uuid[])`,
    [ids],
  );
  return new Set(rows.map((r) => r.id));
}

export interface AdmitRequest {
  taskId: string;
  citizenId: string;
  at: Xyz;
  priority: PhysicalPriority;
  /** Hora virtual da avaliação. */
  vt: Date;
}

export type AdmitResult =
  | { admitted: true; region: string }
  | {
      admitted: false;
      region: string;
      code: typeof DENSITY_DEFERRED_CODE;
      /** 'cap' = teto cheio; 'busy' = outra transação está avaliando a região (tente no próximo tick). */
      reason: 'cap' | 'busy';
      occupants: number;
      /** Pedidos adiados de prioridade maior que este, que seguram vaga. */
      ahead: number;
      /** NPC de menor prioridade que recebeu o pedido de sair (fora da visão), se havia. */
      releaseCandidate: string | null;
    };

/** Lugar do teto no motor: avaliação sob a trava da região. */
export class PhysicalDensity {
  readonly cfg: DensityConfig;

  constructor(
    cfg: Partial<DensityConfig> = {},
    private readonly ambient: PhysicalAmbient = NO_AMBIENT,
  ) {
    this.cfg = { ...DEFAULT_DENSITY_CONFIG, ...cfg };
  }

  regionOf(p: Xyz): string {
    return this.cfg.regionOf(p);
  }

  /** Tenta a trava da região (sem esperar; reentrante na mesma transação). */
  static async tryLockRegion(client: PoolClient, region: string): Promise<boolean> {
    const { rows } = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtext('physical:region:' || $1)) AS ok`, [region]);
    return rows[0]?.ok === true;
  }

  /** Quantos ocupam cada região agora (tarefas + extensão). */
  async occupancy(client: Queryable): Promise<Map<string, number>> {
    const by = new Map<string, Set<string>>();
    const add = (region: string, id: string) => {
      let s = by.get(region);
      if (!s) by.set(region, (s = new Set()));
      s.add(id);
    };
    for (const o of await taskOccupants(client, this.cfg.regionOf, null)) add(o.region, o.citizen_id);
    for (const o of await this.ambient.occupants(client, null)) add(o.region, o.citizen_id);
    return new Map([...by].map(([r, s]) => [r, s.size]));
  }

  /**
   * Cabe mais um NPC físico na região de `req.at`? Sob a trava da região: conta os ocupantes
   * (fora o próprio cidadão) e os pedidos adiados frescos de prioridade maior (que seguram a
   * vez). Sem vaga, o NPC de menor prioridade da região que não esteja em tarefa ativa de
   * PICKUP/DRIVE_TO e tenha prioridade menor que o pedido recebe o pedido de sair (extensão).
   */
  async admit(client: PoolClient, req: AdmitRequest, causedBy: string): Promise<AdmitResult> {
    const region = this.cfg.regionOf(req.at);
    if (!(await PhysicalDensity.tryLockRegion(client, region))) {
      return { admitted: false, region, code: DENSITY_DEFERRED_CODE, reason: 'busy', occupants: 0, ahead: 0, releaseCandidate: null };
    }

    const fromTasks = (await taskOccupants(client, this.cfg.regionOf, region)).filter((o) => o.citizen_id !== req.citizenId);
    const ambient = (await this.ambient.occupants(client, region)).filter((o) => o.citizen_id !== req.citizenId && o.region === region);
    const occupied = new Set([...fromTasks.map((o) => o.citizen_id), ...ambient.map((o) => o.citizen_id)]);

    const fresh = new Date(req.vt.getTime() - this.cfg.deferredFreshS * 1000).toISOString();
    const { rows: waiting } = await client.query<{ citizen_id: string; d: DeferredMarker }>(
      `SELECT DISTINCT ON (assignee_citizen_id) assignee_citizen_id AS citizen_id, params->'materialize_deferred' AS d
         FROM tasks
        WHERE status = 'en_route' AND params ? 'materialize_deferred' AND params->'materialize_deferred'->>'region' = $1
          AND (params->'materialize_deferred'->>'at')::timestamptz >= $2::timestamptz
          AND coalesce(params->>'physical', 'none') IN ('none', 'dematerialized', 'queued')
          AND assignee_citizen_id <> $3
        ORDER BY assignee_citizen_id, created_at`,
      [region, fresh, req.citizenId],
    );
    const ahead = waiting.filter(
      (w) =>
        !occupied.has(w.citizen_id) &&
        comparePriority(
          { playerTask: w.d.player_task, sliceProtagonist: w.d.slice_protagonist, distanceM: w.d.distance_m, citizenId: w.citizen_id },
          req.priority,
        ) < 0,
    ).length;

    if (occupied.size + ahead < this.cfg.maxPerRegion) return { admitted: true, region };

    // Sem vaga: candidato a sair = menor prioridade entre os da extensão, nunca em tarefa ativa
    // de deslocamento, e só se o pedido tiver prioridade maior que ele.
    let releaseCandidate: string | null = null;
    const busy = await withActiveMovement(client, ambient.map((o) => o.citizen_id));
    const candidates = ambient
      .filter((o) => !busy.has(o.citizen_id) && comparePriority(req.priority, o.priority) < 0)
      .sort((a, b) => comparePriority(b.priority, a.priority));
    if (candidates[0]) {
      releaseCandidate = candidates[0].citizen_id;
      await this.ambient.release(client, releaseCandidate, causedBy);
    }
    return { admitted: false, region, code: DENSITY_DEFERRED_CODE, reason: 'cap', occupants: occupied.size, ahead, releaseCandidate };
  }
}

/**
 * Vigia do teto (tick rápido do líder): mede a ocupação por região, guarda desde quando cada
 * região está cheia (relógio real, em memória do processo) e grava um system_alerts quando o
 * teto fica cheio por mais de `fullAlertMin`. Um alerta por episódio (região + início do
 * episódio em detail.full_since), sob a trava da região. Outro processo líder (troca de líder)
 * começa a contar de novo e pode alertar uma vez a mais para o mesmo episódio.
 */
export class DensityWatch {
  private readonly fullSince = new Map<string, number>();
  private last: { at: string; byRegion: Record<string, number> } = { at: new Date(0).toISOString(), byRegion: {} };

  constructor(
    private readonly density: PhysicalDensity,
    private readonly realNowMs: () => number = () => Date.now(),
  ) {}

  async run(client: PoolClient, causedBy: string): Promise<{ byRegion: Record<string, number>; alerted: string[] }> {
    const now = this.realNowMs();
    const occ = await this.density.occupancy(client);
    const cap = this.density.cfg.maxPerRegion;
    const alerted: string[] = [];
    for (const region of new Set([...occ.keys(), ...this.fullSince.keys()])) {
      const n = occ.get(region) ?? 0;
      if (n < cap) {
        this.fullSince.delete(region);
        continue;
      }
      const since = this.fullSince.get(region) ?? now;
      this.fullSince.set(region, since);
      if (now - since < this.density.cfg.fullAlertMin * 60_000) continue;
      // Sem esperar (ver o topo): ocupada, tenta de novo no próximo tick.
      if (!(await PhysicalDensity.tryLockRegion(client, region))) continue;
      const { rowCount } = await client.query(
        `INSERT INTO system_alerts (kind, severity, caused_by, detail)
         SELECT $1, 'warning', $2, $3::jsonb
          WHERE NOT EXISTS (SELECT 1 FROM system_alerts
                             WHERE kind = $1 AND detail->>'region' = $4 AND detail->>'full_since' = $5)`,
        [
          DENSITY_ALERT_KIND,
          causedBy,
          JSON.stringify({ region, physical_npcs: n, max_per_region: cap, full_since: new Date(since).toISOString(), full_for_min: Math.floor((now - since) / 60_000) }),
          region,
          new Date(since).toISOString(),
        ],
      );
      if (rowCount) alerted.push(region);
    }
    const byRegion = Object.fromEntries([...occ].sort(([a], [b]) => (a < b ? -1 : 1)));
    this.last = { at: new Date(now).toISOString(), byRegion };
    return { byRegion, alerted };
  }

  /** Estado do processo para /v1/admin/metrics: desde quando cada região está cheia. */
  snapshot(): { measured_at: string; physical_npcs: Record<string, number>; full_since: Record<string, string> } {
    return {
      measured_at: this.last.at,
      physical_npcs: { ...this.last.byRegion },
      full_since: Object.fromEntries([...this.fullSince].map(([r, t]) => [r, new Date(t).toISOString()])),
    };
  }
}

/** Distância do NPC ao jogador, para a prioridade (null sem posição). */
export function distanceTo(npc: Xyz, player: Xyz | null): number | null {
  return player ? Math.round(distanceM(npc, player)) : null;
}
