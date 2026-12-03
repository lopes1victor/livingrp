-- 0001 — Esquema base do Living World Engine (F1-06).
--
-- Convenções:
--   * Identificadores de domínio são UUID (gen_random_uuid(), nativo no PG 13+).
--   * Dinheiro sempre em centavos inteiros (bigint).
--   * "virtual_time" = hora do relógio virtual do mundo; "created_at"/"received_at" = hora real.
--   * caused_by = referência textual à causa do efeito, no formato '<tipo>:<id>'
--     (ex.: 'event:<uuid>', 'command:<uuid>', 'task:<uuid>', 'tick:<nome>', 'seed:<nome>').
--     Obrigatório onde o plano exige causalidade (tarefas, ledger, comandos).
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- ---------------------------------------------------------------------------
-- Utilitários
-- ---------------------------------------------------------------------------

CREATE FUNCTION lw_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Relógio do mundo (linha única)
-- ---------------------------------------------------------------------------

CREATE TABLE world_clock (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  virtual_time timestamptz NOT NULL,
  time_scale   numeric(12, 4) NOT NULL DEFAULT 1 CHECK (time_scale > 0),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO world_clock (id, virtual_time, time_scale)
VALUES (true, now(), 1)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Cidadãos, residências e famílias
-- ---------------------------------------------------------------------------

CREATE TABLE citizens (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                text NOT NULL CHECK (kind IN ('npc', 'player')),
  first_name          text NOT NULL CHECK (length(btrim(first_name)) > 0),
  last_name           text NOT NULL DEFAULT '',
  birth_date          date,
  status              text NOT NULL DEFAULT 'alive'
                        CHECK (status IN ('alive', 'dead', 'missing', 'emigrated')),
  traits              jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(traits) = 'object'),
  region              text,
  -- Posição lógica única do cidadão (um lugar por vez). Formato livre por ora,
  -- ex.: {"place":"home","coords":{"x":0,"y":0,"z":0},"heading":0}.
  logical_position    jsonb NOT NULL DEFAULT '{}'::jsonb
                        CHECK (jsonb_typeof(logical_position) = 'object'),
  position_updated_at timestamptz,
  phone_number        text UNIQUE,
  -- Jogador é identificado pelo citizenid do Qbox; NPC nunca tem citizenid.
  qbox_citizenid      text UNIQUE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT citizens_player_has_qbox_id CHECK ((kind = 'player') = (qbox_citizenid IS NOT NULL))
);

CREATE TRIGGER citizens_updated_at BEFORE UPDATE ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE INDEX citizens_region_idx ON citizens (region);

CREATE TABLE households (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  address    text NOT NULL,
  region     text,
  -- Localização física da residência, ex.: {"coords":{"x":0,"y":0,"z":0}}.
  location   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(location) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE household_members (
  household_id uuid NOT NULL REFERENCES households (id) ON DELETE CASCADE,
  citizen_id   uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('head', 'spouse', 'child', 'parent', 'relative', 'other')),
  joined_at    timestamptz NOT NULL DEFAULT now(),
  left_at      timestamptz,
  PRIMARY KEY (household_id, citizen_id),
  CHECK (left_at IS NULL OR left_at >= joined_at)
);

-- Um cidadão mora em no máximo uma residência ao mesmo tempo.
CREATE UNIQUE INDEX household_members_one_current_home
  ON household_members (citizen_id) WHERE left_at IS NULL;

-- ---------------------------------------------------------------------------
-- Ocupações (vínculos de trabalho)
-- ---------------------------------------------------------------------------

CREATE TABLE occupations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  citizen_id           uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  employer_citizen_id  uuid REFERENCES citizens (id),
  -- Ainda não existe tabela de empresas; a FK entra quando ela for criada.
  employer_business_id uuid,
  title                text NOT NULL CHECK (length(btrim(title)) > 0),
  salary_cents         bigint NOT NULL CHECK (salary_cents >= 0),
  pay_period           text NOT NULL DEFAULT 'weekly'
                         CHECK (pay_period IN ('hourly', 'daily', 'weekly', 'monthly')),
  -- Agenda de trabalho, ex.: {"days":[1,2,3,4,5],"start":"08:00","end":"18:00"}.
  schedule             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(schedule) = 'object'),
  valid_from           timestamptz NOT NULL,
  valid_to             timestamptz,
  caused_by            text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK (NOT (employer_citizen_id IS NOT NULL AND employer_business_id IS NOT NULL)),
  CHECK (employer_citizen_id IS NULL OR employer_citizen_id <> citizen_id)
);

CREATE INDEX occupations_citizen_idx ON occupations (citizen_id);
CREATE INDEX occupations_employer_citizen_idx ON occupations (employer_citizen_id)
  WHERE employer_citizen_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Ledger de dupla entrada
-- ---------------------------------------------------------------------------

CREATE TABLE accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_kind text NOT NULL
               CHECK (owner_kind IN ('citizen', 'household', 'business', 'government', 'external', 'system')),
  owner_id   uuid,
  type       text NOT NULL
               CHECK (type IN ('checking', 'savings', 'cash', 'clearing', 'revenue', 'expense', 'equity')),
  -- Código estável e único para contas especiais, ex.: 'ext:qbox' (compensação com o Qbox).
  code       text UNIQUE,
  currency   text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (owner_kind IN ('external', 'system') OR owner_id IS NOT NULL)
);

CREATE INDEX accounts_owner_idx ON accounts (owner_kind, owner_id);

CREATE TABLE ledger_transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) > 0),
  description     text NOT NULL,
  caused_by       text NOT NULL CHECK (length(caused_by) > 0),
  virtual_time    timestamptz NOT NULL,
  -- Transação SQL que criou o cabeçalho. Lançamentos só podem ser inseridos nessa
  -- mesma transação SQL: depois do COMMIT, a transação contábil está fechada.
  created_xact    xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id             bigserial PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES ledger_transactions (id),
  account_id     uuid NOT NULL REFERENCES accounts (id),
  amount_cents   bigint NOT NULL CHECK (amount_cents <> 0),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id);

-- Soma zero: constraint triggers DEFERRABLE INITIALLY DEFERRED, avaliados no COMMIT.
-- Assim a aplicação insere cabeçalho + lançamentos em qualquer ordem dentro da
-- mesma transação SQL, e o banco garante o invariante qualquer que seja o caminho
-- de escrita (serviço, script, seed). Exige também no mínimo 2 lançamentos e uma
-- única moeda por transação.
CREATE FUNCTION lw_ledger_check_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tx_id      uuid;
  n_entries  bigint;
  total      numeric;
  currencies bigint;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN
    tx_id := NEW.id;
  ELSE
    tx_id := NEW.transaction_id;
  END IF;

  SELECT count(*), coalesce(sum(e.amount_cents), 0), count(DISTINCT a.currency)
    INTO n_entries, total, currencies
    FROM ledger_entries e
    JOIN accounts a ON a.id = e.account_id
   WHERE e.transaction_id = tx_id;

  IF n_entries < 2 THEN
    RAISE EXCEPTION 'ledger: transação % precisa de pelo menos 2 lançamentos (tem %)', tx_id, n_entries
      USING ERRCODE = 'check_violation';
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'ledger: transação % desbalanceada (soma = % centavos)', tx_id, total
      USING ERRCODE = 'check_violation';
  END IF;
  IF currencies > 1 THEN
    RAISE EXCEPTION 'ledger: transação % mistura moedas', tx_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_transactions_balanced
  AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_check_balanced();

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_check_balanced();

-- O ledger é só de acréscimo: correções são feitas com transações de estorno.
CREATE FUNCTION lw_ledger_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger: % em % não é permitido (ledger só aceita inserções; use estorno)',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER ledger_transactions_append_only
  BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_append_only();

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_append_only();

CREATE TRIGGER ledger_transactions_no_truncate
  BEFORE TRUNCATE ON ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION lw_ledger_append_only();

CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION lw_ledger_append_only();

-- Transação contábil fechada: o cabeçalho sempre registra a transação SQL corrente
-- (ignora valor informado), e lançamentos só entram na mesma transação SQL que o
-- criou. Sem isso, um retry que reaproveitasse o cabeçalho existente (ON CONFLICT
-- na idempotency_key) poderia acrescentar um novo par balanceado e duplicar dinheiro.
CREATE FUNCTION lw_ledger_stamp_xact() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_xact := pg_current_xact_id();
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_transactions_stamp_xact
  BEFORE INSERT ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_stamp_xact();

CREATE FUNCTION lw_ledger_entry_same_xact() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tx_xact xid8;
BEGIN
  SELECT created_xact INTO tx_xact FROM ledger_transactions WHERE id = NEW.transaction_id;
  IF tx_xact IS NULL THEN
    RETURN NEW; -- a FK reporta a transação inexistente
  END IF;
  IF tx_xact <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'ledger: transação % já está fechada; lançamentos só na transação SQL que a criou',
      NEW.transaction_id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_entries_same_xact
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_entry_same_xact();

-- Moeda e titular de uma conta não mudam depois que ela tem lançamentos
-- (senão transações já validadas viram "mistas" ou mudam de dono retroativamente).
CREATE FUNCTION lw_accounts_freeze_when_used() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.currency, NEW.owner_kind, NEW.owner_id) IS DISTINCT FROM (OLD.currency, OLD.owner_kind, OLD.owner_id)
     AND EXISTS (SELECT 1 FROM ledger_entries WHERE account_id = OLD.id) THEN
    RAISE EXCEPTION 'accounts: conta % já tem lançamentos; moeda e titular não podem mudar', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER accounts_freeze_when_used
  BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION lw_accounts_freeze_when_used();

-- ---------------------------------------------------------------------------
-- Tarefas
-- ---------------------------------------------------------------------------

CREATE TABLE tasks (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type                 text NOT NULL CHECK (length(type) > 0),
  -- Tarefa que ocupa o corpo do cidadão (deslocamento). No máximo uma ativa por cidadão.
  is_movement          boolean NOT NULL DEFAULT false,
  assignee_citizen_id  uuid NOT NULL REFERENCES citizens (id),
  requester_citizen_id uuid REFERENCES citizens (id),
  params               jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  status               text NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'in_progress', 'completed', 'failed', 'cancelled')),
  failure_reason       text,
  caused_by            text NOT NULL CHECK (length(caused_by) > 0),
  virtual_created_at   timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  started_at           timestamptz,
  finished_at          timestamptz,
  CHECK ((status IN ('completed', 'failed', 'cancelled')) = (finished_at IS NOT NULL))
);

CREATE TRIGGER tasks_updated_at BEFORE UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE INDEX tasks_assignee_status_idx ON tasks (assignee_citizen_id, status);

-- "Um lugar por vez": no máximo uma tarefa de deslocamento ativa por cidadão.
CREATE UNIQUE INDEX tasks_one_active_movement_per_citizen
  ON tasks (assignee_citizen_id)
  WHERE is_movement AND status IN ('pending', 'in_progress');

-- ---------------------------------------------------------------------------
-- Memórias (conhecimento com fonte)
-- ---------------------------------------------------------------------------

CREATE TABLE memories (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  citizen_id   uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  content      text NOT NULL CHECK (length(btrim(content)) > 0),
  -- De onde o cidadão sabe disso (ex.: 'conversation:<id>', 'witnessed', 'rumor:<citizen>').
  source       text NOT NULL CHECK (length(source) > 0),
  importance   smallint NOT NULL DEFAULT 5 CHECK (importance BETWEEN 0 AND 10),
  summary      text,
  caused_by    text,
  virtual_time timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX memories_citizen_time_idx ON memories (citizen_id, virtual_time DESC);

-- ---------------------------------------------------------------------------
-- Eventos do mundo (ponte → motor) e comandos (motor → ponte)
-- ---------------------------------------------------------------------------

CREATE TABLE world_events (
  -- id do evento enviado pela ponte: PK garante idempotência (ON CONFLICT DO NOTHING).
  id           uuid PRIMARY KEY,
  type         text NOT NULL CHECK (length(type) > 0),
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  virtual_time timestamptz,
  caused_by    text
);

CREATE INDEX world_events_type_time_idx ON world_events (type, occurred_at);

CREATE TABLE bridge_commands (
  seq          bigserial NOT NULL UNIQUE,
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type         text NOT NULL CHECK (length(type) > 0),
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  status       text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'ok', 'failed', 'rejected')),
  result       jsonb,
  issued_at    timestamptz NOT NULL DEFAULT now(),
  deadline     timestamptz,
  completed_at timestamptz,
  caused_by    text NOT NULL CHECK (length(caused_by) > 0),
  CHECK ((status = 'pending') = (completed_at IS NULL)),
  CHECK (status = 'pending' OR result IS NOT NULL)
);

-- Long-poll da ponte: comandos pendentes por ordem de seq.
CREATE INDEX bridge_commands_pending_seq_idx ON bridge_commands (seq) WHERE status = 'pending';

-- O conteúdo do comando é imutável; o status só sai de 'pending' uma vez e o
-- resultado final não pode ser reescrito (o contrato responde 409 nesse caso).
CREATE FUNCTION lw_bridge_commands_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.seq, NEW.type, NEW.payload, NEW.issued_at, NEW.deadline, NEW.caused_by)
     IS DISTINCT FROM (OLD.id, OLD.seq, OLD.type, OLD.payload, OLD.issued_at, OLD.deadline, OLD.caused_by) THEN
    RAISE EXCEPTION 'bridge_commands: conteúdo do comando % é imutável', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'pending'
     AND (NEW.status, NEW.result, NEW.completed_at) IS DISTINCT FROM (OLD.status, OLD.result, OLD.completed_at) THEN
    RAISE EXCEPTION 'bridge_commands: comando % já finalizado (%); resultado não pode ser reescrito',
      OLD.id, OLD.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bridge_commands_guard
  BEFORE UPDATE ON bridge_commands
  FOR EACH ROW EXECUTE FUNCTION lw_bridge_commands_guard();
