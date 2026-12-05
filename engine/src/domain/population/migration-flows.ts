import type { TickContext } from '../../clock/scheduler.js';
import type { PoolClient } from '../../db.js';
import { ageBandOf, annualProbability, demographicDtYears, drawWithCarry, populationFlowMetrics, runGuardedFlow, sliceProtection, type FlowCtx } from './flows.js';
import { freeResidence, lockRegion } from './generator.js';
import { ensureCell, moveCell, moveCitizen, openEvent, type AgeBand, type CellKey, type WorkStatus } from './ledger.js';
import { DEFAULT_MIGRATION_RATES, migrationDestinations, type MigrationRates } from './migration-rates.js';
import { migrateIndividuals } from './migration.js';
import { prng } from './random.js';

/**
 * Migração entre regiões e com o resto do mundo no tick `demographic` (F3-04; documento §6.3 e
 * §6.4; ADR 0006 §4.2, §4.3 e §9.2). Roda depois dos fluxos do F3-03, na mesma transação do tick.
 *
 *  - Emigração (sai do estado): por pessoa-ano e faixa etária; desempregado sai mais
 *    (`unemployedEmigrationFactor`). Evento `emigration` (−n).
 *  - Imigração (entra no estado): chegadas por pessoa-ano da célula, então os imigrantes entram
 *    no perfil que a região já tem. Evento `immigration` (+n). Chegam às coortes; viram
 *    individualizados só pela promoção por importância (ADR 0006 §7), como qualquer outra pessoa.
 *  - Migração interna: `internal[origem][destino]` por pessoa-ano. Evento `internal_migration`
 *    (−n na célula de origem, +n na célula equivalente do destino): o total do estado não muda.
 *
 * Coortes: mesmo arredondamento probabilístico do F3-03 (valor esperado + `carry`, PRNG semeado
 * por semente, N e célula), com chaves próprias no `carry` (`emigration`, `immigration`,
 * `to:<região>`) e marcador `mtick` (última N aplicada). Saídas limitadas ao `size` (TCK-03).
 *
 * Individualizados: a unidade é o domicílio atual inteiro (ou o cidadão sem domicílio). A família
 * vai junta ou ninguém vai. Probabilidade da unidade = 1 − e^(−taxa média dos membros × Δt), o
 * que mantém o número esperado de pessoas igual ao das coortes.
 *  - Elegível só se TODOS os membros vivos são npc individuais e livres: vivos (não `missing`),
 *    sem trava (`demotion_locked_reason`), fora do slice protegido, fora de deslocamento, sem
 *    tarefa não terminal, não materializados, sem contrato aberto ou proposta pendente (como NPC
 *    ou como contratante). Domicílio com jogador não migra.
 *  - Emigração: status `emigrated` (evento `emigration`, −1 por membro na região), empregos sem
 *    contrato encerrados, autônomo deixa de se oferecer e a casa fica livre (`place_id` nulo).
 *    O domicílio, as contas, os veículos, as memórias e o histórico ficam (documento §6.3: o
 *    migrante leva os vínculos; nada é apagado).
 *  - Migração interna: só unidade sem emprego vigente (quem trabalha fica perto do trabalho) e
 *    com casa livre no destino; via `migrateIndividuals` (evento `internal_migration`, região do
 *    domicílio e dos membros, casa nova) e viagem abstrata de cada membro até a casa nova.
 *  - Cada unidade é sorteada com PRNG por (semente, N, unidade); sob a trava (`FOR UPDATE SKIP
 *    LOCKED`, ordem de id) as condições são reconferidas, como no óbito do F3-03.
 *
 * Exatamente uma vez: CAS do tick + chaves `tick:demographic:<N>:<tipo>:<cohort_id>[:<destino>]`
 * e `tick:demographic:<N>:<tipo>:hh:<household_id>` (ou `:citizen:<id>`), mais `carry.mtick`.
 * Erro nunca derruba o tick: savepoint com as conferências antecipadas e alerta
 * `population.flow_failed`, como no F3-03.
 *
 * Ordem de travas: tick → cidadãos (SKIP LOCKED, ordem de id) → domicílio → advisory de região
 * (`population:gen:<r>`, em ordem de código) → células (ordem do domínio) → relógio (COMMIT).
 */

// ---------------------------------------------------------------------------
// Planos puros (sem banco)
// ---------------------------------------------------------------------------

export interface CellMigrationInput {
  size: number;
  age_band: AgeBand;
  work_status: WorkStatus;
  carry: Record<string, unknown>;
}

export interface CellMigrationPlan {
  emigrants: number;
  immigrants: number;
  moves: Array<{ to: string; n: number }>;
  /** Saídas sorteadas que não couberam no `size` (voltam ao carry). */
  clamped: number;
  /** Novas chaves de carry deste fluxo (sem o marcador `mtick`). */
  carry: Record<string, number>;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const round9 = (v: number) => Math.round(v * 1e9) / 1e9;

/**
 * Plano de uma célula num tick. Ordem fixa de sorteios (emigração, destinos em ordem de código,
 * imigração): o resultado depende só de (célula, taxas, Δt, sequência do PRNG).
 */
export function planCellMigration(
  cell: CellMigrationInput,
  rates: MigrationRates,
  dt: number,
  destinations: ReadonlyArray<{ to: string; rate: number }>,
  rnd: () => number,
): CellMigrationPlan {
  let available = cell.size;
  let clamped = 0;
  const carry: Record<string, number> = {};

  const factor = cell.work_status === 'unemployed' ? rates.unemployedEmigrationFactor : 1;
  const emig = drawWithCarry(cell.size * annualProbability(rates.emigration[cell.age_band] * factor, dt), num(cell.carry.emigration), rnd);
  const emigrants = Math.min(emig.n, available);
  available -= emigrants;
  clamped += emig.n - emigrants;
  carry.emigration = round9(emig.carry + (emig.n - emigrants));

  const moves: Array<{ to: string; n: number }> = [];
  for (const d of destinations) {
    const key = `to:${d.to}`;
    const mv = drawWithCarry(cell.size * annualProbability(d.rate, dt), num(cell.carry[key]), rnd);
    const n = Math.min(mv.n, available);
    available -= n;
    clamped += mv.n - n;
    carry[key] = round9(mv.carry + (mv.n - n));
    if (n > 0) moves.push({ to: d.to, n });
  }

  const imm = drawWithCarry(cell.size * rates.immigration[cell.age_band] * dt, num(cell.carry.immigration), rnd);
  carry.immigration = round9(imm.carry);

  return { emigrants, immigrants: imm.n, moves, clamped, carry };
}

/** Taxas de imigração × multiplicador da lei (L1-09). */
export function scaleImmigration(rates: MigrationRates['immigration'], m: number): MigrationRates['immigration'] {
  return Object.fromEntries(Object.entries(rates).map(([k, v]) => [k, v * m])) as MigrationRates['immigration'];
}

/** Taxa anual de emigração da unidade: média dos membros (com o fator de desemprego se ninguém trabalha). */
export function unitEmigrationRate(ages: ReadonlyArray<number | null>, working: boolean, rates: MigrationRates): number {
  if (ages.length === 0) return 0;
  const mean = ages.reduce<number>((a, age) => a + rates.emigration[ageBandOf(age ?? 40)], 0) / ages.length;
  return working ? mean : mean * rates.unemployedEmigrationFactor;
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

export interface MigrationFlowOptions {
  seed: string;
  rates: MigrationRates;
  /** Δt em anos; padrão: intervalo do tick `demographic` em world_ticks. */
  dtYears?: number;
  /** Exclui o seed do Carlos (cidadãos e domicílios) da migração (padrão true). */
  protectSlice?: boolean;
  /**
   * Ponto de extensão (ADR 0008 §6, F4-01): multiplicador da taxa de emigração por unidade
   * (`hh:<id>` ou `citizen:<id>`), lido na transação do tick. Ex.: o indicador de aperto
   * financeiro do domicílio. Unidade sem entrada usa 1. Desligado (ausente) até o F4-01 entrar.
   */
  emigrationMultiplier?: (client: PoolClient, unitKeys: readonly string[], at: Date) => Promise<ReadonlyMap<string, number>>;
  /**
   * Leis da Leva 1 (ADR 0014, L1-09): multiplicador da taxa de imigração das coortes por região, lido
   * na transação do tick (a política de imigração vigente). Região sem entrada usa 1.
   */
  immigrationMultiplier?: (client: PoolClient, at: Date) => Promise<ReadonlyMap<string, number>>;
  /** Só para testes: chamado depois da lista de unidades e antes das travas. */
  hooks?: { afterUnitCandidates?: (units: string[]) => Promise<void> };
}

export interface MigrationReport {
  emigrated: number;
  immigrated: number;
  movedInternally: number;
  clamped: number;
  householdsEmigrated: number;
  individualsEmigrated: number;
  householdsMoved: number;
  individualsMoved: number;
  /** Unidades sorteadas que, sob a trava, já não estavam livres. */
  skippedBusy: number;
  /** Unidades sorteadas para migração interna sem casa livre no destino. */
  noResidence: number;
  failures: number;
}

export const MIGRATION_HANDLER_NAME = 'population.migration';

/**
 * Membro livre para migrar (sobre `c` = citizens; $2 = cidadãos protegidos do slice). Avaliado na
 * lista (sem trava) e de novo sob a trava.
 */
const MIGRATION_ELIGIBLE = `c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive'
        AND c.demotion_locked_reason IS NULL
        AND NOT (c.id = ANY($2::uuid[]))
        AND coalesce(c.logical_position->>'kind', '') <> 'in_transit'
        AND NOT EXISTS (SELECT 1 FROM tasks t
                         WHERE t.assignee_citizen_id = c.id AND t.status NOT IN ('completed', 'failed', 'cancelled'))
        AND NOT EXISTS (SELECT 1 FROM bridge_commands b
                         WHERE b.status = 'pending' AND b.type LIKE 'npc.%' AND b.payload->>'citizen_id' = c.id::text)
        AND coalesce((SELECT w.payload->>'state' FROM world_events w
                       WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = c.id::text
                       ORDER BY w.ingest_seq DESC LIMIT 1), 'dematerialized') = 'dematerialized'
        AND NOT EXISTS (SELECT 1 FROM occupations o
                         WHERE o.job_offer_id IS NOT NULL AND o.valid_to IS NULL
                           AND (o.citizen_id = c.id OR o.employer_citizen_id = c.id))
        AND NOT EXISTS (SELECT 1 FROM job_offers j
                         WHERE j.status = 'pending' AND (j.npc_citizen_id = c.id OR j.employer_citizen_id = c.id))
        AND NOT EXISTS (SELECT 1 FROM custody k
                         WHERE k.citizen_id = c.id AND k.status IN ('booking', 'remand', 'serving', 'escaped'))
        AND NOT EXISTS (SELECT 1 FROM custody_arrests a WHERE a.citizen_id = c.id AND a.custody_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM police_operations po WHERE po.target_citizen_id = c.id AND po.state <> 'closed')`;

/** Emprego vigente na hora virtual $1 (sobre `c`). */
const WORKING = `EXISTS (SELECT 1 FROM occupations o
                  WHERE o.citizen_id = c.id AND o.valid_from <= $1 AND (o.valid_to IS NULL OR o.valid_to > $1))`;

interface Unit {
  key: string; // 'hh:<id>' ou 'citizen:<id>'
  household_id: string | null;
  region: string;
  ids: string[];
  ages: Array<number | null>;
  working: boolean;
}

/**
 * Unidades elegíveis: domicílio atual com todos os membros vivos livres e na região do domicílio,
 * ou npc individual sem domicílio. $1 = hora virtual, $2 = cidadãos e $3 = domicílios do slice.
 */
async function eligibleUnits(client: PoolClient, at: Date, slice: { citizens: string[]; households: string[] }): Promise<Unit[]> {
  const { rows } = await client.query<{
    household_id: string | null;
    region: string;
    ids: string[];
    ages: Array<number | null>;
    working: boolean;
  }>(
    `SELECT h.id AS household_id, h.region,
            array_agg(c.id::text ORDER BY c.id) AS ids,
            array_agg(extract(year FROM age($1::timestamptz, c.birth_date::timestamptz))::int ORDER BY c.id) AS ages,
            bool_or(${WORKING}) AS working
       FROM households h
       JOIN household_members m ON m.household_id = h.id AND m.left_at IS NULL
       JOIN citizens c ON c.id = m.citizen_id AND c.status IN ('alive', 'missing')
      WHERE h.region IS NOT NULL AND NOT (h.id = ANY($3::uuid[]))
      GROUP BY h.id, h.region
     HAVING bool_and(${MIGRATION_ELIGIBLE}) AND bool_and(c.region = h.region)
     UNION ALL
     SELECT NULL, c.region, ARRAY[c.id::text], ARRAY[extract(year FROM age($1::timestamptz, c.birth_date::timestamptz))::int],
            ${WORKING}
       FROM citizens c
      WHERE ${MIGRATION_ELIGIBLE}
        AND NOT EXISTS (SELECT 1 FROM household_members x WHERE x.citizen_id = c.id AND x.left_at IS NULL)
      ORDER BY 1 NULLS LAST, 3`,
    [at, slice.citizens, slice.households],
  );
  return rows.map((r) => ({
    key: r.household_id ? `hh:${r.household_id}` : `citizen:${r.ids[0]!}`,
    household_id: r.household_id,
    region: r.region,
    ids: r.ids,
    ages: r.ages,
    working: r.working,
  }));
}

/**
 * Trava os membros (ordem de id, SKIP LOCKED) e reconfere a unidade: mesmos membros vivos, todos
 * elegíveis, mesma região. false = ocupada (outra transação ou mudou desde a lista).
 */
async function lockUnit(client: PoolClient, u: Unit, at: Date, slice: { citizens: string[] }): Promise<boolean> {
  const lock = await client.query(`SELECT id FROM citizens WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE SKIP LOCKED`, [u.ids]);
  if ((lock.rowCount ?? 0) !== u.ids.length) return false;
  const ok = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM citizens c WHERE c.id = ANY($3::uuid[]) AND c.region = $4 AND ${MIGRATION_ELIGIBLE}
        AND ($1::timestamptz IS NOT NULL)`,
    [at, slice.citizens, u.ids, u.region],
  );
  if (ok.rows[0]!.n !== u.ids.length) return false;
  if (u.household_id === null) {
    const home = await client.query(`SELECT 1 FROM household_members WHERE citizen_id = $1 AND left_at IS NULL`, [u.ids[0]]);
    return (home.rowCount ?? 0) === 0;
  }
  const members = await client.query<{ ids: string[] | null }>(
    `SELECT array_agg(c.id::text ORDER BY c.id) AS ids
       FROM household_members m JOIN citizens c ON c.id = m.citizen_id AND c.status IN ('alive', 'missing')
      WHERE m.household_id = $1 AND m.left_at IS NULL`,
    [u.household_id],
  );
  const now = members.rows[0]?.ids ?? [];
  return now.length === u.ids.length && now.every((id, i) => id === u.ids[i]);
}

async function emigrateUnit(ctx: FlowCtx, u: Unit, report: MigrationReport): Promise<void> {
  const client = ctx.client;
  const ev = await openEvent(client, {
    idempotency_key: `${ctx.causedBy}:emigration:${u.key}`,
    type: 'emigration',
    caused_by: ctx.causedBy,
    reason: `emigração da unidade ${u.key} (${u.ids.length} pessoa(s)) de ${u.region}`,
    virtual_time: ctx.virtualTime,
  });
  if (!ev) return; // já feito neste tick
  for (const id of u.ids) {
    await moveCitizen(client, ev, id, u.region, -1);
    await client.query(`SELECT lw_set_cause('status_cause', $1)`, [ctx.causedBy]);
    await client.query(`UPDATE citizens SET status = 'emigrated' WHERE id = $1`, [id]);
  }
  // Empregos sem contrato encerram na saída; contrato aberto já tirou a unidade da lista.
  await client.query(
    `UPDATE occupations SET valid_to = greatest($2::timestamptz, valid_from + interval '1 millisecond')
      WHERE citizen_id = ANY($1::uuid[]) AND job_offer_id IS NULL AND (valid_to IS NULL OR valid_to > $2::timestamptz)`,
    [u.ids, ctx.virtualTime],
  );
  await client.query(
    `UPDATE occupations SET available_for_hire = false
      WHERE citizen_id = ANY($1::uuid[]) AND employment_type = 'self_employed' AND available_for_hire`,
    [u.ids],
  );
  if (u.household_id !== null) {
    await client.query(`SELECT 1 FROM households WHERE id = $1 FOR UPDATE`, [u.household_id]);
    await client.query(`UPDATE households SET place_id = NULL WHERE id = $1`, [u.household_id]);
  }
  report.householdsEmigrated += u.household_id === null ? 0 : 1;
  report.individualsEmigrated += u.ids.length;
}

async function moveUnit(ctx: FlowCtx, u: Unit, to: string, report: MigrationReport): Promise<void> {
  const client = ctx.client;
  if (u.household_id !== null) {
    // Ordem: cidadãos (já travados) → domicílio → região → casa. Sem casa livre, a unidade fica.
    await client.query(`SELECT 1 FROM households WHERE id = $1 FOR UPDATE`, [u.household_id]);
    await lockRegion(client, to);
    if ((await freeResidence(client, to)) === null) {
      report.noResidence++;
      return;
    }
  }
  const res = await migrateIndividuals(client, {
    citizenIds: u.ids,
    toRegion: to,
    idempotencyKey: `${ctx.causedBy}:internal_migration:${u.key}`,
    causedBy: ctx.causedBy,
    virtualTime: ctx.virtualTime,
  });
  if (res.eventId === null) return;
  report.householdsMoved += res.householdsMoved.length;
  report.individualsMoved += u.ids.length;
}

async function individualMigration(ctx: FlowCtx, opts: MigrationFlowOptions, dt: number, known: string[], report: MigrationReport): Promise<void> {
  const slice = sliceProtection(opts);
  const units = await eligibleUnits(ctx.client, ctx.virtualTime, slice);
  await opts.hooks?.afterUnitCandidates?.(units.map((u) => u.key));
  const multipliers =
    opts.emigrationMultiplier && units.length > 0
      ? await opts.emigrationMultiplier(
          ctx.client,
          units.map((u) => u.key),
          ctx.virtualTime,
        )
      : new Map<string, number>();
  for (const u of units) {
    const rnd = prng(`${opts.seed}|${ctx.tickNo}|migration|${u.key}`);
    const m = multipliers.get(u.key);
    const factor = m !== undefined && Number.isFinite(m) && m >= 0 ? m : 1;
    const emigrate = rnd() < annualProbability(unitEmigrationRate(u.ages, u.working, opts.rates) * factor, dt);
    let to: string | null = null;
    if (!emigrate && !u.working) {
      for (const d of migrationDestinations(opts.rates, u.region, known)) {
        if (rnd() < annualProbability(d.rate, dt)) {
          to = d.to;
          break;
        }
      }
    }
    if (!emigrate && to === null) continue;
    if (!(await lockUnit(ctx.client, u, ctx.virtualTime, slice))) {
      report.skippedBusy++;
      continue;
    }
    const ok = await runGuardedFlow(ctx, { flow: emigrate ? 'unit_emigration' : 'unit_internal_migration', unit: u.key, to }, async () => {
      if (emigrate) await emigrateUnit(ctx, u, report);
      else await moveUnit(ctx, u, to!, report);
    });
    if (!ok) report.failures++;
  }
}

interface CohortRow {
  id: string;
  region_code: string;
  age_band: AgeBand;
  sex: CellKey['sex'];
  income_band: CellKey['income_band'];
  work_status: WorkStatus;
  size: number;
  carry: Record<string, unknown>;
}

async function cohortMigration(ctx: FlowCtx, opts: MigrationFlowOptions, dt: number, known: string[], report: MigrationReport): Promise<void> {
  const client = ctx.client;
  // Todas as regiões (advisory em ordem de código) e todas as células de uma vez, na ordem do
  // domínio: a migração interna credita células de outra região.
  for (const r of known) await lockRegion(client, r);
  const { rows } = await client.query<CohortRow>(
    `SELECT id, region_code, age_band, sex, income_band, work_status, size, carry FROM population_cohorts
      ORDER BY region_code, age_band, sex, income_band, work_status
        FOR UPDATE`,
  );
  const tick = ctx.tickNo.toString();
  const immigration = opts.immigrationMultiplier ? await opts.immigrationMultiplier(client, ctx.virtualTime) : null;
  const carryIds: string[] = [];
  const carryValues: string[] = [];
  for (const cell of rows) {
    if (cell.size <= 0) continue;
    const mtick = cell.carry.mtick;
    if (typeof mtick === 'string' && BigInt(mtick) >= ctx.tickNo) continue; // já aplicado
    const rnd = prng(`${opts.seed}|${ctx.tickNo}|migration|${cell.region_code}|${cell.age_band}|${cell.sex}|${cell.income_band}|${cell.work_status}`);
    const m = immigration?.get(cell.region_code) ?? 1;
    const rates = m === 1 ? opts.rates : { ...opts.rates, immigration: scaleImmigration(opts.rates.immigration, m) };
    const plan = planCellMigration(cell, rates, dt, migrationDestinations(opts.rates, cell.region_code, known), rnd);
    const moved = plan.moves.reduce((a, m) => a + m.n, 0);
    const ok =
      plan.emigrants + plan.immigrants + moved === 0 ||
      (await runGuardedFlow(ctx, { flow: 'cohort_migration', cohort_id: cell.id, region: cell.region_code }, async () => {
        if (plan.emigrants > 0) {
          const ev = await openEvent(client, { idempotency_key: `${ctx.causedBy}:emigration:${cell.id}`, type: 'emigration', caused_by: ctx.causedBy, virtual_time: ctx.virtualTime });
          if (ev) await moveCell(client, ev, cell.id, -plan.emigrants);
        }
        for (const m of plan.moves) {
          const ev = await openEvent(client, {
            idempotency_key: `${ctx.causedBy}:internal_migration:${cell.id}:${m.to}`,
            type: 'internal_migration',
            caused_by: ctx.causedBy,
            virtual_time: ctx.virtualTime,
          });
          if (!ev) continue;
          const dest = await ensureCell(client, {
            region_code: m.to,
            age_band: cell.age_band,
            sex: cell.sex,
            income_band: cell.income_band,
            work_status: cell.work_status,
          });
          await moveCell(client, ev, cell.id, -m.n);
          await moveCell(client, ev, dest, m.n);
        }
        if (plan.immigrants > 0) {
          const ev = await openEvent(client, { idempotency_key: `${ctx.causedBy}:immigration:${cell.id}`, type: 'immigration', caused_by: ctx.causedBy, virtual_time: ctx.virtualTime });
          if (ev) await moveCell(client, ev, cell.id, plan.immigrants);
        }
      }));
    if (!ok) {
      report.failures++;
      continue; // carry intacto: a célula fica como estava
    }
    report.emigrated += plan.emigrants;
    report.immigrated += plan.immigrants;
    report.movedInternally += moved;
    if (plan.clamped > 0) {
      report.clamped += plan.clamped;
      populationFlowMetrics.clampedTotal += plan.clamped;
      ctx.log.warn({ cohort_id: cell.id, clamped: plan.clamped, caused_by: ctx.causedBy }, 'população: saída limitada ao size da célula (sobra no carry)');
    }
    carryIds.push(cell.id);
    carryValues.push(JSON.stringify({ ...plan.carry, mtick: tick }));
  }
  if (carryIds.length > 0) {
    // Mescla: as chaves do F3-03 (death, aging, birth, tick) ficam.
    await client.query(
      `UPDATE population_cohorts c SET carry = c.carry || v.carry
         FROM unnest($1::uuid[], $2::jsonb[]) AS v(id, carry) WHERE c.id = v.id`,
      [carryIds, carryValues],
    );
  }
}

/** Migração de um tick. Nunca lança por dado de população (vira alerta). */
export async function runMigrationFlows(ctx: FlowCtx, opts: MigrationFlowOptions): Promise<MigrationReport> {
  const report: MigrationReport = {
    emigrated: 0,
    immigrated: 0,
    movedInternally: 0,
    clamped: 0,
    householdsEmigrated: 0,
    individualsEmigrated: 0,
    householdsMoved: 0,
    individualsMoved: 0,
    skippedBusy: 0,
    noResidence: 0,
    failures: 0,
  };
  const dt = opts.dtYears ?? (await demographicDtYears(ctx.client));
  const known = (await ctx.client.query<{ code: string }>('SELECT code FROM regions ORDER BY code')).rows.map((r) => r.code);
  const stages: Array<[string, () => Promise<void>]> = [
    ['individual_migration', () => individualMigration(ctx, opts, dt, known, report)],
    ['cohort_migration', () => cohortMigration(ctx, opts, dt, known, report)],
  ];
  for (const [stage, fn] of stages) {
    await ctx.client.query('SAVEPOINT lw_population_migration_stage');
    try {
      await fn();
      await ctx.client.query('RELEASE SAVEPOINT lw_population_migration_stage');
    } catch (err) {
      await ctx.client.query('ROLLBACK TO SAVEPOINT lw_population_migration_stage');
      await ctx.client.query('RELEASE SAVEPOINT lw_population_migration_stage');
      report.failures++;
      // Reabre as conferências como diferidas e grava o alerta (mesmo caminho dos efeitos).
      await runGuardedFlow(ctx, { flow: stage, error: String((err as Error).message ?? err) }, async () => {
        throw err;
      });
    }
  }
  ctx.log.info({ caused_by: ctx.causedBy, ...report }, 'população: migração do tick');
  return report;
}

export function migrationTickHandler(opts: MigrationFlowOptions = { seed: 'mvp', rates: DEFAULT_MIGRATION_RATES }) {
  return async (ctx: TickContext): Promise<void> => {
    await runMigrationFlows(ctx, opts);
  };
}
