import type { Logger } from 'pino';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { EnqueueInput } from '../../commands/outbox.js';
import type { Pool, PoolClient } from '../../db.js';
import { weekOf } from '../economy/weeks.js';
import { getBalance } from '../ledger/index.js';
import { AREAS, type Area } from './options.js';
import { readPoll } from './panel.js';
import { treasuryAccountId } from './seed.js';
import { fiscalParamsFor, spendOf } from './treasury.js';

type Db = Pick<PoolClient, 'query'>;

/**
 * Presença do governador, item (a): assessoria ativa (LW_GOV_PRESENCE_ENABLED).
 *
 * De tempos em tempos (no máximo um a cada LW_GOV_BRIEFING_INTERVAL_S segundos reais por governador),
 * o vice-governador ou um secretário manda SMS ao governador (jogador em exercício, online e com
 * celular) com um assunto real do estado, lido dos dados que já existem:
 *  - projeto em votação na Assembleia (o que fecha primeiro);
 *  - projeto aprovado esperando sanção ou veto;
 *  - pedido de deputado (autor de um projeto em votação pedindo apoio);
 *  - caixa do estado (saldo do tesouro e a última semana fechada);
 *  - pesquisa (saldo de aprovação ponderado pelas coortes e a pior região);
 *  - verba da semana de uma área (pelo secretário da área).
 * O assunto sai em rodízio pela contagem de avisos já mandados a este governador (determinístico; não
 * repete o mesmo seguido quando há mais de um). O texto sempre trata o destinatário como governador.
 * Nada de dado de outro jogador: só agregados do estado e nomes de NPCs com cargo público.
 *
 * Quem manda precisa de número no diretório da ponte: no boot (ensureAdvisorPhones) o vice e os
 * secretários sem número ganham o número fixo do cargo (5550100200 em diante), se ele estiver livre.
 * O SMS é um phone.send_message comum (a resposta do governador cai no agente do NPC, como sempre),
 * com idempotency_key `gov:briefing:<governador>:<n>` e caused_by `tick:...`.
 */

export const BRIEFING_KEY_PREFIX = 'gov:briefing:';
export const BRIEFING_TICK = 'gov:briefing';
export const DEFAULT_BRIEFING_INTERVAL_S = 1200;

/** Número fixo de cada cargo da assessoria (diretório da ponte, ^5550\d{6}$). */
export const ADVISOR_PHONES: Record<string, string> = {
  'state.vice_governor': '5550100200',
  'state.secretary.security': '5550100201',
  'state.secretary.health': '5550100202',
  'state.secretary.education': '5550100203',
  'state.secretary.infrastructure': '5550100204',
};

const AREA_NAME: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };

export interface BriefingConfig {
  enabled: boolean;
  /** Segundos reais mínimos entre dois avisos ao mesmo governador. */
  intervalS: number;
}

export interface Advisor {
  office_code: string;
  citizen_id: string;
  phone: string;
  /** "Fulano Tal". */
  name: string;
  /** Título do cargo, em minúsculas no começo ("vice-governador", "secretário estadual de Saúde"). */
  role: string;
}

export interface BriefingTopic {
  key: 'bill_voting' | 'bill_sanction' | 'deputy_request' | 'treasury' | 'approval' | `area_budget:${Area}`;
  /** Cargo de quem manda. */
  office: string;
  /** Texto sem a apresentação ("Governador, aqui é ..."). */
  body: string;
}

export interface GovernorContact {
  citizen_id: string;
  citizenid: string;
  phone: string;
}

const usd = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;

/** "dd/mm às HHh" (UTC, como o relógio virtual). */
function when(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} às ${p(d.getUTCHours())}h`;
}

function lowerFirst(s: string): string {
  return s.length > 0 ? s[0]!.toLowerCase() + s.slice(1) : s;
}

/** Texto completo do SMS: apresentação para o governador + assunto. */
export function briefingText(advisor: Pick<Advisor, 'name' | 'role'>, topic: Pick<BriefingTopic, 'body'>): string {
  return `Governador, aqui é ${advisor.name}, ${advisor.role}. ${topic.body}`;
}

const PLAYER_NUMBER = /^\d{3,15}$/;
const NPC_NUMBER = /^5550\d{6}$/;

/**
 * Governador em exercício que é jogador, online (último loaded sem dropped) e com celular: o número
 * npwd é o do último player.loaded (a ponte manda o do Qbox) ou, sem ele, o do último SMS que ele mandou.
 */
export async function governorContact(client: Db): Promise<GovernorContact | null> {
  const { rows } = await client.query<{ id: string; q: string | null }>(
    `SELECT c.id, c.qbox_citizenid AS q
       FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.office_code = 'state.governor' AND m.status = 'active' AND c.kind = 'player'
      ORDER BY m.started_virtual DESC LIMIT 1`,
  );
  const g = rows[0];
  if (!g?.q) return null;
  const presence = await client.query<{ type: string; phone: string | null }>(
    `SELECT type, payload->>'phone_number' AS phone FROM world_events
      WHERE type IN ('player.loaded', 'player.dropped') AND payload->>'citizenid' = $1
      ORDER BY ingest_seq DESC LIMIT 1`,
    [g.q],
  );
  if (presence.rows[0]?.type !== 'player.loaded') return null;
  let phone = (presence.rows[0].phone ?? '').replace(/[\s\-().+]/g, '');
  if (!PLAYER_NUMBER.test(phone) || NPC_NUMBER.test(phone)) {
    const sms = await client.query<{ phone: string | null }>(
      `SELECT payload->>'from_number' AS phone FROM world_events
        WHERE type = 'phone.message.inbound' AND payload->>'from_citizenid' = $1 AND payload ? 'from_number'
        ORDER BY ingest_seq DESC LIMIT 1`,
      [g.q],
    );
    phone = (sms.rows[0]?.phone ?? '').replace(/[\s\-().+]/g, '');
  }
  if (!PLAYER_NUMBER.test(phone) || NPC_NUMBER.test(phone)) return null;
  return { citizen_id: g.id, citizenid: g.q, phone };
}

/** Assessores com mandato ativo e número (vice e secretários), por cargo. */
export async function advisors(client: Db): Promise<Map<string, Advisor>> {
  const { rows } = await client.query<{ office_code: string; citizen_id: string; phone: string; name: string; title: string }>(
    `SELECT m.office_code, c.id AS citizen_id, c.phone_number AS phone, btrim(c.first_name || ' ' || c.last_name) AS name, o.title
       FROM mandates m JOIN offices o ON o.code = m.office_code JOIN citizens c ON c.id = m.holder_citizen_id
      WHERE m.status = 'active' AND m.office_code = ANY($1::text[])
        AND c.kind = 'npc' AND c.status = 'alive' AND c.phone_number IS NOT NULL`,
    [Object.keys(ADVISOR_PHONES)],
  );
  return new Map(rows.map((r) => [r.office_code, { office_code: r.office_code, citizen_id: r.citizen_id, phone: r.phone, name: r.name, role: lowerFirst(r.title) }]));
}

/**
 * Dá ao vice e aos secretários sem número o número fixo do cargo (se estiver livre). Idempotente;
 * roda no boot com a flag ligada, para a ponte já ter os números no diretório antes do 1º aviso.
 */
export async function ensureAdvisorPhones(db: Pool | PoolClient): Promise<number> {
  let assigned = 0;
  for (const [office, phone] of Object.entries(ADVISOR_PHONES)) {
    const r = await db.query(
      `UPDATE citizens c SET phone_number = $2
         FROM mandates m
        WHERE m.office_code = $1 AND m.status = 'active' AND m.holder_citizen_id = c.id
          AND c.kind = 'npc' AND c.phone_number IS NULL
          AND NOT EXISTS (SELECT 1 FROM citizens x WHERE x.phone_number = $2)`,
      [office, phone],
    );
    assigned += r.rowCount ?? 0;
  }
  return assigned;
}

/** Assuntos com dado real agora, na ordem do rodízio. */
export async function briefingTopics(client: Db, vt: Date): Promise<BriefingTopic[]> {
  const out: BriefingTopic[] = [];
  const vice = 'state.vice_governor';

  const voting = (
    await client.query<{ number: number; title: string; deadline: Date; author_ref: string }>(
      `SELECT number, title, voting_deadline_virtual AS deadline, author_ref FROM bills
        WHERE status = 'voting' ORDER BY voting_deadline_virtual, number LIMIT 1`,
    )
  ).rows[0];
  if (voting) {
    out.push({
      key: 'bill_voting',
      office: vice,
      body: `O PL ${voting.number}, "${voting.title}", está em votação na Assembleia e fecha ${when(voting.deadline)}. Quer orientar a base?`,
    });
  }

  const passed = (
    await client.query<{ number: number; title: string; deadline: Date | null }>(
      `SELECT number, title, sanction_deadline_virtual AS deadline FROM bills
        WHERE status = 'passed' ORDER BY sanction_deadline_virtual NULLS LAST, number LIMIT 1`,
    )
  ).rows[0];
  if (passed) {
    const until = passed.deadline ? ` até ${when(passed.deadline)}` : '';
    out.push({
      key: 'bill_sanction',
      office: vice,
      body: `O PL ${passed.number}, "${passed.title}", passou na Assembleia e espera a sua sanção ou veto${until}.`,
    });
  }

  // Pedido de deputado: o autor (deputado com mandato ativo) de um projeto em votação pede apoio.
  const ask = (
    await client.query<{ number: number; title: string; name: string; party: string }>(
      `SELECT b.number, b.title, btrim(c.first_name || ' ' || c.last_name) AS name, p.name AS party
         FROM bills b
         JOIN mandates m ON b.author_ref = 'mandate:' || m.id::text AND m.status = 'active'
         JOIN offices o ON o.code = m.office_code AND o.kind = 'deputy'
         JOIN citizens c ON c.id = m.holder_citizen_id
         JOIN parties p ON p.code = m.party_code
        WHERE b.status = 'voting' ORDER BY b.voting_deadline_virtual, b.number LIMIT 1`,
    )
  ).rows[0];
  if (ask) {
    out.push({
      key: 'deputy_request',
      office: vice,
      body: `O deputado ${ask.name} (${ask.party}) me ligou pedindo o seu apoio ao PL ${ask.number}, "${ask.title}". O que eu digo a ele?`,
    });
  }

  const closed = (await client.query<{ week: string }>(`SELECT week FROM gov_treasury_weeks ORDER BY week DESC LIMIT 1`)).rows[0];
  if (closed) {
    const balance = (await getBalance(client as PoolClient, { account_id: await treasuryAccountId(client as PoolClient) })).balance_cents;
    out.push({
      key: 'treasury',
      office: vice,
      body: `O caixa do estado fechou a semana ${closed.week} com ${usd(Number(balance))}.`,
    });
  }

  const poll = await readPoll(client);
  if (poll.week && poll.overall !== null) {
    const worst = Object.entries(poll.byRegion).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))[0];
    const sign = (v: number) => (v > 0 ? `+${v}` : String(v));
    const region = worst ? (await client.query<{ name: string }>('SELECT name FROM regions WHERE code = $1', [worst[0]])).rows[0]?.name ?? worst[0] : null;
    out.push({
      key: 'approval',
      office: vice,
      body:
        `A pesquisa da semana ${poll.week} dá saldo de aprovação de ${sign(poll.overall)} para o governo.` +
        (worst && region ? ` O pior lugar é ${region} (${sign(worst[1])}).` : ''),
    });
  }

  const fiscal = await fiscalParamsFor(client, weekOf(vt).period);
  if (fiscal) {
    const spend = spendOf(fiscal);
    for (const a of AREAS) {
      out.push({
        key: `area_budget:${a}`,
        office: `state.secretary.${a}`,
        body: `A ${AREA_NAME[a]} tem ${usd(spend[a])} de verba nesta semana (${(fiscal.shares_bps[a] / 100).toFixed(2).replace('.', ',')}% do gasto). Precisa de alguma coisa da secretaria?`,
      });
    }
  }
  return out;
}

export interface BriefingDeps {
  cfg: BriefingConfig;
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Relógio real do intervalo (padrão: agora). */
  now?: () => Date;
}

export class GovBriefing {
  constructor(private readonly deps: BriefingDeps) {}

  /**
   * Uma passada: manda no máximo um aviso, se o governador está online, o último aviso tem mais de
   * intervalS segundos reais e há assunto com assessor de número. Devolve o comando (ou null).
   */
  async step(client: PoolClient, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<EnqueueInput | null> {
    if (!this.deps.cfg.enabled) return null;
    // Um aviso por vez (dois motores ou ticks atrasados não mandam dois).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:briefing'))`);
    const gov = await governorContact(client);
    if (!gov) return null;
    const prefix = `${BRIEFING_KEY_PREFIX}${gov.citizen_id}:`;
    const last = (
      await client.query<{ n: number; recent: boolean }>(
        `SELECT count(*)::int AS n, coalesce(bool_or(issued_at > $3::timestamptz - make_interval(secs => $2)), false) AS recent
           FROM bridge_commands WHERE type = 'phone.send_message' AND starts_with(idempotency_key, $1)`,
        [prefix, this.deps.cfg.intervalS, (this.deps.now ?? (() => new Date()))()],
      )
    ).rows[0]!;
    if (last.recent) return null;
    const team = await advisors(client);
    const topics = (await briefingTopics(client, vt)).filter((t) => team.has(t.office));
    if (topics.length === 0) return null;
    const topic = topics[last.n % topics.length]!;
    const from = team.get(topic.office)!;
    const cmd: EnqueueInput<'phone.send_message'> = {
      type: 'phone.send_message',
      payload: { from_number: from.phone, to_citizenid: gov.citizenid, to_number: gov.phone, text: briefingText(from, topic) },
      causedBy,
      idempotencyKey: `${prefix}${last.n + 1}`,
    };
    enqueue(cmd as EnqueueInput);
    this.deps.logger.info({ topic: topic.key, office: topic.office, caused_by: causedBy }, 'governo: assessoria mandou aviso ao governador');
    return cmd as EnqueueInput;
  }

  register(ticks: TickRegistry): void {
    ticks.register('slow', BRIEFING_TICK, async (ctx) => {
      await this.step(ctx.client, ctx.virtualTime, ctx.causedBy, (c) => ctx.enqueueCommand(c));
    });
  }
}
