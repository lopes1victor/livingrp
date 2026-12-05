// IntentResolver (ADR 0004 §3.3): menções do parser → lugares/contatos concretos, de forma
// determinística e SÓ com o que o NPC conhece. Não resolvido = null (vira clarify no Validator).
import type { PoolClient } from '../db.js';
import {
  normalizeText,
  type ContactMention,
  type Intent,
  type PlaceMention,
  type ResolvedBill,
  type ResolvedContact,
  type ResolvedIntent,
  type ResolvedLocation,
} from '../domain/agent/index.js';

/** Palavras do tema que não ajudam a achar o projeto. */
const THEME_STOPWORDS = new Set(['projeto', 'projetos', 'lei', 'leis', 'sobre', 'para', 'contra', 'esse', 'esses', 'aquele', 'governo']);

/** Raiz curta da palavra (5 letras): "impostos" e "imposto" casam; "reducao" e "reduzir" também. */
const stem = (w: string) => w.slice(0, 5);

/** Ações que só fazem sentido com o projeto em votação (obstruir, segurar, apoiar). */
const VOTING_ONLY = new Set(['obstruct', 'delay', 'support']);

/**
 * Projeto(s) citado(s) num pedido político (fato público da Assembleia). Pelo número: aquele projeto,
 * em qualquer situação (a regra recusa o que saiu de votação). Pelo tema, contra os títulos: para
 * obstruir, segurar ou apoiar, só os projetos em votação; para o resto, os em votação primeiro.
 *  - singular: o de mais palavras em comum; empate no mesmo grau = null (não achado);
 *  - plural ("os projetos de redução de imposto"): todos os que casam, o de mais palavras primeiro.
 */
export async function resolveBills(
  client: Pick<PoolClient, 'query'>,
  ref: { number?: number | undefined; theme?: string | undefined; plural?: boolean | undefined },
  action?: string,
): Promise<{ bill: ResolvedBill | null; bills?: ResolvedBill[] }> {
  if (ref.number !== undefined) {
    const { rows } = await client.query<ResolvedBill>('SELECT number, title, status FROM bills WHERE number = $1', [ref.number]);
    return { bill: rows[0] ?? null };
  }
  const words = new Set(
    normalizeText(ref.theme ?? '')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !THEME_STOPWORDS.has(w))
      .map(stem),
  );
  if (words.size === 0) return { bill: null };
  const votingOnly = action !== undefined && VOTING_ONLY.has(action);
  const { rows } = await client.query<ResolvedBill>(
    `SELECT number, title, status FROM bills WHERE ($1::boolean IS FALSE OR status = 'voting')
      ORDER BY (status = 'voting') DESC, number DESC LIMIT 50`,
    [votingOnly],
  );
  const scored = rows
    .map((b) => {
      const title = new Set(normalizeText(b.title).split(/[^a-z0-9]+/).filter((w) => w.length >= 4).map(stem));
      return { b, score: [...words].filter((w) => title.has(w)).length + (b.status === 'voting' ? 0.5 : 0) };
    })
    .filter((x) => x.score > 0.5)
    .sort((x, y) => y.score - x.score || x.b.number - y.b.number);
  if (scored.length === 0) return { bill: null };
  if (ref.plural) return { bill: scored[0]!.b, bills: scored.map((x) => x.b) };
  if (scored.length > 1 && scored[1]!.score === scored[0]!.score) return { bill: null };
  return { bill: scored[0]!.b };
}

/** O projeto citado (singular), sem filtro de ação: atalho de resolveBills. */
export async function resolveBill(client: Pick<PoolClient, 'query'>, ref: { number?: number | undefined; theme?: string | undefined }): Promise<ResolvedBill | null> {
  return (await resolveBills(client, ref)).bill;
}

export interface ResolverConfig {
  /** LW_POSITION_MAX_AGE_S: idade máxima do último player.position (s reais). */
  positionMaxAgeS: number;
}

interface PlaceRow {
  id: string;
  code: string;
  name: string;
  kind: string;
  x: number;
  y: number;
  z: number;
  heading: number;
}

const toLocation = (p: PlaceRow): ResolvedLocation => ({
  kind: 'place',
  place_id: p.id,
  code: p.code,
  label: p.name,
  coords: { x: p.x, y: p.y, z: p.z },
  heading: p.heading,
});

export class IntentResolver {
  constructor(private readonly cfg: ResolverConfig) {}

  async resolve(
    client: PoolClient,
    intents: readonly Intent[],
    ctx: { npc_citizen_id: string; requester_citizen_id: string; requester_qbox_citizenid: string | null },
  ): Promise<ResolvedIntent[]> {
    const out: ResolvedIntent[] = [];
    for (const intent of intents) {
      switch (intent.kind) {
        case 'PICKUP_PLAYER':
          out.push({
            intent,
            location: await this.place(client, intent.pickup, ctx),
            ...(intent.then_to ? { then_location: await this.place(client, intent.then_to, ctx) } : {}),
          });
          break;
        case 'DRIVE_TO':
          out.push({ intent, location: await this.place(client, intent.destination, ctx) });
          break;
        case 'NOTIFY_CONTACT':
          out.push({ intent, contact: await this.contact(client, intent.contact) });
          break;
        case 'POLITICAL_REQUEST':
          out.push({ intent, ...(intent.bill ? await resolveBills(client, intent.bill, intent.action) : {}) });
          break;
        default:
          out.push({ intent });
      }
    }
    return out;
  }

  private async place(
    client: PoolClient,
    m: PlaceMention,
    ctx: { npc_citizen_id: string; requester_qbox_citizenid: string | null },
  ): Promise<ResolvedLocation | null> {
    switch (m.kind) {
      case 'named': {
        const norm = normalizeText(m.text);
        const { rows } = await client.query<PlaceRow>(
          `SELECT p.id, p.code, p.name, p.kind, coalesce(p.boarding_x, p.x) AS x, coalesce(p.boarding_y, p.y) AS y, coalesce(p.boarding_z, p.z) AS z, p.heading
             FROM places p LEFT JOIN place_aliases a ON a.place_id = p.id AND a.alias_norm = $1
            WHERE a.alias_norm IS NOT NULL OR p.code = $1
            ORDER BY (a.alias_norm IS NOT NULL) DESC LIMIT 1`,
          [norm],
        );
        let p = rows[0];
        if (!p) {
          // Por nome normalizado (comparação feita aqui, com a mesma normalização do parser).
          const all = await client.query<PlaceRow>('SELECT id, code, name, kind, coalesce(boarding_x, x) AS x, coalesce(boarding_y, y) AS y, coalesce(boarding_z, z) AS z, heading FROM places');
          p = all.rows.find((r) => normalizeText(r.name) === norm);
        }
        // Residência é privada: só por memória com fonte (C1) ou npc_place. No slice: não.
        if (!p || p.kind === 'residence') return null;
        return toLocation(p);
      }
      case 'npc_place': {
        // home e garage = casa do NPC (households.place_id); workplace = lugar da agenda de trabalho.
        const sql =
          m.which === 'workplace'
            ? `SELECT p.id, p.code, p.name, p.kind, coalesce(p.boarding_x, p.x) AS x, coalesce(p.boarding_y, p.y) AS y, coalesce(p.boarding_z, p.z) AS z, p.heading
                 FROM citizens c
                 CROSS JOIN LATERAL jsonb_array_elements(coalesce(c.schedule->'entries', '[]'::jsonb)) e
                 JOIN places p ON p.id = (e->>'place_id')::uuid
                WHERE c.id = $1 AND e->>'activity' = 'work' LIMIT 1`
            : `SELECT p.id, p.code, p.name, p.kind, coalesce(p.boarding_x, p.x) AS x, coalesce(p.boarding_y, p.y) AS y, coalesce(p.boarding_z, p.z) AS z, p.heading
                 FROM household_members hm JOIN households h ON h.id = hm.household_id
                 JOIN places p ON p.id = h.place_id
                WHERE hm.citizen_id = $1 AND hm.left_at IS NULL LIMIT 1`;
        const { rows } = await client.query<PlaceRow>(sql, [ctx.npc_citizen_id]);
        return rows[0] ? toLocation(rows[0]) : null;
      }
      case 'requester_position': {
        // "Aqui"/"vem me buscar": o jogador compartilhou a localização na própria mensagem.
        if (!ctx.requester_qbox_citizenid) return null;
        const { rows } = await client.query<{ x: number; y: number; z: number; occurred_at: Date }>(
          `SELECT (payload->'coords'->>'x')::float8 AS x, (payload->'coords'->>'y')::float8 AS y,
                  (payload->'coords'->>'z')::float8 AS z, received_at AS occurred_at
             FROM world_events
            WHERE type IN ('player.position', 'player.loaded') AND payload->>'citizenid' = $1
              AND payload ? 'coords' AND received_at > now() - make_interval(secs => $2)
            ORDER BY ingest_seq DESC LIMIT 1`,
          [ctx.requester_qbox_citizenid, this.cfg.positionMaxAgeS],
        );
        const r = rows[0];
        if (!r) return null;
        return {
          kind: 'live_position',
          citizenid: ctx.requester_qbox_citizenid,
          coords: { x: r.x, y: r.y, z: r.z },
          observed_at: r.occurred_at.toISOString(),
        };
      }
      // requester_home e previous exigem memórias com fonte (C1): sem elas, pergunta.
      case 'requester_home':
      case 'previous':
        return null;
    }
  }

  private async contact(client: PoolClient, m: ContactMention): Promise<ResolvedContact | null> {
    // Relação/nome exigem fato com fonte nas memórias do NPC (C1). Número dito na conversa:
    // só resolve se for de um cidadão conhecido do motor.
    if (m.kind !== 'phone_number') return null;
    const digits = m.number.replace(/[^0-9]/g, '');
    const { rows } = await client.query<{ id: string; kind: string; first_name: string; qbox_citizenid: string | null; phone_number: string }>(
      `SELECT id, kind, first_name, qbox_citizenid, phone_number FROM citizens
        WHERE regexp_replace(coalesce(phone_number, ''), '[^0-9]', '', 'g') = $1 LIMIT 1`,
      [digits],
    );
    const c = rows[0];
    if (!c) return null;
    return c.kind === 'npc'
      ? { kind: 'npc', citizen_id: c.id, phone_number: c.phone_number, label: c.first_name }
      : c.qbox_citizenid
        ? { kind: 'player', citizenid: c.qbox_citizenid, phone_number: c.phone_number, label: c.first_name }
        : null;
  }
}
