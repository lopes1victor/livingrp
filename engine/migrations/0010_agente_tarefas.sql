-- 0010 — Agente e motor de tarefas (F2-05/F2-11): delta sobre a 0001 (ADR 0004 §7.1).
--
-- Nada da 0001 é recriado; só acrescenta/troca o que o ADR pede, com os nomes reais:
--   tasks.type, is_movement, assignee_citizen_id, requester_citizen_id, params, status,
--   failure_reason, caused_by, virtual_created_at, started_at, finished_at.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- ---------------------------------------------------------------------------
-- 1) Decisões do agente. Idempotência por evento de entrada.
-- ---------------------------------------------------------------------------

CREATE TABLE agent_decisions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inbound_event_id     uuid NOT NULL UNIQUE REFERENCES world_events (id),
  citizen_id           uuid NOT NULL REFERENCES citizens (id),
  requester_citizen_id uuid REFERENCES citizens (id),
  parser               text NOT NULL CHECK (parser IN ('rules', 'llm')),
  fallback_reason      text,
  intents              jsonb NOT NULL,
  outcome              text NOT NULL CHECK (outcome IN ('accept', 'decline', 'negotiate', 'clarify', 'reply_only')),
  reasons              text[] NOT NULL DEFAULT '{}',
  reply_facts          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(reply_facts) = 'object'),
  virtual_time         timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX agent_decisions_citizen_idx ON agent_decisions (citizen_id, created_at DESC);

CREATE TRIGGER agent_decisions_advance_clock
  AFTER INSERT ON agent_decisions
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');

-- ---------------------------------------------------------------------------
-- 2) tasks: CHECK de status estendido. O CHECK da 0001 é anônimo (o Postgres o chama
--    tasks_status_check, mas o nome não está escrito na 0001): procura pela definição,
--    preservando o CHECK terminal ⇔ finished_at.
-- ---------------------------------------------------------------------------

DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'tasks'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%status%'
       AND pg_get_constraintdef(oid) NOT LIKE '%finished_at%'
  LOOP
    EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN ('pending', 'accepted', 'en_route', 'arrived', 'in_progress', 'completed', 'failed', 'cancelled'));

-- ---------------------------------------------------------------------------
-- 3) "Um lugar por vez": SUBSTITUI o índice da 0001 (que contava 'pending' como ativo).
--    O DROP vem ANTES do backfill abaixo, que liga is_movement em tarefas antigas: com o
--    índice antigo de pé, esse UPDATE poderia violar a unicidade por causa de 'pending'.
--    'pending' passa a significar "aguardando" (condição, predecessor, horário).
-- ---------------------------------------------------------------------------

DROP INDEX tasks_one_active_movement_per_citizen;

-- ---------------------------------------------------------------------------
-- 4) tasks: colunas que faltam.
-- ---------------------------------------------------------------------------

ALTER TABLE tasks
  ADD COLUMN decision_id        uuid REFERENCES agent_decisions (id),
  ADD COLUMN chain_id           uuid,
  ADD COLUMN chain_seq          smallint CHECK (chain_seq IS NULL OR chain_seq >= 0),
  ADD COLUMN depends_on_task_id uuid REFERENCES tasks (id),
  ADD COLUMN start_condition    jsonb CHECK (start_condition IS NULL OR jsonb_typeof(start_condition) = 'object'),
  ADD COLUMN eta_virtual        timestamptz,
  ADD COLUMN deadline_virtual   timestamptz,
  ADD COLUMN attempts           smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN version            integer NOT NULL DEFAULT 0;

-- Regras só para as tarefas do AGENTE (tipos do slice); outros produtores de tasks não
-- são afetados. Backfill PRIMEIRO e constraints DEPOIS, já validadas: com NOT VALID antes,
-- cada linha tocada pelo UPDATE de backfill seria checada e a migração falharia num banco
-- usado (ex.: PICKUP pendente sem prazo ao ligar is_movement).
--
-- Tarefas de deslocamento 'pending' antigas (na 0001 contavam como ativas) viram
-- "aguardando" sem start_condition: nada as ativa, e só o watchdog (deadline_virtual do
-- backfill, +2 h) as encerra como failed(timeout).
UPDATE tasks SET is_movement = true
 WHERE type IN ('PICKUP_PLAYER', 'DRIVE_TO') AND NOT is_movement;
UPDATE tasks SET deadline_virtual = coalesce(virtual_created_at, created_at) + interval '2 hours'
 WHERE type IN ('PICKUP_PLAYER', 'DRIVE_TO', 'NOTIFY_CONTACT')
   AND status NOT IN ('completed', 'failed', 'cancelled') AND deadline_virtual IS NULL;

ALTER TABLE tasks
  ADD CONSTRAINT tasks_movement_types
    CHECK (type NOT IN ('PICKUP_PLAYER', 'DRIVE_TO') OR is_movement),
  ADD CONSTRAINT tasks_active_has_deadline
    CHECK (type NOT IN ('PICKUP_PLAYER', 'DRIVE_TO', 'NOTIFY_CONTACT')
           OR status IN ('completed', 'failed', 'cancelled')
           OR deadline_virtual IS NOT NULL);

-- Recria o índice de deslocamento ativo DEPOIS do backfill. Se um banco antigo tiver dois
-- deslocamentos ativos do mesmo cidadão (só possível com dados à mão), a migração falha
-- aqui, de propósito: conserte os dados antes.
CREATE UNIQUE INDEX tasks_one_active_movement_per_citizen
  ON tasks (assignee_citizen_id)
  WHERE is_movement AND status IN ('accepted', 'en_route', 'arrived', 'in_progress');

CREATE INDEX tasks_chain_idx ON tasks (chain_id, chain_seq);
CREATE INDEX tasks_depends_on_idx ON tasks (depends_on_task_id) WHERE depends_on_task_id IS NOT NULL;
CREATE INDEX tasks_open_deadline_idx ON tasks (deadline_virtual)
  WHERE status NOT IN ('completed', 'failed', 'cancelled');
CREATE INDEX tasks_decision_idx ON tasks (decision_id) WHERE decision_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5) Transições. Um sinal pode gerar uma SEQUÊNCIA de passos (ex.: arrived → in_progress),
--    numerados por `step` com o mesmo caused_by. Idempotência: (task_id, caused_by, step).
-- ---------------------------------------------------------------------------

CREATE TABLE task_transitions (
  id           bigserial PRIMARY KEY,
  task_id      uuid NOT NULL REFERENCES tasks (id),
  step         smallint NOT NULL CHECK (step >= 1),
  from_status  text,
  to_status    text NOT NULL,
  caused_by    text NOT NULL CHECK (length(caused_by) > 0),
  virtual_time timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, caused_by, step)
);

CREATE TRIGGER task_transitions_advance_clock
  AFTER INSERT ON task_transitions
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');

-- Histórico de transições é só de acréscimo.
CREATE FUNCTION lw_task_transitions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'task_transitions: % não é permitido (histórico só de acréscimo)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER task_transitions_append_only
  BEFORE UPDATE OR DELETE ON task_transitions
  FOR EACH ROW EXECUTE FUNCTION lw_task_transitions_append_only();

-- ---------------------------------------------------------------------------
-- 6) Comandos: chave de idempotência do emissor e vínculo com a tarefa (imutáveis).
-- ---------------------------------------------------------------------------

ALTER TABLE bridge_commands
  ADD COLUMN idempotency_key text CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 300),
  ADD COLUMN task_id uuid REFERENCES tasks (id);

CREATE UNIQUE INDEX bridge_commands_idempotency_key_uq
  ON bridge_commands (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX bridge_commands_task_idx ON bridge_commands (task_id) WHERE task_id IS NOT NULL;

-- Extensão do guard da 0001 (que compara colunas fixas) para as colunas novas.
CREATE FUNCTION lw_bridge_commands_task_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.idempotency_key, NEW.task_id) IS DISTINCT FROM (OLD.idempotency_key, OLD.task_id) THEN
    RAISE EXCEPTION 'bridge_commands: idempotency_key/task_id do comando % são imutáveis', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bridge_commands_task_guard
  BEFORE UPDATE ON bridge_commands
  FOR EACH ROW EXECUTE FUNCTION lw_bridge_commands_task_guard();

-- ---------------------------------------------------------------------------
-- 7) Apelidos de lugares (sobre a places da 0003). Visibilidade derivada de places.kind:
--    'residence' é privada (exige memória do NPC com fonte); os demais são públicos.
-- ---------------------------------------------------------------------------

CREATE TABLE place_aliases (
  alias_norm text PRIMARY KEY CHECK (alias_norm = lower(alias_norm) AND length(btrim(alias_norm)) > 0),
  place_id   uuid NOT NULL REFERENCES places (id) ON DELETE CASCADE
);

CREATE INDEX place_aliases_place_idx ON place_aliases (place_id);

-- ---------------------------------------------------------------------------
-- 8) Sinais já processados por tarefa (idempotência no próprio TaskEngine, inclusive para
--    sinais que só geram efeito — retry de stuck/materialize, físico, aviso falho —, que não
--    gravam transição). (task_id, caused_by) único.
-- ---------------------------------------------------------------------------

CREATE TABLE task_signals (
  task_id    uuid NOT NULL REFERENCES tasks (id),
  caused_by  text NOT NULL CHECK (length(caused_by) > 0),
  outcome    text NOT NULL CHECK (outcome IN ('applied', 'ignored')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, caused_by)
);
