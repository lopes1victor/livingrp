-- 0034: justiça, etapa 2 do ADR 0009 (§4.1, §4.5, §5, §6, §10, §13 item 2): operação policial,
-- captura abstrata, condução abstrata e custódia persistente.
--
-- - police_operations e police_operation_members (§4.1), target_sightings (§4.5);
-- - capture_attempts (§5.1), com `suspended`, `leaving` (etapa 3) e effective_resolve_at_virtual;
-- - custody_slots (§6.1), custody (§6.2), custody_arrests (desfecho único, §5.2/§6.3);
-- - prison_visits (§6.5): só o esquema; o fluxo da visita é da etapa 4;
-- - justice_jobs: fila própria dos jobs da justiça (capture_resolve, custody_arrive, ...). Não usa
--   activity_jobs (ADR 0007): aquela fila é por NPC individual, e o worker dela trava a linha de
--   citizen_activity ANTES do job; a justiça trava operação → tentativa → custódia → cidadãos
--   (§4.3), então precisa de um worker próprio, como a economia (ADR 0008);
-- - flagrante_records ganha updated_at e a transição open → used só por função de serviço;
-- - places.max_sight_m (regra do raio de gatilho, §6.4);
-- - tasks_movement_types com os tipos de deslocamento policiais (§10).
--
-- Depende de 0001, 0003, 0010 (tasks_movement_types), 0017 (lw_caused_by_ok) e 0026 (justiça,
-- etapa 1). Regra 3 do MIGRATIONS.md: só cria objetos novos, acrescenta colunas e reescreve o
-- CHECK tasks_movement_types com a lista inteira. A 0033 (governo, PR #80) não toca nenhum
-- destes objetos, então o resultado é o mesmo em qualquer ordem relativa a ela. Não insere nem
-- altera NPC (regra 7 não se aplica): a custódia não muda citizens.status nem a região.

-- ---------------------------------------------------------------------------
-- 1. Flagrante: updated_at e a transição open → used (pendência da etapa 1)
-- ---------------------------------------------------------------------------
ALTER TABLE flagrante_records
  ADD COLUMN updated_at      timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN used_at_virtual timestamptz,
  ADD COLUMN used_by         text CHECK (used_by IS NULL OR lw_caused_by_ok(used_by));
-- A etapa 1 nunca grava 'used'; se alguma linha já estiver assim (dado à mão), o instante é o da abertura.
UPDATE flagrante_records SET used_at_virtual = opened_at_virtual, used_by = caused_by WHERE status = 'used' AND used_at_virtual IS NULL;
ALTER TABLE flagrante_records
  ADD CONSTRAINT flagrante_records_used_consistent
    CHECK ((status = 'used') = (used_at_virtual IS NOT NULL AND used_by IS NOT NULL));
CREATE TRIGGER flagrante_records_updated_at BEFORE UPDATE ON flagrante_records
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

-- Só open → used, e nada mais muda (o flagrante é histórico; a janela é congelada na criação).
CREATE FUNCTION lw_flagrante_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'used' OR NEW.status <> 'used'
     OR (NEW.perception_id, NEW.incident_id, NEW.case_id, NEW.target_citizen_id, NEW.observer_citizen_id,
         NEW.observer_is_police, NEW.perceived_at_virtual, NEW.window_ends_at_virtual, NEW.opened_at_virtual,
         NEW.rules_version, NEW.caused_by)
        IS DISTINCT FROM
        (OLD.perception_id, OLD.incident_id, OLD.case_id, OLD.target_citizen_id, OLD.observer_citizen_id,
         OLD.observer_is_police, OLD.perceived_at_virtual, OLD.window_ends_at_virtual, OLD.opened_at_virtual,
         OLD.rules_version, OLD.caused_by) THEN
    RAISE EXCEPTION 'flagrante_records: só a transição open → used é permitida' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER flagrante_records_transition BEFORE UPDATE ON flagrante_records
  FOR EACH ROW EXECUTE FUNCTION lw_flagrante_transition();
CREATE TRIGGER flagrante_records_no_delete BEFORE DELETE ON flagrante_records
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 2. Lugares: distância máxima de onde o jogador vê um ponto de atividade (§6.4)
-- ---------------------------------------------------------------------------
ALTER TABLE places ADD COLUMN max_sight_m real CHECK (max_sight_m IS NULL OR (max_sight_m > 0 AND max_sight_m < 424));

-- ---------------------------------------------------------------------------
-- 3. Tipos de tarefa policiais (§4.1, §10): os de deslocamento gravam is_movement = true.
--    Lista INTEIRA (0010 + ADR 0009). POLICE_RESTRAIN, TARGET_SUBMIT e CUSTODY_PRESENCE não são
--    deslocamento. tasks.type continua sem CHECK de lista.
-- ---------------------------------------------------------------------------
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_movement_types;
ALTER TABLE tasks ADD CONSTRAINT tasks_movement_types
  CHECK (type NOT IN ('PICKUP_PLAYER', 'DRIVE_TO', 'POLICE_SEARCH', 'POLICE_APPROACH', 'POLICE_PURSUE', 'POLICE_ESCORT',
                      'TARGET_EVADE', 'PRISONER_ESCORTED') OR is_movement);

-- ---------------------------------------------------------------------------
-- 4. Operação policial (§4.1): uma por base legal em cumprimento; uma viva por alvo.
-- ---------------------------------------------------------------------------
CREATE TABLE police_operations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key    text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  target_citizen_id  uuid NOT NULL REFERENCES citizens (id),
  basis_kind         text NOT NULL CHECK (basis_kind IN ('warrant', 'flagrante', 'custody_order')),
  basis_id           uuid NOT NULL,
  case_id            uuid REFERENCES legal_cases (id),
  lead_citizen_id    uuid REFERENCES citizens (id),
  station_place_id   uuid REFERENCES places (id),
  state              text NOT NULL DEFAULT 'searching'
                       CHECK (state IN ('planning', 'searching', 'engaging', 'transporting', 'paused', 'closed')),
  mode               text NOT NULL DEFAULT 'abstract' CHECK (mode IN ('abstract', 'physical')),
  region             text,
  outcome            text CHECK (outcome IN ('arrested', 'escaped', 'target_dead', 'aborted')),
  opened_at_virtual  timestamptz NOT NULL,
  state_at_virtual   timestamptz NOT NULL,
  closed_at_virtual  timestamptz,
  rules_version      smallint NOT NULL REFERENCES justice_rules (version),
  caused_by          text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'closed') = (closed_at_virtual IS NOT NULL)),
  CHECK (state <> 'closed' OR outcome IS NOT NULL),
  CHECK (state <> 'transporting' OR outcome = 'arrested')
);
CREATE UNIQUE INDEX police_operations_one_live_per_target ON police_operations (target_citizen_id) WHERE state <> 'closed';
CREATE INDEX police_operations_basis_idx ON police_operations (basis_kind, basis_id);
CREATE TRIGGER police_operations_updated_at BEFORE UPDATE ON police_operations
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

-- O desfecho é gravado uma vez (§5.2); a operação fechada não reabre; alvo e base nunca mudam.
CREATE FUNCTION lw_police_operation_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.outcome IS NOT NULL AND NEW.outcome IS DISTINCT FROM OLD.outcome THEN
    RAISE EXCEPTION 'police_operations: desfecho já gravado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'closed' THEN
    RAISE EXCEPTION 'police_operations: operação fechada não muda' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.target_citizen_id, NEW.basis_kind, NEW.basis_id, NEW.opened_at_virtual, NEW.idempotency_key)
     IS DISTINCT FROM (OLD.target_citizen_id, OLD.basis_kind, OLD.basis_id, OLD.opened_at_virtual, OLD.idempotency_key) THEN
    RAISE EXCEPTION 'police_operations: alvo e base são imutáveis' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER police_operations_guard BEFORE UPDATE ON police_operations
  FOR EACH ROW EXECUTE FUNCTION lw_police_operation_guard();
CREATE TRIGGER police_operations_no_delete BEFORE DELETE ON police_operations
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();

CREATE TABLE police_operation_members (
  operation_id      uuid NOT NULL REFERENCES police_operations (id),
  citizen_id        uuid NOT NULL REFERENCES citizens (id),
  role              text NOT NULL CHECK (role IN ('lead', 'unit')),
  task_id           uuid REFERENCES tasks (id),
  joined_at_virtual timestamptz NOT NULL,
  left_at_virtual   timestamptz,
  caused_by         text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, citizen_id),
  CHECK (left_at_virtual IS NULL OR left_at_virtual >= joined_at_virtual)
);
CREATE INDEX police_operation_members_citizen_idx ON police_operation_members (citizen_id) WHERE left_at_virtual IS NULL;

-- ---------------------------------------------------------------------------
-- 5. Conhecimento da operação (§4.5): cada avistamento com fonte. Só acréscimo. O plano de busca
--    lê só isto (nunca citizen_positions/citizen_position_log nem tarefas do alvo).
-- ---------------------------------------------------------------------------
CREATE TABLE target_sightings (
  id                bigserial PRIMARY KEY,
  idempotency_key   text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  operation_id      uuid NOT NULL REFERENCES police_operations (id),
  source            text NOT NULL CHECK (source IN ('perception', 'informant', 'camera', 'registry_home', 'registry_work', 'police', 'bridge')),
  perception_id     uuid REFERENCES perceptions (id),
  x                 double precision NOT NULL CHECK (abs(x) < 10000),
  y                 double precision NOT NULL CHECK (abs(y) < 10000),
  z                 double precision NOT NULL CHECK (abs(z) < 3000),
  seen_at_virtual   timestamptz NOT NULL,
  confidence        smallint NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  caused_by         text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'perception') = (perception_id IS NOT NULL) OR source IN ('informant', 'camera'))
);
CREATE INDEX target_sightings_operation_idx ON target_sightings (operation_id, seen_at_virtual);
CREATE TRIGGER target_sightings_no_update_delete BEFORE UPDATE OR DELETE ON target_sightings
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();
CREATE TRIGGER target_sightings_no_truncate BEFORE TRUNCATE ON target_sightings
  FOR EACH STATEMENT EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 6. Tentativa de captura (§5.1): semente, instante de resolução e entradas fixados na criação;
--    o resultado é gravado uma vez.
-- ---------------------------------------------------------------------------
CREATE TABLE capture_attempts (
  id                           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id                 uuid NOT NULL REFERENCES police_operations (id),
  attempt_no                   smallint NOT NULL CHECK (attempt_no >= 1),
  mode                         text NOT NULL CHECK (mode IN ('abstract', 'physical')),
  seed                         text NOT NULL CHECK (length(seed) BETWEEN 8 AND 200),
  created_at_virtual           timestamptz NOT NULL,
  resolve_at_virtual           timestamptz NOT NULL,
  inputs                       jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
  status                       text NOT NULL DEFAULT 'pending'
                                 CHECK (status IN ('pending', 'suspended', 'leaving', 'resolved', 'superseded', 'cancelled')),
  effective_resolve_at_virtual timestamptz,
  outcome                      text CHECK (outcome IN ('arrested', 'escaped', 'target_lost', 'target_dead')),
  truth                        jsonb CHECK (truth IS NULL OR jsonb_typeof(truth) = 'object'),
  rules_version                smallint NOT NULL REFERENCES justice_rules (version),
  caused_by                    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  resolved_by                  text CHECK (resolved_by IS NULL OR lw_caused_by_ok(resolved_by)),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (operation_id, attempt_no),
  CHECK (resolve_at_virtual > created_at_virtual),
  CHECK ((status = 'resolved') = (outcome IS NOT NULL)),
  CHECK (status <> 'resolved' OR (truth IS NOT NULL AND effective_resolve_at_virtual IS NOT NULL AND resolved_by IS NOT NULL)),
  CHECK (status NOT IN ('superseded', 'cancelled') OR resolved_by IS NOT NULL),
  CHECK (effective_resolve_at_virtual IS NULL OR effective_resolve_at_virtual >= resolve_at_virtual)
);
-- No máximo uma tentativa viva por operação.
CREATE UNIQUE INDEX capture_attempts_one_live_per_operation ON capture_attempts (operation_id)
  WHERE status IN ('pending', 'suspended', 'leaving');
CREATE INDEX capture_attempts_due_idx ON capture_attempts (resolve_at_virtual) WHERE status IN ('pending', 'suspended');
CREATE TRIGGER capture_attempts_updated_at BEFORE UPDATE ON capture_attempts
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE FUNCTION lw_capture_attempt_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('resolved', 'superseded', 'cancelled') THEN
    RAISE EXCEPTION 'capture_attempts: tentativa encerrada não muda' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.operation_id, NEW.attempt_no, NEW.mode, NEW.seed, NEW.created_at_virtual, NEW.resolve_at_virtual, NEW.inputs,
      NEW.rules_version, NEW.caused_by)
     IS DISTINCT FROM
     (OLD.operation_id, OLD.attempt_no, OLD.mode, OLD.seed, OLD.created_at_virtual, OLD.resolve_at_virtual, OLD.inputs,
      OLD.rules_version, OLD.caused_by) THEN
    RAISE EXCEPTION 'capture_attempts: semente, instante e entradas são fixados na criação' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capture_attempts_guard BEFORE UPDATE ON capture_attempts
  FOR EACH ROW EXECUTE FUNCTION lw_capture_attempt_guard();
CREATE TRIGGER capture_attempts_no_delete BEFORE DELETE ON capture_attempts
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 7. Vagas dos lugares de custódia (§6.1). Todo ponto de atividade aponta para o `staging`
--    (ponto de entrada escondido) do mesmo lugar.
-- ---------------------------------------------------------------------------
CREATE TABLE custody_slots (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  place_id        uuid NOT NULL REFERENCES places (id),
  code            text NOT NULL CHECK (code ~ '^[a-z0-9_.:-]+$'),
  kind            text NOT NULL CHECK (kind IN ('cell', 'yard', 'canteen', 'workshop', 'visit_room', 'booking_desk', 'staging')),
  label           text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 40),
  x               double precision NOT NULL CHECK (abs(x) < 10000),
  y               double precision NOT NULL CHECK (abs(y) < 10000),
  z               double precision NOT NULL CHECK (abs(z) < 3000),
  heading         double precision NOT NULL DEFAULT 0 CHECK (heading >= 0 AND heading < 360),
  capacity        smallint NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 200),
  staging_slot_id uuid REFERENCES custody_slots (id),
  source          text NOT NULL CHECK (length(btrim(source)) > 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (place_id, code),
  UNIQUE (place_id, label),
  CHECK ((kind = 'staging') = (staging_slot_id IS NULL)),
  CHECK (kind <> 'cell' OR capacity BETWEEN 1 AND 2)
);
CREATE INDEX custody_slots_place_kind_idx ON custody_slots (place_id, kind, label);
CREATE TRIGGER custody_slots_updated_at BEFORE UPDATE ON custody_slots
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE FUNCTION lw_custody_slot_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM places p WHERE p.id = NEW.place_id AND p.kind IN ('police_station', 'prison')) THEN
    RAISE EXCEPTION 'custody_slots: o lugar precisa ser police_station ou prison' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.staging_slot_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM custody_slots s WHERE s.id = NEW.staging_slot_id AND s.place_id = NEW.place_id AND s.kind = 'staging') THEN
    RAISE EXCEPTION 'custody_slots: staging_slot_id precisa ser um staging do mesmo lugar' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_slots_check BEFORE INSERT OR UPDATE ON custody_slots
  FOR EACH ROW EXECUTE FUNCTION lw_custody_slot_check();

-- ---------------------------------------------------------------------------
-- 8. Custódia (§6.2): estado persistente do cidadão. citizens.status continua 'alive' e a região
--    de residência não muda (sem evento demográfico). Muda só por função de serviço, com evento.
-- ---------------------------------------------------------------------------
CREATE TABLE custody (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  citizen_id          uuid NOT NULL REFERENCES citizens (id),
  legal_case_id       uuid REFERENCES legal_cases (id),
  basis_kind          text NOT NULL CHECK (basis_kind IN ('warrant', 'flagrante', 'custody_order')),
  basis_id            uuid NOT NULL,
  operation_id        uuid NOT NULL REFERENCES police_operations (id),
  status              text NOT NULL CHECK (status IN ('booking', 'remand', 'serving', 'released', 'escaped', 'died')),
  facility_place_id   uuid NOT NULL REFERENCES places (id),
  cell_slot_id        uuid REFERENCES custody_slots (id),
  since_virtual       timestamptz NOT NULL,
  status_at_virtual   timestamptz NOT NULL,
  sentence_days       integer CHECK (sentence_days IS NULL OR sentence_days BETWEEN 0 AND 36500),
  sentence_end_virtual timestamptz,
  decision_inputs     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(decision_inputs) = 'object'),
  rules_version       smallint NOT NULL REFERENCES justice_rules (version),
  released_at_virtual timestamptz,
  release_reason      text CHECK (release_reason IN ('sentence_served', 'acquitted', 'released_pending_trial')),
  caused_by           text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  updated_by          text NOT NULL CHECK (lw_caused_by_ok(updated_by)),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'released') = (released_at_virtual IS NOT NULL AND release_reason IS NOT NULL)),
  CHECK (status <> 'serving' OR (sentence_days IS NOT NULL AND sentence_end_virtual IS NOT NULL)),
  CHECK (status NOT IN ('remand', 'serving') OR cell_slot_id IS NOT NULL),
  CHECK (status_at_virtual >= since_virtual)
);
-- Uma custódia ativa por cidadão: 'escaped' conta (a custódia continua devida).
CREATE UNIQUE INDEX custody_one_active_per_citizen ON custody (citizen_id) WHERE status IN ('booking', 'remand', 'serving', 'escaped');
-- A cela é única entre as custódias ativas (MVP: um preso por cela; cela dupla fica no BACKLOG).
CREATE UNIQUE INDEX custody_one_active_per_cell ON custody (cell_slot_id)
  WHERE cell_slot_id IS NOT NULL AND status IN ('booking', 'remand', 'serving');
CREATE INDEX custody_status_idx ON custody (status, status_at_virtual);
CREATE TRIGGER custody_updated_at BEFORE UPDATE ON custody
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE FUNCTION lw_custody_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('released', 'died') THEN
    RAISE EXCEPTION 'custody: custódia encerrada não muda' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.citizen_id, NEW.basis_kind, NEW.basis_id, NEW.operation_id, NEW.since_virtual, NEW.caused_by)
     IS DISTINCT FROM (OLD.citizen_id, OLD.basis_kind, OLD.basis_id, OLD.operation_id, OLD.since_virtual, OLD.caused_by) THEN
    RAISE EXCEPTION 'custody: quem, base e início são imutáveis' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_guard BEFORE UPDATE ON custody
  FOR EACH ROW EXECUTE FUNCTION lw_custody_guard();
CREATE TRIGGER custody_no_delete BEFORE DELETE ON custody
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 9. Desfecho único da prisão (§5.2, §6.3): PK arrest:<operation_id>. Só acréscimo; o único
--    campo que muda é custody_id, de NULL para a custódia aberta na chegada, uma vez.
-- ---------------------------------------------------------------------------
CREATE TABLE custody_arrests (
  arrest_key          text PRIMARY KEY CHECK (arrest_key ~ '^arrest:[0-9a-f-]{36}$'),
  operation_id        uuid NOT NULL UNIQUE REFERENCES police_operations (id),
  attempt_id          uuid NOT NULL REFERENCES capture_attempts (id),
  citizen_id          uuid NOT NULL REFERENCES citizens (id),
  mode                text NOT NULL CHECK (mode IN ('abstract', 'physical')),
  station_place_id    uuid NOT NULL REFERENCES places (id),
  arrested_at_virtual timestamptz NOT NULL,
  arrival_at_virtual  timestamptz NOT NULL,
  custody_id          uuid REFERENCES custody (id),
  caused_by           text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (arrest_key = 'arrest:' || operation_id::text),
  CHECK (arrival_at_virtual > arrested_at_virtual)
);
CREATE INDEX custody_arrests_pending_arrival_idx ON custody_arrests (arrival_at_virtual) WHERE custody_id IS NULL;
-- "Está sendo conduzido?" (rotina, snapshot, mensagem recebida, rebaixamento): por cidadão.
CREATE INDEX custody_arrests_in_transit_citizen_idx ON custody_arrests (citizen_id) WHERE custody_id IS NULL;

CREATE FUNCTION lw_custody_arrest_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.custody_id IS NOT NULL OR NEW.custody_id IS NULL
     OR (NEW.arrest_key, NEW.operation_id, NEW.attempt_id, NEW.citizen_id, NEW.mode, NEW.station_place_id,
         NEW.arrested_at_virtual, NEW.arrival_at_virtual, NEW.caused_by)
        IS DISTINCT FROM
        (OLD.arrest_key, OLD.operation_id, OLD.attempt_id, OLD.citizen_id, OLD.mode, OLD.station_place_id,
         OLD.arrested_at_virtual, OLD.arrival_at_virtual, OLD.caused_by) THEN
    RAISE EXCEPTION 'custody_arrests: só acréscimo (custody_id é preenchido uma vez)' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER custody_arrests_guard BEFORE UPDATE ON custody_arrests
  FOR EACH ROW EXECUTE FUNCTION lw_custody_arrest_guard();
CREATE TRIGGER custody_arrests_no_delete BEFORE DELETE ON custody_arrests
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();
CREATE TRIGGER custody_arrests_no_truncate BEFORE TRUNCATE ON custody_arrests
  FOR EACH STATEMENT EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 10. Visita (§6.5): só o esquema nesta etapa (o fluxo é da etapa 4).
-- ---------------------------------------------------------------------------
CREATE TABLE prison_visits (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key       text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  custody_id            uuid NOT NULL REFERENCES custody (id),
  visitor_citizen_id    uuid NOT NULL REFERENCES citizens (id),
  requested_for_virtual timestamptz NOT NULL,
  status                text NOT NULL DEFAULT 'requested'
                          CHECK (status IN ('requested', 'approved', 'denied', 'done', 'cancelled', 'no_show')),
  deny_reason           text CHECK (deny_reason IS NULL OR deny_reason ~ '^[a-z][a-z0-9_.]*$'),
  caused_by             text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'denied') = (deny_reason IS NOT NULL))
);
CREATE INDEX prison_visits_custody_idx ON prison_visits (custody_id, requested_for_virtual);
CREATE TRIGGER prison_visits_updated_at BEFORE UPDATE ON prison_visits
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

-- ---------------------------------------------------------------------------
-- 11. Fila dos jobs da justiça. Os ticks só enfileiram (dedupe_key); o worker roda um job por
--     transação, na ordem global de travas (operação → tentativa → custódia → cidadãos).
-- ---------------------------------------------------------------------------
CREATE TABLE justice_jobs (
  id           bigserial PRIMARY KEY,
  dedupe_key   text NOT NULL UNIQUE CHECK (length(dedupe_key) BETWEEN 3 AND 300),
  kind         text NOT NULL CHECK (kind IN ('capture_resolve', 'custody_arrive', 'custody_settle', 'custody_review',
                                             'custody_release', 'custody_escape', 'warrant_expire')),
  ref_id       uuid NOT NULL,
  virtual_time timestamptz NOT NULL,
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dead')),
  attempts     smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  not_before   timestamptz NOT NULL DEFAULT now(),
  last_error   text CHECK (last_error IS NULL OR length(last_error) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  CHECK ((status = 'pending') = (finished_at IS NULL))
);
CREATE INDEX justice_jobs_pending_idx ON justice_jobs (not_before, id) WHERE status = 'pending';
CREATE INDEX justice_jobs_ref_idx ON justice_jobs (kind, ref_id);
