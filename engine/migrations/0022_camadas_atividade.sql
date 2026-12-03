-- 0022 — Camadas de atividade A/B/C e jobs por relevância (F3-07, ADR 0007).
--
-- citizen_activity: camada persistida por NPC INDIVIDUALIZADO (population_tier = 'individual',
-- 0017). Jogador nunca tem linha; NPC rebaixado para coorte perde a linha (e os jobs pendentes
-- dele viram 'skipped'); re-promovido ganha linha nova em A. Tudo por trigger em citizens
-- (INSERT e UPDATE OF population_tier), para valer para seed, gerador, promoção e admin sem
-- depender de quem escreve lembrar.
--
-- activity_jobs: fila dos jobs que os ticks só ENFILEIRAM (ADR 0007 §4.1) e o worker executa
-- fora da transação do tick, com lease por job (§4.3).
--
-- agent_decisions.channel: 'turn' (mensagem), 'voice' (ADR 0005) ou 'plan' (camada B).
--
-- Depende de 0001, 0010 (agent_decisions), 0017 (population_tier). Só cria objetos novos e
-- uma coluna com padrão: dá o mesmo resultado em qualquer ordem relativa às outras.

-- Causa no formato do projeto: '<tipo>:<id>', tipo em minúsculas (ADR 0007 §3.1).
CREATE FUNCTION lw_activity_cause_ok(c text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT c ~ '^[a-z][a-z0-9_]*:\S' $$;

CREATE TABLE citizen_activity (
  citizen_id      uuid PRIMARY KEY REFERENCES citizens (id),
  layer           text NOT NULL CHECK (layer IN ('A', 'B', 'C')),
  relevance       numeric(6, 2) NOT NULL DEFAULT 0 CHECK (relevance >= 0),
  layer_caused_by text NOT NULL CHECK (lw_activity_cause_ok(layer_caused_by)),
  layer_since     timestamptz NOT NULL,
  signal_at       timestamptz,
  relevance_at    timestamptz,
  next_a_at       timestamptz,
  next_b_at       timestamptz,
  pinned_layer    text CHECK (pinned_layer IN ('A', 'B', 'C')),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX citizen_activity_layer_idx ON citizen_activity (layer);
CREATE INDEX citizen_activity_next_a_idx ON citizen_activity (next_a_at) WHERE next_a_at IS NOT NULL;
CREATE INDEX citizen_activity_next_b_idx ON citizen_activity (next_b_at) WHERE next_b_at IS NOT NULL;

-- Só NPC individualizado tem camada (CHECK não enxerga outra tabela).
CREATE FUNCTION lw_citizen_activity_npc_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM citizens c
     WHERE c.id = NEW.citizen_id AND c.kind = 'npc' AND c.population_tier = 'individual'
  ) THEN
    RAISE EXCEPTION 'citizen_activity: % não é NPC individualizado', NEW.citizen_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER citizen_activity_npc_only BEFORE INSERT OR UPDATE OF citizen_id ON citizen_activity
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_activity_npc_only();

CREATE TABLE citizen_activity_log (
  id           bigserial PRIMARY KEY,
  citizen_id   uuid NOT NULL REFERENCES citizens (id),
  from_layer   text CHECK (from_layer IS NULL OR from_layer IN ('A', 'B', 'C')),
  to_layer     text NOT NULL CHECK (to_layer IN ('A', 'B', 'C', 'none')),
  relevance    numeric(6, 2) NOT NULL,
  caused_by    text NOT NULL CHECK (lw_activity_cause_ok(caused_by)),
  virtual_time timestamptz NOT NULL,
  changed_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX citizen_activity_log_citizen_idx ON citizen_activity_log (citizen_id, changed_at);

CREATE TABLE activity_jobs (
  id           bigserial PRIMARY KEY,
  dedupe_key   text NOT NULL UNIQUE,
  citizen_id   uuid NOT NULL REFERENCES citizens (id),
  kind         text NOT NULL CHECK (kind IN ('layer_a', 'layer_b_plan', 'layer_c_step', 'relevance')),
  virtual_time timestamptz NOT NULL,
  caused_by    text NOT NULL CHECK (lw_activity_cause_ok(caused_by)),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'skipped', 'dead')),
  attempts     smallint NOT NULL DEFAULT 0,
  not_before   timestamptz NOT NULL DEFAULT now(),
  locked_by    text,
  locked_until timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  CHECK ((status = 'running') = (locked_by IS NOT NULL AND locked_until IS NOT NULL))
);

CREATE INDEX activity_jobs_pending_idx ON activity_jobs (kind, virtual_time) WHERE status = 'pending';
-- Coalescência: no máximo UM pendente por (cidadão, tipo); 'running' fica fora de propósito.
CREATE UNIQUE INDEX activity_jobs_one_pending_per_kind ON activity_jobs (citizen_id, kind) WHERE status = 'pending';
CREATE INDEX activity_jobs_running_idx ON activity_jobs (locked_until) WHERE status = 'running';
CREATE INDEX activity_jobs_finished_idx ON activity_jobs (finished_at) WHERE status IN ('done', 'skipped');
CREATE INDEX activity_jobs_citizen_idx ON activity_jobs (citizen_id, kind, status);

-- ---------------------------------------------------------------------------
-- Nascimento e morte das linhas (ADR 0007 §3.5), por trigger em citizens.
-- ---------------------------------------------------------------------------

CREATE FUNCTION lw_activity_now() RETURNS timestamptz
LANGUAGE sql STABLE AS $$ SELECT coalesce((SELECT virtual_time FROM world_clock WHERE id), now()) $$;

CREATE FUNCTION lw_activity_add(cid uuid, cause text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE vt timestamptz := lw_activity_now();
BEGIN
  INSERT INTO citizen_activity (citizen_id, layer, layer_caused_by, layer_since, next_a_at)
  VALUES (cid, 'A', cause, vt, vt)
  ON CONFLICT (citizen_id) DO NOTHING;
  IF FOUND THEN
    INSERT INTO citizen_activity_log (citizen_id, from_layer, to_layer, relevance, caused_by, virtual_time)
    VALUES (cid, NULL, 'A', 0, cause, vt);
  END IF;
END $$;

CREATE FUNCTION lw_activity_remove(cid uuid, cause text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  vt  timestamptz := lw_activity_now();
  old citizen_activity%ROWTYPE;
BEGIN
  DELETE FROM citizen_activity WHERE citizen_id = cid RETURNING * INTO old;
  IF old.citizen_id IS NULL THEN RETURN; END IF;
  UPDATE activity_jobs SET status = 'skipped', finished_at = now(), last_error = 'rebaixado para coorte'
   WHERE citizen_id = cid AND status = 'pending';
  INSERT INTO citizen_activity_log (citizen_id, from_layer, to_layer, relevance, caused_by, virtual_time)
  VALUES (cid, old.layer, 'none', old.relevance, cause, vt);
END $$;

-- Causa da troca de camada pela população: o evento demográfico ativo desta transação (0017),
-- senão o próprio cidadão.
CREATE FUNCTION lw_activity_population_cause(cid uuid) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE ev text := nullif(current_setting('lw.demographic_event', true), '');
BEGIN
  RETURN CASE WHEN ev IS NOT NULL THEN 'demographic:' || ev ELSE 'citizen:' || cid END;
END $$;

CREATE FUNCTION lw_citizens_activity_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind <> 'npc' THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.population_tier = 'individual' THEN
      PERFORM lw_activity_add(NEW.id, lw_activity_population_cause(NEW.id));
    END IF;
  ELSIF NEW.population_tier IS DISTINCT FROM OLD.population_tier THEN
    IF NEW.population_tier = 'individual' THEN
      PERFORM lw_activity_add(NEW.id, lw_activity_population_cause(NEW.id));        -- (re)promoção
    ELSE
      PERFORM lw_activity_remove(NEW.id, lw_activity_population_cause(NEW.id));     -- rebaixamento
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER citizens_activity_sync AFTER INSERT OR UPDATE OF population_tier ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizens_activity_sync();

-- ---------------------------------------------------------------------------
-- Volta à rotina depois de algo que não é a rotina (revisão do #46). A rotina (layer_a) só roda
-- quando next_a_at vence; sem isto, um NPC deixado fora do lugar da agenda por uma tarefa, pela
-- ponte ou pelo admin ficaria parado até a próxima borda da agenda. No main, a rotina olhava
-- todo NPC a cada tick médio.
-- ---------------------------------------------------------------------------

-- Posição mudou por causa que não é job das camadas ⇒ a rotina confere já.
CREATE FUNCTION lw_activity_position_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE vt timestamptz := lw_activity_now();
BEGIN
  UPDATE citizen_activity SET next_a_at = LEAST(coalesce(next_a_at, vt), vt), updated_at = now()
   WHERE citizen_id = NEW.id AND (next_a_at IS NULL OR next_a_at > vt);
  RETURN NULL;
END $$;

CREATE TRIGGER citizens_activity_position_changed AFTER UPDATE OF logical_position ON citizens
  FOR EACH ROW
  WHEN (NEW.kind = 'npc' AND NEW.logical_position IS DISTINCT FROM OLD.logical_position
        AND coalesce(NEW.position_caused_by, '') NOT LIKE 'job:%')
  EXECUTE FUNCTION lw_activity_position_changed();

-- Tarefa de deslocamento terminou ⇒ a rotina do responsável confere já.
CREATE FUNCTION lw_activity_movement_task_ended() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE vt timestamptz := lw_activity_now();
BEGIN
  UPDATE citizen_activity SET next_a_at = LEAST(coalesce(next_a_at, vt), vt), updated_at = now()
   WHERE citizen_id = NEW.assignee_citizen_id AND (next_a_at IS NULL OR next_a_at > vt);
  RETURN NULL;
END $$;

CREATE TRIGGER tasks_activity_movement_ended AFTER UPDATE OF status ON tasks
  FOR EACH ROW
  WHEN (NEW.is_movement AND NEW.status IN ('completed', 'failed', 'cancelled') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION lw_activity_movement_task_ended();

-- Leitura dos sinais de relevância (readSignals): conversa recente por número de NPC e última
-- posição dos jogadores na janela, sem varrer world_events.
CREATE INDEX IF NOT EXISTS world_events_phone_to_number_idx ON world_events ((payload ->> 'to_number'), virtual_time)
  WHERE type IN ('phone.message.inbound', 'phone.call.inbound');
CREATE INDEX IF NOT EXISTS world_events_player_position_idx ON world_events (virtual_time)
  WHERE type = 'player.position';

-- Backfill: NPCs individualizados já existentes começam em A, com a primeira passada devida já.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT id FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' ORDER BY id LOOP
    PERFORM lw_activity_add(c.id, 'migration:0022_camadas_atividade');
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- agent_decisions.channel (ADR 0005/0007): o plano da camada B grava 'plan'.
-- ---------------------------------------------------------------------------

-- Condicional: o teste da 0010 aplica as migrações sem ela e depois ela (banco usado). Fora
-- desse caso a 0010 sempre vem antes (dependência registrada em docs/MIGRATIONS.md).
DO $$
BEGIN
  IF to_regclass('public.agent_decisions') IS NOT NULL THEN
    ALTER TABLE agent_decisions ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'turn';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_decisions_channel_values') THEN
      ALTER TABLE agent_decisions ADD CONSTRAINT agent_decisions_channel_values CHECK (channel IN ('turn', 'voice', 'plan'));
    END IF;
  END IF;
END $$;
