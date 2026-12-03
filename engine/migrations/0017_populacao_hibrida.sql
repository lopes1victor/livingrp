-- 0017 — População híbrida (ADR 0006; F3-01, F3-02, F3-05): regiões, coortes estatísticas,
-- livro demográfico de dupla entrada (só inserção), garantias R2/R3 no COMMIT e tabelas de
-- reconciliação e alertas. Promoção por importância e rebaixamento (F3-06) ficam para outro PR.
--
-- Ordem obrigatória (ADR 0006 §4): (1) tabelas sem guardas → (2) colunas novas em citizens sem
-- CHECK → (3) backfill (sexo do seed, tier, eventos seed:backfill) → (4) CHECKs → (5) guardas e
-- constraint triggers. Tudo numa transação (aberta pelo runner): falhou, nada fica.
--
-- Regra de escrita: toda transação que mexe em contagem (size de célula, tier/status/região de
-- npc) cria um evento em demographic_events e faz
--   SELECT set_config('lw.demographic_event', '<event_id>', true);
-- O evento precisa ser DESTA transação (created_xact). Os movimentos (demographic_moves) fecham
-- por tipo e as conferências R2 (célula) e R3 (cidadão por região) rodam no COMMIT.

-- ===========================================================================
-- Passo 1: tabelas (sem guardas)
-- ===========================================================================

CREATE FUNCTION lw_caused_by_ok(c text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT c ~ '^[a-z][a-z0-9_]*:\S' $$;

CREATE TABLE regions (
  code       text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
  name       text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO regions (code, name) VALUES ('los_santos', 'Los Santos'), ('sandy_shores', 'Sandy Shores')
ON CONFLICT (code) DO NOTHING;

ALTER TABLE citizens   ADD CONSTRAINT citizens_region_fk   FOREIGN KEY (region) REFERENCES regions (code);
ALTER TABLE households ADD CONSTRAINT households_region_fk FOREIGN KEY (region) REFERENCES regions (code);
ALTER TABLE places     ADD CONSTRAINT places_region_fk     FOREIGN KEY (region) REFERENCES regions (code);

CREATE TABLE population_cohorts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region_code text NOT NULL REFERENCES regions (code),
  age_band    text NOT NULL CHECK (age_band IN ('0_4', '5_14', '15_24', '25_34', '35_44', '45_54', '55_64', '65_plus')),
  sex         text NOT NULL CHECK (sex IN ('f', 'm')),
  income_band text NOT NULL CHECK (income_band IN ('none', 'low', 'mid', 'high')),
  work_status text NOT NULL CHECK (work_status IN ('child', 'student', 'employed', 'unemployed', 'inactive', 'retired')),
  size        integer NOT NULL DEFAULT 0 CHECK (size >= 0),
  -- Frações de fluxo ainda não aplicadas (F3-03/F3-04).
  carry       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(carry) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (region_code, age_band, sex, income_band, work_status),
  CONSTRAINT population_cohorts_child_bands CHECK (
    age_band NOT IN ('0_4', '5_14') OR (work_status IN ('child', 'student') AND income_band = 'none')
  ),
  CONSTRAINT population_cohorts_child_status CHECK (work_status <> 'child' OR age_band IN ('0_4', '5_14')),
  CONSTRAINT population_cohorts_employed_income CHECK (work_status <> 'employed' OR income_band <> 'none')
);

CREATE TABLE demographic_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  type            text NOT NULL CHECK (type IN (
                    'seed', 'birth', 'death', 'immigration', 'emigration', 'internal_migration',
                    'aging', 'status_change', 'promotion', 'demotion', 'adjustment')),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  reason          text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  virtual_time    timestamptz NOT NULL,
  created_xact    xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT demographic_events_adjustment_admin CHECK (type <> 'adjustment' OR (caused_by LIKE 'admin:%' AND reason IS NOT NULL)),
  CONSTRAINT demographic_events_seed_cause CHECK (type <> 'seed' OR caused_by LIKE 'seed:%')
);

CREATE TABLE demographic_moves (
  id          bigserial PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES demographic_events (id),
  region_code text NOT NULL REFERENCES regions (code),
  cohort_id   uuid REFERENCES population_cohorts (id),
  -- Sem CASCADE: quem tem movimento não pode ser apagado.
  citizen_id  uuid REFERENCES citizens (id),
  delta       integer NOT NULL CHECK (delta <> 0),
  CHECK ((cohort_id IS NULL) <> (citizen_id IS NULL)),
  CHECK (citizen_id IS NULL OR delta IN (-1, 1))
);
CREATE INDEX demographic_moves_event_idx   ON demographic_moves (event_id);
CREATE INDEX demographic_moves_cohort_idx  ON demographic_moves (cohort_id)  WHERE cohort_id IS NOT NULL;
CREATE INDEX demographic_moves_citizen_idx ON demographic_moves (citizen_id, region_code) WHERE citizen_id IS NOT NULL;
CREATE INDEX demographic_moves_region_idx  ON demographic_moves (region_code);

CREATE VIEW population_totals AS
SELECT region_code, sum(delta)::bigint AS total FROM demographic_moves GROUP BY region_code;

CREATE TABLE population_reconciliations (
  id           bigserial PRIMARY KEY,
  -- 'tick:demographic:<N>' ou 'admin:<usuário>'.
  requested_by text NOT NULL UNIQUE CHECK (lw_caused_by_ok(requested_by)),
  virtual_time timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'error')),
  ok           boolean,
  -- Por região: total, células, individuais; listas de células/cidadãos divergentes.
  detail       jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  CHECK ((status = 'pending') = (finished_at IS NULL))
);
CREATE INDEX population_reconciliations_pending_idx ON population_reconciliations (id) WHERE status = 'pending';

CREATE TABLE system_alerts (
  id              bigserial PRIMARY KEY,
  -- 'population.reconciliation_failed', ...
  kind            text NOT NULL CHECK (length(kind) > 0),
  severity        text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  acknowledged_by text
);

-- ===========================================================================
-- Passo 2: colunas novas em citizens (sem CHECK)
-- ===========================================================================

ALTER TABLE citizens
  ADD COLUMN sex text,
  -- 'individual' = conta como individualizado; 'aggregated' = rebaixado (contado numa célula,
  -- F3-06). NULL só para jogador.
  ADD COLUMN population_tier text,
  ADD COLUMN aggregated_in_cohort uuid REFERENCES population_cohorts (id),
  ADD COLUMN demotion_locked_reason text;

-- ===========================================================================
-- Passo 3: backfill (ainda sem CHECKs, guardas e constraint triggers)
-- ===========================================================================

-- 3a) Sexo dos npc do seed do F1-10 (engine/src/seed/carlos.ts, SEED_IDS).
UPDATE citizens SET sex = 'm' WHERE id = '10000000-0000-4000-8000-000000000001' AND sex IS NULL; -- Carlos
UPDATE citizens SET sex = 'f' WHERE id = '10000000-0000-4000-8000-000000000002' AND sex IS NULL; -- Marta
UPDATE citizens SET sex = 'm' WHERE id = '10000000-0000-4000-8000-000000000003' AND sex IS NULL; -- Lucas

-- 3b) Qualquer outro npc sem sexo ou sem região: para com mensagem clara (MIG-02).
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(id::text || ' (' || btrim(first_name || ' ' || last_name) || ')', ', ' ORDER BY id) INTO bad
    FROM citizens WHERE kind = 'npc' AND (sex IS NULL OR region IS NULL);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '0017_populacao_hibrida: npc sem sex ou sem region: %. Preencha (sex f|m, region em regions) e rode de novo.', bad;
  END IF;
END $$;

-- 3c) Camada.
UPDATE citizens SET population_tier = 'individual' WHERE kind = 'npc' AND population_tier IS NULL;

-- 3d) Livro: um evento 'seed' por npc vivo/desaparecido, +1 na região dele (R3 fecha desde já).
--     npc 'dead'/'emigrated' não ganha movimento (R3 espera 0 para eles).
WITH ev AS (
  INSERT INTO demographic_events (idempotency_key, type, caused_by, virtual_time)
  SELECT 'seed:backfill:' || c.id, 'seed', 'seed:backfill_0017', (SELECT virtual_time FROM world_clock WHERE id)
    FROM citizens c
   WHERE c.kind = 'npc' AND c.status IN ('alive', 'missing')
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id, idempotency_key
)
INSERT INTO demographic_moves (event_id, region_code, citizen_id, delta)
SELECT ev.id, c.region, c.id, 1
  FROM ev JOIN citizens c ON ev.idempotency_key = 'seed:backfill:' || c.id;

-- ===========================================================================
-- Passo 4: CHECKs
-- ===========================================================================

ALTER TABLE citizens
  ADD CONSTRAINT citizens_sex_values CHECK (sex IS NULL OR sex IN ('f', 'm')),
  ADD CONSTRAINT citizens_population_tier_values CHECK (population_tier IS NULL OR population_tier IN ('individual', 'aggregated')),
  ADD CONSTRAINT citizens_population_tier_kind CHECK ((kind = 'player') = (population_tier IS NULL)),
  ADD CONSTRAINT citizens_npc_has_sex CHECK (kind = 'player' OR sex IS NOT NULL),
  ADD CONSTRAINT citizens_npc_has_region CHECK (kind = 'player' OR region IS NOT NULL),
  ADD CONSTRAINT citizens_aggregated_has_cohort CHECK ((population_tier = 'aggregated') = (aggregated_in_cohort IS NOT NULL));

-- ===========================================================================
-- Passo 5: guardas e conferências
-- ===========================================================================

-- Evento demográfico válido para esta transação (ou NULL).
CREATE FUNCTION lw_demographic_event_current() RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  raw text := nullif(current_setting('lw.demographic_event', true), '');
  ev  uuid;
BEGIN
  IF raw IS NULL OR raw !~ '^[0-9a-fA-F-]{36}$' THEN
    RETURN NULL;
  END IF;
  SELECT id INTO ev FROM demographic_events WHERE id = raw::uuid AND created_xact = pg_current_xact_id();
  RETURN ev;
END;
$$;

-- --- Só inserção no livro ---------------------------------------------------

CREATE FUNCTION lw_demographic_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'população: % em % não é permitido (livro só de inserção; corrija com adjustment)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER demographic_events_append_only BEFORE UPDATE OR DELETE ON demographic_events
  FOR EACH ROW EXECUTE FUNCTION lw_demographic_append_only();
CREATE TRIGGER demographic_events_no_truncate BEFORE TRUNCATE ON demographic_events
  FOR EACH STATEMENT EXECUTE FUNCTION lw_demographic_append_only();
CREATE TRIGGER demographic_moves_append_only BEFORE UPDATE OR DELETE ON demographic_moves
  FOR EACH ROW EXECUTE FUNCTION lw_demographic_append_only();
CREATE TRIGGER demographic_moves_no_truncate BEFORE TRUNCATE ON demographic_moves
  FOR EACH STATEMENT EXECUTE FUNCTION lw_demographic_append_only();

-- --- Movimentos: evento desta transação e região da célula ------------------

CREATE FUNCTION lw_demographic_moves_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cell_region text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM demographic_events WHERE id = NEW.event_id AND created_xact = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'população: movimento em evento % de outra transação', NEW.event_id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cohort_id IS NOT NULL THEN
    SELECT region_code INTO cell_region FROM population_cohorts WHERE id = NEW.cohort_id;
    IF NEW.region_code IS NULL THEN
      NEW.region_code := cell_region;
    ELSIF NEW.region_code <> cell_region THEN
      RAISE EXCEPTION 'população: movimento na célula % (%) com region_code %', NEW.cohort_id, cell_region, NEW.region_code
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER demographic_moves_guard BEFORE INSERT ON demographic_moves
  FOR EACH ROW EXECUTE FUNCTION lw_demographic_moves_guard();

-- --- Células: size só com evento; dimensões imutáveis -----------------------

CREATE FUNCTION lw_population_cohorts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.region_code, NEW.age_band, NEW.sex, NEW.income_band, NEW.work_status)
       IS DISTINCT FROM (OLD.region_code, OLD.age_band, OLD.sex, OLD.income_band, OLD.work_status) THEN
      RAISE EXCEPTION 'população: região e dimensões da célula % são imutáveis', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.size IS DISTINCT FROM OLD.size AND lw_demographic_event_current() IS NULL THEN
      RAISE EXCEPTION 'população: size da célula % mudou sem evento demográfico desta transação', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.updated_at := now();
  ELSIF NEW.size <> 0 AND lw_demographic_event_current() IS NULL THEN
    RAISE EXCEPTION 'população: célula criada com size % sem evento demográfico desta transação', NEW.size
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER population_cohorts_guard BEFORE INSERT OR UPDATE ON population_cohorts
  FOR EACH ROW EXECUTE FUNCTION lw_population_cohorts_guard();

-- --- Cidadãos: tier padrão, contagem só com evento, nunca apaga npc ---------

CREATE FUNCTION lw_citizens_population_default() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ev      uuid;
  ev_type text;
BEGIN
  IF NEW.kind = 'npc' AND NEW.population_tier IS NULL THEN
    NEW.population_tier := 'individual';
  END IF;
  -- Nome dentro de uma célula só nasce de um rebaixamento (ou ajuste do admin) desta transação.
  IF NEW.kind = 'npc' AND NEW.population_tier = 'aggregated' THEN
    ev := lw_demographic_event_current();
    IF ev IS NOT NULL THEN
      SELECT type INTO ev_type FROM demographic_events WHERE id = ev;
    END IF;
    IF ev_type IS NULL OR ev_type NOT IN ('demotion', 'adjustment') THEN
      RAISE EXCEPTION 'população: npc agregado % só entra com evento demotion ou adjustment desta transação (veio %)',
        NEW.id, coalesce(ev_type, 'nenhum') USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER citizens_population_default BEFORE INSERT ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizens_population_default();

CREATE FUNCTION lw_citizens_population_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  counted_old boolean := OLD.status IN ('alive', 'missing');
  counted_new boolean := NEW.status IN ('alive', 'missing');
  ev          uuid;
  ev_type     text;
BEGIN
  IF NEW.population_tier IS NOT DISTINCT FROM OLD.population_tier
     AND NEW.region IS NOT DISTINCT FROM OLD.region
     AND NEW.aggregated_in_cohort IS NOT DISTINCT FROM OLD.aggregated_in_cohort
     AND counted_old = counted_new THEN
    RETURN NEW; -- não mexe em contagem (ex.: alive ↔ missing)
  END IF;
  IF OLD.kind = 'player' AND NEW.kind = 'player' AND NEW.population_tier IS NULL THEN
    RETURN NEW; -- jogador não conta
  END IF;
  ev := lw_demographic_event_current();
  IF ev IS NULL THEN
    RAISE EXCEPTION 'população: mudança de camada/status/região do cidadão % sem evento demográfico desta transação', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('dead', 'emigrated') AND counted_new THEN
    SELECT type INTO ev_type FROM demographic_events WHERE id = ev;
    IF ev_type NOT IN ('immigration', 'adjustment') THEN
      RAISE EXCEPTION 'população: % → % do cidadão % só com evento immigration ou adjustment (veio %)', OLD.status, NEW.status, OLD.id, ev_type
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER citizens_population_guard BEFORE UPDATE ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizens_population_guard();

CREATE FUNCTION lw_citizens_no_delete_npc() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind = 'npc' THEN
    RAISE EXCEPTION 'população: npc % nunca é apagado (rebaixe ou registre morte/emigração)', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER citizens_no_delete_npc BEFORE DELETE ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizens_no_delete_npc();

-- --- Conferências no COMMIT -------------------------------------------------

-- Soma do evento por tipo (ADR 0006 §4.3).
CREATE FUNCTION lw_demographic_event_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ev_type text;
  total   bigint;
  bad_region text;
BEGIN
  SELECT type INTO ev_type FROM demographic_events WHERE id = NEW.event_id;
  SELECT coalesce(sum(delta), 0) INTO total FROM demographic_moves WHERE event_id = NEW.event_id;
  IF ev_type IN ('promotion', 'demotion', 'aging', 'status_change') THEN
    SELECT region_code INTO bad_region FROM demographic_moves WHERE event_id = NEW.event_id
      GROUP BY region_code HAVING sum(delta) <> 0 LIMIT 1;
    IF bad_region IS NOT NULL THEN
      RAISE EXCEPTION 'população: evento % (%) não fecha na região %', NEW.event_id, ev_type, bad_region USING ERRCODE = 'check_violation';
    END IF;
  ELSIF ev_type = 'internal_migration' THEN
    IF total <> 0 THEN
      RAISE EXCEPTION 'população: migração interna % não fecha no estado (soma %)', NEW.event_id, total USING ERRCODE = 'check_violation';
    END IF;
  ELSIF ev_type IN ('birth', 'immigration', 'seed') THEN
    IF total <= 0 THEN
      RAISE EXCEPTION 'população: evento % (%) precisa somar > 0 (soma %)', NEW.event_id, ev_type, total USING ERRCODE = 'check_violation';
    END IF;
  ELSIF ev_type IN ('death', 'emigration') THEN
    IF total >= 0 THEN
      RAISE EXCEPTION 'população: evento % (%) precisa somar < 0 (soma %)', NEW.event_id, ev_type, total USING ERRCODE = 'check_violation';
    END IF;
  END IF; -- adjustment: livre
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER demographic_moves_balanced AFTER INSERT ON demographic_moves
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_demographic_event_balanced();

-- R2: size(c) = Σ delta(c).
CREATE FUNCTION lw_population_check_r2(cell uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  s  integer;
  m  bigint;
BEGIN
  SELECT size INTO s FROM population_cohorts WHERE id = cell;
  SELECT coalesce(sum(delta), 0) INTO m FROM demographic_moves WHERE cohort_id = cell;
  IF s IS DISTINCT FROM m THEN
    RAISE EXCEPTION 'população (R2): célula % tem size % mas os movimentos somam %', cell, s, m USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- R3: Σ delta(x, r) = 1 se x é npc 'individual', status ∈ {alive, missing} e region(x) = r; senão 0.
CREATE FUNCTION lw_population_check_r3(cit uuid, reg text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  expected integer;
  actual   bigint;
BEGIN
  IF reg IS NULL THEN
    RETURN;
  END IF;
  SELECT CASE WHEN kind = 'npc' AND population_tier = 'individual' AND status IN ('alive', 'missing') AND region = reg
              THEN 1 ELSE 0 END
    INTO expected FROM citizens WHERE id = cit;
  SELECT coalesce(sum(delta), 0) INTO actual FROM demographic_moves WHERE citizen_id = cit AND region_code = reg;
  IF coalesce(expected, 0) <> actual THEN
    RAISE EXCEPTION 'população (R3): cidadão % na região % deveria somar % e soma %', cit, reg, coalesce(expected, 0), actual
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE FUNCTION lw_population_cohorts_r2() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lw_population_check_r2(NEW.id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER population_cohorts_r2 AFTER INSERT OR UPDATE OF size ON population_cohorts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_population_cohorts_r2();

CREATE FUNCTION lw_citizens_r3() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.region IS DISTINCT FROM NEW.region THEN
    PERFORM lw_population_check_r3(NEW.id, OLD.region);
  END IF;
  PERFORM lw_population_check_r3(NEW.id, NEW.region);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER citizens_r3 AFTER INSERT OR UPDATE OF population_tier, status, region, kind ON citizens
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_citizens_r3();

CREATE FUNCTION lw_demographic_moves_r() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.citizen_id IS NOT NULL THEN
    PERFORM lw_population_check_r3(NEW.citizen_id, NEW.region_code);
  ELSE
    PERFORM lw_population_check_r2(NEW.cohort_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER demographic_moves_r AFTER INSERT ON demographic_moves
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_demographic_moves_r();

-- Hora virtual do livro também avança o relógio (padrão da 0006).
CREATE CONSTRAINT TRIGGER demographic_events_advance_clock
  AFTER INSERT ON demographic_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');
