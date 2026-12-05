// Serviços da justiça, etapa 1 do ADR 0009 (§3.2–§3.6). Cada função roda na transação do
// chamador (PoolClient), é idempotente pela chave da linha e grava o evento interno com
// `caused_by` na mesma transação. A hora é sempre VIRTUAL (`at`), passada pelo chamador.
//
// Privacidade (§8): os eventos levam só ids, estados e códigos; nenhum nome, citizenid,
// coordenada ou texto. A ocorrência (`incidents`) é a verdade do motor: nenhuma regra policial
// lê a autoria; o caso, o mandado e o flagrante só usam o que as percepções identificaram.
import { z } from 'zod';
import type { PoolClient } from '../../db.js';
import { writeMemory } from '../memory/repository.js';
import { stableUuid } from '../population/random.js';
import { publicRoleOf } from '../relations/SocialActRules.js';
import {
  CHANNELS,
  checkLegalBasis,
  CRIMES,
  DEFAULT_JUSTICE_RULES,
  evidenceWeight,
  flagranteWindowEnd,
  judgeWarrant,
  justiceRulesHash,
  playerWasPresent,
  warrantExpiry,
  warrantScore,
  type ArrestOrderDecision,
  type Crime,
  type EvidenceInput,
  type Institution,
  type JusticeRules,
  type LegalBasis,
  type JusticeRulesAt,
  type PerceptionChannel,
  type Vec3,
} from './rules.js';

const causedBy = z.string().regex(/^[a-z][a-z0-9_]*:\S/).max(200);
const key = z.string().min(3).max(300);
const coords = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() });

const MINUTE = 60_000;

/** Grava a versão das regras (uma linha por hash) e devolve o número dela. */
export async function ensureJusticeRules(client: PoolClient, rules: JusticeRules = DEFAULT_JUSTICE_RULES): Promise<number> {
  const hash = justiceRulesHash(rules);
  const find = async () =>
    (await client.query<{ version: number }>('SELECT version FROM justice_rules WHERE config_hash = $1', [hash])).rows[0]?.version;
  const found = await find();
  if (found !== undefined) return found;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('justice_rules'))`);
  const again = await find();
  if (again !== undefined) return again;
  const { rows } = await client.query<{ version: number }>(
    `INSERT INTO justice_rules (version, config_hash, config)
     SELECT coalesce(max(version), 0) + 1, $1, $2 FROM justice_rules RETURNING version`,
    [hash, JSON.stringify(rules)],
  );
  return rows[0]!.version;
}

/** Regras de uma versão gravada (replay). */
export async function justiceRulesOf(client: PoolClient, version: number): Promise<JusticeRules> {
  const { rows } = await client.query<{ config: JusticeRules }>('SELECT config FROM justice_rules WHERE version = $1', [version]);
  if (!rows[0]) throw new Error(`justice_rules sem a versão ${version}`);
  return rows[0].config;
}

/** Evento interno idempotente (id estável pela chave). Payload só com ids e códigos. */
export async function emitJusticeEvent(
  client: PoolClient,
  eventKey: string,
  type: string,
  payload: Record<string, unknown>,
  at: Date,
  cause: string,
): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by)
     VALUES ($1, $2, $3, now(), $4, $5) ON CONFLICT (id) DO NOTHING`,
    [stableUuid(`justice:${eventKey}`), type, JSON.stringify(payload), at, cause],
  );
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Ocorrência
// ---------------------------------------------------------------------------

const incidentSchema = z
  .object({
    key,
    crime: z.enum(CRIMES),
    perpetrator_citizen_id: z.uuid(),
    victim_citizen_id: z.uuid().optional(),
    place_id: z.uuid().optional(),
    coords,
    at: z.date(),
    caused_by: causedBy,
    /** Detalhes da ocorrência (0059): `serious`, `legitimate_defense`, cena de origem (ADR 0013 §5.1). */
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type IncidentInput = z.input<typeof incidentSchema>;

/** Registra o fato (verdade do motor). Reentregar a mesma chave devolve a mesma linha. */
export async function recordIncident(client: PoolClient, input: IncidentInput): Promise<{ id: string; created: boolean }> {
  const i = incidentSchema.parse(input);
  const ins = await client.query<{ id: string }>(
    `INSERT INTO incidents (idempotency_key, crime, perpetrator_citizen_id, victim_citizen_id, place_id, x, y, z,
                            occurred_at_virtual, caused_by, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [
      i.key,
      i.crime,
      i.perpetrator_citizen_id,
      i.victim_citizen_id ?? null,
      i.place_id ?? null,
      i.coords.x,
      i.coords.y,
      i.coords.z,
      i.at,
      i.caused_by,
      JSON.stringify(i.details ?? {}),
    ],
  );
  if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
  const { rows } = await client.query<{ id: string }>('SELECT id FROM incidents WHERE idempotency_key = $1', [i.key]);
  return { id: rows[0]!.id, created: false };
}

// ---------------------------------------------------------------------------
// Percepção (com memória com fonte no observador NPC)
// ---------------------------------------------------------------------------

const perceptionSchema = z
  .object({
    key,
    incident_id: z.uuid(),
    observer_citizen_id: z.uuid(),
    channel: z.enum(CHANNELS),
    identified_citizen_id: z.uuid().optional(),
    confidence: z.number().int().min(0).max(100),
    source_citizen_id: z.uuid().optional(),
    /**
     * Fonte institucional (0059, lista fechada): a notícia do hospital (ADR 0013 §5.2) é `informant`
     * com a instituição como fonte, nunca um cidadão. Só no canal `informant`, e nunca com
     * `source_citizen_id` junto.
     */
    source_institution: z.enum(['hospital']).optional(),
    at: z.date(),
    caused_by: causedBy,
  })
  .strict()
  .refine((p) => p.source_institution === undefined || (p.channel === 'informant' && p.source_citizen_id === undefined), {
    message: 'source_institution só no canal informant e sem source_citizen_id',
  });
export type PerceptionInput = z.input<typeof perceptionSchema>;

const CRIME_PT: Record<Crime, string> = {
  theft: 'um furto',
  robbery: 'um assalto',
  assault: 'uma agressão',
  kidnapping: 'um sequestro',
  attempted_homicide: 'uma tentativa de homicídio',
  homicide: 'um homicídio',
  corruption: 'um caso de corrupção',
  abuse_of_power: 'um abuso de poder',
  escape: 'uma fuga da cadeia',
};

function memoryOf(p: z.output<typeof perceptionSchema>, crime: Crime): { content: string; source: string } {
  const what = CRIME_PT[crime];
  const who = p.identified_citizen_id ? ' Reconheci quem foi.' : '';
  switch (p.channel) {
    case 'witnessed':
      return { content: `Eu vi ${what} acontecer.${who}`, source: `witnessed:incident:${p.incident_id}` };
    case 'camera':
      return { content: `Vi numa gravação ${what}.${who}`, source: `witnessed:camera:${p.incident_id}` };
    case 'informant':
      return p.source_institution
        ? { content: `O ${p.source_institution} comunicou ${what}.${who}`, source: `told_by:institution:${p.source_institution}` }
        : { content: `Me contaram de ${what}.${who}`, source: `told_by:citizen:${p.source_citizen_id}` };
    case 'told':
      return p.source_citizen_id
        ? { content: `Me contaram de ${what}.${who}`, source: `told_by:citizen:${p.source_citizen_id}` }
        : { content: `Ouvi falar de ${what}.${who}`, source: `rumor:incident:${p.incident_id}` };
  }
}

interface CitizenRow {
  kind: 'npc' | 'player';
  status: 'alive' | 'dead' | 'missing' | 'emigrated';
  qbox_citizenid: string | null;
}

async function citizenOf(client: PoolClient, id: string): Promise<CitizenRow> {
  const { rows } = await client.query<CitizenRow>('SELECT kind, status, qbox_citizenid FROM citizens WHERE id = $1', [id]);
  if (!rows[0]) throw new Error('justice: cidadão inexistente');
  return rows[0];
}

/** O cidadão tem ocupação policial vigente (lista fechada de títulos do #68). */
async function isPolice(client: PoolClient, citizenId: string): Promise<boolean> {
  const { rows } = await client.query<{ title: string }>('SELECT title FROM occupations WHERE citizen_id = $1 AND valid_to IS NULL', [citizenId]);
  return publicRoleOf(rows.map((r) => r.title)) === 'police';
}

export interface PerceptionResult {
  id: string;
  created: boolean;
  /** Preenchido quando o observador é policial: a percepção chega à polícia na hora. */
  report?: ReportResult;
}

/**
 * Registra que alguém percebeu a ocorrência. A percepção nasce por regra (evento da ponte com
 * linha de visão, sorteio com semente na abstrata), nunca por IA. Observador NPC ganha memória
 * com fonte. Observador policial leva a notícia à polícia na mesma transação (§3.5: a base vale
 * direto). Reentregar a mesma chave não duplica nada.
 */
export async function recordPerception(
  client: PoolClient,
  input: PerceptionInput,
  rules: JusticeRules = DEFAULT_JUSTICE_RULES,
): Promise<PerceptionResult> {
  const p = perceptionSchema.parse(input);
  const existing = await client.query<{ id: string }>('SELECT id FROM perceptions WHERE idempotency_key = $1', [p.key]);
  if (existing.rows[0]) return { id: existing.rows[0].id, created: false };

  const inc = await client.query<{ crime: Crime; occurred_at_virtual: Date }>('SELECT crime, occurred_at_virtual FROM incidents WHERE id = $1', [
    p.incident_id,
  ]);
  if (!inc.rows[0]) throw new Error('justice: ocorrência inexistente');
  if (p.at < inc.rows[0].occurred_at_virtual) throw new Error('justice: percepção antes da ocorrência');
  const observer = await citizenOf(client, p.observer_citizen_id);
  if (observer.status !== 'alive') throw new Error('justice: observador não está vivo');
  const version = await ensureJusticeRules(client, rules);

  const id = stableUuid(`perception:${p.key}`);
  let memoryId: string | null = null;
  if (observer.kind === 'npc') {
    const m = memoryOf(p, inc.rows[0].crime);
    const w = await writeMemory(client, {
      citizen_id: p.observer_citizen_id,
      kind: 'episodic',
      content: m.content,
      source: m.source,
      importance: 6,
      confidence: p.confidence / 100,
      ...(p.identified_citizen_id ? { subject_ref: `citizen:${p.identified_citizen_id}` } : {}),
      caused_by: `perception:${id}`,
      virtual_time: p.at.toISOString(),
    });
    memoryId = w.id;
  }
  const ins = await client.query<{ id: string }>(
    `INSERT INTO perceptions (id, idempotency_key, incident_id, observer_citizen_id, channel, identified_citizen_id,
                              confidence, source_citizen_id, memory_id, perceived_at_virtual, caused_by, rules_version, source_institution)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT DO NOTHING RETURNING id`,
    [
      id,
      p.key,
      p.incident_id,
      p.observer_citizen_id,
      p.channel,
      p.identified_citizen_id ?? null,
      p.confidence,
      p.source_citizen_id ?? null,
      memoryId,
      p.at,
      p.caused_by,
      version,
      p.source_institution ?? null,
    ],
  );
  if (!ins.rows[0]) return { id, created: false };
  if (observer.kind === 'npc' && (await isPolice(client, p.observer_citizen_id))) {
    const report = await reportPerception(client, { perception_id: id, institution: 'police', at: p.at, caused_by: `perception:${id}` }, rules);
    return { id, created: true, report };
  }
  return { id, created: true };
}

// ---------------------------------------------------------------------------
// Notícia do crime: a percepção chega a uma instituição (caso + evidência + flagrante)
// ---------------------------------------------------------------------------

export interface ReportResult {
  case_id: string;
  case_created: boolean;
  /** NULL quando o caso já está fechado ou arquivado. */
  evidence_id: string | null;
  evidence_created: boolean;
  flagrante_id: string | null;
}

/**
 * A percepção vira evidência quando chega à polícia ou ao MP (§3.2: investigação não é
 * automática). Abre o caso da ocorrência se ainda não existe e liga a evidência com o peso da
 * regra. Flagrante (§3.5): percepção `witnessed` que identificou o autor, de observador vivo,
 * levada à POLÍCIA dentro da janela contada da percepção (que por sua vez está dentro da janela
 * da ocorrência). Trava: o caso da ocorrência (FOR UPDATE).
 */
export async function reportPerception(
  client: PoolClient,
  input: { perception_id: string; institution: Institution; at: Date; caused_by: string },
  rules: JusticeRules = DEFAULT_JUSTICE_RULES,
): Promise<ReportResult> {
  const cause = causedBy.parse(input.caused_by);
  const { rows } = await client.query<{
    incident_id: string;
    crime: Crime;
    occurred_at_virtual: Date;
    observer_citizen_id: string;
    channel: PerceptionChannel;
    identified_citizen_id: string | null;
    confidence: number;
    perceived_at_virtual: Date;
  }>(
    `SELECT p.incident_id, i.crime, i.occurred_at_virtual, p.observer_citizen_id, p.channel, p.identified_citizen_id,
            p.confidence, p.perceived_at_virtual
       FROM perceptions p JOIN incidents i ON i.id = p.incident_id
      WHERE p.id = $1`,
    [input.perception_id],
  );
  const p = rows[0];
  if (!p) throw new Error('justice: percepção inexistente');
  if (input.at < p.perceived_at_virtual) throw new Error('justice: notícia antes da percepção');
  const version = await ensureJusticeRules(client, rules);

  const opened = await client.query<{ id: string }>(
    `INSERT INTO legal_cases (incident_id, crime, opened_by_institution, opened_at_virtual, status_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $4, $5) ON CONFLICT (incident_id) DO NOTHING RETURNING id`,
    [p.incident_id, p.crime, input.institution, input.at, cause],
  );
  const lc = await client.query<{ id: string; status: string }>('SELECT id, status FROM legal_cases WHERE incident_id = $1 FOR UPDATE', [
    p.incident_id,
  ]);
  const caseId = lc.rows[0]!.id;
  const caseCreated = opened.rows[0] !== undefined;
  if (caseCreated) {
    await emitJusticeEvent(client, `case_opened:${caseId}`, 'justice.case_opened', { case_id: caseId, crime: p.crime, institution: input.institution }, input.at, cause);
  }
  if (lc.rows[0]!.status === 'closed' || lc.rows[0]!.status === 'archived') {
    return { case_id: caseId, case_created: caseCreated, evidence_id: null, evidence_created: false, flagrante_id: null };
  }

  const weight = evidenceWeight(rules, p.channel, p.confidence);
  const ev = await client.query<{ id: string }>(
    `INSERT INTO case_evidence (case_id, perception_id, reported_to, weight, rules_version, added_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (case_id, perception_id) DO NOTHING RETURNING id::text`,
    [caseId, input.perception_id, input.institution, weight, version, input.at, cause],
  );
  const evidenceCreated = ev.rows[0] !== undefined;
  const evidenceId =
    ev.rows[0]?.id ??
    (await client.query<{ id: string }>('SELECT id::text FROM case_evidence WHERE case_id = $1 AND perception_id = $2', [caseId, input.perception_id]))
      .rows[0]!.id;
  if (evidenceCreated) {
    await emitJusticeEvent(
      client,
      `evidence_added:${evidenceId}`,
      'justice.evidence_added',
      { case_id: caseId, evidence_id: evidenceId, perception_id: input.perception_id, channel: p.channel, institution: input.institution },
      input.at,
      cause,
    );
  }

  let flagranteId: string | null = null;
  const windowEnd = flagranteWindowEnd(rules, p.perceived_at_virtual);
  const inFlagrante =
    input.institution === 'police' &&
    p.channel === 'witnessed' &&
    p.identified_citizen_id !== null &&
    p.perceived_at_virtual.getTime() - p.occurred_at_virtual.getTime() <= rules.flagranteWindowMin * MINUTE &&
    input.at <= windowEnd;
  if (inFlagrante) {
    const observer = await citizenOf(client, p.observer_citizen_id);
    if (observer.status === 'alive') {
      const police = observer.kind === 'npc' && (await isPolice(client, p.observer_citizen_id));
      const f = await client.query<{ id: string }>(
        `INSERT INTO flagrante_records (perception_id, incident_id, case_id, target_citizen_id, observer_citizen_id, observer_is_police,
                                        perceived_at_virtual, window_ends_at_virtual, opened_at_virtual, rules_version, caused_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (perception_id) DO NOTHING RETURNING id`,
        [input.perception_id, p.incident_id, caseId, p.identified_citizen_id, p.observer_citizen_id, police, p.perceived_at_virtual, windowEnd, input.at, version, cause],
      );
      flagranteId =
        f.rows[0]?.id ??
        (await client.query<{ id: string }>('SELECT id FROM flagrante_records WHERE perception_id = $1', [input.perception_id])).rows[0]!.id;
      if (f.rows[0]) {
        await emitJusticeEvent(client, `flagrante_opened:${flagranteId}`, 'justice.flagrante_opened', { case_id: caseId, flagrante_id: flagranteId }, input.at, cause);
      }
    }
  }
  return { case_id: caseId, case_created: caseCreated, evidence_id: evidenceId, evidence_created: evidenceCreated, flagrante_id: flagranteId };
}

// ---------------------------------------------------------------------------
// Denúncia do jogador (§3.2, §3.5): "o governador viu" só vale se ele estava lá
// ---------------------------------------------------------------------------

export interface PlayerReportResult {
  perception_id: string;
  /** O jogador estava no lugar e na hora (posições gravadas dele). */
  present: boolean;
  /** O apontado como autor estava no lugar e na hora (posições gravadas dele). */
  accused_present: boolean;
  report: ReportResult;
}

/**
 * Posições GRAVADAS de um cidadão numa janela virtual: `player.position` do jogador ou
 * `npc.entity.state` do NPC materializado (ponte). Nunca a palavra de quem denuncia.
 */
async function recordedPositions(client: PoolClient, citizenId: string, from: Date, to: Date): Promise<{ coords: Vec3; at: Date }[]> {
  const c = await citizenOf(client, citizenId);
  const { rows } =
    c.kind === 'player'
      ? await client.query<{ coords: unknown; virtual_time: Date }>(
          `SELECT payload->'coords' AS coords, virtual_time FROM world_events
            WHERE type = 'player.position' AND virtual_time BETWEEN $2 AND $3 AND payload->>'citizenid' = $1`,
          [c.qbox_citizenid, from, to],
        )
      : await client.query<{ coords: unknown; virtual_time: Date }>(
          `SELECT payload->'coords' AS coords, virtual_time FROM world_events
            WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 AND virtual_time BETWEEN $2 AND $3`,
          [citizenId, from, to],
        );
  return rows.flatMap((r) => {
    const v = coords.safeParse(r.coords);
    return v.success ? [{ coords: v.data, at: r.virtual_time }] : [];
  });
}

/**
 * O jogador denuncia à polícia (o governador não manda prender, decisão 4 do ADR). Tudo é
 * conferido pelas posições gravadas perto do lugar e da hora da ocorrência:
 * - o apontado só conta como identificado se a posição gravada dele estava lá;
 * - percepção `witnessed` (pode virar flagrante) só com o jogador lá E, se apontou alguém, o
 *   apontado também lá;
 * - fora disso, percepção `told` com confiança baixa, nunca flagrante.
 */
export async function reportByPlayer(
  client: PoolClient,
  input: { key: string; incident_id: string; player_citizen_id: string; identified_citizen_id?: string; confidence?: number; at: Date; caused_by: string },
  rules: JusticeRules = DEFAULT_JUSTICE_RULES,
): Promise<PlayerReportResult> {
  const player = await citizenOf(client, input.player_citizen_id);
  if (player.kind !== 'player' || !player.qbox_citizenid) throw new Error('justice: denunciante não é jogador');
  const inc = await client.query<{ x: number; y: number; z: number; occurred_at_virtual: Date }>(
    'SELECT x, y, z, occurred_at_virtual FROM incidents WHERE id = $1',
    [input.incident_id],
  );
  if (!inc.rows[0]) throw new Error('justice: ocorrência inexistente');
  const at = inc.rows[0].occurred_at_virtual;
  const scene = { coords: { x: inc.rows[0].x, y: inc.rows[0].y, z: inc.rows[0].z }, at };
  const win = rules.playerPresenceWindowMin * MINUTE;
  const from = new Date(at.getTime() - win);
  const to = new Date(at.getTime() + win);
  const present = playerWasPresent(rules, scene, await recordedPositions(client, input.player_citizen_id, from, to));
  const accused = input.identified_citizen_id;
  const accusedPresent = accused !== undefined && playerWasPresent(rules, scene, await recordedPositions(client, accused, from, to));
  const witnessed = present && (accused === undefined || accusedPresent);
  const perception = await recordPerception(
    client,
    {
      key: input.key,
      incident_id: input.incident_id,
      observer_citizen_id: input.player_citizen_id,
      channel: witnessed ? 'witnessed' : 'told',
      ...(accusedPresent ? { identified_citizen_id: accused } : {}),
      confidence: witnessed ? (input.confidence ?? 80) : Math.min(input.confidence ?? 100, rules.hearsayConfidence),
      // Sem ter visto, a percepção é do instante em que ele soube (a denúncia).
      at: witnessed ? at : input.at,
      caused_by: input.caused_by,
    },
    rules,
  );
  const report = await reportPerception(client, { perception_id: perception.id, institution: 'police', at: input.at, caused_by: input.caused_by }, rules);
  return { perception_id: perception.id, present, accused_present: accusedPresent, report };
}

// ---------------------------------------------------------------------------
// Mandado (§3.4)
// ---------------------------------------------------------------------------

async function caseEvidence(client: PoolClient, caseId: string): Promise<EvidenceInput[]> {
  const { rows } = await client.query<{ evidence_id: string; weight: number; identified_citizen_id: string | null }>(
    `SELECT e.id::text AS evidence_id, e.weight, p.identified_citizen_id
       FROM case_evidence e JOIN perceptions p ON p.id = e.perception_id
      WHERE e.case_id = $1 ORDER BY e.id`,
    [caseId],
  );
  return rows;
}

async function priorsServed(client: PoolClient, target: string, caseId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM warrants WHERE target_citizen_id = $1 AND status = 'served' AND case_id <> $2`,
    [target, caseId],
  );
  return rows[0]!.n;
}

export type WarrantRequestResult =
  | { requested: true; warrant_id: string; created: boolean; status: string }
  | { requested: false; detail: 'below_request_min' | 'case_not_open'; score: number };

/**
 * O delegado ou o promotor pede o mandado (regra da camada A da instituição): só com a
 * pontuação das evidências que identificam o alvo acima do mínimo. Um pedido aberto (ou mandado
 * concedido) por caso e alvo: o pedido repetido devolve o que já existe. Trava: o caso.
 */
export async function requestWarrant(
  client: PoolClient,
  input: { case_id: string; target_citizen_id: string; institution: Institution; requester_citizen_id?: string; at: Date; caused_by: string },
  rules: JusticeRules = DEFAULT_JUSTICE_RULES,
): Promise<WarrantRequestResult> {
  const cause = causedBy.parse(input.caused_by);
  const lc = await client.query<{ status: string }>('SELECT status FROM legal_cases WHERE id = $1 FOR UPDATE', [input.case_id]);
  if (!lc.rows[0]) throw new Error('justice: caso inexistente');
  const live = async () =>
    (
      await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM warrants WHERE case_id = $1 AND target_citizen_id = $2 AND status IN ('requested', 'granted')`,
        [input.case_id, input.target_citizen_id],
      )
    ).rows[0];
  const already = await live();
  if (already) return { requested: true, warrant_id: already.id, created: false, status: already.status };
  const s = warrantScore(rules, input.target_citizen_id, await caseEvidence(client, input.case_id), await priorsServed(client, input.target_citizen_id, input.case_id));
  if (lc.rows[0].status !== 'open' && lc.rows[0].status !== 'charged') return { requested: false, detail: 'case_not_open', score: s.score };
  if (s.score < rules.requestMinScore) return { requested: false, detail: 'below_request_min', score: s.score };
  const ins = await client.query<{ id: string }>(
    `INSERT INTO warrants (idempotency_key, case_id, target_citizen_id, requested_by_institution, requested_by_citizen_id,
                           requested_at_virtual, caused_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
    [`warrant:${input.case_id}:${input.target_citizen_id}:${cause}`, input.case_id, input.target_citizen_id, input.institution, input.requester_citizen_id ?? null, input.at, cause],
  );
  if (!ins.rows[0]) {
    // Mesma chave de um pedido já decidido (negado, vencido): não pede de novo pela mesma causa.
    const { rows } = await client.query<{ id: string; status: string }>('SELECT id, status FROM warrants WHERE idempotency_key = $1', [
      `warrant:${input.case_id}:${input.target_citizen_id}:${cause}`,
    ]);
    return { requested: true, warrant_id: rows[0]!.id, created: false, status: rows[0]!.status };
  }
  const id = ins.rows[0].id;
  await emitJusticeEvent(client, `warrant_requested:${id}`, 'justice.warrant_requested', { warrant_id: id, case_id: input.case_id, institution: input.institution }, input.at, cause);
  return { requested: true, warrant_id: id, created: true, status: 'requested' };
}

export interface WarrantDecideResult {
  warrant_id: string;
  status: string;
  /** false: já estava decidido (job reentregue); nada mudou. */
  changed: boolean;
}

/**
 * O juiz da comarca decide por regra (corpo do job `warrant_decide:<id>`). Grava as entradas
 * (`decision_inputs`), a versão da regra e, se concedido, a validade virtual. Decidir de novo
 * não muda nada. Trava: o mandado (FOR UPDATE).
 */
export async function decideWarrant(
  client: PoolClient,
  input: { warrant_id: string; at: Date; decided_by: string; judge_citizen_id?: string },
  rules: JusticeRules = DEFAULT_JUSTICE_RULES,
  /** Leis da Leva 1 (ADR 0014): a validade do mandado (L1-04) vigente na decisão. */
  rulesAt?: JusticeRulesAt,
): Promise<WarrantDecideResult> {
  const cause = causedBy.parse(input.decided_by);
  if (rulesAt) rules = (await rulesAt(client, rules, input.at, null)).rules;
  const { rows } = await client.query<{ status: string; case_id: string; target_citizen_id: string; requested_at_virtual: Date }>(
    'SELECT status, case_id, target_citizen_id, requested_at_virtual FROM warrants WHERE id = $1 FOR UPDATE',
    [input.warrant_id],
  );
  const w = rows[0];
  if (!w) throw new Error('justice: mandado inexistente');
  if (w.status !== 'requested') return { warrant_id: input.warrant_id, status: w.status, changed: false };
  if (input.at < w.requested_at_virtual) throw new Error('justice: decisão antes do pedido');
  const crime = (await client.query<{ crime: Crime }>('SELECT crime FROM legal_cases WHERE id = $1', [w.case_id])).rows[0]!.crime;
  const decision = judgeWarrant(rules, {
    crime,
    target: w.target_citizen_id,
    evidence: await caseEvidence(client, w.case_id),
    priorsServed: await priorsServed(client, w.target_citizen_id, w.case_id),
  });
  const version = await ensureJusticeRules(client, rules);
  const status = decision.granted ? 'granted' : 'denied';
  await client.query(
    `UPDATE warrants SET status = $2, decided_at_virtual = $3, judge_citizen_id = $4, decision_inputs = $5, rules_version = $6,
                         expires_at_virtual = $7, decided_by = $8
      WHERE id = $1 AND status = 'requested'`,
    [
      input.warrant_id,
      status,
      input.at,
      input.judge_citizen_id ?? null,
      JSON.stringify(decision.inputs),
      version,
      decision.granted ? warrantExpiry(rules, input.at) : null,
      cause,
    ],
  );
  await emitJusticeEvent(
    client,
    `warrant_decided:${input.warrant_id}`,
    'justice.warrant_decided',
    { warrant_id: input.warrant_id, case_id: w.case_id, status, rules_version: version },
    input.at,
    cause,
  );
  return { warrant_id: input.warrant_id, status, changed: true };
}

// ---------------------------------------------------------------------------
// Ordem de prisão (ARREST_ORDER, §3.6): R17 sem base legal
// ---------------------------------------------------------------------------

/**
 * Avalia a ordem de prisão contra a base legal do alvo e grava o desfecho no evento
 * `justice.arrest_order` (chave idempotente). Nenhuma operação policial nasce aqui: quem abre
 * `police_operations` na mesma transação é `orderArrest` (operations.ts, etapa 2). O jogador como
 * alvo é recusado com `target_is_player` (§7).
 */
export async function evaluateArrestOrder(
  client: PoolClient,
  input: { key: string; target_citizen_id: string; requester_citizen_id?: string; at: Date; caused_by: string },
): Promise<ArrestOrderDecision> {
  const cause = causedBy.parse(input.caused_by);
  const eventKey = `arrest_order:${key.parse(input.key)}`;
  // Reentrega: vale a decisão já gravada, nunca uma recalculada com o estado de agora.
  const stored = async (): Promise<ArrestOrderDecision | undefined> => {
    const { rows } = await client.query<{ payload: StoredArrestOrder }>(
      `SELECT payload FROM world_events WHERE id = $1 AND type = 'justice.arrest_order'`,
      [stableUuid(`justice:${eventKey}`)],
    );
    const p = rows[0]?.payload;
    if (!p) return undefined;
    if (p.target_citizen_id !== input.target_citizen_id) throw new Error('justice: chave da ordem de prisão já usada para outro alvo');
    return p.outcome === 'accept'
      ? { outcome: 'accept', basis: { kind: p.basis_kind!, id: p.basis_id! } }
      : { outcome: 'decline', reasons: p.reasons ?? [], detail: p.detail! };
  };
  const previous = await stored();
  if (previous) return previous;
  // Base legal e alvo lidos COM TRAVA (ordem global: base legal → cidadão), para que a decisão e a
  // abertura da operação na mesma transação (orderArrest) vejam o mesmo estado: um warrant_expire
  // concorrente espera esta transação, e um que já gravou `expired` é visto aqui (revisão do #85).
  const warrants = await client.query<{ id: string; target_citizen_id: string; status: string; expires_at_virtual: Date | null }>(
    `SELECT id, target_citizen_id, status, expires_at_virtual FROM warrants WHERE target_citizen_id = $1 AND status = 'granted' ORDER BY id FOR UPDATE`,
    [input.target_citizen_id],
  );
  const flagrantes = await client.query<{ id: string; target_citizen_id: string; status: string; window_ends_at_virtual: Date }>(
    `SELECT id, target_citizen_id, status, window_ends_at_virtual FROM flagrante_records WHERE target_citizen_id = $1 AND status = 'open' ORDER BY id FOR UPDATE`,
    [input.target_citizen_id],
  );
  const target = (
    await client.query<CitizenRow & { population_tier: string | null }>(
      'SELECT kind, status, qbox_citizenid, population_tier FROM citizens WHERE id = $1 FOR UPDATE',
      [input.target_citizen_id],
    )
  ).rows[0];
  if (!target) throw new Error('justice: cidadão inexistente');
  const escaped = await client.query<{ id: string }>(`SELECT id FROM custody WHERE citizen_id = $1 AND status = 'escaped'`, [input.target_citizen_id]);
  const decision = checkLegalBasis(
    {
      target: { citizen_id: input.target_citizen_id, kind: target.kind, status: target.status, population_tier: target.population_tier },
      warrants: warrants.rows,
      flagrantes: flagrantes.rows,
      escaped_custody_ids: escaped.rows.map((r) => r.id),
    },
    input.at,
  );
  const ids = { target_citizen_id: input.target_citizen_id, requester_citizen_id: input.requester_citizen_id ?? null };
  const written = await emitJusticeEvent(
    client,
    eventKey,
    'justice.arrest_order',
    decision.outcome === 'accept'
      ? { ...ids, outcome: 'accept', basis_kind: decision.basis.kind, basis_id: decision.basis.id }
      : { ...ids, outcome: 'decline', reasons: decision.reasons, detail: decision.detail },
    input.at,
    cause,
  );
  // Corrida com outra entrega da mesma chave: vale a que gravou primeiro.
  return written ? decision : ((await stored()) ?? decision);
}

interface StoredArrestOrder {
  target_citizen_id: string;
  outcome: 'accept' | 'decline';
  basis_kind?: LegalBasis['kind'];
  basis_id?: string;
  reasons?: Extract<ArrestOrderDecision, { outcome: 'decline' }>['reasons'];
  detail?: Extract<ArrestOrderDecision, { outcome: 'decline' }>['detail'];
}
