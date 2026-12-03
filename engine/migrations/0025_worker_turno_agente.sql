-- 0025: worker de turno do agente (ADR 0004 §4.1 e §4.5; pendência do C3, PER-04).
--
-- O turno do agente sai da transação do evento. A fila é reconstruível a partir de
-- world_events: um phone.message.inbound está pendente enquanto não tem decisão
-- (agent_decisions.inbound_event_id) nem marcador terminal (agent.inbound_ignored ou
-- agent.turn_failed com caused_by = 'event:<id>'). A resposta sai numa 2ª transação,
-- idempotente pela chave 'decision:<id>:reply'; replied_at IS NULL com reply_target preenchido
-- marca a decisão cuja resposta ainda não foi enfileirada (o worker a recompõe da decisão
-- gravada, sem reparsear). Decisões sem destinatário (plano da camada B, 0022) nunca ficam
-- pendentes de resposta.
--
-- Só acrescenta colunas e índices: dá o mesmo resultado em qualquer ordem relativa às
-- migrações posteriores à 0010.

ALTER TABLE agent_decisions
  -- Decision completa do Validator: o que a resposta descreve (recomposição sem reparsear).
  ADD COLUMN IF NOT EXISTS decision     jsonb CHECK (decision IS NULL OR jsonb_typeof(decision) = 'object'),
  -- Para quem e como responder (números, citizenid do jogador, rótulos). NULL = sem resposta.
  ADD COLUMN IF NOT EXISTS reply_target jsonb CHECK (reply_target IS NULL OR jsonb_typeof(reply_target) = 'object'),
  -- Quando a resposta foi enfileirada (ou dada como desnecessária). NULL = pendente.
  ADD COLUMN IF NOT EXISTS replied_at   timestamptz;

-- Decisões anteriores a esta migração gravaram a resposta na mesma transação da decisão.
UPDATE agent_decisions SET replied_at = created_at WHERE replied_at IS NULL;

CREATE INDEX IF NOT EXISTS agent_decisions_reply_pending_idx
  ON agent_decisions (created_at, id) WHERE replied_at IS NULL AND reply_target IS NOT NULL;

-- Fila por janela de recepção (varredura do worker) e por número do NPC (ordem por cidadão).
CREATE INDEX IF NOT EXISTS world_events_inbound_received_idx
  ON world_events (received_at, ingest_seq) WHERE type = 'phone.message.inbound';
CREATE INDEX IF NOT EXISTS world_events_inbound_lane_idx
  ON world_events ((payload->>'to_number'), ingest_seq) WHERE type = 'phone.message.inbound';

-- Marcadores terminais do turno (anti-join da fila).
CREATE INDEX IF NOT EXISTS world_events_agent_marker_idx
  ON world_events (caused_by) WHERE type IN ('agent.inbound_ignored', 'agent.turn_failed');
