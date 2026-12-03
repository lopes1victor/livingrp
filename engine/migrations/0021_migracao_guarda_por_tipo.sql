-- 0021 — Migração e imigração (F3-04): a guarda de contagem do cidadão confere o TIPO do evento.
--
-- Até aqui (0017 e 0019) a guarda `lw_citizens_population_guard` exigia um evento demográfico
-- desta transação para mudar status contado, região ou camada, mas aceitava qualquer tipo de
-- evento para morrer, emigrar ou mudar de região. Agora:
--   - contado (alive/missing) → 'dead'      só com evento death ou adjustment;
--   - contado (alive/missing) → 'emigrated' só com evento emigration ou adjustment;
--   - troca de `region` de npc              só com evento internal_migration, immigration ou adjustment;
--   - o resto igual à 0019 (volta de dead/emigrated só com immigration/adjustment; camada
--     aggregated só com demotion/adjustment; volta a individual só com promotion/adjustment).
--
-- Roda inteira na transação do runner. Só troca o corpo da função (o trigger da 0017 continua
-- apontando para ela). Depende da 0019 (mesma função): o runner aplica em ordem de número, e as
-- duas já estão no main quando esta entra. Uma migração futura que reescreva esta função precisa
-- partir deste corpo.

CREATE OR REPLACE FUNCTION lw_citizens_population_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  counted_old boolean := OLD.status IN ('alive', 'missing');
  counted_new boolean := NEW.status IN ('alive', 'missing');
  ev          uuid;
  ev_type     text;
BEGIN
  IF NEW.population_tier IS NOT DISTINCT FROM OLD.population_tier
     AND NEW.region IS NOT DISTINCT FROM OLD.region
     AND NEW.aggregated_in_cohort IS NOT DISTINCT FROM OLD.aggregated_in_cohort
     AND counted_old = counted_new THEN
    RETURN NEW; -- não mexe em contagem (ex.: alive ↔ missing)
  END IF;
  IF OLD.kind = 'player' AND NEW.kind = 'player' AND NEW.population_tier IS NULL THEN
    RETURN NEW; -- jogador não conta
  END IF;
  ev := lw_demographic_event_current();
  IF ev IS NULL THEN
    RAISE EXCEPTION 'população: mudança de camada/status/região do cidadão % sem evento demográfico desta transação', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT type INTO ev_type FROM demographic_events WHERE id = ev;
  IF OLD.status IN ('dead', 'emigrated') AND counted_new AND ev_type NOT IN ('immigration', 'adjustment') THEN
    RAISE EXCEPTION 'população: % → % do cidadão % só com evento immigration ou adjustment (veio %)', OLD.status, NEW.status, OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF counted_old AND NEW.status = 'dead' AND ev_type NOT IN ('death', 'adjustment') THEN
    RAISE EXCEPTION 'população: % → dead do cidadão % só com evento death ou adjustment (veio %)', OLD.status, OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF counted_old AND NEW.status = 'emigrated' AND ev_type NOT IN ('emigration', 'adjustment') THEN
    RAISE EXCEPTION 'população: % → emigrated do cidadão % só com evento emigration ou adjustment (veio %)', OLD.status, OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.region IS DISTINCT FROM OLD.region AND OLD.kind = 'npc'
     AND ev_type NOT IN ('internal_migration', 'immigration', 'adjustment') THEN
    RAISE EXCEPTION 'população: troca de região do cidadão % (% → %) só com evento internal_migration, immigration ou adjustment (veio %)',
      OLD.id, OLD.region, NEW.region, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.population_tier = 'aggregated' AND OLD.population_tier IS DISTINCT FROM 'aggregated'
     AND ev_type NOT IN ('demotion', 'adjustment') THEN
    RAISE EXCEPTION 'população: cidadão % só vira aggregated com evento demotion ou adjustment (veio %)', OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.population_tier = 'aggregated' AND NEW.population_tier = 'individual'
     AND ev_type NOT IN ('promotion', 'adjustment') THEN
    RAISE EXCEPTION 'população: cidadão % só volta a individual com evento promotion ou adjustment (veio %)', OLD.id, ev_type
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
