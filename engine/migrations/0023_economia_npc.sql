-- 0023 — Economia dos NPCs (ADR 0008; F4-01): trava da emissão tick: no COMMIT, dote por
-- pessoa, atraso de salário abstrato, semanas fechadas em sequência, dívidas com pagamentos só
-- de acréscimo, consumo das coortes, conferências semanais, 'shelter' em places.kind e a fonte
-- de memória 'economy:'.
--
-- Depende de 0004 (contas, ledger, lw_ledger_check_restricted), 0008 (occupations),
-- 0011 (memories), 0017 (regions, lw_caused_by_ok) e 0020 (ended_reason 'death').
-- Esta migração roda inteira dentro de uma transação aberta pelo runner. Só cria objetos novos e
-- troca CHECKs/funções que nenhuma outra migração pendente toca: mesmo resultado em qualquer
-- ordem relativa às demais (docs/MIGRATIONS.md, regra 3).

-- ===========================================================================
-- 1. Emissão com causa tick: só para a lista fechada de famílias de chave (ADR 0008 §2.1)
-- ===========================================================================

CREATE FUNCTION lw_world_tick_issue_key_allowed(p_key text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_key ~ '^econ:(wage|endow):\S'
$$;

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
    -- ADR 0008 §2.1: com tick:, só as famílias econ:wage:/econ:endow: (nova família só por ADR).
    IF v_caused_by LIKE 'tick:%' AND NOT lw_world_tick_issue_key_allowed(v_key) THEN
      RAISE EXCEPTION 'ledger: emissão com tick: só para as famílias econ:wage:/econ:endow: (chave %)', v_key
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- ===========================================================================
-- 2. Tabelas da economia
-- ===========================================================================

-- Só acréscimo (como o livro demográfico).
CREATE FUNCTION lw_economy_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'economia: % em % não é permitido (só acréscimo)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Dote de entrada: uma vez por pessoa (§3.4).
CREATE TABLE economy_endowments (
  citizen_id            uuid PRIMARY KEY REFERENCES citizens (id),
  household_id          uuid NOT NULL,
  ledger_transaction_id uuid NOT NULL REFERENCES ledger_transactions (id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0),
  period                text NOT NULL CHECK (period ~ '^\d{4}-W\d{2}$'),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER economy_endowments_append_only BEFORE UPDATE OR DELETE ON economy_endowments
  FOR EACH ROW EXECUTE FUNCTION lw_economy_append_only();
CREATE TRIGGER economy_endowments_no_truncate BEFORE TRUNCATE ON economy_endowments
  FOR EACH STATEMENT EXECUTE FUNCTION lw_economy_append_only();

-- Atraso de salário da empresa abstrata (§3.5): o que passou do teto. Pago depois com a chave
-- econ:wage:<occ>:<n>:arrears:<semana>; o pago é derivado das transações (nada mutável aqui
-- além do status).
CREATE TABLE abstract_wage_arrears (
  occupation_id uuid NOT NULL REFERENCES occupations (id),
  period_no     integer NOT NULL CHECK (period_no >= 0),
  household_id  uuid NOT NULL,
  period        text NOT NULL CHECK (period ~ '^\d{4}-W\d{2}$'),   -- semana em que o atraso nasceu
  amount_cents  bigint NOT NULL CHECK (amount_cents > 0),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid')),
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (occupation_id, period_no)
);
CREATE INDEX abstract_wage_arrears_open_idx ON abstract_wage_arrears (household_id) WHERE status = 'open';

-- O atraso não é apagado; valor e chaves são imutáveis; o status só vai de 'open' para 'paid', uma vez.
CREATE FUNCTION lw_wage_arrears_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'economia: atraso %/% não é apagado', OLD.occupation_id, OLD.period_no USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.occupation_id, NEW.period_no, NEW.household_id, NEW.period, NEW.amount_cents, NEW.caused_by, NEW.created_at)
     IS DISTINCT FROM (OLD.occupation_id, OLD.period_no, OLD.household_id, OLD.period, OLD.amount_cents, OLD.caused_by, OLD.created_at) THEN
    RAISE EXCEPTION 'economia: dados do atraso %/% são imutáveis', OLD.occupation_id, OLD.period_no USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'open' AND NEW.status = 'paid') THEN
    RAISE EXCEPTION 'economia: atraso %/% não passa de % para %', OLD.occupation_id, OLD.period_no, OLD.status, NEW.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER abstract_wage_arrears_transition BEFORE UPDATE OR DELETE ON abstract_wage_arrears
  FOR EACH ROW EXECUTE FUNCTION lw_wage_arrears_transition();
CREATE TRIGGER abstract_wage_arrears_no_truncate BEFORE TRUNCATE ON abstract_wage_arrears
  FOR EACH STATEMENT EXECUTE FUNCTION lw_economy_append_only();

-- No COMMIT de quem mexe no atraso: o emitido pelas transações econ:wage:<occ>:<n>:arrears:*
-- (débito de sys:world) não passa do valor, e 'paid' ⇔ emitido = valor. Um pagamento de atraso
-- gravado sem mexer na linha (atraso que continua 'open') é conferido pela E2/E1 da semana e na
-- próxima mudança da linha.
CREATE FUNCTION lw_wage_arrears_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r      abstract_wage_arrears%ROWTYPE;
  issued bigint;
BEGIN
  SELECT * INTO r FROM abstract_wage_arrears WHERE occupation_id = NEW.occupation_id AND period_no = NEW.period_no;
  SELECT coalesce(-sum(e.amount_cents), 0) INTO issued
    FROM ledger_transactions x
    JOIN ledger_entries e ON e.transaction_id = x.id
    JOIN accounts a ON a.id = e.account_id AND a.code = 'sys:world'
   WHERE x.idempotency_key LIKE 'econ:wage:' || r.occupation_id::text || ':' || r.period_no::text || ':arrears:%';
  IF issued > r.amount_cents THEN
    RAISE EXCEPTION 'economia: atraso %/% com pagamentos (%) acima do valor (%)', r.occupation_id, r.period_no, issued, r.amount_cents
      USING ERRCODE = 'check_violation';
  END IF;
  IF (r.status = 'paid') <> (issued = r.amount_cents) THEN
    RAISE EXCEPTION 'economia: atraso %/% com status % e pago % de %', r.occupation_id, r.period_no, r.status, issued, r.amount_cents
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER abstract_wage_arrears_paid_sum AFTER INSERT OR UPDATE ON abstract_wage_arrears
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lw_wage_arrears_check();

-- Semanas fechadas por domicílio, em sequência (§5.2).
CREATE TABLE economy_household_weeks (
  household_id uuid NOT NULL,
  period       text NOT NULL CHECK (period ~ '^\d{4}-W\d{2}$'),
  seq          integer NOT NULL CHECK (seq >= 1),
  status       text NOT NULL CHECK (status IN ('closed', 'frozen')),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  summary      jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
  closed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, period),
  UNIQUE (household_id, seq)
);

CREATE FUNCTION lw_economy_week_sequence() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev_period text;
BEGIN
  IF NEW.seq > 1 THEN
    SELECT period INTO prev_period FROM economy_household_weeks
     WHERE household_id = NEW.household_id AND seq = NEW.seq - 1;
    IF prev_period IS NULL THEN
      RAISE EXCEPTION 'economia: semana % (seq %) do domicílio % sem a anterior', NEW.period, NEW.seq, NEW.household_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF prev_period >= NEW.period THEN
      RAISE EXCEPTION 'economia: semana % do domicílio % não vem depois de %', NEW.period, NEW.household_id, prev_period
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER economy_household_weeks_sequence BEFORE INSERT ON economy_household_weeks
  FOR EACH ROW EXECUTE FUNCTION lw_economy_week_sequence();
CREATE TRIGGER economy_household_weeks_append_only BEFORE UPDATE OR DELETE ON economy_household_weeks
  FOR EACH ROW EXECUTE FUNCTION lw_economy_append_only();
CREATE TRIGGER economy_household_weeks_no_truncate BEFORE TRUNCATE ON economy_household_weeks
  FOR EACH STATEMENT EXECUTE FUNCTION lw_economy_append_only();

-- Dívidas com fornecedor abstrato (§6.1). O pago é derivado dos pagamentos.
CREATE TABLE household_debts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id     uuid NOT NULL,
  category         text NOT NULL CHECK (category IN ('rent', 'food', 'transport', 'fuel')),
  period           text NOT NULL CHECK (period ~ '^\d{4}-W\d{2}$'),
  amount_cents     bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'written_off')),
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  resolved_by      text CHECK (resolved_by IS NULL OR lw_caused_by_ok(resolved_by)),
  resolved_reason  text CHECK (resolved_reason IS NULL OR length(btrim(resolved_reason)) BETWEEN 1 AND 500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, category, period),
  CHECK ((status = 'open') = (resolved_by IS NULL)),
  CHECK (status <> 'written_off' OR resolved_reason IS NOT NULL)
);
CREATE INDEX household_debts_open_idx ON household_debts (household_id, created_at) WHERE status = 'open';

CREATE TABLE household_debt_payments (
  id                    bigserial PRIMARY KEY,
  debt_id               uuid NOT NULL REFERENCES household_debts (id),
  ledger_transaction_id uuid NOT NULL UNIQUE REFERENCES ledger_transactions (id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX household_debt_payments_debt_idx ON household_debt_payments (debt_id);
CREATE TRIGGER household_debt_payments_append_only BEFORE UPDATE OR DELETE ON household_debt_payments
  FOR EACH ROW EXECUTE FUNCTION lw_economy_append_only();
CREATE TRIGGER household_debt_payments_no_truncate BEFORE TRUNCATE ON household_debt_payments
  FOR EACH STATEMENT EXECUTE FUNCTION lw_economy_append_only();

-- Pagamento só em dívida aberta: a dívida baixada ('written_off') ou quitada ('paid') não recebe
-- mais nada. O pagamento que quita entra antes de a dívida virar 'paid', na mesma transação.
CREATE FUNCTION lw_household_debt_payment_open() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  -- FOR SHARE: espera (e depois enxerga) um UPDATE concorrente da dívida para written_off/paid;
  -- a trava de chave da FK sozinha não conflita com ele.
  SELECT status INTO st FROM household_debts WHERE id = NEW.debt_id FOR SHARE;
  IF st IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'economia: dívida % está % e não aceita pagamento', NEW.debt_id, coalesce(st, 'inexistente')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER household_debt_payments_open BEFORE INSERT ON household_debt_payments
  FOR EACH ROW EXECUTE FUNCTION lw_household_debt_payment_open();

-- A dívida só muda de 'open' para 'paid'/'written_off', uma vez; valor e chaves imutáveis.
CREATE FUNCTION lw_household_debt_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'economia: dívida % não é apagada', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.household_id, NEW.category, NEW.period, NEW.amount_cents, NEW.caused_by, NEW.created_at)
     IS DISTINCT FROM (OLD.household_id, OLD.category, OLD.period, OLD.amount_cents, OLD.caused_by, OLD.created_at) THEN
    RAISE EXCEPTION 'economia: dados da dívida % são imutáveis', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'open' AND ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
    RAISE EXCEPTION 'economia: dívida % já resolvida (%)', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER household_debts_transition BEFORE UPDATE OR DELETE ON household_debts
  FOR EACH ROW EXECUTE FUNCTION lw_household_debt_transition();

-- No COMMIT: Σ pagamentos ≤ valor; 'paid' ⇔ Σ = valor; cada pagamento é uma transação
-- econ:debt:<id>:* que debita a conta do próprio devedor pelo mesmo valor (a conta do domicílio,
-- ou a conta corrente da pessoa quando a unidade é individual) e credita sys:world.
CREATE FUNCTION lw_household_debt_check(p_debt uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  d     household_debts%ROWTYPE;
  paid  bigint;
  bad   bigint;
BEGIN
  SELECT * INTO d FROM household_debts WHERE id = p_debt;
  SELECT coalesce(sum(amount_cents), 0) INTO paid FROM household_debt_payments WHERE debt_id = p_debt;
  IF paid > d.amount_cents THEN
    RAISE EXCEPTION 'economia: dívida % com pagamentos (%) acima do valor (%)', p_debt, paid, d.amount_cents
      USING ERRCODE = 'check_violation';
  END IF;
  IF (d.status = 'paid') <> (paid = d.amount_cents) THEN
    RAISE EXCEPTION 'economia: dívida % com status % e pago % de %', p_debt, d.status, paid, d.amount_cents
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.id INTO bad
    FROM household_debt_payments p
    JOIN ledger_transactions t ON t.id = p.ledger_transaction_id
   WHERE p.debt_id = p_debt
     AND (t.idempotency_key NOT LIKE 'econ:debt:' || p_debt::text || ':%'
          OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
                          WHERE e.transaction_id = t.id AND a.code = 'sys:world' AND e.amount_cents = p.amount_cents)
          OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
                          WHERE e.transaction_id = t.id AND e.amount_cents = -p.amount_cents
                            AND a.owner_id = d.household_id
                            AND (a.owner_kind = 'household' OR (a.owner_kind = 'citizen' AND a.type = 'checking'))))
   LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'economia: pagamento % da dívida % não confere com a transação', bad, p_debt
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE FUNCTION lw_household_debt_payments_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lw_household_debt_check(NEW.debt_id);
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER household_debt_payments_sum AFTER INSERT ON household_debt_payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lw_household_debt_payments_check();

CREATE FUNCTION lw_household_debts_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lw_household_debt_check(NEW.id);
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER household_debts_payments_sum AFTER INSERT OR UPDATE ON household_debts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lw_household_debts_check();

-- Consumo agregado das coortes (§8): indicador, fora do ledger.
CREATE TABLE cohort_consumption (
  region_code  text NOT NULL REFERENCES regions (code),
  period       text NOT NULL CHECK (period ~ '^\d{4}-W\d{2}$'),
  category     text NOT NULL CHECK (category IN ('rent', 'food', 'transport', 'fuel', 'other')),
  people       integer NOT NULL CHECK (people >= 0),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (region_code, period, category)
);

-- Conferências semanais E1–E5 (§9).
CREATE TABLE economy_checks (
  period      text PRIMARY KEY CHECK (period ~ '^\d{4}-W\d{2}$'),
  ok          boolean NOT NULL,
  detail      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ===========================================================================
-- 3. Abrigo (§6.6) e fonte de memória da economia (§6.2)
-- ===========================================================================

-- Lista INTEIRA (ADR 0009 §10): os tipos da 0003, 'shelter' desta migração e 'police_station' /
-- 'prison' da 0026. Assim o resultado é o mesmo em qualquer ordem relativa à 0026 (regra 3 do
-- MIGRATIONS.md). Antes de trocar, confere que nenhum lugar tem tipo fora da lista.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT kind INTO bad FROM places
   WHERE kind NOT IN ('residence', 'government', 'workplace', 'parking', 'commercial', 'landmark', 'other',
                      'shelter', 'police_station', 'prison')
   LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '0023: lugar com tipo % fora da lista de places.kind', bad;
  END IF;
END
$$;
ALTER TABLE places DROP CONSTRAINT IF EXISTS places_kind_check;
ALTER TABLE places ADD CONSTRAINT places_kind_check
  CHECK (kind IN ('residence', 'government', 'workplace', 'parking', 'commercial', 'landmark', 'other',
                  'shelter', 'police_station', 'prison'));

-- Só troca o vocabulário onde a 0011 já criou a restrição (um banco antigo que aplique a 0011
-- depois desta, como no teste de migração da memória, fica com a lista da 0011).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memories_source_vocab' AND conrelid = 'memories'::regclass) THEN
    ALTER TABLE memories DROP CONSTRAINT memories_source_vocab;
    ALTER TABLE memories ADD CONSTRAINT memories_source_vocab
      CHECK (source ~ '^(conversation|witnessed|told_by|rumor|public|economy)(:\S.*)?$' OR source = 'self_summary') NOT VALID;
  END IF;
END
$$;
