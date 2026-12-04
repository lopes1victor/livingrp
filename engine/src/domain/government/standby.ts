// Motorista do governador de prontidão (Task F, LW_GOV_DRIVER_STANDBY_ENABLED, ligado por padrão).
//
// Só para o motorista do governador (os seguranças ficam onde estão: a escolta nasce na posição do
// líder), só com o governador em exercício pedindo e só para buscas onde ele está:
//   * Ponto de espera: no serviço e sem tarefa, o motorista fica (virtualmente) a 300–600 m da última
//     posição conhecida do governador. Fora da faixa, vai de carro até 450 m dele, na reta governador →
//     posição atual (trajeto lógico com causa `gov_standby:<tick>`; o ledger continua com a causa). A
//     rotina não puxa de volta para o lugar da agenda enquanto for horário de trabalho
//     (domain/routine/handler.ts) e volta a mandar no fim do expediente.
//   * Busca (PICKUP_PLAYER) do governador com o embarque a até STANDBY_MAX_M da posição FRESCA dele
//     ("me busca aqui", ou um lugar ali do lado): o motor de tarefas materializa logo depois do
//     aceite, sem esperar a viagem abstrata, no ponto mais perto possível da faixa escondida (150 m na
//     reta jogador → NPC; a ponte escolhe o nó de rua fora da vista), e o carro dirige até ele. A
//     mesma condição vale no Validator (teto e resposta) e no TaskEngine (spawn, âncora, ETA e
//     prioridade no teto de densidade). Embarque longe dele ("me busca no aeroporto" a 4 km): fluxo
//     de sempre (viagem abstrata até o embarque e aviso de que está esperando).
//   * ETA prometido: no máximo LW_GOV_DRIVER_MAX_ETA_S segundos REAIS (padrão 60, teto 120),
//     convertidos para minutos virtuais pela escala do relógio. A resposta diz "já estou chegando"
//     (no ponto de espera, a até STANDBY_MAX_M do embarque) ou "chego em N minuto(s)", com
//     N = ceil(LW_GOV_DRIVER_MAX_ETA_S / 60).
// Fora de serviço o fluxo off_shift/woken_up é o de sempre; se aceitar, o ETA também é limitado.
import type { Logger } from 'pino';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { PoolClient } from '../../db.js';
import { activityAt, weeklyScheduleSchema } from '../citizens/schemas.js';
import { getCitizen, moveCitizenTx, positionXyzAt } from '../citizens/repository.js';
import type { LogicalPosition, Xyz } from '../citizens/index.js';
import { pgRoutineGuards, type RoutineGuards } from '../routine/guards.js';
import { DEFAULT_TRAVEL, isStandbyCause, STANDBY_CAUSE, travelSeconds, type TravelParams } from '../routine/plan.js';
import { GOVERNOR_OFFICE } from './staff.js';

export { isStandbyCause, STANDBY_CAUSE };
/** Faixa do ponto de espera em relação ao governador (m). */
export const STANDBY_MIN_M = 300;
export const STANDBY_MAX_M = 600;
/** Onde o staff para quando sai da faixa (meio da faixa: não fica indo e voltando). */
export const STANDBY_SPOT_M = 450;
/** Teto duro de LW_GOV_DRIVER_MAX_ETA_S (s reais). */
export const STANDBY_MAX_ETA_CAP_S = 120;
/** Papéis do staff que ficam de prontidão: só o motorista (revisão do #100). */
export const STANDBY_ROLES = ['motorista'] as const;
/** Idade máxima da posição do governador para a prontidão valer (s reais; LW_PLAYER_POSITION_TTL_S). */
export const STANDBY_POSITION_TTL_S = 30;

export interface StandbyConfig {
  enabled: boolean;
  /** LW_GOV_DRIVER_MAX_ETA_S (s reais, 10–120). */
  maxEtaS: number;
  /** LW_TIME_SCALE: minutos virtuais por minuto real. */
  timeScale: number;
  /** LW_PLAYER_POSITION_TTL_S: posição do governador mais velha que isto não vale (padrão 30 s). */
  positionTtlS?: number;
}

/** Prontidão no turno do agente (NpcSnapshot.standby). */
export interface StandbyHint {
  /** Teto do ETA da busca, em minutos virtuais. */
  max_eta_minutes: number;
  /** Minutos REAIS ditos na resposta: ceil(LW_GOV_DRIVER_MAX_ETA_S / 60). */
  eta_real_minutes: number;
  /**
   * Raio (m): o embarque tem de estar a até isto da posição fresca do governador para a prontidão
   * valer; e a posição lógica a até isto do embarque (o ponto de espera) vira "já estou chegando".
   */
  near_m: number;
  /** Posição fresca do governador (null: sem posição recente, a prontidão não vale). */
  requester_xyz: Xyz | null;
}

/** A busca vai para onde o governador está (até near_m da posição fresca dele)? Pura. */
export function pickupNearRequester(pickup: Xyz, hint: Pick<StandbyHint, 'near_m' | 'requester_xyz'>): boolean {
  const at = hint.requester_xyz;
  return at !== null && Math.hypot(pickup.x - at.x, pickup.y - at.y) <= hint.near_m;
}

/** s reais → minutos virtuais. */
export function realSecondsToVirtualMinutes(s: number, timeScale: number): number {
  return (s * timeScale) / 60;
}

/**
 * Ponto de espera: dentro da faixa, fica onde está (null); fora, STANDBY_SPOT_M do governador na reta
 * governador → staff (colado nele: eixo x). Função pura.
 */
export function standbySpot(staff: Xyz, governor: Xyz): Xyz | null {
  const dx = staff.x - governor.x;
  const dy = staff.y - governor.y;
  const d = Math.hypot(dx, dy);
  if (d >= STANDBY_MIN_M && d <= STANDBY_MAX_M) return null;
  const ux = d < 1e-6 ? 1 : dx / d;
  const uy = d < 1e-6 ? 0 : dy / d;
  return { x: governor.x + ux * STANDBY_SPOT_M, y: governor.y + uy * STANDBY_SPOT_M, z: governor.z };
}

export class GovDriverStandby {
  private readonly travel: TravelParams;
  private readonly guards: RoutineGuards;

  constructor(
    private readonly deps: {
      cfg: StandbyConfig;
      logger: Logger;
      travel?: TravelParams;
      guards?: RoutineGuards;
    },
  ) {
    if (deps.cfg.maxEtaS > STANDBY_MAX_ETA_CAP_S) throw new Error(`LW_GOV_DRIVER_MAX_ETA_S acima de ${STANDBY_MAX_ETA_CAP_S}`);
    this.travel = deps.travel ?? DEFAULT_TRAVEL;
    this.guards = deps.guards ?? pgRoutineGuards;
  }

  get enabled(): boolean {
    return this.deps.cfg.enabled;
  }

  /** Teto do ETA (minutos virtuais), minutos ditos e o raio; sem a posição do governador. */
  hint(requesterXyz: Xyz | null = null): StandbyHint {
    const { maxEtaS, timeScale } = this.deps.cfg;
    return {
      max_eta_minutes: realSecondsToVirtualMinutes(maxEtaS, timeScale),
      eta_real_minutes: Math.ceil(maxEtaS / 60),
      near_m: STANDBY_MAX_M,
      requester_xyz: requesterXyz,
    };
  }

  /** O executor é do staff de prontidão do governador e quem pede ocupa o cargo agora (mandato ativo). */
  private async bound(client: PoolClient, executorId: string, requesterId: string): Promise<boolean> {
    const { rows } = await client.query(
      `SELECT 1 FROM gov_staff s
         JOIN mandates m ON m.office_code = s.principal_office AND m.status = 'active' AND m.holder_citizen_id = $2
        WHERE s.citizen_id = $1 AND s.role = ANY($3::text[]) AND s.valid_to IS NULL AND s.principal_office = $4
        LIMIT 1`,
      [executorId, requesterId, [...STANDBY_ROLES], GOVERNOR_OFFICE],
    );
    return rows.length > 0;
  }

  /**
   * Prontidão de um pedido (vínculo, nunca pelo texto), com a posição FRESCA de quem pede: o Validator
   * só aplica o teto quando o embarque fica a até near_m dela (pickupNearRequester).
   */
  async forRequest(client: PoolClient, executorId: string, requesterId: string): Promise<StandbyHint | null> {
    if (!this.enabled || !(await this.bound(client, executorId, requesterId))) return null;
    const { rows } = await client.query<{ x: number; y: number; z: number }>(
      `SELECT (e.payload->'coords'->>'x')::float8 AS x, (e.payload->'coords'->>'y')::float8 AS y, (e.payload->'coords'->>'z')::float8 AS z
         FROM citizens c
         JOIN LATERAL (
           SELECT payload FROM world_events
            WHERE type = 'player.position' AND payload->>'citizenid' = c.qbox_citizenid
              AND received_at >= now() - make_interval(secs => $2)
            ORDER BY ingest_seq DESC LIMIT 1
         ) e ON true
        WHERE c.id = $1 AND c.qbox_citizenid IS NOT NULL`,
      [requesterId, this.deps.cfg.positionTtlS ?? STANDBY_POSITION_TTL_S],
    );
    return this.hint(rows[0] ?? null);
  }

  /**
   * Vínculo da prontidão para o motor de tarefas (que confere a geometria: embarque a até near_m da
   * posição fresca do solicitante). Null: não é busca de prontidão.
   */
  async standbyRadius(client: PoolClient, task: StandbyTaskRef): Promise<number | null> {
    if (!this.enabled || task.type !== 'PICKUP_PLAYER' || !task.requester_citizen_id) return null;
    return (await this.bound(client, task.assignee_citizen_id, task.requester_citizen_id)) ? STANDBY_MAX_M : null;
  }

  register(opts: { ticks: TickRegistry; tasks: { registerStandby(fn: (client: PoolClient, task: StandbyTaskRef) => Promise<number | null>): void } }): void {
    if (!this.enabled) return;
    opts.tasks.registerStandby((client, task) => this.standbyRadius(client, task));
    opts.ticks.register('fast', 'gov:standby', async (ctx) => {
      await this.reposition(ctx.client, ctx.virtualTime, ctx.causedBy);
    });
  }

  /** Última posição conhecida do governador em exercício (qualquer idade). */
  private async governorXyz(client: PoolClient): Promise<Xyz | null> {
    const { rows } = await client.query<{ x: number; y: number; z: number }>(
      `SELECT (e.payload->'coords'->>'x')::float8 AS x, (e.payload->'coords'->>'y')::float8 AS y, (e.payload->'coords'->>'z')::float8 AS z
         FROM mandates m
         JOIN citizens c ON c.id = m.holder_citizen_id AND c.qbox_citizenid IS NOT NULL
         JOIN LATERAL (
           SELECT payload FROM world_events
            WHERE type = 'player.position' AND payload->>'citizenid' = c.qbox_citizenid
            ORDER BY ingest_seq DESC LIMIT 1
         ) e ON true
        WHERE m.office_code = $1 AND m.status = 'active'
        ORDER BY m.holder_citizen_id LIMIT 1`,
      [GOVERNOR_OFFICE],
    );
    return rows[0] ?? null;
  }

  /**
   * Tick: leva o staff de serviço e sem tarefa para o ponto de espera (e registra a chegada). Nada com
   * tarefa de deslocamento ativa, entidade no mundo, fora do expediente ou sem posição do governador.
   * Devolve os ids movidos.
   */
  async reposition(client: PoolClient, vt: Date, causedBy: string): Promise<string[]> {
    if (!this.enabled) return [];
    const staff = await client.query<{ citizen_id: string }>(
      `SELECT s.citizen_id FROM gov_staff s
         JOIN mandates m ON m.office_code = s.principal_office AND m.status = 'active'
        WHERE s.principal_office = $1 AND s.role = ANY($2::text[]) AND s.valid_to IS NULL
        ORDER BY s.citizen_id`,
      [GOVERNOR_OFFICE, [...STANDBY_ROLES]],
    );
    if (staff.rows.length === 0) return [];
    const ids = staff.rows.map((r) => r.citizen_id);
    const busy = await this.guards.withActiveMovementTask(client, ids);
    const present = await this.guards.materialized(client, ids);
    const gov = await this.governorXyz(client);
    const cause = `${STANDBY_CAUSE}:${causedBy}`;
    const moved: string[] = [];
    for (const id of ids) {
      if (busy.has(id) || present.has(id)) continue;
      // Sem trava primeiro (revisão do #100): dentro da faixa, fora do serviço ou a caminho, nada a
      // fazer e nenhum FOR UPDATE a cada tick. Com algo a fazer, trava e confere de novo.
      if (!(await this.step(client, await getCitizen(client, id), gov, vt))) continue;
      // Ordem de travas do motor: cidadão (a mesma da rotina e das tarefas).
      await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [id]);
      const citizen = await getCitizen(client, id);
      const step = await this.step(client, citizen, gov, vt);
      if (!step || !citizen) continue;
      const pos = citizen.logical_position!;
      // Chegada ao ponto de espera (o trajeto é nosso; a rotina não o encerra no expediente).
      if (step.kind === 'arrive' && pos.kind === 'in_transit') {
        const arrival: LogicalPosition = typeof pos.to === 'string' ? { kind: 'at_place', place_id: pos.to } : { kind: 'coords', ...pos.to };
        await moveCitizenTx(client, { citizenId: id, to: arrival, causedBy: cause, expectedFrom: pos, at: vt });
        moved.push(id);
        continue;
      }
      if (step.kind !== 'depart') continue;
      const { here, spot } = step;
      const car = await client.query<{ id: string }>(
        `SELECT id FROM vehicles WHERE owner_citizen_id = $1 AND state IN ('ok', 'damaged') AND logical_position = $2::jsonb
          ORDER BY created_at LIMIT 1`,
        [id, JSON.stringify(pos)],
      );
      const carId = car.rows[0]?.id;
      const seconds = travelSeconds(here, spot, carId !== undefined ? 'car' : 'walk', this.travel);
      await moveCitizenTx(client, {
        citizenId: id,
        to: {
          kind: 'in_transit',
          from: pos.kind === 'at_place' ? pos.place_id : here,
          to: spot,
          departed_at_virtual: vt.toISOString(),
          eta_virtual: new Date(vt.getTime() + seconds * 1000).toISOString(),
          ...(carId !== undefined ? { vehicle_id: carId } : {}),
        },
        causedBy: cause,
        expectedFrom: pos,
        at: vt,
      });
      moved.push(id);
    }
    if (moved.length > 0) this.deps.logger.debug({ moved, caused_by: cause }, 'governo: staff a caminho do ponto de espera');
    return moved;
  }

  /** O que o tick faz com este staff agora (sem efeito): chegar, partir para o ponto ou nada. */
  private async step(
    client: PoolClient,
    citizen: Awaited<ReturnType<typeof getCitizen>>,
    gov: Xyz | null,
    vt: Date,
  ): Promise<{ kind: 'arrive' } | { kind: 'depart'; here: Xyz; spot: Xyz } | null> {
    if (!citizen || citizen.status !== 'alive' || citizen.kind !== 'npc') return null;
    const pos = citizen.logical_position;
    if (!pos) return null;
    if (pos.kind === 'in_transit') {
      return isStandbyCause(citizen.position_caused_by) && Date.parse(pos.eta_virtual) <= vt.getTime() ? { kind: 'arrive' } : null;
    }
    if (!gov || !this.onShift(citizen.schedule, vt)) return null;
    const here = await positionXyzAt(client, pos, vt);
    const spot = standbySpot(here, gov);
    return spot ? { kind: 'depart', here, spot } : null;
  }

  private onShift(schedule: unknown, vt: Date): boolean {
    const parsed = weeklyScheduleSchema.safeParse(schedule);
    return parsed.success && activityAt(parsed.data, vt)?.activity === 'work';
  }
}

export interface StandbyTaskRef {
  type: string;
  assignee_citizen_id: string;
  requester_citizen_id: string | null;
}
