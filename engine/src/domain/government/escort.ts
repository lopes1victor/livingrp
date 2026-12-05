import type { Logger } from 'pino';
import type { DelegatedPlan, TurnDelegate, TurnDelegation } from '../../agent/delegation.js';
import type { CommandPayload } from '../../bridge/contract.js';
import type { TickRegistry } from '../../clock/scheduler.js';
import { type CommandOutbox, type CommandResultContext, type EnqueueInput } from '../../commands/outbox.js';
import type { Pool, PoolClient } from '../../db.js';
import type { AdmitRequest, AdmitResult, AmbientOccupant, PhysicalAmbient, PhysicalPriority, Queryable } from '../../tasks/density.js';
import type { Xyz } from '../citizens/index.js';
import { stableUuid } from '../population/random.js';
import { securityBudget } from './security-budget.js';
import { ESCORT_POLICE_PED_MODEL, GOVERNOR_OFFICE, GUARD_PED_MODEL } from './staff.js';
import { CREW_SEATS, formationAnchor, formationSlots, kindOfSlot, positionOf, RIDER_SEAT, SPAWN_OFFSET_M, type MemberKind } from './formation.js';
import { isGuardTemperament, principalLabelFor, type ReplyVoice } from '../agent/reply/voice.js';

type Db = Pool | PoolClient;

/**
 * Comitiva de escolta do governador (F5-18, etapa 2; BACKLOG Fase 5, Onda 1).
 *
 * O governador manda SMS ao chefe da segurança ("me busca na prefeitura"). O turno é delegado
 * (src/agent/delegation.ts): o motorista (o Carlos) recebe as tarefas de sempre (PICKUP_PLAYER,
 * DRIVE_TO) e o fluxo de corrida dele não muda. O governador também pode falar direto com o motorista
 * oficial (SMS ou presencial): o motorista sempre vem com a escolta, então o turno direto dele com o
 * governador em exercício monta a mesma comitiva (um turno, uma decisão: nunca duas comitivas para o
 * mesmo pedido; com uma ativa, só estende a cadeia). Na mesma transação, `afterPlan` monta a comitiva:
 * quantos carros de escolta a verba de segurança da semana permite (regra inteira em escortCars)
 * e os seguranças que dirigem cada um.
 *
 * Dinheiro (decisão da guardiã no #90): a escolta NÃO lança nada no ledger. O gasto da segurança
 * já sai inteiro do tesouro no fechamento da semana (gov:spend:<W>:security); a verba só decide
 * quantos carros saem. A verba é a do spendFor do tesouro (zero só na semana inicial sem receita), ver securityBudget.
 *
 * Ciclo de vida (tick rápido `gov:escort` E o próprio resultado de cada comando: a máquina não espera
 * o tick para dar o próximo passo; só lê o estado da cadeia do motorista, nunca o muda):
 *  - planned: espera o carro do motorista existir no jogo (alguma tarefa da cadeia com
 *    physical = materialized; o resultado ok do npc.materialize do motorista já basta) → forming;
 *  - forming/following: cada carro pendente é materializado escondido ATRÁS do líder (o 1º a
 *    ESCORT_SPAWN_BEHIND_M, o 2º ao dobro, pela direção do carro dele), passando pelo teto físico
 *    da região do motor (LW_PHYS_MAX_PER_REGION): sem vaga, ou com `rejected capacity` da ponte, o
 *    carro espera e tenta de novo (não some da comitiva). Cada carro materializado recebe
 *    npc.escort_follow no mesmo resultado (o 1º segue o líder, o 2º segue o 1º; o 2º espera o
 *    resultado do 1º para não furar a fila) → following. Um segurança ainda saindo de outra
 *    comitiva entra quando fica livre;
 *  - a sessão de corrida acabou → dissolving: cada carro vivo recebe npc.dematerialize when_hidden
 *    (some fora da vista). A sessão vive enquanto alguma tarefa da cadeia está aberta OU o
 *    solicitante está a bordo do carro do motorista (o PICKUP conclui no embarque e a ida ao destino
 *    pode vir num pedido seguinte, que estende a cadeia);
 *  - todos os carros fora do mundo → dissolved. Sem carros (verba, regra ou seguranças) a comitiva
 *    já nasce cancelled, com o motivo.
 * Com a sessão viva, a escolta não é descartada: o fim por prazo (`deadline`) renova o
 * escort_follow; líder sumido com o motorista ainda no jogo recebe o follow de novo (até
 * ESCORT_FOLLOW_RETRIES); ficou para trás (`escort_lost`) ou o líder saiu do mundo: o carro sai fora
 * da vista e volta a pendente (até ESCORT_REJOIN_MAX, com espera de 10 a 30 s: rejoinDelayS), para nascer de novo atrás do líder. Só morte,
 * carro perdido ou o teto físico tiram um carro da comitiva.
 * Um pedido novo durante o dissolving abre outra comitiva (o índice de "uma por líder" só olha
 * planned/forming/following).
 *
 * Comboio em formação (fase B, LW_GOV_CONVOY_FORMATION_ENABLED; regras em ./formation.ts): a
 * comitiva ganha a viatura da PM à frente (giroflex ligado, sirene muda) e o segurança no banco do
 * passageiro do carro oficial, que vão mesmo sem verba para SUVs; com 2 SUVs, uma vai à frente do
 * carro oficial e a outra atrás; com 1, atrás. Cada carro nasce com os ocupantes sentados
 * (motorcade_crew → npc.materialize `crew`) em fila com o carro oficial; quem vai à frente recebe o
 * npc.escort_follow `ahead` (vai para onde o líder vai, mantendo o vão) e o de trás segue o líder.
 * O segurança do carro oficial nasce dentro dele (`board_citizen_id`) e não tem follow: sai do
 * mundo quando o carro oficial sai (reagrupa) e na dissolução, como os outros.
 *
 * Os comandos dos carros usam o id do membro como task_id e NÃO preenchem bridge_commands.task_id:
 * o motor de tarefas não os vê (e o npc.entity.state deles não vira task.signal_ignored, por
 * registerSignalOwner). O resultado é casado pela chave do comando (motorcade_members.cmd_key);
 * resultado de comando antigo é ignorado.
 *
 * Travas: sempre comitiva (FOR NO KEY UPDATE, que não briga com a FK das transições) antes do
 * membro (FOR UPDATE), no tick e no resultado; a alocação de seguranças vem depois, sob a trava
 * de transação `gov:escort:guards`.
 */

/** Capacidade da ponte (LW_BRIDGE_CAPABILITIES) que traz o npc.escort_follow. */
export const ESCORT_CAPABILITY = 'escort';
/** Task E: seguranças a pé ao lado do governador (protect_citizenid no npc.escort_follow). */
export const GUARDS_CAPABILITY = 'guards';
/** Capacidade da ponte do comboio em formação (position/lights no follow, crew/board no materialize). */
export const CONVOY_CAPABILITY = 'convoy';
/** Comitivas que acompanham uma cadeia (uma por líder). */
export const ESCORT_ACTIVE = ['planned', 'forming', 'following'] as const;
/** Comitivas que o tick ainda avança (as ativas e a que está sumindo). */
export const ESCORT_ALIVE = [...ESCORT_ACTIVE, 'dissolving'] as const;
const TERMINAL_TASK = new Set(['completed', 'failed', 'cancelled']);
/** Membros com entidade no mundo (ou pedida) que precisam de dematerialize para sair. */
const NEEDS_DEMAT = new Set(['materialize_sent', 'materialized', 'follow_sent', 'follow_ended']);
/** Membros que ocupam vaga no teto físico (entidade pedida, existente ou saindo). */
export const ESCORT_OCCUPYING = ['materialize_sent', 'materialized', 'follow_sent', 'follow_ended', 'dematerialize_sent'] as const;
const FINAL_MEMBER = new Set(['gone', 'skipped', 'lost']);
/** Detalhe do membro liberado pelo teto físico da região (EscortOccupants.release). */
export const DENSITY_RELEASED = 'density_released';
/** Prazo de cada escort_follow (s). Com a cadeia viva, o fim por prazo só renova o comando. */
export const ESCORT_FOLLOW_TIMEOUT_S = 3600;
/** Renovações do escort_follow por carro (12 h de comboio no total). */
export const ESCORT_FOLLOW_MAX_RENEWALS = 11;
/**
 * Prazo (s) de cada npc.dematerialize da escolta. A ponte só apaga à vista depois de 2x este prazo
 * (último recurso do #91); a SUV nasce colada no governador e pode ficar presa no desembarque, então
 * o prazo é maior que o do motorista: 300 s dão 10 min para ela sair da vista antes disso.
 */
export const ESCORT_DEMATERIALIZE_TIMEOUT_S = 300;
/**
 * `failed passenger_aboard` (jogador dentro do carro no prazo; a ponte parou e não apagou): o membro
 * volta a follow_ended e o tick reenvia o dematerialize, até isto de vezes: com o envio original, são
 * 7 envios de 300 s, cerca de 35 min com alguém a bordo. Depois disso, lost com alerta (o TTL de
 * segurança da ponte recolhe).
 */
export const ESCORT_PASSENGER_RETRIES = 6;
/** `rejected capacity` da ponte: espera isto (s reais) antes de pedir de novo. */
export const ESCORT_CAPACITY_RETRY_S = 30;
/** Distância (m) atrás do líder da âncora de cada carro de escolta, por posição na fila (1º, 2º). */
export const ESCORT_SPAWN_BEHIND_M = 35;
/** Fim do follow por líder sumido com o motorista ainda no jogo: reenvios do follow por carro. */
export const ESCORT_FOLLOW_RETRIES = 3;
/** Carro que sai da vista para reagrupar (ficou para trás, líder fora do mundo): voltas por carro. */
export const ESCORT_REJOIN_MAX = 8;
/**
 * Espera (s reais) antes de o carro que saiu para reagrupar nascer de novo: 10 s na 1ª volta,
 * +10 s a cada volta, até 30 s. Se o motor e a ponte discordam (o motor vê o líder no jogo, a
 * ponte devolve `escort_lost` de novo), as voltas não se gastam todas num segundo.
 */
export const ESCORT_REJOIN_DELAY_S = 10;
export const ESCORT_REJOIN_DELAY_MAX_S = 30;
export function rejoinDelayS(previousRejoins: number): number {
  return Math.min(ESCORT_REJOIN_DELAY_MAX_S, ESCORT_REJOIN_DELAY_S * (1 + Math.max(0, previousRejoins)));
}
/** Fins do escort_follow que, com a sessão viva, reagrupam o carro em vez de tirá-lo da comitiva. */
const REJOIN_DETAILS = new Set(['leader_gone', 'leader_not_materialized', 'escort_lost']);
/** Fins de líder sumido: com o motorista ainda no jogo, o follow é reenviado antes de reagrupar. */
const LEADER_MISSING = new Set(['leader_gone', 'leader_not_materialized']);
/**
 * Espera (s reais) antes de o segurança do carro oficial tentar sentar de novo, pela quantidade de
 * recusas seguidas antes desta: 30, 60, 120, 240 e depois 300 s.
 */
export const ESCORT_BOARD_RETRY_S = 30;
export const ESCORT_BOARD_RETRY_MAX_S = 300;
export function boardRetryS(previousRefusals: number): number {
  return Math.min(ESCORT_BOARD_RETRY_MAX_S, ESCORT_BOARD_RETRY_S * 2 ** Math.max(0, previousRefusals));
}
/** Segurança do carro oficial que não pôde nascer dentro dele agora (carro à vista, ainda não no mundo): tenta de novo. */
const BOARD_RETRY = new Set(['board_visible', 'board_not_materialized', 'board_seat_taken']);
const CITIZENID_RE = /^[A-Za-z0-9]{1,32}$/;
/** Como a equipe chama o principal (rótulo da resposta e das tarefas do motorista). */
const PRINCIPAL_LABEL: Record<string, string> = { [GOVERNOR_OFFICE]: 'governador' };

export interface EscortRule {
  id: number;
  threshold_a_cents: number;
  threshold_b_cents: number;
  follow_distance_m: number;
}

/**
 * Quantos carros de escolta (0 a 2) a verba de segurança da semana permite. Inteira e
 * determinística: verba zero (ou negativa) → 0; abaixo do limiar A → 0; de A até antes de B → 1;
 * a partir de B → 2. Nada é cobrado: a verba só decide quantos carros saem.
 */
export function escortCars(rule: Pick<EscortRule, 'threshold_a_cents' | 'threshold_b_cents'>, weeklyCents: number): number {
  if (!Number.isFinite(weeklyCents) || weeklyCents <= 0) return 0;
  return weeklyCents < rule.threshold_a_cents ? 0 : weeklyCents < rule.threshold_b_cents ? 1 : 2;
}

/** Regra vigente (linha de maior id), ou null antes do seed. */
export async function currentEscortRule(client: Pick<PoolClient, 'query'>): Promise<EscortRule | null> {
  const { rows } = await client.query<{ id: string; a: string; b: string; d: number }>(
    `SELECT id, threshold_a_cents AS a, threshold_b_cents AS b, follow_distance_m AS d FROM gov_escort_rules ORDER BY id DESC LIMIT 1`,
  );
  const r = rows[0];
  return r ? { id: Number(r.id), threshold_a_cents: Number(r.a), threshold_b_cents: Number(r.b), follow_distance_m: r.d } : null;
}

export { securityBudget, type SecurityBudget } from './security-budget.js';

interface MotorcadeRow {
  id: string;
  principal_office: string;
  leader_citizen_id: string;
  requester_citizen_id: string;
  chain_task_ids: string[];
  rules_id: string;
  cars: number;
  state: (typeof ESCORT_ALIVE)[number] | 'dissolved' | 'cancelled';
}

interface MemberRow {
  id: string;
  motorcade_id: string;
  slot: number;
  kind: MemberKind;
  citizen_id: string;
  vehicle_id: string | null;
  status: string;
  cmd_key: string | null;
  step: number;
  last_detail: string | null;
  /** retry_at ainda no futuro (relógio real). */
  waiting: boolean;
  /** O teto físico pediu a saída (EscortOccupants.release): sai fora da vista e não volta nesta comitiva. */
  released: boolean;
}

const MOTORCADE_COLS = 'id, principal_office, leader_citizen_id, requester_citizen_id, chain_task_ids, rules_id, cars, state';
const MEMBER_COLS = `id, motorcade_id, slot, kind, citizen_id, vehicle_id, status, cmd_key, step, last_detail,
                     coalesce(retry_at > now(), false) AS waiting, released_at IS NOT NULL AS released`;

export interface GovEscortDeps {
  clock: { peek(client: Db): Promise<Date> };
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  /** LW_BRIDGE_CAPABILITIES: a escolta só sai com `escort` na lista. */
  capabilities: readonly string[];
  /**
   * LW_GOV_GUARDS_ENABLED (Task E): os seguranças atendem o governador (delegam a corrida ao motorista
   * como o chefe), falam pelo cartão da função e, com a capacidade `guards`, protegem a pé.
   */
  guards?: boolean;
  /** Teto físico por região do motor (TaskEngine.density). Sem ele, materializa direto (testes). */
  density?: { admit(client: PoolClient, req: AdmitRequest, causedBy: string): Promise<AdmitResult> };
  /** LW_GOV_CONVOY_FORMATION_ENABLED (fase B): viatura, SUVs à frente e atrás, ocupantes, segurança no oficial. */
  formation?: boolean;
}

export class GovEscort implements TurnDelegation {
  private readonly supported: boolean;
  /** Seguranças a pé: flag ligada e a ponte com `guards`. */
  private readonly onFoot: boolean;
  /** Comboio em formação (fase B). */
  private readonly formation: boolean;

  constructor(private readonly deps: GovEscortDeps) {
    this.supported = deps.capabilities.includes(ESCORT_CAPABILITY);
    this.onFoot = deps.guards === true && deps.capabilities.includes(GUARDS_CAPABILITY);
    this.formation = deps.formation === true && this.supported && deps.capabilities.includes(CONVOY_CAPABILITY);
  }

  // -------------------------------------------------------------------------
  // Delegação do turno (chefe da segurança → motorista)
  // -------------------------------------------------------------------------

  async resolve(client: PoolClient, input: { npcId: string; requesterId: string; at: Date }): Promise<TurnDelegate | null> {
    // Com LW_GOV_GUARDS_ENABLED (Task E), os seguranças também atendem: a corrida vai para o motorista
    // como pelo chefe (o segurança nunca abre uma corrida própria com outro carro).
    const roles = this.deps.guards ? ['chefe_seguranca', 'seguranca'] : ['chefe_seguranca'];
    const staff = await client.query<{ principal_office: string; role: 'chefe_seguranca' | 'seguranca'; temperament: string | null }>(
      `SELECT principal_office, role, temperament FROM gov_staff WHERE citizen_id = $1 AND role = ANY($2::text[]) AND valid_to IS NULL`,
      [input.npcId, roles],
    );
    const me = staff.rows[0];
    const office = me?.principal_office;
    if (!me || !office) return null;
    const driver = await client.query<{ citizen_id: string }>(
      `SELECT citizen_id FROM gov_staff WHERE principal_office = $1 AND role = 'motorista' AND valid_to IS NULL ORDER BY slot LIMIT 1`,
      [office],
    );
    const executorId = driver.rows[0]?.citizen_id;
    if (!executorId) return null;
    const principal = await client.query(
      `SELECT 1 FROM mandates WHERE office_code = $1 AND status = 'active' AND holder_citizen_id = $2 LIMIT 1`,
      [office, input.requesterId],
    );
    const isPrincipal = (principal.rowCount ?? 0) > 0;
    const baseLabel = PRINCIPAL_LABEL[office] ?? 'chefe';
    if (!this.deps.guards) return { executorId, principal: isPrincipal, principalLabel: baseLabel };
    // Task E: concordância pelo sexo do cadastro de quem ocupa o cargo agora (governador/governadora).
    const holder = await client.query<{ sex: 'f' | 'm' | null }>(
      `SELECT c.sex FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
        WHERE m.office_code = $1 AND m.status = 'active' ORDER BY m.holder_citizen_id LIMIT 1`,
      [office],
    );
    const sex = holder.rows[0]?.sex ?? undefined;
    const principalLabel = principalLabelFor(baseLabel, sex);
    const voice: ReplyVoice = {
      role: me.role,
      ...(isGuardTemperament(me.temperament) ? { temperament: me.temperament } : {}),
      principal: isPrincipal,
      principal_label: principalLabel,
      ...(sex ? { principal_sex: sex } : {}),
    };
    return { executorId, principal: isPrincipal, principalLabel, voice, ...(me.role === 'seguranca' ? { duty: 'guard' as const } : {}) };
  }

  /** Monta a comitiva do pedido aceito (mesma transação do turno). */
  async afterPlan(client: PoolClient, plan: DelegatedPlan): Promise<void> {
    const moves = (
      await client.query<{ id: string }>(
        `SELECT id FROM tasks WHERE id = ANY($1::uuid[]) AND is_movement AND assignee_citizen_id = $2 ORDER BY created_at, id`,
        [plan.taskIds, plan.executorId],
      )
    ).rows.map((r) => r.id);
    if (moves.length === 0) return;
    const staff = (
      await client.query<{ principal_office: string; role: string }>(
        `SELECT principal_office, role FROM gov_staff WHERE citizen_id = $1 AND valid_to IS NULL ORDER BY slot LIMIT 1`,
        [plan.npcId],
      )
    ).rows[0];
    const office = staff?.principal_office;
    if (!staff || !office) return;
    if (plan.npcId === plan.executorId) {
      // Chamada direta: só o motorista oficial, e só com o principal em exercício pedindo (outro patrão
      // do mesmo NPC, ou um segurança/chefe que não delegou, não monta comitiva).
      if (staff.role !== 'motorista') return;
      const principal = await client.query(
        `SELECT 1 FROM mandates WHERE office_code = $1 AND status = 'active' AND holder_citizen_id = $2 LIMIT 1`,
        [office, plan.requesterId],
      );
      if ((principal.rowCount ?? 0) === 0) return;
    }
    // O id deriva da decisão: reprocessar o mesmo turno não monta outra comitiva.
    const id = stableUuid(`motorcade:${plan.decisionId}`);
    if (((await client.query('SELECT 1 FROM motorcades WHERE id = $1', [id])).rowCount ?? 0) > 0) return;
    // Um pedido novo com a comitiva ativa (ex.: "agora me leva pro aeroporto") só estende a cadeia
    // que ela acompanha (só as tarefas que ainda não estão nela: reprocessar não estende de novo).
    // Uma comitiva em dissolving não conta: o pedido abre outra.
    const active = await client.query<{ id: string; state: MotorcadeRow['state']; added: number }>(
      `SELECT id, state, (SELECT count(*)::int FROM unnest($3::uuid[]) t WHERE t <> ALL (chain_task_ids)) AS added
         FROM motorcades WHERE leader_citizen_id = $1 AND state = ANY($2::text[]) FOR NO KEY UPDATE`,
      [plan.executorId, ESCORT_ACTIVE, moves],
    );
    if (active.rows[0]) {
      const m = active.rows[0];
      if (m.added > 0) {
        await client.query(
          `UPDATE motorcades SET chain_task_ids = chain_task_ids || ARRAY(SELECT t FROM unnest($2::uuid[]) t WHERE t <> ALL (chain_task_ids)),
                  updated_at = now() WHERE id = $1`,
          [m.id, moves],
        );
        await this.transition(client, m.id, null, m.state, m.state, `chain_extended:${m.added}`, plan.causedBy, plan.at);
      }
      return;
    }

    const rule = await currentEscortRule(client);
    // Sem regra no banco (seed antigo), a comitiva não tem linha de regra para apontar: nada a gravar.
    if (!rule) {
      this.deps.logger.warn({ caused_by: plan.causedBy }, 'escolta: gov_escort_rules vazia (rode o seed com --gov e a escolta ligada); motorista vai sem escolta');
      return;
    }
    const budget = await securityBudget(client, plan.at);
    let cars = escortCars(rule, budget.weekly_cents);
    let reason: string | null = cars === 0 ? 'no_budget' : null;
    if (cars > 0 && !this.supported) {
      cars = 0;
      reason = 'bridge_unsupported';
    }
    if (cars > 0) {
      // Seguranças que existem (vivos, com carro), ocupados ou não: os ocupados entram depois.
      const total = Number(
        (
          await client.query<{ n: string }>(
            `SELECT count(DISTINCT s.citizen_id) AS n FROM gov_staff s
               JOIN citizens c ON c.id = s.citizen_id AND c.status = 'alive'
               JOIN vehicles v ON v.owner_citizen_id = s.citizen_id AND v.state IN ('ok', 'damaged')
              WHERE s.principal_office = $1 AND s.role = 'seguranca' AND s.valid_to IS NULL`,
            [office],
          )
        ).rows[0]!.n,
      );
      if (cars > total) {
        cars = total;
        if (cars === 0) reason = 'no_guards';
      }
    }
    // Formação: a viatura e o segurança do carro oficial vão mesmo sem verba para SUVs.
    const extras = this.formation && this.supported ? await this.formationExtras(client, office) : 0;
    const state = cars + extras > 0 ? 'planned' : 'cancelled';
    // Task E: pedido feito a um segurança: a comitiva fica no nome do chefe do cargo.
    const chiefId =
      staff.role === 'chefe_seguranca'
        ? plan.npcId
        : ((
            await client.query<{ citizen_id: string }>(
              `SELECT citizen_id FROM gov_staff WHERE principal_office = $1 AND role = 'chefe_seguranca' AND valid_to IS NULL ORDER BY slot LIMIT 1`,
              [office],
            )
          ).rows[0]?.citizen_id ?? null);
    await client.query(
      `INSERT INTO motorcades (id, principal_office, leader_citizen_id, requester_citizen_id, chief_citizen_id, decision_id, chain_task_ids,
                               week, rules_id, budget_cents, cars, state, end_reason, caused_by, created_virtual, ended_virtual)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [id, office, plan.executorId, plan.requesterId, chiefId, plan.decisionId, moves, budget.week, rule.id, budget.weekly_cents,
        cars, state, state === 'cancelled' ? reason : null, plan.causedBy, plan.at, state === 'cancelled' ? plan.at : null],
    );
    await this.transition(client, id, null, null, state, reason ?? `cars:${cars}`, plan.causedBy, plan.at);
    if (cars + extras === 0) {
      this.deps.logger.info({ motorcade_id: id, reason, budget }, 'escolta: comitiva sem carros');
      return;
    }
    await this.allocate(client, { id, principal_office: office, cars }, [], plan.causedBy, plan.at);
    this.deps.logger.info({ motorcade_id: id, cars, budget, caused_by: plan.causedBy }, 'escolta: comitiva planejada');
  }

  // -------------------------------------------------------------------------
  // Ligação com ticks, resultados e o motor de tarefas
  // -------------------------------------------------------------------------

  register(opts: {
    ticks: TickRegistry;
    outbox: Pick<CommandOutbox, 'onResult'>;
    tasks: { registerSignalOwner(owner: (client: PoolClient, taskId: string) => Promise<boolean>): void };
  }): void {
    opts.ticks.register('fast', 'gov:escort', async (ctx) => {
      await this.advanceAll(ctx.client, ctx.virtualTime, ctx.causedBy, (c) => ctx.enqueueCommand(c));
    });
    for (const type of ['npc.materialize', 'npc.escort_follow', 'npc.dematerialize'] as const) {
      opts.outbox.onResult(type, 'gov.escort', (ctx) => this.onResult(ctx));
    }
    // O carro do motorista entrou no jogo: a comitiva forma no mesmo resultado, sem esperar o tick.
    opts.outbox.onResult('npc.materialize', 'gov.escort.leader', (ctx) => this.onLeaderResult(ctx));
    opts.tasks.registerSignalOwner(async (client, taskId) => {
      const r = await client.query('SELECT 1 FROM motorcade_members WHERE id = $1', [taskId]);
      return (r.rowCount ?? 0) > 0;
    });
  }

  /** Avança todas as comitivas vivas (uma passada do tick). */
  async advanceAll(client: PoolClient, vt: Date, causedBy: string, enqueue: (c: EnqueueInput) => void): Promise<void> {
    const { rows } = await client.query<MotorcadeRow>(
      `SELECT ${MOTORCADE_COLS} FROM motorcades WHERE state = ANY($1::text[]) ORDER BY created_at, id FOR NO KEY UPDATE`,
      [ESCORT_ALIVE],
    );
    for (const m of rows) await this.advance(client, m, vt, causedBy, enqueue);
  }

  /**
   * Um passo da comitiva. `leader`: posição do carro do motorista vinda do resultado ok do
   * npc.materialize dele (o motorista está no jogo agora, mesmo antes de o motor de tarefas gravar).
   */
  private async advance(
    client: PoolClient,
    m: MotorcadeRow,
    vt: Date,
    causedBy: string,
    enqueue: (c: EnqueueInput) => void,
    leader?: LeaderAt,
  ): Promise<void> {
    const chain = (
      await client.query<{ id: string; status: string; physical: string | null }>(
        `SELECT id, status, params->>'physical' AS physical FROM tasks WHERE id = ANY($1::uuid[])`,
        [m.chain_task_ids],
      )
    ).rows;
    const chainDone = chain.length === 0 || chain.every((t) => TERMINAL_TASK.has(t.status));
    // Sessão de corrida: tarefa aberta, ou o solicitante a bordo do carro do motorista (o PICKUP
    // conclui no embarque; a ida ao destino pode vir num pedido seguinte, que estende a cadeia).
    const sessionAlive = !chainDone || (await this.requesterAboard(client, m));
    const leaderUp = leader !== undefined || chain.some((t) => t.physical === 'materialized');
    const members = (
      await client.query<MemberRow>(`SELECT ${MEMBER_COLS} FROM motorcade_members WHERE motorcade_id = $1 ORDER BY slot FOR UPDATE`, [m.id])
    ).rows;
    let state = m.state;

    // Segurança que estava saindo de outra comitiva (ou ficou livre depois) entra agora.
    if (sessionAlive && this.missingSlots(m, members).length > 0 && (ESCORT_ACTIVE as readonly string[]).includes(state)) {
      await this.allocate(client, m, members, causedBy, vt);
    }

    if (state === 'planned') {
      if (!sessionAlive) {
        for (const mem of members) await this.setMember(client, m.id, mem, 'skipped', null, null, causedBy, vt);
        await this.setState(client, m.id, state, 'cancelled', 'chain_ended', causedBy, vt);
        return;
      }
      if (!leaderUp) return; // o motorista ainda não está no jogo
      const relevant = await this.requesterCitizenid(client, m);
      if (relevant !== 'ok') {
        for (const mem of members) await this.setMember(client, m.id, mem, 'skipped', null, null, causedBy, vt);
        await this.setState(client, m.id, state, 'cancelled', relevant, causedBy, vt);
        return;
      }
      state = await this.setState(client, m.id, state, 'forming', null, causedBy, vt);
    }

    if (state === 'forming' || state === 'following') {
      if (!sessionAlive) {
        state = await this.setState(client, m.id, state, 'dissolving', 'chain_ended', causedBy, vt);
      } else {
        const rule = await this.rule(client, m.rules_id);
        let spawn: SpawnContext | null | undefined;
        for (const mem of members) {
          if (mem.released) {
            // Liberado pelo teto da região: sai fora da vista (when_hidden) e a vaga fica com quem pediu.
            if (mem.status === 'pending') await this.setMember(client, m.id, mem, 'skipped', null, DENSITY_RELEASED, causedBy, vt);
            else if (NEEDS_DEMAT.has(mem.status)) await this.dematerialize(client, m.id, mem, enqueue, causedBy, vt, DENSITY_RELEASED);
            continue;
          }
          if (mem.status === 'pending') {
            // Sem o carro do motorista no jogo não há atrás de quem nascer: espera ele voltar.
            if (mem.waiting || !leaderUp) continue;
            spawn = spawn === undefined ? await this.spawnContext(client, m, leader) : spawn;
            if (spawn) await this.materialize(client, m.id, mem, spawn, enqueue, causedBy, vt);
          } else if (mem.status === 'materialized' && mem.kind === 'rider') {
            // Segurança no banco do passageiro do carro oficial: sem follow, vai com o carro. O carro
            // oficial saiu do mundo (viagem abstrata): sai também e volta quando o carro voltar.
            if (!leaderUp) await this.dematerialize(client, m.id, mem, enqueue, causedBy, vt, REGROUP);
            else if (state === 'forming') state = await this.setState(client, m.id, state, 'following', null, causedBy, vt);
          } else if (mem.status === 'materialized' && this.formation) {
            // Formação: quem vai à frente (viatura, SUV da frente) recebe o follow `ahead`; a SUV de trás
            // segue o líder. Todos presos ao líder (o carro oficial), sem esperar uns pelos outros.
            const pos = positionOf(mem.slot);
            const payload: CommandPayload<'npc.escort_follow'> = {
              citizen_id: mem.citizen_id,
              task_id: mem.id,
              leader_citizen_id: m.leader_citizen_id,
              follow_citizen_id: m.leader_citizen_id,
              distance_m: pos.gap ?? rule.follow_distance_m,
              timeout_s: ESCORT_FOLLOW_TIMEOUT_S,
              position: pos.position,
            };
            if (mem.kind === 'police') payload.lights = true;
            if (this.onFoot && mem.kind === 'suv') {
              const protect = await this.protectCitizenid(client, m);
              if (protect) payload.protect_citizenid = protect;
            }
            await this.send(client, m.id, mem, 'follow_sent', { type: 'npc.escort_follow', payload, causedBy: `motorcade:${m.id}` }, enqueue, causedBy, vt);
            if (state === 'forming') state = await this.setState(client, m.id, state, 'following', null, causedBy, vt);
          } else if (mem.status === 'materialized') {
            // Comboio: o 1º segue o líder; o 2º segue o 1º enquanto ele existe. Com o 1º ainda nascendo,
            // o 2º espera o resultado dele (que avança a comitiva na hora) para não furar a fila.
            const ahead = members.find((o) => o.slot === mem.slot - 1);
            if (ahead && ahead.status === 'materialize_sent' && !ahead.released) continue;
            const follow = ahead && (ahead.status === 'materialized' || ahead.status === 'follow_sent') ? ahead.citizen_id : m.leader_citizen_id;
            const payload: CommandPayload<'npc.escort_follow'> = {
              citizen_id: mem.citizen_id,
              task_id: mem.id,
              leader_citizen_id: m.leader_citizen_id,
              follow_citizen_id: follow,
              distance_m: rule.follow_distance_m,
              timeout_s: ESCORT_FOLLOW_TIMEOUT_S,
            };
            // Task E: com a flag e a capacidade `guards`, o segurança desce e protege o governador a pé.
            if (this.onFoot) {
              const protect = await this.protectCitizenid(client, m);
              if (protect) payload.protect_citizenid = protect;
            }
            await this.send(client, m.id, mem, 'follow_sent', { type: 'npc.escort_follow', payload, causedBy: `motorcade:${m.id}` }, enqueue, causedBy, vt);
            if (state === 'forming') state = await this.setState(client, m.id, state, 'following', null, causedBy, vt);
          } else if (mem.status === 'follow_ended') {
            // Ficou para trás ou o líder saiu do mundo: sai fora da vista para reagrupar (volta pendente).
            const regroup = REJOIN_DETAILS.has(mem.last_detail ?? '') && (await this.countDetail(client, mem.id, 'rejoin')) < ESCORT_REJOIN_MAX;
            await this.dematerialize(client, m.id, mem, enqueue, causedBy, vt, regroup ? REGROUP : null);
          }
        }
      }
    }

    if (state === 'dissolving') {
      for (const mem of members) {
        if (mem.status === 'pending') await this.setMember(client, m.id, mem, 'skipped', null, null, causedBy, vt);
        else if (NEEDS_DEMAT.has(mem.status)) await this.dematerialize(client, m.id, mem, enqueue, causedBy, vt);
      }
      if (members.every((mem) => FINAL_MEMBER.has(mem.status))) {
        await this.setState(client, m.id, state, 'dissolved', null, causedBy, vt);
      }
    }
  }

  /**
   * Resultado do npc.materialize de um motorista com comitiva ativa (o carro dele entrou no jogo):
   * avança a comitiva na hora, com a posição do resultado. Vale só o materialize mais recente da
   * tarefa (um antigo, substituído, não move nada). Não depende da ordem dos handlers: o resultado
   * ok já diz que o carro existe, gravado ou não pelo motor de tarefas.
   */
  async onLeaderResult(ctx: CommandResultContext): Promise<void> {
    if (ctx.reconciliation || ctx.result.status !== 'ok') return;
    const cmd = (
      await ctx.client.query<{ task_id: string | null; k: string | null; latest: boolean }>(
        `SELECT b.task_id, b.idempotency_key AS k,
                NOT EXISTS (SELECT 1 FROM bridge_commands o WHERE o.task_id = b.task_id AND o.type = 'npc.materialize' AND o.seq > b.seq) AS latest
           FROM bridge_commands b WHERE b.id = $1`,
        [ctx.command.id],
      )
    ).rows[0];
    if (!cmd?.task_id || cmd.k?.startsWith('escort:') || !cmd.latest) return;
    const citizenId = (ctx.command.payload as { citizen_id?: string }).citizen_id;
    if (!citizenId) return;
    const m = (
      await ctx.client.query<MotorcadeRow>(
        `SELECT ${MOTORCADE_COLS} FROM motorcades
          WHERE leader_citizen_id = $1 AND $2::uuid = ANY(chain_task_ids) AND state = ANY($3::text[])
          ORDER BY created_at DESC LIMIT 1 FOR NO KEY UPDATE`,
        [citizenId, cmd.task_id, ESCORT_ACTIVE],
      )
    ).rows[0];
    if (!m) return;
    const data = ctx.result.data as { coords?: unknown; heading?: unknown };
    const leader: LeaderAt = {
      coords: validXyz(data.coords) ? { x: data.coords.x, y: data.coords.y, z: data.coords.z } : null,
      heading: typeof data.heading === 'number' && Number.isFinite(data.heading) ? data.heading : null,
    };
    await this.kick(ctx, m, `command:${ctx.command.id}`, leader);
  }

  /**
   * Avança a comitiva dentro de um resultado. Os comandos vão para `ctx.enqueueCommand`, que
   * os grava no fim da transação, depois de todos os handlers: a trava de `seq` vem sempre
   * depois das travas da comitiva, na mesma ordem do tick.
   */
  private async kick(ctx: CommandResultContext, m: MotorcadeRow, cause: string, leader?: LeaderAt): Promise<void> {
    const cur = (await ctx.client.query<MotorcadeRow>(`SELECT ${MOTORCADE_COLS} FROM motorcades WHERE id = $1`, [m.id])).rows[0];
    if (!cur || !(ESCORT_ALIVE as readonly string[]).includes(cur.state)) return;
    await this.advance(ctx.client, cur, await this.deps.clock.peek(ctx.client), cause, (c) => ctx.enqueueCommand(c), leader);
  }

  /** Resultado de um comando de carro de escolta (casado pela chave do comando corrente). */
  async onResult(ctx: CommandResultContext): Promise<void> {
    const key = (
      await ctx.client.query<{ k: string | null }>('SELECT idempotency_key AS k FROM bridge_commands WHERE id = $1', [ctx.command.id])
    ).rows[0]?.k;
    if (!key?.startsWith('escort:')) return;
    // Mesma ordem de travas do tick: comitiva, depois membro.
    const ref = (await ctx.client.query<{ m: string }>('SELECT motorcade_id AS m FROM motorcade_members WHERE cmd_key = $1', [key])).rows[0];
    if (!ref) return; // comando antigo (substituído): nada muda
    const m = (
      await ctx.client.query<MotorcadeRow>(`SELECT ${MOTORCADE_COLS} FROM motorcades WHERE id = $1 FOR NO KEY UPDATE`, [ref.m])
    ).rows[0]!;
    const mem = (await ctx.client.query<MemberRow>(`SELECT ${MEMBER_COLS} FROM motorcade_members WHERE cmd_key = $1 FOR UPDATE`, [key])).rows[0];
    if (!mem) return;
    const vt = await this.deps.clock.peek(ctx.client);
    const cause = `command:${ctx.command.id}`;
    const { status, detail } = ctx.result;
    if (ctx.reconciliation) {
      if (ctx.command.type === 'npc.materialize' && status === 'ok' && mem.status === 'gone') await this.reconcileSpawn(ctx.client, m, mem, cause, vt);
      return;
    }
    const active = m.state === 'forming' || m.state === 'following';
    switch (ctx.command.type) {
      case 'npc.materialize':
        if (mem.status !== 'materialize_sent') return;
        if (status === 'rejected' && detail === 'capacity') {
          // Teto global da ponte (rede de segurança): o carro espera e tenta de novo, sem sair da comitiva.
          await this.setMember(ctx.client, m.id, mem, 'pending', null, 'bridge_capacity', cause, vt);
          await ctx.client.query(`UPDATE motorcade_members SET retry_at = now() + make_interval(secs => $2) WHERE id = $1`, [mem.id, ESCORT_CAPACITY_RETRY_S]);
          break;
        }
        if (BOARD_RETRY.has(detail ?? '')) {
          // O segurança do carro oficial não pôde sentar agora (o carro à vista, com o governador a
          // bordo): tenta de novo com espera que dobra a cada recusa seguida (30, 60, 120, 240, 300 s),
          // em vez de repetir a cada ~45 s a corrida inteira.
          const delay = boardRetryS(await this.boardRefusals(ctx.client, mem.id));
          await this.setMember(ctx.client, m.id, mem, 'pending', null, detail, cause, vt);
          await ctx.client.query(`UPDATE motorcade_members SET retry_at = now() + make_interval(secs => $2) WHERE id = $1`, [mem.id, delay]);
          break;
        }
        await this.setMember(ctx.client, m.id, mem, status === 'ok' ? 'materialized' : 'gone', null, detail, cause, vt);
        break;
      case 'npc.escort_follow':
        if (mem.status !== 'follow_sent' || detail === 'superseded') return;
        if (detail === 'deadline' && active && (await this.countDetail(ctx.client, mem.id, 'follow_renewed')) < ESCORT_FOLLOW_MAX_RENEWALS) {
          // Prazo do comando com a sessão viva (corrida longa): o carro segue no mundo e o follow é renovado.
          await this.setMember(ctx.client, m.id, mem, 'materialized', null, 'follow_renewed', cause, vt);
          break;
        }
        if (
          LEADER_MISSING.has(detail ?? '') &&
          active &&
          (await this.leaderInWorld(ctx.client, m)) &&
          (await this.countDetail(ctx.client, mem.id, 'follow_retry')) < ESCORT_FOLLOW_RETRIES
        ) {
          // A ponte não achou o líder, mas o motor ainda o tem no jogo (troca de comando, posse migrando):
          // o follow vai de novo, preso ao mesmo carro (pelo citizen_id do motorista).
          await this.setMember(ctx.client, m.id, mem, 'materialized', null, 'follow_retry', cause, vt);
          break;
        }
        await this.setMember(ctx.client, m.id, mem, 'follow_ended', null, detail ?? status, cause, vt);
        break;
      case 'npc.dematerialize':
        if (mem.status !== 'dematerialize_sent') return;
        if (status === 'ok') {
          if (active && !mem.released && mem.last_detail === REGROUP) {
            // Saiu da vista para reagrupar: volta pendente e nasce de novo atrás do líder, depois
            // de uma espera que cresce a cada volta (rejoinDelayS).
            const delay = rejoinDelayS(await this.countDetail(ctx.client, mem.id, 'rejoin'));
            await this.setMember(ctx.client, m.id, mem, 'pending', null, 'rejoin', cause, vt);
            await ctx.client.query(`UPDATE motorcade_members SET retry_at = now() + make_interval(secs => $2) WHERE id = $1`, [mem.id, delay]);
          } else {
            await this.setMember(ctx.client, m.id, mem, 'gone', null, detail, cause, vt);
          }
        } else if (detail === 'passenger_aboard' && (await this.countDetail(ctx.client, mem.id, 'passenger_aboard')) < ESCORT_PASSENGER_RETRIES) {
          // Jogador a bordo no prazo: o carro segue no mundo, parado. Como um fim de comboio, o membro
          // volta a follow_ended e outro dematerialize sai (o segurança continua ocupado).
          await this.setMember(ctx.client, m.id, mem, 'follow_ended', null, 'passenger_aboard', cause, vt);
        } else {
          // A ponte não apagou (prazo, ou jogador a bordo além dos reenvios): o TTL de segurança dela limpa depois.
          await this.setMember(ctx.client, m.id, mem, 'lost', null, detail ?? status, cause, vt);
          await this.alert(ctx.client, 'gov.escort_lost', cause, { motorcade_id: m.id, member_id: mem.id, detail: detail ?? status });
        }
        break;
      default:
        return;
    }
    // O próximo passo sai no próprio resultado (follow logo depois do materialize, renovação,
    // reagrupamento, dissolução), sem esperar o tick.
    await this.kick(ctx, m, cause);
  }

  /** O motorista está no jogo agora (alguma tarefa da cadeia com o carro materializado). */
  private async leaderInWorld(client: PoolClient, m: MotorcadeRow): Promise<boolean> {
    const r = await client.query(`SELECT 1 FROM tasks WHERE id = ANY($1::uuid[]) AND params->>'physical' = 'materialized' LIMIT 1`, [
      m.chain_task_ids,
    ]);
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * O solicitante está a bordo do carro do motorista (último embarque/desembarque dele, pelos
   * npc.entity.state do líder; uma desmaterialização do líder encerra a leitura).
   */
  private async requesterAboard(client: PoolClient, m: MotorcadeRow): Promise<boolean> {
    const q = (await client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [m.requester_citizen_id])).rows[0]?.q;
    if (!q) return false;
    const { rows } = await client.query<{ state: string; q: string | null }>(
      `SELECT payload->>'state' AS state, payload->>'citizenid' AS q FROM world_events
        WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1
          AND payload->>'state' IN ('player_entered_vehicle', 'player_left_vehicle', 'dematerialized')
        ORDER BY ingest_seq DESC LIMIT 50`,
      [m.leader_citizen_id],
    );
    for (const e of rows) {
      if (e.state === 'dematerialized') return false;
      // Sem citizenid no evento (ponte antiga): só o solicitante embarca no carro da corrida dele.
      if (e.q !== null && e.q !== q) continue;
      return e.state === 'player_entered_vehicle';
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Ajudantes
  // -------------------------------------------------------------------------

  /**
   * Reconciliação tardia: o motor deu o npc.materialize por incerto (membro gone) e a ponte disse
   * ok depois. O carro existe: o membro volta a precisar de dematerialize. Se a comitiva já tinha
   * acabado, ela reabre em dissolving para o tick mandar o dematerialize e liberar o segurança.
   * Se o segurança já está em outra comitiva, fica lost com alerta (o TTL da ponte recolhe).
   */
  private async reconcileSpawn(client: PoolClient, m: MotorcadeRow, mem: MemberRow, cause: string, vt: Date): Promise<void> {
    const busy = await client.query(
      `SELECT 1 FROM motorcade_members WHERE citizen_id = $1 AND id <> $2 AND status NOT IN ('gone', 'skipped', 'lost') LIMIT 1`,
      [mem.citizen_id, mem.id],
    );
    if ((busy.rowCount ?? 0) > 0) {
      await this.setMember(client, m.id, mem, 'lost', null, 'reconciled_busy', cause, vt);
      await this.alert(client, 'gov.escort_lost', cause, { motorcade_id: m.id, member_id: mem.id, detail: 'reconciled_busy' });
      return;
    }
    await this.setMember(client, m.id, mem, 'follow_ended', null, 'reconciled', cause, vt);
    if (m.state === 'dissolved' || m.state === 'cancelled') await this.setState(client, m.id, m.state, 'dissolving', 'reconciled', cause, vt);
  }

  /** Quantas transições do membro tiveram este detalhe (renovações do comboio, reenvios do dematerialize). */
  /** Recusas seguidas do embarque do segurança do carro oficial (desde a última vez que ele nasceu). */
  private async boardRefusals(client: PoolClient, memberId: string): Promise<number> {
    const r = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM motorcade_transitions
        WHERE member_id = $1 AND detail = ANY($2::text[])
          AND id > coalesce((SELECT max(id) FROM motorcade_transitions WHERE member_id = $1 AND to_state = 'materialized'), 0)`,
      [memberId, [...BOARD_RETRY]],
    );
    return r.rows[0]?.n ?? 0;
  }

  private async countDetail(client: PoolClient, memberId: string, detail: string): Promise<number> {
    const r = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM motorcade_transitions WHERE member_id = $1 AND detail = $2`,
      [memberId, detail],
    );
    return r.rows[0]?.n ?? 0;
  }

  /** Aloca seguranças livres até `m.cars` membros (slots seguintes), sob a trava de alocação. */
  private async allocate(
    client: PoolClient,
    m: Pick<MotorcadeRow, 'id' | 'principal_office' | 'cars'>,
    members: MemberRow[],
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    if (this.formation) return this.allocateFormation(client, m, members, causedBy, vt);
    const want = m.cars - members.length;
    if (want <= 0) return;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:escort:guards'))`);
    const free = (
      await client.query<{ citizen_id: string; vehicle_id: string }>(
        `SELECT DISTINCT ON (s.slot) s.citizen_id, v.id AS vehicle_id
           FROM gov_staff s
           JOIN citizens c ON c.id = s.citizen_id AND c.status = 'alive'
           JOIN vehicles v ON v.owner_citizen_id = s.citizen_id AND v.state IN ('ok', 'damaged')
          WHERE s.principal_office = $1 AND s.role = 'seguranca' AND s.valid_to IS NULL
            AND NOT EXISTS (SELECT 1 FROM motorcade_members mm WHERE mm.citizen_id = s.citizen_id
                              AND (mm.motorcade_id = $3 OR mm.status NOT IN ('gone', 'skipped', 'lost')))
          ORDER BY s.slot, v.created_at, v.id
          LIMIT $2`,
        [m.principal_office, want, m.id],
      )
    ).rows;
    for (const [i, g] of free.entries()) {
      const slot = members.length + 1;
      const row: MemberRow = {
        id: stableUuid(`motorcade:${m.id}:slot:${slot}`),
        motorcade_id: m.id,
        slot,
        kind: 'suv',
        citizen_id: g.citizen_id,
        vehicle_id: g.vehicle_id,
        status: 'pending',
        cmd_key: null,
        step: 0,
        last_detail: null,
        waiting: false,
        released: false,
      };
      await client.query(
        `INSERT INTO motorcade_members (id, motorcade_id, slot, citizen_id, vehicle_id, status) VALUES ($1, $2, $3, $4, $5, 'pending')`,
        [row.id, m.id, slot, g.citizen_id, g.vehicle_id],
      );
      await this.transition(client, m.id, row.id, null, 'pending', i === 0 && members.length > 0 ? 'joined_late' : null, causedBy, vt);
      members.push(row);
    }
  }

  /** Slots da formação que ainda não têm membro (sem formação: carros que faltam). */
  private missingSlots(m: Pick<MotorcadeRow, 'cars'>, members: MemberRow[]): number[] {
    if (!this.formation) return members.length < m.cars ? [members.length + 1] : [];
    const have = new Set(members.map((x) => x.slot));
    return formationSlots(m.cars).filter((s) => !have.has(s));
  }

  /** Quantos dos extras da formação (viatura, segurança no oficial) têm gente cadastrada. */
  private async formationExtras(client: PoolClient, office: string): Promise<number> {
    const r = await client.query<{ pm: boolean; rider: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM gov_staff s JOIN citizens c ON c.id = s.citizen_id AND c.status = 'alive'
                       JOIN vehicles v ON v.owner_citizen_id = s.citizen_id AND v.state IN ('ok', 'damaged')
                      WHERE s.principal_office = $1 AND s.role = 'policial_escolta' AND s.valid_to IS NULL) AS pm,
              EXISTS (SELECT 1 FROM gov_staff s JOIN citizens c ON c.id = s.citizen_id AND c.status = 'alive'
                      WHERE s.principal_office = $1 AND s.role = 'seguranca' AND s.valid_to IS NULL
                        AND NOT EXISTS (SELECT 1 FROM vehicles v WHERE v.owner_citizen_id = s.citizen_id)) AS rider`,
      [office],
    );
    const row = r.rows[0]!;
    return (row.pm ? 1 : 0) + (row.rider ? 1 : 0);
  }

  /**
   * Alocação da formação (sob a trava de alocação): para cada slot que falta, o motorista (com carro)
   * e os ocupantes livres. Segurança ou PM em comitiva viva (como membro ou ocupante) não entra. Slot
   * sem motorista livre fica para o próximo passo (entra quando alguém ficar livre).
   */
  private async allocateFormation(
    client: PoolClient,
    m: Pick<MotorcadeRow, 'id' | 'principal_office' | 'cars'>,
    members: MemberRow[],
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    const missing = this.missingSlots(m, members);
    if (missing.length === 0) return;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:escort:guards'))`);
    const { rows } = await client.query<{ citizen_id: string; role: string; vehicle_id: string | null }>(
      `SELECT s.citizen_id, s.role,
              (SELECT v.id FROM vehicles v WHERE v.owner_citizen_id = s.citizen_id AND v.state IN ('ok', 'damaged')
                ORDER BY v.created_at, v.id LIMIT 1) AS vehicle_id
         FROM gov_staff s
         JOIN citizens c ON c.id = s.citizen_id AND c.status = 'alive'
        WHERE s.principal_office = $1 AND s.role IN ('seguranca', 'policial_escolta') AND s.valid_to IS NULL
          AND NOT EXISTS (SELECT 1 FROM motorcade_members mm WHERE mm.citizen_id = s.citizen_id
                            AND (mm.motorcade_id = $2 OR mm.status NOT IN ('gone', 'skipped', 'lost')))
          AND NOT EXISTS (SELECT 1 FROM motorcade_crew cr JOIN motorcade_members mm ON mm.id = cr.member_id
                           WHERE cr.citizen_id = s.citizen_id AND (mm.motorcade_id = $2 OR mm.status NOT IN ('gone', 'skipped', 'lost')))
        ORDER BY s.slot, s.citizen_id`,
      [m.principal_office, m.id],
    );
    // Quem tem carro dirige; quem não tem vai sentado (os PMs só na viatura).
    const pool = {
      guardDrivers: rows.filter((r) => r.role === 'seguranca' && r.vehicle_id),
      guardSeats: rows.filter((r) => r.role === 'seguranca' && !r.vehicle_id),
      pmDrivers: rows.filter((r) => r.role === 'policial_escolta' && r.vehicle_id),
      pmSeats: rows.filter((r) => r.role === 'policial_escolta' && !r.vehicle_id),
    };
    for (const slot of missing) {
      const kind = kindOfSlot(slot);
      const driver = kind === 'police' ? pool.pmDrivers.shift() : kind === 'suv' ? pool.guardDrivers.shift() : pool.guardSeats.shift();
      if (!driver) continue;
      const seats = CREW_SEATS[kind];
      const crew: Array<{ citizen_id: string; seat: number }> = [];
      for (const seat of seats) {
        const c = kind === 'police' ? pool.pmSeats.shift() : pool.guardSeats.shift();
        if (c) crew.push({ citizen_id: c.citizen_id, seat });
      }
      const row: MemberRow = {
        id: stableUuid(`motorcade:${m.id}:slot:${slot}`),
        motorcade_id: m.id,
        slot,
        kind,
        citizen_id: driver.citizen_id,
        vehicle_id: kind === 'rider' ? null : driver.vehicle_id,
        status: 'pending',
        cmd_key: null,
        step: 0,
        last_detail: null,
        waiting: false,
        released: false,
      };
      await client.query(
        `INSERT INTO motorcade_members (id, motorcade_id, slot, kind, citizen_id, vehicle_id, status) VALUES ($1, $2, $3, $4, $5, $6, 'pending')`,
        [row.id, m.id, slot, kind, row.citizen_id, row.vehicle_id],
      );
      for (const c of crew) {
        await client.query(`INSERT INTO motorcade_crew (member_id, citizen_id, seat) VALUES ($1, $2, $3)`, [row.id, c.citizen_id, c.seat]);
      }
      await this.transition(client, m.id, row.id, null, 'pending', `${kind}:crew:${crew.length}`, causedBy, vt);
      members.push(row);
    }
    members.sort((a, b) => a.slot - b.slot);
  }

  /** citizenid do Qbox do solicitante: 'ok', ou o motivo para cancelar. */
  private async requesterCitizenid(client: PoolClient, m: MotorcadeRow): Promise<'ok' | 'requester_unknown' | 'requester_invalid'> {
    const q = (await client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [m.requester_citizen_id])).rows[0]?.q;
    if (!q) return 'requester_unknown';
    return CITIZENID_RE.test(q) ? 'ok' : 'requester_invalid';
  }

  /** citizenid do Qbox do principal protegido a pé (o solicitante da comitiva); null se inválido. */
  private async protectCitizenid(client: PoolClient, m: MotorcadeRow): Promise<string | null> {
    const q = (await client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [m.requester_citizen_id])).rows[0]?.q;
    return q && CITIZENID_RE.test(q) ? q : null;
  }

  /**
   * Posição e direção do líder e jogador relevante para materializar; null se ainda não dá. A
   * posição do resultado do materialize do motorista (`leader`) vale mais que a última gravada.
   */
  private async spawnContext(client: PoolClient, m: MotorcadeRow, leader?: LeaderAt): Promise<SpawnContext | null> {
    const q = (await client.query<{ q: string | null }>('SELECT qbox_citizenid AS q FROM citizens WHERE id = $1', [m.requester_citizen_id])).rows[0]?.q;
    if (!q || !CITIZENID_RE.test(q)) return null;
    const at = leader?.coords ? { coords: leader.coords, heading: leader.heading } : await this.leaderPosition(client, m);
    return at ? { leader: at.coords, heading: at.heading, citizenid: q } : null;
  }

  /** Pede o carro pelo teto físico da região; sem vaga, o membro fica pendente (adiado). */
  private async materialize(
    client: PoolClient,
    motorcadeId: string,
    mem: MemberRow,
    spawn: SpawnContext,
    enqueue: (c: EnqueueInput) => void,
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    // Atrás do líder, na fila: o 1º carro mais perto, o 2º atrás dele (a ponte procura o ponto
    // escondido mais perto desta âncora, fora da vista do jogador).
    const anchor = this.formation
      ? formationAnchor(spawn.leader, spawn.heading, SPAWN_OFFSET_M[mem.slot] ?? 0)
      : escortSpawnAnchor(spawn.leader, spawn.heading, mem.slot);
    if (this.deps.density) {
      const gate = await this.deps.density.admit(
        client,
        {
          taskId: mem.id,
          citizenId: mem.citizen_id,
          at: anchor,
          priority: escortRequestPriority(mem.citizen_id),
          vt,
        },
        causedBy,
      );
      if (!gate.admitted) {
        if (mem.last_detail !== 'region_density_cap') await this.setMember(client, motorcadeId, mem, 'pending', null, 'region_density_cap', causedBy, vt);
        return;
      }
    }
    const pedModel = mem.kind === 'police' ? ESCORT_POLICE_PED_MODEL : GUARD_PED_MODEL;
    const payload: CommandPayload<'npc.materialize'> = {
      citizen_id: mem.citizen_id,
      task_id: mem.id,
      ped_model: pedModel,
      relevant_citizenid: spawn.citizenid,
      coords: anchor,
      heading: spawn.heading ?? 0,
    };
    if (mem.kind === 'rider') {
      // nasce sentado no carro oficial (a ponte só cria com ele fora da vista)
      payload.board_citizen_id = (await client.query<{ l: string }>('SELECT leader_citizen_id AS l FROM motorcades WHERE id = $1', [motorcadeId])).rows[0]!.l;
      payload.board_seat = RIDER_SEAT;
    } else {
      const v = (await client.query<{ model: string; plate: string }>('SELECT model, plate FROM vehicles WHERE id = $1', [mem.vehicle_id])).rows[0];
      if (!v) {
        await this.setMember(client, motorcadeId, mem, 'skipped', null, 'vehicle_missing', causedBy, vt);
        return;
      }
      payload.vehicle = { model: v.model, plate: v.plate };
      const crew = (
        await client.query<{ citizen_id: string; seat: number }>('SELECT citizen_id, seat FROM motorcade_crew WHERE member_id = $1 ORDER BY seat', [mem.id])
      ).rows;
      if (crew.length > 0) payload.crew = crew.map((c) => ({ citizen_id: c.citizen_id, ped_model: pedModel, seat: c.seat }));
    }
    await client.query('UPDATE motorcade_members SET anchor = $2::jsonb, retry_at = NULL WHERE id = $1', [mem.id, JSON.stringify(anchor)]);
    await this.send(client, motorcadeId, mem, 'materialize_sent', { type: 'npc.materialize', payload, causedBy: `motorcade:${motorcadeId}` }, enqueue, causedBy, vt);
  }

  /** Última posição física (e direção) do líder numa tarefa da cadeia, ou a âncora de materialização. */
  private async leaderPosition(client: PoolClient, m: MotorcadeRow): Promise<{ coords: Xyz; heading: number | null } | null> {
    const ev = await client.query<{ c: Xyz; h: unknown }>(
      `SELECT payload->'coords' AS c, payload->'heading' AS h FROM world_events
        WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 AND payload->>'task_id' = ANY($2::text[])
        ORDER BY ingest_seq DESC LIMIT 1`,
      [m.leader_citizen_id, m.chain_task_ids],
    );
    const c = ev.rows[0]?.c;
    const h = ev.rows[0]?.h;
    if (validXyz(c)) return { coords: { x: c.x, y: c.y, z: c.z }, heading: typeof h === 'number' && Number.isFinite(h) ? h : null };
    const t = await client.query<{ a: Xyz | null }>(
      `SELECT params->'materialize_anchor' AS a FROM tasks
        WHERE id = ANY($1::uuid[]) AND params->>'physical' = 'materialized' ORDER BY created_at DESC LIMIT 1`,
      [m.chain_task_ids],
    );
    const a = t.rows[0]?.a;
    return validXyz(a) ? { coords: { x: a.x, y: a.y, z: a.z }, heading: null } : null;
  }

  private async rule(client: PoolClient, id: string): Promise<EscortRule> {
    const { rows } = await client.query<{ a: string; b: string; d: number }>(
      `SELECT threshold_a_cents AS a, threshold_b_cents AS b, follow_distance_m AS d FROM gov_escort_rules WHERE id = $1`,
      [id],
    );
    const r = rows[0]!;
    return { id: Number(id), threshold_a_cents: Number(r.a), threshold_b_cents: Number(r.b), follow_distance_m: r.d };
  }

  private async dematerialize(
    client: PoolClient,
    motorcadeId: string,
    mem: MemberRow,
    enqueue: (c: EnqueueInput) => void,
    causedBy: string,
    vt: Date,
    detail: string | null = null,
  ): Promise<void> {
    const payload: CommandPayload<'npc.dematerialize'> = {
      citizen_id: mem.citizen_id,
      task_id: mem.id,
      mode: 'when_hidden',
      timeout_s: ESCORT_DEMATERIALIZE_TIMEOUT_S,
    };
    await this.send(client, motorcadeId, mem, 'dematerialize_sent', { type: 'npc.dematerialize', payload, causedBy: `motorcade:${motorcadeId}` }, enqueue, causedBy, vt, detail);
  }

  /** Enfileira o comando (chave escort:<membro>:<passo>:<tipo>) e grava o novo estado do membro. */
  private async send(
    client: PoolClient,
    motorcadeId: string,
    mem: MemberRow,
    status: string,
    cmd: Omit<EnqueueInput, 'idempotencyKey'>,
    enqueue: (c: EnqueueInput) => void,
    causedBy: string,
    vt: Date,
    detail: string | null = null,
  ): Promise<void> {
    const step = mem.step + 1;
    const key = `escort:${mem.id}:${step}:${cmd.type}`;
    enqueue({ ...cmd, idempotencyKey: key } as EnqueueInput);
    await this.setMember(client, motorcadeId, mem, status, { key, step }, detail, causedBy, vt);
  }

  private async setMember(
    client: PoolClient,
    motorcadeId: string,
    mem: MemberRow,
    status: string,
    cmd: { key: string; step: number } | null,
    detail: string | null,
    causedBy: string,
    vt: Date,
  ): Promise<void> {
    const from = mem.status;
    await client.query(
      `UPDATE motorcade_members
          SET status = $2, cmd_key = coalesce($3, cmd_key), step = coalesce($4, step), last_detail = coalesce($5, last_detail), updated_at = now()
        WHERE id = $1`,
      [mem.id, status, cmd?.key ?? null, cmd?.step ?? null, detail],
    );
    mem.status = status;
    if (detail) mem.last_detail = detail;
    if (cmd) {
      mem.cmd_key = cmd.key;
      mem.step = cmd.step;
    }
    await this.transition(client, motorcadeId, mem.id, from, status, detail, causedBy, vt);
  }

  private async setState(client: PoolClient, id: string, from: MotorcadeRow['state'], to: MotorcadeRow['state'], reason: string | null, causedBy: string, vt: Date): Promise<MotorcadeRow['state']> {
    const ended = to === 'dissolved' || to === 'cancelled';
    await client.query(
      `UPDATE motorcades SET state = $2, end_reason = coalesce($3, end_reason), ended_virtual = $4, updated_at = now() WHERE id = $1`,
      [id, to, reason, ended ? vt : null],
    );
    await this.transition(client, id, null, from, to, reason, causedBy, vt);
    if (ended) this.deps.logger.info({ motorcade_id: id, state: to, reason, caused_by: causedBy }, 'escolta: comitiva encerrada');
    return to;
  }

  private async transition(client: PoolClient, motorcadeId: string, memberId: string | null, from: string | null, to: string, detail: string | null, causedBy: string, vt: Date): Promise<void> {
    await client.query(
      `INSERT INTO motorcade_transitions (motorcade_id, member_id, from_state, to_state, detail, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [motorcadeId, memberId, from, to, detail, causedBy, vt],
    );
  }

  private async alert(client: PoolClient, kind: string, cause: string, detail: Record<string, unknown>): Promise<void> {
    await client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ($1, 'warning', $2, $3::jsonb)`, [kind, cause, JSON.stringify(detail)]);
  }
}

/**
 * Prioridade do pedido de vaga de um carro de escolta: tarefa de jogador, mas sem distância (= a pior
 * entre as de jogador). Assim o pedido nunca passa à frente de um carro de escolta já no mundo (da
 * mesma comitiva ou de outra), qualquer que seja o citizenId; com distância 0 dos dois lados, o
 * desempate por citizenId tiraria um carro vivo do teto.
 */
export function escortRequestPriority(citizenId: string): PhysicalPriority {
  return { playerTask: true, sliceProtagonist: false, distanceM: null, citizenId };
}

/** Prioridade de um carro de escolta no mundo (ocupante do teto). */
export function escortOccupantPriority(citizenId: string): PhysicalPriority {
  return { playerTask: true, sliceProtagonist: false, distanceM: 0, citizenId };
}

/** Posição do carro do motorista (coords null: ainda sem posição no resultado) e direção (graus do GTA). */
interface LeaderAt {
  coords: Xyz | null;
  heading: number | null;
}

interface SpawnContext {
  leader: Xyz;
  heading: number | null;
  citizenid: string;
}

/** Detalhe do dematerialize de um carro que sai da vista para reagrupar (volta pendente). */
const REGROUP = 'regroup';

/**
 * Âncora de materialização do carro de escolta na posição `slot` da fila (1, 2...): a
 * ESCORT_SPAWN_BEHIND_M * slot metros atrás do líder, pela direção do carro dele (heading do GTA:
 * 0 = norte, anti-horário; frente = (-sen h, cos h)). Sem direção, a própria posição do líder.
 */
export function escortSpawnAnchor(leader: Xyz, heading: number | null | undefined, slot: number): Xyz {
  if (heading === null || heading === undefined || !Number.isFinite(heading)) return { x: leader.x, y: leader.y, z: leader.z };
  const h = (heading * Math.PI) / 180;
  const back = ESCORT_SPAWN_BEHIND_M * Math.max(1, slot);
  const round = (v: number) => Math.round(v * 100) / 100;
  return { x: round(leader.x + Math.sin(h) * back), y: round(leader.y - Math.cos(h) * back), z: leader.z };
}

function validXyz(c: unknown): c is Xyz {
  const p = c as Partial<Xyz> | null | undefined;
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

/**
 * Os carros de escolta no teto físico por região (ponto de extensão PhysicalAmbient de
 * src/tasks/density.ts): cada membro com entidade pedida, existente ou saindo ocupa uma vaga na
 * região da última posição dele (npc.entity.state) ou da âncora do materialize. Prioridade de
 * tarefa com jogador. Quando o teto pede a vaga para algo mais importante, `release` marca o carro
 * (`released_at`) e o próximo tick da comitiva manda o npc.dematerialize when_hidden (fora da vista);
 * o membro não volta nesta comitiva. A marca é idempotente.
 */
export class EscortOccupants implements PhysicalAmbient {
  constructor(private readonly regionOf: (p: Xyz) => string) {}

  async occupants(client: Queryable, region: string | null): Promise<AmbientOccupant[]> {
    const { rows } = await client.query<{ citizen_id: string; anchor: Xyz | null; pos: Xyz | null }>(
      `SELECT mm.citizen_id, mm.anchor,
              (SELECT w.payload->'coords' FROM world_events w
                WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = mm.citizen_id::text AND w.payload->>'task_id' = mm.id::text
                ORDER BY w.ingest_seq DESC LIMIT 1) AS pos
         FROM motorcade_members mm WHERE mm.status = ANY($1::text[]) ORDER BY mm.citizen_id`,
      [ESCORT_OCCUPYING],
    );
    const out: AmbientOccupant[] = [];
    for (const r of rows) {
      const at = validXyz(r.pos) ? r.pos : validXyz(r.anchor) ? r.anchor : null;
      if (!at) continue;
      const reg = this.regionOf(at);
      if (region !== null && reg !== region) continue;
      out.push({ citizen_id: r.citizen_id, region: reg, priority: escortOccupantPriority(r.citizen_id) });
    }
    return out;
  }

  async release(client: PoolClient, citizenId: string): Promise<void> {
    // SKIP LOCKED: o membro travado pelo tick da própria comitiva fica para o próximo pedido do
    // teto (que tenta de novo); assim a liberação nunca espera trava de outra comitiva.
    await client.query(
      `UPDATE motorcade_members SET released_at = now(), updated_at = now()
        WHERE id IN (SELECT id FROM motorcade_members
                      WHERE citizen_id = $1 AND status = ANY($2::text[]) AND released_at IS NULL
                      FOR UPDATE SKIP LOCKED)`,
      [citizenId, [...NEEDS_DEMAT]],
    );
  }
}

/**
 * Boot com LW_GOV_GUARDS_ENABLED (Task E): sem `guards` na ponte, os seguranças conversam e reconhecem o
 * governador, mas não descem do carro; grava o alerta gov.guards_unsupported.
 */
export async function ensureGuardsSupport(client: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(GUARDS_CAPABILITY)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.guards_unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: GUARDS_CAPABILITY })],
  );
  return false;
}

/** Portão do boot: com a escolta ligada e a ponte sem a capacidade `escort`, um alerta por boot. */
export async function ensureEscortSupport(client: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(ESCORT_CAPABILITY)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.escort_unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: ESCORT_CAPABILITY })],
  );
  return false;
}
