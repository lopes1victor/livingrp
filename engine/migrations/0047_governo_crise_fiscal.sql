-- 0047: estado quebrado, base econômica (roteiro v1, §2 e §10.1 itens 1 a 3; flag LW_GOV_FISCAL_CRISIS).
-- Só objetos novos: nenhuma linha existente muda e nada roda sem a flag. Dinheiro em centavos inteiros.
--
--  * gov_fiscal_crisis: marcador único do estado inicial da crise (seed idempotente), com as regras
--    gravadas (limite do cheque especial, fatia da folha no custeio) e os valores semeados.
--  * gov_bonds: estoque de títulos (só acréscimo). Taxa semanal fixa na emissão, pela nota.
--  * gov_payables: contas a pagar do estado (folha e fornecedores, por área e semana de competência).
--    O vencimento é o dia de pagamento; pago depois dele = atraso. Só muda uma vez: de aberto a pago.
--  * gov_crisis_weeks: o fechamento de cada semana do tesouro em modo crise (marcador da E6).
--  * gov_credit_ratings: nota de crédito (A a D) com perspectiva e índice de saúde fiscal 0 a 100,
--    uma linha por revisão (só acréscimo; vale a de maior id).

CREATE TABLE gov_fiscal_crisis (
  id                     boolean PRIMARY KEY DEFAULT true CHECK (id),
  first_week             text NOT NULL CHECK (first_week ~ '^\d{4}-W\d{2}$'),
  revenue_ref_cents      bigint NOT NULL CHECK (revenue_ref_cents > 0),
  overdraft_limit_cents  bigint NOT NULL CHECK (overdraft_limit_cents >= 0),
  payroll_share_bps      integer NOT NULL CHECK (payroll_share_bps BETWEEN 0 AND 10000),
  opening_cents          bigint NOT NULL CHECK (opening_cents >= 0),
  detail                 jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object'),
  virtual_time           timestamptz NOT NULL,
  caused_by              text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER gov_fiscal_crisis_append_only BEFORE UPDATE OR DELETE ON gov_fiscal_crisis
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

CREATE TABLE gov_bonds (
  id               bigserial PRIMARY KEY,
  series           text NOT NULL UNIQUE CHECK (series ~ '^[a-z0-9_.-]{1,64}$'),
  principal_cents  bigint NOT NULL CHECK (principal_cents > 0 AND principal_cents % 100 = 0),
  rate_bps_week    integer NOT NULL CHECK (rate_bps_week BETWEEN 0 AND 10000),
  grade            text NOT NULL CHECK (grade IN ('A', 'B+', 'B', 'B-', 'C', 'D')),
  issued_week      text NOT NULL CHECK (issued_week ~ '^\d{4}-W\d{2}$'),
  issued_virtual   timestamptz NOT NULL,
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER gov_bonds_append_only BEFORE UPDATE OR DELETE ON gov_bonds
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

CREATE TABLE gov_payables (
  id             bigserial PRIMARY KEY,
  kind           text NOT NULL CHECK (kind IN ('payroll', 'supplier')),
  area           text NOT NULL CHECK (area IN ('security', 'health', 'education', 'infrastructure')),
  -- Semana de competência (a do fechamento que gerou a conta; a do seed para os atrasados iniciais).
  week           text NOT NULL CHECK (week ~ '^\d{4}-W\d{2}$'),
  amount_cents   bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  due_virtual    timestamptz NOT NULL,
  paid_virtual   timestamptz,
  paid_week      text CHECK (paid_week ~ '^\d{4}-W\d{2}$'),
  caused_by      text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, area, week),
  CHECK ((paid_virtual IS NULL) = (paid_week IS NULL))
);
CREATE INDEX gov_payables_open_idx ON gov_payables (kind, due_virtual, id) WHERE paid_virtual IS NULL;
CREATE INDEX gov_payables_paid_week_idx ON gov_payables (paid_week) WHERE paid_week IS NOT NULL;

-- Só o pagamento muda a linha, uma vez: aberto → pago. O resto é imutável.
CREATE FUNCTION lw_gov_payables_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'governo: DELETE em gov_payables não é permitido' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.id, NEW.kind, NEW.area, NEW.week, NEW.amount_cents, NEW.due_virtual, NEW.caused_by)
     IS DISTINCT FROM (OLD.id, OLD.kind, OLD.area, OLD.week, OLD.amount_cents, OLD.due_virtual, OLD.caused_by)
     OR OLD.paid_virtual IS NOT NULL THEN
    RAISE EXCEPTION 'governo: conta a pagar % só muda uma vez, de aberta para paga', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER gov_payables_guard BEFORE UPDATE OR DELETE ON gov_payables
  FOR EACH ROW EXECUTE FUNCTION lw_gov_payables_guard();

CREATE TABLE gov_crisis_weeks (
  week          text PRIMARY KEY CHECK (week ~ '^\d{4}-W\d{2}$'),
  detail        jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object'),
  closed_virtual timestamptz NOT NULL,
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER gov_crisis_weeks_append_only BEFORE UPDATE OR DELETE ON gov_crisis_weeks
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

CREATE TABLE gov_credit_ratings (
  id                   bigserial PRIMARY KEY,
  review_no            integer NOT NULL UNIQUE CHECK (review_no >= 0),
  grade                text NOT NULL CHECK (grade IN ('A', 'B+', 'B', 'B-', 'C', 'D')),
  outlook              text NOT NULL CHECK (outlook IN ('positive', 'stable', 'negative')),
  fiscal_health        integer NOT NULL CHECK (fiscal_health BETWEEN 0 AND 100),
  week                 text NOT NULL CHECK (week ~ '^\d{4}-W\d{2}$'),
  next_review_virtual  timestamptz NOT NULL,
  inputs               jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
  virtual_time         timestamptz NOT NULL,
  caused_by            text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER gov_credit_ratings_append_only BEFORE UPDATE OR DELETE ON gov_credit_ratings
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Emissão de títulos (dívida nova): o dinheiro entra no tesouro no fechamento da semana, com causa
-- tick:gov:<semana> e chave gov:bond:<semana>:<série>. A família entra na lista fechada de emissão
-- com tick: (a mesma função da 0033, com uma família a mais; a mensagem de erro não muda).
CREATE OR REPLACE FUNCTION lw_world_tick_issue_key_allowed(p_key text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_key ~ '^econ:(wage|endow):\S' OR p_key ~ '^gov:cohort_tax:\S' OR p_key ~ '^gov:bond:\S'
$$;
