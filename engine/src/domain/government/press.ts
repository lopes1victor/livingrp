import type { Logger } from 'pino';
import type { TickRegistry } from '../../clock/scheduler.js';
import type { EnqueueInput } from '../../commands/outbox.js';
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import type { WeeklySchedule } from '../citizens/schemas.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../population/ledger.js';
import { SEED_IDS } from '../../seed/carlos.js';
import { governorContact } from './briefing.js';
import { freezesSince } from './freeze.js';
import { AREAS, type Area } from './options.js';
import { isolated, lastProactiveAt, PROACTIVE_DEADLINE_S, recordProactive, sentSubjects } from './proactive.js';

type Db = Pick<PoolClient, 'query'>;

/**
 * Presença do governador, item (c): a imprensa (LW_GOV_PRESS_ENABLED, com LW_GOV_PRESENCE_ENABLED).
 *
 * Depois de um fato do governo, uma repórter de política (NPC fixo, com número no diretório da ponte)
 * manda SMS ao governador pedindo uma declaração. Fatos, lidos do que já é gravado:
 *  - projeto aprovado pela Assembleia (bill_events 'passed'): vai sancionar ou vetar?
 *  - projeto que virou lei (bill_events 'enacted');
 *  - projeto vetado (bill_events 'vetoed');
 *  - decreto orçamentário (fiscal_params com caused_by `decree:<evento>`; a hora virtual é a do evento);
 *  - decreto de contingenciamento (gov_budget_freezes): congelou ou liberou gasto de alguma área.
 * Só fatos das últimas PRESS_WINDOW_H horas virtuais, o mais antigo primeiro, um pedido por fato e no
 * máximo um pedido a cada intervalS segundos reais (canal 'gov_press' de npc_proactive_messages, que
 * também põe a pergunta no histórico da conversa), com o governador jogador online e com celular (o
 * mesmo contato da assessoria). O SMS expira se a ponte não o pegar em PROACTIVE_DEADLINE_S. Projeto
 * aprovado só vira pergunta enquanto ainda espera sanção ou veto. A resposta
 * do governador cai no agente da repórter, como qualquer SMS. Nada de dado de outro jogador: só o
 * número e o título públicos do projeto.
 *
 * A repórter nasce no boot (ensureJournalist): UUID fixo, ON CONFLICT DO NOTHING, evento demográfico
 * 'seed' na mesma transação e o número só se estiver livre. Rodar de novo não muda nada.
 */

export const PRESS_KEY_PREFIX = 'gov:press:';
/** Canal em npc_proactive_messages (limite, um pedido por fato e histórico da conversa). */
export const PRESS_CHANNEL = 'gov_press';
export const PRESS_TICK = 'gov:press';
export const PRESS_WINDOW_H = 48;
export const DEFAULT_PRESS_INTERVAL_S = 600;
export const PRESS_CAUSE = 'seed:gov:press';

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const SCHEDULE: WeeklySchedule = {
  version: 1,
  entries: [{ days: ALL_DAYS, start: '00:00', end: '24:00', activity: 'work', place_id: SEED_IDS.places.cityHall, note: 'cobertura de política' }],
};

export const JOURNALIST = {
  id: '6b1f3c2e-8d4a-4f7b-9e21-5a0c7d3e9f10',
  occupation_id: '6b1f3c2e-8d4a-4f7b-9e21-5a0c7d3e9f11',
  first_name: 'Lívia',
  last_name: 'Prado',
  sex: 'f' as const,
  birth_date: '1991-05-12',
  phone: '5550100300',
  outlet: 'Diário de San Andreas',
  title: 'Repórter de política do Diário de San Andreas',
  traits: {
    personality: { extraversion: 70, agreeableness: 50, conscientiousness: 72, neuroticism: 40, openness: 75 },
    tags: ['repórter', 'insistente', 'educada'],
    values: ['notícia apurada', 'ouvir os dois lados'],
    speech_style: 'direta e educada; sempre termina com uma pergunta',
  },
};

export interface PressConfig {
  enabled: boolean;
  /** Segundos reais mínimos entre dois pedidos da imprensa ao mesmo governador. */
  intervalS: number;
}

export interface PressFact {
  /** Chave estável do fato (bill:<id>:<status> ou decree:<evento>). */
  key: string;
  at: Date;
  /** A pergunta, sem a saudação. */
  body: string;
}

/**
 * Cria a repórter (idempotente). Devolve true se algo foi gravado. Se o número dela estiver com outro
 * cidadão, ela nasce (ou continua) sem número, a imprensa fica muda e o log avisa a cada boot.
 */
export async function ensureJournalist(pool: Pool, logger?: Pick<Logger, 'warn'>): Promise<boolean> {
  const out = await withTransaction(pool, async (client) => {
    const vt = await worldVirtualTime(client);
    const free = await client.query(`SELECT 1 FROM citizens WHERE phone_number = $1 AND id <> $2`, [JOURNALIST.phone, JOURNALIST.id]);
    const phone = (free.rowCount ?? 0) === 0 ? JOURNALIST.phone : null;
    const c = await client.query(
      `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, status, traits, schedule, region,
                             logical_position, position_caused_by, position_updated_at, phone_number, sex, demotion_locked_reason)
       VALUES ($1, 'npc', $2, $3, $4, 'alive', $5::jsonb, $6::jsonb, 'los_santos', $7::jsonb, $8, clock_timestamp(), $9, $10, 'gov_press')
       ON CONFLICT (id) DO NOTHING`,
      [
        JOURNALIST.id,
        JOURNALIST.first_name,
        JOURNALIST.last_name,
        JOURNALIST.birth_date,
        JSON.stringify(JOURNALIST.traits),
        JSON.stringify(SCHEDULE),
        JSON.stringify({ kind: 'at_place', place_id: SEED_IDS.places.cityHall }),
        PRESS_CAUSE,
        phone,
        JOURNALIST.sex,
      ],
    );
    const inserted = (c.rowCount ?? 0) > 0;
    if (inserted) {
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      const ev = await openEvent(client, { idempotency_key: `seed:gov_press:${JOURNALIST.id}`, type: 'seed', caused_by: PRESS_CAUSE, virtual_time: vt });
      if (ev) await moveIndividual(client, ev, JOURNALIST.id, 'los_santos', 1);
    }
    const o = await client.query(
      `INSERT INTO occupations (id, citizen_id, title, employment_type, available_for_hire, salary_cents, pay_period, schedule, valid_from, caused_by)
       VALUES ($1, $2, $3, 'employee', false, 0, 'weekly', $4::jsonb, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [JOURNALIST.occupation_id, JOURNALIST.id, JOURNALIST.title, JSON.stringify(SCHEDULE), vt, PRESS_CAUSE],
    );
    const now = await client.query<{ phone: string | null }>('SELECT phone_number AS phone FROM citizens WHERE id = $1', [JOURNALIST.id]);
    return { wrote: inserted || (o.rowCount ?? 0) > 0, phone: now.rows[0]?.phone ?? null };
  });
  if (!out.phone) {
    logger?.warn({ phone: JOURNALIST.phone, citizen_id: JOURNALIST.id }, 'governo: o número da repórter está com outro cidadão; a imprensa não manda SMS');
  }
  return out.wrote;
}

/** Fatos do governo desde `since` (hora virtual), do mais antigo ao mais novo. */
export async function pressFacts(client: Db, since: Date, honorific: string): Promise<PressFact[]> {
  const bills = await client.query<{ bill_id: string; status: 'passed' | 'enacted' | 'vetoed'; at: Date; number: number; title: string }>(
    `SELECT e.bill_id, e.status, e.virtual_time AS at, b.number, b.title
       FROM bill_events e JOIN bills b ON b.id = e.bill_id
      WHERE e.status IN ('passed', 'enacted', 'vetoed') AND e.virtual_time >= $1 AND NOT starts_with(e.caused_by, 'seed:')
        -- "Vai sancionar ou vetar?" só enquanto o projeto espera a decisão.
        AND (e.status <> 'passed' OR b.status = 'passed')
      ORDER BY e.virtual_time, e.seq`,
    [since],
  );
  const out: PressFact[] = bills.rows.map((r) => {
    const pl = `o PL ${r.number}, "${r.title}"`;
    const body =
      r.status === 'passed'
        ? `A Assembleia aprovou ${pl}. ${cap(honorific)} vai sancionar ou vetar? Pode me dar uma declaração?`
        : r.status === 'enacted'
          ? `${cap(pl)} virou lei. Qual a sua declaração para os leitores?`
          : `${cap(pl)} foi vetado. O que ${honorific} tem a dizer sobre o veto?`;
    return { key: `bill:${r.bill_id}:${r.status}`, at: new Date(r.at), body };
  });
  const decrees = await client.query<{ event_id: string; at: Date; week: string }>(
    `SELECT w.id::text AS event_id, w.virtual_time AS at, f.valid_from_week AS week
       FROM fiscal_params f
       JOIN world_events w
         ON w.id = CASE WHEN f.caused_by ~ '^decree:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                        THEN substr(f.caused_by, 8)::uuid END
      WHERE starts_with(f.caused_by, 'decree:') AND w.virtual_time >= $1`,
    [since],
  );
  for (const r of decrees.rows) {
    out.push({
      key: `decree:${r.event_id}`,
      at: new Date(r.at),
      body: `${cap(honorific)} assinou um decreto mudando a verba das áreas a partir da semana ${r.week}. Por que a mudança?`,
    });
  }
  for (const f of await freezesSince(client, since)) {
    const up = AREAS.filter((a) => f.frozen_bps[a] > f.previous[a]);
    const down = AREAS.filter((a) => f.frozen_bps[a] < f.previous[a]);
    if (up.length === 0 && down.length === 0) continue;
    const pct = (bps: number) => `${(bps / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
    // Todas as áreas são femininas: "o gasto da Saúde", "da Segurança".
    const join = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} e ${xs[xs.length - 1]}`);
    const list = (as: Area[]) => join(as.map((a) => `da ${PRESS_AREA[a]} (${pct(f.frozen_bps[a])})`));
    const freed = (as: Area[]) => join(as.map((a) => `da ${PRESS_AREA[a]} (de ${pct(f.previous[a])} para ${pct(f.frozen_bps[a])})`));
    out.push({
      key: `freeze:${f.event_id}`,
      at: new Date(f.created_virtual),
      body: up.length
        ? `${cap(honorific)} contingenciou o gasto ${list(up)} a partir da semana ${f.valid_from_week}. Onde vai faltar dinheiro e por que cortar agora?`
        : `${cap(honorific)} liberou o gasto contingenciado ${freed(down)} a partir da semana ${f.valid_from_week}. O caixa do estado melhorou?`,
    });
  }
  // Vazamento do diretor político (ADR 0015 §6.1, fato `dir_leak`): o POL_LEAK e o segredo contado
  // pelo POL_BETRAY. O texto do ato é o próprio fato (verdade, nunca invenção: a regra só publica
  // uma memória que já existe). A tabela só existe com a 0056.
  const leaks = await client.query<{ id: string; at: Date; text: string }>(
    `SELECT a.id, a.virtual_time AS at, a.text FROM political_acts a
      WHERE (a.kind = 'POL_LEAK' OR (a.kind = 'POL_BETRAY' AND a.option->'params'->>'variant' = 'secret'))
        AND a.text IS NOT NULL AND a.virtual_time >= $1
      ORDER BY a.virtual_time, a.id`,
    [since],
  );
  for (const r of leaks.rows) {
    out.push({ key: `dir_leak:${r.id}`, at: new Date(r.at), body: `${r.text} O que ${honorific} tem a dizer sobre isso?` });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime() || a.key.localeCompare(b.key));
}

const PRESS_AREA: Record<Area, string> = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface PressDeps {
  cfg: PressConfig;
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Relógio real do intervalo (padrão: agora). */
  now?: () => Date;
}

export class GovPress {
  constructor(private readonly deps: PressDeps) {}

  /** Uma passada: no máximo um pedido de declaração (o fato mais antigo ainda sem pedido). */
  async step(client: PoolClient, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<EnqueueInput | null> {
    if (!this.deps.cfg.enabled) return null;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:press'))`);
    const gov = await governorContact(client);
    if (!gov) return null;
    const me = await client.query<{ phone: string | null }>(`SELECT phone_number AS phone FROM citizens WHERE id = $1 AND status = 'alive'`, [JOURNALIST.id]);
    const from = me.rows[0]?.phone;
    if (!from) return null;
    const now = (this.deps.now ?? (() => new Date()))();
    const last = await lastProactiveAt(client, PRESS_CHANNEL, gov.citizen_id);
    if (last && now.getTime() - last.getTime() < this.deps.cfg.intervalS * 1000) return null;
    const female = gov.sex === 'f';
    const facts = await pressFacts(client, new Date(vt.getTime() - PRESS_WINDOW_H * 3_600_000), female ? 'a senhora' : 'o senhor');
    if (facts.length === 0) return null;
    const done = await sentSubjects(client, PRESS_CHANNEL, gov.citizen_id, facts.map((f) => f.key));
    const fact = facts.find((f) => !done.has(f.key));
    if (!fact) return null;
    const text = `${female ? 'Governadora' : 'Governador'}, aqui é ${JOURNALIST.first_name} ${JOURNALIST.last_name}, do ${JOURNALIST.outlet}. ${fact.body}`;
    const key = `${PRESS_KEY_PREFIX}${gov.citizen_id}:${fact.key}`;
    // Gravado junto com o comando: vira histórico da conversa (o agente da repórter sabe o que perguntou).
    const fresh = await recordProactive(client, {
      channel: PRESS_CHANNEL,
      npcId: JOURNALIST.id,
      toId: gov.citizen_id,
      subject: fact.key,
      text,
      commandKey: key,
      virtualTime: vt,
      sentAt: now,
      causedBy,
    });
    if (!fresh) return null;
    const cmd: EnqueueInput<'phone.send_message'> = {
      type: 'phone.send_message',
      payload: { from_number: from, to_citizenid: gov.citizenid, to_number: gov.phone, text },
      causedBy,
      idempotencyKey: key,
      deadline: new Date(now.getTime() + PROACTIVE_DEADLINE_S * 1000),
    };
    enqueue(cmd as EnqueueInput);
    this.deps.logger.info({ fact: fact.key, caused_by: causedBy }, 'governo: imprensa pediu declaração ao governador');
    return cmd as EnqueueInput;
  }

  /** Tick rápido (o intervalo é em segundos reais); num savepoint, para um erro não travar o tick. */
  register(ticks: TickRegistry): void {
    ticks.register('fast', PRESS_TICK, async (ctx) => {
      const cmds: EnqueueInput[] = [];
      await isolated(ctx.client, 'gov_press', ctx.log, () => this.step(ctx.client, ctx.virtualTime, ctx.causedBy, (c) => cmds.push(c)));
      for (const c of cmds) ctx.enqueueCommand(c);
    });
  }
}
