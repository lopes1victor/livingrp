// Serviços da etapa 2 do ADR 0009: operação policial (§4.1), conhecimento da operação (§4.5),
// captura abstrata (§5), condução abstrata e custódia persistente (§6.2–§6.6). Cada função roda
// na transação do chamador, é idempotente e grava o evento interno com `caused_by`. A hora é
// sempre VIRTUAL.
//
// ORDEM GLOBAL DE TRAVAS (§4.3, estendida): operação → tentativa → prisão (custody_arrests) →
// custódia → base legal (mandado/flagrante) → cidadãos (por id) → tarefas. Nenhum caminho trava a
// operação ou a tentativa segurando um cidadão. O tick só enfileira (jobs.ts).
//
// Exceções nominais, sem risco de deadlock porque a operação é NOVA (ninguém espera por ela):
// - openOperation trava a base legal e o alvo antes do INSERT da operação, para que a base e o tier
//   do alvo valham até o commit (um warrant_expire ou um rebaixamento concorrente esperam);
// - drawCustodyEscape trava a custódia antes de criar a operação de recaptura.
// A única operação viva por alvo (índice da 0034) garante que outra transação não segura a mesma.
//
// Privacidade (§8): eventos com ids, estados e códigos; nenhum nome, citizenid, coordenada ou
// crime por pessoa. A posição real do alvo entra só em `truth` (tabela, nunca evento).
import type { PoolClient } from '../../db.js';
import { moveCitizenTx, positionXyzAt } from '../citizens/repository.js';
import { logicalPositionSchema, type LogicalPosition } from '../citizens/schemas.js';
import { writeMemory } from '../memory/repository.js';
import { stableUuid } from '../population/random.js';
import { publicRoleOf } from '../relations/SocialActRules.js';
import { effectiveTemperament } from '../relations/temperament.js';
import { officerFreeSql } from '../police/availability.js';
import { pgRoutineGuards } from '../routine/guards.js';
import { DEFAULT_TRAVEL, travelSeconds, type TravelParams } from '../routine/plan.js';
import {
  areaCovers,
  attemptDurationMin,
  decideRemand,
  drawEscape,
  pickFreeCell,
  planSearch,
  resolveAtOf,
  resolveCapture,
  sentenceDaysFor,
  sentenceEnd,
  type CaptureInputs,
  type CaptureOutcome,
  type CaptureTruth,
  type Sighting,
  type SightingSource,
} from './capture.js';
import { emitJusticeEvent, ensureJusticeRules, evaluateArrestOrder, justiceRulesOf, recordIncident, recordPerception } from './repository.js';
import { DEFAULT_JUSTICE_RULES, type ArrestOrderDecision, type Crime, type JusticeRules, type JusticeRulesAt, type LegalBasis, type Vec3 } from './rules.js';

const HOUR = 3_600_000;

/** Custódia ativa (índice único parcial da 0034): `escaped` conta, a custódia continua devida. */
export const ACTIVE_CUSTODY_STATUSES = ['booking', 'remand', 'serving', 'escaped'] as const;
/** Preso de fato (na delegacia ou na penitenciária). */
export const HELD_CUSTODY_STATUSES = ['booking', 'remand', 'serving'] as const;
export const HELD_CUSTODY_SQL = `status IN ('booking', 'remand', 'serving')`;

/** Versão do temperamento lida pela regra de reação e de fuga (ADR 0010 §3). */
const TEMPERAMENT_VERSION = 1;

export interface JusticeOptions {
  rules?: JusticeRules;
  /** Leis da Leva 1 (ADR 0014): as regras com os parâmetros vigentes no instante e na região. */
  rulesAt?: JusticeRulesAt;
  /** Semente do mundo (LW_POP_SEED): entra na semente de cada tentativa. */
  worldSeed?: string;
  travel?: TravelParams;
  /** Ganchos de outros domínios, na mesma transação (a agressão, ADR 0013 §5.4 e §6.4). */
  hooks?: JusticeHooks;
}

/**
 * Ganchos chamados dentro da transação da justiça, depois do efeito principal. Não decidem nada da
 * justiça: só deixam outro domínio reagir ao fato (a prisão, a condenação).
 */
export interface JusticeHooks {
  /** Depois da prisão gravada (o alvo já está travado FOR UPDATE). */
  onArrest?: (client: PoolClient, e: { operation_id: string; target_citizen_id: string; at: Date; caused_by: string }) => Promise<void>;
  /** Depois da condenação (`serving`), com a custódia travada. */
  onSentence?: (
    client: PoolClient,
    e: { custody_id: string; citizen_id: string; legal_case_id: string | null; at: Date; caused_by: string },
  ) => Promise<void>;
}

function rulesOf(o: JusticeOptions): JusticeRules {
  return o.rules ?? DEFAULT_JUSTICE_RULES;
}

/** Só os parâmetros da polícia (o que a tentativa de captura lê), para os `inputs` (LEI-07). */
function capturePolicy(p: Record<string, { value: number; scope: string }>): Record<string, { value: number; scope: string }> {
  return Object.fromEntries(Object.entries(p).filter(([k]) => k.startsWith('police.')));
}

/** As regras vigentes em `at` (com as leis, se o gancho estiver ligado) e o que foi lido delas. */
export async function rulesAtTime(
  client: PoolClient,
  o: JusticeOptions,
  at: Date,
  region: string | null = null,
): Promise<{ rules: JusticeRules; policy?: Record<string, { value: number; scope: string }> }> {
  const base = rulesOf(o);
  return o.rulesAt ? o.rulesAt(client, base, at, region) : { rules: base };
}

async function alertOnce(client: PoolClient, kind: string, causedBy: string, detail: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail)
     SELECT $1, 'warning', $2, $3::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM system_alerts WHERE kind = $1 AND caused_by = $2 AND acknowledged_at IS NULL)`,
    [kind, causedBy, JSON.stringify(detail)],
  );
}

// ---------------------------------------------------------------------------
// Leituras
// ---------------------------------------------------------------------------

export interface CustodyRow {
  id: string;
  citizen_id: string;
  legal_case_id: string | null;
  basis_kind: LegalBasis['kind'];
  basis_id: string;
  operation_id: string;
  status: 'booking' | 'remand' | 'serving' | 'released' | 'escaped' | 'died';
  facility_place_id: string;
  cell_slot_id: string | null;
  since_virtual: Date;
  status_at_virtual: Date;
  sentence_days: number | null;
  sentence_end_virtual: Date | null;
  decision_inputs: Record<string, unknown>;
}

const CUSTODY_COLS = `id, citizen_id, legal_case_id, basis_kind, basis_id, operation_id, status, facility_place_id, cell_slot_id,
  since_virtual, status_at_virtual, sentence_days, sentence_end_virtual, decision_inputs`;

/** Custódia ativa do cidadão (inclui `escaped`), ou undefined. */
export async function activeCustodyOf(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<CustodyRow | undefined> {
  const { rows } = await client.query<CustodyRow>(
    `SELECT ${CUSTODY_COLS} FROM custody WHERE citizen_id = $1 AND status IN ('booking', 'remand', 'serving', 'escaped')`,
    [citizenId],
  );
  return rows[0];
}

/** O cidadão está preso agora (custódia `booking`, `remand` ou `serving`), ou sendo conduzido. */
export async function isHeld(client: Pick<PoolClient, 'query'>, citizenId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM custody WHERE citizen_id = $1 AND ${HELD_CUSTODY_SQL}
     UNION ALL SELECT 1 FROM custody_arrests WHERE citizen_id = $1 AND custody_id IS NULL LIMIT 1`,
    [citizenId],
  );
  return rows.length > 0;
}

async function placeXyz(client: PoolClient, placeId: string): Promise<Vec3> {
  const { rows } = await client.query<Vec3>('SELECT x, y, z FROM places WHERE id = $1', [placeId]);
  if (!rows[0]) throw new Error('justice: lugar inexistente');
  return rows[0];
}

/** Delegacia da comarca: a da região do alvo; sem ela, a primeira por código. */
async function stationFor(client: PoolClient, region: string | null): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM places WHERE kind = 'police_station' ORDER BY (region IS NOT DISTINCT FROM $1) DESC, code LIMIT 1`,
    [region],
  );
  return rows[0]?.id ?? null;
}

/**
 * Policiais disponíveis (ocupação policial vigente, vivos, individuais, soltos e fora da patrulha
 * física: filtro comum de src/domain/police/availability.ts), por id.
 */
async function availableOfficers(client: PoolClient, exclude: string, preferred: string | undefined, max: number): Promise<string[]> {
  const { rows } = await client.query<{ id: string; titles: string[] }>(
    `SELECT c.id, array_agg(o.title) AS titles
       FROM citizens c JOIN occupations o ON o.citizen_id = c.id AND o.valid_to IS NULL
      WHERE c.kind = 'npc' AND c.status = 'alive' AND c.population_tier = 'individual' AND c.id <> $1
        AND ${officerFreeSql('c.id')}
      GROUP BY c.id ORDER BY c.id`,
    [exclude],
  );
  const police = rows.filter((r) => publicRoleOf(r.titles) === 'police').map((r) => r.id);
  const ordered = preferred && police.includes(preferred) ? [preferred, ...police.filter((p) => p !== preferred)] : police;
  return ordered.slice(0, max);
}

// ---------------------------------------------------------------------------
// Operação (§4.1)
// ---------------------------------------------------------------------------

export interface OpenOperationInput {
  basis: LegalBasis;
  target_citizen_id: string;
  requester_citizen_id?: string;
  at: Date;
  caused_by: string;
}

export type OpenOperationResult =
  | { operation_id: string; created: boolean }
  /** Base legal que caiu antes do commit, ou alvo que não é mais individualizado (rebaixado). */
  | { operation_id: null; created: false; refused: 'basis_invalid' | 'target_not_individual' };

/**
 * Trava a base legal (FOR UPDATE) e confere que ela ainda vale em `at`: mandado concedido e
 * vigente, flagrante aberto na janela, custódia foragida, sempre do mesmo alvo.
 */
async function lockedBasisValid(client: PoolClient, basis: LegalBasis, target: string, at: Date): Promise<boolean> {
  if (basis.kind === 'warrant') {
    const w = (
      await client.query<{ target_citizen_id: string; status: string; expires_at_virtual: Date | null }>(
        'SELECT target_citizen_id, status, expires_at_virtual FROM warrants WHERE id = $1 FOR UPDATE',
        [basis.id],
      )
    ).rows[0];
    return !!w && w.target_citizen_id === target && w.status === 'granted' && w.expires_at_virtual !== null && w.expires_at_virtual > at;
  }
  if (basis.kind === 'flagrante') {
    const f = (
      await client.query<{ target_citizen_id: string; status: string; window_ends_at_virtual: Date }>(
        'SELECT target_citizen_id, status, window_ends_at_virtual FROM flagrante_records WHERE id = $1 FOR UPDATE',
        [basis.id],
      )
    ).rows[0];
    return !!f && f.target_citizen_id === target && f.status === 'open' && at <= f.window_ends_at_virtual;
  }
  const c = (await client.query<{ citizen_id: string; status: string }>('SELECT citizen_id, status FROM custody WHERE id = $1 FOR UPDATE', [basis.id])).rows[0];
  return !!c && c.citizen_id === target && c.status === 'escaped';
}

/**
 * Abre a operação de uma base legal aceita (§3.6), na transação do commit da ordem. Uma operação
 * viva por alvo: se já existe, devolve a dela. O flagrante usado passa a `used`. A primeira
 * tentativa abstrata nasce junto, com semente, instante e entradas fixados. Nenhum comando físico
 * sai aqui (a operação física é da etapa 3).
 */
export async function openOperation(client: PoolClient, input: OpenOperationInput, opts: JusticeOptions = {}): Promise<OpenOperationResult> {
  const live = await client.query<{ id: string }>(`SELECT id FROM police_operations WHERE target_citizen_id = $1 AND state <> 'closed'`, [
    input.target_citizen_id,
  ]);
  if (live.rows[0]) return { operation_id: live.rows[0].id, created: false };

  const key = `op:${input.basis.kind}:${input.basis.id}:${input.caused_by}`;
  const existing = await client.query<{ id: string }>('SELECT id FROM police_operations WHERE idempotency_key = $1', [key]);
  if (existing.rows[0]) return { operation_id: existing.rows[0].id, created: false };

  // Base legal e alvo travados até o commit (revisão do #85): um warrant_expire concorrente espera e,
  // se já gravou `expired`, a operação não nasce; um rebaixamento concorrente também espera, e um
  // alvo já rebaixado é recusado (a operação nunca nasce para um cidadão agregado).
  if (!(await lockedBasisValid(client, input.basis, input.target_citizen_id, input.at))) {
    return { operation_id: null, created: false, refused: 'basis_invalid' };
  }
  const target = (
    await client.query<{ region: string | null; kind: string; population_tier: string | null }>(
      'SELECT region, kind, population_tier FROM citizens WHERE id = $1 FOR UPDATE',
      [input.target_citizen_id],
    )
  ).rows[0];
  if (!target) throw new Error('justice: alvo inexistente');
  if (target.kind !== 'npc' || target.population_tier !== 'individual') return { operation_id: null, created: false, refused: 'target_not_individual' };
  const caseId = await caseOfBasis(client, input.basis);
  // Leis da Leva 1: policiais por operação da região do alvo na abertura (L1-05).
  const { rules } = await rulesAtTime(client, opts, input.at, target.region);
  const station = await stationFor(client, target.region);
  const officers = await availableOfficers(client, input.target_citizen_id, input.requester_citizen_id, rules.capture.maxOfficers);
  const version = await ensureJusticeRules(client, rules);
  const id = stableUuid(`police_operation:${key}`);
  const ins = await client.query<{ id: string }>(
    `INSERT INTO police_operations (id, idempotency_key, target_citizen_id, basis_kind, basis_id, case_id, lead_citizen_id, station_place_id,
                                    state, region, opened_at_virtual, state_at_virtual, rules_version, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'searching', $9, $10, $10, $11, $12)
     ON CONFLICT DO NOTHING RETURNING id`,
    [id, key, input.target_citizen_id, input.basis.kind, input.basis.id, caseId, officers[0] ?? null, station, target.region, input.at, version, input.caused_by],
  );
  if (!ins.rows[0]) {
    // Corrida com outra abertura para o mesmo alvo (índice de uma viva por alvo): vale a que gravou.
    const again = await client.query<{ id: string }>(
      `SELECT id FROM police_operations WHERE target_citizen_id = $1 AND state <> 'closed' UNION ALL
       SELECT id FROM police_operations WHERE idempotency_key = $2 LIMIT 1`,
      [input.target_citizen_id, key],
    );
    return { operation_id: again.rows[0]!.id, created: false };
  }
  const cause = `police_operation:${id}`;
  for (const [i, officer] of officers.entries()) {
    await client.query(
      `INSERT INTO police_operation_members (operation_id, citizen_id, role, joined_at_virtual, caused_by) VALUES ($1, $2, $3, $4, $5)`,
      [id, officer, i === 0 ? 'lead' : 'unit', input.at, cause],
    );
  }
  if (input.basis.kind === 'flagrante') {
    await client.query(`UPDATE flagrante_records SET status = 'used', used_at_virtual = $2, used_by = $3 WHERE id = $1 AND status = 'open'`, [
      input.basis.id,
      input.at,
      cause,
    ]);
    await emitJusticeEvent(client, `flagrante_used:${input.basis.id}`, 'justice.flagrante_used', { flagrante_id: input.basis.id, operation_id: id }, input.at, cause);
  }
  await seedSightings(client, id, input.target_citizen_id, input.at, rules);
  await emitJusticeEvent(
    client,
    `operation_opened:${id}`,
    'police.operation_opened',
    { operation_id: id, basis_kind: input.basis.kind, officers: officers.length, mode: 'abstract' },
    input.at,
    input.caused_by,
  );
  await createAttempt(client, id, 1, input.at, cause, opts);
  return { operation_id: id, created: true };
}

async function caseOfBasis(client: PoolClient, basis: LegalBasis): Promise<string | null> {
  const sql =
    basis.kind === 'warrant'
      ? 'SELECT case_id AS id FROM warrants WHERE id = $1'
      : basis.kind === 'flagrante'
        ? 'SELECT case_id AS id FROM flagrante_records WHERE id = $1'
        : 'SELECT legal_case_id AS id FROM custody WHERE id = $1';
  return (await client.query<{ id: string | null }>(sql, [basis.id])).rows[0]?.id ?? null;
}

/**
 * Conhecimento inicial da operação (§4.5): as percepções que identificaram o alvo (o lugar e a
 * hora da ocorrência) e o cadastro (casa do domicílio, lugar de trabalho da agenda), com peso
 * baixo. Nada da posição real do alvo.
 */
async function seedSightings(client: PoolClient, operationId: string, target: string, at: Date, rules: JusticeRules): Promise<void> {
  const cause = `police_operation:${operationId}`;
  const perceived = await client.query<{ id: string; channel: string; confidence: number; x: number; y: number; z: number; occurred_at_virtual: Date }>(
    `SELECT p.id, p.channel, p.confidence, i.x, i.y, i.z, i.occurred_at_virtual
       FROM perceptions p JOIN incidents i ON i.id = p.incident_id
      WHERE p.identified_citizen_id = $1 AND p.perceived_at_virtual <= $2
      ORDER BY p.perceived_at_virtual, p.id`,
    [target, at],
  );
  for (const p of perceived.rows) {
    const source: SightingSource = p.channel === 'camera' ? 'camera' : p.channel === 'informant' ? 'informant' : 'perception';
    await addSighting(client, {
      key: `sighting:${operationId}:perception:${p.id}`,
      operation_id: operationId,
      source,
      perception_id: p.id,
      coords: { x: p.x, y: p.y, z: p.z },
      seen_at: p.occurred_at_virtual,
      confidence: p.confidence,
      caused_by: cause,
    });
  }
  const registry = await client.query<{ source: 'registry_home' | 'registry_work'; x: number; y: number; z: number }>(
    `SELECT 'registry_home' AS source, pl.x, pl.y, pl.z
       FROM household_members m JOIN households h ON h.id = m.household_id JOIN places pl ON pl.id = h.place_id
      WHERE m.citizen_id = $1 AND m.left_at IS NULL
     UNION ALL
     SELECT 'registry_work', pl.x, pl.y, pl.z FROM places pl
      WHERE pl.id = (SELECT (e->>'place_id')::uuid FROM citizens c, jsonb_array_elements(coalesce(c.schedule->'entries', '[]'::jsonb)) e
                      WHERE c.id = $1 AND e->>'activity' = 'work' AND e->>'place_id' IS NOT NULL LIMIT 1)`,
    [target],
  );
  for (const r of registry.rows) {
    await addSighting(client, {
      key: `sighting:${operationId}:${r.source}`,
      operation_id: operationId,
      source: r.source,
      coords: { x: r.x, y: r.y, z: r.z },
      seen_at: at,
      confidence: rules.capture.registryConfidence,
      caused_by: cause,
    });
  }
}

export interface SightingInput {
  key: string;
  operation_id: string;
  source: SightingSource;
  perception_id?: string;
  coords: Vec3;
  seen_at: Date;
  confidence: number;
  caused_by: string;
}

/** Avistamento novo (só acréscimo; chave idempotente). Entra na PRÓXIMA tentativa, nunca na em curso (§11 teste 15). */
export async function addSighting(client: PoolClient, s: SightingInput): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO target_sightings (idempotency_key, operation_id, source, perception_id, x, y, z, seen_at_virtual, confidence, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (idempotency_key) DO NOTHING`,
    [s.key, s.operation_id, s.source, s.perception_id ?? null, s.coords.x, s.coords.y, s.coords.z, s.seen_at, Math.max(0, Math.min(100, Math.round(s.confidence))), s.caused_by],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Avistamentos da operação até `at` (o que o plano de busca pode ler). */
export async function sightingsOf(client: Pick<PoolClient, 'query'>, operationId: string, at: Date): Promise<Sighting[]> {
  const { rows } = await client.query<{ id: string; source: SightingSource; x: number; y: number; z: number; seen_at_virtual: Date; confidence: number }>(
    `SELECT id::text, source, x, y, z, seen_at_virtual, confidence FROM target_sightings
      WHERE operation_id = $1 AND seen_at_virtual <= $2 ORDER BY id`,
    [operationId, at],
  );
  return rows.map((r) => ({ id: r.id, source: r.source, coords: { x: r.x, y: r.y, z: r.z }, seen_at: r.seen_at_virtual, confidence: r.confidence }));
}

async function crimeOf(client: PoolClient, op: { case_id: string | null; basis_kind: string }): Promise<Crime> {
  if (op.case_id) {
    const c = await client.query<{ crime: Crime }>('SELECT crime FROM legal_cases WHERE id = $1', [op.case_id]);
    if (c.rows[0]) return c.rows[0].crime;
  }
  return op.basis_kind === 'custody_order' ? 'escape' : 'theft';
}

async function temperOf(client: PoolClient, citizenId: string): Promise<number> {
  const { rows } = await client.query<{ traits: unknown }>('SELECT traits FROM citizens WHERE id = $1', [citizenId]);
  return effectiveTemperament(citizenId, TEMPERAMENT_VERSION, rows[0]?.traits).temper;
}

/**
 * Cria a tentativa `attemptNo` (§5.1): semente, instante de resolução e entradas fixados aqui.
 * As entradas são o plano de busca (só avistamentos), os policiais da operação e os fatores do alvo.
 */
async function createAttempt(client: PoolClient, operationId: string, attemptNo: number, at: Date, cause: string, opts: JusticeOptions): Promise<string> {
  const op = (
    await client.query<{ target_citizen_id: string; case_id: string | null; basis_kind: string; station_place_id: string | null; region: string | null }>(
      'SELECT target_citizen_id, case_id, basis_kind, station_place_id, region FROM police_operations WHERE id = $1',
      [operationId],
    )
  ).rows[0]!;
  // Leis da Leva 1: as regras da tentativa (tentativas máximas, policiais) na região da operação.
  const { rules, policy } = await rulesAtTime(client, opts, at, op.region);
  const officers = (
    await client.query<{ citizen_id: string }>(
      'SELECT citizen_id FROM police_operation_members WHERE operation_id = $1 AND left_at_virtual IS NULL ORDER BY citizen_id',
      [operationId],
    )
  ).rows.map((r) => r.citizen_id);
  const sightings = await sightingsOf(client, operationId, at);
  const areas = planSearch(rules.capture, sightings, at);
  const station = op.station_place_id ? await placeXyz(client, op.station_place_id) : null;
  const newest = sightings.length ? Math.max(...sightings.map((s) => s.seen_at.getTime())) : null;
  const duration = attemptDurationMin(rules.capture, {
    station,
    areas,
    officers: officers.length,
    newestSightingAgeH: newest === null ? null : (at.getTime() - newest) / HOUR,
  });
  const version = await ensureJusticeRules(client, rules);
  const inputs: CaptureInputs = {
    rules_version: version,
    sighting_ids: sightings.map((s) => s.id),
    areas,
    officers,
    station,
    duration_min: duration,
    target: { crime: await crimeOf(client, op), temper: await temperOf(client, op.target_citizen_id) },
    ...(policy ? { policy: capturePolicy(policy) } : {}),
  };
  const id = stableUuid(`capture_attempt:${operationId}:${attemptNo}`);
  const seed = `capture:${opts.worldSeed ?? 'mvp'}:${operationId}:${attemptNo}`;
  const ins = await client.query(
    `INSERT INTO capture_attempts (id, operation_id, attempt_no, mode, seed, created_at_virtual, resolve_at_virtual, inputs, rules_version, caused_by)
     VALUES ($1, $2, $3, 'abstract', $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
    [id, operationId, attemptNo, seed, at, resolveAtOf(at, duration), JSON.stringify(inputs), version, cause],
  );
  if ((ins.rowCount ?? 0) > 0) {
    await emitJusticeEvent(
      client,
      `attempt_created:${id}`,
      'police.capture_attempt_created',
      { operation_id: operationId, attempt_id: id, attempt_no: attemptNo, mode: 'abstract', duration_min: duration },
      at,
      cause,
    );
  }
  return id;
}

// ---------------------------------------------------------------------------
// Resolução da tentativa abstrata (§5.2, §5.3, §5.4 item 4)
// ---------------------------------------------------------------------------

export type ResolveResult =
  | { status: 'noop'; reason: 'not_due' | 'closed' }
  | { status: 'suspended' }
  | { status: 'cancelled'; detail: 'basis_expired' }
  | { status: 'resolved'; outcome: CaptureOutcome; next_attempt_id: string | null; paused: boolean };

/** O alvo está na cena (materializado ou com tarefa de deslocamento ativa): a abstrata não resolve. */
async function targetOnScene(client: PoolClient, citizenId: string): Promise<boolean> {
  if ((await pgRoutineGuards.materialized(client, [citizenId])).size > 0) return true;
  return (await pgRoutineGuards.withActiveMovementTask(client, [citizenId])).size > 0;
}

/** Instante da última desmaterialização do alvo (hora virtual), se houver. */
async function lastDematerializedAt(client: PoolClient, citizenId: string): Promise<Date | null> {
  const { rows } = await client.query<{ virtual_time: Date | null }>(
    `SELECT virtual_time FROM world_events
      WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 AND payload->>'state' = 'dematerialized'
      ORDER BY ingest_seq DESC LIMIT 1`,
    [citizenId],
  );
  return rows[0]?.virtual_time ?? null;
}

/**
 * Corpo do job `capture_resolve:<attempt_id>`. Trava operação → tentativa → alvo. Grava o
 * resultado uma vez (`WHERE status IN ('pending','suspended')`); job reentregue não faz nada.
 * Com o alvo na cena, a tentativa fica `suspended` (um evento só) até ele sair; então resolve no
 * instante da saída (`effective_resolve_at_virtual`).
 */
export async function resolveAttempt(client: PoolClient, attemptId: string, now: Date, cause: string, opts: JusticeOptions = {}): Promise<ResolveResult> {
  const opId = (await client.query<{ operation_id: string }>('SELECT operation_id FROM capture_attempts WHERE id = $1', [attemptId])).rows[0]?.operation_id;
  if (!opId) throw new Error('justice: tentativa inexistente');
  const op = (
    await client.query<{ id: string; target_citizen_id: string; basis_kind: LegalBasis['kind']; basis_id: string; state: string; station_place_id: string | null }>(
      `SELECT id, target_citizen_id, basis_kind, basis_id, state, station_place_id FROM police_operations WHERE id = $1 FOR UPDATE`,
      [opId],
    )
  ).rows[0]!;
  const a = (
    await client.query<{ status: string; seed: string; attempt_no: number; resolve_at_virtual: Date; inputs: CaptureInputs; mode: string }>(
      `SELECT status, seed, attempt_no, resolve_at_virtual, inputs, mode FROM capture_attempts WHERE id = $1 FOR UPDATE`,
      [attemptId],
    )
  ).rows[0]!;
  if (op.state === 'closed' || (a.status !== 'pending' && a.status !== 'suspended') || a.mode !== 'abstract') return { status: 'noop', reason: 'closed' };
  if (now < a.resolve_at_virtual) return { status: 'noop', reason: 'not_due' };
  // Regras CONGELADAS na criação da tentativa (§5.1/§5.2): uma mudança de env ou de constante depois
  // da criação, ou o replay, não muda o desfecho.
  const rules = await justiceRulesOf(client, a.inputs.rules_version);

  const target = op.target_citizen_id;
  // Ordem global: a base legal antes do cidadão (a prisão grava `served` no mandado). O mandado é
  // conferido de novo aqui (revisão do #85): se caiu (expired, revogado) a tentativa é cancelada e a
  // operação fecha `aborted`, mesmo que o warrant_expire não a tenha visto.
  const warrant =
    op.basis_kind === 'warrant'
      ? (await client.query<{ status: string; expires_at_virtual: Date | null }>('SELECT status, expires_at_virtual FROM warrants WHERE id = $1 FOR UPDATE', [op.basis_id]))
          .rows[0]
      : undefined;
  const citizen = (
    await client.query<{ status: string; logical_position: unknown }>('SELECT status, logical_position FROM citizens WHERE id = $1 FOR UPDATE', [target])
  ).rows[0]!;
  if (citizen.status === 'alive' && (await targetOnScene(client, target))) {
    if (a.status === 'pending') {
      await client.query(`UPDATE capture_attempts SET status = 'suspended' WHERE id = $1 AND status = 'pending'`, [attemptId]);
      await emitJusticeEvent(client, `attempt_suspended:${attemptId}`, 'police.capture_attempt_suspended', { operation_id: op.id, attempt_id: attemptId }, now, cause);
    }
    return { status: 'suspended' };
  }

  let effective = a.resolve_at_virtual;
  if (a.status === 'suspended') {
    const left = (await lastDematerializedAt(client, target)) ?? now;
    effective = new Date(Math.min(now.getTime(), Math.max(a.resolve_at_virtual.getTime(), left.getTime())));
  }
  if (op.basis_kind === 'warrant' && (!warrant || warrant.status !== 'granted' || warrant.expires_at_virtual === null || warrant.expires_at_virtual <= effective)) {
    await client.query(`UPDATE capture_attempts SET status = 'cancelled', resolved_by = $2 WHERE id = $1 AND status IN ('pending', 'suspended')`, [attemptId, cause]);
    await emitJusticeEvent(client, `attempt_cancelled:${attemptId}`, 'police.capture_attempt_cancelled', { operation_id: op.id, attempt_id: attemptId, detail: 'basis_expired' }, now, cause);
    await closeOperation(client, op.id, 'aborted', now, cause);
    return { status: 'cancelled', detail: 'basis_expired' };
  }
  const parsed = logicalPositionSchema.safeParse(citizen.logical_position);
  const coords = parsed.success ? await positionXyzAt(client, parsed.data, effective) : null;
  const truth: CaptureTruth = {
    at: effective.toISOString(),
    alive: citizen.status === 'alive',
    // Preso por outra prisão (custódia retida ou condução em curso). Foragido (escaped) não conta: é o alvo da recaptura.
    in_custody: await isHeld(client, target),
    coords: coords ? { x: coords.x, y: coords.y, z: coords.z } : null,
    covered: areaCovers(a.inputs.areas, coords),
  };
  const r = resolveCapture(rules.capture, a.seed, a.inputs, truth);
  const upd = await client.query(
    `UPDATE capture_attempts SET status = 'resolved', outcome = $2, truth = $3, effective_resolve_at_virtual = $4, resolved_by = $5
      WHERE id = $1 AND status IN ('pending', 'suspended')`,
    [attemptId, r.outcome, JSON.stringify({ ...truth, draws: r.draws, p_find: r.p_find, p_flee: r.p_flee, p_escape: r.p_escape }), effective, cause],
  );
  if ((upd.rowCount ?? 0) === 0) return { status: 'noop', reason: 'closed' };
  await emitJusticeEvent(
    client,
    `attempt_resolved:${attemptId}`,
    'police.capture_attempt_resolved',
    { operation_id: op.id, attempt_id: attemptId, attempt_no: a.attempt_no, mode: 'abstract', outcome: r.outcome },
    effective,
    cause,
  );

  switch (r.outcome) {
    case 'arrested':
      await recordArrest(client, { operation_id: op.id, attempt_id: attemptId, mode: 'abstract', at: effective, now, from: truth.coords, caused_by: cause }, opts);
      return { status: 'resolved', outcome: r.outcome, next_attempt_id: null, paused: false };
    case 'target_dead':
      await closeOperation(client, op.id, 'target_dead', effective, cause);
      return { status: 'resolved', outcome: r.outcome, next_attempt_id: null, paused: false };
    case 'escaped':
    case 'target_lost': {
      if (truth.in_custody) {
        await closeOperation(client, op.id, 'aborted', effective, cause);
        return { status: 'resolved', outcome: r.outcome, next_attempt_id: null, paused: false };
      }
      if (r.outcome === 'escaped' && truth.coords) {
        // A polícia viu o alvo antes de ele fugir: conhecimento novo para a próxima tentativa.
        await addSighting(client, {
          key: `sighting:${op.id}:police:${attemptId}`,
          operation_id: op.id,
          source: 'police',
          coords: truth.coords,
          seen_at: effective,
          confidence: rules.capture.policeSightingConfidence,
          caused_by: cause,
        });
      }
      if (a.attempt_no >= rules.capture.maxAttempts) {
        await client.query(`UPDATE police_operations SET state = 'paused', state_at_virtual = $2 WHERE id = $1 AND state <> 'closed'`, [op.id, effective]);
        await emitJusticeEvent(client, `operation_paused:${op.id}:${a.attempt_no}`, 'police.operation_paused', { operation_id: op.id, attempts: a.attempt_no }, effective, cause);
        return { status: 'resolved', outcome: r.outcome, next_attempt_id: null, paused: true };
      }
      const next = await createAttempt(client, op.id, a.attempt_no + 1, effective, cause, opts);
      return { status: 'resolved', outcome: r.outcome, next_attempt_id: next, paused: false };
    }
  }
}

async function closeOperation(client: PoolClient, operationId: string, outcome: 'arrested' | 'escaped' | 'target_dead' | 'aborted', at: Date, cause: string): Promise<void> {
  const r = await client.query(
    `UPDATE police_operations SET outcome = coalesce(outcome, $2), state = 'closed', state_at_virtual = $3, closed_at_virtual = $3
      WHERE id = $1 AND state <> 'closed'`,
    [operationId, outcome, at],
  );
  if ((r.rowCount ?? 0) > 0) {
    await emitJusticeEvent(client, `operation_closed:${operationId}`, 'police.operation_closed', { operation_id: operationId, outcome }, at, cause);
  }
}

// ---------------------------------------------------------------------------
// Prisão: desfecho único e condução abstrata (§5.2, §6.3)
// ---------------------------------------------------------------------------

export interface ArrestInput {
  operation_id: string;
  attempt_id: string;
  mode: 'abstract' | 'physical';
  /** Instante da prisão (virtual). */
  at: Date;
  /** Agora (virtual): instante em que a posição lógica muda. */
  now: Date;
  /** Onde a prisão aconteceu (posição lógica do alvo no instante); sem ela, a posição atual. */
  from: Vec3 | null;
  caused_by: string;
}

/**
 * Grava a prisão (uma linha em custody_arrests, PK arrest:<operation_id>) e começa a condução
 * abstrata até a delegacia: a posição lógica do preso vira um deslocamento de carro com chegada em
 * `arrival_at_virtual` = prisão + viagem. A mesma prisão relatada de novo (job reentregue,
 * resultado físico atrasado) dá zero linhas e nada mais acontece. Chamador já travou a operação
 * (e a tentativa); aqui trava o mandado e o alvo, nessa ordem.
 */
export async function recordArrest(client: PoolClient, input: ArrestInput, opts: JusticeOptions = {}): Promise<boolean> {
  const op = (
    await client.query<{ target_citizen_id: string; basis_kind: LegalBasis['kind']; basis_id: string; station_place_id: string | null; region: string | null }>(
      'SELECT target_citizen_id, basis_kind, basis_id, station_place_id, region FROM police_operations WHERE id = $1',
      [input.operation_id],
    )
  ).rows[0];
  if (!op) throw new Error('justice: operação inexistente');
  const stationId = op.station_place_id ?? (await stationFor(client, op.region));
  if (!stationId) throw new Error('justice: nenhuma delegacia (police_station) cadastrada');
  const station = await placeXyz(client, stationId);

  const target = op.target_citizen_id;
  const pos = logicalPositionSchema.safeParse(
    (await client.query<{ logical_position: unknown }>('SELECT logical_position FROM citizens WHERE id = $1', [target])).rows[0]?.logical_position,
  );
  const from = input.from ?? (pos.success ? await positionXyzAt(client, pos.data, input.now) : station);
  const travelS = travelSeconds(from, station, 'car', opts.travel ?? DEFAULT_TRAVEL);
  const arrival = new Date(input.at.getTime() + travelS * 1000);
  const key = `arrest:${input.operation_id}`;
  // Sem base legal, sem prisão: o mandado é travado e conferido ANTES do desfecho único.
  if (op.basis_kind === 'warrant') {
    const w = (await client.query<{ status: string }>('SELECT status FROM warrants WHERE id = $1 FOR UPDATE', [op.basis_id])).rows[0];
    // Mandado que caiu (ou já cumprido por esta mesma prisão, reentregue): nenhuma prisão nova.
    if (w?.status !== 'granted') return false;
  }
  const ins = await client.query(
    `INSERT INTO custody_arrests (arrest_key, operation_id, attempt_id, citizen_id, mode, station_place_id, arrested_at_virtual, arrival_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
    [key, input.operation_id, input.attempt_id, target, input.mode, stationId, input.at, arrival, input.caused_by],
  );
  if ((ins.rowCount ?? 0) === 0) return false;

  await client.query(
    `UPDATE police_operations SET outcome = 'arrested', state = 'transporting', state_at_virtual = $2, station_place_id = $3
      WHERE id = $1 AND outcome IS NULL AND state <> 'closed'`,
    [input.operation_id, input.at, stationId],
  );
  if (op.basis_kind === 'warrant') {
    const w = await client.query(`UPDATE warrants SET status = 'served' WHERE id = $1 AND status = 'granted'`, [op.basis_id]);
    // O mandado está travado desde a conferência acima: 0 linhas aqui é bug, e a transação desfaz a prisão.
    if ((w.rowCount ?? 0) === 0) throw new Error('justice: prisão sem mandado concedido');
    await emitJusticeEvent(client, `warrant_served:${op.basis_id}`, 'justice.warrant_served', { warrant_id: op.basis_id, operation_id: input.operation_id }, input.at, input.caused_by);
  }
  await client.query('SELECT 1 FROM citizens WHERE id = $1 FOR UPDATE', [target]);
  if (pos.success) await startTransit(client, target, pos.data, stationId, input.at, arrival, input.now, input.caused_by);
  await writeMemory(client, {
    citizen_id: target,
    kind: 'episodic',
    content: 'Fui preso pela polícia e levado para a delegacia.',
    source: `witnessed:arrest:${input.operation_id}`,
    importance: 9,
    caused_by: input.caused_by,
    virtual_time: input.at.toISOString(),
  });
  if (opts.hooks?.onArrest) await opts.hooks.onArrest(client, { operation_id: input.operation_id, target_citizen_id: target, at: input.at, caused_by: input.caused_by });
  await emitJusticeEvent(
    client,
    `arrested:${input.operation_id}`,
    'police.arrested',
    { operation_id: input.operation_id, attempt_id: input.attempt_id, mode: input.mode },
    input.at,
    input.caused_by,
  );
  return true;
}

/**
 * Leva a posição lógica para um deslocamento de carro até `placeId` (§6.3). Um trajeto em curso é
 * interrompido no ponto de agora; depois parte com a partida em `departAt` e chegada em `eta`.
 */
async function startTransit(
  client: PoolClient,
  citizenId: string,
  current: LogicalPosition,
  placeId: string,
  departAt: Date,
  eta: Date,
  now: Date,
  cause: string,
): Promise<void> {
  if (current.kind === 'at_place' && current.place_id === placeId) return;
  let origin: Exclude<LogicalPosition, { kind: 'in_transit' }>;
  if (current.kind === 'in_transit') {
    if (current.to === placeId && Date.parse(current.eta_virtual) <= eta.getTime()) return;
    const p = await positionXyzAt(client, current, now);
    origin = { kind: 'coords', x: p.x, y: p.y, z: p.z };
    await moveCitizenTx(client, { citizenId, to: origin, causedBy: cause, expectedFrom: current, at: now });
  } else {
    origin = current;
  }
  const fromEndpoint = origin.kind === 'at_place' ? origin.place_id : { x: origin.x, y: origin.y, z: origin.z };
  const departed = new Date(Math.min(departAt.getTime(), eta.getTime() - 1000));
  await moveCitizenTx(client, {
    citizenId,
    to: { kind: 'in_transit', from: fromEndpoint, to: placeId, departed_at_virtual: departed.toISOString(), eta_virtual: eta.toISOString() },
    causedBy: cause,
    expectedFrom: origin,
  });
}

/** Chega ao lugar se o trajeto até ele já terminou (ETA ≤ agora). */
async function arriveIfDue(client: PoolClient, citizenId: string, placeId: string, now: Date, cause: string): Promise<boolean> {
  const row = (await client.query<{ logical_position: unknown }>('SELECT logical_position FROM citizens WHERE id = $1', [citizenId])).rows[0];
  const pos = logicalPositionSchema.safeParse(row?.logical_position);
  if (!pos.success || pos.data.kind !== 'in_transit' || pos.data.to !== placeId) return false;
  const eta = new Date(pos.data.eta_virtual);
  if (eta > now) return false;
  await moveCitizenTx(client, { citizenId, to: { kind: 'at_place', place_id: placeId }, causedBy: cause, expectedFrom: pos.data, at: eta });
  return true;
}

// ---------------------------------------------------------------------------
// Chegada: a custódia começa na delegacia (§6.3)
// ---------------------------------------------------------------------------

export type ArriveResult = { status: 'noop'; reason: 'not_due' | 'done' } | { status: 'opened' | 'recaptured' | 'died'; custody_id: string };

/**
 * Corpo do job `custody_arrive:<arrest_key>`: abre a custódia `booking` na delegacia com
 * `since_virtual = arrival_at_virtual` (ou, na recaptura, reabre a MESMA custódia). A chave da
 * prisão garante uma custódia por prisão. Trava operação → prisão → custódia → cidadão.
 */
export async function arriveCustody(client: PoolClient, arrestKey: string, now: Date, cause: string, opts: JusticeOptions = {}): Promise<ArriveResult> {
  const rules = rulesOf(opts);
  const opId = (await client.query<{ operation_id: string }>('SELECT operation_id FROM custody_arrests WHERE arrest_key = $1', [arrestKey])).rows[0]?.operation_id;
  if (!opId) throw new Error('justice: prisão inexistente');
  const op = (
    await client.query<{ basis_kind: LegalBasis['kind']; basis_id: string; case_id: string | null }>(
      'SELECT basis_kind, basis_id, case_id FROM police_operations WHERE id = $1 FOR UPDATE',
      [opId],
    )
  ).rows[0]!;
  const arrest = (
    await client.query<{ citizen_id: string; station_place_id: string; arrival_at_virtual: Date; custody_id: string | null }>(
      'SELECT citizen_id, station_place_id, arrival_at_virtual, custody_id FROM custody_arrests WHERE arrest_key = $1 FOR UPDATE',
      [arrestKey],
    )
  ).rows[0]!;
  if (arrest.custody_id) return { status: 'noop', reason: 'done' };
  if (now < arrest.arrival_at_virtual) return { status: 'noop', reason: 'not_due' };
  const arrival = arrest.arrival_at_virtual;
  const version = await ensureJusticeRules(client, rules);
  const target = arrest.citizen_id;

  let custodyId: string;
  let result: ArriveResult['status'];
  if (op.basis_kind === 'custody_order') {
    // Recaptura (§6.6): reabre o mesmo registro.
    const c = (await client.query<CustodyRow>(`SELECT ${CUSTODY_COLS} FROM custody WHERE id = $1 FOR UPDATE`, [op.basis_id])).rows[0];
    if (!c || c.status !== 'escaped') throw new Error('justice: custódia da recaptura não está foragida');
    custodyId = c.id;
    result = 'recaptured';
    const citizenAlive = (await client.query<{ status: string }>('SELECT status FROM citizens WHERE id = $1 FOR UPDATE', [target])).rows[0]!.status === 'alive';
    const back = (c.decision_inputs.escaped_from as 'booking' | 'remand' | 'serving' | undefined) ?? 'remand';
    const penaltyDays = back === 'serving' ? rules.custody.escapePenaltyDays : 0;
    const sentenceDays = c.sentence_days !== null ? c.sentence_days + penaltyDays : null;
    await client.query(
      `UPDATE custody SET status = $2, facility_place_id = $3, cell_slot_id = NULL, status_at_virtual = $4, sentence_days = $5,
                          sentence_end_virtual = CASE WHEN $5::int IS NULL THEN NULL ELSE since_virtual + make_interval(days => $5::int) END,
                          decision_inputs = decision_inputs || $6::jsonb, updated_by = $7
        WHERE id = $1`,
      [custodyId, citizenAlive ? 'booking' : 'died', arrest.station_place_id, arrival, back === 'serving' ? sentenceDays : c.sentence_days,
        JSON.stringify({ recaptured_at: arrival.toISOString(), return_to: back, escape_penalty_days: penaltyDays }), cause],
    );
    await emitJusticeEvent(
      client,
      `custody_recaptured:${custodyId}:${opId}`,
      'justice.custody_recaptured',
      { custody_id: custodyId, operation_id: opId, release_reason: 'recaptured', status: citizenAlive ? 'booking' : 'died' },
      arrival,
      cause,
    );
    if (!citizenAlive) result = 'died';
  } else {
    const citizenAlive = (await client.query<{ status: string }>('SELECT status FROM citizens WHERE id = $1 FOR UPDATE', [target])).rows[0]!.status === 'alive';
    custodyId = stableUuid(`custody:${arrestKey}`);
    await client.query(
      `INSERT INTO custody (id, citizen_id, legal_case_id, basis_kind, basis_id, operation_id, status, facility_place_id, since_virtual,
                            status_at_virtual, rules_version, caused_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $11, $11)`,
      [custodyId, target, op.case_id, op.basis_kind, op.basis_id, opId, citizenAlive ? 'booking' : 'died', arrest.station_place_id, arrival, version, cause],
    );
    result = citizenAlive ? 'opened' : 'died';
    await emitJusticeEvent(
      client,
      `custody_opened:${custodyId}`,
      'justice.custody_opened',
      { custody_id: custodyId, operation_id: opId, status: citizenAlive ? 'booking' : 'died' },
      arrival,
      cause,
    );
  }
  await client.query('UPDATE custody_arrests SET custody_id = $2 WHERE arrest_key = $1 AND custody_id IS NULL', [arrestKey, custodyId]);
  if (result !== 'died') {
    await arriveIfDue(client, target, arrest.station_place_id, now, cause);
    // Trava de rebaixamento só informativa (§6.2): a garantia é a custódia.
    await client.query(`UPDATE citizens SET demotion_locked_reason = $2 WHERE id = $1 AND demotion_locked_reason IS NULL`, [target, `custody:${custodyId}`]);
  }
  await closeOperation(client, opId, 'arrested', arrival, cause);
  return { status: result, custody_id: custodyId };
}

// ---------------------------------------------------------------------------
// Posição do preso: sempre no lugar da custódia (§6.3, §6.4)
// ---------------------------------------------------------------------------

/**
 * Corpo do job `custody_settle`: leva a posição lógica do preso ao lugar da custódia (delegacia ou
 * penitenciária), com deslocamento abstrato de carro, e conclui a chegada no ETA. Trava a
 * custódia e depois o cidadão.
 */
export async function settleCustody(client: PoolClient, custodyId: string, now: Date, cause: string, opts: JusticeOptions = {}): Promise<'noop' | 'departed' | 'arrived'> {
  const c = (await client.query<CustodyRow>(`SELECT ${CUSTODY_COLS} FROM custody WHERE id = $1 FOR UPDATE`, [custodyId])).rows[0];
  if (!c || !(HELD_CUSTODY_STATUSES as readonly string[]).includes(c.status)) return 'noop';
  const row = (
    await client.query<{ status: string; logical_position: unknown }>('SELECT status, logical_position FROM citizens WHERE id = $1 FOR UPDATE', [c.citizen_id])
  ).rows[0]!;
  if (row.status !== 'alive') return 'noop';
  const pos = logicalPositionSchema.safeParse(row.logical_position);
  if (!pos.success) return 'noop';
  const p = pos.data;
  if (p.kind === 'at_place' && p.place_id === c.facility_place_id) return 'noop';
  if (p.kind === 'in_transit' && p.to === c.facility_place_id) {
    return (await arriveIfDue(client, c.citizen_id, c.facility_place_id, now, cause)) ? 'arrived' : 'noop';
  }
  const from = await positionXyzAt(client, p, now);
  const dest = await placeXyz(client, c.facility_place_id);
  const eta = new Date(now.getTime() + travelSeconds(from, dest, 'car', opts.travel ?? DEFAULT_TRAVEL) * 1000);
  await startTransit(client, c.citizen_id, p, c.facility_place_id, now, eta, now, cause);
  return 'departed';
}

// ---------------------------------------------------------------------------
// Custódia provisória (§3.8): remand com cela livre, ou soltura até o julgamento
// ---------------------------------------------------------------------------

async function priorsServed(client: PoolClient, target: string, caseId: string | null): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM warrants WHERE target_citizen_id = $1 AND status = 'served' AND case_id IS DISTINCT FROM $2`,
    [target, caseId],
  );
  return rows[0]!.n;
}

/** Cela livre determinística da penitenciária: a de menor `label` entre as livres (§6.3). */
async function freeCell(client: PoolClient): Promise<{ id: string; place_id: string } | undefined> {
  const prison = (await client.query<{ id: string }>(`SELECT id FROM places WHERE kind = 'prison' ORDER BY code LIMIT 1`)).rows[0];
  if (!prison) return undefined;
  const { rows } = await client.query<{ id: string; label: string; place_id: string }>(
    `SELECT s.id, s.label, s.place_id FROM custody_slots s
      WHERE s.place_id = $1 AND s.kind = 'cell'
        AND NOT EXISTS (SELECT 1 FROM custody k WHERE k.cell_slot_id = s.id AND k.status IN ('booking', 'remand', 'serving'))`,
    [prison.id],
  );
  return pickFreeCell(rows);
}

export type ReviewResult =
  | { status: 'noop'; reason: 'not_due' | 'not_booking' }
  | { status: 'remand'; cell_slot_id: string; return_to: 'remand' | 'serving' }
  | { status: 'no_cell' }
  | { status: 'released' };

/**
 * Corpo do job `custody_review:<id>`: depois da triagem (LW_CUSTODY_BOOKING_HOURS), o juiz decide
 * por regra: `remand` (vai para uma cela livre da penitenciária) ou soltura até o julgamento.
 * Sem cela livre, fica em `booking` com o alerta `custody.no_cell_available` (uma vez). Na
 * recaptura, volta ao status de antes da fuga.
 */
export async function reviewCustody(client: PoolClient, custodyId: string, now: Date, cause: string, opts: JusticeOptions = {}): Promise<ReviewResult> {
  // Leis da Leva 1: prazo da triagem (L1-03) e rigor da preventiva (L1-02) vigentes agora.
  const { rules } = await rulesAtTime(client, opts, now);
  const c = (await client.query<CustodyRow>(`SELECT ${CUSTODY_COLS} FROM custody WHERE id = $1 FOR UPDATE`, [custodyId])).rows[0];
  if (!c) throw new Error('justice: custódia inexistente');
  if (c.status !== 'booking') return { status: 'noop', reason: 'not_booking' };
  if (now.getTime() < c.status_at_virtual.getTime() + rules.custody.bookingHours * HOUR) return { status: 'noop', reason: 'not_due' };
  const returnTo = c.decision_inputs.return_to as 'remand' | 'serving' | undefined;
  const crime: Crime = c.legal_case_id
    ? (await client.query<{ crime: Crime }>('SELECT crime FROM legal_cases WHERE id = $1', [c.legal_case_id])).rows[0]!.crime
    : 'escape';
  const decision = decideRemand(rules.custody, { crime, basisKind: c.basis_kind, priorsServed: await priorsServed(client, c.citizen_id, c.legal_case_id) });
  const version = await ensureJusticeRules(client, rules);
  if (!decision.remand && returnTo === undefined) {
    await client.query(`UPDATE custody SET decision_inputs = decision_inputs || $2::jsonb, rules_version = $3, updated_by = $4 WHERE id = $1`, [
      custodyId,
      JSON.stringify({ remand: decision.inputs, remand_decision: 'released_pending_trial' }),
      version,
      cause,
    ]);
    await releaseCustody(client, custodyId, 'released_pending_trial', now, cause, opts, { locked: true });
    return { status: 'released' };
  }
  const cell = await freeCell(client);
  if (!cell) {
    await alertOnce(client, 'custody.no_cell_available', `custody:${custodyId}`, { custody_id: custodyId });
    return { status: 'no_cell' };
  }
  const status = returnTo ?? 'remand';
  if (status === 'serving' && (c.sentence_days === null || c.sentence_end_virtual === null)) throw new Error('justice: custódia sem pena não volta a serving');
  await client.query(
    `UPDATE custody SET status = $2, facility_place_id = $3, cell_slot_id = $4, status_at_virtual = $5,
                        decision_inputs = (decision_inputs - 'return_to') || $6::jsonb, rules_version = $7, updated_by = $8
      WHERE id = $1`,
    [custodyId, status, cell.place_id, cell.id, now, JSON.stringify({ remand: decision.inputs, remand_decision: 'remand' }), version, cause],
  );
  await emitJusticeEvent(client, `custody_remanded:${custodyId}:${now.getTime()}`, 'justice.custody_remanded', { custody_id: custodyId, status }, now, cause);
  await settleCustody(client, custodyId, now, cause, opts);
  return { status: 'remand', cell_slot_id: cell.id, return_to: status };
}

// ---------------------------------------------------------------------------
// Sentença (§3.8) e soltura (§6.6)
// ---------------------------------------------------------------------------

export type SentenceResult = { status: 'serving'; sentence_days: number; sentence_end_virtual: Date } | { status: 'released' } | { status: 'noop' };

/**
 * Aplica a sentença à custódia (o julgamento automático é pendência; este é o corpo que ele
 * chama). Condenação: `serving` com a pena por regra, contada do início da custódia (o tempo já
 * preso é descontado). Absolvição: soltura. Precisa de cela: sem cela livre, a custódia continua
 * como está e grava o alerta.
 */
export async function sentenceCustody(
  client: PoolClient,
  input: { custody_id: string; convicted: boolean; at: Date; caused_by: string },
  opts: JusticeOptions = {},
): Promise<SentenceResult> {
  // Leis da Leva 1: escala das penas (L1-01) vigente na sentença; a versão gravada guarda a faixa.
  const { rules } = await rulesAtTime(client, opts, input.at);
  const c = (await client.query<CustodyRow>(`SELECT ${CUSTODY_COLS} FROM custody WHERE id = $1 FOR UPDATE`, [input.custody_id])).rows[0];
  if (!c) throw new Error('justice: custódia inexistente');
  if (!(HELD_CUSTODY_STATUSES as readonly string[]).includes(c.status) || c.status === 'serving') return { status: 'noop' };
  if (!input.convicted) {
    await releaseCustody(client, c.id, 'acquitted', input.at, input.caused_by, opts, { locked: true });
    return { status: 'released' };
  }
  const crime: Crime = c.legal_case_id
    ? (await client.query<{ crime: Crime }>('SELECT crime FROM legal_cases WHERE id = $1', [c.legal_case_id])).rows[0]!.crime
    : 'escape';
  const score =
    c.basis_kind === 'warrant'
      ? Number((await client.query<{ s: string | null }>(`SELECT decision_inputs->>'score' AS s FROM warrants WHERE id = $1`, [c.basis_id])).rows[0]?.s ?? 0)
      : rules.warrantThreshold[crime];
  const priors = await priorsServed(client, c.citizen_id, c.legal_case_id);
  const days = sentenceDaysFor(rules, { crime, score, priorsServed: priors });
  const end = sentenceEnd(c.since_virtual, days);
  let cellId = c.cell_slot_id;
  let facility = c.facility_place_id;
  if (!cellId) {
    const cell = await freeCell(client);
    if (!cell) {
      await alertOnce(client, 'custody.no_cell_available', `custody:${c.id}`, { custody_id: c.id });
      return { status: 'noop' };
    }
    cellId = cell.id;
    facility = cell.place_id;
  }
  const version = await ensureJusticeRules(client, rules);
  await client.query(
    `UPDATE custody SET status = 'serving', sentence_days = $2, sentence_end_virtual = $3, cell_slot_id = $4, facility_place_id = $5,
                        status_at_virtual = $6, decision_inputs = decision_inputs || $7::jsonb, rules_version = $8, updated_by = $9
      WHERE id = $1`,
    [c.id, days, end, cellId, facility, input.at, JSON.stringify({ sentence: { crime, score, priors_served: priors, sentence_days: days } }), version, input.caused_by],
  );
  await emitJusticeEvent(client, `custody_sentenced:${c.id}`, 'justice.custody_sentenced', { custody_id: c.id, sentence_days: days }, input.at, input.caused_by);
  if (opts.hooks?.onSentence) {
    await opts.hooks.onSentence(client, { custody_id: c.id, citizen_id: c.citizen_id, legal_case_id: c.legal_case_id, at: input.at, caused_by: input.caused_by });
  }
  await settleCustody(client, c.id, input.at, input.caused_by, opts);
  return { status: 'serving', sentence_days: days, sentence_end_virtual: end };
}

export type ReleaseReason = 'sentence_served' | 'acquitted' | 'released_pending_trial';

/**
 * Soltura (§6.6), corpo do job `custody_release:<id>`: grava `released` uma vez (evento com chave
 * pela custódia), tira a trava `custody:` se ela ainda estiver lá (outra trava fica), e a posição
 * lógica sai do lugar a caminho de casa. O preso ganha memória com fonte.
 */
export async function releaseCustody(
  client: PoolClient,
  custodyId: string,
  reason: ReleaseReason,
  now: Date,
  cause: string,
  opts: JusticeOptions = {},
  internal: { locked?: boolean } = {},
): Promise<boolean> {
  const c = (await client.query<CustodyRow>(`SELECT ${CUSTODY_COLS} FROM custody WHERE id = $1 ${internal.locked ? '' : 'FOR UPDATE'}`, [custodyId])).rows[0];
  if (!c) throw new Error('justice: custódia inexistente');
  if (!(HELD_CUSTODY_STATUSES as readonly string[]).includes(c.status)) return false;
  if (reason === 'sentence_served' && (c.status !== 'serving' || c.sentence_end_virtual === null || c.sentence_end_virtual > now)) return false;
  const at = reason === 'sentence_served' ? c.sentence_end_virtual! : now;
  await client.query(
    `UPDATE custody SET status = 'released', released_at_virtual = $2, release_reason = $3, status_at_virtual = $2, updated_by = $4 WHERE id = $1`,
    [custodyId, at, reason, cause],
  );
  await emitJusticeEvent(client, `custody_released:${custodyId}`, 'justice.custody_released', { custody_id: custodyId, release_reason: reason }, at, cause);
  const citizen = (
    await client.query<{ status: string; logical_position: unknown }>('SELECT status, logical_position FROM citizens WHERE id = $1 FOR UPDATE', [c.citizen_id])
  ).rows[0]!;
  await client.query(`UPDATE citizens SET demotion_locked_reason = NULL WHERE id = $1 AND demotion_locked_reason = $2`, [c.citizen_id, `custody:${custodyId}`]);
  if (citizen.status !== 'alive') return true;
  await writeMemory(client, {
    citizen_id: c.citizen_id,
    kind: 'episodic',
    content: reason === 'acquitted' ? 'Fui absolvido e saí da prisão.' : reason === 'sentence_served' ? 'Cumpri minha pena e fui solto.' : 'Fui solto para responder ao processo em liberdade.',
    source: `witnessed:custody:${custodyId}`,
    importance: 8,
    caused_by: `custody_released:${custodyId}`,
    virtual_time: at.toISOString(),
  });
  const pos = logicalPositionSchema.safeParse(citizen.logical_position);
  const home = await homePlace(client, c.citizen_id);
  if (pos.success && home && !(pos.data.kind === 'at_place' && pos.data.place_id === home)) {
    // Sai pelo portão (o lugar) e vai abstrato para casa; a rotina conclui a chegada no ETA.
    const from = await positionXyzAt(client, pos.data, now);
    const dest = await placeXyz(client, home);
    const eta = new Date(now.getTime() + travelSeconds(from, dest, 'car', opts.travel ?? DEFAULT_TRAVEL) * 1000);
    await startTransit(client, c.citizen_id, pos.data, home, now, eta, now, cause);
  }
  return true;
}

async function homePlace(client: PoolClient, citizenId: string): Promise<string | null> {
  const { rows } = await client.query<{ place_id: string | null }>(
    `SELECT h.place_id FROM household_members m JOIN households h ON h.id = m.household_id
      WHERE m.citizen_id = $1 AND m.left_at IS NULL AND h.place_id IS NOT NULL LIMIT 1`,
    [citizenId],
  );
  return rows[0]?.place_id ?? null;
}

// ---------------------------------------------------------------------------
// Fuga (§6.6): sorteio diário com semente, só sem jogador no raio
// ---------------------------------------------------------------------------

export type EscapeResult = { status: 'noop' } | { status: 'postponed' } | { status: 'stayed'; draw: number } | { status: 'escaped'; operation_id: string };

/** Janela (min VIRTUAIS) em que a última posição gravada de um jogador ainda conta como presença. */
const PLAYER_NEAR_WINDOW_MIN = 30;

/**
 * Algum jogador com posição gravada a até `radius` do lugar, nos últimos 30 min VIRTUAIS até `at`
 * (índice world_events_player_position_vt_idx). O relógio de parede não entra: o replay vê o mesmo.
 */
async function playerNear(client: PoolClient, placeId: string, radiusM: number, at: Date): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM places pl
      WHERE pl.id = $1 AND EXISTS (
        SELECT 1 FROM (SELECT DISTINCT ON (payload->>'citizenid') (payload->'coords'->>'x')::float8 AS x, (payload->'coords'->>'y')::float8 AS y
                         FROM world_events
                        WHERE type = 'player.position'
                          AND virtual_time > $3::timestamptz - make_interval(mins => $4) AND virtual_time <= $3::timestamptz
                        ORDER BY payload->>'citizenid', virtual_time DESC, ingest_seq DESC) p
         WHERE sqrt((p.x - pl.x) ^ 2 + (p.y - pl.y) ^ 2) <= $2)`,
    [placeId, radiusM, at, PLAYER_NEAR_WINDOW_MIN],
  );
  return rows.length > 0;
}

/**
 * Corpo do job `custody_escape:<custody_id>:<dia>`. Com um jogador no raio da penitenciária, o
 * sorteio do dia é adiado (nada some na frente do jogador). Fuga: a custódia vira `escaped`, um
 * guarda (policial) percebe a ocorrência `escape`, e abre-se a operação de recaptura com base
 * `custody_order`, sem mandado novo. O fugitivo vai para casa (esconderijo por regra), e isso é
 * verdade do mundo, não conhecimento da polícia.
 */
export async function drawCustodyEscape(client: PoolClient, custodyId: string, day: string, now: Date, cause: string, opts: JusticeOptions = {}): Promise<EscapeResult> {
  const c = (
    await client.query<CustodyRow & { rules_version: number }>(`SELECT ${CUSTODY_COLS}, rules_version FROM custody WHERE id = $1 FOR UPDATE`, [custodyId])
  ).rows[0];
  if (!c || (c.status !== 'remand' && c.status !== 'serving')) return { status: 'noop' };
  // Regras congeladas na custódia (§5.1/§6.6), não as de agora.
  const rules = await justiceRulesOf(client, c.rules_version);
  // O sorteio do dia fica gravado (evento com chave do dia), com o desfecho e a versão das regras:
  // adiado (jogador no raio), ficou ou fugiu. O replay lê o que aconteceu: o dia já sorteado devolve
  // o desfecho gravado, sem sortear de novo (o adiado espera o sorteio do dia seguinte).
  const recorded = (
    await client.query<{ payload: { result: 'postponed' | 'stayed' | 'escaped'; draw?: number } }>(
      `SELECT payload FROM world_events WHERE id = $1 AND type = 'justice.custody_escape_draw'`,
      [stableUuid(`justice:custody_escape_draw:${custodyId}:${day}`)],
    )
  ).rows[0]?.payload;
  if (recorded?.result === 'postponed') return { status: 'postponed' };
  if (recorded?.result === 'stayed') return { status: 'stayed', draw: recorded.draw ?? 0 };
  if (recorded?.result === 'escaped') return { status: 'noop' }; // já fugiu neste dia (e foi recapturado)
  const drawn =(result: 'postponed' | 'stayed' | 'escaped', extra: Record<string, unknown>) =>
    emitJusticeEvent(
      client,
      `custody_escape_draw:${custodyId}:${day}`,
      'justice.custody_escape_draw',
      { custody_id: custodyId, day, result, rules_version: c.rules_version, ...extra },
      now,
      cause,
    );
  if (await playerNear(client, c.facility_place_id, rules.custody.triggerRadiusM, now)) {
    await drawn('postponed', {});
    return { status: 'postponed' };
  }
  const temper = await temperOf(client, c.citizen_id);
  const d = drawEscape(rules.custody, `custody_escape:${opts.worldSeed ?? 'mvp'}:${custodyId}:${day}`, temper);
  const drawInfo = { draw: Math.round(d.draw * 1e6) / 1e6, p: d.p };
  if (!d.escaped) {
    await drawn('stayed', drawInfo);
    return { status: 'stayed', draw: d.draw };
  }
  await drawn('escaped', drawInfo);

  const facility = await placeXyz(client, c.facility_place_id);
  await client.query(
    `UPDATE custody SET status = 'escaped', status_at_virtual = $2, decision_inputs = decision_inputs || $3::jsonb, updated_by = $4 WHERE id = $1`,
    [custodyId, now, JSON.stringify({ escaped_from: c.status, escape_draw: { day, ...drawInfo, rules_version: c.rules_version } }), cause],
  );
  await emitJusticeEvent(client, `custody_escaped:${custodyId}:${day}`, 'justice.custody_escaped', { custody_id: custodyId }, now, cause);
  const inc = await recordIncident(client, {
    key: `escape:${custodyId}:${day}`,
    crime: 'escape',
    perpetrator_citizen_id: c.citizen_id,
    place_id: c.facility_place_id,
    coords: facility,
    at: now,
    caused_by: cause,
  });
  const guard = (await availableOfficers(client, c.citizen_id, undefined, 1))[0];
  if (guard) {
    await recordPerception(
      client,
      { key: `escape:${custodyId}:${day}:guard`, incident_id: inc.id, observer_citizen_id: guard, channel: 'witnessed', identified_citizen_id: c.citizen_id, confidence: 90, at: now, caused_by: cause },
      rules,
    );
  }
  const op = await openOperation(client, { basis: { kind: 'custody_order', id: custodyId }, target_citizen_id: c.citizen_id, at: now, caused_by: cause }, opts);
  // O preso é individualizado (fora do rebaixamento) e a custódia acabou de virar `escaped`.
  if (op.operation_id === null) throw new Error(`justice: recaptura recusada (${op.refused})`);
  // Esconderijo por regra: a casa do domicílio; sem casa, fica onde está (lugar da custódia).
  const citizen = (await client.query<{ logical_position: unknown }>('SELECT logical_position FROM citizens WHERE id = $1 FOR UPDATE', [c.citizen_id])).rows[0];
  const pos = logicalPositionSchema.safeParse(citizen?.logical_position);
  const home = await homePlace(client, c.citizen_id);
  if (pos.success && home) {
    const from = await positionXyzAt(client, pos.data, now);
    const eta = new Date(now.getTime() + travelSeconds(from, await placeXyz(client, home), 'car', opts.travel ?? DEFAULT_TRAVEL) * 1000);
    await startTransit(client, c.citizen_id, pos.data, home, now, eta, now, cause);
  }
  return { status: 'escaped', operation_id: op.operation_id };
}

// ---------------------------------------------------------------------------
// Mandado vencido (pendência da etapa 1)
// ---------------------------------------------------------------------------

/**
 * Corpo do job `warrant_expire:<id>`: grava `expired` no mandado concedido vencido. Se ele era a
 * base de uma operação ainda sem prisão, a tentativa viva é `cancelled` e a operação fecha
 * `aborted` (a base caiu, §5.1). Trava operação → tentativa → mandado.
 */
export async function expireWarrant(client: PoolClient, warrantId: string, now: Date, cause: string): Promise<boolean> {
  const op = (
    await client.query<{ id: string }>(
      `SELECT id FROM police_operations WHERE basis_kind = 'warrant' AND basis_id = $1 AND state <> 'closed' AND outcome IS NULL ORDER BY id FOR UPDATE`,
      [warrantId],
    )
  ).rows[0];
  const live = op
    ? (await client.query<{ id: string }>(`SELECT id FROM capture_attempts WHERE operation_id = $1 AND status IN ('pending', 'suspended', 'leaving') FOR UPDATE`, [op.id])).rows[0]
    : undefined;
  const w = (await client.query<{ status: string; expires_at_virtual: Date | null }>('SELECT status, expires_at_virtual FROM warrants WHERE id = $1 FOR UPDATE', [warrantId])).rows[0];
  if (!w || w.status !== 'granted' || w.expires_at_virtual === null || w.expires_at_virtual > now) return false;
  await client.query(`UPDATE warrants SET status = 'expired' WHERE id = $1 AND status = 'granted'`, [warrantId]);
  await emitJusticeEvent(client, `warrant_expired:${warrantId}`, 'justice.warrant_expired', { warrant_id: warrantId }, w.expires_at_virtual, cause);
  if (op) {
    if (live) {
      await client.query(`UPDATE capture_attempts SET status = 'cancelled', resolved_by = $2 WHERE id = $1`, [live.id, cause]);
      await emitJusticeEvent(client, `attempt_cancelled:${live.id}`, 'police.capture_attempt_cancelled', { operation_id: op.id, attempt_id: live.id, detail: 'basis_expired' }, now, cause);
    }
    await closeOperation(client, op.id, 'aborted', now, cause);
  }
  return true;
}


// ---------------------------------------------------------------------------
// Ordem de prisão com abertura da operação (§3.6)
// ---------------------------------------------------------------------------

export interface ArrestOrderResult {
  decision: ArrestOrderDecision;
  /** Operação aberta (ou a viva do alvo) quando a base foi aceita; null na recusa. */
  operation_id: string | null;
}

/**
 * ARREST_ORDER completo: avalia a base legal (R17, `evaluateArrestOrder`) e, com base aceita, abre
 * `police_operations` na MESMA transação (§3.6). A reentrega da mesma chave devolve a decisão
 * gravada e a mesma operação (chave da operação pela causa), sem abrir outra.
 */
export async function orderArrest(
  client: PoolClient,
  input: { key: string; target_citizen_id: string; requester_citizen_id?: string; at: Date; caused_by: string },
  opts: JusticeOptions = {},
): Promise<ArrestOrderResult> {
  const decision = await evaluateArrestOrder(client, input);
  if (decision.outcome !== 'accept') return { decision, operation_id: null };
  const op = await openOperation(
    client,
    {
      basis: decision.basis,
      target_citizen_id: input.target_citizen_id,
      ...(input.requester_citizen_id ? { requester_citizen_id: input.requester_citizen_id } : {}),
      at: input.at,
      caused_by: `arrest_order:${input.key}`,
    },
    opts,
  );
  return { decision, operation_id: op.operation_id };
}
