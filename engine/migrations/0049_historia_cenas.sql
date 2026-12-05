-- 0049 — Motor de cenas da história (prólogo "A Posse", roteiro v1 §4 e §10.3/§10.4; flag
-- LW_STORY_PROLOGUE_ENABLED, capacidade `story` da ponte).
--
-- story_runs é a máquina de estados de uma história por personagem: o passo atual, quantas vezes
-- já se entrou em passos (step_seq, que entra na chave dos comandos), o último checkpoint e um
-- rascunho do passo (tarefas que ele abriu, repetições). A história roda uma vez por personagem:
-- no máximo uma linha em curso por (história, cidadão), e attempt só cresce quando o admin manda
-- reiniciar (teste). O motor decide; a ponte só executa (story.scene).
-- story_transitions guarda cada passo (só acréscimo): de onde, para onde, por qual gatilho.
-- story_flags são as flags de continuidade por personagem (§5), só acréscimo: o valor vigente é a
-- linha mais nova da chave, e cada linha grava a causa (a decisão que a mudou, quando houver).
-- story_decisions são as decisões-chave (§10.3): exatamente três opções, com os efeitos declarados,
-- e a escolha, gravada uma vez.
--
-- O CHECK bridge_commands_known_type é recriado com `story.scene`: lista UNIDA do main (0043/0044)
-- + `story.scene`. Migração futura que recriar o CHECK precisa manter `story.scene`.
--
-- Depende de 0001 (citizens, bridge_commands), 0017 (lw_caused_by_ok) e 0043/0044 (lista do CHECK).
-- Fora o CHECK recriado no fim, só objetos novos.

CREATE TABLE story_runs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  story                text NOT NULL CHECK (story ~ '^[a-z][a-z0-9_]{0,31}$'),
  citizen_id           uuid NOT NULL REFERENCES citizens (id),
  attempt              integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  -- active: em curso; completed: terminou; skipped: pulada pelo admin; legacy: personagem que já
  -- existia quando a história entrou (não refaz).
  status               text NOT NULL CHECK (status IN ('active', 'completed', 'skipped', 'legacy')),
  step                 text NOT NULL CHECK (step ~ '^[a-z][a-z0-9_]{0,47}$'),
  step_seq             integer NOT NULL DEFAULT 0 CHECK (step_seq >= 0),
  step_entered_virtual timestamptz NOT NULL,
  step_entered_at      timestamptz NOT NULL DEFAULT now(),
  checkpoint           text NULL CHECK (checkpoint ~ '^[A-Z][A-Z0-9_]{0,15}$'),
  data                 jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  caused_by            text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz NULL,
  UNIQUE (story, citizen_id, attempt),
  CHECK ((status = 'active') = (finished_at IS NULL))
);
-- Uma em curso por (história, cidadão); o tick só lê as histórias em curso.
CREATE UNIQUE INDEX story_runs_one_active ON story_runs (story, citizen_id) WHERE status = 'active';

CREATE FUNCTION lw_story_run_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'story_runs não apaga (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.story <> OLD.story OR NEW.citizen_id <> OLD.citizen_id OR NEW.attempt <> OLD.attempt OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'story_runs: história e cidadão não mudam (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'active' THEN
    RAISE EXCEPTION 'story_runs: história encerrada não muda (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.step_seq < OLD.step_seq THEN
    RAISE EXCEPTION 'story_runs: step_seq só cresce (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER story_runs_guard BEFORE UPDATE OR DELETE ON story_runs
  FOR EACH ROW EXECUTE FUNCTION lw_story_run_guard();

CREATE FUNCTION lw_story_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% é só acréscimo (% bloqueado)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TABLE story_transitions (
  id            bigserial PRIMARY KEY,
  run_id        uuid NOT NULL REFERENCES story_runs (id),
  step_seq      integer NOT NULL CHECK (step_seq >= 0),
  from_step     text NULL,
  to_step       text NOT NULL,
  -- Gatilho: start, resume, arrived, task, elapsed, choice, skip, skip_all, talked_to, legacy...
  trigger       text NOT NULL CHECK (trigger ~ '^[a-z][a-z0-9_:.-]{0,63}$'),
  checkpoint    text NULL,
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_seq)
);
CREATE TRIGGER story_transitions_append_only BEFORE UPDATE OR DELETE ON story_transitions
  FOR EACH ROW EXECUTE FUNCTION lw_story_append_only();

CREATE TABLE story_decisions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id           uuid NOT NULL REFERENCES story_runs (id),
  -- Código da decisão no roteiro (ex.: p_b, p_c, k14).
  key              text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,31}$'),
  step             text NOT NULL,
  -- Exatamente três opções, cada uma com id, rótulo e os efeitos declarados (§10.3).
  options          jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) = 3),
  choice           text NULL CHECK (choice ~ '^[a-z][a-z0-9_]{0,31}$'),
  chosen_virtual   timestamptz NULL,
  choice_caused_by text NULL CHECK (choice_caused_by IS NULL OR lw_caused_by_ok(choice_caused_by)),
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, key),
  CHECK ((choice IS NULL) = (chosen_virtual IS NULL) AND (choice IS NULL) = (choice_caused_by IS NULL))
);

-- A escolha é gravada uma vez (de nula para uma opção da lista); nada mais muda.
CREATE FUNCTION lw_story_decision_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'story_decisions não apaga (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.choice IS NOT NULL OR NEW.choice IS NULL
     OR NEW.run_id <> OLD.run_id OR NEW.key <> OLD.key OR NEW.step <> OLD.step OR NEW.options <> OLD.options
     OR NEW.caused_by <> OLD.caused_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'story_decisions: só a escolha muda, uma vez (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.options) o WHERE o->>'id' = NEW.choice) THEN
    RAISE EXCEPTION 'story_decisions: escolha % fora das opções (%)', NEW.choice, OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER story_decisions_guard BEFORE UPDATE OR DELETE ON story_decisions
  FOR EACH ROW EXECUTE FUNCTION lw_story_decision_guard();

CREATE TABLE story_flags (
  id            bigserial PRIMARY KEY,
  citizen_id    uuid NOT NULL REFERENCES citizens (id),
  key           text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,47}$'),
  value         jsonb NOT NULL,
  decision_id   uuid NULL REFERENCES story_decisions (id),
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Valor vigente: a linha mais nova da chave.
CREATE INDEX story_flags_current_idx ON story_flags (citizen_id, key, id DESC);
CREATE TRIGGER story_flags_append_only BEFORE UPDATE OR DELETE ON story_flags
  FOR EACH ROW EXECUTE FUNCTION lw_story_append_only();

ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel', 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say', 'story.scene'));
