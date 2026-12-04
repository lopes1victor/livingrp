// Leitura do estado para o Validator (ADR 0004 §4.4): snapshot do NPC e do solicitante,
// lido na transação do turno (com a linha do NPC travada FOR UPDATE).
import type { PoolClient } from '../db.js';
import { activityAt, minutesOf, weeklyScheduleSchema } from '../domain/citizens/schemas.js';
import { servedPrincipal } from '../domain/government/principal.js';
import type { ActiveTaskSnapshot, NpcSnapshot, RequesterSnapshot, TaskStatus, Vec3 } from '../domain/agent/index.js';

export interface SnapshotConfig {
  /** Salário de reserva padrão (C5) quando o NPC não tem traits.reservation_wage_cents_per_day. */
  defaultReservationWageCents: number;
  /** Trava a linha do NPC (FOR UPDATE OF c). Padrão true; false no preparo do contexto. */
  lock?: boolean;
}

export interface NpcState {
  snapshot: NpcSnapshot;
  phone_number: string | null;
}

function endOfBlock(now: Date, end: string): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return new Date(d.getTime() + minutesOf(end) * 60_000).toISOString();
}

export async function readNpcSnapshot(client: PoolClient, npcId: string, now: Date, cfg: SnapshotConfig): Promise<NpcState> {
  const { rows } = await client.query<{
    first_name: string;
    status: NpcSnapshot['status'];
    schedule: unknown;
    phone_number: string | null;
    reservation: string | null;
    x: number | null;
    y: number | null;
    z: number | null;
    place_label: string | null;
    place_kind: string | null;
  }>(
    `SELECT c.first_name, c.status, c.schedule, c.phone_number,
            c.traits->>'reservation_wage_cents_per_day' AS reservation,
            coalesce(p.x, (c.logical_position->>'x')::float8) AS x,
            coalesce(p.y, (c.logical_position->>'y')::float8) AS y,
            coalesce(p.z, (c.logical_position->>'z')::float8) AS z,
            p.name AS place_label, p.kind AS place_kind
       FROM citizens c
       LEFT JOIN places p ON c.logical_position->>'kind' = 'at_place' AND p.id = (c.logical_position->>'place_id')::uuid
      WHERE c.id = $1 AND c.kind = 'npc'
      ${cfg.lock === false ? '' : 'FOR UPDATE OF c'}`,
    [npcId],
  );
  const c = rows[0];
  if (!c) throw new Error(`NPC ${npcId} não encontrado`);

  const parsed = weeklyScheduleSchema.safeParse(c.schedule);
  const block = parsed.success ? activityAt(parsed.data, now) : null;
  const onShift = block?.activity === 'work';

  const vehicle = await client.query<{ id: string; state: string }>(
    `SELECT id, state FROM vehicles WHERE owner_citizen_id = $1
      ORDER BY (state IN ('ok', 'damaged')) DESC, created_at LIMIT 1`,
    [npcId],
  );
  const v = vehicle.rows[0];
  const tasks = await client.query<{
    id: string;
    type: string;
    status: TaskStatus;
    is_movement: boolean;
    requester_citizen_id: string | null;
    chain_id: string | null;
    eta_virtual: Date | null;
    place_label: string | null;
  }>(
    `SELECT id, type, status, is_movement, requester_citizen_id, chain_id, eta_virtual,
            coalesce(params->'destination'->>'label', params->'pickup'->>'label') AS place_label FROM tasks
      WHERE assignee_citizen_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')
      ORDER BY created_at`,
    [npcId],
  );
  const employer = await client.query<{ employer_citizen_id: string }>(
    `SELECT employer_citizen_id FROM occupations
      WHERE citizen_id = $1 AND employer_citizen_id IS NOT NULL
        AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2)
      ORDER BY valid_from DESC LIMIT 1`,
    [npcId, now],
  );

  // Passageiro a bordo (bug 13): a ocupação vem da ponte (npc.entity.state) e é POR JOGADOR: vale o
  // último estado de cada citizenid desde a última desmaterialização. Aboard = quem tem "entrou" como
  // último estado (o mais recente, se houver mais de um). Dois ocupantes (ex.: alguém entra pelo banco
  // de trás na espera) não se confundem.
  const occ = await client.query<{ state: string; task_id: string | null; qbox: string | null }>(
    `SELECT payload->>'state' AS state, payload->>'task_id' AS task_id, payload->>'citizenid' AS qbox FROM world_events
      WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1
        AND payload->>'state' IN ('player_entered_vehicle', 'player_left_vehicle', 'dematerialized')
      ORDER BY ingest_seq DESC LIMIT 50`,
    [npcId],
  );
  let aboard: NpcSnapshot['aboard'];
  const seenOcc = new Set<string>();
  for (const e of occ.rows) {
    if (e.state === 'dematerialized') break;
    const who = e.qbox ?? '';
    if (seenOcc.has(who)) continue;
    seenOcc.add(who);
    if (e.state !== 'player_entered_vehicle' || !e.task_id) continue;
    // Sem citizenid no evento (ponte antiga): cai no solicitante da tarefa do evento.
    const owner = await client.query<{ requester_citizen_id: string | null }>(
      e.qbox
        ? `SELECT id AS requester_citizen_id FROM citizens WHERE kind = 'player' AND qbox_citizenid = $1`
        : `SELECT requester_citizen_id FROM tasks WHERE id = $1 AND assignee_citizen_id = $2`,
      e.qbox ? [e.qbox] : [e.task_id, npcId],
    );
    const rq = owner.rows[0]?.requester_citizen_id;
    if (rq) {
      aboard = { task_id: e.task_id, requester_citizen_id: rq };
      break;
    }
  }
  // Preso (ADR 0009 §6.4, etapa 2): R04 recusa deslocamento; a custódia manda na posição.
  const held = await client.query(
    `SELECT 1 FROM custody WHERE citizen_id = $1 AND status IN ('booking', 'remand', 'serving')
     UNION ALL SELECT 1 FROM custody_arrests WHERE citizen_id = $1 AND custody_id IS NULL LIMIT 1`,
    [npcId],
  );

  const position: Vec3 = c.x !== null && c.y !== null && c.z !== null ? { x: c.x, y: c.y, z: c.z } : { x: 0, y: 0, z: 0 };
  const snapshot: NpcSnapshot = {
    citizen_id: npcId,
    display_name: c.first_name,
    status: c.status,
    // Dormir não é interrompível; demais atividades da agenda são (C4 refina).
    activity: { name: block?.activity ?? 'free', interruptible: block?.activity !== 'sleep' },
    ...(held.rows.length > 0 ? { incapacitated: true } : {}),
    on_shift: onShift,
    ...(onShift && block ? { shift_ends_at: endOfBlock(now, block.end) } : {}),
    logical_position: position,
    // Só lugar público é citado na resposta (residência é privada).
    ...(c.place_label && c.place_kind !== 'residence' ? { logical_place_label: c.place_label } : {}),
    vehicle: v ? { vehicle_id: v.id, state: v.state as NonNullable<NpcSnapshot['vehicle']>['state'] } : null,
    tasks: tasks.rows.map(
      (t): ActiveTaskSnapshot => ({
        task_id: t.id,
        type: t.type,
        status: t.status,
        is_movement: t.is_movement,
        requester_citizen_id: t.requester_citizen_id,
        chain_id: t.chain_id,
        ...(t.eta_virtual && ['en_route', 'arrived', 'in_progress'].includes(t.status)
          ? { eta_minutes: Math.max(0, (t.eta_virtual.getTime() - now.getTime()) / 60_000) }
          : {}),
        ...(t.place_label ? { place_label: t.place_label } : {}),
      }),
    ),
    ...(aboard ? { aboard } : {}),
    employer_citizen_id: employer.rows[0]?.employer_citizen_id ?? null,
    reservation_wage_cents_per_day: c.reservation ? Number(c.reservation) : cfg.defaultReservationWageCents,
  };
  return { snapshot, phone_number: c.phone_number };
}

/**
 * Solicitante como o NPC o conhece. No slice (antes do C5/C1):
 * - contrato vigente = ocupação vigente do NPC com employer_citizen_id = solicitante;
 * - contato conhecido = é jogador registrado (escreveu para o número do NPC);
 * - online = último player.loaded sem player.dropped depois;
 * - rótulo = "chefe" para o empregador, senão "amigo" (nunca o nome Qbox);
 * - quem serve o governo (equipe pessoal, secretário, vice) reconhece o governador em exercício:
 *   relation 'governor' e o rótulo do cargo ("governador"/"governadora"), sem contrato.
 */
export async function readRequesterSnapshot(
  client: PoolClient,
  npc: NpcSnapshot,
  requesterId: string,
  now: Date,
): Promise<RequesterSnapshot & { qbox_citizenid: string | null }> {
  const { rows } = await client.query<{ qbox_citizenid: string | null; kind: string }>(
    'SELECT qbox_citizenid, kind FROM citizens WHERE id = $1',
    [requesterId],
  );
  const r = rows[0];
  const presence = r?.qbox_citizenid
    ? await client.query<{ type: string }>(
        `SELECT type FROM world_events
          WHERE type IN ('player.loaded', 'player.dropped') AND payload->>'citizenid' = $1
          ORDER BY ingest_seq DESC LIMIT 1`,
        [r.qbox_citizenid],
      )
    : { rows: [] as { type: string }[] };
  const turns = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_decisions
      WHERE citizen_id = $1 AND requester_citizen_id = $2 AND created_at > now() - interval '1 minute'`,
    [npc.citizen_id, requesterId],
  );
  const contract = await client.query(
    `SELECT 1 FROM occupations
      WHERE citizen_id = $1 AND employer_citizen_id = $2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)
      LIMIT 1`,
    [npc.citizen_id, requesterId, now],
  );
  const isEmployer = (contract.rowCount ?? 0) > 0;
  const principal = isEmployer ? null : await servedPrincipal(client, npc.citizen_id, requesterId);
  // Teto do apressar: PEDIDOS concedidos (uma decisão, mesmo com busca + corrida encadeadas) deste
  // solicitante a este NPC no dia virtual (UTC), não tarefas.
  const rush = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_decisions
      WHERE citizen_id = $1 AND requester_citizen_id = $2 AND decision->>'rush_request' = 'granted'
        AND virtual_time >= date_trunc('day', $3::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [npc.citizen_id, requesterId, now],
  );
  return {
    citizen_id: requesterId,
    label: isEmployer ? 'chefe' : (principal?.label ?? 'amigo'),
    ...(principal ? { relation: 'governor' as const } : {}),
    known_contact: r?.kind === 'player',
    has_active_contract: isEmployer,
    online: presence.rows[0]?.type === 'player.loaded',
    turns_last_minute: (turns.rows[0]?.n ?? 0) + 1,
    qbox_citizenid: r?.qbox_citizenid ?? null,
    rush_requests_today: rush.rows[0]?.n ?? 0,
  };
}
