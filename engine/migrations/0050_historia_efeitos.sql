-- 0050 — Efeitos das decisões da história a aplicar (prólogo, revisão do PR 117).
--
-- story_decision_effects guarda os efeitos declarados de cada decisão escolhida (P-B, P-C...), uma
-- linha por decisão (decision_id é a chave única), para quem os aplica: a aprovação por região e a
-- prioridade do orçamento dependem do estado quebrado (PR 113), que ainda não está no main. Até lá a
-- linha fica `pending`; o aplicador marca `applied` (ou `skipped`, com o motivo em detail) uma vez.
-- O rótulo do cartão não promete número que ninguém aplica.
--
-- Depende de 0001 (citizens), 0017 (lw_caused_by_ok) e 0049 (story_decisions). Só objetos novos.

CREATE TABLE story_decision_effects (
  id                bigserial PRIMARY KEY,
  decision_id       uuid NOT NULL UNIQUE REFERENCES story_decisions (id),
  citizen_id        uuid NOT NULL REFERENCES citizens (id),
  -- A decisão (p_b, p_c...) e a opção escolhida, repetidas para o aplicador ler sem juntar tabelas.
  decision_key      text NOT NULL CHECK (decision_key ~ '^[a-z][a-z0-9_]{0,31}$'),
  choice            text NOT NULL CHECK (choice ~ '^[a-z][a-z0-9_]{0,31}$'),
  effects           jsonb NOT NULL CHECK (jsonb_typeof(effects) = 'object'),
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'skipped')),
  detail            jsonb NULL CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),
  applied_virtual   timestamptz NULL,
  applied_caused_by text NULL CHECK (applied_caused_by IS NULL OR lw_caused_by_ok(applied_caused_by)),
  caused_by         text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time      timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (applied_virtual IS NULL) AND (status = 'pending') = (applied_caused_by IS NULL))
);
CREATE INDEX story_decision_effects_pending_idx ON story_decision_effects (decision_key) WHERE status = 'pending';

-- Não apaga; só a aplicação muda, uma vez (de pending para applied ou skipped).
CREATE FUNCTION lw_story_effect_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'story_decision_effects não apaga (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'pending' OR NEW.status = 'pending'
     OR NEW.decision_id <> OLD.decision_id OR NEW.citizen_id <> OLD.citizen_id OR NEW.decision_key <> OLD.decision_key
     OR NEW.choice <> OLD.choice OR NEW.effects <> OLD.effects OR NEW.caused_by <> OLD.caused_by
     OR NEW.virtual_time <> OLD.virtual_time OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'story_decision_effects: só a aplicação muda, uma vez (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER story_decision_effects_guard BEFORE UPDATE OR DELETE ON story_decision_effects
  FOR EACH ROW EXECUTE FUNCTION lw_story_effect_guard();
