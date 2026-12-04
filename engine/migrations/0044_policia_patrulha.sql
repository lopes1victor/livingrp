-- 0044 — Polícia física, Leva 1: viatura NPC que patrulha perto do jogador e aborda um alvo
-- (extensão `patrol` do contrato: npc.patrol e npc.stop_target).
--
-- Reaproveita a etapa 2 da justiça (0034): a lista de tipos de deslocamento de tasks (a 0034 já
-- traz POLICE_SEARCH, POLICE_APPROACH...) ganha PATROL e STOP_TARGET, e o policial continua sendo
-- quem tem ocupação policial vigente (mesma regra de availableOfficers). A patrulha não abre
-- police_operations: ela não tem base legal nem alvo. A abordagem é uma ordem solta do motor
-- (admin/teste nesta leva); a Leva 2 pendura a operação, a decisão de obedecer e a perseguição.
--
-- police_patrol_rules: quantas viaturas pela verba de segurança da semana (só acréscimo; vale a
--   linha de maior id): clamp(floor(verba / custo de referência por viatura), mínimo, máximo).
-- police_patrol_units: uma viatura em serviço (policial + carro), ligada ao jogador perto do qual
--   patrulha. O id da unidade vai como task_id nos comandos físicos dela; a tarefa (tasks, PATROL
--   ou STOP_TARGET, is_movement) marca o corpo do policial ocupado ("um lugar por vez").
-- police_stops: ordem de abordagem (alvo = cidadão, jogador ou posição) e o desfecho físico
--   (stopped, target_fled, lost_sight; ou failed/cancelled).
-- police_patrol_transitions: cada passo da unidade e da abordagem (só acréscimo).
--
-- Depende de 0001 (citizens, tasks, bridge_commands), 0003 (vehicles), 0007/0019 (admin_actions),
-- 0010/0034 (tasks_movement_types), 0017 (lw_caused_by_ok), 0033 (lw_gov_append_only) e 0039
-- (CHECK bridge_commands_known_type). Fora os três CHECKs recriados no fim, só objetos novos.

CREATE TABLE police_patrol_rules (
  id                  bigserial PRIMARY KEY,
  cents_per_car       bigint NOT NULL CHECK (cents_per_car > 0),
  min_cars            smallint NOT NULL CHECK (min_cars BETWEEN 0 AND 6),
  max_cars            smallint NOT NULL CHECK (max_cars BETWEEN 0 AND 6),
  patrol_radius_m     smallint NOT NULL DEFAULT 250 CHECK (patrol_radius_m BETWEEN 80 AND 400),
  caused_by           text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (max_cars >= min_cars)
);
CREATE TRIGGER police_patrol_rules_append_only BEFORE UPDATE OR DELETE ON police_patrol_rules
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

CREATE TABLE police_patrol_units (
  id                 uuid PRIMARY KEY,
  officer_citizen_id uuid NOT NULL REFERENCES citizens (id),
  vehicle_id         uuid NOT NULL REFERENCES vehicles (id),
  -- citizenid do Qbox do jogador perto do qual a viatura patrulha (relevant_citizenid).
  player_citizenid   text NOT NULL CHECK (player_citizenid ~ '^[A-Za-z0-9]{1,32}$'),
  slot               smallint NOT NULL CHECK (slot BETWEEN 1 AND 6),
  rules_id           bigint NOT NULL REFERENCES police_patrol_rules (id),
  week               text NOT NULL CHECK (week ~ '^\d{4}-W\d{2}$'),
  budget_cents       bigint NOT NULL CHECK (budget_cents >= 0),
  status             text NOT NULL CHECK (status IN (
                       'planned', 'materialize_sent', 'materialized', 'patrol_sent', 'patrol_ended',
                       'stop_sent', 'stop_ended', 'dismiss_sent', 'gone', 'lost')),
  task_id            uuid NULL REFERENCES tasks (id),
  route_center       jsonb NULL CHECK (route_center IS NULL OR jsonb_typeof(route_center) = 'object'),
  cmd_key            text NULL,
  step               integer NOT NULL DEFAULT 0 CHECK (step >= 0),
  last_detail        text NULL,
  end_reason         text NULL,
  caused_by          text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual    timestamptz NOT NULL,
  ended_virtual      timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('gone', 'lost')) = (ended_virtual IS NOT NULL))
);
-- Um policial (e um carro) em no máximo uma viatura viva; um slot vivo por jogador.
CREATE UNIQUE INDEX police_patrol_units_one_live_officer ON police_patrol_units (officer_citizen_id)
  WHERE status NOT IN ('gone', 'lost');
CREATE UNIQUE INDEX police_patrol_units_one_live_vehicle ON police_patrol_units (vehicle_id)
  WHERE status NOT IN ('gone', 'lost');
CREATE UNIQUE INDEX police_patrol_units_one_live_slot ON police_patrol_units (player_citizenid, slot)
  WHERE status NOT IN ('gone', 'lost');
CREATE UNIQUE INDEX police_patrol_units_cmd_key ON police_patrol_units (cmd_key) WHERE cmd_key IS NOT NULL;
-- Filtro de policial livre (src/domain/police/availability.ts): viatura viva ou lost recente do PM.
CREATE INDEX police_patrol_units_officer_status_idx ON police_patrol_units (officer_citizen_id, status, updated_at);

CREATE TABLE police_stops (
  id                 uuid PRIMARY KEY,
  unit_id            uuid NOT NULL REFERENCES police_patrol_units (id),
  officer_citizen_id uuid NOT NULL REFERENCES citizens (id),
  task_id            uuid NULL REFERENCES tasks (id),
  target_kind        text NOT NULL CHECK (target_kind IN ('citizen', 'player', 'position')),
  target_citizen_id  uuid NULL REFERENCES citizens (id),
  target_citizenid   text NULL CHECK (target_citizenid IS NULL OR target_citizenid ~ '^[A-Za-z0-9]{1,32}$'),
  target_coords      jsonb NULL CHECK (target_coords IS NULL OR jsonb_typeof(target_coords) = 'object'),
  state              text NOT NULL CHECK (state IN ('ordered', 'sent', 'stopped', 'target_fled', 'lost_sight', 'failed', 'cancelled')),
  detail             text NULL,
  result             jsonb NULL CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  -- Quem mandou (admin:<operador>, test:..., e na Leva 2 a operação/decisão).
  caused_by          text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  request_key        text NOT NULL UNIQUE CHECK (length(request_key) BETWEEN 1 AND 128),
  created_virtual    timestamptz NOT NULL,
  ended_virtual      timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((state IN ('stopped', 'target_fled', 'lost_sight', 'failed', 'cancelled')) = (ended_virtual IS NOT NULL)),
  CHECK (
    (target_kind = 'citizen' AND target_citizen_id IS NOT NULL AND target_citizenid IS NULL AND target_coords IS NULL)
    OR (target_kind = 'player' AND target_citizenid IS NOT NULL AND target_citizen_id IS NULL AND target_coords IS NULL)
    OR (target_kind = 'position' AND target_coords IS NOT NULL AND target_citizen_id IS NULL AND target_citizenid IS NULL))
);
-- Uma abordagem aberta por viatura.
CREATE UNIQUE INDEX police_stops_one_open_per_unit ON police_stops (unit_id) WHERE state IN ('ordered', 'sent');

CREATE TABLE police_patrol_transitions (
  id            bigserial PRIMARY KEY,
  unit_id       uuid NOT NULL REFERENCES police_patrol_units (id),
  stop_id       uuid NULL REFERENCES police_stops (id),
  from_state    text NULL,
  to_state      text NOT NULL,
  detail        text NULL,
  caused_by     text NOT NULL CHECK (length(caused_by) > 0),
  virtual_time  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX police_patrol_transitions_unit_idx ON police_patrol_transitions (unit_id, id);
CREATE TRIGGER police_patrol_transitions_append_only BEFORE UPDATE OR DELETE ON police_patrol_transitions
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- ---------------------------------------------------------------------------
-- Tipos de deslocamento: lista INTEIRA (0034 + PATROL e STOP_TARGET).
-- ---------------------------------------------------------------------------
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_movement_types;
ALTER TABLE tasks ADD CONSTRAINT tasks_movement_types
  CHECK (type NOT IN ('PICKUP_PLAYER', 'DRIVE_TO', 'POLICE_SEARCH', 'POLICE_APPROACH', 'POLICE_PURSUE', 'POLICE_ESCORT',
                      'TARGET_EVADE', 'PRISONER_ESCORTED', 'PATROL', 'STOP_TARGET') OR is_movement);

-- ---------------------------------------------------------------------------
-- Auditoria do admin: a ordem de abordagem (alvo = a abordagem criada).
-- ---------------------------------------------------------------------------
ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('citizen.position', 'money_request.resolve', 'world.reveal',
                    'citizen.reveal', 'citizen.search', 'money_request.reveal',
                    'population.adjustment', 'population.demotion', 'police.stop'));

-- ---------------------------------------------------------------------------
-- Extensão `patrol` do contrato: npc.patrol e npc.stop_target. A lista é a UNIDA: a da 0039 + npc.escort_follow
-- (extensão escort, 0040, PR #90) + npc.say (0043, PR #92) + os dois desta. A 0040 e a 0043 gravam a MESMA
-- lista, então a ordem entre elas não muda o resultado.
-- ---------------------------------------------------------------------------
ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel', 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say'));
