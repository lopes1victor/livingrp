import type { TickContext } from '../../clock/scheduler.js';
import type { PoolClient } from '../../db.js';
import { SEED_IDS } from '../../seed/carlos.js';
import { markCitizenDeadTx } from '../citizens/repository.js';
import { FIRST_F, FIRST_M, lockRegion } from './generator.js';
import { ensureCell, moveCell, moveCitizen, openEvent, type AgeBand, type CellKey, type IncomeBand, type Sex, type WorkStatus } from './ledger.js';
import { prng, stableUuid } from './random.js';
import { DEFAULT_POPULATION_RATES, type PopulationRates } from './rates.js';

/**
 * Fluxos demográficos do tick `demographic` (F3-03; ADR 0006 §9, documento §6.1–§6.2):
 * nascimentos, óbitos e envelhecimento.
 *
 * Coortes (por célula, por região):
 *  - óbitos: size × (1 − e^(−mortalidade × Δt)), evento 'death' (−n);
 *  - envelhecimento: size × Δt / largura da faixa passam para a faixa seguinte, evento 'aging'
 *    (−n na célula, +n na célula de destino, com a transição de escola/trabalho/aposentadoria);
 *  - nascimentos: mulheres da célula × fecundidade × Δt, evento 'birth' (+n nas células 0_4).
 *  O valor esperado soma ao `carry` da célula; a parte inteira sai por arredondamento
 *  probabilístico com PRNG semeado por (semente, N, célula), e o resto volta ao `carry`.
 *  Determinístico: mesma semente e mesmo estado ⇒ mesmos eventos.
 *  Todo débito é limitado ao `size` da célula (TCK-03): o que não coube fica no `carry` e soma em
 *  `populationFlowMetrics.clampedTotal` (métrica population_flow_clamped_total).
 *
 * Individualizados:
 *  - óbito com a mesma tabela de mortalidade pela idade (birth_date), via markCitizenDeadTx, que
 *    grava o evento 'death' por episódio (death:<id>:<n>) e encerra contratos e cobranças não
 *    entregues (employment/death.ts). Fica de fora quem está em deslocamento, tem tarefa não
 *    terminal (pending, accepted, en_route, arrived, in_progress) ou está materializado (último
 *    npc.entity.state diferente de dematerialized, ou comando físico npc.* pendente): o corpo e a
 *    tarefa seriam decididos pela camada física;
 *  - nascimento em família individualizada (documento §6.1): mulher viva de 15 a 54 anos, com
 *    outro adulto no domicílio e sem bebê de menos de 1 ano na casa, tem a chance da fecundidade
 *    da faixa; o recém-nascido é um cidadão individual novo, no domicílio (papel 'child'), com
 *    evento 'birth' (+1 na região). Regra simples, sem LLM. Simplificação (ADR 0006 §9.1): o
 *    "outro adulto" não precisa ser parceiro;
 *  - protagonistas do slice nunca morrem nem têm filho pelo fluxo: quem tem
 *    demotion_locked_reason = 'slice_protagonist' (#44) e, com `protectSlice` (padrão true,
 *    LW_POP_PROTECT_SLICE), os cidadãos do seed do Carlos e os domicílios deles.
 *
 * Exatamente uma vez: o tick roda uma vez por N (CAS em world_ticks) e as chaves dos eventos são
 * `tick:demographic:<N>:<tipo>:<cohort_id>` e `tick:demographic:<N>:birth:hh:<household_id>`;
 * além disso, `carry.tick` marca a última N aplicada em cada célula.
 *
 * Erro nunca derruba o tick: cada efeito roda num SAVEPOINT com as conferências R2/R3 e de soma
 * antecipadas (SET CONSTRAINTS … IMMEDIATE), então uma célula ou cidadão divergente falha ali,
 * volta ao savepoint e vira `system_alerts` ('population.flow_failed'); o resto do tick segue.
 *
 * Ordem de locks: tick → cidadãos (individualizados, SKIP LOCKED) → região (advisory do gerador,
 * `population:gen:<região>`) → células → relógio (no COMMIT).
 * Regra única para células, em todo o domínio (gerador, fluxos, promoção, rebaixamento): travar
 * em ordem de (region_code, age_band, sex, income_band, work_status) — `lockCellsInOrder` ou
 * `ORDER BY … FOR UPDATE` nessa ordem. As chaves advisory de região são distintas por papel
 * (`population:gen:<r>` para gerador e fluxos, que mexem em muitas células; `lw:promote:region:<r>`
 * só para meta/cota da promoção, que nunca pega `population:gen`), então não há inversão entre
 * elas; quem trava células sempre o faz depois da advisory que usa.
 */

export interface FlowOptions {
  seed: string;
  rates: PopulationRates;
  /** Δt em anos; padrão: intervalo do tick `demographic` em world_ticks. */
  dtYears?: number;
  /** Exclui o seed do Carlos (cidadãos e domicílios) de óbitos e nascimentos (padrão true). */
  protectSlice?: boolean;
  /** Só para testes: pontos de injeção (ex.: simular corrida com o turno do agente). */
  hooks?: { afterDeathCandidates?: (ids: string[]) => Promise<void> };
}

/** Cidadãos e domicílios fora do fluxo automático de individualizados. */
function sliceIds(opts: { protectSlice?: boolean | undefined }): { citizens: string[]; households: string[] } {
  return opts.protectSlice === false
    ? { citizens: [], households: [] }
    : { citizens: Object.values(SEED_IDS.citizens), households: [SEED_IDS.household] };
}

export interface FlowReport {
  deaths: number;
  births: number;
  aged: number;
  clamped: number;
  individualDeaths: number;
  /** Candidatos a óbito que, reconferidos sob a trava, já estavam ocupados (tarefa, ponte, proteção). */
  skippedBusy: number;
  familyBirths: number;
  failures: number;
}

export const FLOWS_HANDLER_NAME = 'population.flows';

/** Contadores do processo (population_flow_clamped_total, population_flow_failed_total). */
export const populationFlowMetrics = { clampedTotal: 0, failedTotal: 0 };

const YEAR_MS = 365.25 * 86_400_000;

/** Conferências diferidas da 0017 antecipadas dentro do savepoint (o relógio fica para o COMMIT). */
const LEDGER_CHECKS = 'population_cohorts_r2, demographic_moves_balanced, demographic_moves_r, citizens_r3';

const BAND_YEARS: Record<AgeBand, number | null> = {
  '0_4': 5,
  '5_14': 10,
  '15_24': 10,
  '25_34': 10,
  '35_44': 10,
  '45_54': 10,
  '55_64': 10,
  '65_plus': null,
};
const NEXT_BAND: Record<AgeBand, AgeBand | null> = {
  '0_4': '5_14',
  '5_14': '15_24',
  '15_24': '25_34',
  '25_34': '35_44',
  '35_44': '45_54',
  '45_54': '55_64',
  '55_64': '65_plus',
  '65_plus': null,
};

type Dims = Omit<CellKey, 'region_code'>;

/**
 * Célula de destino de quem muda de faixa: 0_4 → 5_14 estudante; 5_14 → 15_24 estudante;
 * estudante de 15_24 → 25_34 desempregado (entra no mercado); 55_64 → 65_plus aposentado
 * (renda 'none' vira 'low'), exceto inativo; nas demais, mantém trabalho e renda.
 */
export function agedCell(c: Dims): Dims | null {
  const next = NEXT_BAND[c.age_band];
  if (!next) return null;
  switch (c.age_band) {
    case '0_4':
    case '5_14':
      return { age_band: next, sex: c.sex, work_status: 'student', income_band: 'none' };
    case '15_24':
      return c.work_status === 'student'
        ? { age_band: next, sex: c.sex, work_status: 'unemployed', income_band: 'none' }
        : { ...c, age_band: next };
    case '55_64':
      return c.work_status === 'inactive'
        ? { age_band: next, sex: c.sex, work_status: 'inactive', income_band: 'none' }
        : { age_band: next, sex: c.sex, work_status: 'retired', income_band: c.income_band === 'none' ? 'low' : c.income_band };
    default:
      return { ...c, age_band: next };
  }
}

export function ageBandOf(age: number): AgeBand {
  if (age < 5) return '0_4';
  if (age < 15) return '5_14';
  if (age < 25) return '15_24';
  if (age < 35) return '25_34';
  if (age < 45) return '35_44';
  if (age < 55) return '45_54';
  if (age < 65) return '55_64';
  return '65_plus';
}

/** Arredondamento probabilístico: parte inteira de (esperado + carry), com o resto sorteado. */
function draw(expected: number, carry: number, rnd: () => number): { n: number; carry: number } {
  const u = rnd(); // sempre consome um sorteio: a sequência não depende do valor
  const x = expected + carry;
  if (x <= 0) return { n: 0, carry: x };
  const base = Math.floor(x);
  const n = base + (u < x - base ? 1 : 0);
  return { n, carry: x - n };
}

const round9 = (v: number) => Math.round(v * 1e9) / 1e9;

interface CellRow {
  id: string;
  age_band: AgeBand;
  sex: Sex;
  income_band: IncomeBand;
  work_status: WorkStatus;
  size: number;
  carry: { death?: number; aging?: number; birth?: number; tick?: string };
}

export type FlowCtx = Pick<TickContext, 'client' | 'tickNo' | 'virtualTime' | 'causedBy' | 'log'>;

async function alert(ctx: FlowCtx, detail: Record<string, unknown>): Promise<void> {
  populationFlowMetrics.failedTotal++;
  ctx.log.error({ alert: 'population.flow_failed', caused_by: ctx.causedBy, ...detail }, 'população: fluxo demográfico falhou; tick segue');
  await ctx.client.query(`INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('population.flow_failed', 'warning', $1, $2::jsonb)`, [
    ctx.causedBy,
    JSON.stringify(detail),
  ]);
}

/** Roda `fn` num savepoint com as conferências do livro antecipadas. false = falhou (alerta gravado). */
async function guarded(ctx: FlowCtx, what: Record<string, unknown>, fn: () => Promise<void>): Promise<boolean> {
  const c = ctx.client;
  await c.query('SAVEPOINT lw_population_flow');
  try {
    await fn();
    await c.query(`SET CONSTRAINTS ${LEDGER_CHECKS} IMMEDIATE`);
    await c.query(`SET CONSTRAINTS ${LEDGER_CHECKS} DEFERRED`);
    await c.query('RELEASE SAVEPOINT lw_population_flow');
    return true;
  } catch (err) {
    await c.query('ROLLBACK TO SAVEPOINT lw_population_flow');
    await c.query('RELEASE SAVEPOINT lw_population_flow');
    await c.query(`SET CONSTRAINTS ${LEDGER_CHECKS} DEFERRED`);
    await alert(ctx, { ...what, error: String((err as Error).message ?? err) });
    return false;
  }
}

async function dtYearsOf(client: PoolClient): Promise<number> {
  const { rows } = await client.query<{ interval_ms: string }>(`SELECT interval_ms FROM world_ticks WHERE kind = 'demographic'`);
  const ms = Number(rows[0]?.interval_ms ?? 86_400_000);
  return ms / YEAR_MS;
}

const probability = (annualRate: number, dt: number) => 1 - Math.exp(-annualRate * dt);

// ---------------------------------------------------------------------------
// Individualizados
// ---------------------------------------------------------------------------

/**
 * Quem pode morrer pelo fluxo (sobre `c` = citizens; $2 = cidadãos e $3 = domicílios protegidos
 * do slice). Avaliado duas vezes: na lista de candidatos (sem trava) e de novo DEPOIS de travar o
 * cidadão (como o lockIfFree da rotina), porque entre as duas leituras o turno do agente pode ter
 * criado uma tarefa ou a ponte materializado o NPC (revisão do #45). Quem cria tarefa trava o
 * cidadão antes, então com a trava nas mãos a reconferência vale até o COMMIT.
 */
const DEATH_ELIGIBLE = `c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive'
        AND coalesce(c.demotion_locked_reason, '') <> 'slice_protagonist'
        AND NOT (c.id = ANY($2::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM household_members hm
                         WHERE hm.citizen_id = c.id AND hm.left_at IS NULL AND hm.household_id = ANY($3::uuid[]))
        AND coalesce(c.logical_position->>'kind', '') <> 'in_transit'
        AND NOT EXISTS (SELECT 1 FROM tasks t
                         WHERE t.assignee_citizen_id = c.id AND t.status NOT IN ('completed', 'failed', 'cancelled'))
        -- materializado: comando físico pendente ou último npc.entity.state ≠ dematerialized
        AND NOT EXISTS (SELECT 1 FROM bridge_commands b
                         WHERE b.status = 'pending' AND b.type LIKE 'npc.%' AND b.payload->>'citizen_id' = c.id::text)
        AND coalesce((SELECT w.payload->>'state' FROM world_events w
                       WHERE w.type = 'npc.entity.state' AND w.payload->>'citizen_id' = c.id::text
                       ORDER BY w.ingest_seq DESC LIMIT 1), 'dematerialized') = 'dematerialized'`;

async function individualDeaths(ctx: FlowCtx, opts: FlowOptions, dt: number, report: FlowReport): Promise<void> {
  const slice = sliceIds(opts);
  const { rows } = await ctx.client.query<{ id: string; age: number | null }>(
    `SELECT c.id, extract(year FROM age($1::timestamptz, c.birth_date::timestamptz))::int AS age
       FROM citizens c
      WHERE ${DEATH_ELIGIBLE}
        -- Quem entrou por este mesmo tick (recém-nascido dele) não sorteia óbito nele. Sem isso,
        -- reexecutar o tick (retry/recuperação) sorteava óbito para quem nasceu na primeira
        -- execução, e o retry deixava de ser neutro.
        AND NOT EXISTS (SELECT 1 FROM demographic_moves dm JOIN demographic_events de ON de.id = dm.event_id
                         WHERE dm.citizen_id = c.id AND dm.delta = 1 AND de.caused_by = $4)
      ORDER BY c.id`,
    [ctx.virtualTime, slice.citizens, slice.households, ctx.causedBy],
  );
  await opts.hooks?.afterDeathCandidates?.(rows.map((r) => r.id));
  for (const r of rows) {
    const band = ageBandOf(r.age ?? 40);
    const rnd = prng(`${opts.seed}|${ctx.tickNo}|death|${r.id}`);
    if (rnd() >= probability(opts.rates.mortality[band], dt)) continue;
    // Quem está travado por outra transação (tarefa, ponte) fica para outro dia.
    const lock = await ctx.client.query(`SELECT 1 FROM citizens WHERE id = $1 AND status = 'alive' FOR UPDATE SKIP LOCKED`, [r.id]);
    if ((lock.rowCount ?? 0) === 0) continue;
    // Sob a trava, as mesmas condições de novo (novo retrato do READ COMMITTED).
    const still = await ctx.client.query(`SELECT 1 FROM citizens c WHERE c.id = $1 AND ${DEATH_ELIGIBLE}`, [
      r.id,
      slice.citizens,
      slice.households,
    ]);
    if ((still.rowCount ?? 0) === 0) {
      report.skippedBusy++;
      continue;
    }
    const ok = await guarded(ctx, { flow: 'individual_death', citizen_id: r.id }, async () => {
      await markCitizenDeadTx(ctx.client, { citizenId: r.id, causedBy: ctx.causedBy, virtualTime: ctx.virtualTime });
    });
    if (ok) report.individualDeaths++;
    else report.failures++;
  }
}

async function familyBirths(ctx: FlowCtx, opts: FlowOptions, dt: number, report: FlowReport): Promise<void> {
  const slice = sliceIds(opts);
  const { rows } = await ctx.client.query<{
    id: string;
    last_name: string;
    region: string;
    logical_position: { kind?: string };
    household_id: string;
    place_id: string | null;
    age: number;
  }>(
    `SELECT c.id, c.last_name, c.region, c.logical_position, m.household_id, h.place_id,
            extract(year FROM age($1::timestamptz, c.birth_date::timestamptz))::int AS age
       FROM citizens c
       JOIN household_members m ON m.citizen_id = c.id AND m.left_at IS NULL
       JOIN households h ON h.id = m.household_id
      WHERE c.kind = 'npc' AND c.population_tier = 'individual' AND c.status = 'alive' AND c.sex = 'f'
        AND c.birth_date IS NOT NULL
        AND NOT (m.household_id = ANY($3::uuid[]))
        -- domicílio com protagonista (trava do #44 ou seed do Carlos) fica de fora inteiro
        AND NOT EXISTS (
          SELECT 1 FROM household_members pm JOIN citizens pc ON pc.id = pm.citizen_id
           WHERE pm.household_id = m.household_id AND pm.left_at IS NULL
             AND (pc.demotion_locked_reason = 'slice_protagonist' OR pc.id = ANY($2::uuid[])))
        AND c.birth_date <= ($1::timestamptz - interval '15 years')::date
        AND c.birth_date >  ($1::timestamptz - interval '55 years')::date
        AND EXISTS (
          SELECT 1 FROM household_members o JOIN citizens a ON a.id = o.citizen_id
           WHERE o.household_id = m.household_id AND o.left_at IS NULL AND a.id <> c.id
             AND a.status = 'alive' AND a.birth_date <= ($1::timestamptz - interval '18 years')::date)
        AND NOT EXISTS (
          SELECT 1 FROM household_members b JOIN citizens k ON k.id = b.citizen_id
           WHERE b.household_id = m.household_id AND b.left_at IS NULL
             AND k.birth_date > ($1::timestamptz - interval '1 year')::date)
      ORDER BY m.household_id, c.id`,
    [ctx.virtualTime, slice.citizens, slice.households],
  );
  const seen = new Set<string>();
  for (const mother of rows) {
    if (seen.has(mother.household_id)) continue; // um nascimento por domicílio e tick
    const rnd = prng(`${opts.seed}|${ctx.tickNo}|birth|${mother.id}`);
    if (rnd() >= probability(opts.rates.fertility[ageBandOf(mother.age)], dt)) continue;
    seen.add(mother.household_id);
    const sex: Sex = rnd() < opts.rates.maleBirthRatio ? 'm' : 'f';
    const names = sex === 'f' ? FIRST_F : FIRST_M;
    const first = names[Math.floor(rnd() * names.length)]!;
    const pos =
      mother.place_id !== null
        ? { kind: 'at_place', place_id: mother.place_id }
        : mother.logical_position.kind === 'at_place' || mother.logical_position.kind === 'coords'
          ? mother.logical_position
          : null;
    const ok = await guarded(ctx, { flow: 'family_birth', household_id: mother.household_id, mother_id: mother.id }, async () => {
      const ev = await openEvent(ctx.client, {
        idempotency_key: `${ctx.causedBy}:birth:hh:${mother.household_id}`,
        type: 'birth',
        caused_by: ctx.causedBy,
        reason: `nascimento no domicílio ${mother.household_id} (mãe ${mother.id})`,
        virtual_time: ctx.virtualTime,
      });
      if (!ev) return; // já feito neste tick
      const c = await ctx.client.query<{ id: string }>(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, sex, region, population_tier, traits,
                               logical_position, position_caused_by, position_updated_at)
         VALUES ($8, 'npc', $1, $2, $3::timestamptz::date, $4, $5, 'individual', '{}'::jsonb,
                 coalesce($6::jsonb, '{}'::jsonb), CASE WHEN $6::jsonb IS NULL THEN NULL ELSE $7 END,
                 CASE WHEN $6::jsonb IS NULL THEN NULL ELSE clock_timestamp() END)
         RETURNING id`,
        [
          first,
          mother.last_name,
          ctx.virtualTime,
          sex,
          mother.region,
          pos === null ? null : JSON.stringify(pos),
          ctx.causedBy,
          // id estável: o óbito dele nos ticks seguintes é sorteado por (semente, tick, id).
          stableUuid(`${opts.seed}|${ctx.causedBy}|birth|${mother.household_id}`),
        ],
      );
      const child = c.rows[0]!.id;
      // joined_virtual_at: entrada na hora virtual do nascimento (0032).
      await ctx.client.query(`INSERT INTO household_members (household_id, citizen_id, role, joined_virtual_at) VALUES ($1, $2, 'child', $3)`, [
        mother.household_id,
        child,
        ctx.virtualTime,
      ]);
      await moveCitizen(ctx.client, ev, child, mother.region, 1);
      report.familyBirths++;
    });
    if (!ok) report.failures++;
  }
}

// ---------------------------------------------------------------------------
// Coortes
// ---------------------------------------------------------------------------

async function cohortFlows(ctx: FlowCtx, opts: FlowOptions, dt: number, region: string, report: FlowReport): Promise<void> {
  const client = ctx.client;
  await lockRegion(client, region);
  const { rows: cells } = await client.query<CellRow>(
    `SELECT id, age_band, sex, income_band, work_status, size, carry FROM population_cohorts
      WHERE region_code = $1 AND size > 0
      ORDER BY age_band, sex, income_band, work_status
        FOR UPDATE`,
    [region],
  );
  const tick = ctx.tickNo.toString();
  const carryIds: string[] = [];
  const carryValues: string[] = [];
  for (const cell of cells) {
    if (cell.carry.tick !== undefined && BigInt(cell.carry.tick) >= ctx.tickNo) continue; // já aplicado
    const rnd = prng(`${opts.seed}|${ctx.tickNo}|${region}|${cell.age_band}|${cell.sex}|${cell.income_band}|${cell.work_status}`);
    const death = draw(cell.size * probability(opts.rates.mortality[cell.age_band], dt), cell.carry.death ?? 0, rnd);
    const deaths = Math.min(death.n, cell.size);
    let clamped = death.n - deaths;
    death.carry += death.n - deaths;

    const years = BAND_YEARS[cell.age_band];
    const target = agedCell(cell);
    const aging = years && target ? draw((cell.size * dt) / years, cell.carry.aging ?? 0, rnd) : { n: 0, carry: 0 };
    const aged = Math.min(aging.n, cell.size - deaths);
    clamped += aging.n - aged;
    aging.carry += aging.n - aged;

    const fert = cell.sex === 'f' ? opts.rates.fertility[cell.age_band] : 0;
    const birth = fert > 0 ? draw(cell.size * fert * dt, cell.carry.birth ?? 0, rnd) : { n: 0, carry: 0 };
    let boys = 0;
    for (let i = 0; i < birth.n; i++) if (rnd() < opts.rates.maleBirthRatio) boys++;

    const ok =
      deaths + aged + birth.n === 0 ||
      (await guarded(ctx, { flow: 'cohort', cohort_id: cell.id, region }, async () => {
        if (deaths > 0) {
          const ev = await openEvent(client, { idempotency_key: `${ctx.causedBy}:death:${cell.id}`, type: 'death', caused_by: ctx.causedBy, virtual_time: ctx.virtualTime });
          if (ev) await moveCell(client, ev, cell.id, -deaths);
        }
        if (aged > 0 && target) {
          const ev = await openEvent(client, { idempotency_key: `${ctx.causedBy}:aging:${cell.id}`, type: 'aging', caused_by: ctx.causedBy, virtual_time: ctx.virtualTime });
          if (ev) {
            const dest = await ensureCell(client, { region_code: region, ...target });
            await moveCell(client, ev, cell.id, -aged);
            await moveCell(client, ev, dest, aged);
          }
        }
        if (birth.n > 0) {
          const ev = await openEvent(client, { idempotency_key: `${ctx.causedBy}:birth:${cell.id}`, type: 'birth', caused_by: ctx.causedBy, virtual_time: ctx.virtualTime });
          if (ev) {
            for (const [sex, n] of [['f', birth.n - boys], ['m', boys]] as Array<[Sex, number]>) {
              if (n === 0) continue;
              const dest = await ensureCell(client, { region_code: region, age_band: '0_4', sex, income_band: 'none', work_status: 'child' });
              await moveCell(client, ev, dest, n);
            }
          }
        }
      }));
    if (!ok) {
      report.failures++;
      continue; // carry intacto: a célula fica como estava
    }
    report.deaths += deaths;
    report.aged += aged;
    report.births += birth.n;
    if (clamped > 0) {
      report.clamped += clamped;
      populationFlowMetrics.clampedTotal += clamped;
      ctx.log.warn({ cohort_id: cell.id, clamped, caused_by: ctx.causedBy }, 'população: débito limitado ao size da célula (sobra no carry)');
    }
    carryIds.push(cell.id);
    carryValues.push(JSON.stringify({ death: round9(death.carry), aging: round9(aging.carry), birth: round9(birth.carry), tick }));
  }
  if (carryIds.length > 0) {
    await client.query(
      // Mescla: as chaves da migração (F3-04: emigration, immigration, to:<r>, mtick) ficam.
      `UPDATE population_cohorts c SET carry = c.carry || v.carry
         FROM unnest($1::uuid[], $2::jsonb[]) AS v(id, carry) WHERE c.id = v.id`,
      [carryIds, carryValues],
    );
  }
}

/** Todos os fluxos de um tick. Nunca lança por dado de população (vira alerta). */
export async function runDemographicFlows(ctx: FlowCtx, opts: FlowOptions): Promise<FlowReport> {
  const report: FlowReport = { deaths: 0, births: 0, aged: 0, clamped: 0, individualDeaths: 0, skippedBusy: 0, familyBirths: 0, failures: 0 };
  const dt = opts.dtYears ?? (await dtYearsOf(ctx.client));
  const stages: Array<[string, () => Promise<void>]> = [
    ['individual_deaths', () => individualDeaths(ctx, opts, dt, report)],
    ['family_births', () => familyBirths(ctx, opts, dt, report)],
  ];
  const regions = await ctx.client.query<{ code: string }>('SELECT code FROM regions ORDER BY code');
  for (const r of regions.rows) stages.push([`cohorts:${r.code}`, () => cohortFlows(ctx, opts, dt, r.code, report)]);
  for (const [stage, fn] of stages) {
    // Falha inesperada fora dos savepoints internos (ex.: leitura): a etapa volta inteira.
    await ctx.client.query('SAVEPOINT lw_population_stage');
    try {
      await fn();
      await ctx.client.query('RELEASE SAVEPOINT lw_population_stage');
    } catch (err) {
      await ctx.client.query('ROLLBACK TO SAVEPOINT lw_population_stage');
      await ctx.client.query('RELEASE SAVEPOINT lw_population_stage');
      await ctx.client.query(`SET CONSTRAINTS ${LEDGER_CHECKS} DEFERRED`);
      report.failures++;
      await alert(ctx, { flow: stage, error: String((err as Error).message ?? err) });
    }
  }
  ctx.log.info({ caused_by: ctx.causedBy, ...report }, 'população: fluxos demográficos do tick');
  return report;
}

/** Peças comuns aos fluxos do tick reaproveitadas pela migração (F3-04, migration-flows.ts). */
export {
  guarded as runGuardedFlow,
  draw as drawWithCarry,
  dtYearsOf as demographicDtYears,
  probability as annualProbability,
  sliceIds as sliceProtection,
};

export function flowsTickHandler(opts: FlowOptions = { seed: 'mvp', rates: DEFAULT_POPULATION_RATES }) {
  return async (ctx: TickContext): Promise<void> => {
    await runDemographicFlows(ctx, opts);
  };
}
