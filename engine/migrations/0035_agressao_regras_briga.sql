-- 0035 — Agressão autônoma, fatia AGR-02 (ADR 0013 §4, §10): regras da briga no motor.
--
-- Cria as tabelas da regra e da cena (`agr_rules_versions`, `aggression_triggers`,
-- `aggression_scenes`, `aggression_evaluations`, `player_down_episodes`) e reescreve o CHECK de
-- `activity_jobs.kind` com a lista INTEIRA, incluindo `agr_eval` e `agr_close`.
--
-- Depende de 0001 (citizens, tasks), 0017 (lw_caused_by_ok) e 0022 (activity_jobs). Não depende
-- de 0033 nem de 0034: tudo é objeto novo, e o único objeto existente que muda
-- (`activity_jobs_kind_check`) é derrubado e recriado com a lista inteira (regra 3 do
-- MIGRATIONS.md), então o resultado é o mesmo aplicada antes ou depois delas. A migração da AGR-04
-- parte desta lista e acrescenta `agr_restitution`.
-- `aggression_scenes.incident_id` não tem FK de propósito: `incidents` é da 0026 e o vínculo
-- entra na AGR-04, que fecha a cena com incidente.
--
-- Não insere nem altera NPC (regra 7 não se aplica).

-- ---------------------------------------------------------------------------
-- Jobs da camada A: lista inteira do CHECK de kind.
-- ---------------------------------------------------------------------------
ALTER TABLE activity_jobs DROP CONSTRAINT IF EXISTS activity_jobs_kind_check;
ALTER TABLE activity_jobs
  ADD CONSTRAINT activity_jobs_kind_check
  CHECK (kind IN ('layer_a', 'layer_b_plan', 'layer_c_step', 'relevance', 'agr_eval', 'agr_close'));

-- ---------------------------------------------------------------------------
-- Versão das regras (pesos e limiares das fórmulas do §4.4, como o rel_rules_versions).
-- ---------------------------------------------------------------------------
CREATE TABLE agr_rules_versions (
  version     smallint PRIMARY KEY,
  config_hash text NOT NULL UNIQUE,
  config      jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Só acréscimo, como as demais tabelas de livro do mundo.
CREATE FUNCTION lw_agr_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: % não é permitido (só acréscimo)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- ---------------------------------------------------------------------------
-- Gatilhos (§4.2). Um por (NPC, evento de origem); o job agr_eval lê todos os gatilhos do NPC
-- desde a última avaliação gravada e usa o de maior P. P em milésimos de ponto.
-- ---------------------------------------------------------------------------
CREATE TABLE aggression_triggers (
  seq             bigserial PRIMARY KEY,
  npc_citizen_id  uuid NOT NULL REFERENCES citizens (id),
  target_ref      text NOT NULL CHECK (target_ref ~ '^(player|citizen):\S'),
  kind            text NOT NULL CHECK (kind IN ('provocation', 'encounter', 'scene_step')),
  event_id        text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  p_milli         integer NOT NULL CHECK (p_milli >= 0),
  virtual_time    timestamptz NOT NULL,
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (npc_citizen_id, event_id)
);
CREATE INDEX aggression_triggers_npc_idx ON aggression_triggers (npc_citizen_id, seq);
CREATE TRIGGER aggression_triggers_no_update_delete BEFORE UPDATE OR DELETE ON aggression_triggers
  FOR EACH ROW EXECUTE FUNCTION lw_agr_append_only();

-- ---------------------------------------------------------------------------
-- Cena (§10). `id` = stableUuid('agr:scene:' || event_id do gatilho que abriu a cena).
-- Muda só por função de serviço do motor (rolls só ganha chaves).
-- ---------------------------------------------------------------------------
CREATE TABLE aggression_scenes (
  id               uuid PRIMARY KEY,
  npc_citizen_id   uuid NOT NULL REFERENCES citizens (id),
  target_ref       text NOT NULL CHECK (target_ref ~ '^(player|citizen):\S'),
  task_id          uuid REFERENCES tasks (id),
  status           text NOT NULL CHECK (status IN ('active', 'closing', 'closed')),
  -- Degrau atual (1 = D1 ameaça verbal ... 5 = D5 arma de fogo) e o mais alto já alcançado.
  step             smallint NOT NULL DEFAULT 1 CHECK (step BETWEEN 1 AND 5),
  max_step         smallint NOT NULL DEFAULT 1 CHECK (max_step BETWEEN 1 AND 5 AND max_step >= step),
  unrestrained     boolean NOT NULL DEFAULT false,
  -- Um sorteio por degrau: {"2": 412, "3": 977} (roll_milli).
  rolls            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rolls) = 'object'),
  outcome          text CHECK (outcome IS NULL OR outcome ~ '^[a-z][a-z0-9_]*$'),
  first_hit_by     text CHECK (first_hit_by IS NULL OR first_hit_by IN ('npc', 'target')),
  hits_dealt       integer NOT NULL DEFAULT 0 CHECK (hits_dealt >= 0),
  hits_taken       integer NOT NULL DEFAULT 0 CHECK (hits_taken >= 0),
  incident_id      uuid,
  started_virtual  timestamptz NOT NULL,
  closed_virtual   timestamptz,
  -- Relógio REAL (os limites de duração, de tempo mínimo por degrau e de intervalo entre cenas
  -- com contato são em tempo real, §4.5).
  started_real     timestamptz NOT NULL,
  step_since_real  timestamptz NOT NULL,
  contact_real     timestamptz,
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  rules_version    smallint NOT NULL REFERENCES agr_rules_versions (version),
  CHECK ((status = 'closed') = (closed_virtual IS NOT NULL)),
  CHECK (step <= max_step)
);
-- No máximo uma cena ativa no mundo (MVP) e uma por NPC sempre (ativa ou em fechamento).
CREATE UNIQUE INDEX aggression_scenes_one_active_world ON aggression_scenes ((true)) WHERE status = 'active';
CREATE UNIQUE INDEX aggression_scenes_one_open_per_npc ON aggression_scenes (npc_citizen_id) WHERE status IN ('active', 'closing');
-- Cooldowns e tetos por janela de tempo.
CREATE INDEX aggression_scenes_npc_idx ON aggression_scenes (npc_citizen_id, started_virtual);
CREATE INDEX aggression_scenes_pair_idx ON aggression_scenes (npc_citizen_id, target_ref, started_virtual);
CREATE INDEX aggression_scenes_started_idx ON aggression_scenes (started_virtual);
CREATE INDEX aggression_scenes_task_idx ON aggression_scenes (task_id) WHERE task_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Avaliação (§4.2–§4.5): só acréscimo. Chave 'agr_eval:<citizen_id>:<event_id>'.
-- ---------------------------------------------------------------------------
CREATE TABLE aggression_evaluations (
  seq             bigserial PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 300),
  npc_citizen_id  uuid NOT NULL REFERENCES citizens (id),
  target_ref      text NOT NULL CHECK (target_ref ~ '^(player|citizen):\S'),
  scene_id        uuid,
  trigger         text NOT NULL CHECK (trigger IN ('provocation', 'encounter', 'scene_step')),
  -- Última linha de aggression_triggers consumida por esta avaliação.
  trigger_seq     bigint NOT NULL,
  inputs          jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
  -- N = I - C em milésimos de ponto.
  net_milli       integer,
  allowed_step    smallint NOT NULL DEFAULT 0 CHECK (allowed_step BETWEEN 0 AND 5),
  roll_milli      integer CHECK (roll_milli IS NULL OR roll_milli BETWEEN 0 AND 999),
  decided_step    smallint NOT NULL DEFAULT 0 CHECK (decided_step BETWEEN 0 AND 5),
  action          text NOT NULL CHECK (action IN ('none', 'start', 'rise', 'hold', 'disengage', 'blocked')),
  blocked_reason  text CHECK (blocked_reason IS NULL OR blocked_reason ~ '^[a-z][a-z0-9_]*$'),
  virtual_time    timestamptz NOT NULL,
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  rules_version   smallint NOT NULL REFERENCES agr_rules_versions (version),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((action = 'blocked') = (blocked_reason IS NOT NULL))
);
CREATE INDEX aggression_evaluations_npc_idx ON aggression_evaluations (npc_citizen_id, trigger_seq);
CREATE INDEX aggression_evaluations_scene_idx ON aggression_evaluations (scene_id) WHERE scene_id IS NOT NULL;
-- /metrics por janela de tempo real (sem count(*) sobre tabela que só cresce), como a 0031.
CREATE INDEX aggression_evaluations_created_brin ON aggression_evaluations USING brin (created_at);
CREATE TRIGGER aggression_evaluations_no_update_delete BEFORE UPDATE OR DELETE ON aggression_evaluations
  FOR EACH ROW EXECUTE FUNCTION lw_agr_append_only();

-- ---------------------------------------------------------------------------
-- Episódio de queda do jogador (§5.1). Só o esquema nesta fatia: o motor da AGR-04 grava; a
-- AGR-02 só lê (um episódio aberto ou recém-encerrado protege o jogador, §4.5).
-- ---------------------------------------------------------------------------
CREATE TABLE player_down_episodes (
  id                   uuid PRIMARY KEY,
  citizenid            text NOT NULL CHECK (length(citizenid) BETWEEN 1 AND 32),
  started_at           timestamptz NOT NULL,
  ended_at             timestamptz,
  last_state           text NOT NULL CHECK (last_state IN ('last_stand', 'dead', 'respawned', 'alive')),
  scene_id             uuid,
  attacker_citizen_id  uuid REFERENCES citizens (id),
  caused_by            text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX player_down_episodes_one_open ON player_down_episodes (citizenid) WHERE ended_at IS NULL;
CREATE INDEX player_down_episodes_recent_idx ON player_down_episodes (citizenid, ended_at);
