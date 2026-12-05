-- Diretor político, fatia DIR-04 (ADR 0015 §13, migração B, só a parte das conspirações):
--
-- - conspiracies: a conspiração contra o governador jogador (POL_CONSPIRE, §6.1). Uma ativa no mundo
--   (`forming`, `armed` ou `contracted`; índice parcial). Muda só pelas funções de serviço
--   (domain/politics/conspiracy.ts), sempre com a linha da mudança em conspiracy_events na mesma
--   transação. O id é estável: stableUuid('dir:conspiracy:' || ato que a formou);
-- - conspiracy_members: o líder e quem aceitou o convite (`joined_by_act` = o ato do convite);
-- - conspiracy_events: o histórico (formada, aceite, recusa, armada, aviso de inteligência,
--   abortada), só acréscimo, com o motivo em `detail` e a causa em `caused_by`.
--
-- Fica para a DIR-05 (atentado): `aggression_triggers.kind` com `contract` e o crime `conspiracy` em
-- lw_justice_crime_ok. As colunas `executor_citizen_id` e `scene_id` já nascem aqui (nulas) para a
-- tabela não mudar de forma; nenhuma regra desta fatia as escreve.
--
-- O canal `gov_security` de npc_proactive_messages já passa pelo CHECK da 0048. Não insere NPC.
-- Depende da 0033 (lw_gov_append_only) e da 0056 (political_acts).

CREATE TABLE IF NOT EXISTS conspiracies (
  id                  uuid PRIMARY KEY,
  leader_citizen_id   uuid NOT NULL REFERENCES citizens (id),
  target_ref          text NOT NULL CHECK (target_ref ~ '^citizen:[0-9a-f-]{36}$'),
  status              text NOT NULL CHECK (status IN ('forming', 'armed', 'contracted', 'executed', 'aborted', 'exposed')),
  -- Hora virtual da transição para `armed` (dois ou mais membros).
  armed_at            timestamptz,
  -- Hora REAL do último aviso de inteligência registrado (o N5 confere a entrega na outbox).
  warning_sent_at     timestamptz,
  -- Avisos de inteligência já mandados (o n do assunto `conspiracy:<id>:<n>`).
  warnings            smallint NOT NULL DEFAULT 0 CHECK (warnings >= 0),
  executor_citizen_id uuid REFERENCES citizens (id),
  scene_id            uuid,
  -- Fim: por que acabou (`aborted`: motivo do líder caiu; os outros são da DIR-05).
  ended_reason        text CHECK (ended_reason IS NULL OR ended_reason ~ '^[a-z][a-z_]{0,31}$'),
  ended_virtual       timestamptz,
  formed_by_act       uuid NOT NULL UNIQUE REFERENCES political_acts (id),
  caused_by           text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual     timestamptz NOT NULL,
  updated_virtual     timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'forming' OR status IN ('aborted', 'exposed') OR armed_at IS NOT NULL),
  CHECK ((status IN ('executed', 'aborted', 'exposed')) = (ended_virtual IS NOT NULL))
);
-- Uma conspiração ativa no mundo (§8.3): a segunda espera.
CREATE UNIQUE INDEX IF NOT EXISTS conspiracies_one_active ON conspiracies ((true)) WHERE status IN ('forming', 'armed', 'contracted');
-- Teto de uma a cada LW_DIR_CONSPIRACY_GAP_D dias virtuais (§19): a mais nova pela hora virtual.
CREATE INDEX IF NOT EXISTS conspiracies_created_idx ON conspiracies (created_virtual);
CREATE INDEX IF NOT EXISTS conspiracies_leader_idx ON conspiracies (leader_citizen_id);

-- Identidade imutável e fim sem volta: o que muda é status, armed_at, avisos e fim.
CREATE OR REPLACE FUNCTION lw_conspiracies_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'conspiracies: linha % não pode ser apagada', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.id, NEW.leader_citizen_id, NEW.target_ref, NEW.formed_by_act, NEW.caused_by, NEW.created_virtual)
     IS DISTINCT FROM (OLD.id, OLD.leader_citizen_id, OLD.target_ref, OLD.formed_by_act, OLD.caused_by, OLD.created_virtual) THEN
    RAISE EXCEPTION 'conspiracies: identidade da conspiração % é imutável', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('executed', 'aborted', 'exposed') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'conspiracies: conspiração % já terminou (%)', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.warnings < OLD.warnings THEN
    RAISE EXCEPTION 'conspiracies: contagem de avisos só cresce (%)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS conspiracies_guard ON conspiracies;
CREATE TRIGGER conspiracies_guard BEFORE UPDATE OR DELETE ON conspiracies
  FOR EACH ROW EXECUTE FUNCTION lw_conspiracies_guard();

CREATE TABLE IF NOT EXISTS conspiracy_members (
  conspiracy_id  uuid NOT NULL REFERENCES conspiracies (id),
  citizen_id     uuid NOT NULL REFERENCES citizens (id),
  role           text NOT NULL CHECK (role IN ('leader', 'member')),
  -- O ato que pôs o membro: o POL_CONSPIRE (o líder e quem aceitou o convite dele).
  joined_by_act  uuid NOT NULL REFERENCES political_acts (id),
  joined_virtual timestamptz NOT NULL,
  left_at        timestamptz,
  caused_by      text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conspiracy_id, citizen_id)
);
CREATE INDEX IF NOT EXISTS conspiracy_members_citizen_idx ON conspiracy_members (citizen_id);

CREATE TABLE IF NOT EXISTS conspiracy_events (
  seq           bigserial PRIMARY KEY,
  conspiracy_id uuid NOT NULL REFERENCES conspiracies (id),
  kind          text NOT NULL CHECK (kind IN ('formed', 'joined', 'refused', 'armed', 'warning', 'aborted')),
  citizen_id    uuid REFERENCES citizens (id),
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  virtual_time  timestamptz NOT NULL,
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Um aceite ou uma recusa por convidado; um 'formed', um 'armed' e um 'aborted' por conspiração.
CREATE UNIQUE INDEX IF NOT EXISTS conspiracy_events_once ON conspiracy_events (conspiracy_id, kind, coalesce(citizen_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE kind IN ('formed', 'joined', 'refused', 'armed', 'aborted');
CREATE INDEX IF NOT EXISTS conspiracy_events_conspiracy_idx ON conspiracy_events (conspiracy_id, seq);
DROP TRIGGER IF EXISTS conspiracy_events_append_only ON conspiracy_events;
CREATE TRIGGER conspiracy_events_append_only BEFORE UPDATE OR DELETE ON conspiracy_events
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();
