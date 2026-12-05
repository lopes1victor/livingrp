import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { cohortConsumptionTotals, type CohortCellSize } from '../economy/cohorts.js';
import { configVersion } from '../economy/prices.js';
import { nextWeek, weekOf } from '../economy/weeks.js';
import { ensureOwnerAccount } from '../ledger/index.js';
import { promoteInTx, requestPromotion, seedPopulationMvp, worldVirtualTime } from '../population/index.js';
import { applyBps, baseApproval, dhondt, opinionFiscalMilli, plurality, splitVotes, approvalOf, type FiscalSnapshot } from './math.js';
import { recomputeOfficeLock } from './officeLock.js';
import { catalogConfig } from './lawCatalog.js';
import { ensureNpcInterests } from './interests.js';
import { seedOppositionBills } from './bills.js';
import {
  AREAS,
  MUNICIPALITIES,
  OPINION_RULES,
  PARTIES,
  POLL_BANDS,
  SEED_CONSUMPTION_TAX_BPS,
  SEED_INCOME_TAX_BPS,
  SEED_SHARES_BPS,
  STATE_JURISDICTION,
  type GovOptions,
  type Municipality,
  type PartyCode,
} from './options.js';

/**
 * Seed do governo (ADR 0011 §3.5): a eleição fictícia encerrada um dia virtual antes do início do
 * jogo, com o jogador como governador eleito (mandato reservado, vinculado no primeiro
 * `player.loaded`), a assembleia 5 × 5 × 5 por D'Hondt, prefeitos e câmaras agregadas, os 4
 * secretários, a primeira linha de `fiscal_params` (gasto_seed), o tesouro com saldo 0 e a pesquisa
 * da semana 0 (aprovação inicial positiva onde o governador venceu).
 *
 * Os eleitos NPC são promovidos das coortes pelo caminho do ADR 0006 (pedido `office`, evento
 * demográfico) no MESMO COMMIT do mandato, com recomputeOfficeLock. Paleto Bay entra em `regions`
 * com coortes semeadas pelo caminho do F3-01 (evento demográfico `seed`).
 *
 * Idempotente: a eleição `seed_election` é o marcador; rodar de novo não muda nada. Os projetos
 * da oposição ficam para a parte 2 (projetos de lei).
 */

/** Paleto Bay (§3.1): população inicial das coortes (padrão desta implementação, revisável). */
export const PALETO_BAY_POPULATION = 150;
/** Residências de Paleto Bay (catálogo ilustrativo, como as das outras regiões): o gerador de individualizados usa. */
export const PALETO_BAY_RESIDENCES = 15;

/** Voto para governador por região, em bps (§3.5). */
export const GOVERNOR_VOTE_BPS: Record<Municipality, Record<PartyCode, number>> = {
  los_santos: { renova: 4000, popular: 3600, mercado: 2400 },
  sandy_shores: { renova: 4300, popular: 3300, mercado: 2400 },
  paleto_bay: { renova: 4400, popular: 3200, mercado: 2400 },
};

/** Voto legislativo por região, em bps (§3.5), separado do voto para governador. */
export const LEGISLATIVE_VOTE_BPS: Record<Municipality, Record<PartyCode, number>> = {
  los_santos: { renova: 3400, popular: 3300, mercado: 3300 },
  sandy_shores: { renova: 3600, popular: 3300, mercado: 3100 },
  paleto_bay: { renova: 3500, popular: 3400, mercado: 3100 },
};

export const ASSEMBLY_SEATS: Record<Municipality, number> = { los_santos: 9, sandy_shores: 3, paleto_bay: 3 };
export const COUNCIL_SEATS: Record<Municipality, number> = { los_santos: 9, sandy_shores: 5, paleto_bay: 5 };
/** Suplentes gravados por lista (só a ordem, ainda não individualizados). */
export const LIST_SUBSTITUTES = 2;

export const GOVERNOR_PARTY: PartyCode = 'renova';
export const SEED_ELECTION_CODE = 'seed_election';

/** Pesos padrão do voto (§4.3), em milésimos (a configuração vem de GovOptions.voteWeights). */
export const VOTE_WEIGHTS = { party: 400, gov: 300, base: 300, interest: 250, deal: 250, theta: 100, epsilon: 20, offer_appoint: 250 } as const;

/** Perfil de quem é promovido para um cargo: adulto de 35 a 64 anos, empregado, renda média ou alta. */
const officeCellFilter = () => ({
  age_bands: ['35_44', '45_54', '55_64'] as ('35_44' | '45_54' | '55_64')[],
  work_statuses: ['employed'] as 'employed'[],
  income_bands: ['mid', 'high'] as ('mid' | 'high')[],
});

const DAY = 86_400_000;

export interface GovSeedReport {
  already: boolean;
  election_id: string;
  governor_mandate_id: string;
  npc_mandates: number;
  spending_seed_cents: number;
  rules_version: number;
}

/** Regras versionadas (pesos do voto, opinião, renda das coortes, tetos, comparecimento). */
export function govRulesConfig(o: GovOptions): Record<string, unknown> {
  return {
    vote_weights: { ...o.voteWeights, offer_appoint: o.offerAppoint },
    world_seed: o.worldSeed,
    opinion: OPINION_RULES,
    cohort_wage: o.cohortWage,
    cap_wage_per_worker: o.capWagePerWorker,
    cap_consumption_per_capita: o.capConsumptionPerCapita,
    turnout_bps: o.turnoutBps,
    term_days: o.termDays,
    // Catálogo de leis (ADR 0014 §4.2): só com a Leva 1 ligada, para as versões de hoje não mudarem.
    ...(o.laws ? { laws: catalogConfig(o.laws.seeds) } : {}),
  };
}

/** Versão das regras (cria se for nova): a mesma configuração dá sempre a mesma versão. */
export async function ensureGovRulesVersion(client: Pick<PoolClient, 'query'>, o: GovOptions): Promise<number> {
  const config = govRulesConfig(o);
  const hash = configVersion(config);
  const found = await client.query<{ version: number }>('SELECT version FROM gov_rules_versions WHERE config_hash = $1', [hash]);
  if (found.rows[0]) return found.rows[0].version;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:rules_versions'))`);
  const ins = await client.query<{ version: number }>(
    `INSERT INTO gov_rules_versions (version, config_hash, config)
     SELECT coalesce(max(version), 0) + 1, $1, $2::jsonb FROM gov_rules_versions
     ON CONFLICT (config_hash) DO NOTHING RETURNING version`,
    [hash, JSON.stringify(config)],
  );
  if (ins.rows[0]) return ins.rows[0].version;
  return (await client.query<{ version: number }>('SELECT version FROM gov_rules_versions WHERE config_hash = $1', [hash])).rows[0]!.version;
}

/** Id da jurisdição do estado (dono da conta do tesouro). */
export async function stateJurisdictionId(client: Pick<PoolClient, 'query'>): Promise<string> {
  const { rows } = await client.query<{ id: string }>('SELECT id FROM jurisdictions WHERE code = $1', [STATE_JURISDICTION]);
  return rows[0]!.id;
}

/** Conta do tesouro do estado (criada se não existir). Pode ficar negativa: dívida pública. */
export async function treasuryAccountId(client: PoolClient | Pool): Promise<string> {
  const owner = await stateJurisdictionId(client);
  return (await ensureOwnerAccount(client, { owner_kind: 'government', owner_id: owner })).id;
}

export async function currentCells(client: Pick<PoolClient, 'query'>, region: string): Promise<CohortCellSize[]> {
  const { rows } = await client.query<{ age_band: string; income_band: string; work_status: string; size: number }>(
    `SELECT age_band, income_band, work_status, sum(size)::int AS size FROM population_cohorts
      WHERE region_code = $1 AND size > 0 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
    [region],
  );
  return rows;
}

/** Eleitorado da região (§3.5): 7/10 da faixa 15_24 (por célula), 25+ inteiros, e os individualizados adultos. */
export async function electorateOf(client: Pick<PoolClient, 'query'>, region: string, at: Date): Promise<number> {
  const cells = await currentCells(client, region);
  let n = 0;
  for (const c of cells) {
    if (c.age_band === '0_4' || c.age_band === '5_14') continue;
    n += c.age_band === '15_24' ? Math.floor((c.size * 7) / 10) : c.size;
  }
  const ind = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM citizens
      WHERE kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing') AND region = $1
        AND (birth_date IS NULL OR birth_date <= ($2::timestamptz - interval '18 years')::date)`,
    [region, at],
  );
  return n + ind.rows[0]!.n;
}

/** Base de consumo e de renda das coortes da região agora (as mesmas funções do gov_treasury). */
export function cohortBases(region: string, cells: readonly CohortCellSize[], o: GovOptions): { consumption: number; income: number; people: number; workers: number } {
  const consumption = cohortConsumptionTotals(region, cells, o.prices).reduce((s, [, , amount]) => s + amount, 0);
  let income = 0;
  let people = 0;
  let workers = 0;
  for (const c of cells) {
    people += c.size;
    if (c.work_status !== 'employed') continue;
    workers += c.size;
    income += c.size * (o.cohortWage[c.income_band as keyof typeof o.cohortWage] ?? 0);
  }
  return { consumption, income, people, workers };
}

/** População do estado: coortes + individualizados vivos. */
export async function statePopulation(client: Pick<PoolClient, 'query'>): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT ((SELECT coalesce(sum(size), 0) FROM population_cohorts)
           + (SELECT count(*) FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing')))::int AS n`,
  );
  return rows[0]!.n;
}

interface OpenMandate {
  office: string;
  party: PartyCode;
  holder?: string;
  reservedFor?: 'player';
  start: Date;
  end: Date | null;
  causedBy: string;
}

async function openMandate(client: PoolClient, m: OpenMandate): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO mandates (office_code, holder_citizen_id, reserved_for, party_code, status, started_virtual, ends_virtual, caused_by)
     VALUES ($1, $2, $3, $4, 'active', $5, $6, $7) RETURNING id`,
    [m.office, m.holder ?? null, m.reservedFor ?? null, m.party, m.start, m.end, m.causedBy],
  );
  const id = rows[0]!.id;
  await client.query(
    `INSERT INTO mandate_events (mandate_id, kind, detail, caused_by, virtual_time) VALUES ($1, 'opened', $2::jsonb, $3, $4)`,
    [id, JSON.stringify({ office_code: m.office, party_code: m.party, holder_citizen_id: m.holder ?? null, reserved_for: m.reservedFor ?? null }), m.causedBy, m.start],
  );
  if (m.holder) await recomputeOfficeLock(client, m.holder);
  return id;
}

/**
 * Promove um NPC da coorte da região, filia ao partido e dá a ocupação do cargo (salário 0). O
 * seed usa a causa seed:gov:<cargo>; o suplente promovido quando a lista acabou usa a causa do fato
 * que abriu a vaga e um subject próprio (office_sub:<região>.<partido>.<posição>).
 */
export async function promoteOfficeHolder(
  client: PoolClient,
  office: { code: string; title: string },
  region: string,
  party: string,
  vt: Date,
  opts: { causedBy?: string; subject?: string } = {},
): Promise<string> {
  const causedBy = opts.causedBy ?? `seed:gov:${office.code}`;
  const subject = opts.subject ?? `office:${office.code}`;
  await requestPromotion(client, {
    subject_key: subject,
    trigger_kind: 'office',
    region,
    cell_filter: officeCellFilter(),
    caused_by: causedBy,
    virtual_time: vt,
    idempotency_key: opts.subject ? `${causedBy}:${subject}` : causedBy,
  });
  // O gatilho `office` vale 100 pontos (obrigatório, §7.1 do ADR 0006): sem meta nem cota.
  const out = await promoteInTx(client, subject, { threshold: 100, mandatoryPoints: 100 });
  if (!('citizen_id' in out)) throw new Error(`governo: ${office.code} sem promovido (${out.outcome})`);
  const citizen = out.citizen_id;
  await client.query(
    `INSERT INTO party_affiliations (citizen_id, party_code, valid_from, caused_by) VALUES ($1, $2, $3, $4)`,
    [citizen, party, vt, causedBy],
  );
  // O título do cargo faz o publicRoleOf (ADR 0010) reconhecê-lo como `official`. Salário 0: o
  // tesouro ainda não paga servidores (§11); o emprego da coorte continua sendo a renda dele.
  await client.query(
    `INSERT INTO occupations (citizen_id, title, salary_cents, pay_period, valid_from, caused_by, employment_type)
     VALUES ($1, $2, 0, 'weekly', $3, $4, 'employee')`,
    [citizen, office.title, vt, causedBy],
  );
  return citizen;
}

/**
 * Roda o seed do governo. Exige o seed da população antes (as coortes de Los Santos e Sandy Shores).
 */
export async function seedGovernment(pool: Pool, o: GovOptions): Promise<GovSeedReport> {
  // Paleto Bay: região e coortes (evento demográfico `seed`, chave seed:gov_paleto_bay:<célula>).
  await pool.query(`INSERT INTO regions (code, name) VALUES ('paleto_bay', 'Paleto Bay') ON CONFLICT (code) DO NOTHING`);
  await seedPopulationMvp(pool, { cells: { paleto_bay: PALETO_BAY_POPULATION }, residences: { paleto_bay: PALETO_BAY_RESIDENCES }, key: 'gov_paleto_bay' });

  const report = await seedGovernmentCore(pool, o);
  // Os 2 projetos da oposição (§5.1, parte 2): em votação desde o seed, idempotentes pela seed_key.
  await withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:seed'))`);
    await seedOppositionBills(client, o, await worldVirtualTime(client));
    // Interesses dos personagens políticos (emenda 3): uma vez por pessoa, também em mundo já semeado.
    await ensureNpcInterests(client, o.worldSeed);
  });
  return report;
}

async function seedGovernmentCore(pool: Pool, o: GovOptions): Promise<GovSeedReport> {
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gov:seed'))`);
    const existing = await client.query<{ id: string; detail: { spending_seed_cents: number; rules_version: number } }>(
      'SELECT id, detail FROM elections WHERE code = $1',
      [SEED_ELECTION_CODE],
    );
    if (existing.rows[0]) {
      const gov = await client.query<{ id: string }>(`SELECT id FROM mandates WHERE office_code = 'state.governor' AND caused_by = 'seed:gov:state.governor'`);
      const npc = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM mandates WHERE caused_by LIKE 'seed:gov:%' AND reserved_for IS NULL`);
      return {
        already: true,
        election_id: existing.rows[0].id,
        governor_mandate_id: gov.rows[0]!.id,
        npc_mandates: npc.rows[0]!.n,
        spending_seed_cents: existing.rows[0].detail.spending_seed_cents,
        rules_version: existing.rows[0].detail.rules_version,
      };
    }

    const vt = await worldVirtualTime(client);
    const termEnd = new Date(vt.getTime() + o.termDays * DAY);
    const electionVt = new Date(vt.getTime() - DAY);
    const week0 = weekOf(vt).period;
    // O tesouro começa na semana seguinte à do seed, como o consumo das coortes (que pula a
    // semana parcial): a semana do seed não tem receita e não pode ter gasto.
    const treasuryWeek1 = nextWeek(weekOf(vt)).period;
    const rulesVersion = await ensureGovRulesVersion(client, o);
    const offices = new Map(
      (await client.query<{ code: string; title: string }>('SELECT code, title FROM offices ORDER BY code')).rows.map((r) => [r.code, r]),
    );
    const office = (code: string) => {
      const r = offices.get(code);
      if (!r) throw new Error(`cargo desconhecido: ${code}`);
      return r;
    };

    // 1. Eleitorado e votos válidos por região (antes de promover os eleitos).
    const electorate: Record<string, number> = {};
    const valid: Record<string, number> = {};
    const govVotes: Record<string, Record<PartyCode, number>> = {};
    const legVotes: Record<string, Record<PartyCode, number>> = {};
    for (const r of MUNICIPALITIES) {
      electorate[r] = await electorateOf(client, r, vt);
      valid[r] = Math.floor((electorate[r] * o.turnoutBps) / 10_000);
      govVotes[r] = splitVotes(valid[r], GOVERNOR_VOTE_BPS[r]);
      legVotes[r] = splitVotes(valid[r], LEGISLATIVE_VOTE_BPS[r]);
    }

    const election = await client.query<{ id: string }>(
      `INSERT INTO elections (code, kind, election_virtual, offices, status, caused_by)
       VALUES ($1, 'general', $2, $3, 'closed', 'seed:gov:election') RETURNING id`,
      [SEED_ELECTION_CODE, electionVt, ['state.governor', 'state.vice_governor', 'state.assembly', ...MUNICIPALITIES.map((r) => `city.${r}.mayor`)]],
    );
    const electionId = election.rows[0]!.id;
    const result = (officeCode: string, region: string, party: PartyCode, ref: string, votes: number) =>
      client.query(
        `INSERT INTO election_results (election_id, office_code, region_code, party_code, candidate_ref, votes) VALUES ($1, $2, $3, $4, $5, $6)`,
        [electionId, officeCode, region, party, ref, votes],
      );

    // 2. Governador: mandato reservado ao jogador, sem titular (vinculado no primeiro player.loaded).
    const governorMandate = await openMandate(client, {
      office: 'state.governor',
      party: GOVERNOR_PARTY,
      reservedFor: 'player',
      start: vt,
      end: termEnd,
      causedBy: 'seed:gov:state.governor',
    });
    for (const r of MUNICIPALITIES) {
      for (const p of PARTIES) {
        await result('state.governor', r, p, p === GOVERNOR_PARTY ? `mandate:${governorMandate}` : `party:${p}`, govVotes[r]![p]);
      }
    }
    let npcMandates = 0;
    const elect = async (code: string, region: string, party: PartyCode) => {
      const holder = await promoteOfficeHolder(client, office(code), region, party, vt);
      const id = await openMandate(client, { office: code, party, holder, start: vt, end: code.startsWith('state.secretary.') ? null : termEnd, causedBy: `seed:gov:${code}` });
      npcMandates++;
      return { id, holder };
    };

    // 3. Vice da chapa vencedora.
    await elect('state.vice_governor', 'los_santos', GOVERNOR_PARTY);

    // 4. Prefeitos (maioria simples do voto executivo do município) e câmaras (D'Hondt sobre o legislativo).
    for (const r of MUNICIPALITIES) {
      const winner = plurality(govVotes[r]!);
      const mayor = await elect(`city.${r}.mayor`, r, winner);
      for (const p of PARTIES) {
        await result(`city.${r}.mayor`, r, p, p === winner ? `citizen:${mayor.holder}` : `party:${p}`, govVotes[r]![p]);
      }
      const council = dhondt(legVotes[r]!, COUNCIL_SEATS[r]);
      for (const p of PARTIES) {
        await client.query(`INSERT INTO council_seats (region_code, party_code, seats) VALUES ($1, $2, $3)`, [r, p, council[p]]);
      }
    }

    // 5. Assembleia: D'Hondt por região sobre o voto legislativo; cadeiras na ordem dos partidos.
    for (const r of MUNICIPALITIES) {
      const seats = dhondt(legVotes[r]!, ASSEMBLY_SEATS[r]);
      let n = 0;
      for (const p of PARTIES) {
        await result('state.assembly', r, p, `party:${p}`, legVotes[r]![p]);
        for (let rank = 1; rank <= seats[p] + LIST_SUBSTITUTES; rank++) {
          let citizen: string | null = null;
          if (rank <= seats[p]) {
            n++;
            citizen = (await elect(`state.deputy.${r}.${n}`, r, p)).holder;
          }
          await client.query(
            `INSERT INTO party_lists (region_code, party_code, rank, citizen_id, legislative_votes) VALUES ($1, $2, $3, $4, $5)`,
            [r, p, rank, citizen, legVotes[r]![p]],
          );
        }
      }
    }
    await assignAssemblyPresident(client, GOVERNOR_PARTY, 'seed:gov:assembly_president', vt);

    // 6. Secretários: nomeados pela chapa vencedora (sem prazo).
    for (const a of AREAS) await elect(`state.secretary.${a}`, 'los_santos', GOVERNOR_PARTY);

    // 7. Parâmetros fiscais (valem da semana seguinte ao seed): gasto_seed = a cohort_tax que as coortes do seed pagariam
    //    numa semana (§6.2), com as células depois das promoções.
    let spendingSeed = 0;
    for (const r of MUNICIPALITIES) {
      const b = cohortBases(r, await currentCells(client, r), o);
      spendingSeed += applyBps(b.consumption, SEED_CONSUMPTION_TAX_BPS) + applyBps(b.income, SEED_INCOME_TAX_BPS);
    }
    await client.query(
      `INSERT INTO fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'seed:gov:fiscal')`,
      [treasuryWeek1, SEED_INCOME_TAX_BPS, SEED_CONSUMPTION_TAX_BPS, spendingSeed, JSON.stringify(SEED_SHARES_BPS)],
    );
    // Tesouro com saldo 0: a conta existe, nenhum lançamento (a E6 recusa linha fora das famílias).
    await treasuryAccountId(client);

    // 8. Pesquisa da semana 0 (§7): base da região; o termo fiscal é 0 (parâmetros do seed).
    const popSeed = await statePopulation(client);
    const seedSnap: FiscalSnapshot = {
      income_tax_bps: SEED_INCOME_TAX_BPS,
      consumption_tax_bps: SEED_CONSUMPTION_TAX_BPS,
      spend: Object.fromEntries(AREAS.map((a) => [a, applyBps(spendingSeed, SEED_SHARES_BPS[a])])) as FiscalSnapshot['spend'],
      population: popSeed,
    };
    for (const r of MUNICIPALITIES) {
      const base = baseApproval(GOVERNOR_PARTY, GOVERNOR_VOTE_BPS[r]);
      for (const band of POLL_BANDS) {
        const f = opinionFiscalMilli(band, seedSnap, seedSnap);
        await client.query(
          `INSERT INTO opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version, caused_by)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'seed:gov:opinion')`,
          [r, band, week0, approvalOf(base.base, f.fiscal), JSON.stringify({ ...base, fiscal: f.fiscal, fiscal_parts: f.parts, public_facts: 0 }), rulesVersion],
        );
      }
    }

    await client.query(`UPDATE elections SET detail = $2::jsonb WHERE id = $1`, [
      electionId,
      JSON.stringify({ electorate, valid, pop_seed: popSeed, spending_seed_cents: spendingSeed, rules_version: rulesVersion, week0, treasury_from_week: treasuryWeek1, term_end: termEnd }),
    ]);
    return { already: false, election_id: electionId, governor_mandate_id: governorMandate, npc_mandates: npcMandates, spending_seed_cents: spendingSeed, rules_version: rulesVersion };
  });
}

/**
 * Presidência da assembleia (§3.3): ao deputado em exercício do partido com mais cadeiras em
 * exercício; empate, o do governador, depois a ordem renova, popular, mercado; dentro do partido,
 * o menor office_code. Só atribui se não há presidente ativo.
 */
export async function assignAssemblyPresident(client: PoolClient, governorParty: PartyCode, causedBy: string, vt: Date): Promise<string | null> {
  const has = await client.query(`SELECT 1 FROM mandates WHERE role = 'assembly_president' AND status = 'active'`);
  if ((has.rowCount ?? 0) > 0) return null;
  const { rows } = await client.query<{ id: string }>(
    `WITH seats AS (
       SELECT party_code, count(*) AS n FROM mandates
        WHERE office_code LIKE 'state.deputy.%' AND status = 'active' GROUP BY party_code
     )
     SELECT m.id FROM mandates m JOIN seats s ON s.party_code = m.party_code JOIN parties p ON p.code = m.party_code
      WHERE m.office_code LIKE 'state.deputy.%' AND m.status = 'active'
      ORDER BY s.n DESC, (m.party_code = $1) DESC, p.position, m.office_code
      LIMIT 1`,
    [governorParty],
  );
  const id = rows[0]?.id ?? null;
  if (!id) return null;
  await client.query(`UPDATE mandates SET role = 'assembly_president' WHERE id = $1`, [id]);
  await client.query(
    `INSERT INTO mandate_events (mandate_id, kind, detail, caused_by, virtual_time) VALUES ($1, 'role_changed', '{"role":"assembly_president"}'::jsonb, $2, $3)`,
    [id, causedBy, vt],
  );
  return id;
}
