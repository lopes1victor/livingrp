-- 0065 — Catálogo de leis, Leva 1 (ADR 0014 §4 e §8): o efeito `set_policy_param`.
--
-- Uma lei da Leva 1 muda um parâmetro que o motor já tem (escala das penas, rigor da preventiva,
-- prazo da triagem, validade do mandado, policiais por operação, tentativas de captura, prazo de
-- despejo e imigração por região). O catálogo fechado (faixa, passo, escopos, partidos e
-- afinidade) vive no motor (`domain/government/lawCatalog.ts`); aqui ficam só a forma do
-- efeito, a tabela da vigência e a conta de P em SQL.
--
-- Esta migração ocupa o lugar da 0038, que o ADR reservou e nunca foi usada (a 0038 não será
-- usada: recriaria funções que mudaram depois).
--
--  1. `lw_gov_effect_ok` recriada (CREATE OR REPLACE) com os três casos de hoje, iguais aos da
--     0036, e o caso novo `set_policy_param` (chave no padrão, `scope` texto, `value` inteiro,
--     exatamente 4 chaves). O CHECK de `bills.effects` chama a função pelo nome: as linhas novas
--     passam pela regra nova, as antigas continuam valendo.
--  2. `policy_params` (só acréscimo, como `fiscal_params`): uma linha por parâmetro mudado, valendo
--     a partir de uma semana fiscal, com escopo `state` ou o código de uma região.
--  3. `lw_gov_party_term` apagada e recriada com `p_policy jsonb` (um array alinhado com os efeitos:
--     `{"dir": -1|0|1, "cur": <valor vigente>}` em cada efeito de política). `set_budget_shares`
--     passa a ser tratado pelo nome, e um `kind` desconhecido levanta exceção. Nenhum objeto do
--     banco depende da função (só o motor chama), então o DROP não cascateia.
--  4. `lw_gov_interest_term` (da 0053) recriada (CREATE OR REPLACE, mesma assinatura) com o caso
--     `set_policy_param` sem efeito fiscal. Sem ele, o efeito caía no ramo das fatias com
--     `shares_bps` nulo, e o greatest/least do SQL (que ignora nulo) dava I = 1000; o motor dá 0.
--     O resto do corpo é o da 0053, sem mudança.
--  5. CHECK de `bills` sobre `enacted_fiscal_id`: troca `bills_enacted_fiscal_ck` (obrigatório em
--     enacted) por `bills_enacted_fiscal_only_ck` (só em enacted). Um projeto só de política entra
--     em vigor sem linha fiscal; a exigência de pelo menos uma linha de `policy_params` é conferida
--     no motor (um CHECK não enxerga outra tabela).
--
-- Depende de 0017 (lw_caused_by_ok), 0033 (lw_gov_append_only, lw_gov_shares_ok), 0036 (bills,
-- lw_gov_effect_ok, lw_gov_party_term) e 0053 (lw_gov_interest_term). Só objetos novos, três
-- funções recriadas e um CHECK trocado: dá o mesmo resultado em qualquer ordem relativa às
-- migrações reservadas por PRs abertos (regra 3).
-- Não insere nem altera NPC.

-- ===========================================================================
-- 1. Forma do efeito (§4.1)
-- ===========================================================================

CREATE OR REPLACE FUNCTION lw_gov_effect_ok(e jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(e) = 'object' AND CASE e->>'kind'
    WHEN 'set_tax_rate' THEN
      e->>'tax' IN ('income', 'consumption')
      AND jsonb_typeof(e->'rate_bps') = 'number' AND (e->>'rate_bps') ~ '^\d+$' AND (e->>'rate_bps')::bigint <= 10000
      AND (SELECT count(*) FROM jsonb_object_keys(e)) = 3
    WHEN 'set_spending_total' THEN
      jsonb_typeof(e->'weekly_cents') = 'number' AND (e->>'weekly_cents') ~ '^\d+$'
      AND (e->>'weekly_cents')::numeric % 100 = 0 AND (e->>'weekly_cents')::numeric <= 1000000000000
      AND (SELECT count(*) FROM jsonb_object_keys(e)) = 2
    WHEN 'set_budget_shares' THEN
      lw_gov_shares_ok(e->'shares_bps') AND (SELECT count(*) FROM jsonb_object_keys(e)) = 2
    WHEN 'set_policy_param' THEN
      jsonb_typeof(e->'param') = 'string' AND (e->>'param') ~ '^[a-z]+(\.[a-z_]+)+$'
      AND jsonb_typeof(e->'scope') = 'string' AND (e->>'scope') ~ '^[a-z_]+$'
      AND jsonb_typeof(e->'value') = 'number' AND (e->>'value') ~ '^-?\d{1,15}$'
      AND (SELECT count(*) FROM jsonb_object_keys(e)) = 4
    ELSE false
  END
$$;

-- ===========================================================================
-- 2. Parâmetros de política vigentes (§4.3)
-- ===========================================================================

-- Vigente em W para (param, scope): a linha de maior id com valid_from_week <= W. Região sem linha
-- própria lê a de 'state'; sem nenhuma, vale o valor do seed (a configuração LW_* do motor).
CREATE TABLE policy_params (
  id              bigserial PRIMARY KEY,
  param           text NOT NULL CHECK (param ~ '^[a-z]+(\.[a-z_]+)+$'),
  scope           text NOT NULL CHECK (scope ~ '^[a-z_]+$'),
  value           bigint NOT NULL,
  valid_from_week text NOT NULL CHECK (valid_from_week ~ '^\d{4}-W\d{2}$'),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Reprocessar a vigência de uma lei não duplica a linha.
  UNIQUE (caused_by, param, scope)
);
CREATE INDEX policy_params_lookup_idx ON policy_params (param, scope, id DESC);
CREATE TRIGGER policy_params_append_only BEFORE UPDATE OR DELETE ON policy_params
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ===========================================================================
-- 3. P em SQL com os efeitos de política (§4.4)
-- ===========================================================================

DROP FUNCTION lw_gov_party_term(jsonb, integer, integer, bigint, jsonb, integer, integer, text[]);

-- p_policy: array do mesmo tamanho de p_effects; em cada efeito de política, {"dir", "cur"} (a
-- posição do partido a favor de subir o valor, pelo catálogo, e o valor vigente, pelo policyAt).
-- Nos outros efeitos o elemento é ignorado (o motor manda null).
CREATE FUNCTION lw_gov_party_term(p_effects jsonb, p_income integer, p_consumption integer, p_spending bigint, p_shares jsonb,
                                  p_tax_pref integer, p_spend_pref integer, p_areas text[], p_policy jsonb)
RETURNS integer
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  e     jsonb;
  pol   jsonb;
  total bigint := 0;
  n     integer := 0;
  v     bigint;
  acc   bigint;
  a     text;
  cur   bigint;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements(p_effects) AS t (x) LOOP
    n := n + 1;
    IF e->>'kind' = 'set_tax_rate' THEN
      cur := CASE WHEN e->>'tax' = 'income' THEN p_income ELSE p_consumption END;
      v := p_tax_pref * sign((e->>'rate_bps')::bigint - cur) * 1000;
    ELSIF e->>'kind' = 'set_spending_total' THEN
      v := p_spend_pref * sign((e->>'weekly_cents')::bigint - p_spending) * 1000;
    ELSIF e->>'kind' = 'set_budget_shares' THEN
      acc := 0;
      FOREACH a IN ARRAY p_areas LOOP
        acc := acc + sign((e->'shares_bps'->>a)::bigint - (p_shares->>a)::bigint) * 1000;
      END LOOP;
      v := acc / cardinality(p_areas);
    ELSIF e->>'kind' = 'set_policy_param' THEN
      pol := p_policy -> (n - 1);
      IF pol IS NULL OR jsonb_typeof(pol) <> 'object' OR NOT (pol ? 'dir' AND pol ? 'cur') THEN
        RAISE EXCEPTION 'lw_gov_party_term: efeito de política % sem dir/cur em p_policy', n;
      END IF;
      v := (pol->>'dir')::bigint * sign((e->>'value')::bigint - (pol->>'cur')::bigint) * 1000;
    ELSE
      RAISE EXCEPTION 'lw_gov_party_term: kind desconhecido %', coalesce(e->>'kind', '(nulo)');
    END IF;
    total := total + v;
  END LOOP;
  RETURN (total / n)::integer;
END;
$$;

-- ===========================================================================
-- 4. I em SQL com os efeitos de política (o termo de interesses da 0053)
-- ===========================================================================

CREATE OR REPLACE FUNCTION lw_gov_interest_term(p_effects jsonb, p_income integer, p_consumption integer, p_spending bigint, p_shares jsonb,
                                     p_interests jsonb)
RETURNS integer
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  e        jsonb;
  i        jsonb;
  a_income bigint := p_income;
  a_cons   bigint := p_consumption;
  a_spend  bigint := p_spending;
  a_shares jsonb := p_shares;
  num      bigint := 0;
  den      bigint := 0;
  dir      bigint;
  d        bigint;
  d_tax    bigint;
  sec      text;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements(p_effects) AS t (x) LOOP
    IF e->>'kind' = 'set_tax_rate' THEN
      IF e->>'tax' = 'income' THEN a_income := (e->>'rate_bps')::bigint; ELSE a_cons := (e->>'rate_bps')::bigint; END IF;
    ELSIF e->>'kind' = 'set_spending_total' THEN
      a_spend := (e->>'weekly_cents')::bigint;
    ELSIF e->>'kind' = 'set_policy_param' THEN
      -- Lei da Leva 1: não muda alíquota, gasto nem fatias (I = 0 por esse efeito, como no motor).
      NULL;
    ELSE
      a_shares := e->'shares_bps';
    END IF;
  END LOOP;
  d_tax := lw_gov_relative_bps(p_income::numeric + p_consumption, a_income::numeric + a_cons);
  FOR i IN SELECT x FROM jsonb_array_elements(coalesce(p_interests, '[]'::jsonb)) AS t (x) LOOP
    sec := i->>'sector';
    IF sec = 'taxes' THEN
      d := d_tax;
    ELSE
      d := greatest(-10000, least(10000,
             lw_gov_relative_bps(p_spending::numeric * (p_shares->>sec)::bigint, a_spend::numeric * (a_shares->>sec)::bigint) + d_tax));
    END IF;
    IF abs(d) < 200 THEN
      dir := 0;
    ELSIF sec = 'taxes' THEN
      dir := greatest(-1000, least(1000, (d * 1000) / 5000));
    ELSE
      dir := greatest(-1000, least(1000, (d * abs(d) * 1000) / 25000000));
    END IF;
    num := num + (i->>'weight')::bigint * (i->>'stance')::bigint * dir;
    den := den + (i->>'weight')::bigint;
  END LOOP;
  IF den = 0 THEN
    RETURN 0;
  END IF;
  RETURN (num / den)::integer;
END;
$$;

-- ===========================================================================
-- 5. Projeto só de política entra em vigor sem linha fiscal (§4.3, §8)
-- ===========================================================================

ALTER TABLE bills DROP CONSTRAINT bills_enacted_fiscal_ck;
ALTER TABLE bills ADD CONSTRAINT bills_enacted_fiscal_only_ck CHECK (enacted_fiscal_id IS NULL OR status = 'enacted');
