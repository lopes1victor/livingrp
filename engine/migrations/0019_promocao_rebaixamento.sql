-- 0019 — Promoção por importância e rebaixamento (ADR 0006 §7, §8 e §10; F3-06).
--
-- 1) promotion_requests: pedidos pontuados por gatilho (§7.1). Um pedido vira promoção quando a
--    soma do subject_key na janela cruza o limiar; a chave do evento é por episódio
--    ('promote:<subject_key>:<id do pedido que cruzou>'), e o serviço serializa o subject_key com
--    pg_advisory_xact_lock (PRO-08).
-- 2) Guarda de camada endurecido (observação 1 do #41): individual → aggregated só com evento
--    'demotion' ou 'adjustment'; aggregated → individual só com 'promotion' ou 'adjustment'.
-- 3) admin_actions: ações 'population.adjustment' (sem alvo único) e 'population.demotion'.
--
-- Depende de 0007/0015 (admin_actions) e 0017 (livro demográfico). Não cria nem altera npc,
-- então a regra 7 do docs/MIGRATIONS.md não se aplica; dá o mesmo resultado em qualquer ordem
-- relativa às outras migrações.

CREATE TABLE promotion_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_key     text NOT NULL CHECK (length(subject_key) BETWEEN 1 AND 150 AND subject_key !~ '\s'),
  trigger_kind    text NOT NULL CHECK (trigger_kind IN ('hire', 'family', 'office', 'witness', 'offender', 'role', 'story')),
  points          smallint NOT NULL CHECK (points > 0 AND points <= 1000),
  region_code     text NOT NULL REFERENCES regions (code),
  -- Filtro de célula do papel: {"age_bands":[...],"sexes":[...],"income_bands":[...],"work_statuses":[...]}.
  cell_filter     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cell_filter) = 'object'),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 300),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'deferred', 'promoted', 'expired', 'failed')),
  -- false = o worker ainda não avaliou o subject_key depois deste pedido chegar (ou de voltar de 'deferred').
  evaluated       boolean NOT NULL DEFAULT false,
  failure_reason  text CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 200),
  citizen_id      uuid REFERENCES citizens (id),
  virtual_time    timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'promoted') = (citizen_id IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);

CREATE INDEX promotion_requests_subject_idx ON promotion_requests (subject_key, status);
CREATE INDEX promotion_requests_pending_idx ON promotion_requests (subject_key) WHERE status = 'open' AND NOT evaluated;
CREATE INDEX promotion_requests_citizen_idx ON promotion_requests (citizen_id) WHERE citizen_id IS NOT NULL;

CREATE TRIGGER promotion_requests_updated_at BEFORE UPDATE ON promotion_requests
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

-- Dados do pedido são imutáveis; só status, avaliação, falha e cidadão mudam.
CREATE FUNCTION lw_promotion_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.subject_key, NEW.trigger_kind, NEW.points, NEW.region_code, NEW.cell_filter, NEW.caused_by,
      NEW.idempotency_key, NEW.virtual_time)
     IS DISTINCT FROM
     (OLD.subject_key, OLD.trigger_kind, OLD.points, OLD.region_code, OLD.cell_filter, OLD.caused_by,
      OLD.idempotency_key, OLD.virtual_time) THEN
    RAISE EXCEPTION 'promotion_requests: dados do pedido % são imutáveis', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('promoted', 'expired', 'failed') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'promotion_requests: pedido % já terminou (%)', OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER promotion_requests_immutable BEFORE UPDATE ON promotion_requests
  FOR EACH ROW EXECUTE FUNCTION lw_promotion_requests_immutable();

CREATE FUNCTION lw_promotion_requests_no_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'promotion_requests: pedidos nunca são apagados' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER promotion_requests_no_delete BEFORE DELETE ON promotion_requests
  FOR EACH ROW EXECUTE FUNCTION lw_promotion_requests_no_delete();

-- --- Guarda de camada com tipo de evento (observação 1 do #41) -------------------------------

CREATE OR REPLACE FUNCTION lw_citizens_population_guard() RETURNS trigger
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
  SELECT type INTO ev_type FROM demographic_events WHERE id = ev;
  IF OLD.status IN ('dead', 'emigrated') AND counted_new AND ev_type NOT IN ('immigration', 'adjustment') THEN
    RAISE EXCEPTION 'população: % → % do cidadão % só com evento immigration ou adjustment (veio %)', OLD.status, NEW.status, OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.population_tier = 'aggregated' AND OLD.population_tier IS DISTINCT FROM 'aggregated'
     AND ev_type NOT IN ('demotion', 'adjustment') THEN
    RAISE EXCEPTION 'população: cidadão % só vira aggregated com evento demotion ou adjustment (veio %)', OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.population_tier = 'aggregated' AND NEW.population_tier = 'individual'
     AND ev_type NOT IN ('promotion', 'adjustment') THEN
    RAISE EXCEPTION 'população: cidadão % só volta a individual com evento promotion ou adjustment (veio %)', OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- --- admin_actions: ações da população (§10) --------------------------------------------------

ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('citizen.position', 'money_request.resolve', 'world.reveal',
                    'citizen.reveal', 'citizen.search', 'money_request.reveal',
                    'population.adjustment', 'population.demotion'));

ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_target_id_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_target_id_check
  CHECK (target_id IS NOT NULL OR action IN ('world.reveal', 'citizen.search', 'population.adjustment'));
