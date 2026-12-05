// Persistência do diretor político (ADR 0015 §10 e §13): o cidadão técnico, a versão das regras,
// as campanhas e as contagens dos tetos. Campanha só muda por estas funções, dentro da transação da
// avaliação que a mudou (a avaliação grava o nível e o sorteio na mesma transação).
import type { Pool, PoolClient } from '../../db.js';
import { withTransaction } from '../../db.js';
import { stableUuid } from '../population/random.js';
import { dirRulesHash, dirRulesParams, type DirectorConfig } from './config.js';
import type { CampaignState } from './rules.js';

type Q = Pick<PoolClient, 'query'>;

/** Advisory externa do mundo: antes de qualquer trava de cidadão (§10, como a `agr:world`). */
export const DIR_WORLD_LOCK = `SELECT pg_advisory_xact_lock(hashtext('dir:world'))`;

/**
 * O cidadão técnico do diretor (§3.1, §19 item 5): o `citizen_id` dos jobs `pol_select`, como as
 * outras instituições. Não conta na população (status `emigrated`: o livro demográfico só conta
 * `alive` e `missing`, então não precisa de evento), não tem camada de atividade, número nem posição,
 * e nunca é ator nem alvo de nada. Região e sexo só porque todo NPC os tem (CHECKs da 0017).
 */
export const DIRECTOR_CITIZEN_ID = stableUuid('livingworld:director:system');
export const DIRECTOR_CAUSE = 'seed:dir:system';

/** Cria o cidadão técnico (idempotente). Devolve true se gravou. */
export async function ensureDirectorCitizen(db: Pool | PoolClient): Promise<boolean> {
  const run = async (client: PoolClient) => {
    const r = await client.query(
      `INSERT INTO citizens (id, kind, first_name, last_name, status, traits, region, sex)
       VALUES ($1, 'npc', 'Diretor político', '(sistema)', 'emigrated', '{"system": "director"}'::jsonb, 'los_santos', 'f')
       ON CONFLICT (id) DO NOTHING`,
      [DIRECTOR_CITIZEN_ID],
    );
    // A trava de camada nasce com o INSERT (trigger da 0022): o cidadão técnico não tem rotina.
    await client.query(`DELETE FROM citizen_activity WHERE citizen_id = $1`, [DIRECTOR_CITIZEN_ID]);
    return (r.rowCount ?? 0) > 0;
  };
  return 'totalCount' in db ? withTransaction(db as Pool, run) : run(db as PoolClient);
}

/**
 * Números fixos para deputados e prefeitos NPC sem número (diretório da ponte, ^5550\d{6}$), a
 * partir de 5550100400, na ordem do código do cargo; só se o número estiver livre. O vice e os
 * secretários já têm os da assessoria (5550100200..204) e a repórter o 5550100300. Sem número, o
 * NPC não manda SMS ao governador (as opções de SMS não são oferecidas a ele).
 */
export async function ensureDirectorPhones(db: Pool | PoolClient): Promise<number> {
  const run = async (client: PoolClient) => {
    const { rows } = await client.query<{ office_code: string }>(
      `SELECT o.code AS office_code FROM offices o WHERE o.kind IN ('deputy', 'mayor') ORDER BY o.code`,
    );
    let n = 0;
    for (const [i, r] of rows.entries()) {
      const phone = String(5550100400 + i);
      const u = await client.query(
        `UPDATE citizens c SET phone_number = $2
           FROM mandates m
          WHERE m.office_code = $1 AND m.status = 'active' AND m.holder_citizen_id = c.id
            AND c.kind = 'npc' AND c.phone_number IS NULL
            AND NOT EXISTS (SELECT 1 FROM citizens x WHERE x.phone_number = $2)`,
        [r.office_code, phone],
      );
      n += u.rowCount ?? 0;
    }
    return n;
  };
  return 'totalCount' in db ? withTransaction(db as Pool, run) : run(db as PoolClient);
}

/** Versão (smallint) da configuração de regras vigente; grava na primeira vez (hash estável). */
export async function ensureDirRulesVersion(client: Q, cfg: DirectorConfig): Promise<number> {
  const hash = dirRulesHash(cfg);
  const found = await client.query<{ version: number }>('SELECT version FROM dir_rules_versions WHERE config_hash = $1', [hash]);
  if (found.rows[0]) return found.rows[0].version;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('dir:rules_version'))`);
  const again = await client.query<{ version: number }>('SELECT version FROM dir_rules_versions WHERE config_hash = $1', [hash]);
  if (again.rows[0]) return again.rows[0].version;
  const ins = await client.query<{ version: number }>(
    `INSERT INTO dir_rules_versions (version, config_hash, config)
     VALUES ((SELECT coalesce(max(version), 0) + 1 FROM dir_rules_versions), $1, $2::jsonb) RETURNING version`,
    [hash, JSON.stringify(dirRulesParams(cfg))],
  );
  return ins.rows[0]!.version;
}

export interface CampaignRow extends CampaignState {
  id: string;
  citizen_id: string;
  target_ref: string;
  status: 'open' | 'closed';
}

/** A campanha aberta do par (NPC, alvo), travada. */
export async function openCampaign(client: Q, citizenId: string, targetRef: string): Promise<CampaignRow | null> {
  const { rows } = await client.query<CampaignRow>(
    `SELECT id, citizen_id, target_ref, level, level_since, low_since, rolls, status
       FROM political_campaigns WHERE citizen_id = $1 AND target_ref = $2 AND status = 'open' FOR UPDATE`,
    [citizenId, targetRef],
  );
  return rows[0] ?? null;
}

/**
 * Grava o passo da escada: abre (id estável pelo gatilho que abriu), muda nível e sorteios, ou fecha.
 * Devolve o id da campanha que a avaliação cita (a fechada também).
 */
export async function saveCampaign(
  client: Q,
  input: {
    current: CampaignRow | null;
    next: CampaignState | null;
    citizenId: string;
    targetRef: string;
    sourceKey: string;
    causedBy: string;
    at: Date;
    rulesVersion: number;
  },
): Promise<string | null> {
  const { current, next } = input;
  if (!current && !next) return null;
  if (!current && next) {
    const id = stableUuid(`dir:campaign:${input.citizenId}:${input.sourceKey}`);
    await client.query(
      `INSERT INTO political_campaigns (id, citizen_id, target_ref, level, level_since, low_since, rolls, status, opened_by, caused_by, rules_version, created_virtual, updated_virtual)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'open', $8, $9, $10, $11, $11)`,
      [id, input.citizenId, input.targetRef, next.level, next.level_since, next.low_since, JSON.stringify(next.rolls), input.sourceKey, input.causedBy, input.rulesVersion, input.at],
    );
    return id;
  }
  if (current && !next) {
    await client.query(`UPDATE political_campaigns SET status = 'closed', updated_virtual = $2 WHERE id = $1`, [current.id, input.at]);
    return current.id;
  }
  // `rolls` só ganha chaves: as que já existiam ficam com o valor sorteado da primeira vez.
  const rolls = { ...next!.rolls, ...current!.rolls };
  await client.query(
    `UPDATE political_campaigns SET level = $2, level_since = $3, low_since = $4, rolls = $5::jsonb, updated_virtual = $6 WHERE id = $1`,
    [current!.id, next!.level, next!.level_since, next!.low_since, JSON.stringify(rolls), input.at],
  );
  return current!.id;
}

export interface LimitCounts {
  day: number;
  hostileDay: number;
  realHour: number;
}

/** Atos no dia virtual de `at`, os hostis entre eles, e atos na última hora real (§8.3). */
export async function countActs(client: Q, at: Date): Promise<LimitCounts> {
  const { rows } = await client.query<{ day: number; hostile: number; hour: number }>(
    `SELECT count(*) FILTER (WHERE virtual_time >= date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                               AND virtual_time < (date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC')::int AS day,
            count(*) FILTER (WHERE stance = 'hostile'
                               AND virtual_time >= date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                               AND virtual_time < (date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC')::int AS hostile,
            count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour
       FROM political_acts
      WHERE virtual_time >= $1::timestamptz - interval '1 day' OR created_at > now() - interval '1 hour'`,
    [at],
  );
  const r = rows[0]!;
  return { day: r.day, hostileDay: r.hostile, realHour: r.hour };
}

/** Último ato do cidadão (hora virtual), para o cooldown do §4.3. */
export async function lastActAt(client: Q, citizenId: string): Promise<Date | null> {
  const { rows } = await client.query<{ at: Date | null }>('SELECT max(virtual_time) AS at FROM political_acts WHERE actor_citizen_id = $1', [citizenId]);
  return rows[0]?.at ?? null;
}

/** Canais de SMS do diretor ao governador (a trava de intervalo soma todos, §8.3). */
export const DIR_SMS_CHANNELS = ['pol_lobby', 'pol_collect', 'pol_threat'] as const;

export async function lastDirectorSmsAt(client: Q, governorId: string): Promise<Date | null> {
  const { rows } = await client.query<{ at: Date | null }>(
    'SELECT max(sent_at) AS at FROM npc_proactive_messages WHERE channel = ANY($1::text[]) AND to_citizen_id = $2',
    [DIR_SMS_CHANNELS, governorId],
  );
  return rows[0]?.at ?? null;
}

export interface WarningSignal {
  act_id: string;
  kind: 'POL_THREATEN' | 'POL_TIP';
  actor_citizen_id: string;
  virtual_time: Date;
  /** Hora real em que o SMS da ameaça saiu para a outbox (null no aviso de aliado, que vai pela assessoria). */
  sent_at: Date | null;
}

/**
 * Sinais de aviso ao governador já dados (§6.3 item 4, §6.4): a ameaça do próprio ator
 * (`POL_THREATEN`, SMS `pol_threat`) e o aviso de aliado (`POL_TIP`). A DIR-04 confere a entrega
 * (resultado `ok` do phone.send_message) e o tempo mínimo antes de oferecer o N5.
 */
export async function warningSignals(client: Q, governorId: string): Promise<WarningSignal[]> {
  const { rows } = await client.query<WarningSignal>(
    `SELECT a.id AS act_id, a.kind, a.actor_citizen_id, a.virtual_time, m.sent_at
       FROM political_acts a
       LEFT JOIN npc_proactive_messages m ON m.channel = 'pol_threat' AND m.caused_by = 'dir:' || a.id
      WHERE a.kind IN ('POL_THREATEN', 'POL_TIP') AND a.target_ref = 'citizen:' || $1
        AND (a.kind = 'POL_TIP' OR m.id IS NOT NULL)
      ORDER BY a.virtual_time, a.id`,
    [governorId],
  );
  return rows;
}
