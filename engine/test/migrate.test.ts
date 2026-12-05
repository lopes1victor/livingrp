import { appendFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, loadMigrations, runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const EXPECTED_TABLES = [
  'abstract_wage_arrears',
  'accounts',
  'activity_jobs',
  'admin_actions',
  'agent_decisions',
  'agent_offers',
  'aggression_evaluations',
  'aggression_scenes',
  'aggression_triggers',
  'agr_rules_versions',
  'ai_budget_counters',
  'ai_usage',
  'appointment_waits',
  'bill_events',
  'bill_positions',
  'bill_votes',
  'bills',
  'bridge_commands',
  'business_successions',
  'capture_attempts',
  'case_evidence',
  'citizen_activity',
  'citizen_activity_log',
  'citizen_position_log',
  'citizen_status_log',
  'citizens',
  'cohort_consumption',
  'commitment_events',
  'commitments',
  'conspiracies',
  'conspiracy_events',
  'conspiracy_members',
  'contract_pay_periods',
  'council_seats',
  'custody',
  'custody_arrests',
  'custody_slots',
  'demographic_events',
  'demographic_moves',
  'dir_rules_versions',
  'economy_checks',
  'economy_endowments',
  'economy_household_weeks',
  'election_results',
  'elections',
  'fiscal_params',
  'flagrante_records',
  'gov_actions',
  'gov_bonds',
  'gov_budget_freezes',
  'gov_cohort_tax_bases',
  'gov_credit_ratings',
  'gov_crisis_weeks',
  'gov_escort_rules',
  'gov_fiscal_crisis',
  'gov_payables',
  'gov_policy_reactions',
  'gov_rules_versions',
  'gov_staff',
  'gov_treasury_checks',
  'gov_treasury_weeks',
  'household_debt_payments',
  'household_debts',
  'household_members',
  'households',
  'incidents',
  'job_offers',
  'job_vacancies',
  'jurisdictions',
  'justice_jobs',
  'justice_rules',
  'karma_entries',
  'ledger_entries',
  'ledger_transactions',
  'legal_cases',
  'mandate_events',
  'mandates',
  'memories',
  'money_request_commands',
  'money_requests',
  'motorcade_crew',
  'motorcade_members',
  'motorcade_transitions',
  'motorcades',
  'npc_interests',
  'npc_proactive_messages',
  'occupations',
  'offices',
  'opinion_snapshots',
  'parties',
  'party_affiliations',
  'party_lists',
  'perceptions',
  'place_aliases',
  'places',
  'player_down_episodes',
  'police_operation_members',
  'police_operations',
  'police_patrol_rules',
  'police_patrol_transitions',
  'police_patrol_units',
  'police_stops',
  'political_acts',
  'political_campaigns',
  'political_evaluations',
  'political_selections',
  'political_triggers',
  'population_cohorts',
  'population_reconciliations',
  'press_articles',
  'prison_visits',
  'promotion_requests',
  'regions',
  'rel_rules_versions',
  'relationship_entries',
  'relationship_state',
  'schema_migrations',
  'social_acts',
  'story_decision_effects',
  'story_decisions',
  'story_flags',
  'story_runs',
  'story_transitions',
  'street_dialogues',
  'system_alerts',
  'target_sightings',
  'task_signals',
  'task_transitions',
  'tasks',
  'vehicle_position_log',
  'vehicles',
  'warrants',
  'world_clock',
  'world_events',
  'world_snapshots',
  'world_ticks',
];

describe('runner de migrações', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase('migrate');
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('lê os arquivos NNNN_nome.sql em ordem', async () => {
    const migrations = await loadMigrations();
    expect(migrations.length).toBeGreaterThan(0);
    expect(migrations[0]?.filename).toBe('0001_esquema_base.sql');
    const versions = migrations.map((m) => m.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it('aplica do zero e cria o esquema base', async () => {
    const result = await runMigrations(db.pool);
    expect(result.applied).toContain('0001_esquema_base.sql');
    expect(result.skipped).toEqual([]);

    const { rows } = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(EXPECTED_TABLES);

    const clock = await db.pool.query('SELECT virtual_time, time_scale FROM world_clock');
    expect(clock.rowCount).toBe(1);
  });

  it('cria os dois índices de player.position: o da 0009 e o por virtual_time da 0029', async () => {
    const { rows } = await db.pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'world_events' AND indexdef LIKE '%player.position%'
        ORDER BY indexname`,
    );
    expect(rows.map((r) => r.indexname)).toEqual(['world_events_player_position_idx', 'world_events_player_position_vt_idx']);
    // 0009: última posição por jogador (não muda).
    expect(rows[0]!.indexdef).toMatch(/\(\(payload ->> 'citizenid'::text\)\), ingest_seq DESC\) WHERE \(type = 'player\.position'::text\)$/);
    // 0029: o que a 0022 queria (janela por virtual_time).
    expect(rows[1]!.indexdef).toMatch(/USING btree \(virtual_time\) WHERE \(type = 'player\.position'::text\)$/);
  });

  it('0061: índice de memories por caused_by (R6 do #130), e o "já é público" do diretor o usa', async () => {
    const { rows } = await db.pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'memories_caused_by_idx'`,
    );
    expect(rows[0]?.indexdef).toContain('ON public.memories USING btree (caused_by) WHERE (caused_by IS NOT NULL)');
    // O SET vale só na conexão: a mesma para o SET e para o EXPLAIN.
    const client = await db.pool.connect();
    try {
      await client.query('SET enable_seqscan = off');
      const forced = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT 1 FROM memories p WHERE p.caused_by = 'dir:x' AND starts_with(p.source, 'public:')`,
      );
      expect(forced.rows.map((r) => r['QUERY PLAN']).join(' ')).toMatch(/memories_caused_by_idx/);
    } finally {
      await client.query('RESET enable_seqscan');
      client.release();
    }
  });

  it('0062 (DIR-05): jobs do atentado, gatilho `contract`, crime `conspiracy` e os eventos da conspiração, com as listas inteiras', async () => {
    const def = async (name: string) =>
      (await db.pool.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`, [name])).rows[0]?.d ?? '';
    const jobs = await def('activity_jobs_kind_check');
    for (const k of ['layer_a', 'layer_b_plan', 'layer_c_step', 'relevance', 'agr_eval', 'agr_close', 'pol_select', 'pol_eval', 'pol_strike', 'dir_contract_pay', 'agr_restitution']) {
      expect(jobs).toContain(`'${k}'`);
    }
    for (const c of ['aggression_triggers_kind_check', 'aggression_evaluations_trigger_check']) {
      for (const k of ['provocation', 'encounter', 'scene_step', 'contract']) expect(await def(c)).toContain(`'${k}'`);
    }
    const events = await def('conspiracy_events_kind_check');
    for (const k of ['formed', 'joined', 'refused', 'armed', 'warning', 'aborted', 'contracted', 'paid', 'strike', 'executed']) expect(events).toContain(`'${k}'`);
    const ok = async (c: string) => (await db.pool.query<{ ok: boolean }>('SELECT lw_justice_crime_ok($1) AS ok', [c])).rows[0]!.ok;
    for (const c of ['theft', 'robbery', 'assault', 'kidnapping', 'attempted_homicide', 'homicide', 'corruption', 'abuse_of_power', 'escape', 'conspiracy']) {
      expect(await ok(c)).toBe(true);
    }
    expect(await ok('arson')).toBe(false);
    // Uma vez por conspiração: contracted, paid e executed; strike repete (uma por tentativa).
    const once = (await db.pool.query<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'conspiracy_events_once'`)).rows[0]!.d;
    for (const k of ['contracted', 'paid', 'executed']) expect(once).toContain(`'${k}'`);
    expect(once).not.toContain("'strike'");
  });

  it('é reexecutável sem efeito', async () => {
    const before = await db.pool.query('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version');
    const second = await runMigrations(db.pool);
    const third = await runMigrations(db.pool);
    expect(second.applied).toEqual([]);
    expect(third.applied).toEqual([]);
    expect(second.skipped).toContain('0001_esquema_base.sql');
    const after = await db.pool.query('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version');
    expect(after.rows).toEqual(before.rows);
    const clock = await db.pool.query('SELECT count(*)::int AS n FROM world_clock');
    expect(clock.rows[0].n).toBe(1);
  });

  it('execuções concorrentes não aplicam a mesma migração duas vezes', async () => {
    const fresh = await createTestDatabase('migrate_conc');
    try {
      const results = await Promise.all([runMigrations(fresh.pool), runMigrations(fresh.pool)]);
      const appliedTotal = results.flatMap((r) => r.applied);
      expect(appliedTotal.filter((f) => f === '0001_esquema_base.sql')).toHaveLength(1);
    } finally {
      await fresh.drop();
    }
  });

  it('world_clock só admite uma linha', async () => {
    await expect(
      db.pool.query(`INSERT INTO world_clock (id, virtual_time) VALUES (false, now())`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`INSERT INTO world_clock (id, virtual_time) VALUES (true, now())`),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('0026 fora de ordem (regra 3): aplicada depois da 0032 dá o mesmo esquema da ordem normal', async () => {
    // Banco existente com tudo até a 0032, menos a 0026 (que entra depois, pelo runner). A 0034
    // depende da 0026 (flagrante_records, justice_rules), então sai junto e entra depois dela; a 0044
    // (patrulha) regrava a lista de tasks_movement_types da 0034, então entra depois das duas.
    const late = await createTestDatabase('migrate_0026');
    const dir = await mkdtemp(join(tmpdir(), 'lw-migrations-'));
    try {
      await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
      await rm(join(dir, '0026_justica_base_legal.sql'));
      await rm(join(dir, '0034_justica_operacao_custodia.sql'));
      await rm(join(dir, '0044_policia_patrulha.sql'));
      // A 0049 (história) regrava o CHECK bridge_commands_known_type depois da 0044: entra depois dela
      // (e a 0050, que referencia a 0049, junto).
      await rm(join(dir, '0049_historia_cenas.sql'));
      await rm(join(dir, '0050_historia_efeitos.sql'));
      // A 0059 (AGR-04) acrescenta colunas e CHECKs em incidents e perceptions, da 0026: sai junto e entra
      // por último (o CHECK do informante sem nome é achado pela definição).
      await rm(join(dir, '0059_agressao_consequencias.sql'));
      // A 0060 (AGR-03) regrava o CHECK bridge_commands_known_type da 0049: entra depois dela.
      await rm(join(dir, '0060_agressao_ponte.sql'));
      // A 0062 (DIR-05) recria lw_justice_crime_ok, da 0026, e os CHECKs da 0059: entra depois delas.
      await rm(join(dir, '0062_diretor_atentado.sql'));
      await runMigrations(late.pool, { dir });
      await late.pool.query(
        `INSERT INTO places (code, name, kind, region, x, y, z, heading, source) VALUES ('abrigo:t', 'Abrigo', 'shelter', 'los_santos', 0, 0, 0, 0, 'teste')`,
      );
      const second = await runMigrations(late.pool);
      expect(second.applied).toEqual([
        '0026_justica_base_legal.sql',
        '0034_justica_operacao_custodia.sql',
        '0044_policia_patrulha.sql',
        '0049_historia_cenas.sql',
        '0050_historia_efeitos.sql',
        '0059_agressao_consequencias.sql',
        '0060_agressao_ponte.sql',
        '0062_diretor_atentado.sql',
      ]);
      const shape = async (pool: TestDatabase['pool']) =>
        (
          await pool.query<{ t: string }>(
            `SELECT string_agg(x, E'
' ORDER BY x) AS t FROM (
               SELECT r.relname || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) AS x
                 FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
                WHERE r.relname IN ('places', 'incidents', 'perceptions', 'legal_cases', 'case_evidence', 'warrants', 'flagrante_records', 'justice_rules')
               UNION ALL
               SELECT tablename || ':' || indexname || ':' || indexdef FROM pg_indexes
                WHERE schemaname = 'public' AND tablename IN ('incidents', 'perceptions', 'legal_cases', 'case_evidence', 'warrants', 'flagrante_records')) s`,
          )
        ).rows[0]!.t;
      expect(await shape(late.pool)).toBe(await shape(db.pool));
      expect(await shape(db.pool)).toMatch(/places_kind_check:CHECK .*'shelter'.*'police_station'.*'prison'/);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await late.drop();
    }
  });

  it('0034 fora de ordem (regra 3): aplicada por último (por exemplo, depois da 0033) dá o mesmo esquema', async () => {
    const late = await createTestDatabase('migrate_0034');
    const dir = await mkdtemp(join(tmpdir(), 'lw-migrations-'));
    try {
      await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
      // A 0044 (patrulha) regrava a lista de tasks_movement_types da 0034: sai junto e entra depois.
      await rm(join(dir, '0034_justica_operacao_custodia.sql'));
      await rm(join(dir, '0044_policia_patrulha.sql'));
      await rm(join(dir, '0049_historia_cenas.sql'));
      await rm(join(dir, '0050_historia_efeitos.sql'));
      await rm(join(dir, '0060_agressao_ponte.sql'));
      await runMigrations(late.pool, { dir });
      const second = await runMigrations(late.pool);
      expect(second.applied).toEqual([
        '0034_justica_operacao_custodia.sql',
        '0044_policia_patrulha.sql',
        '0049_historia_cenas.sql',
        '0050_historia_efeitos.sql',
        '0060_agressao_ponte.sql',
      ]);
      const tables = ['places', 'flagrante_records', 'tasks', 'police_operations', 'police_operation_members', 'target_sightings', 'capture_attempts',
        'custody_slots', 'custody', 'custody_arrests', 'prison_visits', 'justice_jobs'];
      const shape = async (pool: TestDatabase['pool']) =>
        (
          await pool.query<{ t: string }>(
            `SELECT string_agg(x, E'
' ORDER BY x) AS t FROM (
               SELECT r.relname || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) AS x
                 FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid WHERE r.relname = ANY($1)
               UNION ALL
               SELECT tablename || ':' || indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1)
               UNION ALL
               SELECT event_object_table || ':' || trigger_name || ':' || action_timing || ' ' || event_manipulation
                 FROM information_schema.triggers WHERE event_object_table = ANY($1)
               UNION ALL
               SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '')
                 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1)) s`,
            [tables],
          )
        ).rows[0]!.t;
      expect(await shape(late.pool)).toBe(await shape(db.pool));
      expect(await shape(db.pool)).toMatch(/tasks_movement_types.*POLICE_ESCORT/);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await late.drop();
    }
  });

  it('0035 (AGR-02) em qualquer ordem relativa à 0033 e à 0034 (regra 3): o mesmo esquema', async () => {
    // A 0033 (governo, #80) e a 0034 (justiça, etapa 2) são as reais.
    const shape = async (pool: TestDatabase['pool']) =>
      (
        await pool.query<{ t: string }>(
          `SELECT string_agg(x, E'
' ORDER BY x) AS t FROM (
             SELECT r.relname || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) AS x
               FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
              WHERE r.relname IN ('activity_jobs', 'aggression_triggers', 'aggression_scenes', 'aggression_evaluations', 'agr_rules_versions', 'player_down_episodes')
             UNION ALL
             SELECT tablename || ':' || indexname || ':' || indexdef FROM pg_indexes
              WHERE schemaname = 'public' AND tablename IN ('activity_jobs', 'aggression_triggers', 'aggression_scenes', 'aggression_evaluations', 'agr_rules_versions', 'player_down_episodes')
             UNION ALL
             SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name IN ('aggression_triggers', 'aggression_scenes', 'aggression_evaluations', 'agr_rules_versions', 'player_down_episodes')) s`,
        )
      ).rows[0]!.t;
    const dirs: string[] = [];
    const dbs: TestDatabase[] = [];
    try {
      const mk = async (files: Record<string, string>, skip: string[]) => {
        const dir = await mkdtemp(join(tmpdir(), 'lw-migrations-'));
        dirs.push(dir);
        await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
        for (const s of skip) await rm(join(dir, s));
        for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
        return dir;
      };
      const no34 = '0034_justica_operacao_custodia.sql';
      const no35 = '0035_agressao_regras_briga.sql';
      const no33 = '0033_governo_nucleo.sql';
      // A 0039 (painel) usa lw_gov_append_only, da 0033: sem a 0033 ela também chega depois.
      const no39 = '0039_governo_painel.sql';
      // A 0036 (leis, F5-14) também depende da 0033.
      const no36 = '0036_governo_leis.sql';
      // A 0040 (escolta) usa offices e lw_gov_append_only, da 0033, e reescreve o CHECK da 0039.
      const no40 = '0040_governo_escolta.sql';
      // A 0044 (patrulha) usa a 0033 (lw_gov_append_only) e regrava a lista de tipos da 0034.
      const no44 = '0044_policia_patrulha.sql';
      // A 0045 (seguranças) acrescenta uma coluna em gov_staff, da 0040.
      const no45 = '0045_governo_segurancas.sql';
      // A 0047 (estado quebrado) usa lw_gov_append_only, da 0033, e recria a lista de emissão da 0033.
      const no47 = '0047_governo_crise_fiscal.sql';
      // A 0049 (história) regrava o CHECK bridge_commands_known_type da 0044: entra depois dela.
      const no49 = '0049_historia_cenas.sql';
      // A 0050 (efeitos das decisões) referencia story_decisions, da 0049: sai junto.
      const no50 = '0050_historia_efeitos.sql';
      // A 0051 (comboio em formação) reescreve CHECKs de gov_staff e motorcade_members, da 0040.
      const no51 = '0051_comboio_formacao.sql';
      // A 0052 (contingenciamento) usa lw_gov_append_only, da 0033.
      const no52 = '0052_governo_contingenciamento.sql';
      // A 0053 (interesses) usa lw_gov_append_only, da 0033, e as funções do voto da 0036.
      const no53 = '0053_interesses_politicos.sql';
      // A 0055 (residência) recria o CHECK do papel em gov_staff, da 0040.
      const no55 = '0055_governo_residencia.sql';
      // A 0056 (diretor político) usa lw_gov_append_only, da 0033, e bills, da 0036; reescreve o CHECK
      // de activity_jobs.kind com a lista UNIDA, igual à da 0059. Aqui ela chega DEPOIS da 0059 (que
      // fica no primeiro lote), e o CHECK tem de sair igual ao da ordem normal.
      const no56 = '0056_diretor_politico.sql';
      // A 0058 (conspiração) usa lw_gov_append_only, da 0033, e political_acts, da 0056: sai junto.
      const no58 = '0058_diretor_conspiracao.sql';
      // A 0060 (briga pela ponte) regrava o CHECK bridge_commands_known_type da 0049: entra depois dela.
      const no60 = '0060_agressao_ponte.sql';
      // A 0062 (atentado) recria CHECKs de conspiracy_events, da 0058, e o de activity_jobs.kind no mesmo
      // texto da 0056 e da 0059: sai junto.
      const no62 = '0062_diretor_atentado.sql';
      // A 0063 (imprensa) usa lw_gov_append_only, da 0033.
      const no63 = '0063_imprensa_noticias.sql';
      // Ordem normal: 0033, 0034, 0035.
      const normal = await createTestDatabase('migrate_0035n');
      dbs.push(normal);
      await runMigrations(normal.pool, { dir: await mk({}, []) });
      const full = await mk({}, []);
      // A 0035 aplicada sem a 0033 (e sem a 0034): as duas chegam depois, fora de ordem.
      const early = await createTestDatabase('migrate_0035e');
      dbs.push(early);
      await runMigrations(early.pool, { dir: await mk({}, [no33, no34, no36, no39, no40, no44, no45, no47, no49, no50, no51, no52, no53, no55, no56, no58, no60, no62, no63]) });
      const second = await runMigrations(early.pool, { dir: full });
      expect(second.applied).toEqual([no33, no34, no36, no39, no40, no44, no45, no47, no49, no50, no51, no52, no53, no55, no56, no58, no60, no62, no63]);
      expect(await shape(early.pool)).toBe(await shape(normal.pool));
      // 0033 e 0035 aplicadas, 0034 por último.
      const mid = await createTestDatabase('migrate_0035m');
      dbs.push(mid);
      await runMigrations(mid.pool, { dir: await mk({}, [no34, no44, no49, no50, no60]) });
      const last = await runMigrations(mid.pool, { dir: full });
      expect(last.applied).toEqual([no34, no44, no49, no50, no60]);
      expect(await shape(mid.pool)).toBe(await shape(normal.pool));
      // A 0056 (diretor) e a 0059 (AGR-04) escrevem o mesmo texto: a lista unida, terminando em
      // agr_restitution, na mesma ordem (o pg_get_constraintdef guarda a ordem escrita).
      expect(await shape(normal.pool)).toMatch(
        /activity_jobs_kind_check:CHECK .*'layer_a'.*'layer_b_plan'.*'layer_c_step'.*'relevance'.*'agr_eval'.*'agr_close'.*'pol_select'.*'pol_eval'.*'pol_strike'.*'dir_contract_pay'.*'agr_restitution'/,
      );
    } finally {
      for (const d of dirs) await rm(d, { recursive: true, force: true });
      for (const d of dbs) await d.drop();
    }
  });

  it('recusa migração já aplicada cujo arquivo foi alterado', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lw-migrations-'));
    try {
      await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
      await appendFile(join(dir, '0001_esquema_base.sql'), '\n-- alteração indevida\n');
      await expect(runMigrations(db.pool, { dir })).rejects.toThrow(/checksum/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checksum ignora diferença CRLF/LF (core.autocrlf do clone)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lw-migrations-'));
    try {
      const original = (await loadMigrations())[0]!;
      const lf = original.sql.replace(/\r\n/g, '\n');
      await writeFile(join(dir, original.filename), lf.replace(/\n/g, '\r\n'));
      const crlf = (await loadMigrations(dir))[0]!;
      expect(crlf.checksum).toBe(original.checksum);
      await expect(runMigrations(db.pool, { dir })).resolves.toMatchObject({ applied: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('migração com erro é revertida por inteiro e não é registrada', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lw-migrations-'));
    try {
      await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
      await writeFile(
        join(dir, '9999_quebrada.sql'),
        'CREATE TABLE lw_tmp_quebrada (id int);\nSELECT * FROM tabela_que_nao_existe;\n',
      );
      await expect(runMigrations(db.pool, { dir })).rejects.toThrow(/9999_quebrada/);
      const t = await db.pool.query(`SELECT to_regclass('public.lw_tmp_quebrada') AS t`);
      expect(t.rows[0].t).toBeNull();
      const m = await db.pool.query('SELECT 1 FROM schema_migrations WHERE version = 9999');
      expect(m.rowCount).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
