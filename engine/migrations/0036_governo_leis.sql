-- 0036 — Governo jogável, parte 2: projetos de lei, votação, decretos e posse adiada (ADR 0011 §4,
-- §5.3, §6.2, §12).
--
-- Projetos de lei (bills, com o log só de acréscimo bill_events), a posição pública do governador
-- por projeto (bill_positions, só acréscimo: o g(b, t) do §4.3 é a última posição até t), os
-- votos nominais com os termos inteiros da conta (bill_votes), os decretos de remanejamento do
-- orçamento (budget_decrees, um por semana fiscal) e as sessões que uma nomeação pendente ainda
-- espera (appointment_waits, §4.4). A conta do voto também existe em SQL (lw_gov_vote_score,
-- lw_gov_vote_of, lw_gov_epsilon, lw_gov_party_term), igual à do TypeScript (GOV-07).
--
-- Fica para a parte 3: o painel e o contrato v0.5 (gov_actions, gov.action/gov.panel).
--
-- Depende de 0001 (citizens), 0017 (lw_caused_by_ok), 0028 (commitments) e 0033 (mandates,
-- fiscal_params, gov_rules_versions, lw_gov_append_only, lw_gov_shares_ok). Só cria objetos novos:
-- dá o mesmo resultado em qualquer ordem relativa às migrações 0034 e 0035 (reservadas) e 0037 (agent_offers) (regra 3).
-- Não insere nem altera NPC (regra 7 não se aplica): os projetos da oposição vêm do seed.

-- ===========================================================================
-- 1. Efeitos de um projeto (lista fechada do §4.1)
-- ===========================================================================

-- De 1 a 3 efeitos; cada um com o tipo e os campos do §4.1. A faixa das alíquotas
-- (LW_GOV_TAX_MIN_BPS..MAX) é configuração e fica no motor; aqui só o domínio.
CREATE FUNCTION lw_gov_effect_ok(e jsonb) RETURNS boolean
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
    ELSE false
  END
$$;

CREATE FUNCTION lw_gov_effects_ok(effects jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(effects) = 'array'
     AND jsonb_array_length(effects) BETWEEN 1 AND 3
     AND (SELECT bool_and(lw_gov_effect_ok(e)) FROM jsonb_array_elements(effects) AS x (e))
$$;

-- ===========================================================================
-- 2. Projetos de lei (§4.2)
-- ===========================================================================

-- status é cache do log bill_events: voting → passed → enacted; voting → rejected; passed → vetoed.
-- O BillFact do ADR 0010 lê: voting = 'voting'; passed/enacted = 'closed'; rejected/vetoed = 'archived'.
CREATE TABLE bills (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number                    integer NOT NULL UNIQUE CHECK (number >= 1),
  -- Projetos do seed (seed:gov:bill:<n>): idempotência do seed.
  seed_key                  text NULL UNIQUE CHECK (seed_key ~ '^seed:gov:bill:\d+$'),
  author_ref                text NOT NULL CHECK (author_ref ~ '^(party|mandate|citizen):\S+$'),
  title                     text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  effects                   jsonb NOT NULL CHECK (lw_gov_effects_ok(effects)),
  status                    text NOT NULL CHECK (status IN ('voting', 'passed', 'rejected', 'enacted', 'vetoed')),
  governor_position         smallint NULL CHECK (governor_position BETWEEN -1 AND 1),
  voting_deadline_virtual   timestamptz NOT NULL,
  sanction_deadline_virtual timestamptz NULL,
  -- A linha de fiscal_params gravada na vigência (só em enacted).
  enacted_fiscal_id         bigint NULL REFERENCES fiscal_params (id),
  caused_by                 text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual           timestamptz NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'enacted') = (enacted_fiscal_id IS NOT NULL)),
  CHECK (status = 'voting' OR status = 'rejected' OR sanction_deadline_virtual IS NOT NULL)
);
-- Sessões devidas, sanção tácita e o limite de projetos do governador em votação.
CREATE INDEX bills_open_idx ON bills (status, voting_deadline_virtual) WHERE status IN ('voting', 'passed');
CREATE INDEX bills_author_voting_idx ON bills (author_ref) WHERE status = 'voting';

-- Cada transição, com a causa (bill:<id>:<fase>, job:bill_session:<id>, event:<id>, seed:gov:...).
CREATE TABLE bill_events (
  seq          bigserial PRIMARY KEY,
  bill_id      uuid NOT NULL REFERENCES bills (id),
  status       text NOT NULL CHECK (status IN ('voting', 'passed', 'rejected', 'enacted', 'vetoed')),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bill_id, status)
);
CREATE TRIGGER bill_events_append_only BEFORE UPDATE OR DELETE ON bill_events
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Posição pública do governador (g do §4.3): +1 no projeto dele, ou a declarada. Vale a última
-- até o instante t (o aceite do lobby e a sessão leem a mesma).
CREATE TABLE bill_positions (
  seq          bigserial PRIMARY KEY,
  bill_id      uuid NOT NULL REFERENCES bills (id),
  position     smallint NOT NULL CHECK (position BETWEEN -1 AND 1),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bill_positions_bill_idx ON bill_positions (bill_id, virtual_time, seq);
CREATE TRIGGER bill_positions_append_only BEFORE UPDATE OR DELETE ON bill_positions
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Voto nominal (público) e os termos inteiros da conta (privados: nunca vão à IA nem ao painel).
CREATE TABLE bill_votes (
  bill_id           uuid NOT NULL REFERENCES bills (id),
  deputy_citizen_id uuid NOT NULL REFERENCES citizens (id),
  mandate_id        uuid NOT NULL REFERENCES mandates (id),
  vote              text NOT NULL CHECK (vote IN ('yes', 'no', 'abstain')),
  score             integer NOT NULL,
  inputs            jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
  rules_version     smallint NOT NULL REFERENCES gov_rules_versions (version),
  caused_by         text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time      timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bill_id, deputy_citizen_id)
);
CREATE INDEX bill_votes_deputy_idx ON bill_votes (deputy_citizen_id);
CREATE TRIGGER bill_votes_append_only BEFORE UPDATE OR DELETE ON bill_votes
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ===========================================================================
-- 3. Decretos (§5.3, §6.2): remanejamento entre áreas, um por semana fiscal
-- ===========================================================================

CREATE TABLE budget_decrees (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Semana fiscal em que o decreto passa a valer (a seguinte à do ato).
  valid_from_week     text NOT NULL UNIQUE CHECK (valid_from_week ~ '^\d{4}-W\d{2}$'),
  shares_bps          jsonb NOT NULL CHECK (lw_gov_shares_ok(shares_bps)),
  -- A última lei vigente contra a qual o limite foi medido, e a linha nova gravada.
  law_fiscal_id       bigint NOT NULL REFERENCES fiscal_params (id),
  fiscal_id           bigint NOT NULL UNIQUE REFERENCES fiscal_params (id),
  governor_citizen_id uuid NOT NULL REFERENCES citizens (id),
  caused_by           text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time        timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER budget_decrees_append_only BEFORE UPDATE OR DELETE ON budget_decrees
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ===========================================================================
-- 4. Posse adiada (§4.4): as sessões que uma nomeação pendente espera
-- ===========================================================================

-- reason: 'vote' (voto prometido no momento da nomeação) ou 'deferral' (o adiamento único de um
-- acordo novo durante a espera; mandates.deferrals passa a 1). A posse acontece quando nenhum dos
-- projetos esperados está mais em votação.
CREATE TABLE appointment_waits (
  mandate_id uuid NOT NULL REFERENCES mandates (id),
  bill_id    uuid NOT NULL REFERENCES bills (id),
  reason     text NOT NULL CHECK (reason IN ('vote', 'deferral')),
  caused_by  text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mandate_id, bill_id)
);
CREATE INDEX appointment_waits_bill_idx ON appointment_waits (bill_id);

-- Fila do verificador do ADR 0010: compromissos `vote` abertos por projeto (e `appoint` por cargo).
CREATE INDEX commitments_open_vote_bill_idx ON commitments ((object->>'bill_ref'))
  WHERE status = 'open' AND object->>'kind' = 'vote';

-- ===========================================================================
-- 5. A conta do voto em SQL (§4.3), em inteiros: igual à do TypeScript (GOV-07)
-- ===========================================================================
-- Divisão inteira do Postgres trunca em direção a zero, como o `trunc` do ADR.

-- ε ∈ [−eps, eps]: (primeiros 32 bits do md5(semente:deputado:projeto) mod (2·eps + 1)) − eps.
CREATE FUNCTION lw_gov_epsilon(p_seed text, p_deputy_key text, p_bill_number integer, p_eps integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT ((('x' || substr(md5(p_seed || ':' || p_deputy_key || ':' || p_bill_number::text), 1, 8))::bit(32)::bigint
           % (2 * p_eps + 1)) - p_eps)::integer
$$;

-- S = trunc(w_party·P/1000) + trunc(w_gov·R·g/1000) + trunc(w_base·O/1000) + A + ε.
CREATE FUNCTION lw_gov_vote_score(p_party integer, p_rel integer, p_g integer, p_base integer, p_deals integer, p_eps integer, p_w jsonb)
RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT (((p_w->>'party')::bigint * p_party) / 1000
        + ((p_w->>'gov')::bigint * p_rel * p_g) / 1000
        + ((p_w->>'base')::bigint * p_base) / 1000
        + p_deals + p_eps)::integer
$$;

CREATE FUNCTION lw_gov_vote_of(p_score integer, p_theta integer) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_score >= p_theta THEN 'yes' WHEN p_score <= -p_theta THEN 'no' ELSE 'abstain' END
$$;

-- P ∈ [−1000, 1000]: média truncada dos efeitos vistos pelo partido, contra o estado fiscal de
-- referência (a linha de maior id de fiscal_params).
CREATE FUNCTION lw_gov_party_term(p_effects jsonb, p_income integer, p_consumption integer, p_spending bigint, p_shares jsonb,
                                  p_tax_pref integer, p_spend_pref integer, p_areas text[])
RETURNS integer
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  e     jsonb;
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
    ELSE
      acc := 0;
      FOREACH a IN ARRAY p_areas LOOP
        acc := acc + sign((e->'shares_bps'->>a)::bigint - (p_shares->>a)::bigint) * 1000;
      END LOOP;
      v := acc / cardinality(p_areas);
    END IF;
    total := total + v;
  END LOOP;
  RETURN (total / n)::integer;
END;
$$;
