-- 0053 — Interesses dos personagens políticos e leis nas relações (etapa 3 da frente de IA;
-- emenda 3 do ADR 0011 e fonte `politics` do ADR 0010 §4.4).
--
-- 1. npc_interests: o que cada personagem político (deputados, secretários, vice e prefeitos) quer
--    do orçamento e dos impostos: setor, sentido, peso, ambição e a região de base. O motor semeia
--    as linhas pelo partido (parties.tax_pref, spend_pref, preferred_areas), pelo cargo e pela base
--    regional (domain/government/interests.ts); a migração não insere linha nenhuma.
-- 2. O termo I(d, b) do voto em SQL (lw_gov_interest_term) e a função S com o termo novo
--    (lw_gov_vote_score com 8 argumentos; a de 7 argumentos da 0036 fica como está), iguais às do
--    TypeScript (GOV-07).
-- 3. gov_policy_reactions: o que cada personagem sentiu de uma lei em vigor, de um decreto, de uma
--    mudança fiscal (contingenciamento) ou de um veto (só acréscimo; inclusive impacto 0). É a fila
--    do RelationshipEventConsumer e o rastro que o diretor político (etapa 5) lê.
-- 4. `politics` na lista de fontes de relationship_entries (CHECK reescrito com a lista inteira).
--
-- Depende de 0017 (regions, lw_caused_by_ok), 0028 (relationship_entries), 0033 (lw_gov_append_only)
-- e 0036 (funções do voto). Só objetos novos, fora o CHECK de fontes recriado: mesmo resultado em
-- qualquer ordem relativa às outras migrações (regra 3). Não insere nem altera NPC (regra 7 não se
-- aplica).

-- ===========================================================================
-- 1. Interesses (setor, sentido, peso, ambição, região)
-- ===========================================================================

-- sector: as 4 áreas do orçamento (gasto da área = gasto total × fatia) ou `taxes` (alíquotas
-- somadas). stance: +1 quer mais, −1 quer menos. weight: o quanto o setor pesa para a pessoa
-- (milésimos, 1..1000). ambition: até onde a pessoa vai por essa pauta (0..1000; lida pelo diretor
-- político da etapa 5, não entra no voto). region_code: a base regional (deputados e prefeitos).
CREATE TABLE npc_interests (
  citizen_id  uuid NOT NULL REFERENCES citizens (id),
  sector      text NOT NULL CHECK (sector IN ('security', 'health', 'education', 'infrastructure', 'taxes')),
  stance      smallint NOT NULL CHECK (stance IN (-1, 1)),
  weight      smallint NOT NULL CHECK (weight BETWEEN 1 AND 1000),
  ambition    smallint NOT NULL CHECK (ambition BETWEEN 0 AND 1000),
  region_code text NULL REFERENCES regions (code),
  caused_by   text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (citizen_id, sector)
);

-- ===========================================================================
-- 2. O termo I em SQL (igual ao TypeScript, domain/government/interests.ts)
-- ===========================================================================

-- I ∈ [−1000, 1000]: Σ peso × sentido × direção × 1000 / Σ peso (divisão truncada), com
-- direção = sinal(depois − antes) do setor depois de aplicar os efeitos na ordem do array:
--   área: gasto_total × fatia (bps), sem arredondamento;  taxes: alíquota de renda + de consumo.
-- Sem interesses, 0. p_interests = [{"sector", "stance", "weight"}, ...].
CREATE FUNCTION lw_gov_interest_term(p_effects jsonb, p_income integer, p_consumption integer, p_spending bigint, p_shares jsonb,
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
  dir      integer;
  sec      text;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements(p_effects) AS t (x) LOOP
    IF e->>'kind' = 'set_tax_rate' THEN
      IF e->>'tax' = 'income' THEN a_income := (e->>'rate_bps')::bigint; ELSE a_cons := (e->>'rate_bps')::bigint; END IF;
    ELSIF e->>'kind' = 'set_spending_total' THEN
      a_spend := (e->>'weekly_cents')::bigint;
    ELSE
      a_shares := e->'shares_bps';
    END IF;
  END LOOP;
  FOR i IN SELECT x FROM jsonb_array_elements(coalesce(p_interests, '[]'::jsonb)) AS t (x) LOOP
    sec := i->>'sector';
    IF sec = 'taxes' THEN
      dir := sign((a_income + a_cons) - (p_income::bigint + p_consumption::bigint))::integer;
    ELSE
      dir := sign(a_spend * (a_shares->>sec)::bigint - p_spending * (p_shares->>sec)::bigint)::integer;
    END IF;
    num := num + (i->>'weight')::bigint * (i->>'stance')::bigint * dir * 1000;
    den := den + (i->>'weight')::bigint;
  END LOOP;
  IF den = 0 THEN
    RETURN 0;
  END IF;
  RETURN (num / den)::integer;
END;
$$;

-- S = trunc(w_party·P/1000) + trunc(w_gov·R·g/1000) + trunc(w_base·O/1000) + trunc(w_interest·I/1000) + A + ε.
-- Sem a chave `interest` nos pesos, o termo vale 0 (a conta da 0036).
CREATE FUNCTION lw_gov_vote_score(p_party integer, p_rel integer, p_g integer, p_base integer, p_interest integer,
                                  p_deals integer, p_eps integer, p_w jsonb)
RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT (((p_w->>'party')::bigint * p_party) / 1000
        + ((p_w->>'gov')::bigint * p_rel * p_g) / 1000
        + ((p_w->>'base')::bigint * p_base) / 1000
        + (coalesce((p_w->>'interest')::bigint, 0) * p_interest) / 1000
        + p_deals + p_eps)::integer
$$;

-- ===========================================================================
-- 3. O que cada personagem sentiu de uma medida (só acréscimo)
-- ===========================================================================

-- cause: a medida (`fiscal:<id>` para uma linha nova de fiscal_params que não é do seed: lei em
-- vigor, decreto ou contingenciamento; `bill:<id>:vetoed` para um veto). measure: o tipo, para
-- leitura. object_id: o governador em exercício a quem a medida é atribuída (nulo sem titular).
-- impact: o I da pessoa para a medida (o veto tem o sinal trocado). effect: o que foi gravado no
-- par (benefit, harm), ou por que nada foi (none: impacto pequeno; no_object; stale: velha demais).
CREATE TABLE gov_policy_reactions (
  cause        text NOT NULL CHECK (lw_caused_by_ok(cause)),
  subject_id   uuid NOT NULL REFERENCES citizens (id),
  measure      text NOT NULL CHECK (measure IN ('law', 'decree', 'fiscal', 'veto')),
  object_id    uuid NULL REFERENCES citizens (id),
  impact       integer NOT NULL CHECK (impact BETWEEN -1000 AND 1000),
  effect       text NOT NULL CHECK (effect IN ('benefit', 'harm', 'none', 'no_object', 'stale')),
  virtual_time timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cause, subject_id),
  CHECK (object_id IS NULL OR object_id <> subject_id)
);
CREATE INDEX gov_policy_reactions_subject_idx ON gov_policy_reactions (subject_id, virtual_time);
CREATE TRIGGER gov_policy_reactions_append_only BEFORE UPDATE OR DELETE ON gov_policy_reactions
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ===========================================================================
-- 4. Fonte `politics` no livro dos pares (ADR 0010 §4.4): a lista inteira
-- ===========================================================================

ALTER TABLE relationship_entries DROP CONSTRAINT IF EXISTS relationship_entries_source_check;
ALTER TABLE relationship_entries ADD CONSTRAINT relationship_entries_source_check
  CHECK (source IN ('speech', 'economy', 'task', 'commitment', 'prune', 'rebase', 'politics'));
