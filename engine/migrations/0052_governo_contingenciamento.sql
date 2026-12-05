-- 0052: contingenciamento do orçamento por decreto (budget.freeze; inspirado na LRF, art. 9).
-- Só objetos novos: nenhuma linha existente muda e nada é gravado sem o governador decretar.
--
--  * gov_budget_freezes: cada decreto de contingenciamento grava o ESTADO INTEIRO do congelamento
--    (bps do gasto de cada área que fica no tesouro), valendo da semana seguinte. Vale em W a linha
--    de maior id com valid_from_week <= W (a mesma regra de fiscal_params). Descongelar é uma linha
--    nova com bps menores. Um decreto de contingenciamento por semana fiscal (índice único).
--    Só acréscimo. caused_by = decree:<id do evento gov.action>.
--  * lw_gov_freeze_ok(jsonb): as quatro áreas, cada uma inteira de 0 a 10000 (nada além delas).

CREATE FUNCTION lw_gov_freeze_ok(f jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(f) = 'object'
     AND f ?& ARRAY['security', 'health', 'education', 'infrastructure']
     AND (SELECT count(*) FROM jsonb_object_keys(f)) = 4
     AND (SELECT bool_and(jsonb_typeof(v) = 'number' AND (v #>> '{}') ~ '^\d{1,5}$' AND (v #>> '{}')::int <= 10000)
            FROM jsonb_each(f) AS e(k, v))
$$;

CREATE TABLE gov_budget_freezes (
  id               bigserial PRIMARY KEY,
  valid_from_week  text NOT NULL CHECK (valid_from_week ~ '^\d{4}-W\d{2}$'),
  -- {security, health, education, infrastructure}: bps do gasto da área congelados (0 a 10000).
  frozen_bps       jsonb NOT NULL CHECK (lw_gov_freeze_ok(frozen_bps)),
  -- Retrato do decreto: estado anterior, gasto da área e valor congelado na semana em que vale.
  detail           jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object'),
  event_id         uuid NOT NULL UNIQUE,
  created_virtual  timestamptz NOT NULL,
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX gov_budget_freezes_week_idx ON gov_budget_freezes (valid_from_week);
CREATE INDEX gov_budget_freezes_virtual_idx ON gov_budget_freezes (created_virtual);
CREATE TRIGGER gov_budget_freezes_append_only BEFORE UPDATE OR DELETE ON gov_budget_freezes
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();
