-- 0028: temperamento, relações e carma (ADR 0010, F4-05/F4-06).
--
-- Livro só de acréscimo dos pares (relationship_entries) com cache reconstruível
-- (relationship_state), atos sociais registrados (social_acts), carma (karma_entries),
-- compromissos tipados (commitments/commitment_events, usados pela parte 2 do F4-05), a versão
-- das regras do replay (rel_rules_versions) e o peso moral das memórias.
--
-- Depende de 0001 (citizens, memories), 0003, 0010, 0011 (memories.subject_ref/caused_by),
-- 0015, 0017 (lw_caused_by_ok) e 0025. Não insere nem altera NPC (regra 7 não se aplica) e dá o
-- mesmo resultado em qualquer ordem relativa às migrações 0026 e 0027.

-- ---------------------------------------------------------------------------
-- Versões das regras do replay: meias-vidas e versão do temperamento (hash da configuração).
-- ---------------------------------------------------------------------------
CREATE TABLE rel_rules_versions (
  version     smallint PRIMARY KEY CHECK (version >= 1),
  config_hash text NOT NULL UNIQUE CHECK (config_hash ~ '^[0-9a-f]{16,64}$'),
  config      jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION lw_rel_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% é só de acréscimo (% recusado)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$;

-- ---------------------------------------------------------------------------
-- Livro dos pares: como o sujeito (sempre NPC) se sente sobre o objeto. Deltas em milésimos,
-- JÁ multiplicados pelo temperamento. A ordem do replay é `seq` (gravado sob a trava do par).
-- ---------------------------------------------------------------------------
CREATE TABLE relationship_entries (
  seq             bigserial PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  subject_id      uuid NOT NULL REFERENCES citizens (id),
  object_id       uuid NOT NULL REFERENCES citizens (id),
  kind            text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*$'),
  source          text NOT NULL CHECK (source IN ('speech', 'economy', 'task', 'commitment', 'prune', 'rebase')),
  d_affection     integer NOT NULL DEFAULT 0,
  d_trust         integer NOT NULL DEFAULT 0,
  d_anger         integer NOT NULL DEFAULT 0,
  d_grudge        integer NOT NULL DEFAULT 0,
  -- Traços efetivos (1ª entrada do par, rebase, prune) e resíduo (prune).
  params          jsonb CHECK (params IS NULL OR jsonb_typeof(params) = 'object'),
  applied_virtual timestamptz NOT NULL,
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  rules_version   smallint NOT NULL REFERENCES rel_rules_versions (version),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (subject_id <> object_id),
  CHECK (kind NOT IN ('prune', 'rebase') OR (params ? 'temperament'))
);
CREATE INDEX relationship_entries_pair_idx ON relationship_entries (subject_id, object_id, seq);
-- Fila derivada dos eventos (consumidor pós-COMMIT) e exclusão de memórias já contadas no par.
CREATE INDEX relationship_entries_cause_idx ON relationship_entries (caused_by);
CREATE TRIGGER relationship_entries_no_update_delete BEFORE UPDATE OR DELETE ON relationship_entries
  FOR EACH ROW EXECUTE FUNCTION lw_rel_append_only();
CREATE TRIGGER relationship_entries_no_truncate BEFORE TRUNCATE ON relationship_entries
  FOR EACH STATEMENT EXECUTE FUNCTION lw_rel_append_only();

-- Cache reconstruível do par (rebuild a partir da última 'prune').
CREATE TABLE relationship_state (
  subject_id               uuid NOT NULL REFERENCES citizens (id),
  object_id                uuid NOT NULL REFERENCES citizens (id),
  affection                integer NOT NULL DEFAULT 0 CHECK (affection BETWEEN -100000 AND 100000),
  trust                    integer NOT NULL DEFAULT 0 CHECK (trust BETWEEN -100000 AND 100000),
  anger                    integer NOT NULL DEFAULT 0 CHECK (anger BETWEEN 0 AND 100000),
  grudge                   integer NOT NULL DEFAULT 0 CHECK (grudge BETWEEN 0 AND 100000),
  -- Traços em vigor para o esfriamento deste par (mudam só por entrada 'rebase').
  temperament              jsonb CHECK (temperament IS NULL OR jsonb_typeof(temperament) = 'object'),
  as_of_virtual            timestamptz,
  last_seq                 bigint,
  interactions             integer NOT NULL DEFAULT 0 CHECK (interactions >= 0),
  last_interaction_virtual timestamptz,
  PRIMARY KEY (subject_id, object_id),
  CHECK (subject_id <> object_id)
);
CREATE INDEX relationship_state_prune_idx ON relationship_state (subject_id, last_interaction_virtual);

-- ---------------------------------------------------------------------------
-- Atos sociais e políticos classificados (só acréscimo). Sem o texto da mensagem.
-- Uma linha com status 'awaiting_confirmation' é a pendência da pergunta de confirmação.
-- ---------------------------------------------------------------------------
CREATE TABLE social_acts (
  id                 bigserial PRIMARY KEY,
  idempotency_key    text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  inbound_event_id   uuid NOT NULL,
  speaker_id         uuid NOT NULL REFERENCES citizens (id),
  target_id          uuid NOT NULL REFERENCES citizens (id),
  act                text NOT NULL CHECK (act IN ('insult', 'praise', 'threat', 'apology', 'thanks', 'promise', 'ask_support',
                                                  'offer_appointment', 'offer_amendment', 'offer_bribe', 'pressure_arrest', 'ask_favor')),
  n                  smallint NOT NULL CHECK (n BETWEEN 0 AND 9),
  intensity_proposed smallint NOT NULL CHECK (intensity_proposed BETWEEN 1 AND 3),
  -- Intensidade que mexeu no par (0 = nada).
  intensity_applied  smallint NOT NULL CHECK (intensity_applied BETWEEN 0 AND 3),
  confirmed          boolean NOT NULL,
  confirmed_via      text CHECK (confirmed_via IN ('lexicon', 'pattern', 'question')),
  status             text NOT NULL CHECK (status IN ('applied', 'registered', 'awaiting_confirmation')),
  rejected_reason    text CHECK (rejected_reason ~ '^[a-z][a-z0-9_]*$'),
  object             jsonb CHECK (object IS NULL OR jsonb_typeof(object) = 'object'),
  -- Ato original confirmado por esta linha (via 'question').
  confirms_act_id    bigint REFERENCES social_acts (id),
  parser             text NOT NULL CHECK (parser IN ('rules', 'llm')),
  lexicon_version    text NOT NULL,
  applied_virtual    timestamptz NOT NULL,
  caused_by          text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (confirmed = (confirmed_via IS NOT NULL)),
  CHECK (status <> 'applied' OR confirmed OR act IN ('insult', 'praise', 'threat', 'apology', 'thanks'))
);
CREATE INDEX social_acts_window_idx ON social_acts (speaker_id, target_id, act, applied_virtual);
CREATE INDEX social_acts_pending_idx ON social_acts (target_id, speaker_id, id) WHERE status = 'awaiting_confirmation';
CREATE UNIQUE INDEX social_acts_confirms_once ON social_acts (confirms_act_id) WHERE confirms_act_id IS NOT NULL;
CREATE TRIGGER social_acts_no_update_delete BEFORE UPDATE OR DELETE ON social_acts
  FOR EACH ROW EXECUTE FUNCTION lw_rel_append_only();
CREATE TRIGGER social_acts_no_truncate BEFORE TRUNCATE ON social_acts
  FOR EACH STATEMENT EXECUTE FUNCTION lw_rel_append_only();

-- ---------------------------------------------------------------------------
-- Carma (interno): ninguém lê o carma de outro (ADR 0010 §7.1).
-- ---------------------------------------------------------------------------
CREATE TABLE karma_entries (
  seq             bigserial PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  actor_id        uuid NOT NULL REFERENCES citizens (id),
  kind            text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*$'),
  weight          smallint NOT NULL CHECK (weight BETWEEN -100 AND 100 AND weight <> 0),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time    timestamptz NOT NULL,
  rules_version   smallint NOT NULL REFERENCES rel_rules_versions (version),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX karma_entries_actor_idx ON karma_entries (actor_id, virtual_time);
CREATE TRIGGER karma_entries_no_update_delete BEFORE UPDATE OR DELETE ON karma_entries
  FOR EACH ROW EXECUTE FUNCTION lw_rel_append_only();
CREATE TRIGGER karma_entries_no_truncate BEFORE TRUNCATE ON karma_entries
  FOR EACH STATEMENT EXECUTE FUNCTION lw_rel_append_only();

-- ---------------------------------------------------------------------------
-- Compromissos tipados (ADR 0010 §6). O status muda só por commitment_events.
-- ---------------------------------------------------------------------------
CREATE TABLE commitments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  creditor_ref     text NOT NULL CHECK (creditor_ref ~ '^citizen:[0-9a-f-]{36}$'),
  debtor_ref       text NOT NULL CHECK (debtor_ref ~ '^citizen:[0-9a-f-]{36}$'),
  object           jsonb NOT NULL CHECK (jsonb_typeof(object) = 'object' AND object ? 'kind'),
  deadline_virtual timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'kept', 'broken', 'cancelled')),
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual  timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (creditor_ref <> debtor_ref)
);
CREATE INDEX commitments_deadline_open_idx ON commitments (deadline_virtual) WHERE status = 'open';

CREATE TABLE commitment_events (
  seq           bigserial PRIMARY KEY,
  commitment_id uuid NOT NULL REFERENCES commitments (id),
  status        text NOT NULL CHECK (status IN ('kept', 'broken', 'cancelled')),
  verified_by   text NOT NULL CHECK (lw_caused_by_ok(verified_by)),
  virtual_time  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (commitment_id)
);
CREATE TRIGGER commitment_events_no_update_delete BEFORE UPDATE OR DELETE ON commitment_events
  FOR EACH ROW EXECUTE FUNCTION lw_rel_append_only();

-- ---------------------------------------------------------------------------
-- Peso moral das memórias (unidade do carma) e índice parcial da reputação conhecida (§7.2).
-- ---------------------------------------------------------------------------
ALTER TABLE memories ADD COLUMN IF NOT EXISTS moral_weight smallint NOT NULL DEFAULT 0 CHECK (moral_weight BETWEEN -100 AND 100);
CREATE INDEX IF NOT EXISTS memories_moral_idx ON memories (citizen_id, subject_ref) WHERE moral_weight <> 0;
