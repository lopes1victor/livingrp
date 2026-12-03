-- 0004 — Ledger: contas de sistema, saldo não negativo e conciliação com o Qbox (F1-11).
--
-- Complementa o ledger da 0001 (soma zero, imutabilidade, idempotency_key única) com:
--   1. contas de sistema explícitas e auditáveis ('ext:qbox' e 'sys:world');
--   2. no máximo uma conta por (dono, tipo) — base da criação idempotente de contas;
--   3. política de saldo não negativo para contas de cidadão/residência/empresa,
--      garantida no próprio banco (vale para qualquer caminho de escrita);
--   4. pedidos de cobrança/pagamento ao jogador (money_requests), cuja confirmação
--      pela ponte é o ÚNICO caminho que lança entre 'ext:qbox' e a conta do NPC.
--   5. contas restritas no banco: 'ext:qbox' só pela liquidação de pedido confirmado,
--      chave 'money_request:' reservada, emissão em 'sys:world' só com causa permitida.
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

-- Estados (alinhados à classificação de resultado da outbox, CONTRACT.md §2):
--   requested  pedido aberto; reserva de pay_player ativa. Um 'rejected' com
--              player_offline mantém o pedido aqui (a chave não foi consumida na
--              ponte) e desliga o comando, para reenfileirar com a MESMA chave.
--   uncertain  'failed' com data.uncertain = true: o dinheiro pode ter se movido.
--              NÃO é final; a reserva continua; só sai por conciliação manual
--              (resolution_caused_by 'admin:...').
--   confirmed  final; liquidação lançada (ledger_transaction_id).
--   failed     final; nada lançado. Nova tentativa exige NOVA idempotency_key.
CREATE TABLE money_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                  text NOT NULL CHECK (kind IN ('charge_player', 'pay_player')),
  -- Mesma chave enviada à ponte no payload do comando (a ponte deduplica por ela).
  -- Formato do CONTRACT.md: 1 a 128 caracteres em [A-Za-z0-9-_:.].
  idempotency_key       text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9_:.-]{1,128}$'),
  citizenid             text NOT NULL CHECK (length(citizenid) > 0),
  qbox_account          text NOT NULL DEFAULT 'bank' CHECK (qbox_account IN ('bank')),
  -- Conta do NPC (ou empresa) que recebe a cobrança ou paga o jogador.
  account_id            uuid NOT NULL REFERENCES accounts (id),
  -- O Qbox guarda unidades inteiras: múltiplo de 100 centavos (CONTRACT.md).
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  reason                text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  status                text NOT NULL DEFAULT 'requested'
                          CHECK (status IN ('requested', 'uncertain', 'confirmed', 'failed')),
  -- Comando da outbox (B1) que levou o pedido à ponte na tentativa atual.
  command_id            uuid UNIQUE REFERENCES bridge_commands (id),
  -- Quantas vezes a ponte devolveu 'retryable' (rejected player_offline).
  retry_count           integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  -- Resultado da ponte que finalizou/marcou o pedido (comparação status+data → 409).
  bridge_status         text CHECK (bridge_status IN ('ok', 'failed', 'rejected')),
  bridge_data           jsonb,
  ledger_transaction_id uuid UNIQUE REFERENCES ledger_transactions (id),
  failure_reason        text,
  uncertain_at          timestamptz,
  -- Quem resolveu fora do fluxo normal (conciliação manual, cancelamento).
  resolution_caused_by  text CHECK (resolution_caused_by ~ '^[a-z][a-z0-9_]*:\S'),
  caused_by             text NOT NULL CHECK (length(caused_by) > 0),
  virtual_time          timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  resolved_at           timestamptz,
  CHECK ((status = 'confirmed') = (ledger_transaction_id IS NOT NULL)),
  CHECK ((status IN ('confirmed', 'failed')) = (resolved_at IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CHECK (status <> 'uncertain' OR (uncertain_at IS NOT NULL AND bridge_status = 'failed')),
  CHECK ((bridge_status IS NULL) = (bridge_data IS NULL))
);

CREATE INDEX money_requests_account_status_idx ON money_requests (account_id, status);

-- Máquina de estados; dados financeiros imutáveis; DELETE proibido.
CREATE FUNCTION lw_money_request_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'money_requests: DELETE não é permitido' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.kind, NEW.idempotency_key, NEW.citizenid, NEW.qbox_account, NEW.account_id, NEW.amount_cents,
      NEW.reason, NEW.caused_by, NEW.virtual_time, NEW.created_at)
     IS DISTINCT FROM
     (OLD.kind, OLD.idempotency_key, OLD.citizenid, OLD.qbox_account, OLD.account_id, OLD.amount_cents,
      OLD.reason, OLD.caused_by, OLD.virtual_time, OLD.created_at) THEN
    RAISE EXCEPTION 'money_requests: dados do pedido % são imutáveis', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.status IN ('confirmed', 'failed') THEN
    IF ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
      RAISE EXCEPTION 'money_requests: pedido % já finalizado (%)', OLD.id, OLD.status
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'uncertain' THEN
    -- Só a conciliação manual tira um pedido de 'uncertain', e o resultado da
    -- ponte que o marcou não é reescrito.
    IF NEW.status = 'requested'
       OR (NEW.bridge_status, NEW.bridge_data, NEW.uncertain_at, NEW.command_id, NEW.retry_count)
          IS DISTINCT FROM (OLD.bridge_status, OLD.bridge_data, OLD.uncertain_at, OLD.command_id, OLD.retry_count)
       OR (NEW.status <> 'uncertain' AND coalesce(NEW.resolution_caused_by, '') NOT LIKE 'admin:%') THEN
      RAISE EXCEPTION 'money_requests: pedido % incerto só sai por conciliação manual (admin:...)', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- OLD.status = 'requested': o comando só pode ser trocado passando por NULL
  -- (desligar após retryable, depois ligar o novo).
  IF OLD.command_id IS NOT NULL AND NEW.command_id IS NOT NULL AND NEW.command_id <> OLD.command_id THEN
    RAISE EXCEPTION 'money_requests: pedido % já está ligado a outro comando', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER money_requests_transition
  BEFORE UPDATE OR DELETE ON money_requests
  FOR EACH ROW EXECUTE FUNCTION lw_money_request_transition();

-- Todo pedido nasce 'requested', sem resultado, sem liquidação e sem comando: o
-- único jeito de chegar a confirmed/failed/uncertain é pela máquina de estados.
CREATE FUNCTION lw_money_request_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'requested'
     OR NEW.command_id IS NOT NULL OR NEW.retry_count <> 0
     OR NEW.bridge_status IS NOT NULL OR NEW.bridge_data IS NOT NULL
     OR NEW.ledger_transaction_id IS NOT NULL OR NEW.failure_reason IS NOT NULL
     OR NEW.uncertain_at IS NOT NULL OR NEW.resolution_caused_by IS NOT NULL
     OR NEW.resolved_at IS NOT NULL THEN
    RAISE EXCEPTION 'money_requests: pedido novo deve nascer em requested, sem resultado nem comando'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER money_requests_insert_guard
  BEFORE INSERT ON money_requests
  FOR EACH ROW EXECUTE FUNCTION lw_money_request_insert_guard();

-- Histórico dos comandos (outbox) ligados ao pedido. Após 'retryable' o comando é
-- desligado e outro é ligado; o resultado de cada comando fica gravado aqui, para
-- que um relatório atrasado de um comando antigo seja idempotente (mesmo
-- status+data) ou conflito — nunca altere o pedido.
CREATE TABLE money_request_commands (
  command_id    uuid PRIMARY KEY REFERENCES bridge_commands (id),
  request_id    uuid NOT NULL REFERENCES money_requests (id),
  linked_at     timestamptz NOT NULL DEFAULT now(),
  unlinked_at   timestamptz,
  result_status text CHECK (result_status IN ('ok', 'failed', 'rejected')),
  result_data   jsonb,
  result_class  text CHECK (result_class IN ('ok', 'failed', 'uncertain', 'retryable', 'rejected')),
  recorded_at   timestamptz,
  CHECK ((result_status IS NULL) = (result_data IS NULL)),
  CHECK ((result_status IS NULL) = (result_class IS NULL)),
  CHECK ((result_status IS NULL) = (recorded_at IS NULL))
);

CREATE INDEX money_request_commands_request_idx ON money_request_commands (request_id);

-- Só acréscimo: o resultado é gravado uma vez; o desligamento também.
CREATE FUNCTION lw_money_request_commands_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'money_request_commands: DELETE não é permitido' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.command_id, NEW.request_id, NEW.linked_at) IS DISTINCT FROM (OLD.command_id, OLD.request_id, OLD.linked_at)
     OR (OLD.result_status IS NOT NULL
         AND (NEW.result_status, NEW.result_data, NEW.result_class, NEW.recorded_at)
             IS DISTINCT FROM (OLD.result_status, OLD.result_data, OLD.result_class, OLD.recorded_at))
     OR (OLD.unlinked_at IS NOT NULL AND NEW.unlinked_at IS DISTINCT FROM OLD.unlinked_at) THEN
    RAISE EXCEPTION 'money_request_commands: histórico do comando % é imutável', OLD.command_id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER money_request_commands_guard
  BEFORE UPDATE OR DELETE ON money_request_commands
  FOR EACH ROW EXECUTE FUNCTION lw_money_request_commands_guard();

-- Saldo disponível = saldo derivado dos lançamentos - pagamentos a jogador ainda
-- não finalizados (reserva: 'requested' e 'uncertain'). A reserva garante que um
-- pay_player confirmado (o jogador já recebeu no Qbox) sempre consiga ser lançado.
CREATE FUNCTION lw_account_available_cents(p_account_id uuid) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT sum(amount_cents) FROM ledger_entries WHERE account_id = p_account_id), 0)
       - coalesce((SELECT sum(amount_cents) FROM money_requests
                    WHERE account_id = p_account_id AND kind = 'pay_player'
                      AND status IN ('requested', 'uncertain')), 0);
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
    IF NEW.kind <> 'pay_player' THEN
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

-- ---------------------------------------------------------------------------
-- 5. Contas restritas: 'ext:qbox', 'sys:world' e chaves 'money_request:'
-- ---------------------------------------------------------------------------

-- Prefixos de caused_by que podem EMITIR dinheiro (débito em 'sys:world').
-- seed: patrimônio inicial; tick: regras econômicas periódicas (ex.: salário de
-- empregador ainda não modelado); admin: ajuste manual auditável.
CREATE FUNCTION lw_world_issue_allowed(p_caused_by text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_caused_by ~ '^(seed|tick|admin):\S';
$$;

-- A transação de liquidação tem EXATAMENTE os lançamentos do pedido: dois, na
-- conta do pedido e em 'ext:qbox', com o valor e o sinal do tipo do pedido.
CREATE FUNCTION lw_money_settlement_matches(p_request_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
      FROM money_requests mr
      JOIN accounts q ON q.code = 'ext:qbox'
     WHERE mr.id = p_request_id
       AND mr.status = 'confirmed'
       AND (SELECT count(*) FROM ledger_entries e WHERE e.transaction_id = mr.ledger_transaction_id) = 2
       AND EXISTS (SELECT 1 FROM ledger_entries e
                    WHERE e.transaction_id = mr.ledger_transaction_id AND e.account_id = mr.account_id
                      AND e.amount_cents = CASE mr.kind WHEN 'charge_player' THEN mr.amount_cents ELSE -mr.amount_cents END)
       AND EXISTS (SELECT 1 FROM ledger_entries e
                    WHERE e.transaction_id = mr.ledger_transaction_id AND e.account_id = q.id
                      AND e.amount_cents = CASE mr.kind WHEN 'charge_player' THEN -mr.amount_cents ELSE mr.amount_cents END)
       AND EXISTS (SELECT 1 FROM ledger_transactions t
                    WHERE t.id = mr.ledger_transaction_id AND t.idempotency_key = 'money_request:' || mr.id::text)
  );
$$;

-- Pedido que passa a 'confirmed' precisa apontar para uma liquidação exata.
CREATE FUNCTION lw_money_request_check_settlement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'confirmed' AND NOT lw_money_settlement_matches(NEW.id) THEN
    RAISE EXCEPTION 'money_requests: pedido % confirmado sem liquidação exata (conta, ext:qbox, valor e sinal)', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER money_requests_settlement_exact
  AFTER UPDATE ON money_requests
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_money_request_check_settlement();

-- No COMMIT (adiado, para enxergar o UPDATE do pedido na mesma transação):
--  * lançamento em 'ext:qbox' só numa transação que é a liquidação de um
--    money_request confirmado — a confirmação da ponte (ou a conciliação manual)
--    é o ÚNICO caminho para dinheiro de jogador;
--  * chave 'money_request:<id>' é reservada à liquidação daquele pedido;
--  * débito em 'sys:world' (emissão) só com caused_by de prefixo permitido.
CREATE FUNCTION lw_ledger_check_restricted() RETURNS trigger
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
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_transactions_restricted
  AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_check_restricted();

CREATE CONSTRAINT TRIGGER ledger_entries_restricted
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_ledger_check_restricted();
