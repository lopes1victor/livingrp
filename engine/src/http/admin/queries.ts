import type { Pool } from '../../db.js';
import { toCents } from '../../domain/ledger/index.js';

/**
 * Consultas só de leitura do painel admin (F1-15). Nada aqui escreve: as duas ações do
 * painel passam pelos serviços de domínio (resolveUncertainMoneyRequest, moveCitizen).
 * Valores em centavos chegam do pg como string (bigint) e são convertidos com toCents.
 */

export interface CitizenListFilter {
  kind?: 'npc' | 'player' | undefined;
  status?: 'alive' | 'dead' | 'missing' | 'emigrated' | undefined;
  q?: string | undefined;
  limit: number;
  offset: number;
  /**
   * false (padrão): `q` casa nome/telefone só de NPC; jogador só por id ou citizenid EXATOS,
   * para a busca (e o `total`) não servir de oráculo do nome/telefone mascarado.
   * true: busca por nome/telefone também de jogador (só via POST com nota, auditado).
   */
  matchPlayerPersonal?: boolean;
}

export interface CitizenListItem {
  id: string;
  kind: 'npc' | 'player';
  display_name: string;
  status: string;
  region: string | null;
  phone_number: string | null;
  logical_position: unknown;
  /** Nome do lugar quando a posição é at_place (ou destino, em in_transit). */
  position_label: string | null;
  position_caused_by: string | null;
  position_updated_at: Date | null;
  occupation: {
    title: string;
    employer_citizen_id: string | null;
    employer_name: string | null;
    employer_kind: 'npc' | 'player' | null;
  } | null;
  vehicles: Array<{ id: string; model: string; plate: string; state: string }>;
}

export async function listCitizens(pool: Pool, f: CitizenListFilter): Promise<{ total: number; items: CitizenListItem[] }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.kind) {
    params.push(f.kind);
    where.push(`c.kind = $${params.length}`);
  }
  if (f.status) {
    params.push(f.status);
    where.push(`c.status = $${params.length}`);
  }
  if (f.q) {
    params.push(`%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const like = params.length;
    const personal = `((c.first_name || ' ' || c.last_name) ILIKE $${like} OR c.phone_number ILIKE $${like})`;
    where.push(
      `(${f.matchPlayerPersonal ? personal : `(c.kind = 'npc' AND ${personal})`}
        OR c.id::text = $${like + 1} OR c.qbox_citizenid = $${like + 1})`,
    );
    params.push(f.q);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const total = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM citizens c ${whereSql}`, params);

  params.push(f.limit, f.offset);
  const { rows } = await pool.query<
    Omit<CitizenListItem, 'display_name' | 'occupation' | 'vehicles'> & {
      first_name: string;
      last_name: string;
      occupation: CitizenListItem['occupation'];
      vehicles: CitizenListItem['vehicles'] | null;
    }
  >(
    `SELECT c.id, c.kind, c.first_name, c.last_name, c.status, c.region, c.phone_number,
            c.logical_position, c.position_caused_by, c.position_updated_at,
            pl.name AS position_label,
            (SELECT json_build_object(
                      'title', o.title,
                      'employer_citizen_id', o.employer_citizen_id,
                      'employer_name', nullif(btrim(e.first_name || ' ' || e.last_name), ''),
                      'employer_kind', e.kind)
               FROM occupations o LEFT JOIN citizens e ON e.id = o.employer_citizen_id
              WHERE o.citizen_id = c.id AND o.valid_from <= now() AND (o.valid_to IS NULL OR o.valid_to > now())
              ORDER BY o.valid_from DESC, o.id LIMIT 1) AS occupation,
            (SELECT json_agg(json_build_object('id', v.id, 'model', v.model, 'plate', v.plate, 'state', v.state)
                             ORDER BY v.created_at, v.id)
               FROM vehicles v WHERE v.owner_citizen_id = c.id) AS vehicles
       FROM citizens c
       LEFT JOIN places pl ON pl.id::text = coalesce(c.logical_position ->> 'place_id', c.logical_position ->> 'to')
       ${whereSql}
      -- Jogador por id (a ordem alfabética do sobrenome também vazaria o nome mascarado).
      ORDER BY c.kind,
               CASE WHEN c.kind = 'npc' THEN c.last_name END,
               CASE WHEN c.kind = 'npc' THEN c.first_name END,
               c.id
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );

  return {
    total: Number(total.rows[0]!.n),
    items: rows.map(({ first_name, last_name, vehicles, ...r }) => ({
      ...r,
      display_name: `${first_name} ${last_name}`.trim(),
      vehicles: vehicles ?? [],
    })),
  };
}

export interface AccountListItem {
  id: string;
  owner_kind: string;
  owner_id: string | null;
  owner_name: string | null;
  /** kind do cidadão dono (só owner_kind = 'citizen'): o painel mascara o nome de jogador. */
  owner_citizen_kind: 'npc' | 'player' | null;
  type: string;
  code: string | null;
  currency: string;
  balance_cents: number;
  available_cents: number;
}

export async function listAccounts(
  pool: Pool,
  f: { owner_kind?: string | undefined; owner_id?: string | undefined; limit: number; offset: number },
): Promise<AccountListItem[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.owner_kind) {
    params.push(f.owner_kind);
    where.push(`a.owner_kind = $${params.length}`);
  }
  if (f.owner_id) {
    params.push(f.owner_id);
    where.push(`a.owner_id = $${params.length}`);
  }
  params.push(f.limit, f.offset);
  const { rows } = await pool.query<
    Omit<AccountListItem, 'balance_cents' | 'available_cents'> & { balance_cents: string; available_cents: string }
  >(
    `SELECT a.id, a.owner_kind, a.owner_id, a.type, a.code, a.currency,
            CASE WHEN a.owner_kind = 'citizen' THEN nullif(btrim(c.first_name || ' ' || c.last_name), '') END AS owner_name,
            c.kind AS owner_citizen_kind,
            coalesce((SELECT sum(e.amount_cents) FROM ledger_entries e WHERE e.account_id = a.id), 0) AS balance_cents,
            lw_account_available_cents(a.id) AS available_cents
       FROM accounts a
       LEFT JOIN citizens c ON a.owner_kind = 'citizen' AND c.id = a.owner_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.owner_kind, a.code NULLS LAST, owner_name NULLS LAST, a.id
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return rows.map((r) => ({ ...r, balance_cents: toCents(r.balance_cents), available_cents: toCents(r.available_cents) }));
}

export const MONEY_REQUEST_STATUSES = ['requested', 'confirmed', 'failed', 'uncertain'] as const;

export interface MoneyRequestListItem {
  id: string;
  kind: string;
  idempotency_key: string;
  citizenid: string;
  account_id: string;
  amount_cents: number;
  reason: string;
  status: string;
  command_id: string | null;
  retry_count: number;
  bridge_status: string | null;
  failure_reason: string | null;
  uncertain_at: Date | null;
  resolution_caused_by: string | null;
  caused_by: string;
  virtual_time: Date;
  created_at: Date;
  resolved_at: Date | null;
}

/** Pedidos ao jogador; 'uncertain' primeiro (são os que pedem ação), depois os mais novos. */
export async function listMoneyRequests(
  pool: Pool,
  f: { status?: string | undefined; limit: number; offset: number },
): Promise<{ uncertain_total: number; items: MoneyRequestListItem[] }> {
  const params: unknown[] = [];
  let where = '';
  if (f.status) {
    params.push(f.status);
    where = `WHERE status = $1`;
  }
  params.push(f.limit, f.offset);
  const { rows } = await pool.query<Omit<MoneyRequestListItem, 'amount_cents'> & { amount_cents: string }>(
    `SELECT id, kind, idempotency_key, citizenid, account_id, amount_cents, reason, status, command_id, retry_count,
            bridge_status, failure_reason, uncertain_at, resolution_caused_by, caused_by, virtual_time, created_at,
            resolved_at
       FROM money_requests ${where}
      ORDER BY (status = 'uncertain') DESC, created_at DESC, id
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  const uncertain = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM money_requests WHERE status = 'uncertain'`);
  return {
    uncertain_total: Number(uncertain.rows[0]!.n),
    items: rows.map((r) => ({ ...r, amount_cents: toCents(r.amount_cents) })),
  };
}

export interface PlaceListItem {
  id: string;
  code: string;
  name: string;
  kind: string;
  region: string | null;
}

/** Lugares, para o seletor de destino da correção de posição. */
export async function listPlaces(pool: Pool): Promise<PlaceListItem[]> {
  const { rows } = await pool.query<PlaceListItem>('SELECT id, code, name, kind, region FROM places ORDER BY name, id');
  return rows;
}

/** Hora virtual atual (world_clock). As ações admin carimbam essa hora. */
export async function currentVirtualTime(pool: Pool): Promise<Date> {
  const { rows } = await pool.query<{ virtual_time: Date }>('SELECT virtual_time FROM world_clock WHERE id');
  const vt = rows[0]?.virtual_time;
  if (!vt) throw new Error('world_clock ausente');
  return vt;
}
