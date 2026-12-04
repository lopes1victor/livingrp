-- 0040 — Governo, Onda 1: equipe pessoal do governador e comitiva de escolta (F5-18, etapa 2).
--
-- gov_staff liga NPCs ao cargo que eles servem (o governador): o chefe da segurança, que atende o
-- telefone e monta a comitiva, os seguranças, que dirigem os carros de escolta, e o motorista, que
-- leva o governador (o Carlos, com o fluxo de corrida de sempre). O seed com --gov grava as linhas.
--
-- gov_escort_rules é a regra de quantos carros vão (inteira e determinística, só acréscimo; vale a
-- linha de maior id): 0 carros com a verba de segurança da semana abaixo do limiar A, 1 entre A e
-- B, 2 a partir de B. A verba é a da lei fiscal vigente (spendFor: zero em semana sem receita). A
-- escolta NÃO lança nada no ledger: o dinheiro da segurança já sai no fechamento do tesouro
-- (gov:spend:<W>:security); a verba só decide quantos carros saem (decisão da guardiã no #90).
--
-- motorcades é a comitiva: o líder (o motorista que leva o governador), a cadeia de tarefas dele
-- que a comitiva acompanha, a verba vista na decisão, quantos carros e o estado
-- (planned → forming → following → dissolving → dissolved, ou cancelled). O id da comitiva deriva
-- do decision_id do turno (reprocessar a mesma decisão não cria outra). motorcade_members são
-- os carros de escolta; o id do membro vai como task_id nos comandos físicos dele (npc.materialize,
-- npc.escort_follow e npc.dematerialize), sem bridge_commands.task_id: o motor de tarefas não os
-- vê. motorcade_transitions guarda cada passo do ciclo de vida (só acréscimo).
--
-- Depende de 0001 (citizens), 0003 (vehicles), 0017 (lw_caused_by_ok), 0033 (offices,
-- lw_gov_append_only) e 0039 (CHECK bridge_commands_known_type com gov.panel). Só objetos novos,
-- fora o CHECK recriado no fim.

CREATE TABLE gov_staff (
  citizen_id       uuid PRIMARY KEY REFERENCES citizens (id),
  principal_office text NOT NULL REFERENCES offices (code),
  role             text NOT NULL CHECK (role IN ('chefe_seguranca', 'seguranca', 'motorista')),
  slot             smallint NOT NULL DEFAULT 1 CHECK (slot BETWEEN 1 AND 9),
  valid_from       timestamptz NOT NULL,
  valid_to         timestamptz NULL,
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
-- Um chefe e um motorista por cargo; seguranças numerados (o slot é a posição no comboio).
CREATE UNIQUE INDEX gov_staff_role_slot_idx ON gov_staff (principal_office, role, slot) WHERE valid_to IS NULL;

CREATE TABLE gov_escort_rules (
  id                 bigserial PRIMARY KEY,
  threshold_a_cents  bigint NOT NULL CHECK (threshold_a_cents >= 0),
  threshold_b_cents  bigint NOT NULL,
  -- distância do comboio (m) que vai no npc.escort_follow
  follow_distance_m  smallint NOT NULL DEFAULT 12 CHECK (follow_distance_m BETWEEN 5 AND 40),
  caused_by          text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (threshold_b_cents >= threshold_a_cents)
);
CREATE TRIGGER gov_escort_rules_append_only BEFORE UPDATE OR DELETE ON gov_escort_rules
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

CREATE TABLE motorcades (
  id                   uuid PRIMARY KEY,
  principal_office     text NOT NULL REFERENCES offices (code),
  leader_citizen_id    uuid NOT NULL REFERENCES citizens (id),
  requester_citizen_id uuid NOT NULL REFERENCES citizens (id),
  chief_citizen_id     uuid NULL REFERENCES citizens (id),
  decision_id          uuid NULL,
  chain_task_ids       uuid[] NOT NULL CHECK (cardinality(chain_task_ids) >= 1),
  -- semana fiscal (AAAA-Www) da verba usada
  week                 text NOT NULL,
  rules_id             bigint NOT NULL REFERENCES gov_escort_rules (id),
  -- verba de segurança da semana vista na decisão (entrada da regra; nada é cobrado)
  budget_cents         bigint NOT NULL CHECK (budget_cents >= 0),
  -- carros decididos; os membros podem entrar depois (segurança ainda saindo de outra comitiva)
  cars                 smallint NOT NULL CHECK (cars BETWEEN 0 AND 2),
  state                text NOT NULL CHECK (state IN ('planned', 'forming', 'following', 'dissolving', 'dissolved', 'cancelled')),
  end_reason           text NULL CHECK (end_reason ~ '^[a-z][a-z_]*$'),
  caused_by            text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual      timestamptz NOT NULL,
  ended_virtual        timestamptz NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK ((state IN ('dissolved', 'cancelled')) = (ended_virtual IS NOT NULL))
);
-- Uma comitiva ativa por líder. A que está se desfazendo (dissolving) não conta: um pedido novo
-- nesse intervalo abre outra comitiva enquanto a anterior termina de sumir.
CREATE UNIQUE INDEX motorcades_alive_leader_idx ON motorcades (leader_citizen_id)
  WHERE state IN ('planned', 'forming', 'following');
CREATE INDEX motorcades_open_idx ON motorcades (state) WHERE state IN ('planned', 'forming', 'following', 'dissolving');

CREATE TABLE motorcade_members (
  id           uuid PRIMARY KEY,
  motorcade_id uuid NOT NULL REFERENCES motorcades (id),
  slot         smallint NOT NULL CHECK (slot BETWEEN 1 AND 2),
  citizen_id   uuid NOT NULL REFERENCES citizens (id),
  vehicle_id   uuid NOT NULL REFERENCES vehicles (id),
  status       text NOT NULL CHECK (status IN (
                 'pending', 'materialize_sent', 'materialized', 'follow_sent', 'follow_ended',
                 'dematerialize_sent', 'gone', 'skipped', 'lost')),
  -- chave (bridge_commands.idempotency_key) do comando corrente; resultado de outra chave é ignorado
  cmd_key      text NULL,
  step         smallint NOT NULL DEFAULT 0,
  last_detail  text NULL,
  -- âncora do npc.materialize (região do teto físico enquanto a ponte não manda posição)
  anchor       jsonb NULL,
  -- não pedir de novo antes disto (relógio real): rejected capacity da ponte ou teto da região
  retry_at     timestamptz NULL,
  -- o teto físico pediu a vaga (EscortOccupants.release): o tick manda o dematerialize when_hidden
  -- e o membro não volta nesta comitiva
  released_at  timestamptz NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (motorcade_id, slot)
);
CREATE UNIQUE INDEX motorcade_members_cmd_idx ON motorcade_members (cmd_key) WHERE cmd_key IS NOT NULL;
-- Um segurança em uma comitiva viva por vez.
CREATE UNIQUE INDEX motorcade_members_active_citizen_idx ON motorcade_members (citizen_id)
  WHERE status IN ('pending', 'materialize_sent', 'materialized', 'follow_sent', 'follow_ended', 'dematerialize_sent');

CREATE TABLE motorcade_transitions (
  id            bigserial PRIMARY KEY,
  motorcade_id  uuid NOT NULL REFERENCES motorcades (id),
  member_id     uuid NULL REFERENCES motorcade_members (id),
  from_state    text NULL,
  to_state      text NOT NULL,
  detail        text NULL,
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX motorcade_transitions_motorcade_idx ON motorcade_transitions (motorcade_id, id);
CREATE TRIGGER motorcade_transitions_append_only BEFORE UPDATE OR DELETE ON motorcade_transitions
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Extensão `escort` do contrato: `npc.escort_follow` no CHECK bridge_commands_known_type. A lista também traz os
-- tipos da polícia física (`npc.patrol`, `npc.stop_target`, PR paralelo) e da conversa presencial
-- (`npc.say`, PR #92, migração 0043): as migrações que reescrevem este CHECK escrevem a MESMA lista
-- inteira, então a ordem do merge não importa (um tipo permitido a mais, sem comando, não muda
-- nada). Quem reescrever este CHECK depois parte desta lista.
ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel', 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say'));
