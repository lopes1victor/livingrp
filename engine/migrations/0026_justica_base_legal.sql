-- 0026: justiça, etapa 1 do ADR 0009 (§3, §10, §13 item 1): base legal da prisão.
--
-- Ocorrências (verdade privada do motor), percepções com fonte, casos, evidências, mandados,
-- flagrantes e as versões das regras (justice_rules). As tabelas da operação policial, da
-- captura e da custódia (police_operations, capture_attempts, custody_slots, custody,
-- custody_arrests, prison_visits) e os tipos de tarefa policiais em tasks_movement_types ficam
-- para a migração da etapa 2 (BACKLOG).
--
-- Depende de 0001 (citizens), 0003 (places), 0017 (lw_caused_by_ok) e 0023 (places.kind com a
-- lista inteira). Regra 3 do MIGRATIONS.md: só cria objetos novos e reescreve o CHECK de
-- places.kind com a MESMA lista inteira da 0023, então o resultado é o mesmo em qualquer ordem
-- relativa às migrações 0023 e 0027–0032 (nenhuma delas toca estes objetos). Não insere nem
-- altera NPC (regra 7 não se aplica).

-- ---------------------------------------------------------------------------
-- 1. places.kind: lista INTEIRA, igual à da 0023 (ADR 0009 §10)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  bad text;
BEGIN
  SELECT kind INTO bad FROM places
   WHERE kind NOT IN ('residence', 'government', 'workplace', 'parking', 'commercial', 'landmark', 'other',
                      'shelter', 'police_station', 'prison')
   LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '0026: lugar com tipo % fora da lista de places.kind', bad;
  END IF;
END
$$;
ALTER TABLE places DROP CONSTRAINT IF EXISTS places_kind_check;
ALTER TABLE places ADD CONSTRAINT places_kind_check
  CHECK (kind IN ('residence', 'government', 'workplace', 'parking', 'commercial', 'landmark', 'other',
                  'shelter', 'police_station', 'prison'));

-- ---------------------------------------------------------------------------
-- 2. Regras versionadas (pesos, limiares, janelas). A IA não altera nada disso.
-- ---------------------------------------------------------------------------
CREATE TABLE justice_rules (
  version     smallint PRIMARY KEY CHECK (version >= 1),
  config_hash text NOT NULL UNIQUE CHECK (config_hash ~ '^[0-9a-f]{16,64}$'),
  config      jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION lw_justice_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% é só de acréscimo (% recusado)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$;

-- Uma versão gravada nunca muda: o replay das decisões depende dela.
CREATE TRIGGER justice_rules_no_update_delete BEFORE UPDATE OR DELETE ON justice_rules
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();
CREATE TRIGGER justice_rules_no_truncate BEFORE TRUNCATE ON justice_rules
  FOR EACH STATEMENT EXECUTE FUNCTION lw_justice_append_only();

-- Lista fechada dos crimes (gravidade, ADR 0009 §3.3).
CREATE FUNCTION lw_justice_crime_ok(c text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT c IN ('theft', 'robbery', 'assault', 'kidnapping', 'attempted_homicide', 'homicide',
               'corruption', 'abuse_of_power', 'escape')
$$;

-- ---------------------------------------------------------------------------
-- 3. Ocorrência: a VERDADE do fato (quem fez, onde, quando). Privada do motor: nenhuma regra
--    policial lê a autoria daqui; o que a polícia sabe vem das percepções.
-- ---------------------------------------------------------------------------
CREATE TABLE incidents (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key        text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  crime                  text NOT NULL CHECK (lw_justice_crime_ok(crime)),
  perpetrator_citizen_id uuid NOT NULL REFERENCES citizens (id),
  victim_citizen_id      uuid REFERENCES citizens (id),
  place_id               uuid REFERENCES places (id),
  x                      double precision NOT NULL CHECK (abs(x) < 10000),
  y                      double precision NOT NULL CHECK (abs(y) < 10000),
  z                      double precision NOT NULL CHECK (abs(z) < 3000),
  occurred_at_virtual    timestamptz NOT NULL,
  caused_by              text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (victim_citizen_id IS NULL OR victim_citizen_id <> perpetrator_citizen_id)
);
CREATE INDEX incidents_occurred_idx ON incidents (occurred_at_virtual);
CREATE TRIGGER incidents_no_update_delete BEFORE UPDATE OR DELETE ON incidents
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();
CREATE TRIGGER incidents_no_truncate BEFORE TRUNCATE ON incidents
  FOR EACH STATEMENT EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 4. Percepção: alguém percebeu a ocorrência (ADR 0009 §3.2). `identified_citizen_id` é quem o
--    observador reconheceu como autor (NULL = não reconheceu). `source_citizen_id` é quem contou
--    (canais told/informant). `memory_id` é a memória com fonte criada no observador NPC (sem FK:
--    a memória pode ser arquivada; a percepção é histórico).
-- ---------------------------------------------------------------------------
CREATE TABLE perceptions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key       text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  incident_id           uuid NOT NULL REFERENCES incidents (id),
  observer_citizen_id   uuid NOT NULL REFERENCES citizens (id),
  channel               text NOT NULL CHECK (channel IN ('witnessed', 'camera', 'informant', 'told')),
  identified_citizen_id uuid REFERENCES citizens (id),
  confidence            smallint NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  source_citizen_id     uuid REFERENCES citizens (id),
  memory_id             uuid,
  perceived_at_virtual  timestamptz NOT NULL,
  caused_by             text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  rules_version         smallint NOT NULL REFERENCES justice_rules (version),
  created_at            timestamptz NOT NULL DEFAULT now(),
  -- Informante sempre tem quem contou; 'told' pode vir de fonte desconhecida (boato, denúncia
  -- de quem não estava lá); quem viu ou filmou não tem fonte.
  CHECK (channel <> 'informant' OR source_citizen_id IS NOT NULL),
  CHECK (source_citizen_id IS NULL OR channel IN ('told', 'informant')),
  CHECK (source_citizen_id IS NULL OR source_citizen_id <> observer_citizen_id)
);
CREATE INDEX perceptions_incident_idx ON perceptions (incident_id, perceived_at_virtual);
CREATE INDEX perceptions_identified_idx ON perceptions (identified_citizen_id) WHERE identified_citizen_id IS NOT NULL;
CREATE TRIGGER perceptions_no_update_delete BEFORE UPDATE OR DELETE ON perceptions
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();
CREATE TRIGGER perceptions_no_truncate BEFORE TRUNCATE ON perceptions
  FOR EACH STATEMENT EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 5. Caso: aberto quando a notícia do crime chega a uma instituição. Um caso por ocorrência.
--    O estado muda só por função de serviço, com evento de caused_by na mesma transação.
-- ---------------------------------------------------------------------------
CREATE TABLE legal_cases (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id           uuid NOT NULL UNIQUE REFERENCES incidents (id),
  crime                 text NOT NULL CHECK (lw_justice_crime_ok(crime)),
  opened_by_institution text NOT NULL CHECK (opened_by_institution IN ('police', 'prosecution')),
  status                text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'charged', 'tried', 'closed', 'archived')),
  opened_at_virtual     timestamptz NOT NULL,
  status_at_virtual     timestamptz NOT NULL,
  caused_by             text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER legal_cases_updated_at BEFORE UPDATE ON legal_cases
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

-- Evidência: a percepção que chegou ao caso, com o peso calculado na entrada (só acréscimo).
CREATE TABLE case_evidence (
  id                bigserial PRIMARY KEY,
  case_id           uuid NOT NULL REFERENCES legal_cases (id),
  perception_id     uuid NOT NULL REFERENCES perceptions (id),
  reported_to       text NOT NULL CHECK (reported_to IN ('police', 'prosecution')),
  weight            smallint NOT NULL CHECK (weight BETWEEN 0 AND 1000),
  rules_version     smallint NOT NULL REFERENCES justice_rules (version),
  added_at_virtual  timestamptz NOT NULL,
  caused_by         text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (case_id, perception_id)
);
CREATE INDEX case_evidence_perception_idx ON case_evidence (perception_id);
CREATE TRIGGER case_evidence_no_update_delete BEFORE UPDATE OR DELETE ON case_evidence
  FOR EACH ROW EXECUTE FUNCTION lw_justice_append_only();
CREATE TRIGGER case_evidence_no_truncate BEFORE TRUNCATE ON case_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION lw_justice_append_only();

-- ---------------------------------------------------------------------------
-- 6. Mandado de prisão (§3.4). Decidido por regra: entradas e versão da regra gravadas.
-- ---------------------------------------------------------------------------
CREATE TABLE warrants (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key          text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  case_id                  uuid NOT NULL REFERENCES legal_cases (id),
  target_citizen_id        uuid NOT NULL REFERENCES citizens (id),
  requested_by_institution text NOT NULL CHECK (requested_by_institution IN ('police', 'prosecution')),
  requested_by_citizen_id  uuid REFERENCES citizens (id),
  status                   text NOT NULL DEFAULT 'requested'
                             CHECK (status IN ('requested', 'granted', 'denied', 'served', 'expired', 'revoked')),
  requested_at_virtual     timestamptz NOT NULL,
  decided_at_virtual       timestamptz,
  judge_citizen_id         uuid REFERENCES citizens (id),
  decision_inputs          jsonb CHECK (decision_inputs IS NULL OR jsonb_typeof(decision_inputs) = 'object'),
  rules_version            smallint REFERENCES justice_rules (version),
  expires_at_virtual       timestamptz,
  caused_by                text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  decided_by               text CHECK (decided_by IS NULL OR lw_caused_by_ok(decided_by)),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'requested') = (decided_at_virtual IS NULL)),
  CHECK (status = 'requested' OR (decision_inputs IS NOT NULL AND rules_version IS NOT NULL AND decided_by IS NOT NULL)),
  CHECK ((status IN ('granted', 'served', 'expired', 'revoked')) = (expires_at_virtual IS NOT NULL)),
  CHECK (expires_at_virtual IS NULL OR expires_at_virtual > decided_at_virtual)
);
-- Um pedido aberto ou mandado concedido por alvo e caso.
CREATE UNIQUE INDEX warrants_one_live_per_case_target ON warrants (case_id, target_citizen_id)
  WHERE status IN ('requested', 'granted');
-- Base legal do alvo (Validator, R17).
CREATE INDEX warrants_target_granted_idx ON warrants (target_citizen_id, expires_at_virtual) WHERE status = 'granted';
CREATE TRIGGER warrants_updated_at BEFORE UPDATE ON warrants
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

-- ---------------------------------------------------------------------------
-- 7. Flagrante (§3.5): nasce de uma percepção que identificou o autor, de policial ou de quem
--    acionou a polícia dentro da janela. A janela é congelada na criação.
-- ---------------------------------------------------------------------------
CREATE TABLE flagrante_records (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  perception_id          uuid NOT NULL UNIQUE REFERENCES perceptions (id),
  incident_id            uuid NOT NULL REFERENCES incidents (id),
  case_id                uuid NOT NULL REFERENCES legal_cases (id),
  target_citizen_id      uuid NOT NULL REFERENCES citizens (id),
  observer_citizen_id    uuid NOT NULL REFERENCES citizens (id),
  observer_is_police     boolean NOT NULL,
  status                 text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'used')),
  perceived_at_virtual   timestamptz NOT NULL,
  window_ends_at_virtual timestamptz NOT NULL,
  opened_at_virtual      timestamptz NOT NULL,
  rules_version          smallint NOT NULL REFERENCES justice_rules (version),
  caused_by              text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (window_ends_at_virtual > perceived_at_virtual),
  CHECK (opened_at_virtual >= perceived_at_virtual AND opened_at_virtual <= window_ends_at_virtual)
);
CREATE INDEX flagrante_records_target_idx ON flagrante_records (target_citizen_id, window_ends_at_virtual) WHERE status = 'open';
