-- 0005 — Causa de posição por mudança e veículo que acompanha o fim do trajeto (F1-10).
--
-- Acompanhamento da revisão do PR #7:
--   1. A causa em 'lw.position_cause' passa a valer para UMA mudança mesmo quando foi
--      definida no nível da sessão (set_config(..., false)). Antes o trigger limpava só o
--      valor local da transação, e um valor de sessão sobrevivia ao COMMIT e podia ser
--      herdado por outra transação da mesma conexão do pool.
--   2. Cidadão que não está vivo não pode estar em deslocamento: morrer (ou sumir) em
--      trânsito exige gravar, no mesmo UPDATE, onde ele ficou.
--   3. Quando o motorista sai de um in_transit com veículo por qualquer caminho (chegada,
--      interrupção, correção administrativa, morte), o veículo que viajava com ele fica
--      onde ele ficou. Antes isso só acontecia via moveCitizen; um UPDATE por outro
--      caminho deixava o carro preso em in_transit para sempre.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- 1. Consome a causa no nível da sessão (o valor vazio também sobrescreve um SET LOCAL).
CREATE OR REPLACE FUNCTION lw_position_take_cause() RETURNS trigger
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
  -- is_local = false: limpa também um valor definido para a sessão inteira.
  PERFORM set_config('lw.position_cause', '', false);
  NEW.position_caused_by := cause;
  NEW.position_updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- 2. Morto/desaparecido/emigrado não fica "viajando".
ALTER TABLE citizens ADD CONSTRAINT citizens_not_in_transit_unless_alive CHECK (
  status = 'alive' OR logical_position ->> 'kind' IS DISTINCT FROM 'in_transit'
);

-- 3. O veículo que viajava com o cidadão fica onde o cidadão ficou.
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
    PERFORM set_config('lw.position_cause', NEW.position_caused_by, true);
    UPDATE vehicles SET logical_position = NEW.logical_position WHERE id = vehicle;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER citizens_vehicle_follow AFTER UPDATE OF logical_position ON citizens
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_vehicle_follow();
