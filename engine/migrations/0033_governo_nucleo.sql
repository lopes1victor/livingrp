-- 0033 — Governo jogável, parte 1: o núcleo do estado (ADR 0011 §3, §6, §7, §12).
--
-- Partidos (tabela fechada), cargos (lista fechada), filiações, listas partidárias, cadeiras
-- agregadas das câmaras, mandatos (com o log só de acréscimo mandate_events), eleições e
-- resultados, versões das regras, parâmetros fiscais versionados (fiscal_params), o marcador do
-- job do tesouro (gov_treasury_weeks), as bases da receita das coortes (gov_cohort_tax_bases), a
-- conferência E6 (gov_treasury_checks) e a pesquisa por município × faixa de renda
-- (opinion_snapshots). A família de emissão gov:cohort_tax: entra na lista fechada de
-- lw_world_tick_issue_key_allowed (ADR 0008 §2.1).
--
-- Fica para as partes seguintes: projetos de lei e votos (bills, bill_events, bill_votes), ações
-- do painel (gov_actions) e distritos.
--
-- Depende de 0001 (citizens, accounts), 0004/0023 (lw_ledger_check_restricted e
-- lw_world_tick_issue_key_allowed) e 0017 (regions, lw_caused_by_ok). Não insere NPC nem região
-- (Paleto Bay e os eleitos vêm do seed do governo, com evento demográfico: regra 7). Só cria
-- objetos novos e troca duas funções que nenhuma outra migração pendente toca (a 0026 do ADR 0009
-- não mexe em lw_world_tick_issue_key_allowed nem em lw_ledger_check_restricted): mesmo resultado
-- em qualquer ordem relativa a ela.

-- ===========================================================================
-- 1. Emissão com causa tick: ganha a família gov:cohort_tax: (ADR 0011 §6.3)
-- ===========================================================================
-- Nenhuma outra família gov: emite: gov:spend: com causa tick: como chave de emissão é recusado
-- no COMMIT por lw_ledger_check_restricted (GOV-15).
CREATE OR REPLACE FUNCTION lw_world_tick_issue_key_allowed(p_key text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_key ~ '^econ:(wage|endow):\S' OR p_key ~ '^gov:cohort_tax:\S'
$$;

-- Mesma função da 0023, só com a mensagem da lista fechada atualizada (o serviço do ledger já
-- diz o mesmo). Nenhuma migração pendente troca esta função.
CREATE OR REPLACE FUNCTION lw_ledger_check_restricted() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_code      text;
  v_key       text;
  v_caused_by text;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN
    IF NEW.idempotency_key LIKE 'money_request:%' AND NOT EXISTS (
         SELECT 1 FROM money_requests
          WHERE ledger_transaction_id = NEW.id
            AND status = 'confirmed'
            AND NEW.idempotency_key = 'money_request:' || id::text) THEN
      RAISE EXCEPTION 'ledger: a chave % é reservada à liquidação do pedido de dinheiro', NEW.idempotency_key
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END IF;

  SELECT code INTO v_code FROM accounts WHERE id = NEW.account_id;
  IF v_code = 'ext:qbox' THEN
    IF NOT EXISTS (SELECT 1 FROM money_requests
                    WHERE ledger_transaction_id = NEW.transaction_id AND lw_money_settlement_matches(id)) THEN
      RAISE EXCEPTION 'ledger: lançamento em ext:qbox só pela liquidação exata de um pedido de dinheiro confirmado'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF v_code = 'sys:world' AND NEW.amount_cents < 0 THEN
    SELECT idempotency_key, caused_by INTO v_key, v_caused_by
      FROM ledger_transactions WHERE id = NEW.transaction_id;
    IF NOT lw_world_issue_allowed(v_caused_by) THEN
      RAISE EXCEPTION 'ledger: emissão em sys:world exige caused_by seed:/tick:/admin: (recebido %)', v_caused_by
        USING ERRCODE = 'check_violation';
    END IF;
    -- ADR 0008 §2.1 e ADR 0011 §6.3: com tick:, só a lista fechada de lw_world_tick_issue_key_allowed.
    IF v_caused_by LIKE 'tick:%' AND NOT lw_world_tick_issue_key_allowed(v_key) THEN
      RAISE EXCEPTION 'ledger: emissão com tick: só para as famílias econ:wage:/econ:endow:/gov:cohort_tax: (chave %)', v_key
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION lw_gov_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'governo: % em % não é permitido (só acréscimo)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- ===========================================================================
-- 2. Jurisdições, partidos e cargos (listas fechadas)
-- ===========================================================================

-- O estado. Municípios são as regiões do ADR 0006 (regions). O id é o dono da conta do tesouro
-- (accounts.owner_kind = 'government').
CREATE TABLE jurisdictions (
  code       text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
  id         uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('state')),
  name       text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO jurisdictions (code, kind, name) VALUES ('san_andreas', 'state', 'San Andreas');

-- Tabela fechada do §4.5 (padrão do guardião). `position` é a ordem de desempate do ADR.
CREATE TABLE parties (
  code            text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  name            text NOT NULL CHECK (length(btrim(name)) > 0),
  position        smallint NOT NULL UNIQUE CHECK (position >= 1),
  tax_pref        smallint NOT NULL CHECK (tax_pref BETWEEN -1 AND 1),
  spend_pref      smallint NOT NULL CHECK (spend_pref BETWEEN -1 AND 1),
  preferred_areas text[] NOT NULL CHECK (cardinality(preferred_areas) >= 1
                    AND preferred_areas <@ ARRAY['security', 'health', 'education', 'infrastructure'])
);
INSERT INTO parties (code, name, position, tax_pref, spend_pref, preferred_areas) VALUES
  ('renova',  'Renova San Andreas', 1,  0,  0, ARRAY['infrastructure']),
  ('popular', 'Partido Popular',    2,  1,  1, ARRAY['health', 'education']),
  ('mercado', 'Mercado Livre',      3, -1, -1, ARRAY['security']);

-- Lista fechada de cargos (§3.2). Presidência da assembleia é função (mandates.role), não cargo.
CREATE TABLE offices (
  code         text PRIMARY KEY CHECK (code ~ '^(state|city)\.[a-z0-9_.]+$'),
  kind         text NOT NULL CHECK (kind IN ('governor', 'vice_governor', 'secretary', 'deputy', 'mayor')),
  jurisdiction text NOT NULL CHECK (jurisdiction ~ '^[a-z0-9_]+$'),
  region_code  text NULL CHECK (region_code ~ '^[a-z0-9_]+$'),
  elected      boolean NOT NULL,
  title        text NOT NULL CHECK (length(btrim(title)) > 0),
  CHECK ((kind IN ('deputy', 'mayor')) = (region_code IS NOT NULL)),
  CHECK (elected = (kind <> 'secretary'))
);
INSERT INTO offices (code, kind, jurisdiction, region_code, elected, title) VALUES
  ('state.governor',                'governor',      'san_andreas', NULL, true,  'Governador'),
  ('state.vice_governor',           'vice_governor', 'san_andreas', NULL, true,  'Vice-governador'),
  ('state.secretary.security',      'secretary',     'san_andreas', NULL, false, 'Secretário estadual de Segurança'),
  ('state.secretary.health',        'secretary',     'san_andreas', NULL, false, 'Secretário estadual de Saúde'),
  ('state.secretary.education',     'secretary',     'san_andreas', NULL, false, 'Secretário estadual de Educação'),
  ('state.secretary.infrastructure','secretary',     'san_andreas', NULL, false, 'Secretário estadual de Infraestrutura'),
  ('city.los_santos.mayor',         'mayor',         'los_santos',   'los_santos',   true, 'Prefeito'),
  ('city.sandy_shores.mayor',       'mayor',         'sandy_shores', 'sandy_shores', true, 'Prefeito'),
  ('city.paleto_bay.mayor',         'mayor',         'paleto_bay',   'paleto_bay',   true, 'Prefeito');
-- Assembleia: 15 cadeiras, 9/3/3 (§3.1).
INSERT INTO offices (code, kind, jurisdiction, region_code, elected, title)
SELECT 'state.deputy.' || r.code || '.' || n, 'deputy', 'san_andreas', r.code, true, 'Deputado estadual'
  FROM (VALUES ('los_santos', 9), ('sandy_shores', 3), ('paleto_bay', 3)) AS r (code, seats),
       generate_series(1, r.seats) AS n;

-- ===========================================================================
-- 3. Filiação, listas e câmaras agregadas
-- ===========================================================================

CREATE TABLE party_affiliations (
  id          bigserial PRIMARY KEY,
  citizen_id  uuid NOT NULL REFERENCES citizens (id),
  party_code  text NOT NULL REFERENCES parties (code),
  valid_from  timestamptz NOT NULL,
  valid_to    timestamptz NULL,
  caused_by   text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
-- Uma filiação vigente por cidadão.
CREATE UNIQUE INDEX party_affiliations_current_idx ON party_affiliations (citizen_id) WHERE valid_to IS NULL;

-- Lista de cada partido por região (§3.3, §3.5): os eleitos e os suplentes em ordem. Suplente
-- ainda não individualizado tem citizen_id nulo (só a ordem).
CREATE TABLE party_lists (
  region_code       text NOT NULL REFERENCES regions (code),
  party_code        text NOT NULL REFERENCES parties (code),
  rank              smallint NOT NULL CHECK (rank >= 1),
  citizen_id        uuid NULL REFERENCES citizens (id),
  legislative_votes integer NOT NULL CHECK (legislative_votes >= 0),
  PRIMARY KEY (region_code, party_code, rank)
);
CREATE UNIQUE INDEX party_lists_citizen_idx ON party_lists (citizen_id) WHERE citizen_id IS NOT NULL;

-- Câmaras municipais agregadas: só números (§3.1).
CREATE TABLE council_seats (
  region_code text NOT NULL REFERENCES regions (code),
  party_code  text NOT NULL REFERENCES parties (code),
  seats       smallint NOT NULL CHECK (seats >= 0),
  PRIMARY KEY (region_code, party_code)
);

-- ===========================================================================
-- 4. Mandatos
-- ===========================================================================

CREATE TABLE mandates (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  office_code       text NOT NULL REFERENCES offices (code),
  holder_citizen_id uuid NULL REFERENCES citizens (id),
  reserved_for      text NULL CHECK (reserved_for IN ('player')),
  party_code        text NULL REFERENCES parties (code),
  role              text NULL CHECK (role IN ('assembly_president')),
  status            text NOT NULL CHECK (status IN ('pending', 'active', 'on_leave', 'ended')),
  started_virtual   timestamptz NULL,
  ends_virtual      timestamptz NULL,
  ended_virtual     timestamptz NULL,
  ended_reason      text NULL CHECK (ended_reason IN ('term_end', 'criminal_conviction', 'impeachment',
                      'death', 'resignation', 'dismissed', 'replaced')),
  deferrals         smallint NOT NULL DEFAULT 0 CHECK (deferrals BETWEEN 0 AND 1),
  caused_by         text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (holder_citizen_id IS NOT NULL OR reserved_for IS NOT NULL),
  CHECK ((status = 'ended') = (ended_reason IS NOT NULL)),
  CHECK ((status = 'ended') = (ended_virtual IS NOT NULL)),
  CHECK (role IS NULL OR office_code LIKE 'state.deputy.%'),
  CHECK (ends_virtual IS NULL OR started_virtual IS NULL OR ends_virtual > started_virtual)
);
-- Um titular em exercício (ou nomeação pendente) por cargo; um mandato ativo e um pendente por
-- cidadão (sem cumulação, §3.3); uma presidência da assembleia ativa.
CREATE UNIQUE INDEX mandates_office_current_idx ON mandates (office_code) WHERE status IN ('active', 'pending');
CREATE UNIQUE INDEX mandates_holder_active_idx ON mandates (holder_citizen_id) WHERE status = 'active';
CREATE UNIQUE INDEX mandates_holder_pending_idx ON mandates (holder_citizen_id) WHERE status = 'pending';
CREATE UNIQUE INDEX mandates_role_active_idx ON mandates (role) WHERE role IS NOT NULL AND status = 'active';
-- Busca do rebaixamento e do recomputeOfficeLock: mandatos vivos do cidadão.
CREATE INDEX mandates_holder_live_idx ON mandates (holder_citizen_id) WHERE status IN ('pending', 'active', 'on_leave');

-- Histórico do mandato (só acréscimo): abertura, vínculo do jogador, troca de status ou de função
-- e fim, cada um com a causa (o cache é a linha de mandates).
CREATE TABLE mandate_events (
  seq          bigserial PRIMARY KEY,
  mandate_id   uuid NOT NULL REFERENCES mandates (id),
  kind         text NOT NULL CHECK (kind IN ('opened', 'holder_bound', 'status_changed', 'role_changed', 'ended')),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mandate_events_mandate_idx ON mandate_events (mandate_id, seq);
-- O vínculo do jogador acontece uma vez por mandato (reprocessar o evento não grava de novo).
CREATE UNIQUE INDEX mandate_events_bound_once_idx ON mandate_events (mandate_id) WHERE kind = 'holder_bound';
CREATE TRIGGER mandate_events_append_only BEFORE UPDATE OR DELETE ON mandate_events
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ===========================================================================
-- 5. Eleições (o seed grava a eleição fictícia; o resto é do F5-03)
-- ===========================================================================

CREATE TABLE elections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code             text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_:.-]+$'),
  kind             text NOT NULL CHECK (kind IN ('general')),
  election_virtual timestamptz NOT NULL,
  offices          text[] NOT NULL CHECK (cardinality(offices) >= 1),
  status           text NOT NULL CHECK (status IN ('scheduled', 'closed')),
  -- Eleitorado e votos válidos por região, a população do estado na posse (pop_seed do §7) e o
  -- gasto semanal inicial (gasto_seed do §6.2): os números que o seed usou, para conferência.
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- candidate_ref: mandate:<id> (o governador eleito ainda sem titular), citizen:<id>, ou
-- party:<code> (voto legislativo e chapas derrotadas, que não são individualizadas).
CREATE TABLE election_results (
  election_id   uuid NOT NULL REFERENCES elections (id),
  office_code   text NOT NULL CHECK (office_code IN ('state.governor', 'state.assembly') OR office_code LIKE 'city.%.mayor'),
  region_code   text NOT NULL REFERENCES regions (code),
  party_code    text NOT NULL REFERENCES parties (code),
  candidate_ref text NOT NULL CHECK (candidate_ref ~ '^(mandate|citizen|party):\S+$'),
  votes         integer NOT NULL CHECK (votes >= 0),
  PRIMARY KEY (election_id, office_code, region_code, party_code)
);
CREATE TRIGGER election_results_append_only BEFORE UPDATE OR DELETE ON election_results
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ===========================================================================
-- 6. Regras versionadas, parâmetros fiscais e tesouro
-- ===========================================================================

-- Pesos do voto, constantes da opinião (k_tax, k_spend, peso, pref) e tabela de renda das coortes.
CREATE TABLE gov_rules_versions (
  version     smallint PRIMARY KEY CHECK (version >= 1),
  config_hash text NOT NULL UNIQUE CHECK (config_hash ~ '^[0-9a-f]{12,64}$'),
  config      jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Divisão do gasto pelas 4 áreas (§6.2): exatamente as quatro chaves, inteiros ≥ 0, soma 10.000.
CREATE FUNCTION lw_gov_shares_ok(s jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(s) = 'object'
     AND s ?& ARRAY['security', 'health', 'education', 'infrastructure']
     AND (SELECT count(*) FROM jsonb_object_keys(s)) = 4
     AND (SELECT bool_and(jsonb_typeof(v) = 'number' AND v::text ~ '^\d+$') FROM jsonb_each(s) AS e (k, v))
     AND (SELECT sum(v::text::bigint) FROM jsonb_each(s) AS e (k, v)) = 10000
$$;

-- Estado fiscal completo por linha (§6.2). Vigente em W: a de maior id com valid_from_week <= W.
-- Só acréscimo: uma lei ou um decreto grava uma linha nova (copiada da de maior id).
CREATE TABLE fiscal_params (
  id                    bigserial PRIMARY KEY,
  valid_from_week       text NOT NULL CHECK (valid_from_week ~ '^\d{4}-W\d{2}$'),
  income_tax_bps        integer NOT NULL CHECK (income_tax_bps BETWEEN 0 AND 10000),
  consumption_tax_bps   integer NOT NULL CHECK (consumption_tax_bps BETWEEN 0 AND 10000),
  spending_weekly_cents bigint NOT NULL CHECK (spending_weekly_cents >= 0 AND spending_weekly_cents % 100 = 0),
  shares_bps            jsonb NOT NULL CHECK (lw_gov_shares_ok(shares_bps)),
  caused_by             text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fiscal_params_week_idx ON fiscal_params (valid_from_week, id);
CREATE TRIGGER fiscal_params_append_only BEFORE UPDATE OR DELETE ON fiscal_params
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Marcador do job gov_treasury: semanas fechadas em sequência (§6.3).
CREATE TABLE gov_treasury_weeks (
  week           text PRIMARY KEY CHECK (week ~ '^\d{4}-W\d{2}$'),
  fiscal_id      bigint NOT NULL REFERENCES fiscal_params (id),
  closed_virtual timestamptz NOT NULL,
  caused_by      text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER gov_treasury_weeks_append_only BEFORE UPDATE OR DELETE ON gov_treasury_weeks
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Bases da receita das coortes, alíquotas e tetos de W (§6.3): a E6 recalcula daqui, com as
-- constantes de teto gravadas na semana (mudar a config depois não muda a conta de W).
CREATE TABLE gov_cohort_tax_bases (
  region_code           text NOT NULL REFERENCES regions (code),
  week                  text NOT NULL CHECK (week ~ '^\d{4}-W\d{2}$'),
  consumption_cents     bigint NOT NULL CHECK (consumption_cents >= 0),
  income_cents          bigint NOT NULL CHECK (income_cents >= 0),
  consumption_tax_bps   integer NOT NULL CHECK (consumption_tax_bps BETWEEN 0 AND 10000),
  income_tax_bps        integer NOT NULL CHECK (income_tax_bps BETWEEN 0 AND 10000),
  cap_consumption_cents bigint NOT NULL CHECK (cap_consumption_cents >= 0),
  cap_income_cents      bigint NOT NULL CHECK (cap_income_cents >= 0),
  cap_consumption_per_capita_cents bigint NOT NULL CHECK (cap_consumption_per_capita_cents >= 0),
  cap_wage_per_worker_cents        bigint NOT NULL CHECK (cap_wage_per_worker_cents >= 0),
  amount_cents          bigint NOT NULL CHECK (amount_cents >= 0 AND amount_cents % 100 = 0),
  people                integer NOT NULL CHECK (people >= 0),
  workers               integer NOT NULL CHECK (workers >= 0),
  PRIMARY KEY (region_code, week)
);
CREATE TRIGGER gov_cohort_tax_bases_append_only BEFORE UPDATE OR DELETE ON gov_cohort_tax_bases
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Conferência E6 do tesouro (§6.4), por semana de atribuição. `seq` permite rodar de novo a E6 de
-- uma semana já conferida (lançamento atrasado atribuído a ela).
CREATE TABLE gov_treasury_checks (
  week       text NOT NULL CHECK (week ~ '^\d{4}-W\d{2}$'),
  seq        smallint NOT NULL CHECK (seq >= 1),
  ok         boolean NOT NULL,
  detail     jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (week, seq)
);

-- ===========================================================================
-- 7. Pesquisa (opinião das coortes, §7): município × faixa de renda, por semana
-- ===========================================================================

CREATE TABLE opinion_snapshots (
  region_code   text NOT NULL REFERENCES regions (code),
  income_band   text NOT NULL CHECK (income_band IN ('low', 'mid', 'high')),
  week          text NOT NULL CHECK (week ~ '^\d{4}-W\d{2}$'),
  approval      smallint NOT NULL CHECK (approval BETWEEN -100 AND 100),
  inputs        jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
  rules_version smallint NOT NULL REFERENCES gov_rules_versions (version),
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  PRIMARY KEY (region_code, income_band, week)
);
CREATE TRIGGER opinion_snapshots_append_only BEFORE UPDATE OR DELETE ON opinion_snapshots
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();
