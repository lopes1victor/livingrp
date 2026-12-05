-- Diretor político, fatia DIR-01 (ADR 0015 §13, migração A): NPCs políticos que decidem e agem.
--
-- - dir_rules_versions: pesos e limiares das fórmulas do §4.2 e do §5 (hash da configuração), como
--   o agr_rules_versions;
-- - political_triggers: o fato político (fase de projeto, decreto, revisão da nota, pesquisa,
--   compromisso perto do prazo, ato de outro NPC), um por source_key; só acréscimo;
-- - political_selections: o resultado do job pol_select de cada gatilho (candidatos em ordem, com a
--   participação); só acréscimo. Separado do gatilho para o gatilho continuar só acréscimo;
-- - political_campaigns: a escada das ações hostis por par (NPC, governador), uma aberta por par;
--   muda só pelas funções de serviço (domain/politics/store.ts), com a avaliação na mesma transação;
-- - political_evaluations: cada avaliação do pol_eval (entradas, opções, H, Y, Nh, nível, sorteio,
--   resultado, versão da regra); só acréscimo;
-- - political_acts: o ato escolhido e executado (as dez intenções do §6.1); todo efeito dele grava
--   caused_by = 'dir:<id>'; só acréscimo;
-- - CHECK de activity_jobs.kind reescrito com a lista UNIDA (regra 3 do MIGRATIONS.md): a da 0035
--   (`layer_a`, `layer_b_plan`, `layer_c_step`, `relevance`, `agr_eval`, `agr_close`), as quatro do
--   diretor (`pol_select`, `pol_eval`, `pol_strike`, `dir_contract_pay`; as duas últimas são da
--   DIR-05, já aceitas para a lista não mudar de novo) e o `agr_restitution` da 0059 (AGR-04). O
--   texto é idêntico ao da 0059, então a 0056 e a 0059 dão o mesmo CHECK em qualquer ordem;
-- - CHECK de ai_budget_counters.scope reescrito com o escopo `director:global:<YYYY-MM>` (§8.1; o
--   escolhedor com LLM é da DIR-03).
--
-- `politics` em relationship_entries.source já veio na 0053. O prefixo `dir:` já passa por
-- lw_caused_by_ok. Não insere NPC (o cidadão técnico do diretor nasce no boot, no motor).

-- ---------------------------------------------------------------------------
-- Jobs: lista UNIDA do CHECK de kind (0035 + diretor + agr_restitution da 0059).
-- ---------------------------------------------------------------------------
ALTER TABLE activity_jobs DROP CONSTRAINT IF EXISTS activity_jobs_kind_check;
ALTER TABLE activity_jobs
  ADD CONSTRAINT activity_jobs_kind_check
  CHECK (kind IN ('layer_a', 'layer_b_plan', 'layer_c_step', 'relevance', 'agr_eval', 'agr_close',
                  'pol_select', 'pol_eval', 'pol_strike', 'dir_contract_pay', 'agr_restitution'));

-- ---------------------------------------------------------------------------
-- Orçamento de IA: escopo do diretor (dentro do plan:global).
-- ---------------------------------------------------------------------------
ALTER TABLE ai_budget_counters DROP CONSTRAINT IF EXISTS ai_budget_counters_scope_check;
ALTER TABLE ai_budget_counters
  ADD CONSTRAINT ai_budget_counters_scope_check CHECK (
    scope ~ '^(global|plan:global|voice:global|director:global):[0-9]{4}-[0-9]{2}$'
    OR scope ~ '^npc:[0-9a-f-]{36}:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    OR scope ~ '^voice:player:[^:\s]+:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  );

-- ---------------------------------------------------------------------------
-- Versão das regras.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dir_rules_versions (
  version     smallint PRIMARY KEY,
  config_hash text NOT NULL UNIQUE,
  config      jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Gatilhos.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS political_triggers (
  seq          bigserial PRIMARY KEY,
  source_key   text NOT NULL UNIQUE CHECK (source_key ~ '^(bill_event|decree|rating|poll|commitment_due|act):\S+$'),
  kind         text NOT NULL CHECK (kind IN ('bill_event', 'decree', 'rating', 'poll', 'commitment_due', 'act')),
  bill_id      uuid REFERENCES bills (id),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  virtual_time timestamptz NOT NULL,
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (starts_with(source_key, kind || ':'))
);
CREATE INDEX IF NOT EXISTS political_triggers_created_idx ON political_triggers (created_at);
DROP TRIGGER IF EXISTS political_triggers_append_only ON political_triggers;
CREATE TRIGGER political_triggers_append_only BEFORE UPDATE OR DELETE ON political_triggers
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

CREATE TABLE IF NOT EXISTS political_selections (
  trigger_seq   bigint PRIMARY KEY REFERENCES political_triggers (seq),
  -- [{citizen_id, stake, D, G}] na ordem do §4.3 (stake decrescente, desempate por hash).
  candidates    jsonb NOT NULL CHECK (jsonb_typeof(candidates) = 'array'),
  skipped       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(skipped) = 'object'),
  rules_version smallint NOT NULL REFERENCES dir_rules_versions (version),
  virtual_time  timestamptz NOT NULL,
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS political_selections_candidates_idx ON political_selections USING gin (candidates jsonb_path_ops);
DROP TRIGGER IF EXISTS political_selections_append_only ON political_selections;
CREATE TRIGGER political_selections_append_only BEFORE UPDATE OR DELETE ON political_selections
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ---------------------------------------------------------------------------
-- Campanhas (escada das ações hostis ao governador).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS political_campaigns (
  id            uuid PRIMARY KEY,
  citizen_id    uuid NOT NULL REFERENCES citizens (id),
  target_ref    text NOT NULL CHECK (target_ref ~ '^citizen:[0-9a-f-]{36}$'),
  level         smallint NOT NULL CHECK (level BETWEEN 0 AND 5),
  level_since   timestamptz NOT NULL,
  -- Abaixo do limiar de fechamento desde (fecha depois de 7 dias virtuais assim).
  low_since     timestamptz,
  rolls         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rolls) = 'object'),
  status        text NOT NULL CHECK (status IN ('open', 'closed')),
  opened_by     text NOT NULL,
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  rules_version smallint NOT NULL REFERENCES dir_rules_versions (version),
  created_virtual timestamptz NOT NULL,
  updated_virtual timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS political_campaigns_one_open ON political_campaigns (citizen_id, target_ref) WHERE status = 'open';

-- ---------------------------------------------------------------------------
-- Avaliações.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS political_evaluations (
  seq             bigserial PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  citizen_id      uuid NOT NULL REFERENCES citizens (id),
  trigger_seq     bigint NOT NULL REFERENCES political_triggers (seq),
  campaign_id     uuid REFERENCES political_campaigns (id),
  inputs          jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
  options         jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array'),
  h               integer NOT NULL CHECK (h BETWEEN 0 AND 1000),
  y               integer NOT NULL CHECK (y BETWEEN 0 AND 1000),
  net             integer NOT NULL,
  level           smallint NOT NULL CHECK (level BETWEEN 0 AND 5),
  roll_milli      integer CHECK (roll_milli BETWEEN 0 AND 999),
  result          text NOT NULL CHECK (result IN ('noop', 'act', 'blocked_limit', 'blocked_state', 'not_individual', 'stale')),
  blocked_reason  text,
  duration_ms     integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  virtual_time    timestamptz NOT NULL,
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  rules_version   smallint NOT NULL REFERENCES dir_rules_versions (version),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS political_evaluations_citizen_idx ON political_evaluations (citizen_id, trigger_seq);
CREATE INDEX IF NOT EXISTS political_evaluations_created_idx ON political_evaluations (created_at);
DROP TRIGGER IF EXISTS political_evaluations_append_only ON political_evaluations;
CREATE TRIGGER political_evaluations_append_only BEFORE UPDATE OR DELETE ON political_evaluations
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ---------------------------------------------------------------------------
-- Atos.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS political_acts (
  id               uuid PRIMARY KEY,
  idempotency_key  text NOT NULL UNIQUE,
  evaluation_seq   bigint NOT NULL UNIQUE REFERENCES political_evaluations (seq),
  actor_citizen_id uuid NOT NULL REFERENCES citizens (id),
  kind             text NOT NULL CHECK (kind IN ('POL_POSITION', 'POL_LOBBY', 'POL_PROPOSE_BILL', 'POL_COLLECT', 'POL_LEAK',
                                                 'POL_THREATEN', 'POL_BETRAY', 'POL_CONSPIRE', 'POL_ORDER_ATTACK', 'POL_TIP')),
  -- Lado do ato: hostil ao governador, de apoio a ele, ou só entre NPCs.
  stance           text NOT NULL CHECK (stance IN ('hostile', 'support', 'neutral')),
  -- Faixa das métricas (§11): support, low (N1–N2), high (N3–N4), severe (N5).
  tier             text NOT NULL CHECK (tier IN ('support', 'low', 'high', 'severe')),
  target_ref       text,
  bill_id          uuid REFERENCES bills (id),
  option           jsonb NOT NULL CHECK (jsonb_typeof(option) = 'object'),
  text             text CHECK (text IS NULL OR length(text) <= 280),
  chosen_by        text NOT NULL CHECK (chosen_by IN ('rules', 'llm')),
  virtual_time     timestamptz NOT NULL,
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS political_acts_actor_idx ON political_acts (actor_citizen_id, virtual_time);
CREATE INDEX IF NOT EXISTS political_acts_virtual_idx ON political_acts (virtual_time);
CREATE INDEX IF NOT EXISTS political_acts_created_idx ON political_acts (created_at);
DROP TRIGGER IF EXISTS political_acts_append_only ON political_acts;
CREATE TRIGGER political_acts_append_only BEFORE UPDATE OR DELETE ON political_acts
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();
