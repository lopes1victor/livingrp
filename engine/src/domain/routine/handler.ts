import type { TickContext, TickHandler, TickRegistry } from '../../clock/scheduler.js';
import type { PoolClient } from '../../db.js';
import { getCitizen, getVehiclesOf, moveCitizenTx, type Citizen } from '../citizens/repository.js';
import { activityAt, type LogicalPosition } from '../citizens/schemas.js';
import { DEFAULT_PRESENCE, pgRoutineGuards, recordUnknownPresence, type PresenceRow, type RoutineGuards } from './guards.js';
import { DEFAULT_TRAVEL, isStandbyCause, routineTargetAt, travelSeconds, type TravelMode, type TravelParams, type Xyz } from './plan.js';

/**
 * Rotina fora de cena (C4 / F2-02), no tick médio.
 *
 * Para cada NPC vivo com agenda, numa savepoint própria dentro da transação do tick:
 *  1. pula se já foi processado neste tick (position_caused_by = causa do tick), se tem
 *     tarefa de deslocamento ativa ou se está materializado na ponte (RoutineGuards);
 *  2. em deslocamento com ETA vencido → chega ao destino (no tick em que o ETA passou);
 *  3. decide o alvo pela agenda (routineTargetAt, regra fixa, sem LLM) e, se não estiver
 *     lá, parte em `in_transit` com ETA = distância × fator de rota ÷ velocidade, de carro
 *     próprio se o carro estiver no mesmo lugar e utilizável, senão a pé.
 * Toda mudança passa por moveCitizenTx com expectedFrom e causa `tick:medium:<n>`.
 *
 * Idempotência: o agendador roda cada tick uma vez (CAS em world_ticks), e reprocessar o
 * mesmo tick não move ninguém de novo (passo 1 + decisões que só dependem do estado).
 * Reinício: o trajeto e o ETA ficam na posição lógica; o primeiro tick depois do ETA chega.
 * Erro num cidadão é isolado (ROLLBACK TO SAVEPOINT) e vira alerta no log; o tick segue.
 */

export const ROUTINE_HANDLER_NAME = 'routine';

export interface RoutineOptions {
  guards?: RoutineGuards;
  travel?: TravelParams;
  /**
   * Task F (LW_GOV_ENABLED e LW_GOV_DRIVER_STANDBY_ENABLED): no horário de trabalho, quem está com causa
   * gov_standby:* é do tick gov:standby e a rotina não mexe. Desligado (padrão aqui), a rotina trata
   * esse trajeto como qualquer outro.
   */
  standbyHold?: boolean;
}

export interface RoutineStats {
  considered: number;
  departed: number;
  arrived: number;
  skippedBusy: number;
  skippedMaterialized: number;
  skippedAlreadyProcessed: number;
  failed: number;
}

interface PlaceXyz extends Xyz {
  id: string;
}

async function placesById(client: PoolClient, ids: string[]): Promise<Map<string, PlaceXyz>> {
  const { rows } = await client.query<PlaceXyz>('SELECT id, x, y, z FROM places WHERE id = ANY($1::uuid[])', [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Carro próprio utilizável no mesmo lugar do cidadão (ou undefined: vai a pé). */
export async function usableCarHere(client: PoolClient, citizen: Citizen): Promise<string | undefined> {
  const cars = await getVehiclesOf(client, citizen.id);
  const car = cars.find(
    (v) => (v.state === 'ok' || v.state === 'damaged') && sameJson(v.logical_position, citizen.logical_position),
  );
  return car?.id;
}

/**
 * Preso (ADR 0009 §6.4): custódia `booking`/`remand`/`serving` ou prisão registrada ainda sem
 * custódia (condução até a delegacia). A justiça manda na posição; a agenda civil não roda.
 */
async function inCustody(client: PoolClient, citizenId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM custody WHERE citizen_id = $1 AND status IN ('booking', 'remand', 'serving')
     UNION ALL SELECT 1 FROM custody_arrests WHERE citizen_id = $1 AND custody_id IS NULL LIMIT 1`,
    [citizenId],
  );
  return rows.length > 0;
}

/**
 * Trava o cidadão e confere de novo, SOB A TRAVA, se ele não ganhou tarefa de deslocamento
 * nem foi materializado depois da varredura do tick. O turno do agente (C3) trava a mesma
 * linha antes de criar a tarefa, então a checagem sob a trava fecha a corrida.
 */
async function lockIfFree(
  client: PoolClient,
  citizenId: string,
  guards: RoutineGuards,
  stats: Pick<RoutineStats, 'skippedBusy' | 'skippedMaterialized'>,
): Promise<boolean> {
  await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [citizenId]);
  if ((await guards.withActiveMovementTask(client, [citizenId])).size > 0) {
    stats.skippedBusy++;
    return false;
  }
  if ((await guards.materialized(client, [citizenId])).size > 0) {
    stats.skippedMaterialized++;
    return false;
  }
  if (await inCustody(client, citizenId)) {
    stats.skippedBusy++;
    return false;
  }
  return true;
}

/** O que um passo da rotina precisa do chamador (tick médio ou job layer_a das camadas). */
export type RoutineStepContext = Pick<TickContext, 'virtualTime' | 'causedBy' | 'log'>;

async function processCitizen(
  client: PoolClient,
  ctx: RoutineStepContext,
  citizenId: string,
  travel: TravelParams,
  guards: RoutineGuards,
  stats: RoutineStats,
  standbyHold = false,
): Promise<void> {
  if (!(await lockIfFree(client, citizenId, guards, stats))) return;
  let citizen = await getCitizen(client, citizenId);
  // Chegada não depende de agenda (trajeto sem agenda também termina no ETA); a partida, sim.
  if (!citizen || citizen.status !== 'alive') return;
  if (citizen.position_caused_by === ctx.causedBy) {
    stats.skippedAlreadyProcessed++;
    return;
  }
  let pos = citizen.logical_position;
  if (pos === null) {
    ctx.log.debug({ citizen_id: citizenId }, 'rotina: cidadão sem posição lógica; ignorado');
    return;
  }
  const now = ctx.virtualTime;
  // Task F: staff do governador de prontidão (ponto de espera) no horário de trabalho é do tick
  // gov:standby; a rotina só volta a mandar quando o bloco da agenda deixa de ser 'work'.
  if (standbyHold && isStandbyCause(citizen.position_caused_by) && citizen.schedule && activityAt(citizen.schedule, now)?.activity === 'work') return;

  // 1. Chegada: o ETA passou neste tick (ou antes, se o motor esteve parado).
  if (pos.kind === 'in_transit') {
    if (Date.parse(pos.eta_virtual) > now.getTime()) return;
    const arrival: LogicalPosition =
      typeof pos.to === 'string' ? { kind: 'at_place', place_id: pos.to } : { kind: 'coords', ...pos.to };
    const r = await moveCitizenTx(client, { citizenId, to: arrival, causedBy: ctx.causedBy, expectedFrom: pos, at: now });
    stats.arrived++;
    citizen = r.citizen;
    pos = arrival;
  }

  // 2. Partida para o alvo da agenda.
  if (citizen.schedule === null) return;
  const target = routineTargetAt(citizen.schedule, now);
  if (target === null) return;
  if (pos.kind === 'at_place' && pos.place_id === target.place_id) return;

  const places = await placesById(client, pos.kind === 'at_place' ? [pos.place_id, target.place_id] : [target.place_id]);
  const dest = places.get(target.place_id);
  if (!dest) throw new Error(`lugar da agenda não existe: ${target.place_id}`);
  let originXyz: Xyz;
  let from: string | Xyz;
  if (pos.kind === 'at_place') {
    const origin = places.get(pos.place_id);
    if (!origin) throw new Error(`lugar atual não existe: ${pos.place_id}`);
    originXyz = origin;
    from = pos.place_id;
  } else if (pos.kind === 'coords') {
    originXyz = { x: pos.x, y: pos.y, z: pos.z };
    from = originXyz;
  } else {
    return; // ainda em trânsito (não deveria chegar aqui)
  }

  const carId = await usableCarHere(client, citizen);
  const mode: TravelMode = carId !== undefined ? 'car' : 'walk';
  const seconds = travelSeconds(originXyz, dest, mode, travel);
  const transit: LogicalPosition = {
    kind: 'in_transit',
    from,
    to: target.place_id,
    departed_at_virtual: now.toISOString(),
    eta_virtual: new Date(now.getTime() + seconds * 1000).toISOString(),
    ...(carId !== undefined ? { vehicle_id: carId } : {}),
  };
  await moveCitizenTx(client, { citizenId, to: transit, causedBy: ctx.causedBy, expectedFrom: pos });
  stats.departed++;
  ctx.log.debug(
    { citizen_id: citizenId, to: target.place_id, activity: target.entry.activity, mode, travel_s: seconds },
    'rotina: partiu',
  );
}

export function emptyRoutineStats(): RoutineStats {
  return { considered: 0, departed: 0, arrived: 0, skippedBusy: 0, skippedMaterialized: 0, skippedAlreadyProcessed: 0, failed: 0 };
}

/**
 * Um passo da rotina para UM cidadão, na transação do chamador (job layer_a do ADR 0007):
 * mesmas regras e guardas do tick (trava do cidadão, tarefa de deslocamento, materializado),
 * pela hora virtual de `ctx.virtualTime` e com a causa do chamador ('job:<id>').
 */
export async function routineStep(
  client: PoolClient,
  citizenId: string,
  ctx: RoutineStepContext,
  opts: RoutineOptions = {},
): Promise<RoutineStats> {
  const stats = emptyRoutineStats();
  stats.considered = 1;
  await processCitizen(client, ctx, citizenId, opts.travel ?? DEFAULT_TRAVEL, opts.guards ?? pgRoutineGuards, stats, opts.standbyHold === true);
  return stats;
}

/** Executa a rotina para todos os NPCs elegíveis no tick dado. */
export async function runRoutineTick(ctx: TickContext, opts: RoutineOptions = {}): Promise<RoutineStats> {
  const guards = opts.guards ?? pgRoutineGuards;
  const travel = opts.travel ?? DEFAULT_TRAVEL;
  const client = ctx.client;
  const stats: RoutineStats = {
    considered: 0,
    departed: 0,
    arrived: 0,
    skippedBusy: 0,
    skippedMaterialized: 0,
    skippedAlreadyProcessed: 0,
    failed: 0,
  };

  let ids: string[];
  let busy: Set<string>;
  let physical: Set<string>;
  let presence: Map<string, PresenceRow> | null = null;
  await client.query('SAVEPOINT lw_routine_scan');
  try {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM citizens
        WHERE kind = 'npc' AND status = 'alive' AND schedule <> '{}'::jsonb
          AND population_tier = 'individual' -- rebaixado (aggregated) sai das camadas de atividade (ADR 0006 §8)
        ORDER BY id`,
    );
    ids = rows.map((r) => r.id);
    busy = await guards.withActiveMovementTask(client, ids);
    if (guards.presence) {
      presence = await guards.presence(client, ids);
      physical = new Set([...presence.values()].filter((p) => p.presence === 'materialized').map((p) => p.citizen_id));
    } else {
      physical = await guards.materialized(client, ids);
    }
    await client.query('RELEASE SAVEPOINT lw_routine_scan');
  } catch (err) {
    // Sem saber quem está ocupado, não move ninguém neste tick (e não derruba o tick).
    await client.query('ROLLBACK TO SAVEPOINT lw_routine_scan');
    await client.query('RELEASE SAVEPOINT lw_routine_scan');
    stats.failed++;
    ctx.log.error({ err, alert: 'routine_scan_failed', caused_by: ctx.causedBy }, 'rotina: falha na consulta inicial; tick segue');
    return stats;
  }

  for (const id of ids) {
    stats.considered++;
    if (busy.has(id)) {
      stats.skippedBusy++;
      continue;
    }
    if (physical.has(id)) {
      stats.skippedMaterialized++;
      continue;
    }
    await client.query('SAVEPOINT lw_routine_citizen');
    try {
      // Sem as camadas, o aviso de presença perdida sai daqui (com as camadas, do job layer_a).
      const p = presence?.get(id);
      if (p?.presence === 'unknown') {
        await recordUnknownPresence(client, p, {
          timeoutMs: (guards.presenceConfig ?? DEFAULT_PRESENCE).timeoutMs,
          virtualTime: ctx.virtualTime,
          causedBy: ctx.causedBy,
          log: ctx.log,
        });
      }
      await processCitizen(client, ctx, id, travel, guards, stats, opts.standbyHold === true);
      await client.query('RELEASE SAVEPOINT lw_routine_citizen');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT lw_routine_citizen');
      await client.query('RELEASE SAVEPOINT lw_routine_citizen');
      stats.failed++;
      ctx.log.error(
        { err, alert: 'routine_citizen_failed', citizen_id: id, caused_by: ctx.causedBy },
        'rotina: falha ao processar cidadão (isolada; tick segue)',
      );
    }
  }
  if (stats.departed + stats.arrived + stats.failed > 0) ctx.log.info({ routine: stats }, 'rotina: tick processado');
  return stats;
}

export const ROUTINE_ARRIVALS_HANDLER_NAME = 'routine:arrivals';

/** Trajetos que o tick rápido fecha no ETA: os da rotina e as viagens da migração interna. */
const ARRIVAL_CAUSES = ['tick:medium:', 'demographic:'] as const;

/**
 * Tick rápido: fecha as chegadas da rotina cujo ETA já passou, sem esperar o próximo tick
 * médio (um trajeto de 3 min não fica 15 min "na rua"). Só trajetos da própria rotina
 * (causa tick:medium:*) e viagens abstratas da migração interna (causa demographic:*, que
 * não têm agenda nem tarefa para fechá-las), sob a trava do cidadão e com as mesmas guardas. Devolve quantos
 * chegaram. Erro num cidadão é isolado (alerta) e o tick segue.
 */
export async function runRoutineArrivals(ctx: TickContext, opts: RoutineOptions = {}): Promise<number> {
  const guards = opts.guards ?? pgRoutineGuards;
  const client = ctx.client;
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM citizens
      WHERE kind = 'npc' AND status = 'alive'
        AND logical_position ->> 'kind' = 'in_transit'
        AND (position_caused_by LIKE 'tick:medium:%' OR position_caused_by LIKE 'demographic:%')
        AND (logical_position ->> 'eta_virtual')::timestamptz <= $1
      ORDER BY id`,
    [ctx.virtualTime],
  );
  let arrived = 0;
  const skipped = { skippedBusy: 0, skippedMaterialized: 0 };
  for (const { id } of rows) {
    await client.query('SAVEPOINT lw_routine_arrival');
    try {
      if (await lockIfFree(client, id, guards, skipped)) {
        const c = await getCitizen(client, id);
        const pos = c?.logical_position;
        if (
          pos?.kind === 'in_transit' &&
          ARRIVAL_CAUSES.some((prefix) => c!.position_caused_by?.startsWith(prefix)) &&
          Date.parse(pos.eta_virtual) <= ctx.virtualTime.getTime()
        ) {
          const arrival: LogicalPosition =
            typeof pos.to === 'string' ? { kind: 'at_place', place_id: pos.to } : { kind: 'coords', ...pos.to };
          await moveCitizenTx(client, { citizenId: id, to: arrival, causedBy: ctx.causedBy, expectedFrom: pos, at: ctx.virtualTime });
          arrived++;
        }
      }
      await client.query('RELEASE SAVEPOINT lw_routine_arrival');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT lw_routine_arrival');
      await client.query('RELEASE SAVEPOINT lw_routine_arrival');
      ctx.log.error(
        { err, alert: 'routine_citizen_failed', citizen_id: id, caused_by: ctx.causedBy },
        'rotina: falha ao registrar chegada (isolada; tick segue)',
      );
    }
  }
  return arrived;
}

export function createRoutineTickHandler(opts: RoutineOptions = {}): TickHandler {
  return async (ctx) => {
    await runRoutineTick(ctx, opts);
  };
}

/** Pluga a rotina no tick médio (decisões) e as chegadas no tick rápido. */
export function registerRoutine(registry: TickRegistry, opts: RoutineOptions = {}): void {
  registry.register('medium', ROUTINE_HANDLER_NAME, createRoutineTickHandler(opts));
  registry.register('fast', ROUTINE_ARRIVALS_HANDLER_NAME, async (ctx) => {
    await runRoutineArrivals(ctx, opts);
  });
}

