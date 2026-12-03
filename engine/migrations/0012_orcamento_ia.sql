-- 0012 — Orçamento de IA persistente (ADR 0004 §10, F2-12), já com os campos de voz do
-- ADR 0005 §4 e o purpose/subteto de plano do ADR 0007 §4.5.
-- Reserva atômica ANTES da chamada; commit com o uso real; release em erro HTTP.
-- Ordem (docs/MIGRATIONS.md, regra 3): só cria tabelas novas e depende só da 0001 (citizens);
-- dá o mesmo resultado em qualquer ordem relativa às demais.

-- Uma linha por chamada (reserva → committed | released).
CREATE TABLE ai_usage (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  citizen_id         uuid REFERENCES citizens (id),
  -- intent/reply/summary (ADR 0004), plan (ADR 0007), stt/tts (ADR 0005)
  purpose            text NOT NULL CHECK (purpose IN ('intent', 'reply', 'summary', 'plan', 'stt', 'tts')),
  model              text NOT NULL CHECK (length(btrim(model)) > 0),
  inbound_event_id   uuid,
  voice_session_id   uuid,
  -- Dia real (custo é real) e dia virtual (métrica do documento §15) da reserva.
  real_day           date NOT NULL,
  virtual_day        date,
  -- Unidade principal da chamada: tokens (LLM), caracteres (TTS) ou ms de áudio (STT).
  unit               text NOT NULL DEFAULT 'tokens' CHECK (unit IN ('tokens', 'chars', 'audio_ms')),
  units_reserved     bigint NOT NULL DEFAULT 0 CHECK (units_reserved >= 0),
  units_used         bigint CHECK (units_used IS NULL OR units_used >= 0),
  reserved_tokens    bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  input_tokens       bigint CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens      bigint CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cache_read_tokens  bigint CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
  cache_write_tokens bigint CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
  -- Custo estimado na reserva e custo efetivamente contabilizado (micro-USD).
  est_cost_micro_usd bigint NOT NULL CHECK (est_cost_micro_usd >= 0),
  cost_micro_usd     bigint CHECK (cost_micro_usd IS NULL OR cost_micro_usd >= 0),
  -- Escopos debitados, na ordem fixa da reserva (commit/release usam a mesma ordem).
  scopes             text[] NOT NULL CHECK (cardinality(scopes) >= 1),
  status             text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'committed', 'released')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  resolved_at        timestamptz,
  CONSTRAINT ai_usage_resolved_shape CHECK ((status = 'reserved') = (resolved_at IS NULL)),
  CONSTRAINT ai_usage_committed_has_cost CHECK (status <> 'committed' OR cost_micro_usd IS NOT NULL)
);

CREATE INDEX ai_usage_open_idx ON ai_usage (created_at) WHERE status = 'reserved';
CREATE INDEX ai_usage_citizen_day_idx ON ai_usage (citizen_id, real_day);
-- ADR 0007 §4.5: retentativa do plano reusa a reserva aberta em vez de reservar de novo.
CREATE UNIQUE INDEX ai_usage_one_open_plan_per_event
  ON ai_usage (inbound_event_id) WHERE purpose = 'plan' AND status IN ('reserved', 'committed');

-- Contadores por escopo e período. A linha nasce no primeiro uso do período (upsert) com o
-- teto copiado do env; 0 = sem teto naquela dimensão.
CREATE TABLE ai_budget_counters (
  scope          text PRIMARY KEY CHECK (
                   scope ~ '^(global|plan:global|voice:global):[0-9]{4}-[0-9]{2}$'
                   OR scope ~ '^npc:[0-9a-f-]{36}:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                   OR scope ~ '^voice:player:[^:\s]+:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                 ),
  cap_tokens     bigint NOT NULL CHECK (cap_tokens >= 0),
  cap_micro_usd  bigint NOT NULL CHECK (cap_micro_usd >= 0),
  used_tokens    bigint NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
  used_micro_usd bigint NOT NULL DEFAULT 0 CHECK (used_micro_usd >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
