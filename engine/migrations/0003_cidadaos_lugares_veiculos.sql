-- 0003 — Modelo de cidadão: lugares nomeados, posição lógica com causa, agenda,
-- veículos do motor e formato dos números de NPC (F1-10, F2-01).
--
-- Formatos JSON (logical_position, schedule, traits) são validados por zod em
-- src/domain/citizens/schemas.ts; aqui o banco só garante o mínimo estrutural e os
-- invariantes que não podem depender do caminho de escrita.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- ---------------------------------------------------------------------------
-- Lugares nomeados (coordenadas reais do mapa do GTA V)
-- ---------------------------------------------------------------------------

CREATE TABLE places (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Chave natural estável (ex.: 'city_hall', 'home:carlos_ramos'); usada pelo seed.
  code       text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_.:-]+$'),
  name       text NOT NULL CHECK (length(btrim(name)) > 0),
  kind       text NOT NULL
               CHECK (kind IN ('residence', 'government', 'workplace', 'parking', 'commercial', 'landmark', 'other')),
  region     text,
  -- Coordenadas do mundo do GTA V (metros). O mapa jogável fica bem dentro de ±10 km.
  x          double precision NOT NULL CHECK (abs(x) < 10000),
  y          double precision NOT NULL CHECK (abs(y) < 10000),
  z          double precision NOT NULL CHECK (abs(z) < 3000),
  heading    double precision NOT NULL DEFAULT 0 CHECK (heading >= 0 AND heading < 360),
  -- De onde veio a coordenada (arquivo de config de recurso, medição in-game etc.).
  source     text NOT NULL CHECK (length(btrim(source)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER places_updated_at BEFORE UPDATE ON places
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

ALTER TABLE households ADD COLUMN place_id uuid REFERENCES places (id);

-- ---------------------------------------------------------------------------
-- Posição lógica: forma mínima no banco e causa obrigatória em toda mudança
-- ---------------------------------------------------------------------------
--
-- Formato completo em src/domain/citizens/schemas.ts (logicalPositionSchema). O banco
-- garante o mínimo estrutural, para que uma escrita "crua" não deixe uma linha ilegível:
--   at_place   → place_id (uuid)
--   in_transit → from/to (uuid ou {x,y,z}), departed_at_virtual/eta_virtual (texto), vehicle_id? (uuid)
--   coords     → x/y/z numéricos
-- '{}' significa "posição ainda não definida".

CREATE FUNCTION lw_is_uuid_text(v jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(v) = 'string'
     AND (v #>> '{}') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
$$;

CREATE FUNCTION lw_is_xyz(v jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(v) = 'object'
     AND jsonb_typeof(v -> 'x') = 'number'
     AND jsonb_typeof(v -> 'y') = 'number'
     AND jsonb_typeof(v -> 'z') = 'number'
$$;

CREATE FUNCTION lw_logical_position_valid(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p ->> 'kind'
    WHEN 'at_place' THEN coalesce(lw_is_uuid_text(p -> 'place_id'), false)
    WHEN 'in_transit' THEN coalesce(
          (lw_is_uuid_text(p -> 'from') OR lw_is_xyz(p -> 'from'))
      AND (lw_is_uuid_text(p -> 'to') OR lw_is_xyz(p -> 'to'))
      AND jsonb_typeof(p -> 'departed_at_virtual') = 'string'
      AND jsonb_typeof(p -> 'eta_virtual') = 'string'
      AND (NOT (p ? 'vehicle_id') OR lw_is_uuid_text(p -> 'vehicle_id')), false)
    WHEN 'coords' THEN coalesce(lw_is_xyz(p), false)
    ELSE false
  END
$$;

-- Toda mudança de logical_position (em citizens ou vehicles) precisa de uma causa
-- informada para AQUELA mudança: quem escreve faz, na mesma transação,
--   SELECT set_config('lw.position_cause', '<tipo>:<id>', true);
-- e o trigger copia a causa para position_caused_by, carimba position_updated_at e
-- limpa a variável (a próxima mudança precisa informar a sua). Sem causa → erro.
-- Sem mudança de posição, position_caused_by/position_updated_at não podem ser editados.
CREATE FUNCTION lw_position_take_cause() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cause text;
BEGIN
  IF NEW.logical_position IS NOT DISTINCT FROM OLD.logical_position THEN
    NEW.position_caused_by := OLD.position_caused_by;
    NEW.position_updated_at := OLD.position_updated_at;
    RETURN NEW;
  END IF;
  cause := nullif(btrim(coalesce(current_setting('lw.position_cause', true), '')), '');
  IF cause IS NULL THEN
    RAISE EXCEPTION '%: mudança de logical_position de % sem causa (set_config(''lw.position_cause'', ...) na transação)',
      TG_TABLE_NAME, OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('lw.position_cause', '', true);
  NEW.position_caused_by := cause;
  NEW.position_updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Cidadãos: agenda, causa da posição e formato do número de NPC
-- ---------------------------------------------------------------------------

-- Agenda semanal em hora virtual (formato em schemas.ts: weeklyScheduleSchema).
ALTER TABLE citizens
  ADD COLUMN schedule jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(schedule) = 'object');

-- Causa da última mudança de posição ('<tipo>:<id>', ex.: 'task:<uuid>', 'seed:carlos').
ALTER TABLE citizens ADD COLUMN position_caused_by text;

ALTER TABLE citizens ADD CONSTRAINT citizens_logical_position_shape CHECK (
  logical_position = '{}'::jsonb
  OR (
    lw_logical_position_valid(logical_position)
    AND position_caused_by IS NOT NULL
    AND length(btrim(position_caused_by)) > 0
    AND position_updated_at IS NOT NULL
  )
);

-- Números de NPC: 10 dígitos, prefixo 5550 (ex.: 5550100001). O qbx_core gera números
-- de jogador como math.random(100,999)..math.random(1000000,9999999): o 4º dígito
-- nunca é 0, então a faixa 5550XXXXXX não colide com números de jogador.
ALTER TABLE citizens ADD CONSTRAINT citizens_npc_phone_format CHECK (
  kind <> 'npc' OR phone_number IS NULL OR phone_number ~ '^5550[0-9]{6}$'
);

-- Histórico de posições: toda mudança de logical_position fica registrada com a causa.
CREATE TABLE citizen_position_log (
  id            bigserial PRIMARY KEY,
  citizen_id    uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  from_position jsonb,
  to_position   jsonb NOT NULL,
  caused_by     text NOT NULL CHECK (length(btrim(caused_by)) > 0),
  changed_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX citizen_position_log_citizen_idx ON citizen_position_log (citizen_id, id);

CREATE TRIGGER citizens_position_cause BEFORE UPDATE ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_position_take_cause();

CREATE FUNCTION lw_citizen_position_log() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.logical_position <> '{}'::jsonb THEN
      INSERT INTO citizen_position_log (citizen_id, from_position, to_position, caused_by)
      VALUES (NEW.id, NULL, NEW.logical_position, NEW.position_caused_by);
    END IF;
  ELSIF NEW.logical_position IS DISTINCT FROM OLD.logical_position THEN
    INSERT INTO citizen_position_log (citizen_id, from_position, to_position, caused_by)
    VALUES (NEW.id, OLD.logical_position, NEW.logical_position, NEW.position_caused_by);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER citizens_position_log AFTER INSERT OR UPDATE OF logical_position ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_position_log();

-- ---------------------------------------------------------------------------
-- Ocupações: autônomo e disponibilidade para contratação
-- ---------------------------------------------------------------------------

ALTER TABLE occupations
  ADD COLUMN employment_type text NOT NULL DEFAULT 'employee'
    CHECK (employment_type IN ('employee', 'self_employed')),
  -- Autônomo que aceita ser contratado (ex.: Carlos, motorista disponível).
  ADD COLUMN available_for_hire boolean NOT NULL DEFAULT false;

ALTER TABLE occupations ADD CONSTRAINT occupations_self_employed_no_employer CHECK (
  employment_type = 'employee' OR (employer_citizen_id IS NULL AND employer_business_id IS NULL)
);

-- ---------------------------------------------------------------------------
-- Veículos do motor (veículo próprio de NPC; não é o qbx_vehicles do jogador)
-- ---------------------------------------------------------------------------
-- A posição lógica do veículo acompanha a do cidadão que o dirige (moveCitizen):
-- parte junto, fica in_transit junto e para onde o trajeto termina.

CREATE TABLE vehicles (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_citizen_id    uuid REFERENCES citizens (id) ON DELETE SET NULL,
  -- Nome de spawn do modelo no GTA V (ex.: 'asea').
  model               text NOT NULL CHECK (model ~ '^[a-z0-9_]+$'),
  -- Placa do GTA: até 8 caracteres A-Z, 0-9 e espaço.
  plate               text NOT NULL UNIQUE CHECK (plate ~ '^[A-Z0-9 ]{1,8}$' AND btrim(plate) <> ''),
  color               text,
  state               text NOT NULL DEFAULT 'ok'
                        CHECK (state IN ('ok', 'damaged', 'destroyed', 'impounded', 'stolen')),
  logical_position    jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(logical_position) = 'object'),
  position_caused_by  text,
  position_updated_at timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vehicles_logical_position_shape CHECK (
    logical_position = '{}'::jsonb
    OR (
      lw_logical_position_valid(logical_position)
      AND position_caused_by IS NOT NULL
      AND length(btrim(position_caused_by)) > 0
      AND position_updated_at IS NOT NULL
    )
  )
);

CREATE TRIGGER vehicles_updated_at BEFORE UPDATE ON vehicles
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE TRIGGER vehicles_position_cause BEFORE UPDATE ON vehicles
  FOR EACH ROW EXECUTE FUNCTION lw_position_take_cause();

CREATE INDEX vehicles_owner_idx ON vehicles (owner_citizen_id) WHERE owner_citizen_id IS NOT NULL;

CREATE TABLE vehicle_position_log (
  id            bigserial PRIMARY KEY,
  vehicle_id    uuid NOT NULL REFERENCES vehicles (id) ON DELETE CASCADE,
  from_position jsonb,
  to_position   jsonb NOT NULL,
  caused_by     text NOT NULL CHECK (length(btrim(caused_by)) > 0),
  changed_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX vehicle_position_log_vehicle_idx ON vehicle_position_log (vehicle_id, id);

CREATE FUNCTION lw_vehicle_position_log() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.logical_position <> '{}'::jsonb THEN
      INSERT INTO vehicle_position_log (vehicle_id, from_position, to_position, caused_by)
      VALUES (NEW.id, NULL, NEW.logical_position, NEW.position_caused_by);
    END IF;
  ELSIF NEW.logical_position IS DISTINCT FROM OLD.logical_position THEN
    INSERT INTO vehicle_position_log (vehicle_id, from_position, to_position, caused_by)
    VALUES (NEW.id, OLD.logical_position, NEW.logical_position, NEW.position_caused_by);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER vehicles_position_log AFTER INSERT OR UPDATE OF logical_position ON vehicles
  FOR EACH ROW EXECUTE FUNCTION lw_vehicle_position_log();
