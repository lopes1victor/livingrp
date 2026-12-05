-- 0063: imprensa, F5-09 (ADR 0016 §2.7). Matérias dos veículos fixos, geradas por template a partir
-- de uma linha que já existe no banco. Só objetos novos: nenhuma linha existente muda, nenhum CHECK
-- de outra tabela é recriado e nenhum NPC é inserido.
--
--  * press_articles: uma matéria por veículo e por fato (fact_key = <source_kind>:<source_ref>).
--    A fonte é obrigatória e citada (source_kind, source_ref). Texto de template com campos públicos
--    da fonte (ADR 0016 §2.1). published_at é a hora REAL (teto por hora, §2.4); published_virtual,
--    a do mundo (ordem do feed). approval_pts é o termo `fatos_publicos` da pesquisa (§2.5): diferente
--    de 0 só com opinion_week (a semana em que entra), e só na primeira matéria do fato.
--    Só acréscimo (lw_gov_append_only, da 0033).
--
-- Depende de 0017 (regions) e 0033 (lw_gov_append_only).

CREATE TABLE press_articles (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Ordem de publicação (desempate do feed quando a hora virtual empata).
  seq                bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  outlet             text NOT NULL CHECK (outlet IN ('diario', 'mirante', 'voz')),
  source_kind        text NOT NULL CHECK (source_kind IN ('bill', 'decree', 'freeze', 'crisis', 'leak', 'case', 'arrest')),
  source_ref         text NOT NULL CHECK (source_ref ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  fact_key           text NOT NULL CHECK (fact_key = source_kind || ':' || source_ref),
  headline           text NOT NULL CHECK (length(btrim(headline)) BETWEEN 1 AND 140),
  body               text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 700),
  tone               text NOT NULL CHECK (tone IN ('favorable', 'neutral', 'critical')),
  region_code        text NULL REFERENCES regions (code),
  event_virtual      timestamptz NOT NULL,
  published_virtual  timestamptz NOT NULL,
  published_at       timestamptz NOT NULL DEFAULT now(),
  approval_pts       smallint NOT NULL DEFAULT 0 CHECK (approval_pts BETWEEN -10 AND 10),
  opinion_week       text NULL CHECK (opinion_week ~ '^\d{4}-W\d{2}$'),
  caused_by          text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  UNIQUE (outlet, fact_key),
  CHECK ((approval_pts <> 0) = (opinion_week IS NOT NULL)),
  CHECK (published_virtual >= event_virtual)
);
CREATE INDEX press_articles_feed_idx ON press_articles (published_virtual DESC, seq DESC);
CREATE INDEX press_articles_real_idx ON press_articles (published_at);
CREATE INDEX press_articles_opinion_idx ON press_articles (opinion_week) WHERE approval_pts <> 0;
CREATE TRIGGER press_articles_append_only BEFORE UPDATE OR DELETE ON press_articles
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();
