import type { Logger } from 'pino';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { EnqueueInput } from '../../commands/outbox.js';
import type { Pool, PoolClient } from '../../db.js';
import { weekOf } from '../economy/weeks.js';
import { getBalance } from '../ledger/index.js';
import { freezeFor, frozenOf, frozenWeeks, latestFreezes } from './freeze.js';
import { AREAS, type Area } from './options.js';
import { readPoll } from './panel.js';
import { treasuryAccountId } from './seed.js';
import { currentHolder } from './principal.js';
import { isolated, lastProactiveAt, PROACTIVE_DEADLINE_S, recordProactive, sentSubjects } from './proactive.js';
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
 *  - verba da semana de uma área (pelo secretário da área), com o que está contingenciado;
 *  - reação do secretário a um decreto de contingenciamento que mexe na área dele (vem primeiro:
 *    é a resposta ao ato do governador, enquanto o decreto ainda não venceu).
 * Cada assunto tem uma versão do dado (`bill:<id>:voting`, `poll:<semana>`, `area:<semana>:<área>`,
 * `treasury:<semana>`, `freeze:<decreto>:<área>`...): o aviso sai uma vez por versão (npc_proactive_messages, migração 0048), o
 * primeiro ainda não mandado, na ordem da lista. O texto trata o destinatário como governador ou
 * governadora, pelo cadastro. Nada de dado de outro jogador: só agregados do estado e nomes de NPCs
 * com cargo público.
 *
 * Quem manda precisa de número no diretório da ponte: no boot (ensureAdvisorPhones) o vice e os
 * secretários sem número ganham o número fixo do cargo (5550100200 em diante), se ele estiver livre.
 * O SMS é um phone.send_message comum (a resposta do governador cai no agente do NPC, como sempre),
 * com idempotency_key `gov:briefing:<governador>:<assunto>`, caused_by `tick:...` e prazo real curto
 * (PROACTIVE_DEADLINE_S): com a ponte fora, o aviso expira em vez de chegar junto com outros. A linha
 * em npc_proactive_messages põe o aviso no histórico da conversa do NPC com o governador.
 * Roda no tick rápido (o intervalo é em segundos reais), isolada num savepoint.
 */

export const BRIEFING_KEY_PREFIX = 'gov:briefing:';
export const BRIEFING_TICK = 'gov:briefing';
export const BRIEFING_CHANNEL = 'gov_briefing';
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

const pctOf = (bps: number) => `${(bps / 100).toFixed(2).replace('.', ',').replace(/,00$/, '')}%`;

/** O que o secretário perde quando a área dele é contingenciada (o serviço que cai, no tom do cargo). */
const FREEZE_LOSS: Record<Area, string> = {
  security: 'Vou ter menos viatura na rua e a escolta encolhe. Se o crime subir, a conta vem para o governo.',
  health: 'Vou ter que adiar compra de insumo e segurar plantão. Quem depende do hospital público sente primeiro.',
  education: 'Material e reforma de escola ficam para depois, e os professores já estão perguntando.',
  infrastructure: 'Obra para e manutenção de estrada fica para depois. Buraco não espera decreto.',
};

/**
 * Reação dos secretários ao último decreto de contingenciamento, enquanto ele é atual (vale da semana
 * corrente ou da seguinte): um aviso por área que o decreto mudou.
 */
async function freezeTopics(client: Db, week: string): Promise<BriefingTopic[]> {
  const [last, prev] = await latestFreezes(client, 2);
  if (!last || last.valid_from_week < week) return [];
  const before = prev?.frozen_bps;
  const out: BriefingTopic[] = [];
  for (const a of AREAS) {
    const now = last.frozen_bps[a];
    const was = before?.[a] ?? 0;
    if (now === was) continue;
    const body =
      now > was
        ? `Vi o decreto: ${pctOf(now)} da verba da ${AREA_NAME[a]} fica congelada a partir de ${last.valid_from_week}. ${FREEZE_LOSS[a]} Dá para rever?`
        : now > 0
          ? `Recebi o decreto: a ${AREA_NAME[a]} passa a ter só ${pctOf(now)} congelado a partir de ${last.valid_from_week}. Já ajuda a retomar parte do que parou.`
          : `Recebi o decreto: a verba da ${AREA_NAME[a]} volta inteira a partir de ${last.valid_from_week}. Vamos retomar o que ficou parado.`;
    out.push({ key: `area_freeze:${a}`, subject: `freeze:${last.id}:${a}`, office: `state.secretary.${a}`, body });
  }
  return out;
}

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
  key: 'bill_voting' | 'bill_sanction' | 'deputy_request' | 'dir_counter' | 'dir_tip' | 'dir_leak' | 'treasury' | 'approval' | `area_budget:${Area}` | `area_freeze:${Area}`;
  /** Versão do dado: o aviso sai uma vez por assunto (o pedido do deputado e a votação do mesmo PL dividem um). */
  subject: string;
  /** Cargo de quem manda. */
  office: string;
  /** Texto sem a apresentação ("Governador, aqui é ..."). */
  body: string;
}

export interface GovernorContact {
  citizen_id: string;
  citizenid: string;
  phone: string;
  sex?: 'f' | 'm';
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

/** "Governador" ou "Governadora", pelo sexo do cadastro. */
export const governorTitle = (sex?: 'f' | 'm' | null) => (sex === 'f' ? 'Governadora' : 'Governador');

/** Texto completo do SMS: apresentação para o governador (ou governadora) + assunto. */
export function briefingText(advisor: Pick<Advisor, 'name' | 'role'>, topic: Pick<BriefingTopic, 'body'>, sex?: 'f' | 'm' | null): string {
  return `${governorTitle(sex)}, aqui é ${advisor.name}, ${advisor.role}. ${topic.body}`;
}

const PLAYER_NUMBER = /^\d{3,15}$/;
const NPC_NUMBER = /^5550\d{6}$/;

/**
 * Governador em exercício que é jogador, online (último loaded sem dropped) e com celular: o número
 * npwd é o do último player.loaded (a ponte manda o do Qbox) ou, sem ele, o do último SMS que ele mandou.
 */
export async function governorContact(client: Db): Promise<GovernorContact | null> {
  const h = await currentHolder(client);
  if (!h || h.kind !== 'player' || !h.qbox_citizenid) return null;
  const g = { id: h.citizen_id, q: h.qbox_citizenid, sex: h.sex };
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
  return { citizen_id: g.id, citizenid: g.q, phone, ...(g.sex ? { sex: g.sex } : {}) };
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
  out.push(...(await freezeTopics(client, weekOf(vt).period)));

  const voting = (
    await client.query<{ id: string; number: number; title: string; deadline: Date; author_ref: string }>(
      `SELECT id, number, title, voting_deadline_virtual AS deadline, author_ref FROM bills
        WHERE status = 'voting' ORDER BY voting_deadline_virtual, number LIMIT 1`,
    )
  ).rows[0];
  if (voting) {
    out.push({
      key: 'bill_voting',
      subject: `bill:${voting.id}:voting`,
      office: vice,
      body: `O PL ${voting.number}, "${voting.title}", está em votação na Assembleia e fecha ${when(voting.deadline)}. Quer orientar a base?`,
    });
  }

  const passed = (
    await client.query<{ id: string; number: number; title: string; deadline: Date | null }>(
      `SELECT id, number, title, sanction_deadline_virtual AS deadline FROM bills
        WHERE status = 'passed' ORDER BY sanction_deadline_virtual NULLS LAST, number LIMIT 1`,
    )
  ).rows[0];
  if (passed) {
    const until = passed.deadline ? ` até ${when(passed.deadline)}` : '';
    out.push({
      key: 'bill_sanction',
      subject: `bill:${passed.id}:passed`,
      office: vice,
      body: `O PL ${passed.number}, "${passed.title}", passou na Assembleia e espera a sua sanção ou veto${until}.`,
    });
  }

  // Pedido de deputado: o autor (deputado com mandato ativo) de um projeto em votação pede apoio.
  // O contra-projeto do diretor (ADR 0015 §6.1, `caused_by = dir:<ato>`) não é pedido de ninguém:
  // a assessoria só informa que ele foi apresentado e contra qual PL.
  const ask = (
    await client.query<{ id: string; number: number; title: string; name: string; sex: 'f' | 'm' | null; party: string; against: number | null }>(
      `SELECT b.id, b.number, b.title, btrim(c.first_name || ' ' || c.last_name) AS name, c.sex, p.name AS party,
              (a.option->'params'->>'against_bill')::int AS against
         FROM bills b
         JOIN mandates m ON b.author_ref = 'mandate:' || m.id::text AND m.status = 'active'
         JOIN offices o ON o.code = m.office_code AND o.kind = 'deputy'
         JOIN citizens c ON c.id = m.holder_citizen_id
         JOIN parties p ON p.code = m.party_code
         LEFT JOIN political_acts a ON a.kind = 'POL_PROPOSE_BILL' AND b.caused_by = 'dir:' || a.id::text
        WHERE b.status = 'voting' ORDER BY b.voting_deadline_virtual, b.number LIMIT 1`,
    )
  ).rows[0];
  if (ask) {
    const female = ask.sex === 'f';
    const who = `${female ? 'A deputada' : 'O deputado'} ${ask.name} (${ask.party})`;
    // Mesmo assunto da votação do PL: um aviso só por projeto em votação (o pedido, quando há, vem antes).
    out.unshift(
      ask.against !== null
        ? {
            key: 'dir_counter',
            subject: `bill:${ask.id}:voting`,
            office: vice,
            body: `${who} apresentou o PL ${ask.number}, "${ask.title}", como contraprojeto ao PL ${ask.against}. Ele já está em votação. Quer orientar a base?`,
          }
        : {
            key: 'deputy_request',
            subject: `bill:${ask.id}:voting`,
            office: vice,
            body: `${who} me ligou pedindo o seu apoio ao PL ${ask.number}, "${ask.title}". O que eu digo a ${female ? 'ela' : 'ele'}?`,
          },
    );
  }

  // Vazamento contra o governador (ADR 0015 §6.1, POL_LEAK ou o segredo do POL_BETRAY): o mais novo
  // das últimas 48 h virtuais, pelo vice, antes que a imprensa pergunte. Fica logo atrás do aviso de aliado.
  const leak = (
    await client.query<{ id: string; text: string }>(
      `SELECT a.id, a.text FROM political_acts a
        WHERE (a.kind = 'POL_LEAK' OR (a.kind = 'POL_BETRAY' AND a.option->'params'->>'variant' = 'secret')) AND a.text IS NOT NULL
          AND a.virtual_time <= $1::timestamptz AND a.virtual_time > $1::timestamptz - interval '48 hours'
        ORDER BY a.virtual_time DESC, a.id LIMIT 1`,
      [vt],
    )
  ).rows[0];
  if (leak) out.unshift({ key: 'dir_leak', subject: `dir:${leak.id}`, office: vice, body: `${leak.text} A imprensa já sabe e vai pedir uma declaração.` });

  // Aviso de um aliado do governador (ADR 0015 §6.4, POL_TIP do diretor): o mais novo das últimas
  // 48 h virtuais vai na frente, pelo vice. A tabela só existe com a 0056 (o diretor nasce desligado).
  const tip = (
    await client.query<{ id: string; text: string }>(
      `SELECT a.id, a.text FROM political_acts a
        WHERE a.kind = 'POL_TIP' AND a.text IS NOT NULL
          AND a.virtual_time <= $1::timestamptz AND a.virtual_time > $1::timestamptz - interval '48 hours'
        ORDER BY a.virtual_time DESC, a.id LIMIT 1`,
      [vt],
    )
  ).rows[0];
  if (tip) out.unshift({ key: 'dir_tip', subject: `dir:${tip.id}`, office: vice, body: tip.text });

  const closed = (await client.query<{ week: string }>(`SELECT week FROM gov_treasury_weeks ORDER BY week DESC LIMIT 1`)).rows[0];
  if (closed) {
    const balance = (await getBalance(client as PoolClient, { account_id: await treasuryAccountId(client as PoolClient) })).balance_cents;
    out.push({
      key: 'treasury',
      subject: `treasury:${closed.week}`,
      office: vice,
      body: `O caixa do estado está com ${usd(Number(balance))} (última semana fechada: ${closed.week}).`,
    });
  }

  const poll = await readPoll(client);
  if (poll.week && poll.overall !== null) {
    const worst = Object.entries(poll.byRegion).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))[0];
    const sign = (v: number) => (v > 0 ? `+${v}` : String(v));
    const region = worst ? (await client.query<{ name: string }>('SELECT name FROM regions WHERE code = $1', [worst[0]])).rows[0]?.name ?? worst[0] : null;
    out.push({
      key: 'approval',
      subject: `poll:${poll.week}`,
      office: vice,
      body:
        `A pesquisa da semana ${poll.week} dá saldo de aprovação de ${sign(poll.overall)} para o governo.` +
        (worst && region ? ` O pior lugar é ${region} (${sign(worst[1])}).` : ''),
    });
  }

  const week = weekOf(vt).period;
  const fiscal = await fiscalParamsFor(client, week);
  if (fiscal) {
    const spend = spendOf(fiscal);
    const frozen = frozenOf(spend, await freezeFor(client, week));
    for (const a of AREAS) {
      const share = `${(fiscal.shares_bps[a] / 100).toFixed(2).replace('.', ',')}% do gasto`;
      const weeks = frozen[a] > 0 ? await frozenWeeks(client, week, a) : 0;
      out.push({
        key: `area_budget:${a}`,
        subject: `area:${week}:${a}`,
        office: `state.secretary.${a}`,
        body:
          frozen[a] > 0
            ? `A ${AREA_NAME[a]} tem ${usd(spend[a])} de verba pela lei nesta semana (${share}), mas ${usd(frozen[a])} estão contingenciados ` +
              `(${weeks === 1 ? '1ª semana' : `${weeks} semanas seguidas`}): sobram ${usd(spend[a] - frozen[a])}. Precisa de alguma coisa da secretaria?`
            : `A ${AREA_NAME[a]} tem ${usd(spend[a])} de verba nesta semana (${share}). Precisa de alguma coisa da secretaria?`,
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
   * intervalS segundos reais e há assunto ainda não mandado com assessor de número. Devolve o comando.
   */
  async step(client: PoolClient, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<EnqueueInput | null> {
    if (!this.deps.cfg.enabled) return null;
    // Um aviso por vez (dois motores ou ticks atrasados não mandam dois).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:briefing'))`);
    const gov = await governorContact(client);
    if (!gov) return null;
    const now = (this.deps.now ?? (() => new Date()))();
    const last = await lastProactiveAt(client, BRIEFING_CHANNEL, gov.citizen_id);
    if (last && now.getTime() - last.getTime() < this.deps.cfg.intervalS * 1000) return null;
    const team = await advisors(client);
    const topics = (await briefingTopics(client, vt)).filter((t) => team.has(t.office));
    const done = await sentSubjects(client, BRIEFING_CHANNEL, gov.citizen_id, topics.map((t) => t.subject));
    const topic = topics.find((t) => !done.has(t.subject));
    if (!topic) return null;
    const from = team.get(topic.office)!;
    const text = briefingText(from, topic, gov.sex);
    const key = `${BRIEFING_KEY_PREFIX}${gov.citizen_id}:${topic.subject}`;
    const fresh = await recordProactive(client, {
      channel: BRIEFING_CHANNEL,
      npcId: from.citizen_id,
      toId: gov.citizen_id,
      subject: topic.subject,
      text,
      commandKey: key,
      virtualTime: vt,
      sentAt: now,
      causedBy,
    });
    if (!fresh) return null;
    const cmd: EnqueueInput<'phone.send_message'> = {
      type: 'phone.send_message',
      payload: { from_number: from.phone, to_citizenid: gov.citizenid, to_number: gov.phone, text },
      causedBy,
      idempotencyKey: key,
      deadline: new Date(now.getTime() + PROACTIVE_DEADLINE_S * 1000),
    };
    enqueue(cmd as EnqueueInput);
    this.deps.logger.info({ topic: topic.key, subject: topic.subject, office: topic.office, caused_by: causedBy }, 'governo: assessoria mandou aviso ao governador');
    return cmd as EnqueueInput;
  }

  /** Tick rápido (o intervalo é em segundos reais); num savepoint, para um erro não travar o tick. */
  register(ticks: TickRegistry): void {
    ticks.register('fast', BRIEFING_TICK, async (ctx) => {
      const cmds: EnqueueInput[] = [];
      await isolated(ctx.client, 'gov_briefing', ctx.log, () => this.step(ctx.client, ctx.virtualTime, ctx.causedBy, (c) => cmds.push(c)));
      for (const c of cmds) ctx.enqueueCommand(c);
    });
  }
}
