-- 0002 — Ingestão de eventos, outbox de comandos e relógio virtual (B1: F1-07, F1-08, F1-09).
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- ---------------------------------------------------------------------------
-- world_events: ordem de ingestão estável para replay/snapshot
-- ---------------------------------------------------------------------------

-- occurred_at vem da ponte (relógio do servidor FiveM) e pode empatar ou chegar fora
-- de ordem; o replay usa a ordem em que o motor aceitou os eventos.
ALTER TABLE world_events ADD COLUMN ingest_seq bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE world_events ADD CONSTRAINT world_events_ingest_seq_key UNIQUE (ingest_seq);

-- Usado na retomada do relógio (maior hora virtual já carimbada).
CREATE INDEX world_events_virtual_time_idx ON world_events (virtual_time);

-- ---------------------------------------------------------------------------
-- bridge_commands: NOTIFY para o long-poll e varredura de deadline
-- ---------------------------------------------------------------------------

-- Qualquer caminho que insira um comando (serviço, outro módulo, script) acorda o
-- long-poll. NOTIFY dentro de transação só é entregue no COMMIT, então a ponte
-- nunca é acordada por um comando que acabou revertido.
CREATE FUNCTION lw_bridge_commands_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('lw_bridge_commands', NEW.seq::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER bridge_commands_notify
  AFTER INSERT ON bridge_commands
  FOR EACH ROW EXECUTE FUNCTION lw_bridge_commands_notify();

-- seq na ordem de COMMIT (correção do long-poll): com bigserial, seq é sorteado no
-- INSERT. Se a transação A pega seq 10, a B pega 11 e comita antes, a ponte lê 11,
-- passa a pedir after=11 e nunca verá o 10. Por isso o seq passa a ser alocado por
-- trigger sob um advisory lock de transação: quem enfileira comando segura o lock até
-- o COMMIT/ROLLBACK, então nenhum seq menor pode aparecer depois de um maior já
-- visível. Custo: transações que enfileiram comandos são serializadas entre si
-- (mantenha-as curtas). O lock participa da detecção de deadlock do Postgres.
ALTER TABLE bridge_commands ALTER COLUMN seq DROP DEFAULT;

-- ORDEM DE LOCKS ÚNICA DO MOTOR: primeiro a linha de world_clock, depois o advisory lock
-- do seq. O trigger trava a linha do relógio antes do advisory, então qualquer transação
-- que enfileire comando segue essa ordem (inclusive as que nunca tocaram o relógio), e
-- quem só avança o relógio nunca segura o advisory: sem ciclo, sem deadlock.
CREATE FUNCTION lw_bridge_commands_assign_seq() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM world_clock WHERE id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(4100000002);
  NEW.seq := nextval('bridge_commands_seq_seq');
  RETURN NEW;
END;
$$;

CREATE TRIGGER bridge_commands_assign_seq
  BEFORE INSERT ON bridge_commands
  FOR EACH ROW EXECUTE FUNCTION lw_bridge_commands_assign_seq();

-- Comandos são trilha de causalidade (caused_by → efeito físico): não se apagam.
-- Retenção/arquivamento, quando necessária, entra por migração própria.
CREATE FUNCTION lw_bridge_commands_no_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bridge_commands: % não é permitido (comandos são histórico de causalidade)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER bridge_commands_no_delete
  BEFORE DELETE ON bridge_commands
  FOR EACH ROW EXECUTE FUNCTION lw_bridge_commands_no_delete();

CREATE TRIGGER bridge_commands_no_truncate
  BEFORE TRUNCATE ON bridge_commands
  FOR EACH STATEMENT EXECUTE FUNCTION lw_bridge_commands_no_delete();

CREATE INDEX bridge_commands_pending_deadline_idx
  ON bridge_commands (deadline) WHERE status = 'pending' AND deadline IS NOT NULL;

-- Validação mínima no banco (a completa, por tipo, é o zod do enqueueCommand): tipo do
-- contrato §2 e payload objeto. Tipo novo no contrato = migração nova.
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'money.charge_player', 'money.pay_player')),
  ADD CONSTRAINT bridge_commands_payload_object CHECK (jsonb_typeof(payload) = 'object');

-- Entrega (contrato §2: deadline = prazo para COMEÇAR). O long-poll grava a primeira
-- entrega e conta as entregas. Só comando nunca entregue expira por deadline; entregue
-- e sem resultado tem teto de execução e termina incerto (failed + data.uncertain).
ALTER TABLE bridge_commands
  ADD COLUMN delivered_at   timestamptz,
  ADD COLUMN delivery_count integer NOT NULL DEFAULT 0 CHECK (delivery_count >= 0),
  -- Resultado real da ponte que chegou depois de um final incerto (ex.: execution_timeout).
  ADD COLUMN reconciliation jsonb,
  ADD CONSTRAINT bridge_commands_delivered_consistent CHECK ((delivered_at IS NULL) = (delivery_count = 0)),
  -- Não entregar antes disso (ex.: reentrega com backoff após player_offline).
  ADD COLUMN not_before     timestamptz,
  -- Alerta: um handler de resultado (domínio) falhou; o resultado ficou gravado mesmo
  -- assim e o efeito de domínio precisa de conciliação manual.
  ADD COLUMN handler_error  text,
  ADD COLUMN handler_error_at timestamptz,
  -- Falhas seguidas ao finalizar pelo motor; no limite o comando é finalizado sem handlers.
  ADD COLUMN finalize_failures integer NOT NULL DEFAULT 0 CHECK (finalize_failures >= 0);

CREATE INDEX bridge_commands_handler_error_idx ON bridge_commands (handler_error_at) WHERE handler_error IS NOT NULL;

-- reconciliation: só uma vez, só sobre resultado final incerto, nunca reescrita.
-- delivered_at/delivery_count: só mudam enquanto pendente; delivered_at não muda depois de setado.
CREATE FUNCTION lw_bridge_commands_delivery_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reconciliation IS DISTINCT FROM OLD.reconciliation THEN
    IF OLD.reconciliation IS NOT NULL THEN
      RAISE EXCEPTION 'bridge_commands: reconciliação de % já registrada', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status = 'pending' OR coalesce(OLD.result #>> '{data,uncertain}', 'false') <> 'true' THEN
      RAISE EXCEPTION 'bridge_commands: reconciliação só sobre resultado final incerto (%)', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF (NEW.delivered_at, NEW.delivery_count) IS DISTINCT FROM (OLD.delivered_at, OLD.delivery_count) THEN
    IF OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'bridge_commands: entrega de comando finalizado % não pode mudar', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.delivered_at IS NOT NULL AND NEW.delivered_at IS DISTINCT FROM OLD.delivered_at THEN
      RAISE EXCEPTION 'bridge_commands: delivered_at de % já registrado', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bridge_commands_delivery_guard
  BEFORE UPDATE ON bridge_commands
  FOR EACH ROW EXECUTE FUNCTION lw_bridge_commands_delivery_guard();

CREATE INDEX bridge_commands_pending_delivered_idx
  ON bridge_commands (delivered_at) WHERE status = 'pending' AND delivered_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Agendador de ticks
-- ---------------------------------------------------------------------------

-- Uma linha por tipo de tick. O tick N de um tipo cobre o instante virtual
-- N * interval_ms (ms desde a época Unix). last_tick_no só avança de um em um,
-- na mesma transação dos handlers do tick: reinício nunca duplica nem pula tick.
CREATE TABLE world_ticks (
  kind              text PRIMARY KEY CHECK (kind IN ('fast', 'medium', 'slow', 'demographic')),
  interval_ms       bigint NOT NULL CHECK (interval_ms > 0),
  last_tick_no      bigint,
  last_virtual_time timestamptz,
  last_run_at       timestamptz,
  CHECK ((last_tick_no IS NULL) = (last_virtual_time IS NULL))
);

-- Semeado aqui (não pelo agendador líder): todo mundo/banco tem as quatro linhas desde a
-- migração. Intervalos padrão = padrões de config; o agendador ajusta (re-baseando o
-- contador) se LW_TICK_*_S for diferente.
INSERT INTO world_ticks (kind, interval_ms) VALUES
  ('fast', 60000), ('medium', 900000), ('slow', 3600000), ('demographic', 86400000);

-- ---------------------------------------------------------------------------
-- Snapshots de projeções (estado derivado reconstruível de world_events)
-- ---------------------------------------------------------------------------

CREATE TABLE world_snapshots (
  id              bigserial PRIMARY KEY,
  projection      text NOT NULL CHECK (length(projection) > 0),
  -- Último world_events.ingest_seq incorporado ao estado.
  last_ingest_seq bigint NOT NULL CHECK (last_ingest_seq >= 0),
  state           jsonb NOT NULL,
  virtual_time    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX world_snapshots_projection_idx ON world_snapshots (projection, last_ingest_seq DESC);
