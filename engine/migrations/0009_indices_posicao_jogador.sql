-- 0009 — Índices para a viagem abstrata do PICKUP (C3 × C4) e o gancho da rotina.
--
-- O tick rápido lê, por tarefa, o último player.position do solicitante (raio de
-- materialização), e a rotina lê o último npc.entity.state de cada NPC (materializado?).
-- Sem estes índices as duas leituras varrem world_events, que cresce com player.position a
-- cada poucos segundos por jogador.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

CREATE INDEX world_events_player_position_idx
  ON world_events ((payload ->> 'citizenid'), ingest_seq DESC)
  WHERE type = 'player.position';

CREATE INDEX world_events_npc_entity_state_idx
  ON world_events ((payload ->> 'citizen_id'), ingest_seq DESC)
  WHERE type = 'npc.entity.state';
