-- 0005 — Causas por transação (posição e status), veículo que acompanha o fim do trajeto
-- e morto que não viaja (F1-10, acompanhamento das revisões dos PRs #7 e #16).
--
--   1. Causas por transação. Quem muda logical_position (citizens/vehicles) ou status
--      (citizens) informa a causa daquela mudança com
--        SELECT lw_set_cause('position_cause', '<tipo>:<id>');
--        SELECT lw_set_cause('status_cause',   '<tipo>:<id>');
--      na MESMA transação. A causa guarda junto o id da transação em que foi definida;
--      o trigger recusa causa ausente ou definida em outra transação (uma causa de sessão
--      "pendurada" expira com a transação que a definiu) e a consome (vale uma mudança só).
--   2. Status do cidadão com causa: status_caused_by/status_changed_at e histórico em
--      citizen_status_log. UPDATE de status sem causa é recusado (morte, "ressurreição"...).
--   3. Veículo acompanha: quando o cidadão sai de um in_transit com veículo por qualquer
--      caminho (chegada, interrupção, correção, morte), o veículo que ainda estava naquele
--      trajeto fica onde o cidadão ficou, com a mesma causa.
--   4. Cidadão não vivo não fica em in_transit (CHECK), com passo de dados antes.
--
-- Ordem de travas: cidadão → veículo (serviço e trigger). Escritas fora do serviço que
-- tocam os dois precisam seguir a mesma ordem, ou podem dar deadlock (40P01).
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- ---------------------------------------------------------------------------
-- 1. Causa por transação
-- ---------------------------------------------------------------------------

CREATE FUNCTION lw_check_cause_name(name text) RETURNS void
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF name NOT IN ('position_cause', 'status_cause') THEN
    RAISE EXCEPTION 'lw_set_cause: causa desconhecida %', name USING ERRCODE = 'invalid_parameter_value';
  END IF;
END;
$$;

-- Define a causa da próxima mudança (desta transação).
CREATE FUNCTION lw_set_cause(name text, cause text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lw_check_cause_name(name);
  IF cause IS NULL OR cause !~ '^[a-z_]+:\S' THEN
    RAISE EXCEPTION 'lw_set_cause: causa inválida % (esperado ''<tipo>:<id>'')', cause USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('lw.' || name, cause, true);
  PERFORM set_config('lw.' || name || '_xact', pg_current_xact_id()::text, true);
END;
$$;

-- Consome a causa: devolve-a e limpa (também no nível da sessão). Erro se ausente ou se
-- foi definida em outra transação.
CREATE FUNCTION lw_take_cause(name text, what text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  cause text;
  xact  text;
BEGIN
  PERFORM lw_check_cause_name(name);
  cause := nullif(btrim(coalesce(current_setting('lw.' || name, true), '')), '');
  xact := nullif(coalesce(current_setting('lw.' || name || '_xact', true), ''), '');
  PERFORM set_config('lw.' || name, '', false);
  PERFORM set_config('lw.' || name || '_xact', '', false);
  IF cause IS NULL THEN
    RAISE EXCEPTION '%: mudança sem causa (SELECT lw_set_cause(''%'', ''<tipo>:<id>'') na transação)', what, name
      USING ERRCODE = 'check_violation';
  END IF;
  IF xact IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION '%: causa % não foi definida nesta transação (use lw_set_cause na mesma transação)', what, cause
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN cause;
END;
$$;

CREATE OR REPLACE FUNCTION lw_position_take_cause() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.logical_position IS NOT DISTINCT FROM OLD.logical_position THEN
    NEW.position_caused_by := OLD.position_caused_by;
    NEW.position_updated_at := OLD.position_updated_at;
    RETURN NEW;
  END IF;
  NEW.position_caused_by := lw_take_cause('position_cause', TG_TABLE_NAME || ' ' || OLD.id || ' logical_position');
  NEW.position_updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Status do cidadão com causa e histórico
-- ---------------------------------------------------------------------------

ALTER TABLE citizens
  ADD COLUMN status_caused_by  text,
  ADD COLUMN status_changed_at timestamptz;

CREATE TABLE citizen_status_log (
  id          bigserial PRIMARY KEY,
  citizen_id  uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  from_status text NOT NULL,
  to_status   text NOT NULL,
  caused_by   text NOT NULL CHECK (length(btrim(caused_by)) > 0),
  changed_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX citizen_status_log_citizen_idx ON citizen_status_log (citizen_id, id);

CREATE FUNCTION lw_citizen_status_take_cause() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    NEW.status_caused_by := OLD.status_caused_by;
    NEW.status_changed_at := OLD.status_changed_at;
    RETURN NEW;
  END IF;
  NEW.status_caused_by := lw_take_cause('status_cause', 'citizens ' || OLD.id || ' status');
  NEW.status_changed_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER citizens_status_cause BEFORE UPDATE ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_status_take_cause();

CREATE FUNCTION lw_citizen_status_log() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO citizen_status_log (citizen_id, from_status, to_status, caused_by)
    VALUES (NEW.id, OLD.status, NEW.status, NEW.status_caused_by);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER citizens_status_log AFTER UPDATE OF status ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_status_log();

-- ---------------------------------------------------------------------------
-- 3. O veículo que viajava com o cidadão fica onde o cidadão ficou
-- ---------------------------------------------------------------------------

CREATE FUNCTION lw_citizen_vehicle_follow() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  vehicle uuid;
BEGIN
  IF OLD.logical_position ->> 'kind' IS DISTINCT FROM 'in_transit'
     OR NOT (OLD.logical_position ? 'vehicle_id')
     OR NEW.logical_position IS NOT DISTINCT FROM OLD.logical_position THEN
    RETURN NULL;
  END IF;
  vehicle := (OLD.logical_position ->> 'vehicle_id')::uuid;
  -- Só move o veículo que ainda está exatamente neste trajeto (viajava com este cidadão).
  IF EXISTS (SELECT 1 FROM vehicles WHERE id = vehicle AND logical_position = OLD.logical_position) THEN
    PERFORM lw_set_cause('position_cause', NEW.position_caused_by);
    UPDATE vehicles SET logical_position = NEW.logical_position WHERE id = vehicle;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER citizens_vehicle_follow AFTER UPDATE OF logical_position ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_vehicle_follow();

-- ---------------------------------------------------------------------------
-- 4. Morto/desaparecido/emigrado não fica "viajando"
-- ---------------------------------------------------------------------------

-- Passo de dados: um banco de dev pode ter não vivo em in_transit (UPDATE cru de status
-- era possível antes desta migração). Não sabemos onde ele ficou no caminho, então a
-- posição vira "desconhecida" ('{}'), com causa 'migration:0005'; o veículo do trajeto
-- acompanha (trigger acima).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT id FROM citizens
     WHERE status <> 'alive' AND logical_position ->> 'kind' = 'in_transit'
     ORDER BY id
       FOR UPDATE
  LOOP
    PERFORM lw_set_cause('position_cause', 'migration:0005');
    UPDATE citizens SET logical_position = '{}'::jsonb WHERE id = r.id;
  END LOOP;
END;
$$;

ALTER TABLE citizens ADD CONSTRAINT citizens_not_in_transit_unless_alive CHECK (
  status = 'alive' OR logical_position ->> 'kind' IS DISTINCT FROM 'in_transit'
);
