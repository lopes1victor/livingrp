-- 0004 — Ledger: contas de sistema, saldo não negativo e conciliação com o Qbox (F1-11).
--
-- Complementa o ledger da 0001 (soma zero, imutabilidade, idempotency_key única) com:
--   1. contas de sistema explícitas e auditáveis ('ext:qbox' e 'sys:world');
--   2. no máximo uma conta por (dono, tipo) — base da criação idempotente de contas;
--   3. política de saldo não negativo para contas de cidadão/residência/empresa,
--      garantida no próprio banco (vale para qualquer caminho de escrita);
--   4. pedidos de cobrança/pagamento ao jogador (money_requests), cuja confirmação
--      pela ponte é o ÚNICO caminho que lança entre 'ext:qbox' e a conta do NPC.
--
-- Moeda: mantém a da 0001 ('USD', dólar do mundo do GTA). Todas as contas do motor
-- usam a mesma moeda; o trigger da 0001 já impede transação com moedas misturadas.

-- ---------------------------------------------------------------------------
-- 1. Contas de sistema
-- ---------------------------------------------------------------------------

-- Prefixos reservados: 'ext:' só para contas externas e 'sys:' só para contas de sistema.
ALTER TABLE accounts
  ADD CONSTRAINT accounts_reserved_code_prefix CHECK (
    code IS NULL
    OR (code NOT LIKE 'ext:%' AND code NOT LIKE 'sys:%')
    OR (code LIKE 'ext:%' AND owner_kind = 'external')
    OR (code LIKE 'sys:%' AND owner_kind = 'system')
  );

-- 'ext:qbox': compensação com o banco do Qbox. Saldo = -(dinheiro líquido que
--   entrou no motor vindo de jogadores). Só é movimentada pela confirmação de
--   money_requests (ver applyBridgeMoneyResult em src/domain/ledger).
-- 'sys:world': emissão/sumidouro do mundo. É a única origem de dinheiro de NPC que
--   não vem de jogador (patrimônio inicial do seed, salários de empregadores ainda
--   não modelados, impostos destruídos). Saldo = -(total emitido líquido); qualquer
--   emissão fica rastreável por caused_by nas transações contra esta conta.
INSERT INTO accounts (owner_kind, type, code)
VALUES ('external', 'clearing', 'ext:qbox'),
       ('system', 'equity', 'sys:world')
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Uma conta por (dono, tipo)
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX accounts_one_per_owner_type
  ON accounts (owner_kind, owner_id, type)
  WHERE owner_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Saldo não negativo
-- ---------------------------------------------------------------------------

-- Contador de verificações de débito. O UPDATE desta coluna é o lock da conta:
-- serializa débitos concorrentes da mesma conta em READ COMMITTED (o segundo espera
-- e depois lê o saldo já confirmado) e gera erro de serialização em REPEATABLE READ
-- ou SERIALIZABLE — em nenhum nível dois débitos passam vendo o mesmo saldo antigo.
ALTER TABLE accounts ADD COLUMN debit_version bigint NOT NULL DEFAULT 0;

-- Contas sujeitas à política: dinheiro de entes do mundo. Contas externas, de
-- sistema e de governo podem ficar negativas (são contrapartidas/emissão/dívida).
CREATE FUNCTION lw_account_must_be_non_negative(p_owner_kind text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_owner_kind IN ('citizen', 'household', 'business');
$$;

-- ---------------------------------------------------------------------------
-- 4. Pedidos de cobrança/pagamento ao jogador
-- ---------------------------------------------------------------------------

CREATE TABLE money_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                  text NOT NULL CHECK (kind IN ('charge_player', 'pay_player')),
  -- Mesma chave enviada à ponte no payload do comando (a ponte deduplica por ela).
  idempotency_key       text NOT NULL UNIQUE CHECK (length(idempotency_key) > 0),
  citizenid             text NOT NULL CHECK (length(citizenid) > 0),
  qbox_account          text NOT NULL DEFAULT 'bank' CHECK (qbox_account IN ('bank')),
  -- Conta do NPC (ou empresa) que recebe a cobrança ou paga o jogador.
  account_id            uuid NOT NULL REFERENCES accounts (id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0),
  reason                text NOT NULL CHECK (length(btrim(reason)) > 0),
  status                text NOT NULL DEFAULT 'requested'
                          CHECK (status IN ('requested', 'confirmed', 'failed')),
  -- Comando da outbox (B1) que levou o pedido à ponte; opcional até o B1 plugar.
  command_id            uuid UNIQUE REFERENCES bridge_commands (id),
  ledger_transaction_id uuid UNIQUE REFERENCES ledger_transactions (id),
  failure_reason        text,
  caused_by             text NOT NULL CHECK (length(caused_by) > 0),
  virtual_time          timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  resolved_at           timestamptz,
  CHECK ((status = 'confirmed') = (ledger_transaction_id IS NOT NULL)),
  CHECK ((status = 'requested') = (resolved_at IS NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);

CREATE INDEX money_requests_account_status_idx ON money_requests (account_id, status);

-- Máquina de estados: requested -> confirmed | failed; estados finais são imutáveis
-- e os dados financeiros do pedido nunca mudam.
CREATE FUNCTION lw_money_request_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'money_requests: DELETE não é permitido' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.citizenid IS DISTINCT FROM OLD.citizenid
     OR NEW.qbox_account IS DISTINCT FROM OLD.qbox_account
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.caused_by IS DISTINCT FROM OLD.caused_by
     OR NEW.virtual_time IS DISTINCT FROM OLD.virtual_time
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'money_requests: dados do pedido % são imutáveis', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.command_id IS NOT NULL AND NEW.command_id IS DISTINCT FROM OLD.command_id THEN
    RAISE EXCEPTION 'money_requests: pedido % já está ligado a outro comando', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'requested' AND (NEW.status IS DISTINCT FROM OLD.status
       OR NEW.ledger_transaction_id IS DISTINCT FROM OLD.ledger_transaction_id
       OR NEW.failure_reason IS DISTINCT FROM OLD.failure_reason
       OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at) THEN
    RAISE EXCEPTION 'money_requests: pedido % já finalizado (%)', OLD.id, OLD.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER money_requests_transition
  BEFORE UPDATE OR DELETE ON money_requests
  FOR EACH ROW EXECUTE FUNCTION lw_money_request_transition();

-- Saldo disponível = saldo derivado dos lançamentos - pagamentos a jogador ainda
-- pendentes (reserva). A reserva garante que um pay_player confirmado pela ponte
-- (o jogador já recebeu no Qbox) sempre consiga ser lançado.
CREATE FUNCTION lw_account_available_cents(p_account_id uuid) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT sum(amount_cents) FROM ledger_entries WHERE account_id = p_account_id), 0)
       - coalesce((SELECT sum(amount_cents) FROM money_requests
                    WHERE account_id = p_account_id AND kind = 'pay_player' AND status = 'requested'), 0);
$$;

-- Verificação no COMMIT (constraint trigger adiado) para débitos em contas sujeitas
-- à política e para novas reservas de pay_player.
CREATE FUNCTION lw_ledger_check_non_negative() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_owner_kind text;
  v_available  numeric;
BEGIN
  -- IFs aninhados: plpgsql não garante curto-circuito, e NEW só tem os campos da
  -- tabela que disparou o trigger.
  IF TG_TABLE_NAME = 'ledger_entries' THEN
    IF NEW.amount_cents > 0 THEN
      RETURN NULL; -- crédito nunca reduz saldo
    END IF;
  ELSE
    IF NEW.kind <> 'pay_player' OR NEW.status <> 'requested' THEN
      RETURN NULL; -- só reserva de pay_player reduz o disponível
    END IF;
  END IF;

  -- Contas livres (externa/sistema/governo) não são travadas, para não serializar
  -- toda emissão em 'sys:world' ou todo acerto em 'ext:qbox'.
  SELECT owner_kind INTO v_owner_kind FROM accounts WHERE id = NEW.account_id;
  IF NOT lw_account_must_be_non_negative(v_owner_kind) THEN
    RETURN NULL;
  END IF;

  -- Lock portável da conta (ver debit_version). Cada comando em plpgsql toma um
  -- snapshot novo em READ COMMITTED, então a soma abaixo já enxerga o que o
  -- concorrente que segurava o lock confirmou.
  UPDATE accounts SET debit_version = debit_version + 1 WHERE id = NEW.account_id;

  v_available := lw_account_available_cents(NEW.account_id);
  IF v_available < 0 THEN
    RAISE EXCEPTION 'ledger: saldo insuficiente na conta % (disponível ficaria % centavos)',
      NEW.account_id, v_available
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_non_negative
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_check_non_negative();

CREATE CONSTRAINT TRIGGER money_requests_non_negative
  AFTER INSERT ON money_requests
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_check_non_negative();
